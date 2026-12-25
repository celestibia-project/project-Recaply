import fs from 'node:fs';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';

export function createDb(dbPath) {
  const resolved = path.resolve(dbPath);
  fs.mkdirSync(path.dirname(resolved), { recursive: true });
  const db = new DatabaseSync(resolved);
  db.exec('PRAGMA journal_mode = WAL;');
  db.exec('PRAGMA foreign_keys = ON;');

  db.exec(`
    CREATE TABLE IF NOT EXISTS users (
      id TEXT PRIMARY KEY,
      email TEXT UNIQUE NOT NULL,
      name TEXT NOT NULL,
      role TEXT NOT NULL DEFAULT 'member',
      status TEXT NOT NULL DEFAULT 'invited',
      password_hash TEXT,
      created_at TEXT NOT NULL,
      last_login_at TEXT
    );

    CREATE TABLE IF NOT EXISTS auth_tokens (
      token_hash TEXT PRIMARY KEY,
      user_id TEXT NOT NULL,
      type TEXT NOT NULL,
      expires_at TEXT NOT NULL,
      used_at TEXT,
      created_at TEXT NOT NULL,
      FOREIGN KEY (user_id) REFERENCES users(id) ON DELETE CASCADE
    );

    CREATE TABLE IF NOT EXISTS recordings (
      id TEXT PRIMARY KEY,
      object_key TEXT UNIQUE NOT NULL,
      bucket TEXT NOT NULL,
      owner_id TEXT NOT NULL,
      owner_email TEXT NOT NULL,
      owner_name TEXT NOT NULL,
      title TEXT NOT NULL,
      platform TEXT NOT NULL DEFAULT 'meet',
      platform_label TEXT NOT NULL DEFAULT 'Google Meet',
      duration_seconds INTEGER NOT NULL DEFAULT 0,
      duration_formatted TEXT NOT NULL DEFAULT '00:00:00',
      size_bytes INTEGER NOT NULL DEFAULT 0,
      parts_count INTEGER NOT NULL DEFAULT 1,
      is_audio_only INTEGER NOT NULL DEFAULT 0,
      markers_json TEXT NOT NULL DEFAULT '[]',
      comments_json TEXT NOT NULL DEFAULT '[]',
      action_items_json TEXT NOT NULL DEFAULT '[]',
      transcript TEXT NOT NULL DEFAULT '',
      share_token TEXT UNIQUE NOT NULL,
      retention_days INTEGER NOT NULL DEFAULT 7,
      expiry_notified INTEGER NOT NULL DEFAULT 0,
      created_at TEXT NOT NULL,
      expires_at TEXT NOT NULL,
      FOREIGN KEY (owner_id) REFERENCES users(id) ON DELETE CASCADE
    );

    CREATE TABLE IF NOT EXISTS recording_shares (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      recording_key TEXT NOT NULL,
      email TEXT NOT NULL,
      role TEXT NOT NULL DEFAULT 'viewer',
      shared_by TEXT NOT NULL,
      created_at TEXT NOT NULL,
      UNIQUE(recording_key, email),
      FOREIGN KEY (recording_key) REFERENCES recordings(object_key) ON DELETE CASCADE
    );

    CREATE TABLE IF NOT EXISTS email_logs (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      to_email TEXT NOT NULL,
      subject TEXT NOT NULL,
      kind TEXT NOT NULL,
      status TEXT NOT NULL,
      detail TEXT,
      created_at TEXT NOT NULL
    );

    CREATE TABLE IF NOT EXISTS app_settings (
      key TEXT PRIMARY KEY,
      value TEXT NOT NULL,
      updated_at TEXT NOT NULL
    );

    CREATE TABLE IF NOT EXISTS upload_sessions (
      upload_id TEXT PRIMARY KEY,
      object_key TEXT NOT NULL,
      user_id TEXT NOT NULL,
      created_at TEXT NOT NULL
    );

    CREATE TABLE IF NOT EXISTS user_calendar_tokens (
      user_id TEXT PRIMARY KEY,
      provider TEXT NOT NULL DEFAULT 'google',
      google_email TEXT,
      access_token TEXT,
      refresh_token TEXT NOT NULL,
      token_expires_at TEXT,
      auto_share_attendees INTEGER NOT NULL DEFAULT 1,
      auto_email_policy TEXT NOT NULL DEFAULT 'internal',
      connected_at TEXT NOT NULL,
      last_synced_at TEXT,
      FOREIGN KEY (user_id) REFERENCES users(id) ON DELETE CASCADE
    );

    CREATE INDEX IF NOT EXISTS idx_recordings_owner ON recordings(owner_id, created_at DESC);
    CREATE INDEX IF NOT EXISTS idx_recordings_expires ON recordings(expires_at);
    CREATE INDEX IF NOT EXISTS idx_shares_email ON recording_shares(email);
  `);

  // Safe additive column migrations for existing production SQLite databases
  const userCols = new Set(db.prepare(`PRAGMA table_info(users)`).all().map((c) => c.name));
  if (!userCols.has('invite_accepted_at')) db.exec(`ALTER TABLE users ADD COLUMN invite_accepted_at TEXT;`);
  if (!userCols.has('last_extension_seen_at')) db.exec(`ALTER TABLE users ADD COLUMN last_extension_seen_at TEXT;`);
  if (!userCols.has('extension_version')) db.exec(`ALTER TABLE users ADD COLUMN extension_version TEXT;`);
  if (!userCols.has('token_version')) db.exec(`ALTER TABLE users ADD COLUMN token_version INTEGER NOT NULL DEFAULT 1;`);

  const recCols = new Set(db.prepare(`PRAGMA table_info(recordings)`).all().map((c) => c.name));
  if (!recCols.has('ai_status')) db.exec(`ALTER TABLE recordings ADD COLUMN ai_status TEXT NOT NULL DEFAULT 'idle';`);
  if (!recCols.has('ai_error')) db.exec(`ALTER TABLE recordings ADD COLUMN ai_error TEXT NOT NULL DEFAULT '';`);
  if (!recCols.has('ai_transcript_id')) db.exec(`ALTER TABLE recordings ADD COLUMN ai_transcript_id TEXT NOT NULL DEFAULT '';`);
  if (!recCols.has('transcript_json')) db.exec(`ALTER TABLE recordings ADD COLUMN transcript_json TEXT NOT NULL DEFAULT '[]';`);
  if (!recCols.has('ai_report_json')) db.exec(`ALTER TABLE recordings ADD COLUMN ai_report_json TEXT NOT NULL DEFAULT 'null';`);
  if (!recCols.has('speaker_map_json')) db.exec(`ALTER TABLE recordings ADD COLUMN speaker_map_json TEXT NOT NULL DEFAULT '{}';`);
  if (!recCols.has('ai_completed_at')) db.exec(`ALTER TABLE recordings ADD COLUMN ai_completed_at TEXT;`);
  if (!recCols.has('participants_json')) db.exec(`ALTER TABLE recordings ADD COLUMN participants_json TEXT NOT NULL DEFAULT '[]';`);
  if (!recCols.has('time_zone')) db.exec(`ALTER TABLE recordings ADD COLUMN time_zone TEXT NOT NULL DEFAULT 'Asia/Kolkata';`);
  if (!recCols.has('meeting_url')) db.exec(`ALTER TABLE recordings ADD COLUMN meeting_url TEXT NOT NULL DEFAULT '';`);
  if (!recCols.has('calendar_event_id')) db.exec(`ALTER TABLE recordings ADD COLUMN calendar_event_id TEXT NOT NULL DEFAULT '';`);
  if (!recCols.has('calendar_attendees_json')) db.exec(`ALTER TABLE recordings ADD COLUMN calendar_attendees_json TEXT NOT NULL DEFAULT '[]';`);

  return db;
}

export function serializeRecording(row, shares = []) {
  if (!row) return null;
  return {
    id: row.id,
    key: row.object_key,
    bucket: row.bucket,
    ownerId: row.owner_id,
    organizer: row.owner_name || row.owner_email,
    ownerEmail: row.owner_email,
    title: row.title,
    platform: row.platform,
    platformLabel: row.platform_label,
    durationSeconds: row.duration_seconds,
    durationFormatted: row.duration_formatted,
    sizeBytes: row.size_bytes,
    partsCount: row.parts_count,
    isAudioOnly: Boolean(row.is_audio_only),
    markers: safeParse(row.markers_json, []),
    comments: safeParse(row.comments_json, []),
    actionItems: safeParse(row.action_items_json, []),
    transcript: row.transcript || '',
    transcriptUtterances: safeParse(row.transcript_json, []),
    aiStatus: row.ai_status || 'idle',
    aiError: row.ai_error || '',
    aiReport: safeParse(row.ai_report_json, null),
    speakerMap: safeParse(row.speaker_map_json, {}),
    callParticipants: safeParse(row.participants_json, []),
    calendarEventId: row.calendar_event_id || '',
    calendarAttendees: safeParse(row.calendar_attendees_json, []),
    meetingUrl: row.meeting_url || '',
    timeZone: row.time_zone || 'Asia/Kolkata',
    aiCompletedAt: row.ai_completed_at || null,
    shareToken: row.share_token,
    retentionDays: row.retention_days,
    completedAt: row.created_at,
    expiresAt: row.expires_at,
    sharedWith: shares.map((s) => ({
      email: s.email,
      role: s.role,
      sharedBy: s.shared_by,
      sharedAt: s.created_at,
    })),
  };
}

function safeParse(raw, fallback) {
  try {
    return JSON.parse(raw);
  } catch {
    return fallback;
  }
}

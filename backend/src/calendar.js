import crypto from 'node:crypto';
import { encryptSecret, decryptSecret, signJwt, verifyJwt } from './auth.js';

const GOOGLE_AUTH_URL = 'https://accounts.google.com/o/oauth2/v2/auth';
const GOOGLE_TOKEN_URL = 'https://oauth2.googleapis.com/token';
const GOOGLE_USERINFO_URL = 'https://www.googleapis.com/oauth2/v2/userinfo';
const GOOGLE_CALENDAR_API = 'https://www.googleapis.com/calendar/v3';
const CALENDAR_SCOPES = [
  'https://www.googleapis.com/auth/calendar.readonly',
  'https://www.googleapis.com/auth/userinfo.email',
].join(' ');

function maskSecret(secret = '') {
  if (!secret) return '';
  if (secret.length <= 8) return '••••••••';
  return `${secret.slice(0, 4)}••••••${secret.slice(-4)}`;
}

export function extractMeetingCode(url = '') {
  const s = String(url || '').trim();
  if (!s) return null;
  const meet = s.match(/meet\.google\.com\/([a-z]{3}-[a-z]{4}-[a-z]{3})/i);
  if (meet) return { platform: 'meet', code: meet[1].toLowerCase() };
  const zoom = s.match(/zoom\.us\/(?:j|wc\/join|wc)\/(\d{9,11})/i);
  if (zoom) return { platform: 'zoom', code: zoom[1] };
  const teams = s.match(/teams\.(?:microsoft|live)\.com\/l\/meetup-join\/([^/?#]+)/i);
  if (teams) return { platform: 'teams', code: decodeURIComponent(teams[1]).slice(0, 64) };
  return null;
}

export function extractEventMeetingLink(ev = {}) {
  if (ev.hangoutLink) return ev.hangoutLink;
  const entryPoints = ev.conferenceData?.entryPoints || [];
  const videoEp = entryPoints.find((e) => e.entryPointType === 'video' && e.uri);
  if (videoEp?.uri) return videoEp.uri;
  const blob = `${ev.location || ''} ${ev.description || ''}`;
  const m = blob.match(
    /https:\/\/(?:meet\.google\.com\/[a-z]{3}-[a-z]{4}-[a-z]{3}|[\w.-]*zoom\.us\/(?:j|wc)\/\d+[^\s<"']*|teams\.(?:microsoft|live)\.com\/l\/meetup-join\/[^\s<"']*)/i
  );
  return m ? m[0] : '';
}

export function isGenericRecordingTitle(title = '') {
  const t = String(title || '').trim();
  if (!t) return true;
  return (
    /^Meeting\b/i.test(t) ||
    /^Meet\s*[-–—]\s*[a-z]{3}-[a-z]{4}-[a-z]{3}/i.test(t) ||
    /^Google Meet$/i.test(t) ||
    /^Zoom Meeting$/i.test(t) ||
    /^Microsoft Teams$/i.test(t)
  );
}

export function selectCalendarRecipients({
  attendees = [],
  ownerEmail = '',
  policy = 'internal',
  internalDomain = 'celestibia.com',
}) {
  const owner = String(ownerEmail || '').trim().toLowerCase();
  const base = owner && owner.includes('@') ? [owner] : [];
  if (policy === 'owner') return base;

  const domain = String(internalDomain || '').trim().toLowerCase().replace(/^@/, '');
  const extras = [];
  for (const a of attendees || []) {
    const email = String(a?.email || '').trim().toLowerCase();
    if (!email || !email.includes('@')) continue;
    if (a.resource || a.responseStatus === 'declined') continue;
    if (policy === 'all') {
      extras.push(email);
    } else if (policy === 'internal' && domain && email.endsWith(`@${domain}`)) {
      extras.push(email);
    }
  }
  return [...new Set([...base, ...extras])];
}

export function createGoogleCalendarService({
  db,
  env = process.env,
  publicBaseUrl = 'https://recaply.celestibia.com',
  encryptionSecret = '',
  fetchImpl = globalThis.fetch,
}) {
  const secretKey = encryptionSecret || env.JWT_SECRET || 'recaply-local-enc';
  const defaultDomain =
    String(env.INTERNAL_EMAIL_DOMAIN || env.ADMIN_EMAIL?.split('@')[1] || 'celestibia.com')
      .trim()
      .toLowerCase();

  function loadStoredConfig() {
    if (!db) return null;
    try {
      const row = db.prepare(`SELECT value FROM app_settings WHERE key = 'google_calendar'`).get();
      if (!row?.value) return null;
      const parsed = JSON.parse(row.value);
      if (parsed.clientSecret) {
        parsed.clientSecret = decryptSecret(parsed.clientSecret, secretKey);
      }
      return parsed;
    } catch {
      return null;
    }
  }

  function getConfig() {
    const saved = loadStoredConfig();
    const clientId = String(saved?.clientId ?? env.GOOGLE_CALENDAR_CLIENT_ID ?? '').trim();
    const clientSecret = String(saved?.clientSecret ?? env.GOOGLE_CALENDAR_CLIENT_SECRET ?? '').trim();
    const validPolicies = new Set(['internal', 'all', 'owner']);
    const defaultEmailPolicy = validPolicies.has(saved?.defaultEmailPolicy)
      ? saved.defaultEmailPolicy
      : 'internal';
    const internalDomain = String(saved?.internalDomain || defaultDomain).trim().toLowerCase().replace(/^@/, '');
    return {
      clientId,
      clientSecret,
      autoMatchMeetings: saved?.autoMatchMeetings !== undefined ? Boolean(saved.autoMatchMeetings) : true,
      autoShareInternal: saved?.autoShareInternal !== undefined ? Boolean(saved.autoShareInternal) : true,
      defaultEmailPolicy,
      internalDomain: internalDomain || 'celestibia.com',
    };
  }

  function getRedirectUri(baseUrl = publicBaseUrl) {
    return `${String(baseUrl || publicBaseUrl).replace(/\/+$/, '')}/v1/integrations/google-calendar/callback`;
  }

  function getPublicConfig(baseUrl = publicBaseUrl) {
    const cfg = getConfig();
    return {
      configured: Boolean(cfg.clientId && cfg.clientSecret),
      clientId: cfg.clientId,
      hasClientSecret: Boolean(cfg.clientSecret),
      maskedSecret: maskSecret(cfg.clientSecret),
      redirectUri: getRedirectUri(baseUrl),
      autoMatchMeetings: cfg.autoMatchMeetings,
      autoShareInternal: cfg.autoShareInternal,
      defaultEmailPolicy: cfg.defaultEmailPolicy,
      internalDomain: cfg.internalDomain,
    };
  }

  function saveConfig(input = {}, baseUrl = publicBaseUrl) {
    const current = getConfig();
    const validPolicies = new Set(['internal', 'all', 'owner']);
    const next = {
      clientId: input.clientId !== undefined ? String(input.clientId || '').trim() : current.clientId,
      clientSecret:
        input.clientSecret && String(input.clientSecret).trim()
          ? String(input.clientSecret).trim()
          : current.clientSecret,
      autoMatchMeetings:
        input.autoMatchMeetings !== undefined ? Boolean(input.autoMatchMeetings) : current.autoMatchMeetings,
      autoShareInternal:
        input.autoShareInternal !== undefined ? Boolean(input.autoShareInternal) : current.autoShareInternal,
      defaultEmailPolicy: validPolicies.has(input.defaultEmailPolicy)
        ? input.defaultEmailPolicy
        : current.defaultEmailPolicy,
      internalDomain:
        input.internalDomain !== undefined
          ? String(input.internalDomain || defaultDomain).trim().toLowerCase().replace(/^@/, '') || defaultDomain
          : current.internalDomain,
    };

    const toStore = {
      ...next,
      clientSecret: next.clientSecret ? encryptSecret(next.clientSecret, secretKey) : '',
    };
    db.prepare(
      `INSERT INTO app_settings (key, value, updated_at) VALUES ('google_calendar', ?, ?)
       ON CONFLICT(key) DO UPDATE SET value = excluded.value, updated_at = excluded.updated_at`
    ).run(JSON.stringify(toStore), new Date().toISOString());

    return getPublicConfig(baseUrl);
  }

  function getUserStatus(userId) {
    const cfg = getConfig();
    const configured = Boolean(cfg.clientId && cfg.clientSecret);
    const row = db
      .prepare(
        `SELECT user_id, google_email, auto_share_attendees, auto_email_policy, connected_at, last_synced_at
         FROM user_calendar_tokens WHERE user_id = ?`
      )
      .get(userId);
    return {
      configured,
      connected: Boolean(row),
      googleEmail: row?.google_email || null,
      autoShareAttendees: row ? Boolean(row.auto_share_attendees) : cfg.autoShareInternal,
      autoEmailPolicy: row?.auto_email_policy || cfg.defaultEmailPolicy,
      internalDomain: cfg.internalDomain,
      connectedAt: row?.connected_at || null,
      lastSyncedAt: row?.last_synced_at || null,
    };
  }

  function buildAuthUrl({ userId, baseUrl = publicBaseUrl }) {
    const cfg = getConfig();
    if (!cfg.clientId || !cfg.clientSecret) {
      throw new Error('Google Calendar is not configured yet. Ask your Admin to add OAuth credentials in Team & Admin.');
    }
    const stateToken = signJwt(
      { sub: userId, purpose: 'gcal_oauth', nonce: crypto.randomBytes(8).toString('hex') },
      secretKey,
      600
    );
    const params = new URLSearchParams({
      client_id: cfg.clientId,
      redirect_uri: getRedirectUri(baseUrl),
      response_type: 'code',
      scope: CALENDAR_SCOPES,
      access_type: 'offline',
      prompt: 'consent',
      include_granted_scopes: 'true',
      state: stateToken,
    });
    return `${GOOGLE_AUTH_URL}?${params.toString()}`;
  }

  async function handleOAuthCallback({ code, state, baseUrl = publicBaseUrl }) {
    const cfg = getConfig();
    if (!cfg.clientId || !cfg.clientSecret) {
      throw new Error('Google Calendar OAuth credentials are not configured');
    }
    const payload = verifyJwt(String(state || ''), secretKey);
    if (!payload || payload.purpose !== 'gcal_oauth' || !payload.sub) {
      throw new Error('Invalid or expired Google Calendar authorization state. Please try connecting again.');
    }
    const userId = payload.sub;
    const user = db.prepare(`SELECT id, email FROM users WHERE id = ?`).get(userId);
    if (!user) throw new Error('Workspace user not found');

    const tokenRes = await fetchImpl(GOOGLE_TOKEN_URL, {
      method: 'POST',
      headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams({
        code: String(code || ''),
        client_id: cfg.clientId,
        client_secret: cfg.clientSecret,
        redirect_uri: getRedirectUri(baseUrl),
        grant_type: 'authorization_code',
      }).toString(),
    });
    const tokenJson = await tokenRes.json().catch(() => ({}));
    if (!tokenRes.ok || !tokenJson.access_token) {
      throw new Error(tokenJson.error_description || tokenJson.error || 'Google token exchange failed');
    }

    const existing = db.prepare(`SELECT refresh_token FROM user_calendar_tokens WHERE user_id = ?`).get(userId);
    const refreshToken = tokenJson.refresh_token || (existing ? decryptSecret(existing.refresh_token, secretKey) : '');
    if (!refreshToken) {
      throw new Error('Google did not return a refresh token. Please remove Recaply from Google Account permissions and reconnect.');
    }

    let googleEmail = user.email;
    try {
      const uiRes = await fetchImpl(GOOGLE_USERINFO_URL, {
        headers: { Authorization: `Bearer ${tokenJson.access_token}` },
      });
      if (uiRes.ok) {
        const ui = await uiRes.json();
        if (ui?.email) googleEmail = String(ui.email).trim().toLowerCase();
      }
    } catch {
      // Fallback to workspace email
    }

    const now = new Date().toISOString();
    const expiresAt = new Date(Date.now() + Math.max(60, Number(tokenJson.expires_in) || 3500) * 1000).toISOString();

    db.prepare(
      `INSERT INTO user_calendar_tokens (
        user_id, provider, google_email, access_token, refresh_token, token_expires_at,
        auto_share_attendees, auto_email_policy, connected_at, last_synced_at
      ) VALUES (?, 'google', ?, ?, ?, ?, ?, ?, ?, ?)
      ON CONFLICT(user_id) DO UPDATE SET
        google_email = excluded.google_email,
        access_token = excluded.access_token,
        refresh_token = excluded.refresh_token,
        token_expires_at = excluded.token_expires_at,
        last_synced_at = excluded.last_synced_at`
    ).run(
      userId,
      googleEmail,
      encryptSecret(tokenJson.access_token, secretKey),
      encryptSecret(refreshToken, secretKey),
      expiresAt,
      cfg.autoShareInternal ? 1 : 0,
      cfg.defaultEmailPolicy,
      now,
      now
    );

    return { userId, googleEmail };
  }

  async function getValidAccessToken(userId) {
    const cfg = getConfig();
    if (!cfg.clientId || !cfg.clientSecret) return null;
    const row = db.prepare(`SELECT * FROM user_calendar_tokens WHERE user_id = ?`).get(userId);
    if (!row) return null;

    const currentAccess = row.access_token ? decryptSecret(row.access_token, secretKey) : '';
    const expMs = row.token_expires_at ? Date.parse(row.token_expires_at) : 0;
    if (currentAccess && expMs > Date.now() + 60 * 1000) {
      return { accessToken: currentAccess, tokenRow: row };
    }

    const refreshToken = decryptSecret(row.refresh_token, secretKey);
    if (!refreshToken) return null;

    const res = await fetchImpl(GOOGLE_TOKEN_URL, {
      method: 'POST',
      headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams({
        client_id: cfg.clientId,
        client_secret: cfg.clientSecret,
        refresh_token: refreshToken,
        grant_type: 'refresh_token',
      }).toString(),
    });
    const json = await res.json().catch(() => ({}));
    if (!res.ok || !json.access_token) {
      return null;
    }

    const expiresAt = new Date(Date.now() + Math.max(60, Number(json.expires_in) || 3500) * 1000).toISOString();
    db.prepare(`UPDATE user_calendar_tokens SET access_token = ?, token_expires_at = ? WHERE user_id = ?`).run(
      encryptSecret(json.access_token, secretKey),
      expiresAt,
      userId
    );
    return { accessToken: json.access_token, tokenRow: row };
  }

  async function fetchEventsWindow(userId, { timeMin, timeMax, maxResults = 15 }) {
    const auth = await getValidAccessToken(userId);
    if (!auth) return { connected: false, events: [], tokenRow: null };

    const params = new URLSearchParams({
      singleEvents: 'true',
      orderBy: 'startTime',
      timeMin,
      timeMax,
      maxResults: String(maxResults),
    });
    const res = await fetchImpl(`${GOOGLE_CALENDAR_API}/calendars/primary/events?${params.toString()}`, {
      headers: { Authorization: `Bearer ${auth.accessToken}` },
    });
    if (!res.ok) {
      const errJson = await res.json().catch(() => ({}));
      throw new Error(errJson?.error?.message || `Google Calendar API error (HTTP ${res.status})`);
    }
    const json = await res.json();
    db.prepare(`UPDATE user_calendar_tokens SET last_synced_at = ? WHERE user_id = ?`).run(
      new Date().toISOString(),
      userId
    );

    const items = (json.items || [])
      .filter((ev) => ev.status !== 'cancelled' && (ev.start?.dateTime || ev.start?.date))
      .map((ev) => {
        const meetingUrl = extractEventMeetingLink(ev);
        const codeInfo = extractMeetingCode(meetingUrl);
        const attendees = (ev.attendees || [])
          .filter((a) => !a.resource && a.responseStatus !== 'declined' && a.email)
          .map((a) => ({
            email: String(a.email).trim().toLowerCase(),
            name: String(a.displayName || a.email.split('@')[0]).trim(),
            responseStatus: a.responseStatus || 'needsAction',
            self: Boolean(a.self),
          }));
        return {
          id: ev.id,
          title: String(ev.summary || 'Untitled Meeting').trim(),
          start: ev.start?.dateTime || ev.start?.date,
          end: ev.end?.dateTime || ev.end?.date || ev.start?.dateTime || ev.start?.date,
          isAllDay: !ev.start?.dateTime,
          meetingUrl,
          platform: codeInfo?.platform || (meetingUrl ? 'meet' : 'calendar'),
          organizer: ev.organizer?.displayName || ev.organizer?.email || '',
          attendees,
        };
      });

    return { connected: true, events: items, tokenRow: auth.tokenRow };
  }

  async function getUpcomingEvents(userId, maxResults = 8) {
    const now = Date.now();
    const timeMin = new Date(now - 30 * 60 * 1000).toISOString();
    const timeMax = new Date(now + 7 * 24 * 60 * 60 * 1000).toISOString();
    const { connected, events } = await fetchEventsWindow(userId, { timeMin, timeMax, maxResults });
    return {
      connected,
      events: events.filter((e) => !e.isAllDay),
    };
  }

  async function matchRecordingToCalendarEvent({ userId, meetingUrl = '', startedAt, completedAt }) {
    const cfg = getConfig();
    if (!cfg.autoMatchMeetings || !cfg.clientId || !cfg.clientSecret) return null;

    const endMs = completedAt ? Date.parse(completedAt) : Date.now();
    const startMs = startedAt ? Date.parse(startedAt) : endMs - 30 * 60 * 1000;
    const timeMin = new Date(startMs - 20 * 60 * 1000).toISOString();
    const timeMax = new Date(endMs + 20 * 60 * 1000).toISOString();

    const { connected, events, tokenRow } = await fetchEventsWindow(userId, { timeMin, timeMax, maxResults: 20 });
    if (!connected || events.length === 0) return null;

    const timedEvents = events.filter((e) => !e.isAllDay);
    if (timedEvents.length === 0) return null;

    const recCode = extractMeetingCode(meetingUrl);
    let matched = null;

    // 1. Exact meeting code match (Google Meet code / Zoom ID / Teams thread)
    if (recCode) {
      matched = timedEvents.find((ev) => {
        const evCode = extractMeetingCode(ev.meetingUrl);
        return evCode && evCode.platform === recCode.platform && evCode.code === recCode.code;
      });
    }

    // 2. Fallback: highest time-overlap scheduled event
    if (!matched) {
      let bestOverlap = 0;
      for (const ev of timedEvents) {
        const evStart = Date.parse(ev.start);
        const evEnd = Date.parse(ev.end);
        const overlap = Math.min(endMs, evEnd) - Math.max(startMs, evStart);
        if (overlap > bestOverlap) {
          bestOverlap = overlap;
          matched = ev;
        }
      }
    }

    if (!matched) return null;

    return {
      event: matched,
      autoShareAttendees: tokenRow ? Boolean(tokenRow.auto_share_attendees) : cfg.autoShareInternal,
      autoEmailPolicy: tokenRow?.auto_email_policy || cfg.defaultEmailPolicy,
      internalDomain: cfg.internalDomain,
    };
  }

  function updateUserPreferences(userId, { autoEmailPolicy, autoShareAttendees } = {}) {
    const row = db.prepare(`SELECT * FROM user_calendar_tokens WHERE user_id = ?`).get(userId);
    if (!row) throw new Error('Google Calendar is not connected for your account');

    const validPolicies = new Set(['internal', 'all', 'owner']);
    const nextPolicy = validPolicies.has(autoEmailPolicy) ? autoEmailPolicy : row.auto_email_policy;
    const nextShare =
      autoShareAttendees !== undefined ? (autoShareAttendees ? 1 : 0) : row.auto_share_attendees;

    db.prepare(
      `UPDATE user_calendar_tokens SET auto_email_policy = ?, auto_share_attendees = ? WHERE user_id = ?`
    ).run(nextPolicy, nextShare, userId);

    return getUserStatus(userId);
  }

  function disconnectUser(userId) {
    db.prepare(`DELETE FROM user_calendar_tokens WHERE user_id = ?`).run(userId);
    return getUserStatus(userId);
  }

  return {
    get configured() {
      const c = getConfig();
      return Boolean(c.clientId && c.clientSecret);
    },
    getConfig,
    getPublicConfig,
    saveConfig,
    getUserStatus,
    buildAuthUrl,
    handleOAuthCallback,
    getUpcomingEvents,
    matchRecordingToCalendarEvent,
    updateUserPreferences,
    disconnectUser,
  };
}

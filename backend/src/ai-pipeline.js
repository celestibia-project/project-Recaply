import fs from 'node:fs';
import { encryptSecret, decryptSecret } from './auth.js';
import { selectCalendarRecipients } from './calendar.js';

const ASSEMBLY_API_BASE = 'https://api.assemblyai.com/v2';
const ASSEMBLY_LLM_URL = 'https://llm-gateway.assemblyai.com/v1/chat/completions';
const DEFAULT_LLM_MODEL = 'gemma-4-31b';
const FALLBACK_LLM_MODELS = ['gemma-4-31b', 'qwen3.5-4b-32k-fast'];
const DEFAULT_TIMEZONE = 'Asia/Kolkata';
const DEFAULT_VOCABULARY = [
  'Endovantone',
  'Celestibia',
  'Recaply',
  'AWS',
  'EKS',
  'RDS',
  'EC2',
  'S3',
  'VPC',
  'IAM',
  'Kubernetes',
  'Docker',
  'Google Workspace',
];

function formatMsTimestamp(ms = 0) {
  const totalSec = Math.max(0, Math.floor((Number(ms) || 0) / 1000));
  const hrs = String(Math.floor(totalSec / 3600)).padStart(2, '0');
  const mins = String(Math.floor((totalSec % 3600) / 60)).padStart(2, '0');
  const secs = String(totalSec % 60).padStart(2, '0');
  return `${hrs}:${mins}:${secs}`;
}

function formatDurationLabel(seconds = 0) {
  const s = Math.max(0, Math.round(Number(seconds) || 0));
  if (s < 60) return `${s} sec`;
  const mins = Math.round(s / 60);
  return `${mins} minute${mins === 1 ? '' : 's'}`;
}

function formatDateLabel(iso, timeZone = DEFAULT_TIMEZONE) {
  const d = iso ? new Date(iso) : new Date();
  try {
    return d.toLocaleDateString('en-GB', {
      day: 'numeric',
      month: 'long',
      year: 'numeric',
      timeZone: timeZone || DEFAULT_TIMEZONE,
    });
  } catch {
    return d.toLocaleDateString('en-GB', { day: 'numeric', month: 'long', year: 'numeric' });
  }
}

function extractJsonObject(raw = '') {
  const cleaned = String(raw || '')
    .trim()
    .replace(/^```(?:json)?\s*/i, '')
    .replace(/\s*```$/i, '')
    .trim();
  const start = cleaned.indexOf('{');
  const end = cleaned.lastIndexOf('}');
  if (start === -1 || end === -1 || end <= start) return null;
  try {
    return JSON.parse(cleaned.slice(start, end + 1));
  } catch {
    return null;
  }
}

function parseVocabularyList(raw) {
  if (Array.isArray(raw)) {
    return [...new Set(raw.map((w) => String(w || '').trim()).filter(Boolean))];
  }
  return [
    ...new Set(
      String(raw || '')
        .split(/[\n,;]+/)
        .map((w) => w.trim())
        .filter(Boolean)
    ),
  ];
}

// Split long continuous monologues (> 30s) into clean ~25s clickable sentence segments using word timestamps
function splitLongUtterance(u, maxChunkMs = 28000) {
  const startMs = Number(u.start) || 0;
  const endMs = Number(u.end) || startMs;
  const speaker = u.speaker ? `Speaker ${u.speaker}` : 'Speaker A';
  const words = Array.isArray(u.words) ? u.words : [];

  if (endMs - startMs <= 35000 || words.length < 20) {
    return [
      {
        speaker,
        startMs,
        endMs,
        start: formatMsTimestamp(startMs),
        end: formatMsTimestamp(endMs),
        text: String(u.text || '').trim(),
      },
    ];
  }

  const chunks = [];
  let bucket = [];
  let bucketStart = Number(words[0].start) || startMs;

  for (let i = 0; i < words.length; i++) {
    const w = words[i];
    bucket.push(w);
    const wEnd = Number(w.end) || bucketStart;
    const elapsed = wEnd - bucketStart;
    const isSentenceEnd = /[.?!]$/.test(String(w.text || '').trim());
    const isLast = i === words.length - 1;

    if (isLast || (elapsed >= maxChunkMs && isSentenceEnd) || elapsed >= maxChunkMs + 12000) {
      const text = bucket
        .map((x) => String(x.text || '').trim())
        .filter(Boolean)
        .join(' ');
      if (text) {
        chunks.push({
          speaker,
          startMs: bucketStart,
          endMs: wEnd,
          start: formatMsTimestamp(bucketStart),
          end: formatMsTimestamp(wEnd),
          text,
        });
      }
      bucket = [];
      if (!isLast) {
        bucketStart = Number(words[i + 1]?.start) || wEnd;
      }
    }
  }

  return chunks.length
    ? chunks
    : [
        {
          speaker,
          startMs,
          endMs,
          start: formatMsTimestamp(startMs),
          end: formatMsTimestamp(endMs),
          text: String(u.text || '').trim(),
        },
      ];
}

export function applySpeakerMapToReport(report, utterances, speakerMap = {}) {
  const resolveName = (label) => {
    if (!label) return 'Speaker';
    return speakerMap[label]?.trim() || label;
  };
  const mappedUtterances = (utterances || []).map((u) => ({
    ...u,
    displaySpeaker: resolveName(u.speaker),
  }));
  if (!report) return { report: null, utterances: mappedUtterances };

  const mappedParticipants = (report.participants || []).map((p) => {
    const rawKey = p.speaker || p.name || '';
    const mapped = speakerMap[rawKey]?.trim();
    return {
      ...p,
      displayName: mapped || p.name || p.speaker || 'Participant',
    };
  });

  const mappedActionItems = (report.actionItems || []).map((a) => ({
    ...a,
    owner: speakerMap[a.owner]?.trim() || a.owner || 'Unassigned',
  }));

  return {
    report: {
      ...report,
      participants: mappedParticipants,
      actionItems: mappedActionItems,
    },
    utterances: mappedUtterances,
  };
}

export function createAiPipeline({
  db,
  store,
  mail,
  env = process.env,
  publicBaseUrl = 'https://recaply.celestibia.com',
  encryptionSecret = '',
  fetchImpl = globalThis.fetch,
  pollIntervalMs = 4000,
}) {
  const activeJobs = new Set();

  function getStoredConfig() {
    try {
      const row = db.prepare(`SELECT value FROM app_settings WHERE key = 'ai'`).get();
      if (row?.value) return JSON.parse(row.value);
    } catch {
      // ignore
    }
    return null;
  }

  function getConfig() {
    const stored = getStoredConfig() || {};
    const rawKey = String(stored.apiKey ?? env.ASSEMBLYAI_API_KEY ?? '').trim();
    const apiKey = encryptionSecret ? decryptSecret(rawKey, encryptionSecret) : rawKey;
    const model = String(stored.model || env.ASSEMBLYAI_MODEL || DEFAULT_LLM_MODEL).trim();
    const autoTranscribe =
      typeof stored.autoTranscribe === 'boolean' ? stored.autoTranscribe : true;
    const autoEmailReport =
      typeof stored.autoEmailReport === 'boolean' ? stored.autoEmailReport : true;
    const vocabulary =
      Array.isArray(stored.vocabulary) && stored.vocabulary.length > 0
        ? stored.vocabulary
        : parseVocabularyList(env.ASSEMBLYAI_VOCABULARY || DEFAULT_VOCABULARY.join(', '));
    const timeZone = String(stored.timeZone || env.APP_TIMEZONE || DEFAULT_TIMEZONE).trim();
    return { apiKey, model, autoTranscribe, autoEmailReport, vocabulary, timeZone };
  }

  function getPublicConfig() {
    const c = getConfig();
    return {
      provider: 'assemblyai',
      configured: Boolean(c.apiKey),
      hasApiKey: Boolean(c.apiKey),
      maskedKey: c.apiKey ? `${c.apiKey.slice(0, 4)}••••${c.apiKey.slice(-4)}` : '',
      model: c.model,
      autoTranscribe: c.autoTranscribe,
      autoEmailReport: c.autoEmailReport,
      vocabulary: c.vocabulary,
      timeZone: c.timeZone,
    };
  }

  function saveConfig(input = {}) {
    const prev = getConfig();
    const vocab =
      input.vocabulary !== undefined
        ? parseVocabularyList(input.vocabulary)
        : prev.vocabulary;
    const plainApiKey =
      input.apiKey && !String(input.apiKey).includes('••••')
        ? String(input.apiKey).trim()
        : prev.apiKey;
    const next = {
      apiKey: encryptionSecret ? encryptSecret(plainApiKey, encryptionSecret) : plainApiKey,
      model: String(input.model || prev.model || DEFAULT_LLM_MODEL).trim(),
      autoTranscribe:
        typeof input.autoTranscribe === 'boolean' ? input.autoTranscribe : prev.autoTranscribe,
      autoEmailReport:
        typeof input.autoEmailReport === 'boolean' ? input.autoEmailReport : prev.autoEmailReport,
      vocabulary: vocab.length > 0 ? vocab : DEFAULT_VOCABULARY,
      timeZone: String(input.timeZone || prev.timeZone || DEFAULT_TIMEZONE).trim(),
    };
    db.prepare(
      `INSERT INTO app_settings (key, value, updated_at)
       VALUES ('ai', ?, ?)
       ON CONFLICT(key) DO UPDATE SET value = excluded.value, updated_at = excluded.updated_at`
    ).run(JSON.stringify(next), new Date().toISOString());
    return getPublicConfig();
  }

  async function testConnection() {
    const cfg = getConfig();
    if (!cfg.apiKey) {
      return { ok: false, error: 'AssemblyAI API key is not configured yet.' };
    }
    try {
      const res = await fetchImpl(`${ASSEMBLY_API_BASE}/transcript?limit=1`, {
        headers: { Authorization: cfg.apiKey },
      });
      if (!res.ok) {
        const text = await res.text().catch(() => '');
        return {
          ok: false,
          error: `AssemblyAI rejected API key (HTTP ${res.status}): ${text.slice(0, 140)}`,
        };
      }
      return { ok: true, message: `Connected to AssemblyAI (${cfg.model} ready).` };
    } catch (err) {
      return { ok: false, error: `Could not reach AssemblyAI: ${err.message}` };
    }
  }

  async function resolveAudioUrlForAssembly(key, apiKey) {
    if (store.mode === 's3') {
      const { url } = await store.getPlaybackUrl({ key, download: false });
      return url;
    }
    const filePath = store.resolveLocalFile(key);
    const buf = fs.readFileSync(filePath);
    const uploadRes = await fetchImpl(`${ASSEMBLY_API_BASE}/upload`, {
      method: 'POST',
      headers: {
        Authorization: apiKey,
        'Content-Type': 'application/octet-stream',
      },
      body: buf,
    });
    if (!uploadRes.ok) {
      throw new Error(`AssemblyAI audio upload failed (${uploadRes.status})`);
    }
    const uploadData = await uploadRes.json();
    return uploadData.upload_url;
  }

  async function transcribeWithAssembly(audioUrl, apiKey, wordBoost = []) {
    const boostClean = [...new Set(wordBoost.map((w) => String(w || '').trim()).filter((w) => w.length >= 2))].slice(
      0,
      100
    );
    const payload = {
      audio_url: audioUrl,
      speaker_labels: true,
      language_detection: true,
      punctuate: true,
      format_text: true,
      ...(boostClean.length > 0 ? { word_boost: boostClean, boost_param: 'high' } : {}),
    };

    const createRes = await fetchImpl(`${ASSEMBLY_API_BASE}/transcript`, {
      method: 'POST',
      headers: {
        Authorization: apiKey,
        'Content-Type': 'application/json',
      },
      body: JSON.stringify(payload),
    });
    const created = await createRes.json().catch(() => ({}));
    if (!createRes.ok || !created.id) {
      throw new Error(created.error || `AssemblyAI submit failed (HTTP ${createRes.status})`);
    }

    const transcriptId = created.id;
    const maxPolls = 180;

    for (let i = 0; i < maxPolls; i++) {
      const pollRes = await fetchImpl(`${ASSEMBLY_API_BASE}/transcript/${transcriptId}`, {
        headers: { Authorization: apiKey },
      });
      const data = await pollRes.json().catch(() => ({}));
      if (!pollRes.ok) {
        throw new Error(data.error || `AssemblyAI poll failed (HTTP ${pollRes.status})`);
      }
      if (data.status === 'completed') {
        const rawUtterances = Array.isArray(data.utterances) ? data.utterances : [];
        let utterances = [];
        for (const u of rawUtterances) {
          if (!String(u.text || '').trim()) continue;
          utterances.push(...splitLongUtterance(u));
        }

        if (utterances.length === 0 && String(data.text || '').trim()) {
          const endMs = Math.round((Number(data.audio_duration) || 0) * 1000);
          utterances = splitLongUtterance({
            speaker: 'A',
            start: 0,
            end: endMs,
            text: String(data.text).trim(),
            words: Array.isArray(data.words) ? data.words : [],
          });
        }

        return {
          transcriptId,
          text: String(data.text || '').trim(),
          language: data.language_code || 'en',
          audioDuration: Number(data.audio_duration) || 0,
          utterances,
        };
      }
      if (data.status === 'error') {
        throw new Error(data.error || 'AssemblyAI transcription failed');
      }
      await new Promise((r) => setTimeout(r, pollIntervalMs));
    }

    throw new Error('AssemblyAI transcription timed out');
  }

  async function generateReportWithGateway({
    title,
    organizer,
    callParticipants = [],
    vocabulary = [],
    dateLabel,
    durationLabel,
    utterances,
    fullText,
    cfg,
  }) {
    const uniqueSpeakers = [...new Set(utterances.map((u) => u.speaker))];
    if (!fullText || utterances.length === 0) {
      const parts =
        callParticipants.length > 0
          ? callParticipants.map((name, idx) => ({
              speaker: `Speaker ${String.fromCharCode(65 + idx)}`,
              name,
              role: idx === 0 ? 'Organizer' : 'Participant',
            }))
          : organizer
            ? [{ speaker: 'Speaker A', name: organizer, role: 'Organizer' }]
            : [];
      return {
        summary: 'No spoken dialogue was detected in this recording.',
        participants: parts,
        keyDecisions: [],
        actionItems: [],
        suggestedSpeakerMap: {},
      };
    }

    const transcriptBlock = utterances
      .slice(0, 400)
      .map((u) => `[${u.start} - ${u.end}] ${u.speaker}: ${u.text}`)
      .join('\n');

    const systemPrompt = `You are Recaply's executive meeting analyst. Given a meeting transcript with speaker labels and the real participant names from the call, generate a crisp, accurate Recaply Meeting Report in strict JSON ONLY (no markdown, no explanation).

Return ONLY valid JSON matching this exact schema:
{
  "summary": "2 to 3 clear sentences summarizing what the meeting covered, core topics, and outcomes. Use the speaker's real name if known.",
  "participants": [
    { "speaker": "Speaker A", "name": "Real participant name", "role": "Role/team if clear from context, otherwise Participant" }
  ],
  "speakerMap": {
    "Speaker A": "Real participant name"
  },
  "keyDecisions": [
    "Clear concise decision sentence 1.",
    "Clear concise decision sentence 2."
  ],
  "actionItems": [
    { "task": "Short task title", "owner": "Real participant name or Speaker label", "deadline": "Date or timeframe if mentioned, otherwise TBD" }
  ]
}

Rules:
- Map speaker labels (Speaker A, Speaker B, ...) to the real call participant names whenever possible. If only 1 speaker spoke and an Organizer or Call Participant is listed, map Speaker A to the Organizer/Presenter's real name.
- Include ALL known Call Participants in the "participants" array even if some only listened.
- Fix obvious speech-to-text mishearings using the Custom Vocabulary list (for example, if a product/service name like "Endovantone" or "RDS" was phonetically transcribed as "Endo21", "Endo 1.1", "end of the network", or "our place", write the correct term in the summary, decisions, and action items!).
- Never fabricate decisions or deadlines that were not discussed.
- Keep wording crisp, professional, and executive-ready.`;

    const userPrompt = `Meeting Title: ${title}
Date: ${dateLabel}
Duration: ${durationLabel}
Organizer / Host: ${organizer}
Live Call Participants Captured from Meeting: ${callParticipants.length ? callParticipants.join(', ') : organizer}
Custom Vocabulary / Product Names: ${vocabulary.join(', ')}
Detected Speech Speakers: ${uniqueSpeakers.join(', ')}

Transcript:
${transcriptBlock}`;

    const models = [...new Set([cfg.model, ...FALLBACK_LLM_MODELS].filter(Boolean))];
    let data = null;
    let lastError = 'LLM Gateway request failed';

    for (const model of models) {
      const res = await fetchImpl(ASSEMBLY_LLM_URL, {
        method: 'POST',
        headers: {
          Authorization: cfg.apiKey,
          'Content-Type': 'application/json',
        },
        body: JSON.stringify({
          model,
          temperature: 0.2,
          max_tokens: 1500,
          messages: [
            { role: 'system', content: systemPrompt },
            { role: 'user', content: userPrompt },
          ],
        }),
      });
      const json = await res.json().catch(() => ({}));
      if (res.ok && json?.choices?.[0]?.message?.content) {
        data = json;
        break;
      }
      const errDetail =
        json?.metadata?.errors?.[0] || json?.error?.message || json?.error || json?.message || `HTTP ${res.status}`;
      lastError = `LLM Gateway (${model}): ${errDetail}`;
    }

    if (!data) {
      throw new Error(lastError);
    }

    const content = data?.choices?.[0]?.message?.content || '';
    const parsed = extractJsonObject(content);
    if (!parsed) {
      return {
        summary: content.trim().slice(0, 600) || fullText.slice(0, 300),
        participants: uniqueSpeakers.map((sp) => ({ speaker: sp, name: sp, role: 'Participant' })),
        keyDecisions: [],
        actionItems: [],
        suggestedSpeakerMap: {},
      };
    }

    const suggestedSpeakerMap = {};
    if (parsed.speakerMap && typeof parsed.speakerMap === 'object') {
      for (const [k, v] of Object.entries(parsed.speakerMap)) {
        const cleanVal = String(v || '').trim();
        if (cleanVal && cleanVal !== k) suggestedSpeakerMap[k] = cleanVal;
      }
    }
    // Single-speaker smart fallback: if only Speaker A spoke and no name was mapped, use organizer/host name
    if (
      uniqueSpeakers.length === 1 &&
      !suggestedSpeakerMap[uniqueSpeakers[0]] &&
      organizer &&
      organizer !== 'Recaply Admin'
    ) {
      suggestedSpeakerMap[uniqueSpeakers[0]] = organizer;
    }

    return {
      summary: String(parsed.summary || '').trim() || 'Meeting completed.',
      participants: Array.isArray(parsed.participants)
        ? parsed.participants.map((p) => ({
            speaker: String(p.speaker || p.name || 'Speaker A').trim(),
            name: String(p.name || p.speaker || 'Speaker A').trim(),
            role: String(p.role || 'Participant').trim(),
          }))
        : uniqueSpeakers.map((sp) => ({ speaker: sp, name: suggestedSpeakerMap[sp] || sp, role: 'Participant' })),
      keyDecisions: Array.isArray(parsed.keyDecisions)
        ? parsed.keyDecisions.map((d) => String(d || '').trim()).filter(Boolean)
        : [],
      actionItems: Array.isArray(parsed.actionItems)
        ? parsed.actionItems
            .map((a) => ({
              task: String(a.task || a.text || '').trim(),
              owner: String(a.owner || 'Unassigned').trim(),
              deadline: String(a.deadline || 'TBD').trim(),
            }))
            .filter((a) => a.task)
        : [],
      suggestedSpeakerMap,
    };
  }

  async function sendReportEmailsForRow(row, report, utterances, recipientsOverride = null, baseUrl = publicBaseUrl) {
    const cfg = getConfig();
    let speakerMap = {};
    try {
      speakerMap = JSON.parse(row.speaker_map_json || '{}');
    } catch {
      speakerMap = {};
    }
    const resolved = applySpeakerMapToReport(report, utterances, speakerMap);
    const shares = db
      .prepare(`SELECT email FROM recording_shares WHERE recording_key = ?`)
      .all(row.object_key)
      .map((s) => s.email);

    let calendarRecipients = [];
    try {
      const calAttendees = JSON.parse(row.calendar_attendees_json || '[]');
      if (Array.isArray(calAttendees) && calAttendees.length > 0) {
        const calToken = db
          .prepare(`SELECT auto_email_policy FROM user_calendar_tokens WHERE user_id = ?`)
          .get(row.owner_id);
        let calCfg = {};
        try {
          const cfgRow = db.prepare(`SELECT value FROM app_settings WHERE key = 'google_calendar'`).get();
          if (cfgRow?.value) calCfg = JSON.parse(cfgRow.value);
        } catch {
          calCfg = {};
        }
        const policy = calToken?.auto_email_policy || calCfg.defaultEmailPolicy || 'internal';
        const internalDomain = calCfg.internalDomain || row.owner_email?.split('@')[1] || 'celestibia.com';
        calendarRecipients = selectCalendarRecipients({
          attendees: calAttendees,
          ownerEmail: row.owner_email,
          policy,
          internalDomain,
        });
      }
    } catch {
      calendarRecipients = [];
    }

    const recipients = recipientsOverride
      ? [...new Set(recipientsOverride.map((e) => String(e || '').trim().toLowerCase()).filter((e) => e.includes('@')))]
      : [...new Set([row.owner_email, ...shares, ...calendarRecipients].filter((e) => e && e.includes('@')))];

    const cleanBase = baseUrl.replace(/\/+$/, '');
    const watchUrl = `${cleanBase}/r/${row.share_token}`;
    const logoUrl = `${cleanBase}/logo.png`;
    const tz = row.time_zone || cfg.timeZone || DEFAULT_TIMEZONE;
    const dateLabel = formatDateLabel(row.created_at, tz);
    const durationLabel = formatDurationLabel(row.duration_seconds);
    const participantsCount =
      resolved.report?.participants?.length ||
      new Set(resolved.utterances.map((u) => u.displaySpeaker)).size ||
      1;

    const results = [];
    for (const to of recipients) {
      const r = await mail.sendMeetingReport({
        to,
        title: row.title,
        dateLabel,
        durationLabel,
        participantsCount,
        summary: resolved.report?.summary || '',
        participants: resolved.report?.participants || [],
        keyDecisions: resolved.report?.keyDecisions || [],
        actionItems: resolved.report?.actionItems || [],
        transcriptPreview: resolved.utterances.slice(0, 6),
        totalUtterances: resolved.utterances.length,
        watchUrl,
        logoUrl,
      });
      results.push({ to, ...r });
    }
    return results;
  }

  async function processRecordingByKey(key, baseUrl = publicBaseUrl, { sendEmail = null, forceRetranscribe = false } = {}) {
    const cfg = getConfig();
    if (!cfg.apiKey) return { skipped: true, reason: 'AssemblyAI API key not configured' };
    if (activeJobs.has(key)) return { skipped: true, reason: 'AI job already running' };

    const row = db.prepare(`SELECT * FROM recordings WHERE object_key = ?`).get(key);
    if (!row) return { skipped: true, reason: 'Recording not found' };

    activeJobs.add(key);
    try {
      let existingUtterances = [];
      let callParticipants = [];
      let existingSpeakerMap = {};
      try {
        existingUtterances = JSON.parse(row.transcript_json || '[]');
      } catch {
        existingUtterances = [];
      }
      try {
        callParticipants = JSON.parse(row.participants_json || '[]');
      } catch {
        callParticipants = [];
      }
      try {
        existingSpeakerMap = JSON.parse(row.speaker_map_json || '{}');
      } catch {
        existingSpeakerMap = {};
      }

      const wordBoost = [...cfg.vocabulary, ...callParticipants];
      const tz = row.time_zone || cfg.timeZone || DEFAULT_TIMEZONE;

      let tr;
      let durationSeconds = row.duration_seconds || 0;

      if (!forceRetranscribe && row.transcript && existingUtterances.length > 0) {
        db.prepare(`UPDATE recordings SET ai_status = 'summarizing', ai_error = '' WHERE object_key = ?`).run(key);
        tr = {
          transcriptId: row.ai_transcript_id || '',
          text: row.transcript,
          utterances: existingUtterances,
          audioDuration: durationSeconds,
        };
      } else {
        db.prepare(`UPDATE recordings SET ai_status = 'transcribing', ai_error = '' WHERE object_key = ?`).run(key);
        const audioUrl = await resolveAudioUrlForAssembly(key, cfg.apiKey);
        tr = await transcribeWithAssembly(audioUrl, cfg.apiKey, wordBoost);
        durationSeconds =
          row.duration_seconds > 0 ? row.duration_seconds : Math.round(tr.audioDuration || 0);

        db.prepare(
          `UPDATE recordings
           SET ai_status = 'summarizing', ai_transcript_id = ?, transcript = ?, transcript_json = ?,
               duration_seconds = CASE WHEN duration_seconds = 0 THEN ? ELSE duration_seconds END
           WHERE object_key = ?`
        ).run(tr.transcriptId, tr.text, JSON.stringify(tr.utterances), durationSeconds, key);
      }

      const generated = await generateReportWithGateway({
        title: row.title,
        organizer: row.owner_name || row.owner_email,
        callParticipants,
        vocabulary: cfg.vocabulary,
        dateLabel: formatDateLabel(row.created_at, tz),
        durationLabel: formatDurationLabel(durationSeconds),
        utterances: tr.utterances,
        fullText: tr.text,
        cfg,
      });

      const { suggestedSpeakerMap = {}, ...report } = generated;
      const mergedSpeakerMap = { ...suggestedSpeakerMap, ...existingSpeakerMap };

      const completedAt = new Date().toISOString();

      let existingManualActions = [];
      try {
        existingManualActions = JSON.parse(row.action_items_json || '[]');
      } catch {
        existingManualActions = [];
      }
      const nextActionsJson =
        existingManualActions.length > 0
          ? row.action_items_json
          : JSON.stringify(
              (report.actionItems || []).map((a) => ({
                text: `${a.task}${a.owner && a.owner !== 'Unassigned' ? ` (${a.owner})` : ''}${a.deadline && a.deadline !== 'TBD' ? ` — ${a.deadline}` : ''}`,
                done: false,
              }))
            );

      db.prepare(
        `UPDATE recordings
         SET ai_status = 'completed', ai_error = '', ai_report_json = ?, speaker_map_json = ?,
             ai_completed_at = ?, action_items_json = ?
         WHERE object_key = ?`
      ).run(JSON.stringify(report), JSON.stringify(mergedSpeakerMap), completedAt, nextActionsJson, key);

      const shouldEmail = sendEmail !== null ? Boolean(sendEmail) : cfg.autoEmailReport;
      if (shouldEmail) {
        const freshRow = db.prepare(`SELECT * FROM recordings WHERE object_key = ?`).get(key);
        if (freshRow) {
          await sendReportEmailsForRow(freshRow, report, tr.utterances, null, baseUrl);
        }
      }

      return { ok: true, report, utterances: tr.utterances, speakerMap: mergedSpeakerMap };
    } catch (err) {
      db.prepare(`UPDATE recordings SET ai_status = 'failed', ai_error = ? WHERE object_key = ?`).run(
        String(err.message || err).slice(0, 500),
        key
      );
      return { ok: false, error: err.message };
    } finally {
      activeJobs.delete(key);
    }
  }

  return {
    get configured() {
      return Boolean(getConfig().apiKey);
    },
    shouldAutoTranscribe() {
      const c = getConfig();
      return Boolean(c.apiKey && c.autoTranscribe);
    },
    getPublicConfig,
    saveConfig,
    testConnection,
    processRecordingByKey,
    sendReportEmailsForRow,
  };
}

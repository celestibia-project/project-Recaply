import { extractMeetingLinksFromText } from './platforms.js';

function decodeBase64Url(str = '') {
  if (!str) return '';
  const base64 = str.replace(/-/g, '+').replace(/_/g, '/');
  try {
    return decodeURIComponent(
      atob(base64)
        .split('')
        .map((c) => '%' + ('00' + c.charCodeAt(0).toString(16)).slice(-2))
        .join('')
    );
  } catch {
    try {
      return atob(base64);
    } catch {
      return '';
    }
  }
}

function collectPayloadText(payload, acc = []) {
  if (!payload) return acc;
  if (payload.body?.data) {
    acc.push(decodeBase64Url(payload.body.data));
  }
  if (Array.isArray(payload.parts)) {
    for (const part of payload.parts) {
      collectPayloadText(part, acc);
    }
  }
  return acc;
}

function getHeader(headers = [], name) {
  const target = name.toLowerCase();
  return headers.find((h) => h.name?.toLowerCase() === target)?.value || '';
}

function extractEmailAddress(raw = '') {
  const m = raw.match(/<([^>]+)>/);
  return (m ? m[1] : raw).trim();
}

export function parseGmailMessage(msg) {
  if (!msg?.payload) return null;
  const headers = msg.payload.headers || [];
  const subject = getHeader(headers, 'Subject').replace(/^(Invitation:|Updated invitation:|Re:|Fwd:)\s*/i, '').trim() || 'Meeting Invite';
  const from = extractEmailAddress(getHeader(headers, 'From'));
  const to = getHeader(headers, 'To')
    .split(',')
    .map(extractEmailAddress)
    .filter(Boolean);
  const dateHeader = getHeader(headers, 'Date');
  const bodyText = [msg.snippet || '', ...collectPayloadText(msg.payload)].join('\n');
  const links = extractMeetingLinksFromText(bodyText);
  if (links.length === 0) return null;

  const primary = links[0];
  return {
    id: `gmail-${msg.id}`,
    title: subject,
    platform: primary.platform,
    meetingCode: primary.meetingCode,
    meetingUrl: primary.originalUrl,
    organizer: from || 'Unknown organizer',
    attendees: Array.from(new Set([from, ...to].filter(Boolean))).slice(0, 12),
    startTime: dateHeader ? new Date(dateHeader).toISOString() : new Date().toISOString(),
    source: 'gmail',
  };
}

export function parseCalendarEvent(evt) {
  const textToSearch = [
    evt.hangoutLink || '',
    evt.location || '',
    evt.description || '',
    ...(evt.conferenceData?.entryPoints || []).map((e) => e.uri || ''),
  ].join('\n');
  const links = extractMeetingLinksFromText(textToSearch);
  if (links.length === 0) return null;

  const primary = links[0];
  return {
    id: `cal-${evt.id}`,
    title: evt.summary || 'Scheduled Meeting',
    platform: primary.platform,
    meetingCode: primary.meetingCode,
    meetingUrl: primary.originalUrl,
    organizer: evt.organizer?.email || 'Unknown organizer',
    attendees: (evt.attendees || []).map((a) => a.email).filter(Boolean).slice(0, 15),
    startTime: evt.start?.dateTime || evt.start?.date || new Date().toISOString(),
    source: 'calendar',
  };
}

export async function getGoogleToken(interactive = false) {
  const manifest = chrome.runtime.getManifest();
  const clientId = manifest?.oauth2?.client_id || '';
  if (!clientId || clientId.startsWith('REPLACE_WITH_')) {
    throw new Error(
      'Google OAuth Client ID is not configured yet. Add your Chrome Extension OAuth Client ID in extension/manifest.json.'
    );
  }
  return new Promise((resolve, reject) => {
    chrome.identity.getAuthToken({ interactive }, (token) => {
      if (chrome.runtime.lastError || !token) {
        reject(new Error(chrome.runtime.lastError?.message || 'Google sign-in cancelled'));
        return;
      }
      resolve(token);
    });
  });
}

export async function revokeGoogleToken(token) {
  if (!token) return;
  await new Promise((resolve) => {
    chrome.identity.removeCachedAuthToken({ token }, () => resolve());
  });
  try {
    await fetch(`https://accounts.google.com/o/oauth2/revoke?token=${encodeURIComponent(token)}`);
  } catch {
    // best-effort revoke
  }
}

export async function fetchGoogleEmail(token) {
  const res = await fetch('https://www.googleapis.com/oauth2/v2/userinfo', {
    headers: { Authorization: `Bearer ${token}` },
  });
  if (!res.ok) return '';
  const data = await res.json();
  return data.email || '';
}

export async function syncGmailAndCalendarInvites(token) {
  const headers = { Authorization: `Bearer ${token}` };
  const merged = new Map();

  // 1. Google Calendar upcoming events (most accurate start times + attendees)
  try {
    const timeMin = new Date(Date.now() - 60 * 60 * 1000).toISOString();
    const calUrl =
      `https://www.googleapis.com/calendar/v3/calendars/primary/events?` +
      new URLSearchParams({
        timeMin,
        maxResults: '15',
        singleEvents: 'true',
        orderBy: 'startTime',
      });
    const calRes = await fetch(calUrl, { headers });
    if (calRes.ok) {
      const calData = await calRes.json();
      for (const evt of calData.items || []) {
        const parsed = parseCalendarEvent(evt);
        if (parsed) merged.set(`${parsed.platform}:${parsed.meetingCode}`, parsed);
      }
    }
  } catch {
    // continue to Gmail fallback
  }

  // 2. Gmail API recent meeting invites
  try {
    const query = '("meet.google.com" OR "zoom.us/j" OR "zoom.us/wc" OR "teams.microsoft.com" OR filename:ics) newer_than:14d';
    const listUrl =
      `https://www.googleapis.com/gmail/v1/users/me/messages?` +
      new URLSearchParams({ q: query, maxResults: '12' });
    const listRes = await fetch(listUrl, { headers });
    if (listRes.ok) {
      const listData = await listRes.json();
      const details = await Promise.all(
        (listData.messages || []).map(async (m) => {
          const r = await fetch(
            `https://www.googleapis.com/gmail/v1/users/me/messages/${encodeURIComponent(m.id)}?format=full`,
            { headers }
          );
          return r.ok ? r.json() : null;
        })
      );
      for (const msg of details) {
        const parsed = parseGmailMessage(msg);
        if (!parsed) continue;
        const key = `${parsed.platform}:${parsed.meetingCode}`;
        if (!merged.has(key)) merged.set(key, parsed);
      }
    }
  } catch {
    // ignore Gmail errors if Calendar succeeded
  }

  return Array.from(merged.values()).sort((a, b) => a.startTime.localeCompare(b.startTime));
}

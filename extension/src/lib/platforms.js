export const DEFAULT_SETTINGS = {
  apiBaseUrl: 'https://recaply.celestibia.com',
  apiAuthToken: '',
  videoResolution: '1080p',
  chunkSizeMb: 5,
  dockBehavior: 'prompt', // 'prompt' | 'off'
  captureMode: 'screen', // 'screen' (Full Screen/Window + Meeting Audio) | 'tab' (Meeting Tab only)
  captureVideo: true,
  captureTabAudio: true,
  captureMic: true,
  meetingMicSync: true,
  aiNoiseSuppression: true,
  micDeviceId: '',
  micDeviceLabel: '',
};

export const PLATFORM_META = {
  meet: { id: 'meet', name: 'Google Meet', color: '#0D9488' },
  zoom: { id: 'zoom', name: 'Zoom Web', color: '#2563EB' },
  teams: { id: 'teams', name: 'MS Teams', color: '#6366F1' },
};

export function detectPlatformFromUrl(rawUrl = '') {
  if (!rawUrl) return null;
  let u;
  try {
    u = new URL(rawUrl);
  } catch {
    return null;
  }
  const host = u.hostname.toLowerCase();
  const pathname = u.pathname;

  if (host === 'meet.google.com' && /^\/[a-z]{3}-[a-z]{4}-[a-z]{3}/i.test(pathname)) {
    const code = pathname.slice(1).split('/')[0];
    return {
      platform: 'meet',
      label: 'Google Meet',
      meetingCode: code,
      normalizedUrl: `https://meet.google.com/${code}`,
    };
  }

  if (host.endsWith('zoom.us') && (/^\/wc\/\d+/i.test(pathname) || /^\/j\/\d+/i.test(pathname))) {
    const match = pathname.match(/^\/(?:wc|j)\/(\d+)/i);
    const code = match ? match[1] : '';
    return {
      platform: 'zoom',
      label: 'Zoom Web',
      meetingCode: code,
      normalizedUrl: `https://${host}/wc/${code}/join`,
    };
  }

  if (host === 'teams.microsoft.com' || host === 'teams.live.com') {
    return {
      platform: 'teams',
      label: 'MS Teams',
      meetingCode: pathname.slice(1, 32) || 'teams-call',
      normalizedUrl: rawUrl.split('#')[0],
    };
  }

  return null;
}

const MEETING_URL_REGEX =
  /https?:\/\/(?:meet\.google\.com\/[a-z]{3}-[a-z]{4}-[a-z]{3}|[a-z0-9.-]*zoom\.us\/(?:wc|j)\/\d+[^\s"'<>]*|teams\.(?:microsoft|live)\.com\/(?:l\/meetup-join|v2\/meet|meet)\/[^\s"'<>]*)/gi;

export function extractMeetingLinksFromText(text = '') {
  if (!text) return [];
  const matches = text.match(MEETING_URL_REGEX) || [];
  const seen = new Set();
  const results = [];
  for (const raw of matches) {
    const cleaned = raw.replace(/[).,;!?]+$/, '');
    const detected = detectPlatformFromUrl(cleaned);
    if (!detected) continue;
    const key = `${detected.platform}:${detected.meetingCode}`;
    if (seen.has(key)) continue;
    seen.add(key);
    results.push({ ...detected, originalUrl: cleaned });
  }
  return results;
}

export function formatDuration(totalSeconds = 0) {
  const s = Math.max(0, Math.floor(totalSeconds));
  const hrs = String(Math.floor(s / 3600)).padStart(2, '0');
  const mins = String(Math.floor((s % 3600) / 60)).padStart(2, '0');
  const secs = String(s % 60).padStart(2, '0');
  return `${hrs}:${mins}:${secs}`;
}

export function formatBytes(bytes = 0) {
  const n = Number(bytes) || 0;
  if (n < 1024) return `${n} B`;
  if (n < 1024 * 1024) return `${(n / 1024).toFixed(1)} KB`;
  if (n < 1024 * 1024 * 1024) return `${(n / (1024 * 1024)).toFixed(1)} MB`;
  return `${(n / (1024 * 1024 * 1024)).toFixed(2)} GB`;
}

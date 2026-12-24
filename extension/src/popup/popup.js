import { formatDuration } from '../lib/platforms.js';

const PLATFORM_SVGS = {
  meet: '<svg width="18" height="18" viewBox="0 0 24 24" fill="none"><rect x="3" y="6" width="12" height="12" rx="2.5" fill="#10B981"/><path d="M15 10l6-3.5v11L15 14v-4z" fill="#34D399"/></svg>',
  zoom: '<svg width="18" height="18" viewBox="0 0 24 24" fill="none"><rect x="2" y="6" width="14" height="12" rx="3" fill="#1D63ED"/><path d="M16 10l6-3v10l-6-3v-4z" fill="#60A5FA"/></svg>',
  teams: '<svg width="18" height="18" viewBox="0 0 24 24" fill="none"><rect x="3" y="5" width="13" height="14" rx="2.5" fill="#6366F1"/><path d="M7.5 9.5h4M9.5 9.5v5" stroke="#FFF" stroke-width="1.8" stroke-linecap="round"/><circle cx="18.5" cy="9" r="2.2" fill="#818CF8"/></svg>',
  generic: '<svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="#1D63ED" stroke-width="2"><rect x="3" y="5" width="18" height="14" rx="3"/><circle cx="12" cy="12" r="2.5"/></svg>',
};

let currentData = null;
let micNudgeChecked = false;
let lastRenderedPlatformKey = '';
let lastRenderedHighlightsKey = '';

// Smooth 60fps interpolated audio visualizer state
const BAR_COUNT = 24;
const smoothTab = new Array(BAR_COUNT).fill(0.15);
const smoothMic = new Array(BAR_COUNT).fill(0.15);
let animPhase = 0;

function send(type, payload = {}) {
  return new Promise((resolve) => {
    chrome.runtime.sendMessage({ type, ...payload }, (res) => resolve(res || { ok: false }));
  });
}

function escapeHtml(str = '') {
  return String(str).replaceAll('&', '&amp;').replaceAll('<', '&lt;').replaceAll('>', '&gt;').replaceAll('"', '&quot;');
}

function showAlert(msg, isError = false) {
  const el = document.getElementById('alert-banner');
  if (!msg) return el.classList.add('hidden');
  el.textContent = msg;
  el.className = isError ? 'alert error' : 'alert';
}

async function updateMicNudge() {
  const nudge = document.getElementById('mic-nudge');
  if (!currentData?.settings?.captureMic) return nudge.classList.add('hidden');
  try {
    const status = await navigator.permissions.query({ name: 'microphone' });
    nudge.classList.toggle('hidden', status.state === 'granted');
  } catch {
    nudge.classList.add('hidden');
  }
}

function animateWaveformLoop() {
  const canvas = document.getElementById('waveform');
  if (canvas && !document.getElementById('view-recorder').classList.contains('hidden')) {
    const ctx = canvas.getContext('2d');
    const w = canvas.width;
    const h = canvas.height;
    ctx.clearRect(0, 0, w, h);

    const st = currentData?.state;
    const isRecording = st?.status === 'recording';
    const isPaused = st?.status === 'paused';
    const targetTab = st?.tabBars || st?.audioBars || [];
    const targetMic = st?.micBars || st?.audioBars || [];

    const gap = 5;
    const barW = Math.max(3, Math.floor((w - gap * (BAR_COUNT - 1)) / BAR_COUNT));

    for (let i = 0; i < BAR_COUNT; i++) {
      let desiredTab;
      let desiredMic;

      if (isRecording) {
        // Show 100% truthful live audio signal — no fake ripple hiding silence!
        const liveT = targetTab[i] || 0;
        const liveM = st?.meetingMicMuted ? 0 : (targetMic[i] || 0);
        desiredTab = Math.min(1, Math.max(0.08, liveT * 1.35));
        desiredMic = Math.min(1, Math.max(0.08, liveM * 1.35));
      } else if (isPaused) {
        desiredTab = 0.14;
        desiredMic = 0.14;
      } else {
        // Gentle breathing wave when Ready to capture
        desiredTab = 0.22 + 0.18 * Math.sin(animPhase + i * 0.35);
        desiredMic = 0.20 + 0.16 * Math.cos(animPhase * 0.9 + i * 0.32);
      }

      smoothTab[i] += (desiredTab - smoothTab[i]) * 0.24;
      smoothMic[i] += (desiredMic - smoothMic[i]) * 0.24;

      const x = i * (barW + gap);
      const tabH = Math.max(4, smoothTab[i] * 17);
      const micH = Math.max(4, smoothMic[i] * 16);

      ctx.fillStyle = isRecording ? '#1D63ED' : isPaused ? '#F59E0B' : '#93C5FD';
      ctx.beginPath();
      ctx.roundRect(x, 18 - tabH, barW, tabH, 2);
      ctx.fill();

      ctx.fillStyle = isRecording
        ? (st?.meetingMicMuted ? '#CBD5E1' : '#10B981')
        : isPaused
          ? '#FCD34D'
          : '#6EE7B7';
      ctx.beginPath();
      ctx.roundRect(x, 22, barW, micH, 2);
      ctx.fill();
    }

    animPhase += isRecording ? 0.12 : 0.045;
  }

  requestAnimationFrame(animateWaveformLoop);
}

function renderState() {
  if (!currentData) return;
  const { state, settings, auth, activeTab, updateInfo, version } = currentData;
  document.getElementById('ext-ver-foot').textContent = `v${version || '2.1.0'}`;

  const updEl = document.getElementById('update-banner');
  if (updateInfo?.updateAvailable) {
    document.getElementById('update-banner-text').textContent = `Update v${updateInfo.latestVersion} available`;
    updEl.classList.remove('hidden');
  } else {
    updEl.classList.add('hidden');
  }

  const loggedIn = Boolean(auth?.token && auth?.user);
  document.getElementById('view-login').classList.toggle('hidden', loggedIn);
  document.getElementById('view-recorder').classList.toggle('hidden', !loggedIn);
  document.getElementById('status-pill').classList.toggle('hidden', !loggedIn);
  document.getElementById('btn-mic-picker').classList.toggle('hidden', !loggedIn);
  document.getElementById('btn-logout').classList.toggle('hidden', !loggedIn);
  // Security/UX: Never show "Open Your Recordings" while signed out!
  document.getElementById('btn-open-web').classList.toggle('hidden', !loggedIn);
  document.getElementById('btn-web-login').classList.toggle('hidden', loggedIn);

  if (!loggedIn) return;

  document.getElementById('user-badge').textContent = (auth.user.name || auth.user.email).split(' ')[0];

  const pill = document.getElementById('status-pill');
  const pillText = document.getElementById('status-pill-text');
  const timerDot = document.getElementById('timer-dot');

  if (state.status === 'recording') {
    pill.className = 'pill pill-live';
    pillText.textContent = 'Recording';
    timerDot.className = 'timer-dot live';
  } else if (state.status === 'paused') {
    pill.className = 'pill pill-paused';
    pillText.textContent = 'Paused';
    timerDot.className = 'timer-dot paused';
  } else if (state.status === 'finalizing') {
    pill.className = 'pill pill-paused';
    pillText.textContent = 'Saving...';
    timerDot.className = 'timer-dot paused';
  } else {
    pill.className = 'pill pill-ready';
    pillText.textContent = 'Ready';
    timerDot.className = 'timer-dot';
  }

  const meeting = state.status !== 'idle' && state.meeting ? state.meeting : null;
  const platKey = meeting?.platform || activeTab?.detected?.platform || 'generic';
  const platLabel = meeting?.platformLabel || activeTab?.detected?.label || 'Active Chrome Tab';
  const title = meeting?.title || activeTab?.title || 'Open Meet, Zoom Web, or Teams';

  if (lastRenderedPlatformKey !== platKey) {
    document.getElementById('platform-badge-icon').innerHTML = PLATFORM_SVGS[platKey] || PLATFORM_SVGS.generic;
    lastRenderedPlatformKey = platKey;
  }
  document.getElementById('platform-subtitle').textContent = platLabel;
  document.getElementById('meeting-title').textContent = title;

  document.getElementById('timer-display').textContent = formatDuration(state.elapsedSeconds);
  const audioDbEl = document.getElementById('audio-db');
  if (state.status === 'recording') {
    if (!state.micActive) {
      audioDbEl.textContent = `Meeting audio only · ${state.audioDb} dB`;
    } else if (state.meetingMicMuted) {
      audioDbEl.textContent = `Team live · Mic Muted (Synced)`;
    } else {
      const tag = state.rnnoiseActive ? 'AI Clean Mic' : 'Mic Live';
      audioDbEl.textContent = `Team + ${tag} · ${state.audioDb} dB`;
    }
  } else {
    audioDbEl.textContent = state.status === 'paused' ? 'Capture paused' : 'AI Clean Audio ready';
  }

  const activeMode = state.status !== 'idle' ? (state.captureMode || settings.captureMode || 'screen') : (settings.captureMode || 'screen');
  document.querySelectorAll('.mode-btn').forEach((btn) => {
    btn.classList.toggle('active', btn.dataset.mode === activeMode);
    btn.disabled = state.status !== 'idle';
  });

  const cloudDot = document.getElementById('cloud-dot');
  const cloudStatus = document.getElementById('cloud-status');
  if (state.status === 'finalizing') {
    cloudDot.className = 'cloud-dot syncing';
    cloudStatus.textContent = 'Saving your recording to Recaply...';
  } else if (state.status === 'recording' || state.status === 'paused') {
    cloudDot.className = state.uploading ? 'cloud-dot syncing' : 'cloud-dot';
    cloudStatus.textContent =
      state.captureMode === 'screen'
        ? 'Capturing full screen + meeting audio to Recaply'
        : 'Capturing meeting tab + clean audio to Recaply';
  } else {
    cloudDot.className = 'cloud-dot';
    cloudStatus.textContent =
      (settings.captureMode || 'screen') === 'screen'
        ? 'Tip: Pick "Entire Screen" in Chrome’s prompt to capture screen shares'
        : '1-click capture of active Meet, Zoom Web, or Teams tab';
  }

  document.querySelectorAll('.mode-btn').forEach((btn) => {
  btn.addEventListener('click', async () => {
    if (!currentData || currentData.state.status !== 'idle') return;
    const captureMode = btn.dataset.mode;
    const res = await send('SAVE_SETTINGS', { settings: { captureMode } });
    if (res.ok) {
      currentData.settings = res.settings;
      renderState();
    }
  });
});

document.querySelectorAll('.source-card').forEach((card) => {
    card.classList.toggle('active', Boolean(settings[card.dataset.source]));
  });
  const micSubEl = document.getElementById('mic-source-sub');
  if (micSubEl) {
    if (!settings.captureMic) {
      micSubEl.textContent = 'Tab audio only';
    } else if (settings.micDeviceLabel) {
      const shortName = settings.micDeviceLabel.replace(/\s*\(.*?\)\s*/g, '').trim().slice(0, 16);
      micSubEl.textContent = shortName || 'AI Noise Filter';
    } else {
      micSubEl.textContent = 'AI Noise Filter';
    }
  }

  const isBusy = state.status !== 'idle';
  document.getElementById('actions-idle').classList.toggle('hidden', isBusy);
  document.getElementById('actions-active').classList.toggle('hidden', !isBusy);
  document.getElementById('btn-pause').textContent = state.status === 'paused' ? 'Resume' : 'Pause';
  document.getElementById('btn-stop').disabled = state.status === 'finalizing';

  const markers = state.markers || [];
  const highlightsKey = markers.map((m) => `${m.time}:${m.label}`).join('|');
  if (highlightsKey !== lastRenderedHighlightsKey) {
    lastRenderedHighlightsKey = highlightsKey;
    document.getElementById('highlights-card').classList.toggle('hidden', markers.length === 0);
    document.getElementById('highlights-count').textContent = `${markers.length} saved`;
    document.getElementById('highlights-list').innerHTML = markers
      .slice(0, 4)
      .map((m) => `<div class="highlight-item"><span class="highlight-ts mono">${m.time}</span><span>${escapeHtml(m.label)}</span></div>`)
      .join('');
  }

  if (state.lastError) showAlert(state.lastError, true);
  else if (state.micWarning) showAlert(state.micWarning, false);
  else showAlert('');

  if (!micNudgeChecked) {
    micNudgeChecked = true;
    updateMicNudge();
  }
}

async function refresh() {
  const res = await send('GET_FULL_STATE');
  if (res.ok) {
    currentData = res;
    renderState();
  }
}

document.getElementById('form-ext-login').addEventListener('submit', async (e) => {
  e.preventDefault();
  const errEl = document.getElementById('login-error');
  errEl.classList.add('hidden');
  const btn = document.getElementById('btn-ext-login');
  btn.disabled = true;
  const res = await send('LOGIN_USER', {
    email: document.getElementById('ext-email').value.trim(),
    password: document.getElementById('ext-password').value,
  });
  btn.disabled = false;
  if (!res.ok) {
    errEl.textContent = res.error || 'Invalid email or password';
    errEl.classList.remove('hidden');
  } else {
    await refresh();
  }
});

document.getElementById('btn-logout').addEventListener('click', async () => {
  await send('LOGOUT_USER');
  await refresh();
});

// Always open dedicated /forgot-password?logout=1 so it NEVER falls into a stale web session!
document.getElementById('btn-forgot-link').addEventListener('click', () =>
  send('OPEN_WEB_APP', { path: '/forgot-password?logout=1' })
);
document.getElementById('btn-web-login').addEventListener('click', () =>
  send('OPEN_WEB_APP', { path: '/?logout=1' })
);
document.getElementById('btn-open-web').addEventListener('click', () =>
  send('OPEN_WEB_APP', { path: '/' })
);
document.getElementById('btn-nudge-mic').addEventListener('click', () => send('OPEN_MIC_SETTINGS'));
document.getElementById('btn-mic-picker').addEventListener('click', () => send('OPEN_MIC_SETTINGS'));
document.getElementById('btn-download-update').addEventListener('click', async () => {
  const ver = currentData?.updateInfo?.latestVersion;
  const url = currentData?.updateInfo?.downloadUrl || 'https://recaply.celestibia.com/v1/extension/download/recaply-extension.zip';
  await send('DISMISS_UPDATE', { version: ver });
  document.getElementById('update-banner').classList.add('hidden');
  chrome.tabs.create({ url });
});

document.querySelectorAll('.mode-btn').forEach((btn) => {
  btn.addEventListener('click', async () => {
    if (!currentData || currentData.state.status !== 'idle') return;
    const captureMode = btn.dataset.mode;
    const res = await send('SAVE_SETTINGS', { settings: { captureMode } });
    if (res.ok) {
      currentData.settings = res.settings;
      renderState();
    }
  });
});

document.querySelectorAll('.source-card').forEach((card) => {
  card.addEventListener('click', async () => {
    if (!currentData || currentData.state.status !== 'idle') return;
    const key = card.dataset.source;
    const res = await send('SAVE_SETTINGS', { settings: { [key]: !currentData.settings[key] } });
    if (res.ok) {
      currentData.settings = res.settings;
      renderState();
    }
  });
});

document.getElementById('btn-start').addEventListener('click', async () => {
  const btn = document.getElementById('btn-start');
  btn.disabled = true;
  showAlert('');
  const res = await send('START_RECORDING');
  btn.disabled = false;
  if (!res.ok) showAlert(res.error || 'Could not start recording', true);
  else await refresh();
});

document.getElementById('btn-pause').addEventListener('click', async () => {
  const paused = currentData?.state?.status === 'paused';
  await send(paused ? 'RESUME_RECORDING' : 'PAUSE_RECORDING');
  await refresh();
});

document.getElementById('btn-mark').addEventListener('click', async () => {
  await send('ADD_MARKER');
  await refresh();
});

document.getElementById('btn-stop').addEventListener('click', async () => {
  const res = await send('STOP_RECORDING');
  if (!res.ok) showAlert(res.error || 'Error saving recording', true);
  await refresh();
});

chrome.runtime.onMessage.addListener((msg) => {
  if (msg?.type === 'STATE_UPDATED' && currentData) {
    currentData.state = msg.state;
    renderState();
  }
});

requestAnimationFrame(animateWaveformLoop);
refresh();

import { DEFAULT_SETTINGS, detectPlatformFromUrl, formatDuration } from '../lib/platforms.js';

const OFFSCREEN_URL = 'src/offscreen/offscreen.html';
const ALARM_UPDATE_CHECK = 'recaply-update-check';

let state = {
  status: 'idle',
  tabId: null,
  recordingId: null,
  meeting: null,
  elapsedSeconds: 0,
  bucket: '',
  key: '',
  mode: 's3',
  partsSynced: 0,
  uploading: false,
  totalBytesUploaded: 0,
  audioDb: -60,
  audioBars: new Array(24).fill(0.05),
  tabBars: new Array(24).fill(0.05),
  micBars: new Array(24).fill(0.05),
  micActive: false,
  tabAudioActive: false,
  meetingMicMuted: false,
  meetingMicDetected: false,
  micGateOpen: false,
  markers: [],
  micWarning: null,
  lastError: null,
};

let tickInterval = null;

async function getSettings() {
  const res = await chrome.storage.local.get(['settings']);
  return { ...DEFAULT_SETTINGS, ...(res.settings || {}) };
}

async function saveSettings(partial) {
  const current = await getSettings();
  const next = { ...current, ...partial };
  await chrome.storage.local.set({ settings: next });
  return next;
}

async function getAuthSession() {
  const res = await chrome.storage.local.get(['authToken', 'authUser']);
  return {
    token: res.authToken || '',
    user: res.authUser || null,
  };
}

async function saveAuthSession(token, user) {
  await chrome.storage.local.set({ authToken: token || '', authUser: user || null });
}

async function sendExtensionHeartbeat(tokenOverride = '') {
  const auth = await getAuthSession();
  const token = tokenOverride || auth.token;
  if (!token) return;
  const settings = await getSettings();
  const base = settings.apiBaseUrl.replace(/\/+$/, '');
  const version = chrome.runtime.getManifest().version;
  try {
    const res = await fetch(`${base}/v1/auth/extension-heartbeat`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${token}`,
      },
      body: JSON.stringify({ version }),
    });
    if (res.status === 401) {
      await saveAuthSession('', null);
    } else if (res.ok) {
      const data = await res.json().catch(() => null);
      if (data?.user) await saveAuthSession(token, data.user);
    }
  } catch {
    // offline
  }
}

async function notifyWebTabsLogin(token, user) {
  try {
    const tabs = await chrome.tabs.query({
      url: ['https://recaply.celestibia.com/*', 'http://localhost:8787/*'],
    });
    for (const tab of tabs) {
      chrome.tabs.sendMessage(tab.id, { type: 'PUSH_EXTENSION_LOGIN', token, user }).catch(() => {});
    }
  } catch {
    // ignore
  }
}

async function pullAuthFromOpenWebTab() {
  try {
    const tabs = await chrome.tabs.query({
      url: ['https://recaply.celestibia.com/*', 'http://localhost:8787/*'],
    });
    for (const tab of tabs) {
      const res = await chrome.tabs.sendMessage(tab.id, { type: 'READ_WEB_SESSION' }).catch(() => null);
      if (res?.token) {
        await saveAuthSession(res.token, res.user || null);
        await sendExtensionHeartbeat(res.token);
        return await getAuthSession();
      }
    }
  } catch {
    // ignore
  }
  return { token: '', user: null };
}

async function notifyWebTabsLogout() {
  try {
    const tabs = await chrome.tabs.query({
      url: ['https://recaply.celestibia.com/*', 'http://localhost:8787/*'],
    });
    for (const tab of tabs) {
      chrome.tabs.sendMessage(tab.id, { type: 'FORCE_WEB_LOGOUT' }).catch(() => {});
    }
  } catch {
    // ignore
  }
}

function compareSemver(a = '0.0.0', b = '0.0.0') {
  const pa = String(a).split('.').map(Number);
  const pb = String(b).split('.').map(Number);
  for (let i = 0; i < 3; i++) {
    if ((pa[i] || 0) !== (pb[i] || 0)) return (pa[i] || 0) - (pb[i] || 0);
  }
  return 0;
}

async function checkForExtensionUpdate() {
  const settings = await getSettings();
  const base = settings.apiBaseUrl.replace(/\/+$/, '');
  const currentVersion = chrome.runtime.getManifest().version;
  try {
    const res = await fetch(`${base}/v1/extension/latest`);
    if (!res.ok) return null;
    const data = await res.json();
    const stored = await chrome.storage.local.get(['dismissedUpdateVersion']);
    const isNewer = compareSemver(data.version, currentVersion) > 0;
    const dismissed = stored.dismissedUpdateVersion === data.version;
    const updateAvailable = isNewer && !dismissed;
    const info = {
      currentVersion,
      latestVersion: data.version,
      updateAvailable,
      downloadUrl: data.downloadUrl || `${base}/v1/extension/download/recaply-extension.zip`,
      releaseNotes: data.releaseNotes || '',
    };
    await chrome.storage.local.set({ extensionUpdateInfo: info });
    if (state.status === 'idle') {
      chrome.action.setBadgeText({ text: updateAvailable ? 'UPD' : '' });
      if (updateAvailable) chrome.action.setBadgeBackgroundColor({ color: '#1D63ED' });
    }
    return info;
  } catch {
    return null;
  }
}

function updateBadge() {
  if (state.status === 'recording') {
    chrome.action.setBadgeText({ text: 'REC' });
    chrome.action.setBadgeBackgroundColor({ color: '#E11D48' });
  } else if (state.status === 'paused') {
    chrome.action.setBadgeText({ text: 'PAU' });
    chrome.action.setBadgeBackgroundColor({ color: '#D97706' });
  } else if (state.status === 'finalizing') {
    chrome.action.setBadgeText({ text: 'SAV' });
    chrome.action.setBadgeBackgroundColor({ color: '#1D63ED' });
  } else {
    chrome.action.setBadgeText({ text: '' });
  }
}

function broadcastState() {
  chrome.runtime.sendMessage({ type: 'STATE_UPDATED', state }).catch(() => {});
  if (state.tabId) {
    chrome.tabs.sendMessage(state.tabId, { type: 'STATE_UPDATED', state }).catch(() => {});
  }
}

function startTimer() {
  stopTimer();
  tickInterval = setInterval(() => {
    if (state.status === 'recording') {
      state.elapsedSeconds += 1;
      broadcastState();
    }
  }, 1000);
}

function stopTimer() {
  if (tickInterval) {
    clearInterval(tickInterval);
    tickInterval = null;
  }
}

async function ensureOffscreenDocument() {
  const existing = await chrome.runtime.getContexts({
    contextTypes: ['OFFSCREEN_DOCUMENT'],
    documentUrls: [chrome.runtime.getURL(OFFSCREEN_URL)],
  });
  if (existing.length > 0) return;

  await chrome.offscreen.createDocument({
    url: OFFSCREEN_URL,
    reasons: ['USER_MEDIA', 'AUDIO_PLAYBACK'],
    justification: 'Capture active meeting tab video/audio, mix microphone, and upload to Recaply',
  });
}

async function closeOffscreenDocument() {
  try {
    await chrome.offscreen.closeDocument();
  } catch {
    // already closed
  }
}

function formatDefaultMeetingTitle(date = new Date()) {
  const formatted = date.toLocaleString('en-US', {
    month: 'short',
    day: 'numeric',
    hour: 'numeric',
    minute: '2-digit',
  });
  return `Meeting ${formatted}`;
}

function cleanTabTitle(rawTitle = '') {
  const trimmed = String(rawTitle || '')
    .replace(/\s*[-–—|]\s*(Google Meet|Zoom|Microsoft Teams)$/i, '')
    .trim();
  if (
    !trimmed ||
    /^meet\s*[-–—]?\s*[a-z]{3}-[a-z]{4}-[a-z]{3}$/i.test(trimmed) ||
    /^(google meet|meet|zoom|zoom meeting|microsoft teams|extensions|new tab)$/i.test(trimmed)
  ) {
    return formatDefaultMeetingTitle();
  }
  return trimmed;
}

async function getActiveTabInfo() {
  const [tab] = await chrome.tabs.query({ active: true, lastFocusedWindow: true });
  if (!tab) return null;
  const detected = detectPlatformFromUrl(tab.url || '');
  return {
    tabId: tab.id,
    url: tab.url || '',
    title: cleanTabTitle(tab.title),
    detected,
  };
}

async function startRecording({ tabId, titleOverride } = {}) {
  if (state.status !== 'idle') throw new Error('Recording is already in progress');
  const auth = await getAuthSession();
  if (!auth.token) throw new Error('Please sign in to Recaply first.');

  const settings = await getSettings();
  let targetTabId = tabId;
  let activeInfo = null;

  if (!targetTabId) {
    activeInfo = await getActiveTabInfo();
    if (!activeInfo?.tabId) throw new Error('No active Chrome tab found to record');
    targetTabId = activeInfo.tabId;
  } else {
    const tab = await chrome.tabs.get(targetTabId);
    const detected = detectPlatformFromUrl(tab.url || '');
    activeInfo = { tabId: tab.id, url: tab.url || '', title: cleanTabTitle(tab.title), detected };
  }

  const streamId = await chrome.tabCapture.getMediaStreamId({ targetTabId });
  await ensureOffscreenDocument();

  // Query current meeting mute state from Google Meet / Zoom / Teams before starting capture
  const initialMic = await chrome.tabs
    .sendMessage(targetTabId, { type: 'QUERY_MEETING_MIC_STATE' })
    .catch(() => ({ detected: false, muted: false }));

  const meeting = {
    title: titleOverride || activeInfo.title || formatDefaultMeetingTitle(),
    platform: activeInfo.detected?.platform || 'meet',
    platformLabel: activeInfo.detected?.label || 'Browser Tab',
    meetingUrl: activeInfo.url,
    organizer: auth.user?.name || auth.user?.email || 'You',
    isAudioOnly: !settings.captureVideo || settings.videoResolution === 'audio',
  };

  const offscreenRes = await chrome.runtime.sendMessage({
    target: 'offscreen',
    type: 'OFFSCREEN_START',
    payload: {
      streamId,
      captureVideo: settings.captureVideo,
      captureTabAudio: settings.captureTabAudio,
      captureMic: settings.captureMic,
      meetingMicSync: settings.meetingMicSync !== false,
      micDeviceId: settings.micDeviceId || '',
      initialMeetingMicMuted: Boolean(initialMic?.detected && initialMic?.muted),
      initialMeetingMicDetected: Boolean(initialMic?.detected),
      videoResolution: settings.videoResolution,
      apiBaseUrl: settings.apiBaseUrl,
      authToken: auth.token,
      chunkSizeMb: settings.chunkSizeMb,
      meeting,
    },
  });

  if (!offscreenRes?.ok) {
    await closeOffscreenDocument();
    throw new Error(offscreenRes?.error || 'Failed to start capture');
  }

  sendExtensionHeartbeat(auth.token).catch(() => {});

  state = {
    status: 'recording',
    tabId: targetTabId,
    recordingId: offscreenRes.data.recordingId,
    meeting,
    elapsedSeconds: 0,
    bucket: offscreenRes.data.bucket,
    key: offscreenRes.data.key,
    mode: offscreenRes.data.mode,
    partsSynced: 0,
    uploading: false,
    totalBytesUploaded: 0,
    audioDb: -48,
    audioBars: new Array(24).fill(0.08),
    tabBars: new Array(24).fill(0.08),
    micBars: new Array(24).fill(0.08),
    micActive: Boolean(offscreenRes.data.micActive),
    tabAudioActive: Boolean(offscreenRes.data.tabAudioActive),
    meetingMicMuted: Boolean(offscreenRes.data.meetingMicMuted),
    meetingMicDetected: Boolean(offscreenRes.data.meetingMicDetected),
    micGateOpen: false,
    markers: [],
    micWarning: offscreenRes.data.micWarning || null,
    lastError: null,
  };

  updateBadge();
  startTimer();
  broadcastState();
  return state;
}

async function pauseRecording() {
  if (state.status !== 'recording') return state;
  await chrome.runtime.sendMessage({ target: 'offscreen', type: 'OFFSCREEN_PAUSE' });
  state.status = 'paused';
  updateBadge();
  broadcastState();
  return state;
}

async function resumeRecording() {
  if (state.status !== 'paused') return state;
  await chrome.runtime.sendMessage({ target: 'offscreen', type: 'OFFSCREEN_RESUME' });
  state.status = 'recording';
  updateBadge();
  broadcastState();
  return state;
}

async function stopRecording() {
  if (state.status !== 'recording' && state.status !== 'paused') return null;

  const durationSeconds = state.elapsedSeconds;
  const markers = [...state.markers];
  const prevTabId = state.tabId;

  state.status = 'finalizing';
  updateBadge();
  broadcastState();
  stopTimer();

  try {
    const res = await chrome.runtime.sendMessage({
      target: 'offscreen',
      type: 'OFFSCREEN_STOP',
      payload: {
        durationSeconds,
        durationFormatted: formatDuration(durationSeconds),
        markers,
      },
    });
    await closeOffscreenDocument();

    state = {
      ...state,
      status: 'idle',
      tabId: null,
      uploading: false,
      lastError: res?.ok ? null : res?.error || 'Could not finalize upload',
    };
    updateBadge();
    broadcastState();
    if (prevTabId) {
      chrome.tabs.sendMessage(prevTabId, { type: 'STATE_UPDATED', state }).catch(() => {});
    }
    return res?.ok ? res.data : null;
  } catch (err) {
    await closeOffscreenDocument();
    state = { ...state, status: 'idle', tabId: null, uploading: false, lastError: err.message };
    updateBadge();
    broadcastState();
    throw err;
  }
}

function addMarker(label = '') {
  if (state.status !== 'recording' && state.status !== 'paused') return null;
  const marker = {
    seconds: state.elapsedSeconds,
    time: formatDuration(state.elapsedSeconds).slice(3),
    label: label.trim() || `Note #${state.markers.length + 1}`,
  };
  state.markers = [marker, ...state.markers];
  broadcastState();
  return marker;
}

chrome.runtime.onInstalled.addListener(() => {
  chrome.alarms.create(ALARM_UPDATE_CHECK, { periodInMinutes: 360 });
  checkForExtensionUpdate().catch(() => {});
  sendExtensionHeartbeat().catch(() => {});
});

chrome.alarms.onAlarm.addListener((alarm) => {
  if (alarm.name === ALARM_UPDATE_CHECK) {
    checkForExtensionUpdate().catch(() => {});
    sendExtensionHeartbeat().catch(() => {});
  }
});

chrome.tabs.onRemoved.addListener((closedTabId) => {
  if (state.tabId && closedTabId === state.tabId && state.status !== 'idle') {
    stopRecording().catch(() => {});
  }
});

chrome.runtime.onMessage.addListener((msg, sender, sendResponse) => {
  if (msg?.target === 'offscreen') return false;

  if (msg?.target === 'background') {
    if (msg.type === 'UPLOAD_PROGRESS') {
      state.partsSynced = msg.payload.partsSynced;
      state.uploading = msg.payload.uploading;
      state.totalBytesUploaded = msg.payload.totalBytesUploaded;
      broadcastState();
    } else if (msg.type === 'AUDIO_TELEMETRY') {
      state.audioBars = msg.payload.bars;
      state.tabBars = msg.payload.tabBars || msg.payload.bars;
      state.micBars = msg.payload.micBars || msg.payload.bars;
      state.audioDb = msg.payload.db;
      if (typeof msg.payload.meetingMicMuted === 'boolean') {
        state.meetingMicMuted = msg.payload.meetingMicMuted;
      }
      if (typeof msg.payload.meetingMicDetected === 'boolean') {
        state.meetingMicDetected = msg.payload.meetingMicDetected;
      }
      if (typeof msg.payload.micGateOpen === 'boolean') {
        state.micGateOpen = msg.payload.micGateOpen;
      }
      broadcastState();
    } else if (msg.type === 'RECORDING_ERROR') {
      state.lastError = msg.payload.message;
      broadcastState();
    }
    return false;
  }

  (async () => {
    try {
      switch (msg.type) {
        case 'SYNC_AUTH_FROM_WEB': {
          if (msg.token) {
            await saveAuthSession(msg.token, msg.user || null);
            await sendExtensionHeartbeat(msg.token);
          }
          sendResponse({ ok: true });
          break;
        }
        case 'LOGOUT_FROM_WEB': {
          await saveAuthSession('', null);
          sendResponse({ ok: true });
          break;
        }
        case 'MEETING_MIC_STATE': {
          if (state.status !== 'idle' && sender.tab?.id && sender.tab.id === state.tabId) {
            state.meetingMicDetected = Boolean(msg.detected);
            state.meetingMicMuted = Boolean(msg.detected && msg.muted);
            chrome.runtime
              .sendMessage({
                target: 'offscreen',
                type: 'OFFSCREEN_MEETING_MIC_STATE',
                payload: { muted: state.meetingMicMuted, detected: state.meetingMicDetected },
              })
              .catch(() => {});
            broadcastState();
          }
          sendResponse({ ok: true });
          break;
        }
        case 'GET_EXTENSION_AUTH': {
          const auth = await getAuthSession();
          sendResponse({ ok: true, auth });
          break;
        }
        case 'GET_FULL_STATE': {
          const [settings, initialAuth, activeTab] = await Promise.all([
            getSettings(),
            getAuthSession(),
            getActiveTabInfo(),
          ]);
          let auth = initialAuth;
          if (!auth.token) {
            auth = await pullAuthFromOpenWebTab();
          } else {
            sendExtensionHeartbeat(auth.token).catch(() => {});
          }
          const updateInfo = await checkForExtensionUpdate();
          sendResponse({
            ok: true,
            state,
            settings,
            auth,
            activeTab,
            updateInfo,
            version: chrome.runtime.getManifest().version,
          });
          break;
        }
        case 'LOGIN_USER': {
          const settings = await getSettings();
          const base = settings.apiBaseUrl.replace(/\/+$/, '');
          const res = await fetch(`${base}/v1/auth/login`, {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ email: msg.email, password: msg.password }),
          });
          const data = await res.json().catch(() => ({}));
          if (!res.ok) throw new Error(data.error || 'Sign in failed');
          await saveAuthSession(data.token, data.user);
          await notifyWebTabsLogin(data.token, data.user);
          await sendExtensionHeartbeat(data.token);
          sendResponse({ ok: true, auth: { token: data.token, user: data.user } });
          break;
        }
        case 'DISMISS_UPDATE': {
          if (msg.version) {
            await chrome.storage.local.set({ dismissedUpdateVersion: msg.version });
          }
          if (state.status === 'idle') chrome.action.setBadgeText({ text: '' });
          const updateInfo = await checkForExtensionUpdate();
          sendResponse({ ok: true, updateInfo });
          break;
        }
        case 'LOGOUT_USER': {
          await saveAuthSession('', null);
          await notifyWebTabsLogout();
          sendResponse({ ok: true });
          break;
        }
        case 'START_RECORDING':
          sendResponse({
            ok: true,
            state: await startRecording({ tabId: msg.tabId || sender.tab?.id, titleOverride: msg.title }),
          });
          break;
        case 'PAUSE_RECORDING':
          sendResponse({ ok: true, state: await pauseRecording() });
          break;
        case 'RESUME_RECORDING':
          sendResponse({ ok: true, state: await resumeRecording() });
          break;
        case 'STOP_RECORDING':
          sendResponse({ ok: true, recording: await stopRecording(), state });
          break;
        case 'ADD_MARKER':
          sendResponse({ ok: true, marker: addMarker(msg.label), state });
          break;
        case 'SAVE_SETTINGS':
          sendResponse({ ok: true, settings: await saveSettings(msg.settings || {}) });
          break;
        case 'CHECK_UPDATE':
          sendResponse({ ok: true, updateInfo: await checkForExtensionUpdate() });
          break;
        case 'OPEN_WEB_APP': {
          const settings = await getSettings();
          const base = settings.apiBaseUrl.replace(/\/+$/, '');
          await chrome.tabs.create({ url: `${base}${msg.path || '/'}` });
          sendResponse({ ok: true });
          break;
        }
        case 'OPEN_MIC_SETTINGS': {
          await chrome.tabs.create({ url: chrome.runtime.getURL('src/mic/mic.html') });
          sendResponse({ ok: true });
          break;
        }
        default:
          sendResponse({ ok: false, error: `Unknown message: ${msg.type}` });
      }
    } catch (err) {
      sendResponse({ ok: false, error: err.message });
    }
  })();

  return true;
});

const TOKEN_KEY = 'recaply_jwt';
const USER_KEY = 'recaply_user';

const state = {
  token: localStorage.getItem(TOKEN_KEY) || '',
  user: null,
  recordings: [],
  sharedWithMe: [],
  allTeamRecordings: [],
  latestExt: { version: '2.1.0', downloadUrl: '/v1/extension/download/recaply-extension.zip' },
  currentView: 'home',
  filter: 'all',
  openedRecKey: null,
  activeDetailTab: 'report',
  shareModalKey: null,
  resetModalUser: null,
  editModalUser: null,
  deleteModalUser: null,
  adminUsers: [],
  calendarStatus: null,
  upcomingMeetings: [],
  aiPollTimer: null,
};

function esc(s = '') {
  return String(s).replaceAll('&', '&amp;').replaceAll('<', '&lt;').replaceAll('>', '&gt;').replaceAll('"', '&quot;');
}

function fmtShort(seconds = 0) {
  const s = Math.max(0, Math.floor(Number(seconds) || 0));
  const hrs = Math.floor(s / 3600);
  const mins = Math.floor((s % 3600) / 60);
  const secs = s % 60;
  if (hrs > 0) return `${hrs}:${String(mins).padStart(2, '0')}:${String(secs).padStart(2, '0')}`;
  return `${String(mins).padStart(2, '0')}:${String(secs).padStart(2, '0')}`;
}

function fmtBytes(bytes = 0) {
  const n = Number(bytes) || 0;
  if (n < 1024 * 1024) return `${(n / 1024).toFixed(1)} KB`;
  if (n < 1024 * 1024 * 1024) return `${(n / (1024 * 1024)).toFixed(1)} MB`;
  return `${(n / (1024 * 1024 * 1024)).toFixed(2)} GB`;
}

function fmtRelDate(iso) {
  if (!iso) return 'Never';
  return new Date(iso).toLocaleString('en-US', { month: 'short', day: 'numeric', hour: 'numeric', minute: '2-digit' });
}

let toastTimer = null;
function toast(msg) {
  const el = document.getElementById('toast');
  el.textContent = msg;
  el.classList.remove('hidden');
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => el.classList.add('hidden'), 3200);
}

async function api(path, options = {}) {
  const headers = {
    ...(options.body ? { 'Content-Type': 'application/json' } : {}),
    ...(state.token ? { Authorization: `Bearer ${state.token}` } : {}),
    ...(options.headers || {}),
  };
  const res = await fetch(path, {
    ...options,
    headers,
    ...(options.body && typeof options.body !== 'string' ? { body: JSON.stringify(options.body) } : {}),
  });
  const data = await res.json().catch(() => ({}));
  if (!res.ok) {
    if (res.status === 401 && state.token) logout(false);
    throw new Error(data.error || `Request failed (${res.status})`);
  }
  return data;
}

function persistSession(token, user) {
  state.token = token;
  state.user = user;
  localStorage.setItem(TOKEN_KEY, token);
  localStorage.setItem(USER_KEY, JSON.stringify(user));
  // Automatically sync web login to Recaply Chrome Extension!
  window.dispatchEvent(new CustomEvent('recaply:login', { detail: { token, user } }));
}

function logout(notifyExtension = true) {
  state.token = '';
  state.user = null;
  localStorage.removeItem(TOKEN_KEY);
  localStorage.removeItem(USER_KEY);
  if (notifyExtension) {
    window.dispatchEvent(new CustomEvent('recaply:logout'));
  }
  showAuthMode('login');
}

function showAuthMode(mode) {
  document.getElementById('app-shell').classList.add('hidden');
  document.getElementById('auth-shell').classList.remove('hidden');
  document.getElementById('auth-login-box').classList.toggle('hidden', mode !== 'login');
  document.getElementById('auth-forgot-box').classList.toggle('hidden', mode !== 'forgot');
  document.getElementById('auth-token-box').classList.toggle('hidden', mode !== 'token');
}

function updateTopbarGreeting() {
  if (!state.user) return;
  const hr = new Date().getHours();
  const greet = hr < 12 ? 'Good morning' : hr < 17 ? 'Good afternoon' : 'Good evening';
  const displayName = state.user.name || state.user.email;
  document.getElementById('topbar-greeting-text').textContent = `${greet}, ${displayName}`;
  document.getElementById('topbar-date-text').textContent = new Date().toLocaleDateString('en-US', {
    weekday: 'long',
    month: 'long',
    day: 'numeric',
    year: 'numeric',
  });
}

function showAppShell() {
  document.getElementById('auth-shell').classList.add('hidden');
  document.getElementById('app-shell').classList.remove('hidden');
  const u = state.user;
  document.getElementById('profile-name').textContent = u.name || u.email;
  document.getElementById('profile-role').textContent = u.role;
  document.getElementById('profile-avatar').textContent = (u.name || u.email || 'U')[0].toUpperCase();
  document.getElementById('topbar-role-badge').textContent = u.role === 'admin' ? 'Admin' : 'Member';

  const isAdmin = u.role === 'admin';
  document.getElementById('nav-admin').classList.toggle('hidden', !isAdmin);
  document.getElementById('nav-all-recordings').classList.toggle('hidden', !isAdmin);

  updateTopbarGreeting();
}

function stopAiPolling() {
  if (state.aiPollTimer) {
    clearInterval(state.aiPollTimer);
    state.aiPollTimer = null;
  }
}

function setView(view) {
  state.currentView = view;
  if (view !== 'player') {
    state.openedRecKey = null;
    stopAiPolling();
  }

  document.querySelectorAll('.nav-item').forEach((b) => {
    const active = b.dataset.view === view || (view === 'player' && b.dataset.view === 'recordings');
    b.classList.toggle('active', active);
  });

  const isListView = view === 'recordings' || view === 'shared' || view === 'all-recordings';
  ['view-home', 'view-list', 'view-player', 'view-admin', 'view-extension'].forEach((id) => {
    const target = isListView ? 'view-list' : `view-${view}`;
    document.getElementById(id).classList.toggle('hidden', id !== target);
  });

  if (view === 'home') renderHome();
  else if (isListView) {
    if (view === 'all-recordings') loadAllTeamRecordings().then(renderList);
    else renderList();
  } else if (view === 'admin') loadAdmin();
}

function platformTag(p = '') {
  const k = p.toLowerCase();
  if (k === 'meet') return ['plat-meet', 'Google Meet'];
  if (k === 'zoom') return ['plat-zoom', 'Zoom'];
  if (k === 'teams') return ['plat-teams', 'MS Teams'];
  return ['plat-other', 'Recording'];
}

function renderRecordingRow(r) {
  const [cls, label] = platformTag(r.platform);
  const dateStr = fmtRelDate(r.completedAt);
  const sharedCount = (r.sharedWith || []).length;
  const aiBadge =
    r.aiStatus === 'completed'
      ? '<span class="ai-pill-tag">AI Report</span>'
      : r.aiStatus === 'transcribing' || r.aiStatus === 'summarizing'
        ? '<span class="ai-pill-tag running">Transcribing…</span>'
        : '';
  return `
    <button class="rec-row" data-open-key="${esc(r.key)}">
      <div class="rec-row-left">
        <div class="rec-thumb-icon">
          <svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="#1D63ED" stroke-width="2"><polygon points="6 4 20 12 6 20 6 4" fill="#DBEAFE"/></svg>
        </div>
        <div style="min-width:0;">
          <div class="rec-row-title">${esc(r.title)}</div>
          <div class="rec-row-meta">
            <span>${esc(dateStr)}</span>
            <span>·</span>
            <span class="mono">${esc(fmtShort(r.durationSeconds))}</span>
            <span>·</span>
            <span>${esc(r.organizer || r.ownerEmail)}</span>
          </div>
        </div>
      </div>
      <div class="rec-row-right">
        ${aiBadge}
        ${sharedCount > 0 ? `<span class="shared-pill">Shared (${sharedCount})</span>` : ''}
        <span class="platform-tag ${cls}">${label}</span>
      </div>
    </button>`;
}

function bindRowClicks(container) {
  container.querySelectorAll('[data-open-key]').forEach((row) => {
    row.addEventListener('click', () => {
      state.openedRecKey = row.dataset.openKey;
      state.activeDetailTab = 'report';
      setView('player');
      renderPlayer();
    });
  });
}

function renderHomeCalendarCard() {
  const card = document.getElementById('home-calendar-card');
  if (!card) return;
  const cal = state.calendarStatus;

  const calIcon = `<div class="calendar-icon-box">
    <svg width="20" height="20" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2">
      <rect x="3" y="4" width="18" height="18" rx="2.5"/><line x1="16" y1="2" x2="16" y2="6"/>
      <line x1="8" y1="2" x2="8" y2="6"/><line x1="3" y1="10" x2="21" y2="10"/>
    </svg>
  </div>`;

  if (!cal || !cal.configured) {
    const isAdmin = state.user?.role === 'admin';
    card.innerHTML = `
      <div class="calendar-head">
        <div class="calendar-brand">
          ${calIcon}
          <div>
            <div style="font-size:15px;font-weight:700;color:#0F172A;">Google Calendar Sync</div>
            <div style="font-size:13px;color:#64748B;">Auto-fill meeting titles, pull invitee lists, and automatically email AI reports to attendees.</div>
          </div>
        </div>
        <div class="calendar-controls">
          ${
            isAdmin
              ? `<button id="btn-home-gcal-setup" class="btn btn-primary">Configure in Team &amp; Admin →</button>`
              : `<span class="status-chip st-muted">Ask your admin to enable</span>`
          }
        </div>
      </div>`;
    document.getElementById('btn-home-gcal-setup')?.addEventListener('click', () => {
      setView('admin');
      setTimeout(() => document.getElementById('admin-gcal-card')?.scrollIntoView({ behavior: 'smooth' }), 120);
    });
    return;
  }

  if (!cal.connected) {
    card.innerHTML = `
      <div class="calendar-head">
        <div class="calendar-brand">
          ${calIcon}
          <div>
            <div style="font-size:15px;font-weight:700;color:#0F172A;">Connect Google Calendar</div>
            <div style="font-size:13px;color:#64748B;">Read-only sync pulls your real meeting titles, attendee names, and auto-emails AI reports to teammates.</div>
          </div>
        </div>
        <div class="calendar-controls">
          <button id="btn-connect-gcal" class="btn btn-primary">Connect Google Calendar</button>
        </div>
      </div>`;
    document.getElementById('btn-connect-gcal')?.addEventListener('click', async () => {
      try {
        const res = await api('/v1/integrations/google-calendar/connect', { method: 'POST', body: {} });
        if (res.authUrl) location.href = res.authUrl;
      } catch (err) {
        toast(err.message);
      }
    });
    return;
  }

  const events = state.upcomingMeetings || [];
  const eventsHtml = events.length
    ? `<div class="upcoming-list">
        ${events
          .slice(0, 4)
          .map((ev) => {
            const startStr = new Date(ev.start).toLocaleString('en-US', {
              weekday: 'short',
              month: 'short',
              day: 'numeric',
              hour: 'numeric',
              minute: '2-digit',
            });
            const attCount = (ev.attendees || []).length;
            return `<div class="upcoming-row">
              <div style="min-width:0;">
                <div class="upcoming-row-title">${esc(ev.title)}</div>
                <div class="upcoming-row-meta">${esc(startStr)}${attCount ? ` · ${attCount} attendee${attCount === 1 ? '' : 's'}` : ''}</div>
              </div>
              ${
                ev.meetingUrl
                  ? `<a href="${esc(ev.meetingUrl)}" target="_blank" rel="noopener" class="btn btn-soft" style="padding:6px 12px;font-size:12px;">Join Call</a>`
                  : `<span class="status-chip st-muted">Scheduled</span>`
              }
            </div>`;
          })
          .join('')}
      </div>`
    : `<div style="margin-top:12px;font-size:13px;color:#64748B;">No upcoming meetings in the next 7 days. Recordings will still auto-match your calendar automatically.</div>`;

  card.innerHTML = `
    <div class="calendar-head">
      <div class="calendar-brand">
        ${calIcon}
        <div>
          <div style="display:flex;align-items:center;gap:8px;flex-wrap:wrap;">
            <span style="font-size:15px;font-weight:700;color:#0F172A;">Google Calendar</span>
            <span class="status-chip st-active">Connected · ${esc(cal.googleEmail || state.user.email)}</span>
          </div>
          <div style="font-size:12.5px;color:#64748B;margin-top:2px;">Your calls auto-match calendar titles &amp; attendee lists when recordings finish.</div>
        </div>
      </div>
      <div class="calendar-controls">
        <button id="btn-sync-gcal" class="btn btn-soft" style="padding:6px 12px;font-size:12px;">Sync</button>
        <button id="btn-disconnect-gcal" class="btn btn-ghost" style="padding:6px 12px;font-size:12px;">Disconnect</button>
      </div>
    </div>

    <div class="calendar-prefs-bar">
      <div style="display:flex;align-items:center;gap:10px;flex-wrap:wrap;">
        <label for="user-gcal-policy" style="font-size:12.5px;font-weight:600;color:#334155;">Auto-email AI reports to:</label>
        <select id="user-gcal-policy" class="input" style="width:auto;padding:6px 10px;font-size:12.5px;">
          <option value="internal" ${cal.autoEmailPolicy === 'internal' ? 'selected' : ''}>Internal teammates (@${esc(cal.internalDomain || 'celestibia.com')})</option>
          <option value="all" ${cal.autoEmailPolicy === 'all' ? 'selected' : ''}>All accepted attendees</option>
          <option value="owner" ${cal.autoEmailPolicy === 'owner' ? 'selected' : ''}>Only me</option>
        </select>
      </div>
      <label style="display:flex;align-items:center;gap:7px;font-size:12.5px;color:#334155;cursor:pointer;">
        <input id="user-gcal-share" type="checkbox" ${cal.autoShareAttendees ? 'checked' : ''} style="width:15px;height:15px;accent-color:#1D63ED;" />
        <span>Auto-share recording with internal teammates</span>
      </label>
    </div>

    ${eventsHtml}`;

  document.getElementById('btn-sync-gcal')?.addEventListener('click', async () => {
    await loadCalendarState();
    renderHomeCalendarCard();
    toast('Calendar synced');
  });

  document.getElementById('btn-disconnect-gcal')?.addEventListener('click', async () => {
    try {
      const res = await api('/v1/integrations/google-calendar', { method: 'DELETE' });
      state.calendarStatus = res.status;
      state.upcomingMeetings = [];
      renderHomeCalendarCard();
      toast('Google Calendar disconnected');
    } catch (err) {
      toast(err.message);
    }
  });

  const savePrefs = async () => {
    try {
      const res = await api('/v1/integrations/google-calendar/preferences', {
        method: 'PATCH',
        body: {
          autoEmailPolicy: document.getElementById('user-gcal-policy').value,
          autoShareAttendees: document.getElementById('user-gcal-share').checked,
        },
      });
      state.calendarStatus = res.status;
      toast('Calendar sync preferences saved');
    } catch (err) {
      toast(err.message);
    }
  };
  document.getElementById('user-gcal-policy')?.addEventListener('change', savePrefs);
  document.getElementById('user-gcal-share')?.addEventListener('change', savePrefs);
}

function renderHome() {
  renderHomeCalendarCard();
  const q = (document.getElementById('home-search').value || '').toLowerCase();
  const combined = [...state.recordings, ...state.sharedWithMe].filter(
    (r) => !q || (r.title || '').toLowerCase().includes(q) || (r.organizer || '').toLowerCase().includes(q)
  );
  const container = document.getElementById('home-recent-list');
  if (combined.length === 0) {
    container.innerHTML = `<div class="empty-state">No recordings yet.<br/>Download the Recaply Chrome Extension above—your login syncs automatically—and record your next call.</div>`;
    return;
  }
  container.innerHTML = combined.slice(0, 6).map(renderRecordingRow).join('');
  bindRowClicks(container);
}

async function loadAllTeamRecordings() {
  if (state.user?.role !== 'admin') return;
  try {
    const data = await api('/v1/admin/recordings');
    state.allTeamRecordings = data.recordings || [];
  } catch (err) {
    toast(err.message);
  }
}

function renderList() {
  const view = state.currentView;
  let title = 'Your Recordings';
  let sub = 'Recordings you captured (only visible to you unless shared).';
  let src = state.recordings;

  if (view === 'shared') {
    title = 'Shared with me';
    sub = 'Meeting recordings teammates shared with you.';
    src = state.sharedWithMe;
  } else if (view === 'all-recordings') {
    title = 'All Team Recordings (Admin)';
    sub = 'Every recording captured by all users across your organization.';
    src = state.allTeamRecordings;
  }

  document.getElementById('list-title').textContent = title;
  document.getElementById('list-sub').textContent = sub;

  const q = (document.getElementById('list-search').value || '').toLowerCase();
  const filtered = src.filter((r) => {
    const platOk = state.filter === 'all' || (r.platform || '').toLowerCase() === state.filter;
    return (
      platOk &&
      (!q ||
        (r.title || '').toLowerCase().includes(q) ||
        (r.organizer || '').toLowerCase().includes(q) ||
        (r.ownerEmail || '').toLowerCase().includes(q))
    );
  });

  document.getElementById('list-count').textContent = `${filtered.length} recording${filtered.length === 1 ? '' : 's'}`;
  const container = document.getElementById('recordings-list');
  if (filtered.length === 0) {
    container.innerHTML = `<div class="empty-state">${
      view === 'shared'
        ? 'No recordings have been shared with you yet.'
        : 'No recordings found for this filter.'
    }</div>`;
    return;
  }
  container.innerHTML = filtered.map(renderRecordingRow).join('');
  bindRowClicks(container);
}

function findRec(key) {
  return [...state.recordings, ...state.sharedWithMe, ...state.allTeamRecordings].find((r) => r.key === key) || null;
}

async function renderPlayer(directRec = null) {
  const rec = directRec || findRec(state.openedRecKey);
  if (!rec) return setView('recordings');
  state.openedRecKey = rec.key;

  const root = document.getElementById('player-root');
  const dateStr = fmtRelDate(rec.completedAt);
  const daysLeft = rec.expiresAt
    ? Math.max(0, Math.ceil((Date.parse(rec.expiresAt) - Date.now()) / (24 * 3600 * 1000)))
    : 7;

  root.innerHTML = `
    <div class="player-header">
      <div class="player-header-left">
        <button id="btn-back" class="back-btn" title="Back">
          <svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><line x1="19" y1="12" x2="5" y2="12"/><polyline points="12 19 5 12 12 5"/></svg>
        </button>
        <div>
          <h1 class="player-title">${esc(rec.title)}</h1>
          <div class="player-meta-line">
            <span>${esc(dateStr)}</span>
            <span>·</span>
            <span>Duration: ${esc(fmtShort(rec.durationSeconds))}</span>
            <span class="mini-avatar">${esc((rec.organizer || 'U')[0].toUpperCase())}</span>
            <span>${esc(rec.organizer)}</span>
            <span>·</span>
            <span>Expires in ${daysLeft}d</span>
          </div>
        </div>
      </div>

      <div class="player-header-actions">
        <div class="share-split">
          <button id="btn-player-share" class="share-split-main">Share</button>
          <button id="btn-player-copy" class="share-split-copy" title="Copy share link">
            <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><path d="M10 13a5 5 0 0 0 7.54.54l3-3a5 5 0 0 0-7.07-7.07l-1.72 1.71"/><path d="M14 11a5 5 0 0 0-7.54-.54l-3 3a5 5 0 0 0 7.07 7.07l1.71-1.71"/></svg>
          </button>
        </div>
        <button id="btn-more" class="more-btn">⋮</button>
        <div id="more-drop" class="more-menu hidden">
          <button id="m-rename" class="more-menu-item">Rename</button>
          <button id="m-download" class="more-menu-item">Download video</button>
          <button id="m-delete" class="more-menu-item danger">Delete recording</button>
        </div>
      </div>
    </div>

    <div id="custom-player" class="custom-player">
      <video id="rec-video" preload="metadata" playsinline></video>
      <div id="audio-only-stage" class="audio-only-stage ${rec.isAudioOnly ? '' : 'hidden'}">
        <span>This recording has audio only.</span>
      </div>
      <div class="player-controls">
        <div id="scrubber" class="scrubber-wrap">
          <div class="scrubber-track">
            <div id="scrubber-fill" class="scrubber-fill"></div>
            <div id="scrubber-thumb" class="scrubber-thumb"></div>
          </div>
        </div>
        <div class="controls-row">
          <div class="controls-left">
            <button id="c-play" class="ctrl-btn">▶</button>
            <button id="c-back5" class="ctrl-btn">-5s</button>
            <button id="c-fwd5" class="ctrl-btn">+5s</button>
            <button id="c-mute" class="ctrl-btn">🔊</button>
            <span id="c-time" class="time-readout mono">00:00 / ${esc(fmtShort(rec.durationSeconds))}</span>
          </div>
          <div class="controls-right">
            <button id="c-speed" class="ctrl-btn mono">1x</button>
            <button id="c-fs" class="ctrl-btn">⛶</button>
          </div>
        </div>
      </div>
    </div>

    <div class="detail-tabs">
      <button class="detail-tab ${state.activeDetailTab === 'report' ? 'active' : ''}" data-dtab="report">AI Report</button>
      <button class="detail-tab ${state.activeDetailTab === 'notes' ? 'active' : ''}" data-dtab="notes">Notes</button>
      <button class="detail-tab ${state.activeDetailTab === 'comments' ? 'active' : ''}" data-dtab="comments">Comments</button>
      <button class="detail-tab ${state.activeDetailTab === 'actions' ? 'active' : ''}" data-dtab="actions">Action Items</button>
    </div>
    <div id="detail-tab-box" class="tab-panel-box"></div>
  `;

  document.getElementById('btn-back').addEventListener('click', () => {
    history.replaceState({}, '', '/');
    setView('recordings');
  });
  document.getElementById('btn-player-share').addEventListener('click', () => openShareModal(rec));
  document.getElementById('btn-player-copy').addEventListener('click', async () => {
    await navigator.clipboard.writeText(`${location.origin}/r/${rec.shareToken}`);
    toast('Share link copied');
  });

  const moreDrop = document.getElementById('more-drop');
  document.getElementById('btn-more').addEventListener('click', (e) => {
    e.stopPropagation();
    moreDrop.classList.toggle('hidden');
  });
  document.addEventListener('click', () => moreDrop.classList.add('hidden'), { once: true });

  document.getElementById('m-rename').addEventListener('click', async () => {
    const next = prompt('Rename recording:', rec.title);
    if (!next || !next.trim()) return;
    await api('/v1/recordings/meta', { method: 'PATCH', body: { key: rec.key, title: next.trim() } });
    toast('Renamed');
    await loadWorkspace();
    renderPlayer();
  });
  document.getElementById('m-download').addEventListener('click', async () => {
    const { url } = await api(`/v1/recordings/url?key=${encodeURIComponent(rec.key)}&download=1`);
    window.open(url, '_blank');
  });
  document.getElementById('m-delete').addEventListener('click', async () => {
    if (!confirm(`Delete "${rec.title}" permanently?`)) return;
    await api(`/v1/recordings?key=${encodeURIComponent(rec.key)}`, { method: 'DELETE' });
    toast('Recording deleted');
    await loadWorkspace();
    setView('recordings');
  });

  const video = document.getElementById('rec-video');
  try {
    const { url } = await api(`/v1/recordings/url?key=${encodeURIComponent(rec.key)}`);
    video.src = url;
  } catch (err) {
    toast(err.message);
  }

  let effectiveDur = Number(rec.durationSeconds) || 0;
  const speeds = [1, 1.25, 1.5, 2];
  let sIdx = 0;

  function syncPlayer() {
    const dur = Number.isFinite(video.duration) && video.duration > 0 ? video.duration : effectiveDur;
    if (dur > 0) effectiveDur = dur;
    const cur = video.currentTime || 0;
    const pct = dur > 0 ? Math.min(100, (cur / dur) * 100) : 0;
    document.getElementById('scrubber-fill').style.width = `${pct}%`;
    document.getElementById('scrubber-thumb').style.left = `${pct}%`;
    document.getElementById('c-time').textContent = `${fmtShort(cur)} / ${fmtShort(dur)}`;
    document.getElementById('c-play').textContent = !video.paused && !video.ended ? '⏸' : '▶';
  }

  video.addEventListener('loadedmetadata', () => {
    if (video.videoWidth === 0 && video.videoHeight === 0) {
      document.getElementById('audio-only-stage').classList.remove('hidden');
    }
    syncPlayer();
  });
  ['timeupdate', 'play', 'pause', 'ended'].forEach((ev) => video.addEventListener(ev, syncPlayer));

  const togglePlay = () => (video.paused ? video.play().catch(() => {}) : video.pause());
  video.addEventListener('click', togglePlay);
  document.getElementById('c-play').addEventListener('click', togglePlay);
  document.getElementById('c-back5').addEventListener('click', () => {
    video.currentTime = Math.max(0, (video.currentTime || 0) - 5);
    syncPlayer();
  });
  document.getElementById('c-fwd5').addEventListener('click', () => {
    video.currentTime = Math.min(effectiveDur || 99999, (video.currentTime || 0) + 5);
    syncPlayer();
  });
  document.getElementById('c-mute').addEventListener('click', () => {
    video.muted = !video.muted;
    document.getElementById('c-mute').textContent = video.muted ? '🔇' : '🔊';
  });
  document.getElementById('c-speed').addEventListener('click', () => {
    sIdx = (sIdx + 1) % speeds.length;
    video.playbackRate = speeds[sIdx];
    document.getElementById('c-speed').textContent = `${speeds[sIdx]}x`;
  });
  document.getElementById('c-fs').addEventListener('click', () => {
    const el = document.getElementById('custom-player');
    if (document.fullscreenElement) document.exitFullscreen();
    else el.requestFullscreen?.();
  });
  document.getElementById('scrubber').addEventListener('click', (e) => {
    const rect = e.currentTarget.getBoundingClientRect();
    const ratio = Math.max(0, Math.min(1, (e.clientX - rect.left) / rect.width));
    if (effectiveDur > 0) {
      video.currentTime = ratio * effectiveDur;
      syncPlayer();
    }
  });

  root.querySelectorAll('.detail-tab').forEach((btn) => {
    btn.addEventListener('click', () => {
      state.activeDetailTab = btn.dataset.dtab;
      root.querySelectorAll('.detail-tab').forEach((b) => b.classList.toggle('active', b === btn));
      renderDetailTab(rec, video);
    });
  });
  renderDetailTab(rec, video);
}

function formatReportDateLong(iso, timeZone = 'Asia/Kolkata') {
  const d = iso ? new Date(iso) : new Date();
  try {
    return d.toLocaleDateString('en-GB', {
      day: 'numeric',
      month: 'long',
      year: 'numeric',
      timeZone: timeZone || 'Asia/Kolkata',
    });
  } catch {
    return d.toLocaleDateString('en-GB', { day: 'numeric', month: 'long', year: 'numeric' });
  }
}

function formatDurationWords(secs = 0) {
  const s = Math.max(0, Math.round(Number(secs) || 0));
  if (s < 60) return `${s} sec`;
  const m = Math.round(s / 60);
  return `${m} minute${m === 1 ? '' : 's'}`;
}

function syncRecInState(updated) {
  if (!updated?.key) return;
  for (const list of [state.recordings, state.sharedWithMe, state.allTeamRecordings]) {
    const idx = list.findIndex((x) => x.key === updated.key);
    if (idx >= 0) list[idx] = updated;
  }
}

function startAiPolling(rec, video) {
  stopAiPolling();
  state.aiPollTimer = setInterval(async () => {
    if (state.currentView !== 'player' || state.openedRecKey !== rec.key) {
      stopAiPolling();
      return;
    }
    try {
      const { recording: fresh } = await api(`/v1/recordings/detail?key=${encodeURIComponent(rec.key)}`);
      if (!fresh) return;
      Object.assign(rec, fresh);
      syncRecInState(fresh);
      if (state.activeDetailTab === 'report') {
        renderReportTab(rec, video);
      }
      if (fresh.aiStatus === 'completed' || fresh.aiStatus === 'failed' || fresh.aiStatus === 'idle') {
        stopAiPolling();
        if (fresh.aiStatus === 'completed') toast('AI Meeting Report is ready!');
      }
    } catch {
      stopAiPolling();
    }
  }, 4000);
}

function renderReportTab(rec, video) {
  const box = document.getElementById('detail-tab-box');
  const status = rec.aiStatus || 'idle';
  const report = rec.aiReport || null;
  const utterances = rec.transcriptUtterances || [];
  const speakerMap = rec.speakerMap || {};

  const resolveSpeaker = (label) => speakerMap[label]?.trim() || label || 'Speaker';

  if (status === 'transcribing' || status === 'summarizing') {
    const label = status === 'transcribing' ? 'Transcribing audio with AssemblyAI…' : 'Generating structured Meeting Report…';
    box.innerHTML = `
      <div class="report-card">
        <div class="report-top-row">
          <div class="report-kicker">Recaply — Meeting Report</div>
          <span class="report-badge running">${esc(status === 'transcribing' ? 'Transcribing…' : 'Generating Notes…')}</span>
        </div>
        <h2 class="report-title">${esc(rec.title)}</h2>
        <div class="report-meta">${esc(formatReportDateLong(rec.completedAt, rec.timeZone))} · ${esc(formatDurationWords(rec.durationSeconds))}</div>
        <div style="padding:32px 12px;text-align:center;color:#475569;">
          <div style="font-weight:600;margin-bottom:6px;">${esc(label)}</div>
          <div style="font-size:13px;color:#64748B;">This page updates automatically as soon as your transcript &amp; AI notes are ready.</div>
        </div>
      </div>`;
    startAiPolling(rec, video);
    return;
  }

  stopAiPolling();

  if (!report) {
    box.innerHTML = `
      <div class="report-card">
        <div class="report-top-row">
          <div class="report-kicker">Recaply — Meeting Report</div>
          <span class="report-badge ${status === 'failed' ? 'failed' : ''}" style="${status === 'failed' ? '' : 'background:#F1F5F9;color:#475569;'}">${status === 'failed' ? 'Failed' : 'Ready to Generate'}</span>
        </div>
        <h2 class="report-title">${esc(rec.title)}</h2>
        <div class="report-meta">${esc(formatReportDateLong(rec.completedAt, rec.timeZone))} · ${esc(formatDurationWords(rec.durationSeconds))}</div>
        ${rec.aiError ? `<div class="inline-alert" style="margin-top:16px;">${esc(rec.aiError)}</div>` : ''}
        <div style="padding:26px 8px 8px;display:flex;align-items:center;justify-content:space-between;flex-wrap:wrap;gap:14px;">
          <div style="font-size:13.5px;color:#475569;max-width:480px;">
            Generate a full speaker-labeled transcript, executive summary, key decisions, and action items table with AssemblyAI.
          </div>
          <button id="btn-gen-ai" class="btn btn-primary">Generate AI Meeting Report</button>
        </div>
        ${
          utterances.length
            ? `<div class="report-section">
                 <div class="report-h" style="margin-bottom:8px;">Saved Transcript (${utterances.length} segments)</div>
                 <div class="transcript-list">
                   ${utterances
                     .map(
                       (u) => `<button type="button" class="transcript-row" data-seek-ms="${Number(u.startMs) || 0}">
                         <div class="transcript-row-head">
                           <span class="transcript-speaker mono">${esc(u.start)} — ${esc(resolveSpeaker(u.speaker))}</span>
                           <span class="transcript-end mono">${esc(u.end)}</span>
                         </div>
                         <div class="transcript-text">${esc(u.text)}</div>
                       </button>`
                     )
                     .join('')}
                 </div>
               </div>`
            : ''
        }
      </div>`;
    box.querySelectorAll('[data-seek-ms]').forEach((btn) => {
      btn.addEventListener('click', () => {
        video.currentTime = (Number(btn.dataset.seekMs) || 0) / 1000;
        video.play().catch(() => {});
      });
    });
    document.getElementById('btn-gen-ai')?.addEventListener('click', async () => {
      try {
        const res = await api('/v1/recordings/ai/regenerate', {
          method: 'POST',
          body: { key: rec.key, sendEmail: true },
        });
        Object.assign(rec, res.recording);
        syncRecInState(res.recording);
        renderReportTab(rec, video);
      } catch (err) {
        toast(err.message);
      }
    });
    return;
  }

  const participants = report.participants || [];
  const decisions = report.keyDecisions || [];
  const actionItems = report.actionItems || [];
  const participantsCount = participants.length || new Set(utterances.map((u) => u.speaker)).size || 1;

  const renderTranscriptRows = (query = '') => {
    const q = query.trim().toLowerCase();
    const filtered = utterances.filter((u) => {
      if (!q) return true;
      return (
        (u.text || '').toLowerCase().includes(q) ||
        resolveSpeaker(u.speaker).toLowerCase().includes(q)
      );
    });
    if (!filtered.length) {
      return '<div style="padding:14px 4px;font-size:13px;color:#64748B;">No matching transcript lines found.</div>';
    }
    return filtered
      .map(
        (u) => `
          <button type="button" class="transcript-row" data-seek-ms="${Number(u.startMs) || 0}">
            <div class="transcript-row-head">
              <span class="transcript-speaker mono">${esc(u.start)} — ${esc(resolveSpeaker(u.speaker))}</span>
              <span class="transcript-end mono">${esc(u.end)}</span>
            </div>
            <div class="transcript-text">${esc(u.text)}</div>
          </button>`
      )
      .join('');
  };

  box.innerHTML = `
    <div id="recaply-report-printable" class="report-card">
      <div class="report-top-row">
        <div class="report-kicker">Recaply — Meeting Report</div>
        <span class="report-badge completed">Completed</span>
      </div>
      <h2 class="report-title">${esc(rec.title)}</h2>
      <div class="report-meta">${esc(formatReportDateLong(rec.completedAt, rec.timeZone))} · ${esc(formatDurationWords(rec.durationSeconds))} · ${participantsCount} participant${participantsCount === 1 ? '' : 's'}</div>

      <div class="report-section">
        <div class="report-h" style="margin-bottom:8px;">Meeting summary</div>
        <p class="report-summary">${esc(report.summary || 'Meeting completed.')}</p>
      </div>

      <div class="report-section">
        <div class="report-h" style="margin-bottom:6px;">Participants</div>
        ${
          participants.length
            ? `<ul class="report-list">
                ${participants
                  .map((p) => {
                    const key = p.speaker || p.name || 'Speaker A';
                    const shown = speakerMap[key]?.trim() || p.name || key;
                    const rolePart = p.role && p.role !== 'Participant' ? ` — ${esc(p.role)}` : '';
                    return `<li><span>${esc(shown)}${rolePart}</span><button type="button" class="speaker-rename-btn" data-rename-speaker="${esc(key)}" data-current-name="${esc(shown)}">Rename</button></li>`;
                  })
                  .join('')}
               </ul>`
            : '<div style="font-size:13.5px;color:#64748B;">Participants detected from call audio.</div>'
        }
      </div>

      <div class="report-section">
        <div class="report-h" style="margin-bottom:6px;">Key decisions</div>
        ${
          decisions.length
            ? `<ol class="report-list">${decisions.map((d) => `<li>${esc(d)}</li>`).join('')}</ol>`
            : '<div style="font-size:13.5px;color:#64748B;">No formal decisions were recorded in this call.</div>'
        }
      </div>

      <div class="report-section">
        <div class="report-h" style="margin-bottom:6px;">Action items</div>
        ${
          actionItems.length
            ? `<table class="report-table">
                <thead>
                  <tr><th>Task</th><th>Owner</th><th>Deadline</th></tr>
                </thead>
                <tbody>
                  ${actionItems
                    .map(
                      (a) => `<tr>
                        <td>${esc(a.task)}</td>
                        <td>${esc(resolveSpeaker(a.owner || 'Unassigned'))}</td>
                        <td style="white-space:nowrap;">${esc(a.deadline || 'TBD')}</td>
                      </tr>`
                    )
                    .join('')}
                </tbody>
              </table>`
            : '<div style="font-size:13.5px;color:#64748B;">No explicit action items assigned.</div>'
        }
      </div>

      <div class="report-section">
        <div class="report-section-head">
          <div class="report-h">Full transcript</div>
          <div id="transcript-search-wrap" class="search-wrap">
            <svg class="search-icon" width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><circle cx="11" cy="11" r="8"/><line x1="21" y1="21" x2="16.65" y2="16.65"/></svg>
            <input id="transcript-search" type="search" class="search-input" style="width:210px;padding:6px 10px 6px 30px;font-size:12.5px;" placeholder="Search transcript..." />
          </div>
        </div>
        <div id="transcript-list" class="transcript-list">${renderTranscriptRows('')}</div>
      </div>

      <div class="report-footer-bar">
        <div class="report-pills">
          <button type="button" id="btn-export-pdf" class="report-pill-btn">PDF export</button>
          <span class="report-pill-tag">Full transcript</span>
          <span class="report-pill-tag">Video playback</span>
          <span class="report-pill-tag">Searchable</span>
        </div>
        <div style="display:flex;gap:8px;flex-wrap:wrap;">
          <button type="button" id="btn-email-report" class="btn btn-soft" style="padding:6px 12px;font-size:12.5px;">Email Report</button>
          <button type="button" id="btn-regen-report" class="btn btn-soft" style="padding:6px 12px;font-size:12.5px;">Regenerate</button>
        </div>
      </div>
    </div>
  `;

  function bindTranscriptSeek() {
    box.querySelectorAll('[data-seek-ms]').forEach((btn) => {
      btn.addEventListener('click', () => {
        video.currentTime = (Number(btn.dataset.seekMs) || 0) / 1000;
        video.play().catch(() => {});
        document.getElementById('custom-player')?.scrollIntoView({ behavior: 'smooth', block: 'center' });
      });
    });
  }
  bindTranscriptSeek();

  document.getElementById('transcript-search')?.addEventListener('input', (e) => {
    document.getElementById('transcript-list').innerHTML = renderTranscriptRows(e.target.value);
    bindTranscriptSeek();
  });

  box.querySelectorAll('[data-rename-speaker]').forEach((btn) => {
    btn.addEventListener('click', async () => {
      const spKey = btn.dataset.renameSpeaker;
      const currentName = btn.dataset.currentName || spKey;
      const nextName = prompt(`Rename "${spKey}" across this entire report & transcript:`, currentName);
      if (!nextName || !nextName.trim()) return;
      const nextMap = { ...(rec.speakerMap || {}), [spKey]: nextName.trim() };
      try {
        const res = await api('/v1/recordings/speakers', {
          method: 'PATCH',
          body: { key: rec.key, speakerMap: nextMap },
        });
        Object.assign(rec, res.recording);
        syncRecInState(res.recording);
        toast('Speaker renamed');
        renderReportTab(rec, video);
      } catch (err) {
        toast(err.message);
      }
    });
  });

  document.getElementById('btn-export-pdf')?.addEventListener('click', () => {
    window.print();
  });

  document.getElementById('btn-email-report')?.addEventListener('click', async () => {
    const defaultTo = [rec.ownerEmail, ...(rec.sharedWith || []).map((s) => s.email)].filter(Boolean).join(', ');
    const raw = prompt('Send Recaply Meeting Report to (comma-separated emails):', defaultTo);
    if (!raw || !raw.trim()) return;
    const emails = raw.split(',').map((s) => s.trim()).filter(Boolean);
    try {
      const res = await api('/v1/recordings/email-report', {
        method: 'POST',
        body: { key: rec.key, emails },
      });
      toast(res.message || 'Meeting report emailed');
    } catch (err) {
      toast(err.message);
    }
  });

  document.getElementById('btn-regen-report')?.addEventListener('click', async () => {
    if (!confirm('Re-run AssemblyAI transcription & Meeting Report with latest vocabulary for this recording?')) return;
    try {
      const res = await api('/v1/recordings/ai/regenerate', {
        method: 'POST',
        body: { key: rec.key, sendEmail: false, forceRetranscribe: true },
      });
      Object.assign(rec, res.recording);
      syncRecInState(res.recording);
      renderReportTab(rec, video);
    } catch (err) {
      toast(err.message);
    }
  });
}

function renderDetailTab(rec, video) {
  const box = document.getElementById('detail-tab-box');
  if (state.activeDetailTab === 'report') {
    renderReportTab(rec, video);
    return;
  }
  stopAiPolling();
  if (state.activeDetailTab === 'notes') {
    const markers = rec.markers || [];
    box.innerHTML = `
      <div class="inline-add-row">
        <input id="in-note" type="text" class="input" placeholder="Add a timestamped note..." />
        <button id="btn-add-note" class="btn btn-primary">Add Note</button>
      </div>
      <div class="items-stack">
        ${
          markers.length
            ? markers
                .map(
                  (m) => `<button class="note-item" data-seek="${Number(m.seconds) || 0}"><span class="ts-badge mono">${esc(m.time)}</span><span>${esc(m.label)}</span></button>`
                )
                .join('')
            : '<div style="font-size:13px;color:#64748B;">No notes yet.</div>'
        }
      </div>`;
    box.querySelectorAll('[data-seek]').forEach((b) =>
      b.addEventListener('click', () => {
        video.currentTime = Number(b.dataset.seek) || 0;
        video.play().catch(() => {});
      })
    );
    document.getElementById('btn-add-note').addEventListener('click', async () => {
      const label = document.getElementById('in-note').value.trim();
      if (!label) return;
      const secs = Math.floor(video.currentTime || 0);
      const next = [...markers, { seconds: secs, time: fmtShort(secs), label }].sort((a, b) => a.seconds - b.seconds);
      await api('/v1/recordings/meta', { method: 'PATCH', body: { key: rec.key, markers: next } });
      rec.markers = next;
      toast('Note saved');
      renderDetailTab(rec, video);
    });
    return;
  }

  if (state.activeDetailTab === 'comments') {
    const comments = rec.comments || [];
    box.innerHTML = `
      <div class="inline-add-row">
        <input id="in-comment" type="text" class="input" placeholder="Post a comment for your team..." />
        <button id="btn-add-comment" class="btn btn-primary">Post</button>
      </div>
      <div class="items-stack">
        ${
          comments.length
            ? comments
                .map(
                  (c) => `<div class="comment-card"><div class="comment-head"><strong>${esc(c.author)}</strong><span class="mono">${esc(c.time || '00:00')}</span></div><div>${esc(c.text)}</div></div>`
                )
                .join('')
            : '<div style="font-size:13px;color:#64748B;">No comments yet.</div>'
        }
      </div>`;
    document.getElementById('btn-add-comment').addEventListener('click', async () => {
      const text = document.getElementById('in-comment').value.trim();
      if (!text) return;
      const next = [...comments, { author: state.user.name || state.user.email, text, time: fmtShort(video.currentTime || 0) }];
      await api('/v1/recordings/meta', { method: 'PATCH', body: { key: rec.key, comments: next } });
      rec.comments = next;
      toast('Comment posted');
      renderDetailTab(rec, video);
    });
    return;
  }

  const items = rec.actionItems || [];
  box.innerHTML = `
    <div class="inline-add-row">
      <input id="in-action" type="text" class="input" placeholder="Add a follow-up action item..." />
      <button id="btn-add-action" class="btn btn-primary">Add Item</button>
    </div>
    <div class="items-stack">
      ${
        items.length
          ? items
              .map(
                (a, i) => `<label class="action-item-row ${a.done ? 'done' : ''}"><input type="checkbox" data-act="${i}" ${a.done ? 'checked' : ''} /><span>${esc(a.text)}</span></label>`
              )
              .join('')
          : '<div style="font-size:13px;color:#64748B;">No action items yet.</div>'
      }
    </div>`;
  document.getElementById('btn-add-action').addEventListener('click', async () => {
    const text = document.getElementById('in-action').value.trim();
    if (!text) return;
    const next = [...items, { text, done: false }];
    await api('/v1/recordings/meta', { method: 'PATCH', body: { key: rec.key, actionItems: next } });
    rec.actionItems = next;
    toast('Action item added');
    renderDetailTab(rec, video);
  });
  box.querySelectorAll('[data-act]').forEach((cb) =>
    cb.addEventListener('change', async () => {
      const idx = Number(cb.dataset.act);
      const next = items.map((x, i) => (i === idx ? { ...x, done: cb.checked } : x));
      await api('/v1/recordings/meta', { method: 'PATCH', body: { key: rec.key, actionItems: next } });
      rec.actionItems = next;
      renderDetailTab(rec, video);
    })
  );
}

// ==================== ADMIN PANEL (ACTIVITY, RESET PASSWORD, SMTP) ====================
async function loadAdmin() {
  try {
    const data = await api('/v1/admin/overview');
    const s = data.stats;
    document.getElementById('admin-stats-grid').innerHTML = `
      <div class="stat-card"><div class="stat-label">Team Members</div><div class="stat-value mono">${s.totalUsers}</div></div>
      <div class="stat-card"><div class="stat-label">Active / Using Ext</div><div class="stat-value mono">${s.activeUsers} / ${s.extensionUsers}</div></div>
      <div class="stat-card"><div class="stat-label">Total Recordings</div><div class="stat-value mono">${s.totalRecordings}</div></div>
      <div class="stat-card"><div class="stat-label">Storage (${s.retentionDays}d)</div><div class="stat-value mono">${fmtBytes(s.totalBytes)}</div></div>
    `;

    // Populate SMTP form
    const smtp = data.smtp || {};
    document.getElementById('smtp-host').value = smtp.host || '';
    document.getElementById('smtp-port').value = smtp.port || 587;
    document.getElementById('smtp-user').value = smtp.user || '';
    document.getElementById('smtp-pass').value = '';
    document.getElementById('smtp-from').value = smtp.from || 'Recaply <noreply@celestibia.com>';
    document.getElementById('smtp-secure').checked = Boolean(smtp.secure);
    const chip = document.getElementById('smtp-status-chip');
    chip.textContent = smtp.configured ? 'SMTP Configured' : 'Not configured';
    chip.className = `status-chip ${smtp.configured ? 'st-active' : 'st-pending_smtp'}`;

    // Populate AI / AssemblyAI form
    const aiCfg = data.ai || {};
    document.getElementById('ai-api-key').value = '';
    document.getElementById('ai-api-key').placeholder = aiCfg.hasApiKey
      ? `Saved (${aiCfg.maskedKey}) — leave blank to keep`
      : 'Enter your AssemblyAI API key';
    document.getElementById('ai-model').value = aiCfg.model || 'gemma-4-31b';
    document.getElementById('ai-vocabulary').value = Array.isArray(aiCfg.vocabulary)
      ? aiCfg.vocabulary.join(', ')
      : '';
    document.getElementById('ai-auto-transcribe').checked = aiCfg.autoTranscribe !== false;
    document.getElementById('ai-auto-email').checked = aiCfg.autoEmailReport !== false;
    const aiChip = document.getElementById('ai-status-chip');
    aiChip.textContent = aiCfg.configured ? 'AssemblyAI Active' : 'Not configured';
    aiChip.className = `status-chip ${aiCfg.configured ? 'st-active' : 'st-pending_smtp'}`;

    // Populate Google Calendar OAuth form
    const gcal = data.googleCalendar || {};
    document.getElementById('gcal-redirect-uri').value =
      gcal.redirectUri || `${location.origin}/v1/integrations/google-calendar/callback`;
    document.getElementById('gcal-client-id').value = gcal.clientId || '';
    document.getElementById('gcal-client-secret').value = '';
    document.getElementById('gcal-client-secret').placeholder = gcal.hasClientSecret
      ? `Saved (${gcal.maskedSecret}) — leave blank to keep`
      : 'Paste Google OAuth Client Secret';
    document.getElementById('gcal-domain').value = gcal.internalDomain || 'celestibia.com';
    document.getElementById('gcal-email-policy').value = gcal.defaultEmailPolicy || 'internal';
    document.getElementById('gcal-auto-match').checked = gcal.autoMatchMeetings !== false;
    document.getElementById('gcal-auto-share').checked = gcal.autoShareInternal !== false;
    const gcalChip = document.getElementById('gcal-status-chip');
    gcalChip.textContent = gcal.configured ? 'Calendar OAuth Ready' : 'Not configured';
    gcalChip.className = `status-chip ${gcal.configured ? 'st-active' : 'st-pending_smtp'}`;

    state.adminUsers = data.users || [];

    document.getElementById('admin-users-table').innerHTML = `
      <table>
        <thead>
          <tr>
            <th>User</th>
            <th>Role &amp; Onboarding</th>
            <th>Extension Usage</th>
            <th>Calls</th>
            <th>Actions</th>
          </tr>
        </thead>
        <tbody>
          ${data.users
            .map((u) => {
              const extBadge = u.last_extension_seen_at
                ? `<span class="status-chip st-active">Active · v${esc(u.extension_version || '2.1')}</span><div style="font-size:11.5px;color:#64748B;margin-top:3px;">Seen ${fmtRelDate(u.last_extension_seen_at)}</div>`
                : `<span class="status-chip st-muted">Not installed yet</span>`;
              const onboardInfo =
                u.status === 'invited'
                  ? `<span class="status-chip st-invited">Invite Pending</span>`
                  : `<span class="status-chip st-${esc(u.status)}">${esc(u.status)}</span><div style="font-size:11.5px;color:#64748B;margin-top:3px;">${u.last_login_at ? `Login ${fmtRelDate(u.last_login_at)}` : 'Accepted invite'}</div>`;
              return `
                <tr>
                  <td><strong>${esc(u.name)}</strong><div style="font-size:12px;color:#64748B;">${esc(u.email)}</div></td>
                  <td><div style="font-size:12px;font-weight:600;text-transform:capitalize;margin-bottom:3px;">${esc(u.role)}</div>${onboardInfo}</td>
                  <td>${extBadge}</td>
                  <td class="mono" style="font-weight:700;">${u.recordings_count || 0}</td>
                  <td style="display:flex;gap:6px;flex-wrap:wrap;">
                    <button class="btn btn-soft" style="padding:5px 10px;font-size:12px;" data-admin-edit="${esc(u.id)}">Edit</button>
                    <button class="btn btn-soft" style="padding:5px 10px;font-size:12px;" data-admin-reset="${esc(u.id)}" data-remail="${esc(u.email)}" data-rname="${esc(u.name)}">Reset Password</button>
                    ${
                      u.status === 'invited'
                        ? `<button class="btn btn-soft" style="padding:5px 10px;font-size:12px;" data-resend="${esc(u.email)}" data-rname="${esc(u.name)}" data-rrole="${esc(u.role)}">Resend Invite</button>`
                        : ''
                    }
                    ${
                      u.id !== state.user.id
                        ? `<button class="btn btn-ghost" style="padding:5px 10px;font-size:12px;" data-toggle-status="${esc(u.id)}" data-next-status="${u.status === 'disabled' ? 'active' : 'disabled'}">${u.status === 'disabled' ? 'Enable' : 'Disable'}</button>
                           <button class="btn btn-danger-soft" style="padding:5px 10px;font-size:12px;" data-admin-delete="${esc(u.id)}">Delete</button>`
                        : ''
                    }
                  </td>
                </tr>`;
            })
            .join('')}
        </tbody>
      </table>`;

    document.querySelectorAll('[data-admin-edit]').forEach((btn) =>
      btn.addEventListener('click', () => {
        const u = state.adminUsers.find((x) => x.id === btn.dataset.adminEdit);
        if (u) openEditUserModal(u);
      })
    );
    document.querySelectorAll('[data-admin-delete]').forEach((btn) =>
      btn.addEventListener('click', () => {
        const u = state.adminUsers.find((x) => x.id === btn.dataset.adminDelete);
        if (u) openDeleteUserModal(u);
      })
    );
    document.querySelectorAll('[data-admin-reset]').forEach((btn) =>
      btn.addEventListener('click', () =>
        openResetModal({ id: btn.dataset.adminReset, email: btn.dataset.remail, name: btn.dataset.rname })
      )
    );
    document.querySelectorAll('[data-resend]').forEach((btn) =>
      btn.addEventListener('click', () => sendInviteRequest(btn.dataset.rname, btn.dataset.resend, btn.dataset.rrole))
    );
    document.querySelectorAll('[data-toggle-status]').forEach((btn) =>
      btn.addEventListener('click', async () => {
        try {
          await api(`/v1/admin/users/${btn.dataset.toggleStatus}`, { method: 'PATCH', body: { status: btn.dataset.nextStatus } });
          toast('Account status updated');
          loadAdmin();
        } catch (err) {
          toast(err.message);
        }
      })
    );

    document.getElementById('admin-email-logs').innerHTML = data.emailLogs.length
      ? `<table>
          <thead><tr><th>Recipient</th><th>Type</th><th>Status</th><th>Time</th></tr></thead>
          <tbody>
            ${data.emailLogs
              .map(
                (l) => `
                <tr>
                  <td>${esc(l.to_email)}</td>
                  <td>${esc(l.kind.replaceAll('_', ' '))}</td>
                  <td><span class="status-chip st-${esc(l.status)}">${esc(l.status)}</span></td>
                  <td style="font-size:12px;color:#64748B;">${fmtRelDate(l.created_at)}</td>
                </tr>`
              )
              .join('')}
          </tbody>
        </table>`
      : '<div style="font-size:13px;color:#64748B;">No notifications sent yet.</div>';
  } catch (err) {
    toast(err.message);
  }
}

async function sendInviteRequest(name, email, role) {
  try {
    const res = await api('/v1/admin/invite', { method: 'POST', body: { name, email, role } });
    const box = document.getElementById('invite-result-box');
    document.getElementById('invite-result-text').textContent = res.emailSent
      ? `Invitation email sent to ${email} (expires in 48 hours).`
      : `Invite created for ${email} (expires in 48 hours). Copy link below or configure SMTP:`;
    document.getElementById('invite-result-url').value = res.inviteUrl;
    box.classList.remove('hidden');
    toast(res.emailSent ? `Invite emailed to ${email}` : `Invite link ready for ${email}`);
    loadAdmin();
  } catch (err) {
    toast(err.message);
  }
}

function openResetModal(user) {
  state.resetModalUser = user;
  document.getElementById('reset-modal-title').textContent = `Reset Password — ${user.name}`;
  document.getElementById('reset-modal-sub').textContent = user.email;
  document.getElementById('reset-link-output').classList.add('hidden');
  document.getElementById('admin-temp-pass').value = '';
  document.getElementById('reset-modal').classList.remove('hidden');
}

function openEditUserModal(user) {
  state.editModalUser = user;
  const isSelf = user.id === state.user.id;
  document.getElementById('edit-user-modal-title').textContent = `Edit Member — ${user.name}`;
  document.getElementById('edit-user-name').value = user.name || '';
  document.getElementById('edit-user-email').value = user.email || '';
  const roleEl = document.getElementById('edit-user-role');
  const statusEl = document.getElementById('edit-user-status');
  const noteEl = document.getElementById('edit-user-note');
  roleEl.value = user.role || 'member';
  statusEl.value = user.status || 'active';
  roleEl.disabled = isSelf;
  statusEl.disabled = isSelf || user.status === 'invited';

  if (isSelf) {
    noteEl.textContent = 'You can update your name and email here. Your own admin role and active status stay locked for safety.';
    noteEl.classList.remove('hidden');
  } else if (user.status === 'invited') {
    noteEl.textContent = 'This member has not accepted their invite yet. Use Reset Password or Resend Invite to activate their account.';
    noteEl.classList.remove('hidden');
  } else {
    noteEl.classList.add('hidden');
  }

  document.getElementById('edit-user-modal').classList.remove('hidden');
}

function openDeleteUserModal(user) {
  state.deleteModalUser = user;
  const recCount = Number(user.recordings_count) || 0;
  document.getElementById('delete-user-modal-sub').textContent = `${user.name} (${user.email})`;
  document.getElementById('delete-user-warning').textContent =
    recCount > 0
      ? `Permanently delete ${user.name}? This will remove their account and permanently delete ${recCount} owned recording${recCount === 1 ? '' : 's'} from Recaply and S3 storage.`
      : `Permanently delete ${user.name} (${user.email})? They will immediately lose access to Recaply.`;
  document.getElementById('delete-user-modal').classList.remove('hidden');
}

// ==================== SHARE MODAL ====================
function openShareModal(rec) {
  state.shareModalKey = rec.key;
  document.getElementById('share-modal-title').textContent = `Share "${rec.title}"`;
  document.getElementById('share-email-input').value = '';
  renderSharePeople(rec);
  document.getElementById('share-modal').classList.remove('hidden');
}

function renderSharePeople(rec) {
  const list = document.getElementById('share-people-list');
  const people = rec.sharedWith || [];
  list.innerHTML = people.length
    ? people
        .map(
          (p) => `<div class="share-person-row"><div><strong>${esc(p.email)}</strong> · <span style="color:#64748B;">${p.role}</span></div><button class="btn btn-ghost" style="padding:4px 8px;font-size:12px;" data-rm="${esc(p.email)}">Remove</button></div>`
        )
        .join('')
    : '<div style="font-size:12.5px;color:#64748B;">Only you have access right now.</div>';
  list.querySelectorAll('[data-rm]').forEach((b) =>
    b.addEventListener('click', async () => {
      const next = people.filter((p) => p.email !== b.dataset.rm);
      await api('/v1/recordings/meta', { method: 'PATCH', body: { key: rec.key, sharedWith: next } });
      await loadWorkspace();
      const fresh = findRec(rec.key);
      if (fresh) renderSharePeople(fresh);
      toast('Access removed');
    })
  );
}

// ==================== BOOTSTRAP & EVENTS ====================
async function loadCalendarState() {
  try {
    state.calendarStatus = await api('/v1/integrations/google-calendar/status');
    if (state.calendarStatus?.connected) {
      const up = await api('/v1/integrations/google-calendar/upcoming').catch(() => ({ events: [] }));
      state.upcomingMeetings = up.events || [];
    } else {
      state.upcomingMeetings = [];
    }
  } catch {
    state.calendarStatus = null;
    state.upcomingMeetings = [];
  }
}

async function loadWorkspace() {
  const [recData, extData] = await Promise.all([
    api('/v1/recordings'),
    fetch('/v1/extension/latest').then((r) => r.json()).catch(() => state.latestExt),
    loadCalendarState(),
  ]);
  state.recordings = recData.recordings || [];
  state.sharedWithMe = recData.sharedWithMe || [];
  state.latestExt = extData;

  const v = extData.version || '2.1.0';
  document.getElementById('ext-ver-pill').textContent = `Extension v${v}`;
  document.getElementById('topbar-ext-ver').textContent = `Extension v${v}`;
  document.getElementById('ext-page-version').textContent = `Recaply Extension v${v}`;
  document.getElementById('footer-ver').textContent = `v${v}`;
}

async function init() {
  const path = location.pathname;
  const params = new URLSearchParams(location.search);

  // Explicit logout query param from extension (prevents stale Admin web session!)
  if (params.get('logout') === '1') {
    state.token = '';
    state.user = null;
    localStorage.removeItem(TOKEN_KEY);
    localStorage.removeItem(USER_KEY);
  }

  // Dedicated /forgot-password route ALWAYS opens Forgot Password screen
  if (path === '/forgot-password') {
    showAuthMode('forgot');
    return;
  }

  // Handle /set-password?token=... or /reset-password?token=...
  if ((path === '/set-password' || path === '/reset-password') && params.get('token')) {
    const rawToken = params.get('token');
    showAuthMode('token');
    try {
      const info = await api(`/v1/auth/token-info?token=${encodeURIComponent(rawToken)}`);
      document.getElementById('token-heading').textContent =
        info.type === 'invite' ? 'Accept your Recaply invite' : 'Choose a new password';
      document.getElementById('token-sub').textContent = `Valid until ${new Date(info.expiresAt).toLocaleString()}`;
      document.getElementById('token-email').value = info.email;
      document.getElementById('token-name').value = info.name || '';
      document.getElementById('token-name-wrap').classList.toggle('hidden', info.type !== 'invite');
      document.getElementById('form-complete-token').dataset.token = rawToken;
    } catch (err) {
      const errEl = document.getElementById('token-error');
      errEl.textContent = err.message;
      errEl.classList.remove('hidden');
      document.getElementById('form-complete-token').classList.add('hidden');
    }
    return;
  }

  if (!state.token) {
    showAuthMode('login');
    return;
  }

  try {
    const me = await api('/v1/auth/me');
    persistSession(state.token, me.user);
    showAppShell();
    await loadWorkspace();

    const shareMatch = path.match(/^\/r\/([a-z0-9]+)$/i);
    if (shareMatch) {
      const { recording } = await api(`/v1/recordings/shared/${shareMatch[1]}`);
      setView('player');
      renderPlayer(recording);
      return;
    }

    setView('home');

    if (params.get('calendar') === 'connected') {
      history.replaceState({}, '', '/');
      toast('Google Calendar connected! Upcoming meetings synced.');
    } else if (params.get('calendar') === 'error') {
      const reason = params.get('reason') || 'Could not connect Google Calendar';
      history.replaceState({}, '', '/');
      toast(`Google Calendar: ${reason}`);
    }
  } catch {
    logout(false);
  }
}

// Listen if user logs in or logs out from the Chrome Extension popup
window.addEventListener('recaply:extension-logout', () => {
  logout(false);
  toast('Signed out');
});

window.addEventListener('recaply:extension-login', async (e) => {
  const detail = e.detail || {};
  if (!detail.token || state.token === detail.token) return;
  state.token = detail.token;
  try {
    const me = await api('/v1/auth/me');
    state.user = me.user;
    localStorage.setItem(TOKEN_KEY, state.token);
    localStorage.setItem(USER_KEY, JSON.stringify(me.user));
    showAppShell();
    await loadWorkspace();
    setView('home');

    if (params.get('calendar') === 'connected') {
      history.replaceState({}, '', '/');
      toast('Google Calendar connected! Upcoming meetings synced.');
    } else if (params.get('calendar') === 'error') {
      const reason = params.get('reason') || 'Could not connect Google Calendar';
      history.replaceState({}, '', '/');
      toast(`Google Calendar: ${reason}`);
    }
  } catch {
    // invalid token
  }
});

// Auth Event Listeners
document.getElementById('form-login').addEventListener('submit', async (e) => {
  e.preventDefault();
  const errEl = document.getElementById('auth-error');
  errEl.classList.add('hidden');
  try {
    const res = await api('/v1/auth/login', {
      method: 'POST',
      body: {
        email: document.getElementById('login-email').value.trim(),
        password: document.getElementById('login-password').value,
      },
    });
    persistSession(res.token, res.user);
    history.replaceState({}, '', '/');
    showAppShell();
    await loadWorkspace();
    setView('home');
  } catch (err) {
    errEl.textContent = err.message;
    errEl.classList.remove('hidden');
  }
});

document.getElementById('btn-show-forgot').addEventListener('click', () => showAuthMode('forgot'));

function bindPasswordVisibility(btnId, inputId) {
  const btn = document.getElementById(btnId);
  const inp = document.getElementById(inputId);
  if (!btn || !inp) return;
  btn.addEventListener('click', () => {
    const showing = inp.type === 'text';
    inp.type = showing ? 'password' : 'text';
    btn.textContent = showing ? 'Show' : 'Hide';
    btn.setAttribute('aria-label', showing ? 'Show password' : 'Hide password');
  });
}
bindPasswordVisibility('btn-toggle-login-pw', 'login-password');
bindPasswordVisibility('btn-toggle-token-pw', 'token-password');
document.getElementById('btn-back-login').addEventListener('click', () => {
  history.replaceState({}, '', '/');
  showAuthMode('login');
});

document.getElementById('form-forgot').addEventListener('submit', async (e) => {
  e.preventDefault();
  const res = await api('/v1/auth/forgot-password', {
    method: 'POST',
    body: { email: document.getElementById('forgot-email').value.trim() },
  });
  const msg = document.getElementById('forgot-msg');
  msg.textContent = res.message;
  msg.classList.remove('hidden');
});

document.getElementById('form-complete-token').addEventListener('submit', async (e) => {
  e.preventDefault();
  const errEl = document.getElementById('token-error');
  errEl.classList.add('hidden');
  const pw = document.getElementById('token-password').value;
  const cf = document.getElementById('token-password-confirm').value;
  if (pw !== cf) {
    errEl.textContent = 'Passwords do not match.';
    errEl.classList.remove('hidden');
    return;
  }
  try {
    const res = await api('/v1/auth/complete-invite', {
      method: 'POST',
      body: {
        token: e.currentTarget.dataset.token,
        name: document.getElementById('token-name').value.trim(),
        password: pw,
      },
    });
    persistSession(res.token, res.user);
    history.replaceState({}, '', '/');
    showAppShell();
    await loadWorkspace();
    setView('home');
    toast('Password set! Welcome to Recaply.');
  } catch (err) {
    errEl.textContent = err.message;
    errEl.classList.remove('hidden');
  }
});

// Navigation & App Events
document.querySelectorAll('.nav-item').forEach((b) => b.addEventListener('click', () => setView(b.dataset.view)));
document.getElementById('btn-logout').addEventListener('click', () => logout(true));
document.getElementById('btn-home-view-all').addEventListener('click', () => setView('recordings'));
document.getElementById('btn-sidebar-new').addEventListener('click', () => setView('extension'));
document.getElementById('home-search').addEventListener('input', renderHome);
document.getElementById('list-search').addEventListener('input', renderList);
document.getElementById('btn-list-refresh').addEventListener('click', async () => {
  await loadWorkspace();
  if (state.currentView === 'all-recordings') await loadAllTeamRecordings();
  renderList();
  toast('Refreshed');
});
document.getElementById('btn-admin-refresh').addEventListener('click', loadAdmin);

document.querySelectorAll('.filter-btn').forEach((b) =>
  b.addEventListener('click', () => {
    state.filter = b.dataset.filter;
    document.querySelectorAll('.filter-btn').forEach((x) => x.classList.toggle('active', x === b));
    renderList();
  })
);

// Admin Invite & SMTP Events
document.getElementById('form-invite').addEventListener('submit', async (e) => {
  e.preventDefault();
  const name = document.getElementById('invite-name').value.trim();
  const email = document.getElementById('invite-email').value.trim();
  const role = document.getElementById('invite-role').value;
  await sendInviteRequest(name, email, role);
  document.getElementById('invite-name').value = '';
  document.getElementById('invite-email').value = '';
});

document.getElementById('btn-copy-invite-url').addEventListener('click', async () => {
  await navigator.clipboard.writeText(document.getElementById('invite-result-url').value);
  toast('Invite link copied');
});

document.getElementById('form-smtp').addEventListener('submit', async (e) => {
  e.preventDefault();
  try {
    await api('/v1/admin/smtp', {
      method: 'PUT',
      body: {
        host: document.getElementById('smtp-host').value.trim(),
        port: Number(document.getElementById('smtp-port').value) || 587,
        secure: document.getElementById('smtp-secure').checked,
        user: document.getElementById('smtp-user').value.trim(),
        pass: document.getElementById('smtp-pass').value,
        from: document.getElementById('smtp-from').value.trim(),
      },
    });
    toast('Email / SMTP settings saved');
    loadAdmin();
  } catch (err) {
    toast(err.message);
  }
});

document.getElementById('btn-test-smtp').addEventListener('click', async () => {
  try {
    const res = await api('/v1/admin/smtp/test', { method: 'POST', body: { to: state.user.email } });
    toast(res.message);
    loadAdmin();
  } catch (err) {
    toast(err.message);
  }
});

document.getElementById('form-ai').addEventListener('submit', async (e) => {
  e.preventDefault();
  try {
    await api('/v1/admin/ai', {
      method: 'PUT',
      body: {
        apiKey: document.getElementById('ai-api-key').value.trim(),
        model: document.getElementById('ai-model').value,
        vocabulary: document.getElementById('ai-vocabulary').value.trim(),
        autoTranscribe: document.getElementById('ai-auto-transcribe').checked,
        autoEmailReport: document.getElementById('ai-auto-email').checked,
      },
    });
    toast('AI & Transcription settings saved');
    loadAdmin();
  } catch (err) {
    toast(err.message);
  }
});

document.getElementById('btn-test-ai').addEventListener('click', async () => {
  try {
    const res = await api('/v1/admin/ai/test', { method: 'POST', body: {} });
    toast(res.message || 'AssemblyAI connected!');
  } catch (err) {
    toast(err.message);
  }
});

document.getElementById('btn-copy-gcal-redirect').addEventListener('click', async () => {
  await navigator.clipboard.writeText(document.getElementById('gcal-redirect-uri').value);
  toast('Redirect URI copied');
});

document.getElementById('form-gcal').addEventListener('submit', async (e) => {
  e.preventDefault();
  try {
    await api('/v1/admin/google-calendar', {
      method: 'PUT',
      body: {
        clientId: document.getElementById('gcal-client-id').value.trim(),
        clientSecret: document.getElementById('gcal-client-secret').value.trim(),
        internalDomain: document.getElementById('gcal-domain').value.trim(),
        defaultEmailPolicy: document.getElementById('gcal-email-policy').value,
        autoMatchMeetings: document.getElementById('gcal-auto-match').checked,
        autoShareInternal: document.getElementById('gcal-auto-share').checked,
      },
    });
    await loadCalendarState();
    toast('Google Calendar settings saved');
    loadAdmin();
  } catch (err) {
    toast(err.message);
  }
});

// Admin Reset Modal Events
document.getElementById('btn-close-reset').addEventListener('click', () => document.getElementById('reset-modal').classList.add('hidden'));
document.getElementById('btn-send-reset-link').addEventListener('click', async () => {
  if (!state.resetModalUser) return;
  try {
    const res = await api(`/v1/admin/users/${state.resetModalUser.id}/reset-password`, { method: 'POST', body: {} });
    document.getElementById('reset-link-msg').textContent = res.message;
    document.getElementById('reset-link-input').value = res.resetUrl;
    document.getElementById('reset-link-output').classList.remove('hidden');
    toast(res.message);
    loadAdmin();
  } catch (err) {
    toast(err.message);
  }
});
document.getElementById('btn-copy-reset-link').addEventListener('click', async () => {
  await navigator.clipboard.writeText(document.getElementById('reset-link-input').value);
  toast('Reset link copied');
});
document.getElementById('btn-set-temp-pass').addEventListener('click', async () => {
  if (!state.resetModalUser) return;
  const tempPassword = document.getElementById('admin-temp-pass').value.trim();
  if (tempPassword.length < 8) return toast('Temporary password must be at least 8 characters');
  try {
    const res = await api(`/v1/admin/users/${state.resetModalUser.id}/reset-password`, {
      method: 'POST',
      body: { tempPassword },
    });
    toast(res.message);
    document.getElementById('reset-modal').classList.add('hidden');
  } catch (err) {
    toast(err.message);
  }
});

// Admin Edit & Delete Member Modal Events
const closeEditUserModal = () => document.getElementById('edit-user-modal').classList.add('hidden');
document.getElementById('btn-close-edit-user').addEventListener('click', closeEditUserModal);
document.getElementById('btn-cancel-edit-user').addEventListener('click', closeEditUserModal);

document.getElementById('form-edit-user').addEventListener('submit', async (e) => {
  e.preventDefault();
  if (!state.editModalUser) return;
  const target = state.editModalUser;
  const isSelf = target.id === state.user.id;
  const body = {
    name: document.getElementById('edit-user-name').value.trim(),
    email: document.getElementById('edit-user-email').value.trim(),
  };
  if (!isSelf) {
    body.role = document.getElementById('edit-user-role').value;
    if (target.status !== 'invited') {
      body.status = document.getElementById('edit-user-status').value;
    }
  }
  try {
    const res = await api(`/v1/admin/users/${target.id}`, { method: 'PATCH', body });
    if (isSelf && res.user) {
      persistSession(state.token, { ...state.user, name: res.user.name, email: res.user.email, role: res.user.role });
      showAppShell();
    }
    closeEditUserModal();
    toast('Member details updated');
    loadAdmin();
  } catch (err) {
    toast(err.message);
  }
});

const closeDeleteUserModal = () => document.getElementById('delete-user-modal').classList.add('hidden');
document.getElementById('btn-close-delete-user').addEventListener('click', closeDeleteUserModal);
document.getElementById('btn-cancel-delete-user').addEventListener('click', closeDeleteUserModal);
document.getElementById('btn-confirm-delete-user').addEventListener('click', async () => {
  if (!state.deleteModalUser) return;
  const target = state.deleteModalUser;
  try {
    await api(`/v1/admin/users/${target.id}`, { method: 'DELETE' });
    closeDeleteUserModal();
    toast(`Deleted ${target.name}`);
    loadAdmin();
  } catch (err) {
    toast(err.message);
  }
});

// Share Modal Events
document.getElementById('btn-close-share').addEventListener('click', () => document.getElementById('share-modal').classList.add('hidden'));
document.getElementById('btn-share-done').addEventListener('click', () => document.getElementById('share-modal').classList.add('hidden'));
document.getElementById('btn-send-share').addEventListener('click', async () => {
  const email = document.getElementById('share-email-input').value.trim();
  if (!email) return;
  const role = document.getElementById('share-role-select').value;
  await api('/v1/recordings/share', { method: 'POST', body: { key: state.shareModalKey, emails: [email], role } });
  document.getElementById('share-email-input').value = '';
  await loadWorkspace();
  const fresh = findRec(state.shareModalKey);
  if (fresh) renderSharePeople(fresh);
  toast(`Shared & emailed ${email}`);
});
document.getElementById('btn-modal-copy-link').addEventListener('click', async () => {
  const rec = findRec(state.shareModalKey);
  if (!rec) return;
  await navigator.clipboard.writeText(`${location.origin}/r/${rec.shareToken}`);
  toast('Share link copied');
});

init();

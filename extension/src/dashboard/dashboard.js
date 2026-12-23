let appData = {
  settings: {},
  gmail: { account: null, invites: [] },
  recordings: [],
  sharedWithMe: [],
};

let currentNav = 'recordings'; // 'recordings' | 'shared' | 'invites' | 'settings'
let activeFilter = 'all';
let openedRecKey = null;
let activeDetailTab = 'notes'; // 'notes' | 'comments' | 'transcript' | 'summary'
let shareModalKey = null;

function send(type, payload = {}) {
  return new Promise((resolve) => {
    chrome.runtime.sendMessage({ type, ...payload }, (res) => resolve(res || { ok: false }));
  });
}

function escapeHtml(str = '') {
  return String(str)
    .replaceAll('&', '&amp;')
    .replaceAll('<', '&lt;')
    .replaceAll('>', '&gt;')
    .replaceAll('"', '&quot;');
}

function fmtShort(seconds = 0) {
  const s = Math.max(0, Math.floor(Number(seconds) || 0));
  const hrs = Math.floor(s / 3600);
  const mins = Math.floor((s % 3600) / 60);
  const secs = s % 60;
  if (hrs > 0) return `${hrs}:${String(mins).padStart(2, '0')}:${String(secs).padStart(2, '0')}`;
  return `${String(mins).padStart(2, '0')}:${String(secs).padStart(2, '0')}`;
}

function parseDurationSeconds(rec) {
  if (Number(rec.durationSeconds) > 0) return Number(rec.durationSeconds);
  const parts = String(rec.durationFormatted || '').split(':').map(Number);
  if (parts.length === 3) return parts[0] * 3600 + parts[1] * 60 + parts[2];
  if (parts.length === 2) return parts[0] * 60 + parts[1];
  return 0;
}

function displayTitle(rec) {
  const raw = String(rec.title || '').trim();
  if (!raw || /^meet\s*[-–—]?\s*[a-z]{3}-[a-z]{4}-[a-z]{3}$/i.test(raw)) {
    const d = rec.completedAt ? new Date(rec.completedAt) : new Date();
    return `Meeting ${d.toLocaleString('en-US', { month: 'short', day: 'numeric', hour: 'numeric', minute: '2-digit' })}`;
  }
  return raw;
}

function displayOrganizer(rec) {
  if (!rec.organizer || rec.organizer === 'Local Host') {
    return appData.gmail?.account?.email || 'You';
  }
  return rec.organizer;
}

function platformTagClass(p = '') {
  const key = p.toLowerCase();
  if (key.includes('meet')) return 'plat-meet';
  if (key.includes('zoom')) return 'plat-zoom';
  if (key.includes('team')) return 'plat-teams';
  return 'plat-other';
}

function platformDisplayName(rec) {
  const p = (rec.platform || '').toLowerCase();
  if (p === 'meet') return 'Google Meet';
  if (p === 'zoom') return 'Zoom';
  if (p === 'teams') return 'MS Teams';
  return rec.platformLabel || 'Recording';
}

let toastTimer = null;
function toast(msg) {
  const el = document.getElementById('toast');
  el.textContent = msg;
  el.classList.remove('hidden');
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => el.classList.add('hidden'), 3000);
}

function showView(viewId) {
  ['view-list', 'view-player', 'view-invites', 'view-settings'].forEach((id) => {
    document.getElementById(id).classList.toggle('hidden', id !== viewId);
  });
}

function navigateNav(nav) {
  currentNav = nav;
  openedRecKey = null;
  document.querySelectorAll('.nav-item').forEach((btn) => {
    btn.classList.toggle('active', btn.dataset.view === nav);
  });

  if (nav === 'recordings' || nav === 'shared') {
    document.getElementById('library-heading').textContent =
      nav === 'shared' ? 'Shared with me' : 'Your Recordings';
    document.getElementById('library-subheading').textContent =
      nav === 'shared'
        ? 'Meetings shared with you by teammates.'
        : 'Click any meeting to watch, add notes, or share with your team.';
    showView('view-list');
    renderList();
  } else if (nav === 'invites') {
    showView('view-invites');
    renderInvites();
  } else if (nav === 'settings') {
    showView('view-settings');
    renderSettings();
  }
}

function renderProfile() {
  const email = appData.gmail?.account?.email;
  const label = email || 'Your Workspace';
  document.getElementById('user-name').textContent = label;
  document.getElementById('user-avatar').textContent = label[0].toUpperCase();
}

function getActiveRecords() {
  return currentNav === 'shared' ? appData.sharedWithMe || [] : appData.recordings || [];
}

function findRecordingByKey(key) {
  return (
    (appData.recordings || []).find((r) => r.key === key) ||
    (appData.sharedWithMe || []).find((r) => r.key === key) ||
    null
  );
}

// ==================== VIEW A: CLEAN RECORDINGS LIST ====================
function renderList() {
  const source = getActiveRecords();
  const q = (document.getElementById('archive-search').value || '').toLowerCase();
  const filtered = source.filter((r) => {
    const platOk = activeFilter === 'all' || (r.platform || '').toLowerCase() === activeFilter;
    const title = displayTitle(r).toLowerCase();
    const org = displayOrganizer(r).toLowerCase();
    return platOk && (!q || title.includes(q) || org.includes(q));
  });

  document.getElementById('results-count').textContent = `${filtered.length} recording${filtered.length === 1 ? '' : 's'}`;
  const listEl = document.getElementById('recordings-list');

  if (filtered.length === 0) {
    const msg =
      currentNav === 'shared'
        ? 'No recordings have been shared with you yet.<br/>Open any recording in <strong>Recordings</strong> and click <strong>Share</strong> to collaborate with teammates.'
        : 'No recordings yet.<br/>Click <strong>New recording</strong> or open Google Meet, Zoom, or Teams and click the Recaply icon in Chrome.';
    listEl.innerHTML = `<div class="empty-state">${msg}</div>`;
    return;
  }

  listEl.innerHTML = filtered
    .map((r) => {
      const title = displayTitle(r);
      const org = displayOrganizer(r);
      const dur = fmtShort(parseDurationSeconds(r));
      const dateStr = r.completedAt
        ? new Date(r.completedAt).toLocaleString('en-US', { month: 'short', day: 'numeric', hour: 'numeric', minute: '2-digit' })
        : '';
      const sharedCount = (r.sharedWith || []).length;

      return `
        <button class="rec-row" data-open-key="${escapeHtml(r.key)}">
          <div class="rec-row-left">
            <div class="rec-thumb-icon">
              <svg width="20" height="20" viewBox="0 0 24 24" fill="none" stroke="#1D63ED" stroke-width="2"><polygon points="6 4 20 12 6 20 6 4" fill="#EBF2FF"/></svg>
            </div>
            <div style="min-width:0;">
              <div class="rec-row-title">${escapeHtml(title)}</div>
              <div class="rec-row-meta">
                <span>${escapeHtml(dateStr)}</span>
                <span>·</span>
                <span>Duration: ${escapeHtml(dur)}</span>
                <span>·</span>
                <span>${escapeHtml(org)}</span>
              </div>
            </div>
          </div>
          <div class="rec-row-right">
            ${sharedCount > 0 ? `<span class="shared-pill">Shared (${sharedCount})</span>` : ''}
            <span class="platform-tag ${platformTagClass(r.platform)}">${escapeHtml(platformDisplayName(r))}</span>
          </div>
        </button>`;
    })
    .join('');

  listEl.querySelectorAll('[data-open-key]').forEach((row) => {
    row.addEventListener('click', () => {
      openedRecKey = row.dataset.openKey;
      activeDetailTab = 'notes';
      showView('view-player');
      renderPlayerPage();
    });
  });
}

// ==================== VIEW B: FOCUSED SINGLE-COLUMN PLAYER ====================
async function renderPlayerPage() {
  const rec = findRecordingByKey(openedRecKey);
  if (!rec) {
    navigateNav(currentNav);
    return;
  }

  const root = document.getElementById('player-page-root');
  const title = displayTitle(rec);
  const org = displayOrganizer(rec);
  const knownDuration = parseDurationSeconds(rec);
  const dateStr = rec.completedAt
    ? new Date(rec.completedAt).toLocaleString('en-US', { month: 'short', day: 'numeric', hour: 'numeric', minute: '2-digit' })
    : '';
  const daysLeft = rec.expiresAt
    ? Math.max(0, Math.ceil((Date.parse(rec.expiresAt) - Date.now()) / (24 * 60 * 60 * 1000)))
    : 7;

  root.innerHTML = `
    <div class="player-header">
      <div class="player-header-left">
        <button id="btn-back-list" class="back-btn" title="Back to recordings">
          <svg width="20" height="20" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><line x1="19" y1="12" x2="5" y2="12"/><polyline points="12 19 5 12 12 5"/></svg>
        </button>
        <div style="min-width:0;">
          <h1 class="player-title">${escapeHtml(title)}</h1>
          <div class="player-meta-line">
            <span>${escapeHtml(dateStr)}</span>
            <span>·</span>
            <span>Duration: ${escapeHtml(fmtShort(knownDuration))}</span>
            <span class="mini-avatar">${escapeHtml(org[0].toUpperCase())}</span>
            <span>${escapeHtml(org)}</span>
            <span>·</span>
            <span>Expires in ${daysLeft}d</span>
          </div>
        </div>
      </div>

      <div class="player-header-actions">
        <div class="share-split">
          <button id="btn-player-share" class="share-split-main">
            <svg width="15" height="15" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><circle cx="18" cy="5" r="3"/><circle cx="6" cy="12" r="3"/><circle cx="18" cy="19" r="3"/><line x1="8.59" y1="13.51" x2="15.42" y2="17.49"/><line x1="15.41" y1="6.51" x2="8.59" y2="10.49"/></svg>
            Share
          </button>
          <button id="btn-player-copy" class="share-split-copy" title="Copy share link">
            <svg width="15" height="15" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><path d="M10 13a5 5 0 0 0 7.54.54l3-3a5 5 0 0 0-7.07-7.07l-1.72 1.71"/><path d="M14 11a5 5 0 0 0-7.54-.54l-3 3a5 5 0 0 0 7.07 7.07l1.71-1.71"/></svg>
          </button>
        </div>

        <button id="btn-more-menu" class="more-btn" title="More options">
          <svg width="17" height="17" viewBox="0 0 24 24" fill="currentColor"><circle cx="12" cy="5" r="1.8"/><circle cx="12" cy="12" r="1.8"/><circle cx="12" cy="19" r="1.8"/></svg>
        </button>

        <div id="more-menu-dropdown" class="more-menu hidden">
          <button id="menu-rename" class="more-menu-item">Rename</button>
          <button id="menu-download" class="more-menu-item">Download video</button>
          <button id="menu-delete" class="more-menu-item danger">Delete recording</button>
        </div>
      </div>
    </div>

    <!-- Custom Branded 16:9 Media Player -->
    <div id="custom-player" class="custom-player">
      <video id="rec-video" preload="metadata" playsinline></video>
      <div id="audio-only-stage" class="audio-only-stage ${rec.isAudioOnly ? '' : 'hidden'}">
        <div class="audio-only-icon">
          <svg width="20" height="20" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><path d="M12 3v18M8 8v8M16 8v8M4 11v2M20 11v2"/></svg>
        </div>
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
            <button id="ctrl-play" class="ctrl-btn" title="Play / Pause">
              <svg id="icon-play" width="18" height="18" viewBox="0 0 24 24" fill="currentColor"><polygon points="6 4 20 12 6 20 6 4"/></svg>
              <svg id="icon-pause" class="hidden" width="18" height="18" viewBox="0 0 24 24" fill="currentColor"><rect x="6" y="4" width="4" height="16" rx="1"/><rect x="14" y="4" width="4" height="16" rx="1"/></svg>
            </button>
            <button id="ctrl-back5" class="ctrl-btn" title="Back 5 seconds">-5s</button>
            <button id="ctrl-fwd5" class="ctrl-btn" title="Forward 5 seconds">+5s</button>
            <button id="ctrl-mute" class="ctrl-btn" title="Mute / Unmute">
              <svg width="17" height="17" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><polygon points="11 5 6 9 2 9 2 15 6 15 11 19 11 5"/><path d="M15.54 8.46a5 5 0 0 1 0 7.07"/></svg>
            </button>
            <span id="time-readout" class="time-readout mono">00:00 / ${escapeHtml(fmtShort(knownDuration))}</span>
          </div>

          <div class="controls-right">
            <button id="ctrl-speed" class="ctrl-btn mono" title="Playback speed">1x</button>
            <button id="ctrl-fs" class="ctrl-btn" title="Fullscreen">
              <svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><polyline points="15 3 21 3 21 9"/><polyline points="9 21 3 21 3 15"/><line x1="21" y1="3" x2="14" y2="10"/><line x1="3" y1="21" x2="10" y2="14"/></svg>
            </button>
          </div>
        </div>
      </div>
    </div>

    <!-- 4-Tab Workspace Below Player -->
    <div class="detail-tabs" role="tablist">
      <button class="detail-tab ${activeDetailTab === 'notes' ? 'active' : ''}" data-dtab="notes">Notes</button>
      <button class="detail-tab ${activeDetailTab === 'comments' ? 'active' : ''}" data-dtab="comments">Comments</button>
      <button class="detail-tab ${activeDetailTab === 'transcript' ? 'active' : ''}" data-dtab="transcript">Transcript</button>
      <button class="detail-tab ${activeDetailTab === 'summary' ? 'active' : ''}" data-dtab="summary">Action Items</button>
    </div>

    <div id="detail-tab-content" class="tab-panel-box"></div>
  `;

  // Wire header controls
  document.getElementById('btn-back-list').addEventListener('click', () => navigateNav(currentNav));
  document.getElementById('btn-player-share').addEventListener('click', () => openShareModal(rec));
  document.getElementById('btn-player-copy').addEventListener('click', async () => {
    const r = await send('GET_PLAYBACK_URL', { key: rec.key, download: false });
    if (r.ok && r.data?.url) {
      await navigator.clipboard.writeText(r.data.url);
      toast('Share link copied to clipboard');
    }
  });

  const moreBtn = document.getElementById('btn-more-menu');
  const moreDrop = document.getElementById('more-menu-dropdown');
  moreBtn.addEventListener('click', (e) => {
    e.stopPropagation();
    moreDrop.classList.toggle('hidden');
  });
  document.addEventListener('click', () => moreDrop.classList.add('hidden'), { once: true });

  document.getElementById('menu-rename').addEventListener('click', async () => {
    const next = prompt('Rename meeting recording:', title);
    if (!next || !next.trim()) return;
    const res = await send('UPDATE_RECORDING_META', { key: rec.key, title: next.trim() });
    if (res.ok) {
      toast('Recording renamed');
      await loadAll();
      renderPlayerPage();
    }
  });

  document.getElementById('menu-download').addEventListener('click', async () => {
    const r = await send('GET_PLAYBACK_URL', { key: rec.key, download: true });
    if (r.ok && r.data?.url) chrome.tabs.create({ url: r.data.url });
  });

  document.getElementById('menu-delete').addEventListener('click', async () => {
    if (!confirm(`Delete "${title}" permanently?`)) return;
    const r = await send('DELETE_RECORDING', { key: rec.key });
    if (r.ok) {
      toast('Recording deleted');
      await loadAll();
      navigateNav(currentNav);
    }
  });

  // Wire Custom Media Player
  const video = document.getElementById('rec-video');
  const playRes = await send('GET_PLAYBACK_URL', { key: rec.key, download: false });
  if (playRes.ok && playRes.data?.url) {
    video.src = playRes.data.url;
  }

  let effectiveDuration = knownDuration;
  const speeds = [1, 1.25, 1.5, 2];
  let speedIdx = 0;

  function syncPlayerUI() {
    const dur = Number.isFinite(video.duration) && video.duration > 0 ? video.duration : effectiveDuration;
    if (dur > 0) effectiveDuration = dur;
    const cur = video.currentTime || 0;
    const pct = dur > 0 ? Math.min(100, (cur / dur) * 100) : 0;

    document.getElementById('scrubber-fill').style.width = `${pct}%`;
    document.getElementById('scrubber-thumb').style.left = `${pct}%`;
    document.getElementById('time-readout').textContent = `${fmtShort(cur)} / ${fmtShort(dur)}`;

    const playing = !video.paused && !video.ended;
    document.getElementById('icon-play').classList.toggle('hidden', playing);
    document.getElementById('icon-pause').classList.toggle('hidden', !playing);
  }

  video.addEventListener('loadedmetadata', () => {
    if (video.videoWidth === 0 && video.videoHeight === 0) {
      document.getElementById('audio-only-stage').classList.remove('hidden');
    }
    syncPlayerUI();
  });
  video.addEventListener('timeupdate', syncPlayerUI);
  video.addEventListener('play', syncPlayerUI);
  video.addEventListener('pause', syncPlayerUI);
  video.addEventListener('ended', syncPlayerUI);

  function togglePlay() {
    if (video.paused) video.play().catch(() => {});
    else video.pause();
  }

  video.addEventListener('click', togglePlay);
  document.getElementById('ctrl-play').addEventListener('click', togglePlay);
  document.getElementById('ctrl-back5').addEventListener('click', () => {
    video.currentTime = Math.max(0, (video.currentTime || 0) - 5);
    syncPlayerUI();
  });
  document.getElementById('ctrl-fwd5').addEventListener('click', () => {
    const dur = Number.isFinite(video.duration) && video.duration > 0 ? video.duration : effectiveDuration;
    video.currentTime = Math.min(dur || 99999, (video.currentTime || 0) + 5);
    syncPlayerUI();
  });
  document.getElementById('ctrl-mute').addEventListener('click', () => {
    video.muted = !video.muted;
    document.getElementById('ctrl-mute').style.opacity = video.muted ? '0.45' : '1';
  });
  document.getElementById('ctrl-speed').addEventListener('click', () => {
    speedIdx = (speedIdx + 1) % speeds.length;
    video.playbackRate = speeds[speedIdx];
    document.getElementById('ctrl-speed').textContent = `${speeds[speedIdx]}x`;
  });
  document.getElementById('ctrl-fs').addEventListener('click', () => {
    const shell = document.getElementById('custom-player');
    if (document.fullscreenElement) document.exitFullscreen();
    else shell.requestFullscreen?.();
  });

  document.getElementById('scrubber').addEventListener('click', (e) => {
    const rect = e.currentTarget.getBoundingClientRect();
    const ratio = Math.max(0, Math.min(1, (e.clientX - rect.left) / rect.width));
    const dur = Number.isFinite(video.duration) && video.duration > 0 ? video.duration : effectiveDuration;
    if (dur > 0) {
      video.currentTime = ratio * dur;
      syncPlayerUI();
    }
  });

  // Tab switching below player
  root.querySelectorAll('.detail-tab').forEach((btn) => {
    btn.addEventListener('click', () => {
      activeDetailTab = btn.dataset.dtab;
      root.querySelectorAll('.detail-tab').forEach((b) => b.classList.toggle('active', b === btn));
      renderDetailTabContent(rec, video);
    });
  });

  renderDetailTabContent(rec, video);
}

function renderDetailTabContent(rec, video) {
  const box = document.getElementById('detail-tab-content');
  if (!box) return;

  if (activeDetailTab === 'notes') {
    const markers = rec.markers || [];
    box.innerHTML = `
      <div class="inline-add-row">
        <input id="input-note" type="text" class="input" placeholder="Add a timestamped note at the current moment..." />
        <button id="btn-save-note" class="btn btn-primary">Add Note</button>
      </div>
      <div class="items-stack">
        ${
          markers.length
            ? markers
                .map(
                  (m) => `
                  <button class="note-item" data-seek="${Number(m.seconds) || 0}">
                    <span class="ts-badge mono">${escapeHtml(m.time)}</span>
                    <span>${escapeHtml(m.label)}</span>
                  </button>`
                )
                .join('')
            : `<div style="font-size:13px;color:#64748B;">No notes yet. Add a note above to jump back to key decisions anytime.</div>`
        }
      </div>
    `;
    box.querySelectorAll('[data-seek]').forEach((btn) => {
      btn.addEventListener('click', () => {
        if (video) {
          video.currentTime = Number(btn.dataset.seek) || 0;
          video.play().catch(() => {});
        }
      });
    });
    document.getElementById('btn-save-note').addEventListener('click', async () => {
      const text = document.getElementById('input-note').value.trim();
      if (!text) return;
      const secs = Math.floor(video?.currentTime || 0);
      const next = [...markers, { seconds: secs, time: fmtShort(secs), label: text }].sort(
        (a, b) => (a.seconds || 0) - (b.seconds || 0)
      );
      const res = await send('UPDATE_RECORDING_META', { key: rec.key, markers: next });
      if (res.ok) {
        rec.markers = next;
        toast('Note saved');
        renderDetailTabContent(rec, video);
      }
    });
    return;
  }

  if (activeDetailTab === 'comments') {
    const comments = rec.comments || [];
    box.innerHTML = `
      <div class="inline-add-row">
        <input id="input-comment" type="text" class="input" placeholder="Leave a comment for your team..." />
        <button id="btn-save-comment" class="btn btn-primary">Post</button>
      </div>
      <div class="items-stack">
        ${
          comments.length
            ? comments
                .map(
                  (c) => `
                  <div class="comment-card">
                    <div class="comment-head">
                      <span class="comment-author"><span class="mini-avatar">${escapeHtml((c.author || 'Y')[0].toUpperCase())}</span> ${escapeHtml(c.author || 'You')}</span>
                      <span class="mono">${escapeHtml(c.time || '00:00')}</span>
                    </div>
                    <div style="font-size:13.5px;">${escapeHtml(c.text)}</div>
                  </div>`
                )
                .join('')
            : `<div style="font-size:13px;color:#64748B;">No team comments yet. Start a discussion around this recording.</div>`
        }
      </div>
    `;
    document.getElementById('btn-save-comment').addEventListener('click', async () => {
      const text = document.getElementById('input-comment').value.trim();
      if (!text) return;
      const author = appData.gmail?.account?.email || 'You';
      const next = [
        ...comments,
        { author, text, time: fmtShort(video?.currentTime || 0), createdAt: new Date().toISOString() },
      ];
      const res = await send('UPDATE_RECORDING_META', { key: rec.key, comments: next });
      if (res.ok) {
        rec.comments = next;
        toast('Comment posted');
        renderDetailTabContent(rec, video);
      }
    });
    return;
  }

  if (activeDetailTab === 'transcript') {
    box.innerHTML = `
      <div style="display:flex;justify-content:space-between;align-items:center;margin-bottom:10px;">
        <span style="font-size:13px;font-weight:600;">Meeting Transcript</span>
        <button id="btn-save-transcript" class="btn btn-soft">Save Transcript</button>
      </div>
      <textarea id="transcript-text" class="transcript-area" placeholder="Paste or edit the meeting transcript here...">${escapeHtml(rec.transcript || '')}</textarea>
    `;
    document.getElementById('btn-save-transcript').addEventListener('click', async () => {
      const transcript = document.getElementById('transcript-text').value;
      const res = await send('UPDATE_RECORDING_META', { key: rec.key, transcript });
      if (res.ok) {
        rec.transcript = transcript;
        toast('Transcript saved');
      }
    });
    return;
  }

  // Action Items & Participants
  const actionItems = rec.actionItems || [];
  const shared = rec.sharedWith || [];
  box.innerHTML = `
    <div class="inline-add-row">
      <input id="input-action" type="text" class="input" placeholder="Add a follow-up action item..." />
      <button id="btn-save-action" class="btn btn-primary">Add Item</button>
    </div>
    <div class="items-stack" style="margin-bottom:16px;">
      ${
        actionItems.length
          ? actionItems
              .map(
                (a, idx) => `
                <label class="action-item-row ${a.done ? 'done' : ''}">
                  <input type="checkbox" data-toggle-action="${idx}" ${a.done ? 'checked' : ''} />
                  <span>${escapeHtml(a.text)}</span>
                </label>`
              )
              .join('')
          : `<div style="font-size:13px;color:#64748B;">No action items yet. Track next steps from this meeting here.</div>`
      }
    </div>
    <div style="padding-top:12px;border-top:1px solid #F1F5F9;font-size:12.5px;color:#64748B;">
      <strong>Shared with:</strong> ${shared.length ? shared.map((s) => escapeHtml(s.email)).join(', ') : 'Only you'}
    </div>
  `;

  document.getElementById('btn-save-action').addEventListener('click', async () => {
    const text = document.getElementById('input-action').value.trim();
    if (!text) return;
    const next = [...actionItems, { text, done: false }];
    const res = await send('UPDATE_RECORDING_META', { key: rec.key, actionItems: next });
    if (res.ok) {
      rec.actionItems = next;
      toast('Action item added');
      renderDetailTabContent(rec, video);
    }
  });

  box.querySelectorAll('[data-toggle-action]').forEach((cb) => {
    cb.addEventListener('change', async () => {
      const idx = Number(cb.dataset.toggleAction);
      const next = actionItems.map((item, i) => (i === idx ? { ...item, done: cb.checked } : item));
      const res = await send('UPDATE_RECORDING_META', { key: rec.key, actionItems: next });
      if (res.ok) {
        rec.actionItems = next;
        renderDetailTabContent(rec, video);
      }
    });
  });
}

// ==================== SHARE MODAL ====================
function openShareModal(rec) {
  shareModalKey = rec.key;
  document.getElementById('share-modal-title').textContent = `Share "${displayTitle(rec)}"`;
  document.getElementById('share-email-input').value = '';
  renderSharePeople(rec);
  document.getElementById('share-modal').classList.remove('hidden');
}

function closeShareModal() {
  shareModalKey = null;
  document.getElementById('share-modal').classList.add('hidden');
}

function renderSharePeople(rec) {
  const list = document.getElementById('share-people-list');
  const people = rec.sharedWith || [];
  if (people.length === 0) {
    list.innerHTML = `<div style="font-size:12.5px;color:#64748B;">Only you have access right now.</div>`;
    return;
  }
  list.innerHTML = people
    .map(
      (p) => `
      <div class="share-person-row">
        <div>
          <div style="font-weight:600;">${escapeHtml(p.email)}</div>
          <div style="font-size:11.5px;color:#64748B;">${p.role === 'editor' ? 'Can edit' : 'Can view'}</div>
        </div>
        <button class="btn btn-ghost" style="padding:4px 9px;font-size:12px;" data-remove-email="${escapeHtml(p.email)}">Remove</button>
      </div>`
    )
    .join('');

  list.querySelectorAll('[data-remove-email]').forEach((btn) => {
    btn.addEventListener('click', async () => {
      const next = people.filter((p) => p.email !== btn.dataset.removeEmail);
      const res = await send('UPDATE_RECORDING_META', { key: rec.key, sharedWith: next });
      if (res.ok) {
        toast('Access removed');
        await loadAll();
        const fresh = findRecordingByKey(rec.key);
        if (fresh) renderSharePeople(fresh);
      }
    });
  });
}

document.getElementById('btn-close-share').addEventListener('click', closeShareModal);
document.getElementById('btn-share-done').addEventListener('click', closeShareModal);
document.getElementById('share-modal').addEventListener('click', (e) => {
  if (e.target.id === 'share-modal') closeShareModal();
});

document.getElementById('btn-send-share').addEventListener('click', async () => {
  if (!shareModalKey) return;
  const emails = document
    .getElementById('share-email-input')
    .value.split(/[,;\s]+/)
    .map((e) => e.trim())
    .filter((e) => e.includes('@'));
  if (emails.length === 0) return toast('Enter a valid email address');
  const role = document.getElementById('share-role-select').value;
  const res = await send('SHARE_RECORDING', { key: shareModalKey, emails, role });
  if (res.ok) {
    document.getElementById('share-email-input').value = '';
    toast(`Shared with ${emails.join(', ')}`);
    await loadAll();
    const fresh = findRecordingByKey(shareModalKey);
    if (fresh) renderSharePeople(fresh);
  }
});

document.getElementById('btn-modal-copy-link').addEventListener('click', async () => {
  if (!shareModalKey) return;
  const r = await send('GET_PLAYBACK_URL', { key: shareModalKey, download: false });
  if (r.ok && r.data?.url) {
    await navigator.clipboard.writeText(r.data.url);
    toast('Share link copied');
  }
});

// ==================== INVITES & SETTINGS ====================
function renderInvites() {
  const invites = appData.gmail?.invites || [];
  const grid = document.getElementById('invites-grid');
  if (invites.length === 0) {
    grid.innerHTML = `<div class="empty-state" style="grid-column:1/-1;">No upcoming meetings synced yet.<br/>Click <strong>Connect / Sync Gmail</strong> above to import Meet, Zoom, and Teams invites automatically.</div>`;
    return;
  }
  grid.innerHTML = invites
    .map(
      (inv) => `
      <div class="surface-card" style="display:flex;flex-direction:column;gap:10px;">
        <div style="display:flex;justify-content:space-between;align-items:center;">
          <span class="platform-tag ${platformTagClass(inv.platform)}">${escapeHtml(platformDisplayName(inv))}</span>
          <span style="font-size:12px;color:#64748B;">${new Date(inv.startTime).toLocaleDateString(undefined, { month: 'short', day: 'numeric', hour: '2-digit', minute: '2-digit' })}</span>
        </div>
        <div style="font-size:15px;font-weight:700;">${escapeHtml(inv.title)}</div>
        <div style="font-size:12.5px;color:#64748B;">Organizer: ${escapeHtml(inv.organizer)}</div>
        <button class="btn btn-primary" data-open-meeting="${escapeHtml(inv.meetingUrl)}">Open in Chrome</button>
      </div>`
    )
    .join('');

  grid.querySelectorAll('[data-open-meeting]').forEach((btn) => {
    btn.addEventListener('click', () => chrome.tabs.create({ url: btn.dataset.openMeeting }));
  });
}

async function checkMicPermission() {
  const pill = document.getElementById('mic-perm-pill');
  try {
    const status = await navigator.permissions.query({ name: 'microphone' });
    if (status.state === 'granted') {
      pill.textContent = 'Microphone Ready';
      pill.className = 'soft-pill ok';
    } else {
      pill.textContent = 'Permission Needed';
      pill.className = 'soft-pill warn';
    }
  } catch {
    pill.textContent = 'Allow Mic';
  }
}

function renderSettings() {
  const s = appData.settings || {};
  const connected = Boolean(appData.gmail?.account?.connected);
  document.getElementById('gmail-status-pill').textContent = connected ? 'Connected' : 'Not connected';
  document.getElementById('gmail-status-pill').className = connected ? 'soft-pill ok' : 'soft-pill';
  document.getElementById('settings-gmail-email').textContent = connected
    ? appData.gmail.account.email
    : 'No Google account connected';
  document.getElementById('btn-gmail-connect').textContent = connected ? 'Sync Now' : 'Connect';
  document.getElementById('btn-gmail-disconnect').classList.toggle('hidden', !connected);

  document.getElementById('set-gmailScanEnabled').checked = Boolean(s.gmailScanEnabled);
  document.getElementById('set-preMeetingReminder').checked = Boolean(s.preMeetingReminder);
  document.getElementById('set-attachGmailMetadata').checked = Boolean(s.attachGmailMetadata);
  document.getElementById('set-videoResolution').value = s.videoResolution || '1080p';
  document.getElementById('set-dockBehavior').value = s.dockBehavior === 'off' ? 'off' : 'prompt';
  checkMicPermission();
}

async function loadAll() {
  const [full, listRes] = await Promise.all([send('GET_FULL_STATE'), send('LIST_RECORDINGS')]);
  if (full.ok) {
    appData.settings = full.settings;
    appData.gmail = full.gmail;
    appData.recordings = full.recordings || [];
  }
  if (listRes.ok && listRes.data) {
    appData.recordings = listRes.data.recordings || appData.recordings;
    appData.sharedWithMe = listRes.data.sharedWithMe || [];
  }
  renderProfile();
  if (!openedRecKey) {
    if (currentNav === 'recordings' || currentNav === 'shared') renderList();
    if (currentNav === 'invites') renderInvites();
    if (currentNav === 'settings') renderSettings();
  }
}

// Events
document.querySelectorAll('.nav-item').forEach((btn) => {
  btn.addEventListener('click', () => navigateNav(btn.dataset.view));
});

document.getElementById('btn-new-recording').addEventListener('click', async () => {
  const tabs = await chrome.tabs.query({});
  const meetingTab = tabs.find((t) =>
    /meet\.google\.com|zoom\.us\/(?:wc|j)|teams\.(?:microsoft|live)\.com/i.test(t.url || '')
  );
  if (meetingTab) {
    await chrome.tabs.update(meetingTab.id, { active: true });
    await chrome.windows.update(meetingTab.windowId, { focused: true });
    toast('Switched to your meeting tab — click the Recaply icon in Chrome to start');
  } else {
    chrome.tabs.create({ url: 'https://meet.google.com/new' });
  }
});

document.querySelectorAll('.filter-btn').forEach((btn) => {
  btn.addEventListener('click', () => {
    activeFilter = btn.dataset.filter;
    document.querySelectorAll('.filter-btn').forEach((b) => b.classList.toggle('active', b === btn));
    renderList();
  });
});

document.getElementById('archive-search').addEventListener('input', renderList);
document.getElementById('btn-refresh-archive').addEventListener('click', async () => {
  await loadAll();
  toast('Recordings refreshed');
});

async function handleGmailSync() {
  const connected = Boolean(appData.gmail?.account?.connected);
  const res = await send(connected ? 'SYNC_GMAIL' : 'CONNECT_GMAIL');
  if (!res.ok) return toast(res.error || 'Gmail connection failed');
  await loadAll();
  toast(`Synced ${res.gmail.invites.length} upcoming meetings`);
}
document.getElementById('btn-gmail-connect').addEventListener('click', handleGmailSync);
document.getElementById('btn-invites-sync').addEventListener('click', handleGmailSync);
document.getElementById('btn-gmail-disconnect').addEventListener('click', async () => {
  await send('DISCONNECT_GMAIL');
  await loadAll();
  toast('Disconnected Google account');
});

async function saveCurrentSettings() {
  const settings = {
    gmailScanEnabled: document.getElementById('set-gmailScanEnabled').checked,
    preMeetingReminder: document.getElementById('set-preMeetingReminder').checked,
    attachGmailMetadata: document.getElementById('set-attachGmailMetadata').checked,
    videoResolution: document.getElementById('set-videoResolution').value,
    dockBehavior: document.getElementById('set-dockBehavior').value,
  };
  const res = await send('SAVE_SETTINGS', { settings });
  if (res.ok) {
    appData.settings = res.settings;
    toast('Settings saved');
  }
}

['set-gmailScanEnabled', 'set-preMeetingReminder', 'set-attachGmailMetadata', 'set-videoResolution', 'set-dockBehavior'].forEach(
  (id) => document.getElementById(id).addEventListener('change', saveCurrentSettings)
);

document.getElementById('btn-grant-mic').addEventListener('click', async () => {
  try {
    const stream = await navigator.mediaDevices.getUserMedia({ audio: true });
    for (const track of stream.getTracks()) track.stop();
    await checkMicPermission();
    toast('Microphone enabled for Recaply');
  } catch (err) {
    toast(`Microphone denied: ${err.message}`);
  }
});

// Initial route
const initialHash = location.hash.replace('#', '');
if (initialHash === 'settings' || initialHash === 'invites' || initialHash === 'shared') {
  navigateNav(initialHash);
} else {
  navigateNav('recordings');
}
loadAll();

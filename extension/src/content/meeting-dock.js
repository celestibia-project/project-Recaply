(() => {
  if (window.__RECAPLY_DOCK_MOUNTED__) return;
  window.__RECAPLY_DOCK_MOUNTED__ = true;

  const host = document.createElement('div');
  host.id = 'recaply-floating-dock-host';
  host.style.cssText = 'position:fixed;bottom:84px;left:24px;z-index:2147483647;';
  document.documentElement.appendChild(host);

  const shadow = host.attachShadow({ mode: 'open' });

  const style = document.createElement('style');
  style.textContent = `
    :host { all: initial; font-family: 'Plus Jakarta Sans', -apple-system, BlinkMacSystemFont, 'Inter', sans-serif; }
    .pill {
      display: inline-flex; align-items: center; gap: 10px;
      padding: 8px 13px; border-radius: 999px;
      background: rgba(255, 255, 255, 0.96); color: #0F172A;
      border: 1px solid rgba(15, 23, 42, 0.08);
      box-shadow: 0 12px 32px rgba(15, 23, 42, 0.14);
      backdrop-filter: blur(14px); font-size: 12.5px; line-height: 1;
      user-select: none;
    }
    .dot { width: 8px; height: 8px; border-radius: 999px; background: #2563EB; flex-shrink: 0; }
    .muted { color: #64748B; }
    .btn {
      cursor: pointer; border: none; padding: 6px 12px; border-radius: 999px;
      font-size: 12px; font-weight: 600; transition: background 150ms ease;
    }
    .btn-primary { background: #2563EB; color: #FFFFFF; }
    .btn-primary:hover { background: #1D4ED8; }
    .btn-ghost { background: transparent; color: #94A3B8; padding: 4px 6px; }
    .btn-ghost:hover { color: #0F172A; }
    .tip {
      margin-top: 8px; padding: 8px 12px; border-radius: 12px;
      background: #0F172A; color: #F8FAFC;
      box-shadow: 0 8px 20px rgba(15,23,42,0.22); font-size: 11.5px; max-width: 310px; line-height: 1.4;
    }
  `;
  shadow.appendChild(style);

  const root = document.createElement('div');
  shadow.appendChild(root);

  let dismissed = false;
  let tipText = '';
  let tipTimer = null;
  let latestStatus = 'idle';
  let dockBehavior = 'prompt';
  let callEndedNotified = false;
  const seenParticipants = new Set();
  let lastParticipantsKey = '';

  const UI_LABEL_BLOCKLIST = /^(you|yourself|me|presentation|you're presenting|presenting|pin|unpin|mute|unmute|more options|host|guest|meeting|call|audio|video|camera|microphone|captions|chat|people|participants|activities|settings|leave call|rejoin|return to home screen)$/i;

  function cleanParticipantName(raw = '') {
    let s = String(raw || '')
      .replace(/\(you\)/gi, '')
      .replace(/\(presenting.*?\)/gi, '')
      .replace(/,?\s*presenting$/i, '')
      .replace(/\s+/g, ' ')
      .trim();
    if (s.length < 2 || s.length > 60) return '';
    if (UI_LABEL_BLOCKLIST.test(s)) return '';
    if (/^\d{1,2}:\d{2}/.test(s)) return '';
    if (/[{}\[\]<>]/.test(s)) return '';
    return s;
  }

  function detectCallParticipants() {
    const hostName = window.location.hostname.toLowerCase();
    const selectors = [];

    if (hostName === 'meet.google.com') {
      selectors.push(
        '[data-self-name]',
        '[data-participant-id] [data-self-name]',
        '.zWGUib',
        '.XEazBc',
        '.ZjFb7c',
        '[role="listitem"] span[dir="auto"]'
      );
    } else if (hostName.endsWith('zoom.us')) {
      selectors.push('.video-avatar__avatar-name', '.participants-item__display-name', '.footer-button__button-label');
    } else if (hostName === 'teams.microsoft.com' || hostName === 'teams.live.com') {
      selectors.push('[data-tid="participant-display-name"]', '[data-cid="roster-participant"] span');
    }

    for (const sel of selectors) {
      let nodes;
      try {
        nodes = document.querySelectorAll(sel);
      } catch {
        continue;
      }
      for (const el of nodes) {
        const raw = el.getAttribute('data-self-name') || el.textContent || '';
        const cleaned = cleanParticipantName(raw);
        if (cleaned) seenParticipants.add(cleaned);
      }
    }
    return Array.from(seenParticipants);
  }

  function reportParticipantsIfChanged() {
    if (latestStatus !== 'recording' && latestStatus !== 'paused') return;
    const list = detectCallParticipants();
    const key = list.join('|');
    if (!key || key === lastParticipantsKey) return;
    lastParticipantsKey = key;
    chrome.runtime.sendMessage({ type: 'MEETING_PARTICIPANTS', participants: list }).catch(() => {});
  }

  // --- Detect if user has left/ended the meeting (to auto-stop & mute cleanly) ---
  function detectCallEnded() {
    const hostName = window.location.hostname.toLowerCase();
    if (hostName === 'meet.google.com') {
      const headings = document.querySelectorAll('h1, h2, [role="heading"]');
      for (const el of headings) {
        const txt = (el.textContent || '').trim().toLowerCase();
        if (
          txt.includes("you've left the meeting") ||
          txt.includes('you left the meeting') ||
          txt.includes('the call ended') ||
          txt.includes('you have left the meeting')
        ) {
          return true;
        }
      }
      return false;
    }
    if (hostName.endsWith('zoom.us')) {
      const text = (document.body?.innerText || '').slice(0, 800).toLowerCase();
      return text.includes('this meeting has been ended') || text.includes('you have left the meeting');
    }
    if (hostName === 'teams.microsoft.com' || hostName === 'teams.live.com') {
      const text = (document.body?.innerText || '').slice(0, 800).toLowerCase();
      return text.includes('you left the meeting') || text.includes('call ended');
    }
    return false;
  }

  // --- Meeting Mute State Detection (WebRTC + DOM for Google Meet, Zoom Web, Microsoft Teams) ---
  function detectDomMicState() {
    const hostName = window.location.hostname.toLowerCase();

    if (hostName === 'meet.google.com') {
      const mutedToggleButtons = document.querySelectorAll(
        'button[data-is-muted], [role="button"][data-is-muted], button[jsname="BOHaEe"]'
      );
      for (const el of mutedToggleButtons) {
        const label = `${el.getAttribute('aria-label') || ''} ${el.getAttribute('data-tooltip') || ''}`.toLowerCase();
        if (/\b(camera|video|setting|caption|present|screen|leave|hand)\b/.test(label)) continue;
        const isMicLike =
          /\b(microphone|mic|audio)\b/.test(label) ||
          /\(\s*(?:⌘|ctrl)\s*\+\s*d\s*\)/i.test(label) ||
          el.getAttribute('jsname') === 'BOHaEe';
        if (!isMicLike) continue;
        const dataMuted = el.getAttribute('data-is-muted');
        if (dataMuted === 'true') return { detected: true, muted: true };
        if (dataMuted === 'false') return { detected: true, muted: false };
      }
      const fallbackButtons = document.querySelectorAll('button[aria-label*="microphone" i], button[aria-label*="mic" i]');
      for (const el of fallbackButtons) {
        const label = `${el.getAttribute('aria-label') || ''} ${el.getAttribute('data-tooltip') || ''}`.toLowerCase();
        if (/\b(camera|video|setting|select|test|speaker)\b/.test(label)) continue;
        if (/\b(turn on|unmute)\b/.test(label)) return { detected: true, muted: true };
        if (/\b(turn off|mute)\b/.test(label)) return { detected: true, muted: false };
      }
      return { detected: false, muted: false };
    }

    if (hostName.endsWith('zoom.us')) {
      const candidates = document.querySelectorAll(
        'button[aria-label*="mute" i], button[aria-label*="audio" i], .join-audio-container button'
      );
      for (const el of candidates) {
        const label = `${el.getAttribute('aria-label') || ''} ${el.textContent || ''}`.trim().toLowerCase();
        if (!label || /\b(video|camera|speaker|all|setting)\b/.test(label)) continue;
        if (/\b(unmute|join audio)\b/.test(label)) return { detected: true, muted: true };
        if (/\bmute\b/.test(label)) return { detected: true, muted: false };
      }
      return { detected: false, muted: false };
    }

    if (hostName === 'teams.microsoft.com' || hostName === 'teams.live.com') {
      const btn =
        document.querySelector('#microphone-button') ||
        document.querySelector('button[data-tid="toggle-mute"]') ||
        document.querySelector('button[aria-label*="Mute" i], button[aria-label*="Unmute" i]');
      if (btn) {
        const label = `${btn.getAttribute('aria-label') || ''} ${btn.getAttribute('title') || ''}`.toLowerCase();
        const stateAttr = (btn.getAttribute('data-state') || '').toLowerCase();
        if (stateAttr === 'muted' || /\bunmute\b/.test(label)) return { detected: true, muted: true };
        if (stateAttr === 'unmuted' || /\bmute\b/.test(label)) return { detected: true, muted: false };
      }
      return { detected: false, muted: false };
    }

    return { detected: false, muted: false };
  }

  function detectMeetingMicState() {
    const ended = detectCallEnded();
    if (ended) {
      return { detected: true, muted: true, callEnded: true };
    }
    const dom = detectDomMicState();
    const rtcRaw = document.documentElement?.dataset?.recaplyRtcMicMuted;
    const rtcKnown = rtcRaw === 'true' || rtcRaw === 'false';
    const rtcMuted = rtcRaw === 'true';

    if (dom.detected && rtcKnown) {
      return { detected: true, muted: dom.muted || rtcMuted, callEnded: false };
    }
    if (dom.detected) return { ...dom, callEnded: false };
    if (rtcKnown) return { detected: true, muted: rtcMuted, callEnded: false };
    // Fail-closed on meeting domains: if call controls aren't visible yet (lobby/post-call), keep mic muted
    return { detected: false, muted: true, callEnded: false };
  }

  let lastReportedKey = '';
  let syncDebounce = null;

  function reportMeetingMicState(force = false) {
    if (latestStatus !== 'recording' && latestStatus !== 'paused') return null;

    const info = detectMeetingMicState();
    if (info.callEnded && !callEndedNotified) {
      callEndedNotified = true;
      chrome.runtime.sendMessage({ type: 'MEETING_CALL_ENDED' }).catch(() => {});
    }

    const key = `${info.detected}:${info.muted}:${info.callEnded}`;
    if (!force && key === lastReportedKey) return info;
    lastReportedKey = key;
    chrome.runtime
      .sendMessage({
        type: 'MEETING_MIC_STATE',
        detected: info.detected,
        muted: info.muted,
      })
      .catch(() => {});
    return info;
  }

  function scheduleMicCheck() {
    if (latestStatus !== 'recording' && latestStatus !== 'paused') return;
    if (syncDebounce) return;
    syncDebounce = setTimeout(() => {
      syncDebounce = null;
      reportMeetingMicState(false);
    }, 250);
  }

  // Lightweight observer: ONLY watches mute/call-state attributes (never heavy subtree childList scans on 2+ user calls)
  const observer = new MutationObserver(scheduleMicCheck);
  if (document.body) {
    observer.observe(document.body, {
      subtree: true,
      attributes: true,
      attributeFilter: ['data-is-muted', 'data-state'],
    });
  }
  if (document.documentElement) {
    observer.observe(document.documentElement, {
      attributes: true,
      attributeFilter: ['data-recaply-rtc-mic-muted'],
    });
  }

  // Gentle 750ms check while actively recording (catches DOM-only changes, participant names & call-ended screens)
  let pollCount = 0;
  setInterval(() => {
    if (latestStatus === 'recording' || latestStatus === 'paused') {
      reportMeetingMicState(false);
      pollCount += 1;
      if (pollCount % 3 === 1) {
        reportParticipantsIfChanged();
      }
    }
  }, 750);

  function showTip(text) {
    tipText = text;
    render();
    clearTimeout(tipTimer);
    tipTimer = setTimeout(() => {
      tipText = '';
      render();
    }, 4500);
  }

  function render() {
    const isActive = latestStatus !== 'idle';

    // CRITICAL: Always hide in-tab overlay while recording so it is NEVER burned into the captured video!
    if (isActive || dockBehavior !== 'prompt' || dismissed) {
      if (root.innerHTML !== '') root.innerHTML = '';
      return;
    }

    root.innerHTML = `
      <div class="pill">
        <span class="dot"></span>
        <span><strong>Recaply</strong> <span class="muted">· Record this meeting?</span></span>
        <button class="btn btn-primary" id="btn-start">Record</button>
        <button class="btn btn-ghost" id="btn-close" title="Dismiss">✕</button>
      </div>
      ${tipText ? `<div class="tip">${tipText}</div>` : ''}
    `;

    root.querySelector('#btn-start')?.addEventListener('click', () => {
      chrome.runtime.sendMessage({ type: 'START_RECORDING' }, (res) => {
        if (!res?.ok) {
          showTip('Click the Recaply icon in Chrome’s top-right toolbar to start recording cleanly.');
        }
      });
    });

    root.querySelector('#btn-close')?.addEventListener('click', () => {
      dismissed = true;
      render();
    });
  }

  chrome.runtime.onMessage.addListener((msg, _sender, sendResponse) => {
    if (msg?.type === 'STATE_UPDATED' && msg.state) {
      const prevStatus = latestStatus;
      latestStatus = msg.state.status || 'idle';
      if (prevStatus !== latestStatus) {
        if (latestStatus === 'idle') {
          callEndedNotified = false;
          lastReportedKey = '';
          seenParticipants.clear();
          lastParticipantsKey = '';
        }
        render();
        // Only sync once on transition INTO recording (breaks the previous infinite IPC ping-pong loop!)
        if (latestStatus === 'recording' && prevStatus === 'idle') {
          reportMeetingMicState(true);
          reportParticipantsIfChanged();
        }
      }
      return false;
    }
    if (msg?.type === 'QUERY_MEETING_MIC_STATE') {
      sendResponse({ ...detectMeetingMicState(), participants: detectCallParticipants() });
      return false;
    }
    return false;
  });

  chrome.runtime.sendMessage({ type: 'GET_FULL_STATE' }, (res) => {
    if (res?.ok) {
      latestStatus = res.state?.status || 'idle';
      dockBehavior = res.settings?.dockBehavior || 'prompt';
      render();
    }
  });
})();

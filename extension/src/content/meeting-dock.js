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
  let latestState = { status: 'idle' };
  let dockBehavior = 'prompt';

  // --- Meeting Mute State Detection (WebRTC + DOM for Google Meet, Zoom Web, Microsoft Teams) ---
  function detectDomMicState() {
    const hostName = window.location.hostname.toLowerCase();

    // 1. Google Meet
    if (hostName === 'meet.google.com') {
      const mutedToggleButtons = document.querySelectorAll(
        'button[data-is-muted], [role="button"][data-is-muted], button[jsname="BOHaEe"]'
      );
      for (const el of mutedToggleButtons) {
        const label = `${el.getAttribute('aria-label') || ''} ${el.getAttribute('data-tooltip') || ''}`.toLowerCase();
        // Exclude camera/video/settings toggles that also carry data-is-muted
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
      const fallbackButtons = document.querySelectorAll('button[aria-label], [role="button"][aria-label]');
      for (const el of fallbackButtons) {
        const label = `${el.getAttribute('aria-label') || ''} ${el.getAttribute('data-tooltip') || ''}`.toLowerCase();
        if (!/\b(microphone|mic)\b/.test(label) || /\b(camera|video|setting|select|test|speaker)\b/.test(label)) continue;
        if (/\b(turn on|unmute)\b/.test(label)) return { detected: true, muted: true };
        if (/\b(turn off|mute)\b/.test(label)) return { detected: true, muted: false };
      }
      return { detected: false, muted: false };
    }

    // 2. Zoom Web Client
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

    // 3. Microsoft Teams Web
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
    const dom = detectDomMicState();
    const rtcRaw = document.documentElement?.dataset?.recaplyRtcMicMuted;
    const rtcKnown = rtcRaw === 'true' || rtcRaw === 'false';
    const rtcMuted = rtcRaw === 'true';

    if (dom.detected && rtcKnown) {
      // If either WebRTC audio sender OR the call's mute button indicates muted -> stay muted
      return { detected: true, muted: dom.muted || rtcMuted };
    }
    if (dom.detected) return dom;
    if (rtcKnown) return { detected: true, muted: rtcMuted };
    return { detected: false, muted: false };
  }

  let lastReportedKey = '';
  let syncDebounce = null;

  function reportMeetingMicState(force = false) {
    const info = detectMeetingMicState();
    const key = `${info.detected}:${info.muted}`;
    if (!force && key === lastReportedKey) return info;
    lastReportedKey = key;
    chrome.runtime.sendMessage({
      type: 'MEETING_MIC_STATE',
      detected: info.detected,
      muted: info.muted,
    }).catch(() => {});
    return info;
  }

  function scheduleMicCheck() {
    clearTimeout(syncDebounce);
    syncDebounce = setTimeout(() => reportMeetingMicState(false), 80);
  }

  const observer = new MutationObserver(scheduleMicCheck);
  if (document.body) {
    observer.observe(document.body, {
      subtree: true,
      childList: true,
      attributes: true,
      attributeFilter: ['data-is-muted', 'aria-label', 'aria-pressed', 'aria-checked', 'data-state', 'title'],
    });
  }
  if (document.documentElement) {
    observer.observe(document.documentElement, {
      attributes: true,
      attributeFilter: ['data-recaply-rtc-mic-muted'],
    });
  }
  setInterval(() => {
    if (latestState.status === 'recording' || latestState.status === 'paused') {
      reportMeetingMicState(false);
    }
  }, 500);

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
    const isActive = latestState.status !== 'idle';

    // CRITICAL: Always hide in-tab overlay while recording so it is NEVER burned into the captured video!
    if (isActive || dockBehavior !== 'prompt' || dismissed) {
      root.innerHTML = '';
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
      latestState = msg.state;
      render();
      if (latestState.status === 'recording') {
        reportMeetingMicState(true);
      }
      return false;
    }
    if (msg?.type === 'QUERY_MEETING_MIC_STATE') {
      sendResponse(detectMeetingMicState());
      return false;
    }
    return false;
  });

  chrome.runtime.sendMessage({ type: 'GET_FULL_STATE' }, (res) => {
    if (res?.ok) {
      latestState = res.state || latestState;
      dockBehavior = res.settings?.dockBehavior || 'prompt';
      render();
      reportMeetingMicState(true);
    }
  });
})();

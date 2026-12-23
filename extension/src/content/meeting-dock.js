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

  chrome.runtime.onMessage.addListener((msg) => {
    if (msg?.type === 'STATE_UPDATED' && msg.state) {
      latestState = msg.state;
      render();
    }
  });

  chrome.runtime.sendMessage({ type: 'GET_FULL_STATE' }, (res) => {
    if (res?.ok) {
      latestState = res.state || latestState;
      dockBehavior = res.settings?.dockBehavior || 'prompt';
      render();
    }
  });
})();

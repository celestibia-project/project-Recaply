(() => {
  if (window.__RECAPLY_WEB_SYNC__) return;
  window.__RECAPLY_WEB_SYNC__ = true;

  function readWebSession() {
    const token = localStorage.getItem('recaply_jwt') || '';
    let user = null;
    try {
      const raw = localStorage.getItem('recaply_user');
      if (raw) user = JSON.parse(raw);
    } catch {
      user = null;
    }
    return { token, user };
  }

  function applySessionToWeb(token, user) {
    if (!token) return;
    localStorage.setItem('recaply_jwt', token);
    if (user) localStorage.setItem('recaply_user', JSON.stringify(user));
    window.dispatchEvent(new CustomEvent('recaply:extension-login', { detail: { token, user } }));
  }

  // On page load:
  // 1. If web is logged in (and not ?logout=1 or /forgot-password), push session -> extension.
  // 2. If web is NOT logged in (and not ?logout=1 or /forgot-password), pull session <- extension!
  const params = new URLSearchParams(location.search);
  const isLogoutOrReset =
    params.get('logout') === '1' ||
    location.pathname === '/forgot-password' ||
    location.pathname === '/set-password' ||
    location.pathname === '/reset-password';

  if (!isLogoutOrReset) {
    const webSession = readWebSession();
    if (webSession.token) {
      chrome.runtime.sendMessage({
        type: 'SYNC_AUTH_FROM_WEB',
        token: webSession.token,
        user: webSession.user,
      }).catch(() => {});
    } else {
      chrome.runtime.sendMessage({ type: 'GET_EXTENSION_AUTH' }, (res) => {
        if (res?.ok && res.auth?.token && res.auth?.user) {
          applySessionToWeb(res.auth.token, res.auth.user);
        }
      });
    }
  }

  // Live Web -> Extension events
  window.addEventListener('recaply:login', (e) => {
    const detail = e.detail || {};
    if (detail.token) {
      chrome.runtime.sendMessage({
        type: 'SYNC_AUTH_FROM_WEB',
        token: detail.token,
        user: detail.user || null,
      }).catch(() => {});
    }
  });

  window.addEventListener('recaply:logout', () => {
    chrome.runtime.sendMessage({ type: 'LOGOUT_FROM_WEB' }).catch(() => {});
  });

  // Live Extension -> Web messages
  chrome.runtime.onMessage.addListener((msg, _sender, sendResponse) => {
    if (msg?.type === 'READ_WEB_SESSION') {
      sendResponse(readWebSession());
      return true;
    }
    if (msg?.type === 'PUSH_EXTENSION_LOGIN' && msg.token) {
      applySessionToWeb(msg.token, msg.user);
      return false;
    }
    if (msg?.type === 'FORCE_WEB_LOGOUT') {
      localStorage.removeItem('recaply_jwt');
      localStorage.removeItem('recaply_user');
      window.dispatchEvent(new CustomEvent('recaply:extension-logout'));
    }
    return false;
  });
})();

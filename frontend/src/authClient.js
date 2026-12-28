const base = import.meta.env.VITE_API_URL || '';
let accessToken = null;
let csrfToken = null;
let refreshPromise = null;
let refreshGeneration = 0;
let generation = 0;
const seenEvents = new Set();
const listeners = new Set();
const channel = typeof BroadcastChannel === 'function' ? new BroadcastChannel('travel-auth-v1') : null;

function notify(type, detail) { for (const listener of listeners) listener(type, accessToken, detail); }
function broadcast(type) {
  const message = { type, id: globalThis.crypto?.randomUUID?.() || `${Date.now()}-${Math.random()}` };
  channel?.postMessage(message);
  try { localStorage.setItem('travel_auth_event', JSON.stringify(message)); } catch { /* storage is optional */ }
}
function external(message) {
  if (!message || (message.type !== 'login' && message.type !== 'logout')) return;
  if (message.id && seenEvents.has(message.id)) return;
  if (message.id) { seenEvents.add(message.id); if (seenEvents.size > 100) seenEvents.delete(seenEvents.values().next().value); }
  const { type } = message;
  if (type === 'logout') { generation++; accessToken = null; csrfToken = null; notify('logout'); }
  if (type === 'login') { generation++; accessToken = null; csrfToken = null; notify('external-login'); }
}
if (channel) channel.onmessage = event => external(event.data);
window.addEventListener('storage', event => {
  if (event.key === 'travel_auth_event' && event.newValue) {
    try { external(JSON.parse(event.newValue)); } catch { /* ignore malformed messages */ }
  }
});

async function bootstrap() {
  const response = await window.fetch(`${base}/api/auth/csrf`, { method: 'POST', credentials: 'include', cache: 'no-store' });
  if (!response.ok) throw new Error('csrf_unavailable');
  csrfToken = (await response.json()).csrf_token;
}

export const authClient = {
  getToken: () => accessToken,
  needsRefresh() {
    if (!accessToken) return false;
    try {
      const payload = JSON.parse(atob(accessToken.split('.')[1].replace(/-/g, '+').replace(/_/g, '/')));
      return !Number.isFinite(payload.exp) || payload.exp * 1000 <= Date.now() + 60000;
    } catch { return true; }
  },
  subscribe(listener) { listeners.add(listener); return () => listeners.delete(listener); },
  async login(email, password) {
    const start = generation;
    const run = async () => {
      await bootstrap();
      const response = await window.fetch(`${base}/api/login`, { method: 'POST', credentials: 'include',
        headers: { 'Content-Type': 'application/json', 'X-CSRF-Token': csrfToken }, body: JSON.stringify({ email, password }) });
      const data = await response.json();
      if (!response.ok) throw new Error(data.error || '登入失敗');
      if (start !== generation) throw new Error('登入已取消');
      accessToken = data.access_token;
      notify('token'); broadcast('login');
    };
    return navigator.locks?.request ? navigator.locks.request('travel-auth-refresh-v1', { mode: 'exclusive' }, run) : run();
  },
  async refresh() {
    if (refreshPromise) {
      if (refreshGeneration === generation) return refreshPromise;
      const current = generation;
      return refreshPromise.catch(() => null).then(() => current === generation ? authClient.refresh() : null);
    }
    const start = generation;
    refreshGeneration = start;
    const run = async () => {
      if (start !== generation) return null;
      await bootstrap();
      if (start !== generation) return null;
      const response = await window.fetch(`${base}/api/auth/refresh`, { method: 'POST', credentials: 'include',
        headers: { 'X-CSRF-Token': csrfToken } });
      if (start !== generation) return null;
      if (response.status === 401) { const wasAuthenticated = Boolean(accessToken); accessToken = null; notify('invalid', wasAuthenticated); return null; }
      if (!response.ok) throw new Error('refresh_unavailable');
      const data = await response.json();
      if (start !== generation) return null;
      accessToken = data.access_token; notify('token'); return accessToken;
    };
    refreshPromise = (navigator.locks?.request
      ? navigator.locks.request('travel-auth-refresh-v1', { mode: 'exclusive' }, run)
      : run()).finally(() => { refreshPromise = null; });
    return refreshPromise;
  },
  async logout() {
    generation++; accessToken = null; notify('logout'); broadcast('logout');
    try {
      const run = async () => {
        await bootstrap();
        const response = await window.fetch(`${base}/api/auth/logout`, { method: 'POST', credentials: 'include', headers: { 'X-CSRF-Token': csrfToken } });
        if (!response.ok) throw new Error('logout_unconfirmed');
      };
      if (navigator.locks?.request) await navigator.locks.request('travel-auth-refresh-v1', { mode: 'exclusive' }, run);
      else await run();
      csrfToken = null;
      return true;
    } catch { return false; }
  },
};

async function waitForRefresh(signal) {
  if (!signal) return authClient.refresh();
  signal.throwIfAborted();
  // Only detach this caller. Other requests still need the shared refresh.
  let onAbort;
  const cancelled = new Promise((_, reject) => {
    onAbort = () => reject(signal.reason);
    signal.addEventListener('abort', onAbort, { once: true });
  });
  try {
    return await Promise.race([authClient.refresh(), cancelled]);
  } finally {
    signal.removeEventListener('abort', onAbort);
  }
}

export async function apiFetch(url, { localErrors = false, ...options } = {}) {
  const send = () => {
    const headers = new Headers(options.headers || {});
    if (accessToken) headers.set('Authorization', `Bearer ${accessToken}`);
    return window.fetch(url, { ...options, headers });
  };
  const used = accessToken;
  try {
    let response = await send();
    if (localErrors && options.signal?.aborted) throw options.signal.reason;
    if (response.status === 401) {
      if (used === accessToken) await waitForRefresh(localErrors ? options.signal : undefined);
      if (localErrors && options.method === 'POST') return response;
      if (accessToken && ['GET', 'HEAD'].includes((options.method || 'GET').toUpperCase())) response = await send();
      else if (accessToken) { notify('error', '登入已更新，請再次執行剛才的操作。'); throw new Error('write_retry_required'); }
    }
    if (!response.ok && !localErrors) {
      if (response.status === 403 && !String(url).split('?')[0].endsWith('/api/trips')) window.dispatchEvent(new Event('travel-permission-check'));
      notify('error', response.status === 401 ? '登入已失效，請重新登入。' : response.status === 403 ? '您沒有執行此操作的權限。' : response.status === 503 ? '伺服器暫時無法使用，請稍後再試。' : '操作未完成，請稍後再試。');
      const error = new Error(`api_${response.status}`);
      error.status = response.status;
      throw error;
    }
    return response;
  } catch (error) {
    if (localErrors) throw error;
    if (error instanceof TypeError || error.message === 'refresh_unavailable' || error.message === 'csrf_unavailable') notify('error', '網路或伺服器暫時無法使用，請稍後再試。');
    throw error;
  }
}

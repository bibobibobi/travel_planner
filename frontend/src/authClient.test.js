// @vitest-environment jsdom
import { afterEach, beforeEach, expect, it, vi } from 'vitest';

const reply = (status, data = {}) => ({ status, ok: status >= 200 && status < 300, json: async () => data });
const deferred = () => { let resolve; const promise = new Promise(r => { resolve = r; }); return { promise, resolve }; };
beforeEach(() => {
  vi.resetModules();
  Object.defineProperty(navigator, 'locks', { configurable: true, value: { request: (_name, _options, fn) => fn() } });
  vi.stubGlobal('fetch', vi.fn());
});
afterEach(() => vi.unstubAllGlobals());

it('concurrent 401 reads share one refresh and retry only reads', async () => {
  const { authClient, apiFetch } = await import('./authClient');
  fetch.mockResolvedValueOnce(reply(200, { csrf_token: 'csrf' })).mockResolvedValueOnce(reply(200, { access_token: 'one' }));
  await authClient.login('a', 'b');
  expect(fetch.mock.calls[0][1]).toMatchObject({ method: 'POST', credentials: 'include' });
  const pending = deferred();
  fetch.mockResolvedValueOnce(reply(401)).mockResolvedValueOnce(reply(401))
    .mockResolvedValueOnce(reply(200, { csrf_token: 'csrf' })).mockReturnValueOnce(pending.promise)
    .mockResolvedValue(reply(200));
  const first = apiFetch('/api/trips');
  const second = apiFetch('/api/items');
  await vi.waitFor(() => expect(fetch).toHaveBeenCalledTimes(6));
  pending.resolve(reply(200, { access_token: 'two' }));
  expect((await first).status).toBe(200); expect((await second).status).toBe(200);
  expect(fetch.mock.calls.filter(([url]) => url.endsWith('/api/auth/refresh'))).toHaveLength(1);
});

it('logout invalidates delayed refresh and does not restore token', async () => {
  const { authClient } = await import('./authClient');
  fetch.mockResolvedValueOnce(reply(200, { csrf_token: 'csrf' })).mockResolvedValueOnce(reply(200, { access_token: 'one' }));
  await authClient.login('a', 'b');
  const pending = deferred();
  fetch.mockResolvedValueOnce(reply(200, { csrf_token: 'csrf' })).mockReturnValueOnce(pending.promise)
    .mockResolvedValueOnce(reply(200, { csrf_token: 'csrf' })).mockResolvedValueOnce(reply(200));
  const refreshing = authClient.refresh();
  await vi.waitFor(() => expect(fetch).toHaveBeenCalledTimes(4));
  const loggingOut = authClient.logout();
  pending.resolve(reply(200, { access_token: 'late' }));
  await refreshing; expect(await loggingOut).toBe(true); expect(authClient.getToken()).toBeNull();
});

it('does not resend a write after a 401', async () => {
  const { authClient, apiFetch } = await import('./authClient');
  fetch.mockResolvedValueOnce(reply(200, { csrf_token: 'csrf' })).mockResolvedValueOnce(reply(200, { access_token: 'one' }));
  await authClient.login('a', 'b');
  fetch.mockResolvedValueOnce(reply(401)).mockResolvedValueOnce(reply(200, { csrf_token: 'csrf' }))
    .mockResolvedValueOnce(reply(200, { access_token: 'two' }));
  await expect(apiFetch('/api/trips', { method: 'POST' })).rejects.toThrow('write_retry_required');
  expect(fetch.mock.calls.filter(([url]) => url === '/api/trips')).toHaveLength(1);
});

it('allows single-tab refresh when cross-tab locking is unavailable', async () => {
  Object.defineProperty(navigator, 'locks', { configurable: true, value: undefined });
  const { authClient } = await import('./authClient');
  const pending = deferred();
  fetch.mockResolvedValueOnce(reply(200, { csrf_token: 'csrf' })).mockReturnValueOnce(pending.promise);
  const first = authClient.refresh();
  const second = authClient.refresh();
  await vi.waitFor(() => expect(fetch).toHaveBeenCalledTimes(2));
  pending.resolve(reply(200, { access_token: 'one' }));
  expect(await Promise.all([first, second])).toEqual(['one', 'one']);
  expect(fetch.mock.calls.filter(([url]) => url.endsWith('/refresh'))).toHaveLength(1);
});

it.each([[403, '權限'], [503, '伺服器']])('reports status %i without reporting success', async (status, message) => {
  const { authClient, apiFetch } = await import('./authClient');
  const errors = [];
  const unsubscribe = authClient.subscribe((event, _token, detail) => { if (event === 'error') errors.push(detail); });
  fetch.mockResolvedValue(reply(status));
  await expect(apiFetch('/api/items')).rejects.toThrow(`api_${status}`);
  expect(errors[0]).toContain(message);
  unsubscribe();
});

it('leaves token intact on temporary refresh failure', async () => {
  const { authClient } = await import('./authClient');
  fetch.mockResolvedValueOnce(reply(200, { csrf_token: 'csrf' })).mockResolvedValueOnce(reply(200, { access_token: 'one' }));
  await authClient.login('a', 'b');
  fetch.mockResolvedValueOnce(reply(200, { csrf_token: 'csrf' })).mockResolvedValueOnce(reply(503));
  await expect(authClient.refresh()).rejects.toThrow('refresh_unavailable');
  expect(authClient.getToken()).toBe('one');
});

it('serializes refresh across separate tab clients using Web Locks', async () => {
  let tail = Promise.resolve();
  let active = 0;
  let maxActive = 0;
  Object.defineProperty(navigator, 'locks', { configurable: true, value: { request: (_name, _options, fn) => {
    const run = tail.then(async () => { active++; maxActive = Math.max(maxActive, active); try { return await fn(); } finally { active--; } });
    tail = run.catch(() => {}); return run;
  } } });
  let generation = 0;
  fetch.mockImplementation(async url => url.endsWith('/csrf') ? reply(200, { csrf_token: 'csrf' }) :
    reply(200, { access_token: `token-${++generation}` }));
  const first = await import('./authClient.js?tab1');
  const second = await import('./authClient.js?tab2');
  expect(await Promise.all([first.authClient.refresh(), second.authClient.refresh()])).toEqual(['token-1', 'token-2']);
  expect(maxActive).toBe(1);
  expect(fetch.mock.calls.filter(([url]) => url.endsWith('/refresh'))).toHaveLength(2);
});

it('restarts a stale refresh after another tab logs in and deduplicates events', async () => {
  const { authClient } = await import('./authClient');
  const pending = deferred();
  fetch.mockResolvedValueOnce(reply(200, { csrf_token: 'old' })).mockReturnValueOnce(pending.promise)
    .mockResolvedValueOnce(reply(200, { csrf_token: 'new' })).mockResolvedValueOnce(reply(200, { access_token: 'new' }));
  const events = [];
  const unsubscribe = authClient.subscribe(event => events.push(event));
  const oldRefresh = authClient.refresh();
  await vi.waitFor(() => expect(fetch).toHaveBeenCalledTimes(2));
  const event = JSON.stringify({ type: 'login', id: 'same-event' });
  window.dispatchEvent(new StorageEvent('storage', { key: 'travel_auth_event', newValue: event }));
  window.dispatchEvent(new StorageEvent('storage', { key: 'travel_auth_event', newValue: event }));
  const newRefresh = authClient.refresh();
  pending.resolve(reply(200, { access_token: 'old' }));
  expect(await oldRefresh).toBeNull();
  expect(await newRefresh).toBe('new');
  expect(events.filter(event => event === 'external-login')).toHaveLength(1);
  unsubscribe();
});

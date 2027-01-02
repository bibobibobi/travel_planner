// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, onTestFinished, vi } from 'vitest';
import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import App from './App';
import { readFileSync } from 'node:fs';

const socket = vi.hoisted(() => ({ connected: false, connect: vi.fn(), on: vi.fn(), off: vi.fn(), disconnect: vi.fn(), io: { on: vi.fn(), off: vi.fn() } }));
const connect = vi.hoisted(() => vi.fn(() => socket));
vi.mock('socket.io-client', () => ({ io: connect }));
const reply = (status, data = {}) => ({ status, ok: status >= 200 && status < 300, json: async () => data });
const deferred = () => { let resolve; const promise = new Promise(r => { resolve = r; }); return { promise, resolve }; };
beforeEach(() => {
  localStorage.clear(); sessionStorage.clear(); connect.mockClear(); socket.disconnect.mockClear(); socket.connect.mockClear(); socket.on.mockReset(); socket.off.mockReset(); socket.connected = false;
  Object.defineProperty(navigator, 'locks', { configurable: true, value: { request: (_name, _options, fn) => fn() } });
  vi.stubGlobal('fetch', vi.fn());
});
afterEach(() => { cleanup(); vi.unstubAllGlobals(); });
function bootstrap() { fetch.mockResolvedValueOnce(reply(200, { csrf_token: 'csrf' })); }

it('大廳的 iOS 捷徑只列出可編輯的旅程，憑證僅顯示一次並可撤銷', async () => {
  const trips = [
    { id: 1, title: '京都', role: 'owner', start_date: '2026-01-01' },
    { id: 2, title: '東京', role: 'editor', start_date: '2026-01-01' },
    { id: 3, title: '大阪', role: 'viewer', start_date: '2026-01-01' },
  ]
  const settings = { active: false, available: false, trip_id: null }
  const token = 'test-only-shortcut-credential'
  const writeText = vi.fn()
  const clipboard = Object.getOwnPropertyDescriptor(navigator, 'clipboard')
  Object.defineProperty(navigator, 'clipboard', { configurable: true, value: { writeText } })
  const confirm = vi.spyOn(window, 'confirm').mockReturnValue(true)
  onTestFinished(() => {
    confirm.mockRestore()
    if (clipboard) Object.defineProperty(navigator, 'clipboard', clipboard)
    else delete navigator.clipboard
  })
  fetch.mockImplementation(async (url, options = {}) => {
    if (url.endsWith('/api/auth/csrf')) return reply(200, { csrf_token: 'csrf' })
    if (url.endsWith('/api/auth/refresh')) return reply(200, { access_token: 'valid' })
    if (url.endsWith('/api/trips')) return reply(200, trips)
    if (!url.endsWith('/ios-shortcut/settings')) return reply(200, [])
    if (options.method === 'PUT') {
      settings.trip_id = Number(JSON.parse(options.body).trip_id)
      settings.available = Boolean(settings.trip_id)
    }
    if (options.method === 'POST') {
      settings.active = true
      return reply(200, { ...settings, token })
    }
    if (options.method === 'DELETE') settings.active = false
    return reply(200, settings)
  })
  render(<App />)
  const open = async () => fireEvent.click(await screen.findByRole('button', { name: 'iOS 捷徑' }))
  await screen.findByText('京都')
  await open()
  const select = await screen.findByLabelText('快速收藏目的地')
  expect(select.value).toBe('')
  const quick = screen.getByRole('link', { name: '安裝捷徑：快速收藏' })
  const selected = screen.getByRole('link', { name: '安裝捷徑：指定行程' })
  expect(quick.href).toBe('https://www.icloud.com/shortcuts/75f5a13a8b2e4d0cb5a1ad819c0dd3a9')
  expect(selected.href).toBe('https://www.icloud.com/shortcuts/edfc8e9908a24c40ad285a99b743acb5')
  expect(quick.closest('section')).toBe(select.closest('section'))
  expect(selected.closest('section')).not.toBe(select.closest('section'))
  expect(screen.getByText('進階教學').parentElement.open).toBe(false)
  fireEvent.click(screen.getByText('進階教學'))
  expect(screen.getByText(/用「文字」（Text）/).textContent)
    .toMatch(/文字.*\/trips\/.*旅程編號.*\/days.*取得 URL 內容.*GET.*授權標頭/)
  expect([...select.options].map(option => option.value)).toEqual(['', '1', '2'])
  fireEvent.change(select, { target: { value: '2' } })
  fireEvent.click(screen.getByText('儲存設定'))
  await screen.findByText('已儲存快速收藏目的地')
  fireEvent.click(screen.getByText('建立憑證'))
  await screen.findByText(token)
  fireEvent.click(screen.getByText('複製憑證'))
  await screen.findByText('已複製憑證')
  expect(writeText).toHaveBeenCalledWith(token)
  expect(JSON.stringify(localStorage)).not.toContain(token)
  expect(JSON.stringify(sessionStorage)).not.toContain(token)
  fireEvent.click(screen.getByLabelText('返回旅遊大廳'))
  await open()
  await screen.findByText('撤銷憑證')
  expect(screen.queryByText(token)).toBeNull()
  expect(screen.getByLabelText('快速收藏目的地').value).toBe('2')
  fireEvent.click(screen.getByText('重新建立'))
  await screen.findByText(token)
  expect(confirm).toHaveBeenCalledOnce()
  fireEvent.click(screen.getByText('撤銷憑證'))
  await screen.findByText('已撤銷憑證')
  expect(screen.queryByText('撤銷憑證')).toBeNull()
  expect(screen.queryByText(token)).toBeNull()
})

it('捷徑目的地已不在可編輯清單時，阻止送出隱藏的旅程編號', async () => {
  fetch.mockImplementation(async url => {
    if (url.endsWith('/api/auth/csrf')) return reply(200, { csrf_token: 'csrf' })
    if (url.endsWith('/api/auth/refresh')) return reply(200, { access_token: 'valid' })
    if (url.endsWith('/api/trips')) return reply(200, [{ id: 1, title: '京都', role: 'owner' }])
    if (url.endsWith('/ios-shortcut/settings')) return reply(200, { active: true, available: true, trip_id: 2 })
    return reply(200, [])
  })
  render(<App />)
  await screen.findByText('京都')
  fireEvent.click(screen.getByRole('button', { name: 'iOS 捷徑' }))
  const select = await screen.findByLabelText('快速收藏目的地')
  expect(select.value).toBe('')
  expect(screen.getByText('儲存設定').disabled).toBe(true)
  expect(screen.getByRole('link', { name: '安裝捷徑：指定行程' }).href).toContain('edfc8e99')
  fireEvent.change(select, { target: { value: '1' } })
  expect(screen.getByText('儲存設定').disabled).toBe(false)
})

describe('登入初始化', () => {
  it('購物地點分組保留原項目順序，偏好可在重開時還原', async () => {
    const handlers = {}; socket.connected = true;
    socket.on.mockImplementation((name, handler) => { handlers[name] = handler; });
    socket.timeout = vi.fn(() => socket);
    socket.emit = vi.fn((name, _data, callback) => { if (name === 'join_trip') callback(null, { ok: true }); });
    const trip = { id: 1, title: '分組旅程', start_date: '2026-01-01', end_date: '2026-01-02', role: 'owner' };
    const items = [{ id: '1', name: '茶', location: ' 車站 ', is_bought: false }, { id: '2', name: '糖', location: '  ', is_bought: true }, { id: '3', name: '餅', location: '車站', is_bought: true }, { id: '4', name: '麵', location: '車站分店', is_bought: false }];
    fetch.mockImplementation(async url => {
      if (url.endsWith('/api/auth/csrf')) return reply(200, { csrf_token: 'csrf' });
      if (url.endsWith('/api/auth/refresh')) return reply(200, { access_token: 'valid' });
      if (url.endsWith('/api/trips')) return reply(200, [trip]);
      if (url.includes('/api/shopping?')) return reply(200, items.map(item => ({ ...item })));
      return reply(200, []);
    });
    render(<App />); fireEvent.click(await screen.findByText('分組旅程'));
    fireEvent.click(screen.getByRole('button', { name: '購物清單' }));
    await screen.findByText('茶');
    expect(screen.getByRole('button', { name: '一般清單' }).getAttribute('aria-pressed')).toBe('true');
    fireEvent.click(screen.getByRole('button', { name: '依地點分組' }));
    const headings = [...document.querySelectorAll('.shopping-group-heading')];
    expect(headings.map(heading => heading.textContent)).toEqual(['車站已購買 1 / 2', '未指定地點已購買 1 / 1', '車站分店已購買 0 / 1']);
    expect([...document.querySelectorAll('.shopping-group-heading')][0].nextElementSibling.textContent).toContain('茶');
    expect(localStorage.getItem('travelShoppingMode')).toBe('location');
    items[0].is_bought = true;
    await waitFor(() => expect(handlers.shopping_updated).toBeTypeOf('function'));
    act(() => handlers.shopping_updated());
    await waitFor(() => expect(document.querySelector('.shopping-group-heading').textContent).toBe('車站已購買 2 / 2'));
    expect(screen.queryByLabelText('正在載入資料')).toBeNull();
    cleanup(); render(<App />); fireEvent.click(await screen.findByText('分組旅程'));
    fireEvent.click(screen.getByRole('button', { name: '購物清單' }));
    expect(screen.getByRole('button', { name: '依地點分組' }).getAttribute('aria-pressed')).toBe('true');
  });
  it('手機購物工具列單鍵切換模式，保留順序、購買狀態及偏好，唯讀者仍能切換', async () => {
    vi.stubGlobal('matchMedia', query => ({ matches: query === '(max-width: 768px)' }));
    const trip = { id: 1, title: '手機購物', start_date: '2026-01-01', end_date: '2026-01-02', role: 'owner' };
    const items = [
      { id: 1, name: '茶', location: '車站', is_bought: true },
      { id: 2, name: '糖', location: '', is_bought: false },
      { id: 3, name: '餅', location: '車站', is_bought: false },
    ];
    fetch.mockImplementation(async url => {
      if (url.endsWith('/api/auth/csrf')) return reply(200, { csrf_token: 'csrf' });
      if (url.endsWith('/api/auth/refresh')) return reply(200, { access_token: 'valid' });
      if (url.endsWith('/api/trips')) return reply(200, [trip]);
      if (url.includes('/api/shopping?')) return reply(200, items);
      return reply(200, []);
    });
    const enterShopping = async () => {
      render(<App />);
      fireEvent.click(await screen.findByText(trip.title));
      fireEvent.click(screen.getByRole('button', { name: '購物' }));
      await screen.findByText('茶');
    };
    await enterShopping();
    const toolbar = screen.getByRole('group', { name: '購物工具列' });
    expect(within(toolbar).getByText('1 / 3')).toBeTruthy();
    expect(screen.getByRole('progressbar').closest('.tab-page')).toBeNull();
    expect(screen.queryByRole('group', { name: '購物清單顯示方式' })).toBeNull();
    const toggle = within(toolbar).getByRole('button', { name: /切換至依地點分組/ });
    expect(toggle.textContent).toBe('一般');
    expect(toggle.querySelector('.lucide-arrow-left-right')).toBeTruthy();
    fireEvent.click(toggle);
    expect(screen.getByText('未指定地點')).toBeTruthy();
    expect(toggle.textContent).toBe('分組');
    expect(localStorage.getItem('travelShoppingMode')).toBe('location');
    cleanup();
    trip.role = 'viewer';
    await enterShopping();
    expect(screen.queryByRole('button', { name: '新增購物項目' })).toBeNull();
    expect(screen.getAllByRole('checkbox').every(input => input.disabled)).toBe(true);
    fireEvent.click(screen.getByRole('button', { name: /切換至一般清單/ }));
    expect(screen.queryByText('未指定地點')).toBeNull();
    expect(screen.getAllByRole('checkbox').map(input => input.checked)).toEqual([true, false, false]);
    expect(screen.getAllByRole('checkbox').map(input => input.parentElement.querySelector('strong').textContent)).toEqual(['茶', '糖', '餅']);
    expect(fetch.mock.calls.some(([url, options]) => url.includes('/api/shopping') && ['PUT', 'POST', 'DELETE'].includes(options?.method))).toBe(false);
  });
  it('備註只在實際超過兩行時提供展開，資料更新後仍對應同一行程', async () => {
    const handlers = {}; socket.connected = true;
    socket.on.mockImplementation((name, handler) => { handlers[name] = handler; });
    socket.timeout = vi.fn(() => socket);
    socket.emit = vi.fn((name, _data, callback) => { if (name === 'join_trip') callback(null, { ok: true }); });
    const trip = { id: 1, title: '備註旅程', start_date: '2026-01-01', end_date: '2026-01-02', role: 'owner' };
    let items = [{ id: '1', content: '長備註景點', day_number: 1, order_index: 0, memo: '長備註內容', category: '景點' }, { id: '2', content: '短備註景點', day_number: 1, order_index: 1, memo: '短備註內容', category: '景點' }];
    fetch.mockImplementation(async url => {
      if (url.endsWith('/api/auth/csrf')) return reply(200, { csrf_token: 'csrf' });
      if (url.endsWith('/api/auth/refresh')) return reply(200, { access_token: 'valid' });
      if (url.endsWith('/api/trips')) return reply(200, [trip]);
      if (url.includes('/api/items?')) return reply(200, items);
      return reply(200, []);
    });
    vi.stubGlobal('ResizeObserver', undefined);
    render(<App />); fireEvent.click(await screen.findByText('備註旅程'));
    const long = await screen.findByText('長備註內容'); const short = screen.getByText('短備註內容');
    for (const [element, height] of [[long, 80], [short, 20]]) {
      element.style.lineHeight = '20px';
      Object.defineProperty(element, 'clientWidth', { configurable: true, value: 200 });
      Object.defineProperty(element, 'scrollHeight', { configurable: true, value: height });
    }
    act(() => window.dispatchEvent(new Event('resize')));
    expect(short.closest('.itinerary-note').querySelector('button')).toBeNull();
    fireEvent.click(within(long.closest('.itinerary-note')).getByRole('button', { name: '展開完整備註' }));
    expect(long.classList.contains('expanded')).toBe(true);
    items = [{ ...items[1], order_index: 0 }, { ...items[0], order_index: 1 }];
    await waitFor(() => expect(handlers.itinerary_updated).toBeTypeOf('function'));
    act(() => handlers.itinerary_updated());
    await waitFor(() => expect([...document.querySelectorAll('[data-rfd-draggable-id]')].map(node => node.getAttribute('data-rfd-draggable-id'))).toEqual(['2', '1']));
    expect(screen.getByText('長備註內容').classList.contains('expanded')).toBe(true);
    fireEvent.click(screen.getByRole('button', { name: '收起備註' }));
    expect(screen.getByText('長備註內容').classList.contains('expanded')).toBe(false);
  });
  it('首次載入延遲顯示骨架，空資料與載入失敗各有對應狀態', async () => {
    const trips = deferred(); const itinerary = deferred();
    let shoppingStatus = 503;
    fetch.mockImplementation(async url => {
      if (url.endsWith('/api/auth/csrf')) return reply(200, { csrf_token: 'csrf' });
      if (url.endsWith('/api/auth/refresh')) return reply(200, { access_token: 'valid' });
      if (url.endsWith('/api/trips')) return trips.promise;
      if (url.includes('/api/items?')) return itinerary.promise;
      if (url.includes('/api/shopping?')) return reply(shoppingStatus, []);
      return reply(200, []);
    });
    render(<App />); await screen.findByText(/旅遊大廳/);
    expect(await screen.findByLabelText('正在載入資料')).toBeTruthy();
    await act(async () => trips.resolve(reply(200, [{ id: 1, title: '載入旅程', start_date: '2026-01-01', end_date: '2026-01-02', role: 'owner' }])));
    fireEvent.click(await screen.findByText('載入旅程'));
    expect(await screen.findByLabelText('正在載入資料')).toBeTruthy();
    await act(async () => itinerary.resolve(reply(200, [])));
    expect(await screen.findByText('尚無行程，點擊右下角＋新增。')).toBeTruthy();
    fireEvent.click(screen.getByRole('button', { name: '購物清單' }));
    expect(await screen.findByText('無法載入購物清單。')).toBeTruthy();
    shoppingStatus = 200;
    fireEvent.click(screen.getByRole('button', { name: '重試' }));
    expect(await screen.findByText(/清單空空的/)).toBeTruthy();
    fireEvent.click(screen.getByRole('button', { name: '記帳本' }));
    expect(await screen.findByText(/尚無收據紀錄/)).toBeTruthy();
    expect(screen.queryByLabelText('正在載入資料')).toBeNull();
  });
  it('AI 辨識等待期間防止重複與提交，關閉後忽略遲到結果且保留草稿', async () => {
    vi.stubGlobal('matchMedia', query => ({ matches: query === '(max-width: 768px)' }));
    const trips = [1, 2].map(id => ({ id, title: `掃描旅程${id}`, start_date: '2026-01-01', end_date: '2026-01-02', role: 'owner' }));
    const pending = deferred(); let scanCount = 0;
    const data = { amount: '12', category: '飲食', date: '2026-01-02', receipt_details: { store_name: '測試店', items: [], subtotal: 12, discount: 0, total: 12 } };
    fetch.mockImplementation(async url => {
      if (url.endsWith('/api/auth/csrf')) return reply(200, { csrf_token: 'csrf' });
      if (url.endsWith('/api/auth/refresh')) return reply(200, { access_token: 'valid' });
      if (url.endsWith('/api/trips')) return reply(200, trips);
      if (url.endsWith('/api/scan-receipt')) { scanCount++; return scanCount === 1 ? pending.promise : reply(200, data); }
      return reply(200, []);
    });
    vi.stubGlobal('FileReader', class { readAsDataURL() { queueMicrotask(() => this.onload({ target: { result: 'data:image/png;base64,AA==' } })); } });
    vi.stubGlobal('Image', class { constructor() { this.width = 100; this.height = 100; } set src(_) { queueMicrotask(() => this.onload()); } });
    const NativeURL = globalThis.URL;
    vi.stubGlobal('URL', class extends NativeURL { static createObjectURL() { return 'blob:test'; } static revokeObjectURL() {} });
    const context = vi.spyOn(HTMLCanvasElement.prototype, 'getContext').mockReturnValue({ drawImage: vi.fn() });
    const toBlob = vi.spyOn(HTMLCanvasElement.prototype, 'toBlob').mockImplementation(callback => callback(new Blob(['image'], { type: 'image/jpeg' })));
    render(<App />); fireEvent.click(await screen.findByText('掃描旅程1'));
    fireEvent.click(screen.getByRole('button', { name: '記帳' }));
    fireEvent.click(document.querySelector('.add-fab'));
    fireEvent.change(screen.getByPlaceholderText('金額 (JPY)'), { target: { value: '99' } });
    const upload = document.querySelector('input[type="file"][capture]');
    const file = new File(['image'], 'receipt.png', { type: 'image/png' });
    fireEvent.change(upload, { target: { files: [file] } });
    await screen.findByText('AI 正在辨識收據。');
    expect(screen.getByRole('button', { name: '＋ 記一筆' }).disabled).toBe(true);
    fireEvent.change(upload, { target: { files: [file] } });
    await waitFor(() => expect(scanCount).toBe(1));
    fireEvent.click(screen.getByRole('button', { name: '關閉新增表單' }));
    fireEvent.click(document.querySelector('.add-fab'));
    await act(async () => pending.resolve(reply(200, data)));
    expect(screen.queryByText('辨識完成，請確認資料')).toBeNull();
    expect(screen.getByPlaceholderText('金額 (JPY)').value).toBe('99');
    fireEvent.change(upload, { target: { files: [file] } });
    expect(await screen.findByText('辨識完成，請確認資料')).toBeTruthy();
    expect(screen.getByText('測試店')).toBeTruthy();
    fireEvent.click(screen.getByRole('button', { name: '重拍 / 取消' }));
    expect(screen.getByPlaceholderText('金額 (JPY)').value).toBe('99');
    context.mockRestore(); toBlob.mockRestore();
  });
  it.each(['服務失敗', '瀏覽器逾時', '登入更新逾時', '壓縮逾時'])('切換旅程會取消掃描，遲到結果與%s都不覆蓋新草稿', async failure => {
    const trips = [1, 2].map(id => ({ id, title: `隔離旅程${id}`, start_date: '2026-01-01', end_date: '2026-01-02', role: 'owner' }));
    const pending = deferred(); let signal; let scans = 0;
    const refresh = deferred();
    fetch.mockImplementation(async (url, options = {}) => {
      if (url.endsWith('/api/auth/csrf')) return reply(200, { csrf_token: 'csrf' });
      if (url.endsWith('/api/auth/refresh') && scans === 2 && failure === '登入更新逾時') return refresh.promise;
      if (url.endsWith('/api/auth/refresh')) return reply(200, { access_token: 'valid' });
      if (url.endsWith('/api/trips')) return reply(200, trips);
      if (url.endsWith('/api/scan-receipt')) {
        scans++;
        if (scans === 1) { signal = options.signal; return pending.promise; }
        if (failure === '登入更新逾時') return reply(401);
        if (failure === '瀏覽器逾時') {
          return new Promise((_, reject) => options.signal.addEventListener('abort', () => reject(options.signal.reason)));
        }
        return reply(503);
      }
      return reply(200, []);
    });
    vi.stubGlobal('FileReader', class { readAsDataURL() { queueMicrotask(() => this.onload({ target: { result: 'data:image/png;base64,AA==' } })); } });
    vi.stubGlobal('Image', class { constructor() { this.width = 100; this.height = 100; } set src(_) { queueMicrotask(() => this.onload()); } });
    const context = vi.spyOn(HTMLCanvasElement.prototype, 'getContext').mockReturnValue({ drawImage: vi.fn() });
    const toBlob = vi.spyOn(HTMLCanvasElement.prototype, 'toBlob').mockImplementation(callback => callback(new Blob(['image'], { type: 'image/jpeg' })));
    const alert = vi.spyOn(window, 'alert').mockImplementation(() => {});
    render(<App />); fireEvent.click(await screen.findByText('隔離旅程1'));
    fireEvent.click(screen.getByRole('button', { name: '記帳本' }));
    fireEvent.change(document.querySelector('input[type="file"][capture]'), { target: { files: [new File(['image'], 'receipt.png', { type: 'image/png' })] } });
    await waitFor(() => expect(scans).toBe(1));
    fireEvent.click(screen.getByRole('button', { name: '大廳' }));
    expect(signal.aborted).toBe(true);
    fireEvent.click(await screen.findByText('隔離旅程2'));
    fireEvent.click(screen.getByRole('button', { name: '記帳本' }));
    fireEvent.change(screen.getByPlaceholderText('金額 (JPY)'), { target: { value: '70' } });
    await act(async () => pending.resolve(reply(200, { amount: '12', receipt_details: { store_name: '舊旅程' } })));
    expect(screen.queryByText('舊旅程')).toBeNull();
    expect(screen.getByPlaceholderText('金額 (JPY)').value).toBe('70');
    const timer = vi.spyOn(globalThis, 'setTimeout');
    if (failure === '壓縮逾時') toBlob.mockImplementationOnce(() => {});
    fireEvent.change(document.querySelector('input[type="file"][capture]'), { target: { files: [new File(['image'], 'receipt.png', { type: 'image/png' })] } });
    if (failure !== '服務失敗') {
      await waitFor(() => expect(scans).toBe(failure === '壓縮逾時' ? 1 : 2));
      if (failure === '登入更新逾時') {
        await waitFor(() => expect(fetch.mock.calls.filter(([url]) => url.endsWith('/api/auth/refresh'))).toHaveLength(2));
      }
      const [expire] = timer.mock.calls.find(([, delay]) => delay === 60000);
      await act(async () => expire());
      expect(alert).toHaveBeenCalledWith('AI 辨識逾時，請稍後再試。');
      if (failure === '登入更新逾時') await act(async () => refresh.resolve(reply(200, { access_token: 'valid' })));
      if (failure === '壓縮逾時') {
        await act(async () => toBlob.mock.calls.at(-1)[0](new Blob(['image'], { type: 'image/jpeg' })));
      }
      expect(scans).toBe(failure === '壓縮逾時' ? 1 : 2);
    }
    timer.mockRestore();
    await waitFor(() => expect(alert).toHaveBeenCalled());
    expect(screen.getByPlaceholderText('金額 (JPY)').value).toBe('70');
    expect(screen.queryByText('辨識完成，請確認資料')).toBeNull();
    context.mockRestore(); toBlob.mockRestore(); alert.mockRestore();
  });
  it('日期捷徑跨年顯示並以實際標頭高度定位，不篩選其他天數', async () => {
    // Local noon keeps the calendar day stable in every CI time zone.
    vi.setSystemTime(new Date(2027, 0, 1, 12));
    onTestFinished(() => vi.useRealTimers());
    const trip = { id: 1, title: '跨年旅程', start_date: '2026-12-31', end_date: '2027-01-02', role: 'owner' };
    fetch.mockImplementation(async url => {
      if (url.endsWith('/api/auth/csrf')) return reply(200, { csrf_token: 'csrf' });
      if (url.endsWith('/api/auth/refresh')) return reply(200, { access_token: 'valid' });
      if (url.endsWith('/api/trips')) return reply(200, [trip]);
      return reply(200, []);
    });
    const scroll = vi.spyOn(window, 'scrollTo').mockImplementation(() => {});
    vi.stubGlobal('matchMedia', query => ({ matches: query === '(prefers-reduced-motion: reduce)' }));
    render(<App />); fireEvent.click(await screen.findByText('跨年旅程'));
    const navigation = screen.getByRole('navigation', { name: '快速跳轉日期' });
    expect(within(navigation).getByText('Day 1 · 12/31')).toBeTruthy();
    const today = within(navigation).getByRole('button', { name: 'Day 2 · 1/1今天' });
    expect(within(today).getByText('今天')).toBeTruthy();
    expect(within(navigation).getAllByText('今天')).toHaveLength(1);
    const button = within(navigation).getByRole('button', { name: 'Day 3 · 1/2' });
    const header = navigation.closest('[style*="sticky"]');
    vi.spyOn(header, 'getBoundingClientRect').mockReturnValue({ height: 120 });
    await waitFor(() => expect(document.getElementById('itinerary-day-3')).toBeTruthy());
    vi.spyOn(document.getElementById('itinerary-day-3'), 'getBoundingClientRect').mockReturnValue({ top: 500 });
    fireEvent.click(button);
    expect(scroll).toHaveBeenCalledWith({ top: 372, behavior: 'auto' });
    expect(button.getAttribute('aria-current')).toBe('date');
    expect(document.getElementById('itinerary-day-1')).toBeTruthy();
    expect(document.getElementById('itinerary-day-2')).toBeTruthy();
    scroll.mockRestore();
  });
  it('手機日期面板跳轉、捲動同步及新增預設日期，保留全部行程', async () => {
    vi.stubGlobal('matchMedia', () => ({ matches: true }));
    const trip = { id: 1, title: '手機日期旅程', start_date: '2026-12-30', end_date: '2027-01-02', role: 'owner' };
    fetch.mockImplementation(async url => {
      if (url.endsWith('/api/auth/csrf')) return reply(200, { csrf_token: 'csrf' });
      if (url.endsWith('/api/auth/refresh')) return reply(200, { access_token: 'valid' });
      if (url.endsWith('/api/trips')) return reply(200, [trip]);
      return reply(200, []);
    });
    render(<App />);
    fireEvent.click(await screen.findByText(trip.title));
    await screen.findByText('Day 4 (1/2)');
    const list = document.querySelector('.itinerary-page');
    const picker = screen.getByRole('button', { name: /行程日期\s*Day 1 · 12\/30/ });
    expect(picker.closest('.mobile-toolbar')).toBe(screen.getByRole('button', { name: '新增行程' }).closest('.mobile-toolbar'));
    expect(screen.queryByRole('navigation', { name: '快速跳轉日期' })).toBeNull();
    Object.defineProperties(list, { scrollHeight: { value: 2000, configurable: true }, clientHeight: { value: 400 } });
    list.scrollTo = vi.fn(({ top }) => { list.scrollTop = top; });
    vi.spyOn(list, 'getBoundingClientRect').mockReturnValue({ top: 100 });
    for (let day = 1; day <= 4; day++) {
      vi.spyOn(document.getElementById('itinerary-day-' + day), 'getBoundingClientRect')
        .mockImplementation(() => ({ top: 108 + (day - 1) * 500 - list.scrollTop }));
    }
    fireEvent.click(picker);
    const panel = screen.getByRole('dialog', { name: '選擇日期' });
    expect(within(panel).getByText('Day 1 · 12/30').closest('button').getAttribute('aria-current')).toBe('date');
    fireEvent.click(within(panel).getByText('Day 3 · 1/1'));
    expect(screen.queryByRole('dialog')).toBeNull();
    expect(list.scrollTo).toHaveBeenCalledWith({ top: 1000, behavior: 'auto' });
    expect(picker.textContent).toBe('行程日期Day 3 · 1/1');
    list.scrollTop = 530;
    fireEvent.scroll(list);
    expect(picker.textContent).toBe('行程日期Day 2 · 12/31');
    fireEvent.click(screen.getByRole('button', { name: '新增行程' }));
    const day = screen.getByLabelText('行程日期');
    expect(day.value).toBe('2');
    const memo = screen.getByPlaceholderText('備註（選填）');
    fireEvent.change(memo, { target: { value: '第一行\n第二行' } });
    fireEvent.click(screen.getByRole('button', { name: '關閉新增表單' }));
    fireEvent.click(screen.getByRole('button', { name: '新增行程' }));
    expect(memo.value).toBe('第一行\n第二行');
    fireEvent.change(day, { target: { value: '4' } });
    expect(day.value).toBe('4');
    fireEvent.click(screen.getByRole('button', { name: '關閉新增表單' }));
    fireEvent.click(picker);
    fireEvent.click(within(screen.getByRole('dialog')).getByText('願望清單'));
    expect(list.scrollTo).toHaveBeenLastCalledWith({ top: 0, behavior: 'auto' });
    expect(document.getElementById('wishlist-items').hidden).toBe(false);
    expect(picker.textContent).toBe('行程日期願望清單');
    fireEvent.click(screen.getByRole('button', { name: '新增行程' }));
    expect(screen.getByLabelText('行程日期').value).toBe('0');
    expect(document.querySelectorAll('.itinerary-day')).toHaveLength(5);
    fireEvent.click(screen.getByRole('button', { name: '關閉新增表單' }));
    fireEvent.click(screen.getByRole('button', { name: /願望清單 0/ }));
    expect(picker.textContent).toBe('行程日期Day 1 · 12/30');
    fireEvent.click(screen.getByRole('button', { name: /願望清單 0/ }));
    expect(picker.textContent).toBe('行程日期願望清單');
    list.scrollTo.mockImplementation(({ top }) => { list.scrollTop = Math.min(top, 800); });
    Object.defineProperty(list, 'scrollHeight', { value: 1200, configurable: true });
    fireEvent.click(picker);
    fireEvent.click(within(screen.getByRole('dialog')).getByText('Day 3 · 1/1'));
    fireEvent.scroll(list);
    expect(picker.textContent).toBe('行程日期Day 3 · 1/1');
    fireEvent.click(screen.getByRole('button', { name: '新增行程' }));
    expect(screen.getByLabelText('行程日期').value).toBe('3');
  });
  it('購買進度立即更新，連續點擊不會重複送出同一項請求', async () => {
    vi.stubGlobal('matchMedia', query => ({ matches: query === '(max-width: 768px)' }));
    const trip = { id: 1, title: '進度旅程', start_date: '2026-01-01', end_date: '2026-01-02', role: 'owner' };
    const pending = deferred();
    const items = [{ id: '1', name: '茶', is_bought: false }, { id: '2', name: '糖', is_bought: false }];
    fetch.mockImplementation(async (url, options = {}) => {
      if (url.endsWith('/api/auth/csrf')) return reply(200, { csrf_token: 'csrf' });
      if (url.endsWith('/api/auth/refresh')) return reply(200, { access_token: 'valid' });
      if (url.endsWith('/api/trips')) return reply(200, [trip]);
      if (url.includes('/api/shopping?')) return reply(200, items);
      if (url.endsWith('/api/shopping/1') && options.method === 'PUT') return pending.promise;
      return reply(200, []);
    });
    render(<App />); fireEvent.click(await screen.findByText('進度旅程'));
    fireEvent.click(screen.getByRole('button', { name: '購物' }));
    await screen.findByText('茶');
    const checkbox = screen.getAllByRole('checkbox')[0];
    expect(screen.getByLabelText('購物進度').value).toBe(0);
    fireEvent.click(checkbox); fireEvent.click(checkbox);
    expect(screen.getByLabelText('購物進度').value).toBe(1);
    expect(screen.getByText('1 / 2')).toBeTruthy();
    await waitFor(() => expect(fetch.mock.calls.filter(([url, options]) => url.endsWith('/api/shopping/1') && options?.method === 'PUT')).toHaveLength(1));
    items[0].is_bought = true;
    await act(async () => pending.resolve(reply(200)));
    await waitFor(() => expect(screen.getByLabelText('購物進度').value).toBe(1));
  });
  it('連線圓點依 Socket 訂閱及中斷事件改變', async () => {
    const handlers = {};
    socket.io.on.mockClear();
    socket.connected = true;
    socket.on.mockImplementation((name, handler) => { handlers[name] = handler; });
    socket.timeout = vi.fn(() => socket);
    socket.emit = vi.fn((name, _data, callback) => { if (name === 'join_trip') callback(null, { ok: true }); });
    const trip = { id: 1, title: '狀態旅程', start_date: '2026-01-01', end_date: '2026-01-02', role: 'owner' };
    fetch.mockImplementation(async url => {
      if (url.endsWith('/api/auth/csrf')) return reply(200, { csrf_token: 'csrf' });
      if (url.endsWith('/api/auth/refresh')) return reply(200, { access_token: 'valid' });
      if (url.endsWith('/api/trips')) return reply(200, [trip]);
      return reply(200, []);
    });
    render(<App />); fireEvent.click(await screen.findByText('狀態旅程'));
    await waitFor(() => expect(screen.getByLabelText('已連線')).toBeTruthy());
    act(() => handlers.disconnect());
    expect(screen.getByLabelText('重新連線中')).toBeTruthy();
    const reconnectFailed = socket.io.on.mock.calls.find(([name]) => name === 'reconnect_failed')[1];
    act(() => reconnectFailed());
    expect(screen.getByLabelText('未連線')).toBeTruthy();
  });
  it('新增請求完成前不重複送出，成功後才顯示提示', async () => {
    const trip = { id: 1, title: '防重複旅程', start_date: '2026-01-01', end_date: '2026-01-02', role: 'owner' };
    const pending = deferred();
    fetch.mockImplementation(async (url, options = {}) => {
      if (url.endsWith('/api/auth/csrf')) return reply(200, { csrf_token: 'csrf' });
      if (url.endsWith('/api/auth/refresh')) return reply(200, { access_token: 'valid' });
      if (url.endsWith('/api/trips')) return reply(200, [trip]);
      if (url.endsWith('/api/items') && options.method === 'POST') return pending.promise;
      return reply(200, []);
    });
    render(<App />); fireEvent.click(await screen.findByText('防重複旅程'));
    const input = screen.getByPlaceholderText('輸入景點名稱或 Google Maps 連結');
    fireEvent.change(input, { target: { value: '景點' } });
    fireEvent.submit(input.closest('form')); fireEvent.submit(input.closest('form'));
    await waitFor(() => expect(fetch.mock.calls.filter(([url, options]) => url.endsWith('/api/items') && options?.method === 'POST')).toHaveLength(1));
    expect(screen.queryByText('已新增行程')).toBeNull();
    await act(async () => pending.resolve(reply(201)));
    expect(await screen.findByText('已新增行程')).toBeTruthy();
  });
  it('收據卡片開啟詳情、照片摺疊，刪除失敗保留面板、成功後關閉', async () => {
    const trip = { id: 1, title: '收據旅程', start_date: '2026-01-01', end_date: '2026-01-02', role: 'owner' };
    const expense = { id: '1', category: '購物', day_number: 1, amount: 22.5, currency: 'JPY', twd_amount: 5, image_url: '/api/uploads/test.jpg', description: JSON.stringify({ store_name: '商店', items: [{ name: '茶', qty: 2, price: 25 }], subtotal: 25, discount: -2.5, total: 22.5 }) };
    let deleteStatus = 503;
    fetch.mockImplementation(async (url, options = {}) => {
      if (url.endsWith('/api/auth/csrf')) return reply(200, { csrf_token: 'csrf' });
      if (url.endsWith('/api/auth/refresh')) return reply(200, { access_token: 'valid' });
      if (url.endsWith('/api/trips')) return reply(200, [trip]);
      if (url.includes('/api/expenses?')) return reply(200, [expense]);
      if (url.endsWith('/api/expenses/1') && options.method === 'DELETE') return reply(deleteStatus);
      return reply(200, []);
    });
    vi.spyOn(window, 'confirm').mockReturnValue(true);
    render(<App />); fireEvent.click(await screen.findByText('收據旅程'));
    fireEvent.click(screen.getByRole('button', { name: '記帳本' }));
    const cardTitle = await screen.findByText('商店');
    expect(cardTitle.closest('.expense-row').textContent).toContain('1 項明細');
    expect(cardTitle.closest('.expense-row').querySelector('.expense-meta').textContent).not.toContain('Day 1');
    fireEvent.change(screen.getByLabelText('篩選記帳日期'), { target: { value: '1' } });
    expect(screen.getByText('商店').closest('.expense-row').querySelector('.expense-meta').textContent).toBe('1 項明細');
    fireEvent.click(screen.getByText('商店'));
    const detail = screen.getByRole('dialog', { name: '收據詳情' });
    expect(detail.textContent).toContain('茶 × 2');
    expect(detail.textContent).toContain('22.5 JPY');
    const photo = within(detail).getByRole('button', { name: /查看原始收據照片/ });
    expect(photo.getAttribute('aria-expanded')).toBe('false');
    fireEvent.click(photo);
    expect(photo.getAttribute('aria-expanded')).toBe('true');
    fireEvent.click(within(detail).getByRole('button', { name: '編輯' }));
    expect(screen.queryByRole('dialog', { name: '收據詳情' })).toBeNull();
    expect(screen.getByLabelText('編輯記帳幣別').value).toBe('JPY');
    fireEvent.click(screen.getByRole('button', { name: '取消' }));
    fireEvent.click(screen.getByText('商店'));
    const reopened = screen.getByRole('dialog', { name: '收據詳情' });
    fireEvent.click(within(reopened).getByRole('button', { name: '刪除' }));
    await waitFor(() => expect(within(reopened).getByRole('alert')).toBeTruthy());
    deleteStatus = 200;
    fireEvent.click(within(reopened).getByRole('button', { name: '刪除' }));
    await waitFor(() => expect(screen.queryByRole('dialog', { name: '收據詳情' })).toBeNull());
    vi.restoreAllMocks();
  });
  it('檢視者可查看收據但不能編輯或刪除', async () => {
    const trip = { id: 1, title: '唯讀旅程', start_date: '2026-01-01', end_date: '2026-01-02', role: 'viewer' };
    fetch.mockImplementation(async url => {
      if (url.endsWith('/api/auth/csrf')) return reply(200, { csrf_token: 'csrf' });
      if (url.endsWith('/api/auth/refresh')) return reply(200, { access_token: 'valid' });
      if (url.endsWith('/api/trips')) return reply(200, [trip]);
      if (url.includes('/api/expenses?')) return reply(200, [{ id: '1', category: '飲食', day_number: 1, amount: 10, currency: 'JPY', description: '午餐' }]);
      return reply(200, []);
    });
    render(<App />); fireEvent.click(await screen.findByText('唯讀旅程'));
    fireEvent.click(screen.getByRole('button', { name: '記帳本' }));
    fireEvent.click(await screen.findByText('午餐'));
    const detail = screen.getByRole('dialog', { name: '收據詳情' });
    expect(within(detail).queryByRole('button', { name: '編輯' })).toBeNull();
    expect(within(detail).queryByRole('button', { name: '刪除' })).toBeNull();
    expect(within(detail).queryByText(/查看原始收據照片/)).toBeNull();
  });
  it('新增面板關閉保留草稿，失敗保持開啟，成功才關閉', async () => {
    vi.stubGlobal('matchMedia', query => ({ matches: query === '(max-width: 768px)' }));
    const trip = { id: 1, title: '面板測試', start_date: '2026-01-01', end_date: '2026-01-02', role: 'owner' };
    let status = 503;
    fetch.mockImplementation(async (url, options = {}) => {
      if (url.endsWith('/api/auth/csrf')) return reply(200, { csrf_token: 'csrf' });
      if (url.endsWith('/api/auth/refresh')) return reply(200, { access_token: 'valid' });
      if (url.endsWith('/api/trips')) return reply(200, [trip]);
      if (url.endsWith('/api/items') && options.method === 'POST') return reply(status);
      return reply(200, []);
    });
    render(<App />); fireEvent.click(await screen.findByText('面板測試'));
    const fab = document.querySelector('.add-fab');
    fireEvent.click(fab);
    let dialog = screen.getByRole('dialog', { name: '新增行程' });
    expect(document.body.style.overflow).toBe('hidden');
    fireEvent.change(within(dialog).getByPlaceholderText('輸入景點名稱或 Google Maps 連結'), { target: { value: '未完成行程' } });
    fireEvent.click(within(dialog).getByRole('button', { name: '關閉新增表單' }));
    expect(document.body.style.overflow).toBe('');
    fireEvent.click(fab);
    dialog = screen.getByRole('dialog', { name: '新增行程' });
    expect(within(dialog).getByPlaceholderText('輸入景點名稱或 Google Maps 連結').value).toBe('未完成行程');
    fireEvent.click(within(dialog).getByRole('button', { name: '＋ 加入' }));
    await waitFor(() => expect(within(dialog).getByRole('alert')).toBeTruthy());
    expect(within(dialog).getByPlaceholderText('輸入景點名稱或 Google Maps 連結').value).toBe('未完成行程');
    status = 201;
    fireEvent.click(within(dialog).getByRole('button', { name: '＋ 加入' }));
    await waitFor(() => expect(screen.queryByRole('dialog', { name: '新增行程' })).toBeNull());
  });
  it('手機底部與桌面頁籤共用頁面狀態，切換保留草稿並可立即操作', async () => {
    const trip = { id: 1, title: '導航測試', start_date: '2026-01-01', end_date: '2026-01-02', role: 'owner' };
    fetch.mockImplementation(async url => {
      if (url.endsWith('/api/auth/csrf')) return reply(200, { csrf_token: 'csrf' });
      if (url.endsWith('/api/auth/refresh')) return reply(200, { access_token: 'valid' });
      if (url.endsWith('/api/trips')) return reply(200, [trip]);
      return reply(200, []);
    });
    render(<App />);
    expect(document.querySelector('.mobile-tabs')).toBeNull();
    fireEvent.click(await screen.findByText('導航測試'));
    const mobile = document.querySelector('.mobile-tabs');
    const buttons = mobile.querySelectorAll('button');
    const itineraryInput = screen.getByPlaceholderText('輸入景點名稱或 Google Maps 連結');
    fireEvent.change(itineraryInput, { target: { value: '行程草稿' } });
    fireEvent.click(buttons[1]);
    expect(buttons[1].getAttribute('aria-current')).toBe('page');
    const shopInput = screen.getByPlaceholderText('想買什麼？ (如: 防曬乳)');
    fireEvent.change(shopInput, { target: { value: '購物草稿' } });
    fireEvent.click(buttons[2]);
    expect(buttons[2].getAttribute('aria-current')).toBe('page');
    fireEvent.change(screen.getByPlaceholderText('金額 (JPY)'), { target: { value: '42' } });
    fireEvent.click(screen.getByRole('button', { name: '行程看板' }));
    expect(screen.getByPlaceholderText('輸入景點名稱或 Google Maps 連結').value).toBe('行程草稿');
    fireEvent.click(buttons[1]);
    expect(screen.getByPlaceholderText('想買什麼？ (如: 防曬乳)').value).toBe('購物草稿');
    fireEvent.click(screen.getByRole('button', { name: '記帳本' }));
    expect(screen.getByPlaceholderText('金額 (JPY)').value).toBe('42');
    fireEvent.click(screen.getByRole('button', { name: '大廳' }));
    expect(document.querySelector('.mobile-tabs')).toBeNull();
  });
  it('沒有有效 session 時顯示登入頁，清除舊 token 且不建立 Socket', async () => {
    localStorage.setItem('travel_token', 'legacy'); bootstrap(); fetch.mockResolvedValueOnce(reply(401));
    render(<App />);
    expect(screen.getByRole('status').textContent).toContain('確認登入');
    expect(await screen.findByText('歡迎回到行程小助手')).toBeTruthy();
    expect(localStorage.getItem('travel_token')).toBeNull(); expect(connect).not.toHaveBeenCalled();
  });
  it('驗證完成前不顯示旅程或建立 Socket，成功後才進入', async () => {
    const pending = deferred(); bootstrap(); fetch.mockReturnValueOnce(pending.promise).mockResolvedValue(reply(200, []));
    render(<App />);
    await waitFor(() => expect(fetch).toHaveBeenCalledTimes(2));
    expect(screen.getByRole('status')).toBeTruthy(); expect(screen.queryByText(/旅遊大廳/)).toBeNull(); expect(connect).not.toHaveBeenCalled();
    await act(async () => pending.resolve(reply(200, { access_token: 'valid' })));
    expect(await screen.findByText(/旅遊大廳/)).toBeTruthy();
    await waitFor(() => expect(connect).toHaveBeenCalledTimes(1));
  });
  it.each([401, 401])('無效或過期 session 顯示登入頁並清除舊 token (%i)', async status => {
    localStorage.setItem('travel_token', 'invalid'); bootstrap(); fetch.mockResolvedValueOnce(reply(status));
    render(<App />); expect(await screen.findByText('歡迎回到行程小助手')).toBeTruthy();
    expect(localStorage.getItem('travel_token')).toBeNull(); expect(connect).not.toHaveBeenCalled();
  });
  it.each(['network', 'server'])('%s 異常可重試，成功後登入', async failure => {
    bootstrap();
    if (failure === 'network') fetch.mockRejectedValueOnce(new TypeError('offline')); else fetch.mockResolvedValueOnce(reply(503));
    bootstrap(); fetch.mockResolvedValueOnce(reply(200, { access_token: 'valid' })).mockResolvedValue(reply(200, []));
    render(<App />); fireEvent.click(await screen.findByRole('button', { name: '重試' }));
    expect(await screen.findByText(/旅遊大廳/)).toBeTruthy();
  });
  it('跨分頁登入先驗證，登出清除畫面並斷線', async () => {
    bootstrap(); fetch.mockResolvedValueOnce(reply(401)); render(<App />);
    await screen.findByText('歡迎回到行程小助手');
    const pending = deferred(); bootstrap(); fetch.mockReturnValueOnce(pending.promise).mockResolvedValue(reply(200, []));
    act(() => window.dispatchEvent(new StorageEvent('storage', { key: 'travel_auth_event', newValue: JSON.stringify({ type: 'login' }) })));
    await waitFor(() => expect(screen.getByRole('status')).toBeTruthy());
    expect(connect).not.toHaveBeenCalled();
    await act(async () => pending.resolve(reply(200, { access_token: 'other-tab' })));
    await screen.findByText(/旅遊大廳/); await waitFor(() => expect(connect).toHaveBeenCalled());
    act(() => window.dispatchEvent(new StorageEvent('storage', { key: 'travel_auth_event', newValue: JSON.stringify({ type: 'logout' }) })));
    expect(await screen.findByText('歡迎回到行程小助手')).toBeTruthy(); expect(socket.disconnect).toHaveBeenCalled();
  });
  it('網路恢復或背景喚醒時重連未連線的 Socket', async () => {
    const token = `header.${btoa(JSON.stringify({ exp: Math.floor(Date.now() / 1000) + 3600 }))}.signature`;
    bootstrap(); fetch.mockResolvedValueOnce(reply(200, { access_token: token })).mockResolvedValue(reply(200, []));
    render(<App />); await screen.findByText(/旅遊大廳/);
    await waitFor(() => expect(connect).toHaveBeenCalled());
    act(() => window.dispatchEvent(new Event('online')));
    expect(socket.connect).toHaveBeenCalledTimes(1);
  });
  it('分享標記使用 SVG，但保留旅程名稱中使用者輸入的 Emoji', async () => {
    const trip = { id: 3, title: '👥 👥 花🌸', start_date: '2026-01-01', end_date: '2026-01-02', role: 'viewer' };
    bootstrap(); fetch.mockResolvedValueOnce(reply(200, { access_token: 'valid' })).mockResolvedValue(reply(200, [trip]));
    render(<App />);
    expect(await screen.findByText('👥 花🌸')).toBeTruthy();
    fireEvent.click(screen.getByText('👥 花🌸'));
    const heading = screen.getByRole('heading', { level: 1 });
    expect(heading.textContent.trim()).toBe('👥 花🌸');
    expect(heading.querySelector('svg.lucide-users')).toBeTruthy();
    expect(screen.getByText('檢視模式').querySelector('svg.lucide-eye')).toBeTruthy();
  });
  it('編輯期間僅停用該行程拖曳，儲存取消與角色切換後恢復正確狀態', async () => {
    const handlers = {};
    socket.connected = true;
    socket.on.mockImplementation((name, handler) => { handlers[name] = handler; });
    socket.timeout = vi.fn(() => socket);
    socket.emit = vi.fn((name, _data, callback) => { if (name === 'join_trip') callback(null, { ok: true }); });
    let role = 'editor';
    const items = [
      { id: '7', content: '第一景點', day_number: 1, order_index: 0, category: '景點', memo: '第一行\n第二行' },
      { id: '8', content: '第二景點', day_number: 1, order_index: 1, category: '景點', memo: '   ' },
    ];
    fetch.mockImplementation(async (url, options = {}) => {
      if (url.endsWith('/api/auth/csrf')) return reply(200, { csrf_token: 'csrf' });
      if (url.endsWith('/api/auth/refresh')) return reply(200, { access_token: 'valid' });
      if (url.endsWith('/api/trips')) return reply(200, [{ id: 1, title: '👥 旅程', start_date: '2026-01-01', end_date: '2026-01-02', role }]);
      if (url.includes('/api/items?')) return reply(200, items);
      if (url.endsWith('/api/items/7') && options.method === 'PUT') return reply(200);
      return reply(200, []);
    });
    render(<App />); fireEvent.click(await screen.findByText('旅程'));
    const first = await screen.findByText('第一景點');
    const itemNode = text => screen.getByText(text).closest('[data-rfd-draggable-id]');
    const handle = text => itemNode(text).querySelector('[data-rfd-drag-handle-draggable-id]');
    expect(handle('第一景點')).toBeTruthy();
    expect(handle('第二景點')).toBeTruthy();
    const note = screen.getByText((_, element) => element.tagName === 'SPAN' && element.textContent === '第一行\n第二行');
    expect(note.closest('.itinerary-note').querySelector('svg.lucide-sticky-note')).toBeTruthy();
    expect(itemNode('第二景點').querySelector('.itinerary-note')).toBeNull();
    const foreground = first.closest('[style*="translateX"]');
    const open = node => { fireEvent.mouseDown(node, { clientX: 150 }); fireEvent.mouseMove(node, { clientX: 50 }); fireEvent.mouseUp(node); };
    open(foreground);
    fireEvent.click(within(foreground.parentElement).getByRole('button', { name: '編輯' }));
    const edit = screen.getByPlaceholderText('備註事項');
    fireEvent.change(edit, { target: { value: '修改\n備註' } });
    expect(edit.value).toBe('修改\n備註');
    expect(handle('第二景點')).toBeTruthy();
    expect(edit.closest('[data-rfd-draggable-id]').querySelector('[data-rfd-drag-handle-draggable-id]')).toBeNull();
    fireEvent.click(screen.getByRole('button', { name: '取消' }));
    expect(handle('第一景點')).toBeTruthy();
    const again = screen.getByText('第一景點').closest('[style*="translateX"]');
    open(again);
    fireEvent.click(within(again.parentElement).getByRole('button', { name: '編輯' }));
    fireEvent.change(screen.getByPlaceholderText('備註事項'), { target: { value: '更新備註' } });
    fireEvent.click(screen.getByRole('button', { name: '儲存' }));
    await waitFor(() => expect(fetch.mock.calls.some(([url, options]) => url.endsWith('/api/items/7') && JSON.parse(options.body).memo === '更新備註')).toBe(true));
    await waitFor(() => expect(handle('第一景點')).toBeTruthy());
    role = 'viewer'; act(() => handlers.members_updated({ trip_id: 1 }));
    await waitFor(() => expect(handle('第一景點')).toBeNull());
    expect(handle('第二景點')).toBeNull();
    role = 'editor'; act(() => handlers.members_updated({ trip_id: 1 }));
    await waitFor(() => expect(handle('第一景點')).toBeTruthy());
    expect(handle('第二景點')).toBeTruthy();
  });
  it('願望清單預設收合，資料更新和角色切換時保留展開狀態', async () => {
    const handlers = {};
    socket.connected = true;
    socket.on.mockImplementation((name, handler) => { handlers[name] = handler; });
    socket.timeout = vi.fn(() => socket);
    socket.emit = vi.fn((name, _data, callback) => { if (name === 'join_trip') callback(null, { ok: true }); });
    let role = 'editor';
    let items = [];
    fetch.mockImplementation(async url => {
      if (url.endsWith('/api/auth/csrf')) return reply(200, { csrf_token: 'csrf' });
      if (url.endsWith('/api/auth/refresh')) return reply(200, { access_token: 'valid' });
      if (url.endsWith('/api/trips')) return reply(200, [{ id: 1, title: '👥 願望測試', start_date: '2026-01-01', end_date: '2026-01-02', role }]);
      if (url.includes('/api/items?')) return reply(200, [...items]);
      return reply(200, []);
    });
    render(<App />); fireEvent.click(await screen.findByText('願望測試'));
    const toggle = await screen.findByRole('button', { name: '願望清單 0' });
    const content = document.getElementById('wishlist-items');
    expect(toggle.getAttribute('aria-expanded')).toBe('false');
    expect(content.hidden).toBe(true);
    expect(toggle.querySelector('svg.lucide-bookmark')).toBeTruthy();
    fireEvent.click(toggle);
    expect(toggle.getAttribute('aria-expanded')).toBe('true');
    expect(content.hidden).toBe(false);
    expect(screen.getByText('願望清單目前沒有項目。')).toBeTruthy();
    const short = 'https://maps.app.goo.gl/95HQ8ispTor1BkUGA?g_st=ic';
    const title = '7-ELEVEN 京都八條通東店';
    items = [{ id: '91', day_number: 0, order_index: 0, content: short, map_url: short, category: '景點' }];
    await waitFor(() => expect(handlers.itinerary_updated).toBeTypeOf('function'));
    act(() => handlers.itinerary_updated());
    await screen.findByText(short);
    items = [{ ...items[0], content: title }];
    act(() => handlers.itinerary_updated({ action: 'update' }));
    await screen.findByText(title);
    expect(screen.queryByText(short)).toBeNull();
    expect(screen.getByRole('link', { name: `開啟 ${title} 的地圖` }).getAttribute('href')).toBe(short);
    expect(toggle.textContent).toContain('願望清單 1');
    expect(toggle.getAttribute('aria-expanded')).toBe('true');
    const item = screen.getByText(title).closest('[data-rfd-draggable-id]');
    expect(item.querySelector('[data-rfd-drag-handle-draggable-id]')).toBeTruthy();
    role = 'viewer'; act(() => handlers.members_updated({ trip_id: 1 }));
    await waitFor(() => expect(item.querySelector('[data-rfd-drag-handle-draggable-id]')).toBeNull());
    expect(toggle.getAttribute('aria-expanded')).toBe('true');
    role = 'editor'; act(() => handlers.members_updated({ trip_id: 1 }));
    await waitFor(() => expect(item.querySelector('[data-rfd-drag-handle-draggable-id]')).toBeTruthy());
    fireEvent.click(toggle);
    expect(content.hidden).toBe(true);
    expect(toggle.getAttribute('aria-expanded')).toBe('false');
    fireEvent.click(toggle);
    expect(content.hidden).toBe(false);
    expect(screen.getByText(title)).toBeTruthy();
  });
  it('擁有者可管理成員並直接複製邀請', async () => {
    const trip = { id: 1, title: '分享管理旅程', start_date: '2026-01-01', end_date: '2026-01-02', role: 'owner' };
    const members = [{ id: 1, email: 'owner@example.invalid', role: 'owner' }, { id: 2, email: 'viewer@example.invalid', role: 'viewer' }];
    const invitations = [{ id: 9, role: 'viewer', expires_at: '2030-01-01T00:00:00Z', can_revoke: true }];
    fetch.mockImplementation(async (url, options = {}) => {
      if (url.endsWith('/api/auth/csrf')) return reply(200, { csrf_token: 'csrf' });
      if (url.endsWith('/api/auth/refresh')) return reply(200, { access_token: 'valid' });
      if (url.endsWith('/api/trips')) return reply(200, [trip]);
      if (url.endsWith('/api/trips/1/members') && !options.method) return reply(200, { members, invitations });
      if (url.endsWith('/api/trips/generate-share')) return reply(200, { share_token: 'test-invitation' });
      return reply(200, []);
    });
    vi.spyOn(window, 'confirm').mockReturnValue(true);
    Object.defineProperty(navigator, 'clipboard', { configurable: true, value: { writeText: vi.fn().mockResolvedValue(undefined) } });
    render(<App />);
    fireEvent.click(await screen.findByText('分享管理旅程'));
    fireEvent.click(screen.getByRole('button', { name: '分享' }));
    const dialog = screen.getByRole('dialog', { name: '分享與成員管理' });
    await within(dialog).findByText(/viewer@example.invalid/);
    expect(within(dialog).getByText('擁有者')).toBeTruthy();
    fireEvent.change(within(dialog).getByLabelText('修改 viewer@example.invalid 的角色'), { target: { value: 'editor' } });
    await waitFor(() => expect(fetch.mock.calls.some(([url, options]) => url.endsWith('/members/2') && options?.method === 'PATCH' && JSON.parse(options.body).role === 'editor')).toBe(true));
    fireEvent.click(within(dialog).getByRole('button', { name: '移除 viewer@example.invalid' }));
    await waitFor(() => expect(fetch.mock.calls.some(([url, options]) => url.endsWith('/members/2') && options?.method === 'DELETE')).toBe(true));
    expect(within(dialog).queryByText('待接受邀請')).toBeNull();
    fireEvent.click(within(dialog).getByRole('button', { name: '產生並複製連結' }));
    expect(await within(dialog).findByText('已複製分享連結')).toBeTruthy();
    expect(screen.getByText('已複製邀請連結')).toBeTruthy();
    expect(navigator.clipboard.writeText).toHaveBeenCalledWith(expect.stringContaining('test-invitation'));
    expect(within(dialog).queryByLabelText('手動複製分享連結')).toBeNull();
    vi.restoreAllMocks();
  });
  it('剪貼簿失敗時提供手動複製，不顯示成功', async () => {
    const trip = { id: 1, title: '剪貼簿旅程', start_date: '2026-01-01', end_date: '2026-01-02', role: 'owner' };
    Object.defineProperty(navigator, 'clipboard', { configurable: true, value: { writeText: vi.fn().mockRejectedValue(new Error('denied')) } });
    fetch.mockImplementation(async url => {
      if (url.endsWith('/api/auth/csrf')) return reply(200, { csrf_token: 'csrf' });
      if (url.endsWith('/api/auth/refresh')) return reply(200, { access_token: 'valid' });
      if (url.endsWith('/api/trips')) return reply(200, [trip]);
      if (url.endsWith('/generate-share')) return reply(200, { share_token: 'fallback-token' });
      return reply(200, { members: [], invitations: [] });
    });
    render(<App />); fireEvent.click(await screen.findByText('剪貼簿旅程'));
    fireEvent.click(screen.getByRole('button', { name: '分享' }));
    fireEvent.click(screen.getByRole('button', { name: '產生並複製連結' }));
    expect((await screen.findByLabelText('手動複製分享連結')).value).toContain('fallback-token');
    expect(screen.queryByText('已複製分享連結')).toBeNull();
    expect(screen.queryByText('已複製邀請連結')).toBeNull();
  });
  it('Socket 成員角色變更更新操作權限，撤銷時返回大廳且保持登入', async () => {
    const handlers = {};
    socket.connected = true;
    socket.on.mockImplementation((name, handler) => { handlers[name] = handler; });
    socket.timeout = vi.fn(() => socket);
    socket.emit = vi.fn((name, _data, callback) => { if (name === 'join_trip') callback(null, { ok: true }); });
    let role = 'viewer';
    let present = true;
    fetch.mockImplementation(async url => {
      if (url.endsWith('/api/auth/csrf')) return reply(200, { csrf_token: 'csrf' });
      if (url.endsWith('/api/auth/refresh')) return reply(200, { access_token: 'valid' });
      if (url.endsWith('/api/trips')) return reply(200, present ? [{ id: 1, title: '權限測試', start_date: '2026-01-01', end_date: '2026-01-02', role }] : []);
      return reply(200, []);
    });
    render(<App />); fireEvent.click(await screen.findByText('權限測試'));
    await waitFor(() => expect(handlers.members_updated).toBeTypeOf('function'));
    const badge = screen.getByText('檢視模式');
    expect(badge.querySelector('svg.lucide-eye')).toBeTruthy();
    expect(badge.textContent.trim()).toBe('檢視模式');
    const dayHeader = screen.getByText(/Day 1 \(/).closest('.day-section-header');
    expect(dayHeader.querySelector('.day-section-title')).toBeTruthy();
    expect(dayHeader.querySelector('.day-section-total')).toBeTruthy();
    expect(screen.queryByRole('button', { name: '分享' })).toBeNull();
    const joins = socket.emit.mock.calls.filter(([event]) => event === 'join_trip').length;
    role = 'editor'; act(() => handlers.members_updated({ trip_id: 1 }));
    expect(await screen.findByRole('button', { name: '分享' })).toBeTruthy();
    expect(socket.emit.mock.calls.filter(([event]) => event === 'join_trip')).toHaveLength(joins);
    role = 'viewer'; act(() => handlers.members_updated({ trip_id: 1 }));
    await waitFor(() => expect(screen.queryByRole('button', { name: '分享' })).toBeNull());
    present = false; act(() => handlers.access_revoked({ trip_id: 1 }));
    expect(await screen.findByText('您已失去此旅程的存取權限。')).toBeTruthy();
    expect(screen.getByText(/旅遊大廳/)).toBeTruthy();
    expect(screen.queryByText('歡迎回到行程小助手')).toBeNull();
  });
  it('重連訂閱被拒時返回大廳而不登出', async () => {
    socket.connected = true;
    socket.timeout = vi.fn(() => socket);
    socket.emit = vi.fn((name, _data, callback) => { if (name === 'join_trip') callback(null, { ok: false, error: 'access_denied' }); });
    const trip = { id: 1, title: '已撤銷旅程', start_date: '2026-01-01', end_date: '2026-01-02', role: 'viewer' };
    fetch.mockImplementation(async url => {
      if (url.endsWith('/api/auth/csrf')) return reply(200, { csrf_token: 'csrf' });
      if (url.endsWith('/api/auth/refresh')) return reply(200, { access_token: 'valid' });
      if (url.endsWith('/api/trips')) return reply(200, [trip]);
      return reply(200, []);
    });
    render(<App />); fireEvent.click(await screen.findByText('已撤銷旅程'));
    expect(await screen.findByText('您已失去此旅程的存取權限。')).toBeTruthy();
    expect(screen.getByText(/旅遊大廳/)).toBeTruthy();
    expect(screen.queryByText('歡迎回到行程小助手')).toBeNull();
  });
  it('購物表單漸進顯示、保留圖片暫存並可只填品名新增', async () => {
    const trip = { id: 1, title: '購物測試旅程', start_date: '2026-01-01', end_date: '2026-01-02', role: 'owner' };
    fetch.mockImplementation(async (url, options = {}) => {
      if (url.endsWith('/api/auth/csrf')) return reply(200, { csrf_token: 'csrf' });
      if (url.endsWith('/api/auth/refresh')) return reply(200, { access_token: 'valid' });
      if (url.endsWith('/api/trips')) return reply(200, [trip]);
      if (url.endsWith('/api/shopping') && options.method === 'POST') return reply(201);
      return reply(200, []);
    });
    render(<App />);
    fireEvent.click(await screen.findByText('購物測試旅程'));
    fireEvent.click(screen.getByRole('button', { name: '購物清單' }));
    const name = screen.getByPlaceholderText('想買什麼？ (如: 防曬乳)');
    const extra = name.nextElementSibling;
    expect(extra.hidden).toBe(true);
    expect(screen.queryByRole('button', { name: '＋ 新增' })).toBeNull();
    fireEvent.change(name, { target: { value: '   ' } });
    expect(extra.hidden).toBe(true);
    fireEvent.submit(name.closest('form'));
    expect(fetch.mock.calls.some(([url, options]) => url.endsWith('/api/shopping') && options?.method === 'POST')).toBe(false);
    fireEvent.change(name, { target: { value: '防曬乳' } });
    expect(extra.hidden).toBe(false);
    const location = screen.getByPlaceholderText('哪裡買？ (如: 機場免稅店)');
    expect(location.required).toBe(false);
    expect(screen.getByText('選相片')).toBeTruthy();
    expect(screen.getByRole('button', { name: '＋ 新增' })).toBeTruthy();
    fireEvent.change(location, { target: { value: '機場' } });
    const image = new File(['image'], 'item.png', { type: 'image/png' });
    const upload = document.getElementById('shop-upload');
    fireEvent.change(upload, { target: { files: [image] } });
    fireEvent.change(name, { target: { value: '' } });
    expect(extra.hidden).toBe(true);
    fireEvent.change(name, { target: { value: '防曬乳' } });
    expect(extra.hidden).toBe(false);
    expect(location.value).toBe('機場');
    expect(upload.files[0]).toBe(image);
    expect(screen.getByText('已選圖片')).toBeTruthy();
    cleanup();

    render(<App />);
    fireEvent.click(await screen.findByText('購物測試旅程'));
    fireEvent.click(screen.getByRole('button', { name: '購物清單' }));
    const freshName = screen.getByPlaceholderText('想買什麼？ (如: 防曬乳)');
    fireEvent.change(freshName, { target: { value: '牙刷' } });
    fireEvent.click(screen.getByRole('button', { name: '＋ 新增' }));
    await waitFor(() => expect(freshName.value).toBe(''));
    const post = fetch.mock.calls.find(([url, options]) => url.endsWith('/api/shopping') && options?.method === 'POST');
    expect(post[1].body.get('name')).toBe('牙刷');
    expect(post[1].body.get('location')).toBe('');
    expect(post[1].body.has('item_image')).toBe(false);
    expect(freshName.nextElementSibling.hidden).toBe(true);
  });
  it('暫時隱藏後仍會上傳已選圖片，新增失敗時保留表單', async () => {
    const trip = { id: 1, title: '相片測試旅程', start_date: '2026-01-01', end_date: '2026-01-02', role: 'owner' };
    let status = 503;
    fetch.mockImplementation(async (url, options = {}) => {
      if (url.endsWith('/api/auth/csrf')) return reply(200, { csrf_token: 'csrf' });
      if (url.endsWith('/api/auth/refresh')) return reply(200, { access_token: 'valid' });
      if (url.endsWith('/api/trips')) return reply(200, [trip]);
      if (url.endsWith('/api/shopping') && options.method === 'POST') return reply(status);
      return reply(200, []);
    });
    vi.stubGlobal('FileReader', class { readAsDataURL() { queueMicrotask(() => this.onload({ target: { result: 'data:image/png;base64,AA==' } })); } });
    vi.stubGlobal('Image', class { constructor() { this.width = 100; this.height = 100; } set src(_) { queueMicrotask(() => this.onload()); } });
    const context = vi.spyOn(HTMLCanvasElement.prototype, 'getContext').mockReturnValue({ drawImage: vi.fn() });
    const toBlob = vi.spyOn(HTMLCanvasElement.prototype, 'toBlob').mockImplementation(callback => callback(new Blob(['compressed'], { type: 'image/jpeg' })));
    render(<App />);
    fireEvent.click(await screen.findByText('相片測試旅程'));
    fireEvent.click(screen.getByRole('button', { name: '購物清單' }));
    const name = screen.getByPlaceholderText('想買什麼？ (如: 防曬乳)');
    fireEvent.change(name, { target: { value: '茶葉' } });
    fireEvent.change(document.getElementById('shop-upload'), { target: { files: [new File(['image'], 'tea.png', { type: 'image/png' })] } });
    fireEvent.change(name, { target: { value: '' } });
    fireEvent.change(name, { target: { value: '茶葉' } });
    fireEvent.click(screen.getByRole('button', { name: '＋ 新增' }));
    await screen.findByText('伺服器暫時無法使用，請稍後再試。');
    expect(name.value).toBe('茶葉');
    expect(screen.getByText('已選圖片')).toBeTruthy();
    status = 201;
    fireEvent.click(screen.getByRole('button', { name: '＋ 新增' }));
    await waitFor(() => expect(name.value).toBe(''));
    const posts = fetch.mock.calls.filter(([url, options]) => url.endsWith('/api/shopping') && options?.method === 'POST');
    expect(posts).toHaveLength(2);
    expect(posts[1][1].body.get('item_image').name).toBe('tea.png');
    expect(posts[1][1].body.get('item_image').type).toBe('image/jpeg');
    context.mockRestore(); toBlob.mockRestore();
  });
  it('行程備註固定顯示，名稱自動建立搜尋網址，失敗保留資料並在成功後重設', async () => {
    const trip = { id: 1, title: '地圖測試旅程', start_date: '2026-01-01', end_date: '2026-01-02', role: 'owner' };
    let postStatus = 503;
    const items = [];
    fetch.mockImplementation(async (url, options = {}) => {
      if (url.endsWith('/api/auth/csrf')) return reply(200, { csrf_token: 'csrf' });
      if (url.endsWith('/api/auth/refresh')) return reply(200, { access_token: 'valid' });
      if (url.endsWith('/api/trips')) return reply(200, [trip]);
      if (url.includes('/api/items?')) return reply(200, items);
      if (url.endsWith('/api/items') && options.method === 'POST') {
        if (postStatus === 201) items.push({ ...JSON.parse(options.body), id: String(items.length + 1) });
        return reply(postStatus);
      }
      return reply(200, []);
    });
    render(<App />);
    fireEvent.click(await screen.findByText('地圖測試旅程'));
    let name = screen.getByPlaceholderText('輸入景點名稱或 Google Maps 連結');
    const memoPlaceholder = '備註（選填）';
    const memo = screen.getByPlaceholderText(memoPlaceholder);
    expect(screen.queryByPlaceholderText('Google Map 連結 (選填)')).toBeNull();
    expect(screen.getAllByRole('combobox')).toHaveLength(1);
    fireEvent.change(name, { target: { value: '景點' } });
    expect(screen.getByPlaceholderText(memoPlaceholder)).toBe(memo);
    let contentHeight = 100;
    vi.spyOn(memo, 'getClientRects').mockReturnValue([{}]);
    vi.spyOn(name, 'getBoundingClientRect').mockReturnValue({ height: 44 });
    Object.defineProperty(memo, 'scrollHeight', { configurable: true, get: () => contentHeight });
    fireEvent.change(memo, { target: { value: '第一行\n第二行' } });
    expect(parseFloat(memo.style.height)).toBeGreaterThan(44);
    contentHeight = 24;
    fireEvent.change(memo, { target: { value: '一行' } });
    expect(memo.style.height).toBe('44px');
    contentHeight = 100;
    fireEvent.change(memo, { target: { value: '第一行\n第二行' } });
    fireEvent.change(name, { target: { value: '' } });
    expect(screen.getByPlaceholderText(memoPlaceholder).value).toBe('第一行\n第二行');
    fireEvent.change(name, { target: { value: '景點' } });
    fireEvent.change(name, { target: { value: '' } });
    expect(screen.getByPlaceholderText(memoPlaceholder).value).toBe('第一行\n第二行');
    fireEvent.change(name, { target: { value: '景點' } });
    fireEvent.click(screen.getByRole('button', { name: '購物清單' }));
    fireEvent.click(screen.getByRole('button', { name: '行程看板' }));
    name = screen.getByPlaceholderText('輸入景點名稱或 Google Maps 連結');
    expect(screen.getByPlaceholderText(memoPlaceholder).value).toBe('第一行\n第二行');
    fireEvent.click(screen.getByRole('button', { name: '＋ 加入' }));
    await screen.findByText('伺服器暫時無法使用，請稍後再試。');
    expect(screen.queryByText('已新增行程')).toBeNull();
    expect(name.value).toBe('景點');
    expect(screen.getByPlaceholderText(memoPlaceholder).value).toBe('第一行\n第二行');
    postStatus = 201;
    fireEvent.click(screen.getByRole('button', { name: '＋ 加入' }));
    expect(await screen.findByText('已新增行程')).toBeTruthy();
    const posts = fetch.mock.calls.filter(([url, options]) => url.endsWith('/api/items') && options?.method === 'POST');
    expect(posts).toHaveLength(2);
    expect(JSON.parse(posts[1][1].body)).toMatchObject({ content: '景點', map_url: 'https://www.google.com/maps/search/?api=1&query=%E6%99%AF%E9%BB%9E', memo: '第一行\n第二行', day_number: 2 });
    expect((await screen.findByText('第一行 第二行', { normalizer: value => value.replace(/\s+/g, ' ').trim() })).closest('.itinerary-note').textContent).toBe('第一行\n第二行');
    expect(name.value).toBe('');
    expect(JSON.parse(posts[1][1].body)).not.toHaveProperty('category');
    fireEvent.change(name, { target: { value: 'https://www.google.com/maps/place/Tokyo+Tower/@35,139,15z' } });
    fireEvent.click(screen.getByRole('button', { name: '＋ 加入' }));
    await waitFor(() => expect(fetch.mock.calls.filter(([url, options]) => url.endsWith('/api/items') && options?.method === 'POST')).toHaveLength(3));
    const last = fetch.mock.calls.filter(([url, options]) => url.endsWith('/api/items') && options?.method === 'POST').at(-1);
    expect(JSON.parse(last[1].body)).toMatchObject({ content: 'Tokyo Tower', map_url: 'https://www.google.com/maps/place/Tokyo+Tower/@35,139,15z' });
    expect(JSON.parse(last[1].body).memo).toBe('');
    expect(screen.getByRole('link', { name: '開啟 景點 的地圖搜尋' })).toBeTruthy();
    for (const value of ['https://www.google.com/maps?q=place_id:ChIJ123', 'https://maps.google.com/?q=35,139,15z',
      'https://maps.app.goo.gl.evil.example/abc', 'javascript:alert(1)']) {
      fireEvent.change(name, { target: { value } });
      fireEvent.click(screen.getByRole('button', { name: '＋ 加入' }));
      await screen.findByText(value);
      expect(items.at(-1).content).toBe(value);
      expect(items.at(-1).map_url).toBe(value.includes('google.com') ? value : '');
    }
    expect(fetch.mock.calls.some(([url]) => url.endsWith('/resolve-map'))).toBe(false);
  });
  it.each(['完成', '識別碼解析', '舊版後端', '無 token 後端', '切換旅程', '手動修改', '逾時', '失敗', '登出', '換帳號', '撤銷權限'])('短網址先新增，背景%s後只更新仍有效的原始項目', async outcome => {
    const trip = { id: 1, title: '短網址旅程', start_date: '2026-01-01', end_date: '2026-01-02', role: 'owner' };
    let role = trip.role;
    const handlers = {};
    socket.connected = true;
    socket.on.mockImplementation((name, handler) => { handlers[name] = handler; });
    socket.timeout = vi.fn(() => socket);
    socket.emit = vi.fn((name, _data, done) => { if (name === 'join_trip') done({ ok: true }); });
    const short = 'https://maps.app.goo.gl/ABC123';
    const token = ['舊版後端', '無 token 後端'].includes(outcome) ? {} : { pending_map_token: 'a'.repeat(32) };
    const pending = deferred();
    let item;
    let signal;
    fetch.mockImplementation(async (url, options = {}) => {
      if (url.endsWith('/api/auth/csrf')) return reply(200, { csrf_token: 'csrf' });
      if (url.endsWith('/api/auth/refresh')) return reply(200, { access_token: 'valid' });
      if (url.endsWith('/api/trips')) return reply(200, [{ ...trip, role }]);
      if (url.endsWith('/api/items')) {
        item = { ...JSON.parse(options.body), id: '1' };
        return reply(201, { id: '1', ...token });
      }
      if (url.includes('/api/items?')) return reply(200, item ? [item] : []);
      if (url.endsWith('/resolve-map')) {
        signal = options.signal;
        return pending.promise;
      }
      if (url.endsWith('/api/items/1')) return reply(200);
      return reply(200, []);
    });
    render(<App />);
    fireEvent.click(await screen.findByText(trip.title));
    fireEvent.change(screen.getByPlaceholderText('輸入景點名稱或 Google Maps 連結'), { target: { value: short } });
    const timer = vi.spyOn(globalThis, 'setTimeout');
    fireEvent.click(screen.getByRole('button', { name: '＋ 加入' }));
    await screen.findByText('已新增行程');
    const title = await screen.findByText(short);
    expect(item).toMatchObject({ content: short, map_url: short });
    expect(signal.aborted).toBe(false);
    if (outcome === '切換旅程') fireEvent.click(screen.getByRole('button', { name: '大廳' }));
    if (outcome === '登出') {
      const { authClient } = await import('./authClient');
      await act(async () => authClient.logout());
    }
    if (outcome === '換帳號') {
      const { authClient } = await import('./authClient');
      await act(async () => authClient.login('mock@example.test', 'demo'));
    }
    if (outcome === '撤銷權限') {
      role = 'viewer';
      act(() => handlers.members_updated({ trip_id: 1 }));
      await waitFor(() => expect(signal.aborted).toBe(true));
    }
    if (outcome === '手動修改') {
      const card = title.closest('[style*="translateX"]');
      fireEvent.mouseDown(card, { clientX: 150 });
      fireEvent.mouseMove(card, { clientX: 50 });
      fireEvent.mouseUp(card);
      fireEvent.click(within(card.parentElement).getByRole('button', { name: '編輯' }));
    }
    if (outcome === '逾時') timer.mock.calls.find(([, ms]) => ms === 5000)[0]();
    timer.mockRestore();
    if (!['完成', '識別碼解析', '舊版後端', '無 token 後端', '失敗'].includes(outcome)) expect(signal.aborted).toBe(true);
    const lookup = fetch.mock.calls.find(([url]) => url.endsWith('/resolve-map'));
    expect(JSON.parse(lookup[1].body)).toEqual({ url: short, ...token });
    const resolved = reply(200, { url: 'https://www.google.com/maps/place/Tokyo+Tower/' });
    const replies = { 舊版後端: reply(404), 失敗: reply(422),
      識別碼解析: reply(200, { url: 'https://maps.google.com?ftid=0x1:0x2', name: '7-ELEVEN 京都八條通東店' }) };
    await act(async () => pending.resolve(replies[outcome] ?? resolved));
    const updates = fetch.mock.calls.filter(([url]) => url.endsWith('/api/items/1'));
    expect(updates).toHaveLength(['完成', '識別碼解析', '無 token 後端'].includes(outcome) ? 1 : 0);
    if (outcome === '舊版後端') expect(screen.getByText(short)).toBeTruthy();
    if (updates.length) expect(JSON.parse(updates[0][1].body)).toEqual({
      content: outcome === '識別碼解析' ? '7-ELEVEN 京都八條通東店' : 'Tokyo Tower',
      expected_map_url: short, map_url: short, ...token,
    });
  });
  it('行程時間軸將觸控拖曳與滑動、地圖操作分流', async () => {
    const trip = { id: 1, title: '時間軸旅程', start_date: '2026-01-01', end_date: '2026-01-02', role: 'owner' };
    const item = { id: '1', content: '晚餐', day_number: 1, order_index: 0, category: '食物', map_url: 'https://maps.google.com/example' };
    fetch.mockImplementation(async url => {
      if (url.endsWith('/api/auth/csrf')) return reply(200, { csrf_token: 'csrf' });
      if (url.endsWith('/api/auth/refresh')) return reply(200, { access_token: 'valid' });
      if (url.endsWith('/api/trips')) return reply(200, [trip]);
      if (url.includes('/api/items?')) return reply(200, [item]);
      return reply(200, []);
    });
    render(<App />);
    fireEvent.click(await screen.findByText(trip.title));
    const title = await screen.findByText(item.content);
    const handle = screen.getByRole('button', { name: /拖曳排序.*晚餐/ });
    expect(handle.textContent).toBe('—');
    const link = screen.getByRole('link', { name: /晚餐.*地圖/ });
    const wishlist = screen.getByRole('button', { name: /願望清單/ });
    const touch = { touches: [{ clientX: 150, clientY: 100 }] };
    fireEvent.touchStart(link, touch);
    await act(async () => new Promise(resolve => setTimeout(resolve, 160)));
    expect(wishlist.disabled).toBe(false);
    fireEvent.touchEnd(link, { touches: [] });
    fireEvent.touchStart(title, touch);
    fireEvent.touchMove(title, { touches: [{ clientX: 140, clientY: 30 }] });
    fireEvent.touchEnd(title, { touches: [] });
    expect(screen.queryByRole('button', { name: '編輯' })).toBeNull();
    fireEvent.touchStart(title, touch);
    await waitFor(() => expect(wishlist.disabled).toBe(true));
    fireEvent.touchCancel(title, { touches: [] });
    await waitFor(() => expect(wishlist.disabled).toBe(false));
    expect(fetch.mock.calls.some(([url]) => url.endsWith('/api/items/reorder'))).toBe(false);
    fireEvent.touchStart(title, touch);
    fireEvent.touchMove(title, { touches: [{ clientX: 50, clientY: 100 }] });
    fireEvent.touchEnd(title, { touches: [] });
    expect(screen.getByRole('button', { name: '編輯' })).toBeTruthy();
  });
  it('編輯既有行程時保留並顯示原本的地圖連結', async () => {
    const trip = { id: 1, title: '編輯測試旅程', start_date: '2026-01-01', end_date: '2026-01-02', role: 'owner' };
    const item = { id: 1, content: '既有景點', day_number: 1, order_index: 0, category: '景點', map_url: 'https://maps.google.com/existing' };
    fetch.mockImplementation(async url => {
      if (url.endsWith('/api/auth/csrf')) return reply(200, { csrf_token: 'csrf' });
      if (url.endsWith('/api/auth/refresh')) return reply(200, { access_token: 'valid' });
      if (url.endsWith('/api/trips')) return reply(200, [trip]);
      if (url.includes('/api/items?')) return reply(200, [item]);
      return reply(200, []);
    });
    render(<App />);
    fireEvent.click(await screen.findByText('編輯測試旅程'));
    const content = await screen.findByText('既有景點');
    const foreground = content.closest('[style*="translateX"]');
    fireEvent.mouseDown(foreground, { clientX: 150 });
    fireEvent.mouseMove(foreground, { clientX: 50 });
    fireEvent.mouseUp(foreground);
    fireEvent.click(within(foreground.parentElement).getByRole('button', { name: '編輯' }));
    const link = screen.getByPlaceholderText('Google Map 連結');
    expect(link.value).toBe('https://maps.google.com/existing');
    expect(link.closest('[data-rfd-draggable-id]').querySelector('select')).toBeNull();
    fireEvent.change(link, { target: { value: '' } });
    fireEvent.click(screen.getByRole('button', { name: '儲存' }));
    await waitFor(() => expect(fetch.mock.calls.some(([url]) => url.endsWith('/api/items/1'))).toBe(true));
    const saved = JSON.parse(fetch.mock.calls.find(([url]) => url.endsWith('/api/items/1'))[1].body);
    expect(saved.map_url).toBe('');
    expect(saved).not.toHaveProperty('category');
  });
  it('CNY 記帳顯示估算來源與支出並以 CNY 送出新增', async () => {
    const trip = { id: 1, title: '測試旅程', start_date: '2026-01-01', end_date: '2026-01-02', role: 'owner' };
    const expense = { id: '1', amount: 100, currency: 'CNY', twd_amount: 495, category: '飲食', day_number: 0, description: '測試', rate_source: 'fallback' };
    fetch.mockImplementation(async (url, options = {}) => {
      if (url.endsWith('/api/auth/csrf')) return reply(200, { csrf_token: 'csrf' });
      if (url.endsWith('/api/auth/refresh')) return reply(200, { access_token: 'valid' });
      if (url.endsWith('/api/trips')) return reply(200, [trip]);
      if (url.includes('/api/expenses?')) return reply(200, [expense]);
      if (url.endsWith('/api/expenses') && options.method === 'POST') return reply(201, {});
      return reply(200, []);
    });
    render(<App />);
    fireEvent.click(await screen.findByText('測試旅程'));
    const share = screen.getByRole('button', { name: '分享' });
    share.focus();
    fireEvent.click(share);
    expect(screen.getByRole('dialog', { name: '分享與成員管理' })).toBeTruthy();
    fireEvent.keyDown(document, { key: 'Escape' });
    expect(screen.queryByRole('dialog')).toBeNull();
    expect(document.activeElement).toBe(share);
    fireEvent.click(screen.getByRole('button', { name: '記帳本' }));
    await screen.findByText('測試');
    expect(screen.getByText(/含估算匯率/)).toBeTruthy();
    expect(screen.queryByText(/旅程預算/)).toBeNull();
    const option = screen.getByRole('option', { name: 'CNY (人民幣)' });
    expect([...document.querySelectorAll('option')].every(item => !/\p{Extended_Pictographic}/u.test(item.textContent) && !item.querySelector('svg'))).toBe(true);
    fireEvent.change(option.closest('select'), { target: { value: 'CNY' } });
    fireEvent.change(screen.getByPlaceholderText('金額 (CNY)'), { target: { value: '20.5' } });
    fireEvent.click(screen.getByRole('button', { name: '＋ 記一筆' }));
    await waitFor(() => expect(fetch.mock.calls.some(([url, options]) => url.endsWith('/api/expenses') && options?.method === 'POST' && options.body.get('currency') === 'CNY')).toBe(true));
  });
  it('支出摘要預設收合，篩選與即時更新保持展開狀態並更新金額', async () => {
    const handlers = {};
    socket.connected = true;
    socket.on.mockImplementation((name, handler) => { handlers[name] = handler; });
    socket.timeout = vi.fn(() => socket);
    socket.emit = vi.fn((name, _data, callback) => { if (name === 'join_trip') callback(null, { ok: true }); });
    const trip = { id: 1, title: '統計旅程', start_date: '2026-01-01', end_date: '2026-01-02', role: 'owner' };
    const entries = [
      { id: 1, amount: 10, currency: 'CNY', twd_amount: 50, category: '飲食', day_number: 1, description: '午餐', rate_source: 'fallback' },
      { id: 2, amount: 200, currency: 'JPY', twd_amount: 40, category: '交通', day_number: 2, description: '車票', rate_source: 'cache' },
    ];
    fetch.mockImplementation(async (url, options = {}) => {
      if (url.endsWith('/api/auth/csrf')) return reply(200, { csrf_token: 'csrf' });
      if (url.endsWith('/api/auth/refresh')) return reply(200, { access_token: 'valid' });
      if (url.endsWith('/api/trips')) return reply(200, [trip]);
      if (url.includes('/api/expenses?')) return reply(200, [...entries]);
      if (url.endsWith('/api/expenses') && options.method === 'POST') return reply(201);
      return reply(200, []);
    });
    render(<App />);
    fireEvent.click(await screen.findByText('統計旅程'));
    fireEvent.click(screen.getByRole('button', { name: '記帳本' }));
    await screen.findByText('午餐');
    const summary = screen.getByRole('button', { name: /旅程總花費/ });
    expect(summary.getAttribute('aria-expanded')).toBe('false');
    expect(summary.textContent).toContain('90 TWD');
    expect(summary.textContent).toContain('含估算匯率');
    expect(summary.textContent).not.toContain('旅程總支出');
    expect(screen.queryByText('原始幣別')).toBeNull();
    fireEvent.click(summary);
    expect(summary.getAttribute('aria-expanded')).toBe('true');
    expect(screen.getByText('10 CNY')).toBeTruthy();
    expect(screen.getByText('200 JPY')).toBeTruthy();
    expect(screen.getByLabelText('消費分類統計').textContent).toContain('飲食');
    expect(screen.queryByText(/匯率來源|快取匯率|即時匯率/)).toBeNull();
    fireEvent.change(screen.getByLabelText('篩選記帳日期'), { target: { value: '2' } });
    expect(summary.getAttribute('aria-expanded')).toBe('true');
    expect(summary.textContent).toContain('40 TWD');
    expect(summary.textContent).toContain('Day 2 花費');
    expect(summary.textContent).not.toContain('旅程總支出');
    expect(screen.getByText('旅程總支出 ≈ 90 TWD（含估算匯率）')).toBeTruthy();
    expect(screen.queryByText('10 CNY')).toBeNull();
    entries[1] = { ...entries[1], amount: 300, twd_amount: 60 };
    await waitFor(() => expect(handlers.expenses_updated).toBeTypeOf('function'));
    act(() => handlers.expenses_updated());
    await waitFor(() => expect(summary.textContent).toContain('60 TWD'));
    expect(summary.getAttribute('aria-expanded')).toBe('true');
    expect(screen.getByText('旅程總支出 ≈ 110 TWD（含估算匯率）')).toBeTruthy();
    fireEvent.change(screen.getByPlaceholderText('金額 (JPY)'), { target: { value: '10' } });
    fireEvent.click(screen.getByRole('button', { name: '＋ 記一筆' }));
    await waitFor(() => expect(fetch.mock.calls.some(([url, options]) => url.endsWith('/api/expenses') && options?.method === 'POST')).toBe(true));
    expect(summary.getAttribute('aria-expanded')).toBe('true');
    fireEvent.click(summary);
    expect(summary.getAttribute('aria-expanded')).toBe('false');
    expect(screen.queryByText('原始幣別')).toBeNull();
    expect(summary.textContent).toBe('Day 2 花費≈ 60 TWD');
    expect(screen.getByText('車票').closest('.expense-row').querySelector('.expense-meta')).toBeNull();
  });
  it('記帳列表以圖示標示類別，詳情保留完整名稱', async () => {
    const title = '東京迪士尼樂園一日門票與快速通關套票'.repeat(4);
    const trip = { id: 1, title: '東京旅程', start_date: '2026-01-01', end_date: '2026-01-02', role: 'owner' };
    const expense = { id: 1, amount: 12000, currency: 'JPY', twd_amount: 2600, category: '其他', day_number: 0, description: title };
    fetch.mockImplementation(async url => {
      if (url.endsWith('/api/auth/csrf')) return reply(200, { csrf_token: 'csrf' });
      if (url.endsWith('/api/auth/refresh')) return reply(200, { access_token: 'valid' });
      if (url.endsWith('/api/trips')) return reply(200, [trip]);
      if (url.includes('/api/expenses?')) return reply(200, [expense, { ...expense, id: 2, category: '交通', description: '' }]);
      return reply(200, []);
    });
    render(<App />);
    fireEvent.click(await screen.findByText(trip.title));
    fireEvent.click(screen.getByRole('button', { name: '記帳本' }));
    const row = (await screen.findByText(title)).closest('button');
    const icon = within(row).getByRole('img', { name: '其他' });
    expect(icon.querySelector('.lucide-ellipsis')).toBeTruthy();
    expect(row.textContent).not.toContain('其他');
    expect(row.querySelector('.expense-meta')).toBeNull();
    const unnamed = screen.getByText('未命名記帳').closest('button');
    expect(within(unnamed).getByRole('img', { name: '交通' })).toBeTruthy();
    expect(unnamed.textContent).not.toContain('交通');
    const filter = screen.getByLabelText('篩選記帳日期');
    fireEvent.change(filter, { target: { value: '0' } });
    expect(screen.getByRole('button', { name: /事前預約花費/ }).textContent).toBe('事前預約花費≈ 5,200 TWD');
    expect(row.querySelector('.expense-meta')).toBeNull();
    expect(row.textContent).not.toContain('事前預約');
    expect(document.querySelector('.mobile-toolbar')).toBeNull();
    expect(document.querySelector('.expense-toolbar .add-fab')).toBeNull();
    fireEvent.click(row);
    const detail = screen.getByRole('dialog', { name: '收據詳情' });
    expect(within(detail).getByText(title)).toBeTruthy();
    expect(detail.textContent).toContain('其他');
  });
  it('320px 行程日期與大額花費可以換行，水平裁切只套用於記帳頁', async () => {
    vi.stubGlobal('matchMedia', query => ({ matches: query === '(max-width: 768px)' }));
    const trip = { id: 1, title: '窄螢幕旅程', start_date: '2026-01-01', end_date: '2026-01-02', role: 'owner' };
    fetch.mockImplementation(async url => {
      if (url.endsWith('/api/auth/csrf')) return reply(200, { csrf_token: 'csrf' });
      if (url.endsWith('/api/auth/refresh')) return reply(200, { access_token: 'valid' });
      if (url.endsWith('/api/trips')) return reply(200, [trip]);
      if (url.includes('/api/expenses?')) return reply(200, [
        { id: 1, amount: 1000000000, currency: 'TWD', twd_amount: 1000000000, category: '住宿', day_number: 1, description: '住宿費' },
      ]);
      return reply(200, []);
    });
    // jsdom 不會套用媒體查詢，直接比對窄螢幕規則與各分頁的實際 DOM。
    const styles = new CSSStyleSheet();
    styles.replaceSync(readFileSync('src/App.css', 'utf8'));
    const narrow = [...styles.cssRules].find(rule => rule.conditionText === '(max-width: 360px)');
    const clipped = [...narrow.cssRules].filter(rule => rule.style?.getPropertyValue('overflow-x') === 'clip');
    const clipsTrip = () => clipped.some(rule => document.querySelector('.trip-view').matches(rule.selectorText));
    render(<App />);
    fireEvent.click(await screen.findByText(trip.title));
    const total = await screen.findByRole('button', { name: /1,000,000,000 TWD/ });
    const header = total.closest('.day-section-header');
    const date = within(header).getByText('Day 1 (1/1)');
    const property = (element, name) => [...styles.cssRules]
      .filter(rule => rule.style?.getPropertyValue(name) && element.matches(rule.selectorText))
      .at(-1)?.style.getPropertyValue(name);
    expect(property(header, 'flex-wrap')).toBe('wrap');
    for (const element of [date, total]) {
      expect(property(element, 'max-width')).toBe('100%');
      expect(property(element, 'overflow-wrap')).toBe('anywhere');
      expect(property(element, 'white-space')).not.toBe('nowrap');
    }
    expect(clipsTrip()).toBe(false);
    fireEvent.click(total);
    expect(clipsTrip()).toBe(true);
    expect(screen.getByRole('button', { name: /Day 1 花費/ })).toBeTruthy();
    fireEvent.click(screen.getByRole('button', { name: '購物' }));
    expect(clipsTrip()).toBe(false);
    fireEvent.click(screen.getByRole('button', { name: '行程' }));
    expect(clipsTrip()).toBe(false);
  });
  it('手機底部花費統計及切換分頁都保留記帳列表捲動位置', async () => {
    vi.stubGlobal('matchMedia', query => ({ matches: query === '(max-width: 768px)' }));
    const trip = { id: 1, title: '記帳旅程', start_date: '2026-01-01', end_date: '2026-01-02', role: 'owner' };
    fetch.mockImplementation(async url => {
      if (url.endsWith('/api/auth/csrf')) return reply(200, { csrf_token: 'csrf' });
      if (url.endsWith('/api/auth/refresh')) return reply(200, { access_token: 'valid' });
      if (url.endsWith('/api/trips')) return reply(200, [trip]);
      if (url.includes('/api/expenses?')) return reply(200, [
        { id: 1, amount: 100, currency: 'CNY', twd_amount: 495, rate_source: 'fallback', category: '飲食', day_number: 1, description: '午餐' },
        { id: 2, amount: 10, currency: 'USD', twd_amount: 320, rate_source: 'cache', category: '飲食', day_number: 2, description: '晚餐' },
      ]);
      return reply(200, []);
    });
    render(<App />);
    fireEvent.click(await screen.findByText(trip.title));
    const tabs = within(screen.getByRole('navigation', { name: '行程頁面導覽' }));
    fireEvent.click(tabs.getByRole('button', { name: '記帳' }));
    const list = (await screen.findByText('午餐')).closest('ul');
    list.scrollTop = 560;
    const summary = screen.getByRole('button', { name: /旅程總花費/ });
    expect(summary.closest('.mobile-toolbar')).toBe(screen.getByRole('button', { name: '新增記帳' }).closest('.mobile-toolbar'));
    expect(summary.textContent).toBe('旅程總花費≈ 815 TWD');
    expect(summary.querySelector('.lucide-chevron-up')).toBeTruthy();
    expect(document.querySelector('.expense-summary')).toBeNull();
    summary.focus();
    fireEvent.click(summary);
    const sheet = screen.getByRole('dialog', { name: '旅程總花費' });
    expect(sheet.textContent).toContain('含估算匯率');
    expect(sheet.textContent).toContain('100 CNY');
    const categories = within(sheet).getByLabelText('消費分類統計');
    expect(categories.textContent).toContain('飲食');
    expect(categories.querySelector('.expense-category-twd').textContent).toBe('≈ 815 TWD');
    expect(categories.querySelector('.expense-category-original').textContent).toBe('100 CNY、10 USD');
    const currencies = within(sheet).getByText('原幣金額').parentElement;
    expect(categories.nextElementSibling).toBe(currencies);
    expect([...currencies.querySelectorAll('.expense-summary-currency')].map(row =>
      [...row.children].map(item => item.textContent)
    )).toEqual([['CNY', '100'], ['USD', '10']]);
    expect(screen.queryByRole('dialog', { name: '新增記帳' })).toBeNull();
    fireEvent.keyDown(sheet, { key: 'Escape' });
    expect(screen.queryByRole('dialog')).toBeNull();
    expect(document.activeElement).toBe(summary);
    expect(list.scrollTop).toBe(560);
    fireEvent.click(summary);
    fireEvent.click(screen.getByRole('button', { name: '關閉花費統計' }));
    expect(list.scrollTop).toBe(560);
    fireEvent.click(tabs.getByRole('button', { name: '購物' }));
    const shopping = document.querySelector('.shopping-page');
    shopping.style.overflowY = 'auto';
    shopping.scrollTop = 120;
    fireEvent.click(tabs.getByRole('button', { name: '記帳' }));
    const restored = screen.getByText('午餐').closest('ul');
    // jsdom 未套用手機媒體查詢，直接模擬列表的捲動樣式。
    restored.style.overflowY = 'auto';
    await waitFor(() => expect(restored.scrollTop).toBe(560));
    fireEvent.click(tabs.getByRole('button', { name: '購物' }));
    shopping.scrollTop = 0;
    await waitFor(() => expect(shopping.scrollTop).toBe(120));
  });
  it('各旅程預設顯示所有天數，手動篩選與新增日期互不干擾', async () => {
    const handlers = {};
    socket.connected = true;
    socket.on.mockImplementation((name, handler) => { handlers[name] = handler; });
    socket.timeout = vi.fn(() => socket);
    socket.emit = vi.fn((name, _data, callback) => { if (name === 'join_trip') callback(null, { ok: true }); });
    const trips = [1, 2].map(id => ({ id, title: `行程${id}`, start_date: '2026-01-01', end_date: '2026-01-02', role: 'owner' }));
    const expenses = [1, 2].map(day => ({ id: String(day), amount: day, currency: 'TWD', twd_amount: day, category: '飲食', day_number: day, description: `消費${day}`, rate_source: 'identity' }));
    fetch.mockImplementation(async (url, options = {}) => {
      if (url.endsWith('/api/auth/csrf')) return reply(200, { csrf_token: 'csrf' });
      if (url.endsWith('/api/auth/refresh')) return reply(200, { access_token: 'valid' });
      if (url.endsWith('/api/trips')) return reply(200, trips);
      if (url.includes('/api/expenses?')) return reply(200, expenses);
      if (url.endsWith('/api/expenses') && options.method === 'POST') return reply(201, {});
      return reply(200, []);
    });
    render(<App />);
    fireEvent.click(await screen.findByText('行程1'));
    fireEvent.click(screen.getByRole('button', { name: '記帳本' }));
    const filter = screen.getByLabelText('篩選記帳日期');
    expect(filter.value).toBe('-1');
    expect(await screen.findByText('消費1')).toBeTruthy();
    expect(screen.getByText('消費2')).toBeTruthy();
    fireEvent.change(filter, { target: { value: '2' } });
    expect(screen.queryByText('消費1')).toBeNull();
    expect(screen.getByLabelText('新增記帳日期').value).toBe('2');
    fireEvent.change(screen.getByPlaceholderText('金額 (JPY)'), { target: { value: '10' } });
    fireEvent.click(screen.getByRole('button', { name: '＋ 記一筆' }));
    await waitFor(() => expect(fetch.mock.calls.some(([url, options]) => url.endsWith('/api/expenses') && options?.method === 'POST' && options.body.get('day_number') === '2')).toBe(true));
    expect(filter.value).toBe('2');
    await waitFor(() => expect(handlers.expenses_updated).toBeTypeOf('function'));
    const readsBefore = fetch.mock.calls.filter(([url]) => url.includes('/api/expenses?')).length;
    act(() => handlers.expenses_updated());
    await waitFor(() => expect(fetch.mock.calls.filter(([url]) => url.includes('/api/expenses?')).length).toBeGreaterThan(readsBefore));
    expect(filter.value).toBe('2');
    const row = screen.getByText('消費2').closest('li');
    const openExpenseActions = () => {
      const foreground = row.querySelector('button[aria-label="編輯"]').parentElement.nextElementSibling;
      fireEvent.mouseDown(foreground, { clientX: 150 });
      fireEvent.mouseMove(foreground, { clientX: 50 });
      fireEvent.mouseUp(foreground);
    };
    openExpenseActions();
    fireEvent.click(within(row).getByRole('button', { name: '編輯' }));
    fireEvent.click(within(row).getByRole('button', { name: '儲存' }));
    await waitFor(() => expect(fetch.mock.calls.some(([url, options]) => url.endsWith('/api/expenses/2') && options?.method === 'PUT')).toBe(true));
    expect(filter.value).toBe('2');
    vi.spyOn(window, 'confirm').mockReturnValue(true);
    await waitFor(() => expect(row.querySelector('button[aria-label="刪除"]')).toBeTruthy());
    openExpenseActions();
    fireEvent.click(within(row).getByRole('button', { name: '刪除' }));
    await waitFor(() => expect(fetch.mock.calls.some(([url, options]) => url.endsWith('/api/expenses/2') && options?.method === 'DELETE')).toBe(true));
    expect(filter.value).toBe('2');
    vi.restoreAllMocks();
    fireEvent.click(screen.getByRole('button', { name: '大廳' }));
    fireEvent.click(await screen.findByText('行程2'));
    fireEvent.click(screen.getByRole('button', { name: '記帳本' }));
    expect(screen.getByLabelText('篩選記帳日期').value).toBe('-1');
  });
});

// @vitest-environment jsdom
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react'
import App from './App'
import TranslationPage from './TranslationPage'
import { authClient } from './authClient'
import { compressPhoto, validTranslation } from './translationUtils'

vi.mock('socket.io-client', () => ({
  io: () => ({ on() {}, off() {}, disconnect() {}, connect() {}, io: { on() {}, off() {} } }),
}))

const reply = (status, data) => ({ status, ok: status === 200, json: async () => data })
const success = {
  id: 'abc', schema_version: 1, type: 'product', target_language: 'zh-TW', status: 'partial',
  warnings: ['部分模糊'], full_translation: [{ original: '<script>注入</script>', translation: '茶葉', image_index: 0 }],
  result: { translated_name: '抹茶', original_name: 'Matcha', warnings: ['小心燙口'], ingredients: ['茶'],
    allergens: [], nutrition: [], directions: [], ai_notes: ['帶有茶香'] },
}
const menu = {
  ...success, status: 'complete', type: 'menu', warnings: [], exchange_rates: { JPY: { rate: 0.22, source: 'cache' } },
  result: { sections: [{ translated_name: '主食', original_name: 'Food', items: [{
    translated_name: '蕎麥麵', original_name: 'そば', currency: 'JPY', price_text: '¥800', price_amount: '800',
    declared_allergens: ['蕎麥'], possible_allergens: ['蛋'], possible_ingredients: [], declared_ingredients: [], notes: [],
    options: [{ original_name: '大', translated_name: '大份', currency: 'JPY', price_text: '900–950', price_amount: null }],
  }] }] },
}
const image = () => new File(['image'], 'test.jpg', { type: 'image/jpeg' })
const click = name => fireEvent.click(screen.getByRole('button', { name }))
const pick = (n = 1, label = '從相簿選取') =>
  fireEvent.change(screen.getByLabelText(label), { target: { files: Array.from({ length: n }, image) } })
const opened = () => click(/旅行翻譯/)
const translate = vi.fn()
const draw = vi.fn()
const encode = vi.fn()
const refresh = vi.fn()

async function start(trips = []) {
  window.fetch.mockImplementation(async (url, options) => {
    if (url.endsWith('/csrf')) return reply(200, { csrf_token: 'csrf' })
    if (url.endsWith('/refresh')) return refresh()
    if (url.endsWith('/translate')) return translate(options)
    if (url.endsWith('/trips')) return reply(200, trips)
    return reply(200, [])
  })
  render(<App />)
  await screen.findByText(trips.length ? trips[0].title : '目前沒有旅程。')
  opened()
}

beforeEach(() => {
  let id = 0
  vi.stubGlobal('fetch', vi.fn())
  vi.stubGlobal('Image', class {
    naturalWidth = 4000
    naturalHeight = 2000
    decode() { return Promise.resolve() }
    removeAttribute() {}
  })
  URL.createObjectURL = vi.fn(() => 'blob:' + ++id)
  URL.revokeObjectURL = vi.fn()
  HTMLDialogElement.prototype.showModal = function () { this.open = true }
  HTMLDialogElement.prototype.close = function () { this.open = false }
  vi.spyOn(HTMLCanvasElement.prototype, 'getContext').mockReturnValue({ drawImage: draw, fillRect: vi.fn() })
  vi.spyOn(HTMLCanvasElement.prototype, 'toBlob').mockImplementation(encode)
  encode.mockReset().mockImplementation(cb => cb(new Blob(['test'], { type: 'image/jpeg' })))
  draw.mockClear()
  translate.mockReset().mockResolvedValue(reply(200, success))
  refresh.mockReset().mockResolvedValue(reply(200, { access_token: 'valid' }))
  vi.spyOn(window, 'confirm').mockReturnValue(true)
})
afterEach(() => {
  cleanup()
  vi.restoreAllMocks()
  vi.unstubAllGlobals()
  delete navigator.clipboard
  delete document.execCommand
})

function showCopyButton(clipboard, execCommand) {
  Object.defineProperty(navigator, 'clipboard', { configurable: true, value: clipboard })
  document.execCommand = execCommand
  const data = {
    ...menu,
    full_translation: [
      { image_index: 0, original: 'そば', translation: '蕎麥麵 ¥800' },
      { image_index: 1, original: '大', translation: '大份\n含稅' },
    ],
  }
  render(<TranslationPage session={{ mode: 'menu', photos: [], data }} />)
  return screen.getByRole('button', { name: '複製譯文' })
}

it('等 Clipboard API 確認寫入才顯示成功，完整保留換行和照片順序', async () => {
  let resolveWrite
  const writeText = vi.fn(() => new Promise(resolve => { resolveWrite = resolve }))
  const fallback = vi.fn()
  const button = showCopyButton({ writeText }, fallback)
  fireEvent.click(button)
  expect(writeText).toHaveBeenCalledExactlyOnceWith('そば\n蕎麥麵 ¥800\n大\n大份\n含稅')
  expect(screen.queryByText('已複製譯文')).toBeNull()
  await act(async () => resolveWrite())
  expect(screen.getByText('已複製譯文')).toBeTruthy()
  expect(fallback).not.toHaveBeenCalled()
})

it.each(['不可用', '拒絕權限', '同步拋錯'])('Clipboard API %s 時一鍵複製並清除暫存文字框', async reason => {
  const writeText = vi.fn(() => {
    if (reason === '同步拋錯') throw new Error()
    return Promise.reject(new DOMException('Denied', 'NotAllowedError'))
  })
  const fallback = vi.fn(() => {
    const field = document.activeElement
    expect(field.readOnly).toBe(true)
    expect(field.value).toBe('そば\n蕎麥麵 ¥800\n大\n大份\n含稅')
    expect([field.selectionStart, field.selectionEnd]).toEqual([0, field.value.length])
    return true
  })
  const button = showCopyButton(reason === '不可用' ? undefined : { writeText }, fallback)
  button.focus()
  fireEvent.click(button)
  await screen.findByText('已複製譯文')
  expect(fallback).toHaveBeenCalledExactlyOnceWith('copy')
  expect(document.querySelector('textarea')).toBeNull()
  expect(document.activeElement).toBe(button)
  expect(screen.getByText('完整原文與譯文').parentNode.open).toBe(false)
})

it.each(['拒絕', '拋錯', '不支援'])('相容複製%s時清除上一次成功提示', async reason => {
  const writeText = vi.fn().mockResolvedValueOnce(undefined).mockRejectedValue(new Error())
  const fallback = reason === '不支援' ? undefined : () => {
    if (reason === '拋錯') throw new Error()
    return false
  }
  const button = showCopyButton({ writeText }, fallback)
  fireEvent.click(button)
  await screen.findByText('已複製譯文')
  fireEvent.click(button)
  await screen.findByText(/複製失敗/)
  expect(screen.queryByText('已複製譯文')).toBeNull()
  expect(document.querySelector('textarea')).toBeNull()
})

it.each(['logout', 'login', 'clear'])('延遲拒絕在 %s 後不得觸發相容複製', async event => {
  const pending = Promise.withResolvers()
  const fallback = vi.fn(() => true)
  Object.defineProperty(navigator, 'clipboard', { configurable: true, value: { writeText: () => pending.promise } })
  document.execCommand = fallback
  await start()
  pick()
  click('開始翻譯')
  await screen.findByText('抹茶')
  click('複製譯文')
  if (event === 'clear') click('新翻譯')
  else {
    await act(async () => {
      window.dispatchEvent(new StorageEvent('storage', {
        key: 'travel_auth_event', newValue: JSON.stringify({ type: event }),
      }))
    })
  }
  expect(screen.queryByText('抹茶')).toBeNull()
  await act(async () => pending.reject(new DOMException('Denied', 'NotAllowedError')))
  expect(fallback).not.toHaveBeenCalled()
  expect(document.querySelector('textarea')).toBeNull()
})

it('沒有旅程也可拍照、替換、移動、放大及刪除，主動開始才按順序送出', async () => {
  await start()
  expect(screen.getByLabelText('拍照').getAttribute('capture')).toBe('environment')
  pick(1, '拍照')
  pick(2)
  click('放大照片 2')
  click('放大')
  expect(screen.getByAltText('翻譯原圖').getAttribute('src')).toBe('blob:2')
  click('關閉')
  pick(1, '替換照片 2')
  click('上移照片 2')
  click('刪除照片 3')
  expect(URL.revokeObjectURL.mock.calls).toEqual([['blob:2'], ['blob:3']])
  expect(translate).not.toHaveBeenCalled()
  click('開始翻譯')
  await screen.findByText('部分辨識成功')
  expect(draw.mock.calls.map(([img]) => img.src)).toEqual(['blob:4', 'blob:1'])
  const options = translate.mock.calls[0][0]
  expect(options.headers.has('Authorization')).toBe(true)
  expect(options.body.get('mode')).toBe('product')
  expect(options.body.getAll('images')).toHaveLength(2)
  expect(screen.getByText('小心燙口')).toBeTruthy()
  expect(screen.queryByText('營養標示')).toBeNull()
  expect(screen.getByText('AI 補充解讀')).toBeTruthy()
  for (const storage of [localStorage, sessionStorage]) {
    expect(JSON.stringify(storage)).not.toMatch(/blob:|抹茶|Matcha/)
  }
  fireEvent.click(screen.getByText('完整原文與譯文'))
  expect(screen.getByText('<script>注入</script>').tagName).toBe('P')
  const writeText = vi.fn()
  Object.defineProperty(navigator, 'clipboard', { configurable: true, value: { writeText } })
  click('複製譯文')
  await screen.findByText('已複製譯文')
  expect(writeText).toHaveBeenCalledWith('茶葉')
  window.confirm.mockReturnValueOnce(false)
  click('新翻譯')
  expect(screen.getByText('抹茶')).toBeTruthy()
  pick(1, '拍照')
  expect(screen.queryByText('抹茶')).toBeNull()
  click('開始翻譯')
  await screen.findByText('抹茶')
  click('新翻譯')
  expect(screen.queryByText('抹茶')).toBeNull()
  expect(URL.revokeObjectURL).toHaveBeenCalledTimes(5)
})

it('圖片數量與 HEIC 提示，模式錯誤經確認才重新送出，保留原價及過敏原來源', async () => {
  await start()
  pick(4)
  expect(screen.getByRole('alert').textContent).toContain('最多 3 張')
  fireEvent.change(screen.getByLabelText('從相簿選取'), { target: {
    files: [new File(['photo'], 'test.heic', { type: 'image/heic' })],
  } })
  expect(screen.getByRole('alert').textContent).toContain('HEIC')
  pick()
  translate.mockResolvedValueOnce(reply(422, { error: '請切換', code: 'wrong_mode', suggested_mode: 'menu' }))
    .mockResolvedValueOnce(reply(200, menu))
  click('開始翻譯')
  fireEvent.click(await screen.findByText('切換為菜單'))
  expect(translate).toHaveBeenCalledTimes(1)
  click('開始翻譯')
  await screen.findByText('蕎麥麵')
  expect(translate.mock.calls[1][0].body.get('mode')).toBe('menu')
  expect(screen.getByText(/¥800/)).toBeTruthy()
  expect(screen.getByText(/900–950/)).toBeTruthy()
  expect(screen.getAllByText('約 NT$176')).toHaveLength(1)
  expect(screen.getByText('AI 推測過敏原').parentNode.textContent).toContain('蛋')
  expect(screen.getByText('標示過敏原').parentNode.textContent).toContain('蕎麥')
})

it.each([['live', 0], ['cache', 0], ['stale_cache', 1], ['fallback', 1]])('菜單 %s 匯率只在結果區提示估算風險', async (source, notices) => {
  await start()
  click('菜單')
  pick()
  const section = menu.result.sections[0]
  const dish = section.items[0]
  const items = [dish, { ...dish, currency: 'USD', price_text: '$2', price_amount: '2', options: [] }]
  translate.mockResolvedValueOnce(reply(200, {
    ...menu, result: { sections: [{ ...section, items }] },
    exchange_rates: { JPY: { rate: 0.22123, source }, USD: { rate: 32.5, source } },
  }))
  click('開始翻譯')
  await screen.findByText('約 NT$176.98')
  expect(screen.getByText('約 NT$65')).toBeTruthy()
  expect(screen.getByText(/\$2 USD/)).toBeTruthy()
  expect(screen.queryByText(/即時|快取|備用/)).toBeNull()
  expect(screen.queryAllByText(/估算匯率/)).toHaveLength(notices)
})

it.each(['菜色及標示', '只有附註'])('菜單%s的文字對照和複製沿用同一份譯文', async type => {
  await start()
  click('菜單')
  pick()
  const writeText = vi.fn().mockResolvedValue(undefined)
  Object.defineProperty(navigator, 'clipboard', { configurable: true, value: { writeText } })
  const hasDish = type === '菜色及標示'
  const lines = hasDish
    ? [['麺', '麵類'], ['そば ¥800', '蕎麥麵 ¥800'], ['そば粉', '標示食材：蕎麥粉'], ['卵', '標示過敏原：蛋'], ['冷のみ', '備註：只供冷食']]
    : [['税別', '未稅']]
  const item = { ...menu.result.sections[0].items[0], declared_ingredients: ['蕎麥粉'],
    declared_allergens: ['蛋'], notes: ['只供冷食'], possible_allergens: [], options: [] }
  const sections = hasDish ? [{ original_name: '麺', translated_name: '麵類', items: [item] }] : []
  translate.mockResolvedValueOnce(reply(200, {
    ...menu, status: 'partial', warnings: ['部分內容無法確認'], result: { sections },
    full_translation: lines.map(([original, translation]) => ({ original, translation, image_index: 0 })),
  }))
  click('開始翻譯')
  await screen.findByText('部分辨識成功')
  expect(screen.queryByText('菜名不清')).toBeNull()
  expect(document.querySelectorAll('.tr-dish')).toHaveLength(hasDish ? 1 : 0)
  click('複製譯文')
  await screen.findByText('已複製譯文')
  expect(writeText).toHaveBeenCalledExactlyOnceWith(lines.flat().join('\n'))
  fireEvent.click(screen.getByText('完整原文與譯文'))
  expect(Array.from(document.querySelectorAll('.tr-line p'), p => p.textContent)).toEqual(lines.flat())
})

it('空白對照不能當成只有附註的部分成功菜單', () => {
  const data = { ...menu, status: 'partial', result: { sections: [] },
    full_translation: [{ original: ' ', translation: '', image_index: 0 }] }
  expect(validTranslation(data, 'menu', 1)).toBe(false)
})

it('翻譯中來回大廳與行程，不重複提交或遺失結果', async () => {
  const pending = Promise.withResolvers()
  translate.mockReturnValueOnce(pending.promise)
  await start([{ id: 1, title: '京都', role: 'owner', start_date: '2026-01-01', end_date: '2026-01-02' }])
  pick()
  click('開始翻譯')
  expect(screen.getByRole('button', { name: '翻譯中…' }).disabled).toBe(true)
  click('返回旅遊大廳')
  fireEvent.click(screen.getByText('京都'))
  click('大廳')
  opened()
  expect(screen.getByText('翻譯中…')).toBeTruthy()
  click('返回旅遊大廳')
  pending.resolve(reply(200, success))
  await screen.findByText('查看結果')
  opened()
  expect(screen.getByText('抹茶')).toBeTruthy()
  expect(translate).toHaveBeenCalledTimes(1)
})

it.each([400, 413, 422, 429, 503, 504, 200, 0])('失敗 %i 可保留照片手動重試', async status => {
  await start()
  pick()
  if (status) translate.mockResolvedValueOnce(reply(status, {}))
  else translate.mockRejectedValueOnce(new TypeError())
  click('開始翻譯')
  await screen.findByRole('alert')
  expect(screen.getByLabelText('放大照片 1')).toBeTruthy()
  click('重試')
  await screen.findByText('抹茶')
  expect(translate).toHaveBeenCalledTimes(2)
})

it.each(['logout', 'login', 'invalid'])('工作階段 %s 撤銷網址且忽略延遲回應', async event => {
  const pending = Promise.withResolvers()
  translate.mockReturnValueOnce(pending.promise)
  await start()
  pick()
  click('開始翻譯')
  await waitFor(() => expect(translate).toHaveBeenCalledTimes(1))
  await act(async () => {
    if (event === 'invalid') {
      refresh.mockResolvedValueOnce(reply(401, {}))
      await authClient.refresh()
    } else {
      window.dispatchEvent(new StorageEvent('storage', { key: 'travel_auth_event', newValue: JSON.stringify({ type: event }) }))
    }
  })
  expect(translate.mock.calls[0][0].signal.aborted).toBe(true)
  expect(URL.revokeObjectURL).toHaveBeenCalledWith('blob:1')
  await act(async () => pending.resolve(reply(200, success)))
  if (event === 'login') {
    await screen.findByText('目前沒有旅程。')
    opened()
    expect(screen.queryByLabelText('放大照片 1')).toBeNull()
  }
  expect(screen.queryByText('抹茶')).toBeNull()
})

it('401 後等待共用更新逾時，保留照片和手動重試，其他呼叫者仍可完成更新', async () => {
  await start()
  pick()
  const pending = Promise.withResolvers()
  refresh.mockReturnValueOnce(pending.promise)
  translate.mockResolvedValueOnce(reply(401, {}))
  vi.useFakeTimers()
  try {
    await act(async () => {
      click('開始翻譯')
      await vi.advanceTimersByTimeAsync(0)
    })
    expect(refresh).toHaveBeenCalledTimes(2)
    const shared = authClient.refresh()
    await act(async () => vi.advanceTimersByTimeAsync(60000))
    expect(screen.getByRole('alert').textContent).toContain('逾時')
    expect(screen.getByLabelText('放大照片 1')).toBeTruthy()
    expect(screen.getByRole('button', { name: '重試' }).disabled).toBe(false)
    expect(translate).toHaveBeenCalledTimes(1)
    await act(async () => pending.resolve(reply(200, { access_token: 'renewed' })))
    expect(await shared).toBe('renewed')
    expect(translate).toHaveBeenCalledTimes(1)
    await act(async () => click('重試'))
    expect(screen.getByText('抹茶')).toBeTruthy()
  } finally {
    await act(async () => pending.resolve(reply(200, { access_token: 'renewed' })))
    vi.useRealTimers()
  }
})

it('401 更新憑證後不自動重送，403 清除照片', async () => {
  await start()
  translate.mockResolvedValueOnce(reply(401, {})).mockResolvedValueOnce(reply(403, {}))
  pick()
  click('開始翻譯')
  await screen.findByText(/登入狀態已更新/)
  expect(translate).toHaveBeenCalledTimes(1)
  click('重試')
  await screen.findByText(/請重新登入/)
  expect(URL.revokeObjectURL).toHaveBeenCalledWith('blob:1')
})

it('同一工作階段更新憑證保留結果，切換工作階段立即清除', async () => {
  const token = sid => reply(200, { access_token: 'test.' + btoa(JSON.stringify({ sid })) + '.test' })
  refresh.mockResolvedValue(token('first'))
  await start()
  pick()
  click('開始翻譯')
  await screen.findByText('抹茶')
  await act(async () => { await authClient.refresh() })
  expect(screen.getByText('抹茶')).toBeTruthy()
  refresh.mockResolvedValue(token('second'))
  await act(async () => { await authClient.refresh() })
  expect(screen.queryByText('抹茶')).toBeNull()
  expect(URL.revokeObjectURL).toHaveBeenCalledWith('blob:1')
})

it('保持比例，小圖不放大，超出預算時自動降低尺寸及品質', async () => {
  encode.mockImplementationOnce(cb => cb({ size: 4 * 1024 ** 2 }))
  const { signal } = new AbortController()
  await compressPhoto('blob:1', signal)
  expect(draw.mock.calls.map(args => args.slice(3))).toEqual([[2048, 1024], [1800, 900]])
  expect(encode.mock.calls.map(args => args[2])).toEqual([0.88, 0.82])
  vi.stubGlobal('Image', class extends Image { naturalWidth = 200; naturalHeight = 300 })
  await compressPhoto('blob:2', signal)
  expect(draw.mock.lastCall.slice(3)).toEqual([200, 300])
})

it('直排菜單小圖保留原尺寸及無損 PNG，依序送出', async () => {
  vi.stubGlobal('Image', class extends Image { naturalWidth = 1000; naturalHeight = 666 })
  encode.mockImplementation((cb, type) => cb(new Blob(['menu'], { type })))
  await start()
  click('菜單')
  pick(2)
  translate.mockResolvedValue(reply(200, menu))
  click('開始翻譯')
  await screen.findByText('蕎麥麵')
  expect(draw.mock.calls.map(args => args.slice(3))).toEqual([[1000, 666], [1000, 666]])
  expect(translate).toHaveBeenCalledTimes(1)
  const files = translate.mock.calls[0][0].body.getAll('images')
  expect(files.map(file => [file.name, file.type])).toEqual([
    ['photo.png', 'image/png'], ['photo.png', 'image/png'],
  ])
})

it('菜單超出預算時維持長寬比並改用高品質 JPEG', async () => {
  const { signal } = new AbortController()
  encode.mockImplementationOnce(cb => cb({ size: 4 * 1024 ** 2 }))
  await compressPhoto('blob:1', signal, 'menu')
  expect(draw.mock.calls.map(args => args.slice(3))).toEqual([[2400, 1200], [2048, 1024]])
  expect(encode.mock.calls.map(args => args[2])).toEqual([0.95, 0.92])
  vi.stubGlobal('Image', class extends Image { naturalWidth = 1000; naturalHeight = 666 })
  encode.mockImplementationOnce(cb => cb({ size: 4 * 1024 ** 2 }))
  await compressPhoto('blob:2', signal, 'menu')
  expect(encode.mock.calls.slice(-2).map(args => args[1])).toEqual(['image/png', 'image/jpeg'])
  expect(draw.mock.lastCall.slice(3)).toEqual([1000, 666])
})

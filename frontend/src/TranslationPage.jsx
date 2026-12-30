import { useEffect, useLayoutEffect, useRef, useState } from 'react'
import {
  ArrowLeft, ArrowUp, ArrowDown, Camera, Copy, ImagePlus, Languages, LoaderCircle,
  RefreshCw, ShoppingBag, Trash2, Utensils, X, ZoomIn, ZoomOut,
} from 'lucide-react'
import './TranslationPage.css'

const modes = { product: '商品', menu: '菜單' }

function PhotoPicker({ label, children, camera, multiple, disabled, onPick }) {
  return <label className="tr-picker">
    {children}
    <input type="file" className="visually-hidden-file" aria-label={label} disabled={disabled}
      accept={camera ? 'image/*' : 'image/jpeg,image/png,image/webp'} multiple={multiple}
      capture={camera ? 'environment' : undefined} onChange={event => {
        const files = Array.from(event.target.files)
        event.target.value = ''
        onPick(files)
      }} />
  </label>
}

function Viewer({ url, close }) {
  const dialog = useRef(null)
  const [zoom, setZoom] = useState(false)
  useEffect(() => {
    const node = dialog.current
    node.showModal()
    return () => node.close()
  }, [])
  return <dialog className="tr-viewer" ref={dialog} aria-label="檢視原圖" onCancel={close}>
    <div className="tr-row">
      <button onClick={() => setZoom(!zoom)}>{zoom ? <ZoomOut /> : <ZoomIn />}{zoom ? '縮小' : '放大'}</button>
      <button onClick={close}><X />關閉</button>
    </div>
    <div><img className={zoom ? 'zoom' : ''} src={url} alt="翻譯原圖" /></div>
  </dialog>
}

function Photos({ session }) {
  const { photos, busy, move, select, mode } = session
  const [view, setView] = useState(null)
  return <>
    <div className="tr-row tr-hint">
      <span>同一{mode === 'menu' ? '份菜單' : '件商品'}，依閱讀順序加入</span>
      <strong>{photos.length} / 3</strong>
    </div>
    {photos.map((url, i) => <div key={url} className="tr-photo">
      <button onClick={() => setView(url)} aria-label={'放大照片 ' + (i + 1)}>
        <img alt="" src={url} /><ZoomIn aria-hidden="true" />
      </button>
      <strong>{i + 1}</strong>
      {photos.length > 1 && <>
        <button aria-label={'上移照片 ' + (i + 1)} disabled={busy || i === 0} onClick={() => move(i, -1)}><ArrowUp /></button>
        <button aria-label={'下移照片 ' + (i + 1)} disabled={busy || i === photos.length - 1} onClick={() => move(i, 1)}><ArrowDown /></button>
      </>}
      <PhotoPicker label={'替換照片 ' + (i + 1)} disabled={busy} onPick={files => select(files, i)}>替換</PhotoPicker>
      <button aria-label={'刪除照片 ' + (i + 1)} disabled={busy} onClick={() => move(i, 0)}><Trash2 /></button>
    </div>)}
    {photos.length < 3 && <div className="tr-pickers">
      <PhotoPicker label="拍照" camera disabled={busy} onPick={select}><Camera />{photos.length ? '補拍' : '拍照'}</PhotoPicker>
      <PhotoPicker label="從相簿選取" multiple disabled={busy} onPick={select}><ImagePlus />相簿</PhotoPicker>
    </div>}
    {view && photos.includes(view) && <Viewer url={view} close={() => setView(null)} />}
  </>
}

function Detail({ title, value, ai }) {
  const content = Array.isArray(value) ? value.join('、') : value
  return content ? <p className={ai ? 'tr-ai' : ''}><strong>{title}</strong> {content}</p> : null
}

function Product({ item }) {
  return <article className="tr-card">
    <h2>{item.translated_name || item.original_name || '商品資訊'}</h2>
    {item.translated_name && <p dir="auto">{item.original_name}</p>}
    <Detail title="類別" value={item.category} />
    <p>{item.summary}</p>
    <Detail title="包裝標示用途" value={item.uses} />
    <Detail title="成分" value={item.ingredients} />
    <Detail title="過敏原" value={item.allergens} />
    <Detail title="營養標示" value={item.nutrition} />
    <Detail title="容量與規格" value={item.size_spec} />
    <Detail title="保存方式" value={item.storage} />
    <Detail title="使用方式" value={item.directions} />
    <Detail title="AI 補充解讀" value={item.ai_notes} ai />
  </article>
}

function Price({ item, rates }) {
  const { price_text: original, price_amount: amount, currency } = item
  if (!original) return null
  const info = rates?.[currency]
  const twd = currency !== 'TWD' && amount != null && info?.rate > 0 ? Number(amount) * info.rate : null
  return <span className="tr-price">
    <strong>{original} {currency && !original.includes(currency) && currency}</strong>
    {Number.isFinite(twd) && <small>約 NT${twd.toLocaleString('zh-TW', { maximumFractionDigits: 2 })}</small>}
  </span>
}

function Menu({ sections, rates }) {
  return sections.map((section, index) => <section key={index} className="tr-card">
    {(section.translated_name || section.original_name) &&
      <h2>{section.translated_name} <small>{section.original_name}</small></h2>}
    {section.items.map((item, i) => <article key={i} className="tr-dish">
      <div className="tr-row">
        <div><h3>{item.translated_name || item.original_name || '菜名不清'}</h3>
          {item.translated_name && <small>{item.original_name}</small>}</div>
        <Price item={item} rates={rates} />
      </div>
      <p>{item.description}</p>
      {item.options.map((option, j) => <div className="tr-row tr-option" key={j}>
        <span>{option.translated_name} <small>{option.original_name}</small></span>
        <Price item={option} rates={rates} />
      </div>)}
      <Detail title="標示食材" value={item.declared_ingredients} />
      <Detail title="標示過敏原" value={item.declared_allergens} />
      <Detail title="備註" value={item.notes} />
      <Detail title="AI 推測食材" value={item.possible_ingredients} ai />
      <Detail title="AI 推測過敏原" value={item.possible_allergens} ai />
    </article>)}
  </section>)
}

function copyWithSelection(text) {
  const previous = document.activeElement
  const selection = window.getSelection()
  const ranges = []
  for (let i = 0; i < selection?.rangeCount; i++) ranges.push(selection.getRangeAt(i).cloneRange())
  const field = document.createElement('textarea')
  field.value = text
  field.readOnly = true
  field.tabIndex = -1
  // Keep the field selectable on iOS without opening the keyboard or scrolling.
  Object.assign(field.style, { position: 'fixed', top: '0', left: '0', opacity: '0', fontSize: '16px' })
  document.body.appendChild(field)
  try {
    field.focus({ preventScroll: true })
    field.select()
    field.setSelectionRange(0, field.value.length)
    return document.execCommand?.('copy') === true
  } finally {
    field.remove()
    previous?.focus?.({ preventScroll: true })
    if (selection) {
      selection.removeAllRanges()
      ranges.forEach(range => selection.addRange(range))
    }
  }
}

async function copyTranslation(text, signal) {
  try {
    if (navigator.clipboard?.writeText) {
      await navigator.clipboard.writeText(text)
      return true
    }
  } catch {
    // A browser may expose the API but reject writes for this origin or permission.
  }
  // A late rejection must not start a second write after the result was removed.
  if (signal.aborted) return false
  try {
    return copyWithSelection(text)
  } catch {
    return false
  }
}

function Results({ data }) {
  const [feedback, setFeedback] = useState('')
  const [copying, setCopying] = useState(false)
  const pendingCopy = useRef(null)
  useLayoutEffect(() => () => pendingCopy.current?.abort(), [])
  const { result, full_translation: lines } = data
  const warnings = data.type === 'product' ? [...data.warnings, ...result.warnings] : data.warnings
  async function copy() {
    if (pendingCopy.current) return
    const controller = new AbortController()
    pendingCopy.current = controller
    setFeedback('')
    setCopying(true)
    const text = lines.map(({ original, translation }) =>
      data.type === 'menu' && original !== translation ? original + '\n' + translation : translation
    ).join('\n')
    const copied = await copyTranslation(text, controller.signal)
    if (controller.signal.aborted) return
    pendingCopy.current = null
    setCopying(false)
    setFeedback(copied ? '已複製譯文' : '複製失敗，請檢查瀏覽器剪貼簿權限後重試。')
  }
  return <section className="tr-results" aria-label="翻譯結果">
    <div className="tr-row">
      <strong role="status">{data.status === 'partial' ? '部分辨識成功' : '翻譯完成'}</strong>
      <button onClick={copy} aria-disabled={copying}><Copy />複製譯文</button>
    </div>
    <p aria-live="polite">{feedback}</p>
    <div className="tr-notice">
      {warnings.map((note, i) => <p key={i}><strong>{note}</strong></p>)}
      {data.type === 'menu' && Object.values(data.exchange_rates ?? {}).some(rate =>
        ['stale_cache', 'fallback'].includes(rate.source)
      ) && <p>部分台幣金額使用估算匯率，可能與實際付款金額不同。</p>}
      <p>AI 可能誤讀，未標示不代表不含過敏原。請核對{data.type === 'menu' ? '菜單或詢問店家' : '原包裝'}。</p>
    </div>
    {data.type === 'product' ? <Product item={result} /> : <Menu sections={result.sections} rates={data.exchange_rates} />}
    <details className="tr-card">
      <summary>完整原文與譯文</summary>
      {lines.map((line, i) => <div key={i} className="tr-line">
        {lines[i - 1]?.image_index !== line.image_index && <strong>照片 {line.image_index + 1}</strong>}
        <p dir="auto">{line.original}</p><p>{line.translation}</p>
      </div>)}
    </details>
  </section>
}

export default function TranslationPage({ session, onBack }) {
  const { mode, photos, error, data, suggested, busy, changeMode, submit, clear } = session
  return <main className="translation" lang="zh-Hant">
    <div className="tr-body">
      <header className="tr-row">
        <button onClick={onBack} aria-label="返回旅遊大廳"><ArrowLeft />大廳</button>
        <h1>旅行翻譯</h1>
        <button disabled={busy || !photos.length} onClick={() => {
          if (window.confirm('清除照片與翻譯結果，開始新翻譯？')) clear()
        }}>新翻譯</button>
      </header>
      <section className="tr-card">
        <div className="tr-modes" role="group" aria-label="翻譯模式">
          {Object.entries(modes).map(([value, label]) =>
            <button key={value} disabled={busy} aria-pressed={mode === value} onClick={() => changeMode(value)}>
              {value === 'product' ? <ShoppingBag /> : <Utensils />}{label}
            </button>)}
        </div>
        <Photos session={session} />
        {!photos.length && <p className="tr-hint">無法拍照時，請從相簿選取 JPEG、PNG 或 WebP。</p>}
        <p className="tr-privacy">開始翻譯後，照片會送交 Gemini 分析。免費方案可能依 Google 條款用於改善服務，請避開個資與敏感內容。</p>
        {error && <div role="alert" className="tr-notice">
          {error}
          {suggested && <button onClick={() => changeMode(suggested)}>切換為{modes[suggested]}</button>}
        </div>}
        <button className="tr-submit" disabled={busy || !photos.length} onClick={submit}>
          {busy ? <><LoaderCircle />翻譯中…</> : error && photos.length ? <><RefreshCw />重試</> :
            data ? <><RefreshCw />重新辨識</> : <><Languages />開始翻譯</>}
        </button>
        {busy && <p role="status" className="tr-hint">可先回大廳，稍後再回來查看。</p>}
      </section>
      {data && <Results key={data.id} data={data} />}
    </div>
  </main>
}

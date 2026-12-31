import { useEffect, useState } from 'react'
import { ArrowLeft, Copy } from 'lucide-react'
import { apiFetch } from './authClient'
import './IOSShortcut.css'

const installLinks = {
  快速收藏: 'https://www.icloud.com/shortcuts/75f5a13a8b2e4d0cb5a1ad819c0dd3a9',
  指定行程: 'https://www.icloud.com/shortcuts/edfc8e9908a24c40ad285a99b743acb5',
}

function Install({ name }) {
  return <div className="shortcut-row">
    <h2>{name}</h2>
    <a href={installLinks[name]} target="_blank" rel="noopener noreferrer" aria-label={`安裝捷徑：${name}`}>
      安裝捷徑
    </a>
  </div>
}

function Guide({ address }) {
  return <details className="shortcut-guide">
    <summary>進階教學</summary>
    <h2>手動建立捷徑</h2>
    <p>在「捷徑」新增「快速收藏」，開啟「在分享表單中顯示」，接收 URL、文字和地圖連結。無輸入時選停止。</p>
    <ol>
      <li>加入「取得輸入中的文字」，輸入選「捷徑輸入」。保留名稱和連結的完整文字，用「設定變數」命名為「景點」。</li>
      <li>加入「文字」，填入 <code>Bearer</code> 加一個半形空格及個人憑證，存為變數「授權」。分享副本前請清除憑證。</li>
      <li>加入「URL」，填入 <code>{address}/items</code>。接著加入「取得 URL 內容」，選 POST，標頭 Authorization 選「授權」。</li>
      <li>要求內文選 JSON，新增文字欄位 <code>mode</code> 填 <code>quick</code>，<code>input</code> 選「景點」。</li>
      <li>用「取得輸入中的字典」轉換回應，再用「取得字典值」讀取 <code>message</code>，將結果交給「顯示通知」。</li>
    </ol>
    <h2>指定行程與日期</h2>
    <p>複製「快速收藏」並改名為「指定行程」。在新增景點前插入以下動作，兩次 GET 都使用相同的 Authorization 標頭。</p>
    <ol>
      <li>用「取得 URL 內容」讀取 <code>{address}/trips</code>，方法 GET，標頭 Authorization 選「授權」。</li>
      <li>用「取得輸入中的字典」將回應存為「旅程回應」。讀取 <code>ok</code>，用「如果」判斷值為否或 0 時，從同一個字典讀取 <code>message</code>，顯示通知並停止捷徑。</li>
      <li>在「結束如果」後，讀取「旅程回應」的 <code>trips</code>，用「從列表中選擇」單選旅程。以全形 <code>｜</code> 分割文字，取得列表第一個項目，存為「旅程編號」。</li>
      <li>用「文字」（Text）在同一行組合 <code>{address}/trips/</code>、變數「旅程編號」和 <code>/days</code>，中間不加空格。將文字輸出交給「取得 URL 內容」（Get Contents of URL），選 GET 並沿用授權標頭。</li>
      <li>重複第 2 步，將字典存為「日期回應」。通過 <code>ok</code> 檢查後讀取 <code>days</code>，從列表單選日期或願望清單，保留原始文字並存為「日期」。</li>
      <li>將 POST 的 <code>mode</code> 改為 <code>selected</code>，保留 <code>input</code>，再加兩個文字欄位 <code>trip_id</code> 選「旅程編號」，<code>date</code> 選「日期」。</li>
    </ol>
    <p>在 Google Maps 分享景點，選擇捷徑並允許連線。若捷徑因斷線或逾時停止，恢復連線後再次分享相同內容。24 小時內重試只會新增一次。</p>
    <p>快速收藏後若變更預設旅程，請用「指定行程」選擇新目的地。</p>
    <p>請使用 iPhone 可連線的 HTTPS 網址。本機 localhost 僅供這台電腦測試。</p>
  </details>
}

export default function IOSShortcut({ apiBase, trips, onBack }) {
  const [settings, setSettings] = useState(null)
  const [selected, setSelected] = useState('')
  const [token, setToken] = useState('')
  const [message, setMessage] = useState('')
  const [destinationMessage, setDestinationMessage] = useState('')
  const [busy, setBusy] = useState(false)
  const url = apiBase + '/ios-shortcut/settings'
  const address = new URL(apiBase + '/ios-shortcut', window.location.origin).href
  const editable = trips.filter(trip => ['owner', 'editor'].includes(trip.role))
  const destinationMissing = selected !== '' && !editable.some(trip => String(trip.id) === selected)

  useEffect(() => {
    const controller = new AbortController()
    apiFetch(url, { signal: controller.signal, localErrors: true, cache: 'no-store' })
      .then(response => {
        if (!response.ok) throw new Error()
        return response.json()
      })
      .then(data => {
        setSettings(data)
        setSelected(data.available ? String(data.trip_id) : '')
      })
      .catch(() => {
        if (!controller.signal.aborted) setMessage('無法讀取設定，請返回大廳後重試。')
      })
    return () => controller.abort()
  }, [url])

  async function update(method) {
    if (method === 'POST' && settings.active && !window.confirm('重新建立後，舊憑證會立即失效。確定繼續？')) return
    setBusy(true)
    const notify = method === 'PUT' ? setDestinationMessage : setMessage
    setDestinationMessage('')
    setMessage('')
    if (method !== 'PUT') setToken('')
    try {
      const response = await apiFetch(url, {
        method, localErrors: true, cache: 'no-store',
        ...(method === 'PUT' && {
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ trip_id: selected || null }),
        }),
      })
      const data = await response.json()
      if (!response.ok) {
        notify(data.message || '操作失敗，請重新登入後再試。')
        return
      }
      setSettings({ active: data.active, trip_id: data.trip_id, available: data.available })
      if (method === 'POST') setToken(data.token)
      notify({ PUT: '已儲存快速收藏目的地', POST: '已建立憑證', DELETE: '已撤銷憑證' }[method])
    } catch {
      notify('連線中斷，請返回大廳重新確認設定。')
    } finally {
      setBusy(false)
    }
  }

  async function copy() {
    setDestinationMessage('')
    try {
      await navigator.clipboard.writeText(token)
      setMessage('已複製憑證')
    } catch {
      setMessage('請長按憑證手動複製')
    }
  }

  return <main className="shortcut-page">
    <header>
      <button onClick={onBack} aria-label="返回旅遊大廳"><ArrowLeft />大廳</button>
      <h1>iOS 捷徑</h1>
    </header>
    <div className="shortcut-settings">
      <ol className="shortcut-steps">
        <li>建立並複製個人憑證。</li>
        <li>點擊安裝捷徑，依提示貼上個人憑證。</li>
        <li>從 Google Maps 分享景點，選擇對應捷徑。</li>
      </ol>
      <section>
        <div className="shortcut-row">
          <h2>個人憑證</h2>
          {settings && <span>{settings.active ? '已啟用' : '尚未啟用'}</span>}
        </div>
        <p>兩個捷徑可共用同一組個人憑證。重新建立後，請同步更新兩個捷徑。</p>
        {settings && <>
          <button disabled={busy} onClick={() => update('POST')}>{settings.active ? '重新建立' : '建立憑證'}</button>
          {settings.active && <button className="revoke" disabled={busy} onClick={() => update('DELETE')}>撤銷憑證</button>}
        </>}
        {token && <>
          <p>憑證只顯示這一次，請在離開前複製。</p>
          <code className="shortcut-token">{token}</code>
          <button onClick={copy}><Copy />複製憑證</button>
        </>}
        {!settings && !message && <p>載入設定中…</p>}
        {message && <p role="status">{message}</p>}
      </section>
      <section>
        <Install name="快速收藏" />
        <p>直接加入預設旅程的願望清單。</p>
        <label htmlFor="shortcut-trip">快速收藏目的地</label>
        <p>透過快速收藏新增的景點，將加入此旅程的願望清單。</p>
        {settings && <>
          <div className="shortcut-destination">
            <select id="shortcut-trip" value={destinationMissing ? '' : selected} disabled={busy} onChange={event => setSelected(event.target.value)}>
              <option value="">未設定</option>
              {editable.map(trip => <option key={trip.id} value={trip.id}>{trip.title} · {trip.start_date}</option>)}
            </select>
            <button disabled={busy || destinationMissing} onClick={() => update('PUT')}>儲存設定</button>
          </div>
          {(destinationMissing || (settings.trip_id && !settings.available)) && <p role="alert">原旅程已無法編輯，請重新選擇。</p>}
          {destinationMessage && <p role="status">{destinationMessage}</p>}
        </>}
      </section>
      <section>
        <Install name="指定行程" />
        <p>分享景點時選擇旅程及日期。</p>
      </section>
      <Guide address={address} />
    </div>
  </main>
}

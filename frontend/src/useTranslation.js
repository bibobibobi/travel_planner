import { useCallback, useEffect, useRef, useState } from 'react'
import { apiFetch, authClient } from './authClient'
import { compressPhoto, failureMessages, formatHint, supported, validTranslation } from './translationUtils'

const endpoint = (import.meta.env.VITE_API_URL || '') + '/api/translate'

// Used only to discard photos if a refresh picks up a different login.
function sessionId(token) {
  try {
    return JSON.parse(atob(token.split('.')[1].replace(/-/g, '+').replace(/_/g, '/'))).sid
  } catch { return null }
}

export default function useTranslation() {
  const [mode, setMode] = useState('product')
  const [photos, setPhotos] = useState([])
  const [busy, setBusy] = useState(false)
  const [data, setData] = useState(null)
  const [error, setError] = useState('')
  const [suggested, setSuggested] = useState(null)
  const active = useRef(null)
  const urls = useRef(new Set())

  const dispose = useCallback(() => {
    active.current?.abort()
    active.current = null
    urls.current.forEach(url => URL.revokeObjectURL(url))
    urls.current.clear()
  }, [])
  const clear = useCallback(() => {
    dispose()
    setPhotos([])
    setBusy(false)
    setMode('product')
    setData(null)
    setError('')
    setSuggested(null)
  }, [dispose])

  useEffect(() => {
    let sid = sessionId(authClient.getToken())
    const unsubscribe = authClient.subscribe((event, token) => {
      if (event !== 'token') return
      const next = sessionId(token)
      if (sid && sid !== next) clear()
      sid = next
    })
    return () => { unsubscribe(); dispose() }
  }, [clear, dispose])

  function prepareChange() {
    if (active.current || (data && !window.confirm('變更後會清除目前的翻譯結果，確定繼續？'))) return false
    setData(null)
    setError('')
    setSuggested(null)
    return true
  }

  function select(files, index = photos.length) {
    if (!files.length) return
    if (index + files.length > 3) return setError('同一件商品或同一份菜單最多 3 張照片。')
    if (!files.every(supported)) return setError(formatHint)
    if (!prepareChange()) return
    const next = [...photos]
    const added = files.map(file => {
      const url = URL.createObjectURL(file)
      urls.current.add(url)
      return url
    })
    const removed = next.splice(index, 1, ...added)
    removed.forEach(url => { URL.revokeObjectURL(url); urls.current.delete(url) })
    setPhotos(next)
  }

  function move(index, delta) {
    if (!prepareChange()) return
    const next = [...photos]
    const [photo] = next.splice(index, 1)
    if (delta) next.splice(index + delta, 0, photo)
    else {
      URL.revokeObjectURL(photo)
      urls.current.delete(photo)
    }
    setPhotos(next)
  }

  async function submit() {
    if (!photos.length || active.current) return
    const controller = new AbortController()
    const { signal } = controller
    active.current = controller
    setError('')
    setSuggested(null)
    setBusy(true)
    const timer = setTimeout(() => controller.abort(), 60000)
    let uploading = false
    try {
      const body = new FormData()
      body.append('mode', mode)
      for (const url of photos) {
        const blob = await compressPhoto(url, signal, mode)
        signal.throwIfAborted()
        body.append('images', blob, blob.type === 'image/png' ? 'photo.png' : 'photo.jpg')
      }
      uploading = true
      const response = await apiFetch(endpoint, { method: 'POST', body, signal, localErrors: true })
      const payload = await response.json().catch(() => null)
      signal.throwIfAborted()
      if (response.status === 403) {
        clear()
        setError(failureMessages[403])
      } else if (!response.ok) {
        setError(response.status !== 401 && typeof payload?.error === 'string'
          ? payload.error : failureMessages[response.status] || failureMessages[503])
        if (payload?.code === 'wrong_mode' && ['menu', 'product'].includes(payload.suggested_mode)) {
          setSuggested(payload.suggested_mode)
        }
      } else if (validTranslation(payload, mode, photos.length)) setData(payload)
      else setError(failureMessages[422])
    } catch (err) {
      if (active.current !== controller) return
      if (signal.aborted) setError(failureMessages[504])
      else if (!uploading) setError(err.message === 'too_large' ? failureMessages[413] : formatHint)
      else setError('連線失敗，請檢查網路後重試。')
    } finally {
      clearTimeout(timer)
      if (active.current === controller) {
        active.current = null
        setBusy(false)
      }
    }
  }

  function changeMode(next) {
    if (next !== mode && prepareChange()) setMode(next)
  }
  return { mode, photos, busy, data, error, suggested, select, move, changeMode, submit, clear }
}

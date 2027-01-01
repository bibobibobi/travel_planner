const mapsHosts = new Set(['google.com', 'www.google.com', 'maps.google.com', 'www.google.com.tw', 'www.google.co.jp'])

export function itineraryPlace(input) {
  const content = input.trim()
  if (!/^(?:[a-z][a-z\d+.-]*:|\/\/|www\.|maps\.app\.goo\.gl\/)/i.test(content)) {
    return { content, map_url: 'https://www.google.com/maps/search/?api=1&query=' + encodeURIComponent(content) }
  }
  const fallback = { content, map_url: '' }
  try {
    const url = new URL(content)
    if (url.protocol !== 'https:' || url.username || url.password || url.port || /[\\\s]/.test(content) ||
        content.split(/[/?#]/)[2]?.toLowerCase() !== url.hostname) return fallback
    if ((url.hostname === 'maps.app.goo.gl' && /^\/[a-zA-Z0-9_-]+\/?$/.test(url.pathname)) ||
        (url.hostname === 'goo.gl' && /^\/maps\/[a-zA-Z0-9_-]+\/?$/.test(url.pathname))) {
      return { content, map_url: content, short: true }
    }
    if (!mapsHosts.has(url.hostname) || (url.hostname !== 'maps.google.com' && !/^\/maps(?:\/|$)/.test(url.pathname))) return fallback
    const pathName = url.pathname.match(/^\/maps\/(?:place|search)\/([^/]+)/)?.[1]
    const name = (pathName ? decodeURIComponent(pathName.replaceAll('+', ' ')) :
      url.searchParams.get('query') || url.searchParams.get('q') || '').trim()
    const usable = name && !/^(?:@|place_id:|0x[\da-f]+:|[+-]?\d+(?:\.\d+)?\s*,\s*[+-]?\d)/i.test(name) &&
      ![...name].some(char => char.charCodeAt(0) < 32) && [...name].length <= 100
    return { content: usable ? name : content, map_url: content }
  } catch {
    return fallback
  }
}

export function mapLink(url) {
  if (!url) return null
  try {
    const link = new URL(url)
    if (!['http:', 'https:'].includes(link.protocol) || link.username || link.password) return null
    return link
  } catch {
    return null
  }
}

export function mapLabel(link, title) {
  const hasId = link.searchParams.get('query_place_id') || link.searchParams.get('q')?.startsWith('place_id:')
  const isSearch = !hasId && (/^\/maps\/search(?:\/|$)/.test(link.pathname) ||
    link.searchParams.has('q') || link.searchParams.has('query'))
  return isSearch ? `開啟 ${title} 的地圖搜尋` : `開啟 ${title} 的地圖`
}

export const formatHint = '請選擇 JPEG、PNG 或 WebP 照片，HEIC 請先轉為 JPEG。'

export function supported(file) {
  return file.size > 0 && (/^image\/(jpeg|png|webp)$/i.test(file.type) ||
    (!file.type && /\.(jpe?g|png|webp)$/i.test(file.name)))
}

// The browser applies EXIF orientation when decoding into an HTMLImageElement.
export async function compressPhoto(url, signal, mode = 'product') {
  const image = new Image()
  image.src = url
  const cancel = () => image.removeAttribute('src')
  signal.addEventListener('abort', cancel)
  const canvas = document.createElement('canvas')
  try {
    await image.decode()
    const { naturalWidth: width, naturalHeight: height } = image
    if (!width || !height) throw new Error(formatHint)
    const context = canvas.getContext('2d')
    const sizes = mode === 'menu'
      ? [[2400, 0.95], [2048, 0.92], [1800, 0.88], [1600, 0.82]]
      : [[2048, 0.88], [1800, 0.82], [1600, 0.76]]
    for (const [edge, quality] of sizes) {
      signal.throwIfAborted()
      const scale = Math.min(1, edge / Math.max(width, height))
      canvas.width = Math.max(1, Math.round(width * scale))
      canvas.height = Math.max(1, Math.round(height * scale))
      context.fillStyle = '#fff'
      context.fillRect(0, 0, canvas.width, canvas.height)
      context.drawImage(image, 0, 0, canvas.width, canvas.height)
      if (mode === 'menu' && scale === 1 && edge === 2400) {
        const png = await new Promise(resolve => canvas.toBlob(resolve, 'image/png'))
        signal.throwIfAborted()
        if (png && png.size <= 3 * 1024 ** 2) return png
      }
      const blob = await new Promise(resolve => canvas.toBlob(resolve, 'image/jpeg', quality))
      if (blob && blob.size <= 3 * 1024 ** 2) return blob
    }
    throw new Error('too_large')
  } finally {
    signal.removeEventListener('abort', cancel)
    cancel()
    canvas.width = canvas.height = 0
  }
}

const text = value => typeof value === 'string'
const strings = values => Array.isArray(values) && values.every(text)
const fields = (record, keys) => keys.every(key => record[key] == null || text(record[key]))
const names = ['translated_name', 'original_name']
const price = item => item && fields(item, [...names, 'price_text', 'price_amount', 'currency'])

export function validTranslation(data, mode, count) {
  if (!data?.result || data.schema_version !== 1 || data.target_language !== 'zh-TW' ||
      data.type !== mode || !['complete', 'partial'].includes(data.status) || !strings(data.warnings) ||
      !Array.isArray(data.full_translation) || !data.full_translation.length ||
      !data.full_translation.every(line => Number.isInteger(line?.image_index) && line.image_index >= 0 &&
        line.image_index < count && text(line.original) && line.original.trim() &&
        text(line.translation) && line.translation.trim())) return false
  const result = data.result
  if (mode === 'product') {
    return fields(result, [...names, 'summary', 'category', 'uses', 'storage', 'size_spec']) &&
      ['ingredients', 'nutrition', 'allergens', 'directions', 'warnings', 'ai_notes'].every(key => strings(result[key]))
  }
  // A partially readable menu may consist solely of headings or notes.
  return Array.isArray(result.sections) && (result.sections.length > 0 || data.status === 'partial') &&
    result.sections.every(section => section && fields(section, names) && Array.isArray(section.items) &&
      section.items.length > 0 && section.items.every(item => price(item) && fields(item, ['description']) &&
        Array.isArray(item.options) && item.options.every(price) &&
        ['declared_ingredients', 'possible_ingredients', 'declared_allergens', 'possible_allergens', 'notes']
          .every(key => strings(item[key]))))
}

export const failureMessages = {
  400: formatHint,
  401: '登入狀態已更新，請再試一次。',
  403: '無法使用翻譯，請重新登入。',
  413: '照片太大，請改用較小的圖片或減少張數。',
  422: '無法可靠辨識，請確認模式或補拍清晰照片。',
  429: '請求過多或 AI 額度不足，請稍後重試。',
  503: '翻譯服務暫時無法使用，請稍後重試。',
  504: '翻譯逾時，請稍後重試。',
}

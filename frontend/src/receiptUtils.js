const text = value => typeof value === 'string' ? value.trim() : '';

export function parseReceiptDescription(description) {
  if (typeof description !== 'string') return { details: null, manual: '' };
  const raw = description.trim();
  if (!raw) return { details: null, manual: '' };
  if (!/^[{["]/.test(raw)) return { details: null, manual: raw };
  let parsed;
  try { parsed = JSON.parse(raw); } catch {
    // Broken structured data must never appear as a title.
    return { details: null, manual: /^[{[]/.test(raw) ? '' : raw };
  }
  if (typeof parsed === 'string') return { details: null, manual: text(parsed) };
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return { details: null, manual: '' };
  const source = parsed.receipt_details && typeof parsed.receipt_details === 'object' && !Array.isArray(parsed.receipt_details)
    ? parsed.receipt_details : parsed;
  const items = Array.isArray(source.items) ? source.items.filter(item => item && typeof item === 'object' && !Array.isArray(item)) : [];
  return { details: { ...source, store_name: text(source.store_name), items }, manual: '' };
}

export function receiptTitle(expense, { compact = false, parsed = parseReceiptDescription(expense.description) } = {}) {
  const { details, manual } = parsed;
  if (details?.store_name) return `${details.store_name}${!compact && details.items.length ? ` · ${details.items.length} 項明細` : ''}`;
  const firstName = details?.items.map(item => text(item.name)).find(Boolean);
  if (firstName) return `${firstName}${!compact && details.items.length > 1 ? ` 等 ${details.items.length} 項明細` : ''}`;
  if (compact) return manual || '未命名記帳';
  return manual || text(expense.category) || '其他';
}

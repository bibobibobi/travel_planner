import { describe, expect, it } from 'vitest';
import { parseReceiptDescription, receiptTitle } from './receiptUtils';

describe('收據標題與舊資料', () => {
  it('店名與商品明細數量不混淆商品總數', () => {
    const description = JSON.stringify({ store_name: '商店', items: [{ name: '茶', qty: 10 }, { name: '糖', qty: 3 }] });
    expect(receiptTitle({ description })).toBe('商店 · 2 項明細');
    expect(parseReceiptDescription(description).details.items[0].qty).toBe(10);
  });
  it('無店名時使用第一件商品，並支援巢狀舊資料', () => {
    expect(receiptTitle({ description: JSON.stringify({ receipt_details: { items: [{ name: '茶' }, { name: '糖' }] } }) })).toBe('茶 等 2 項明細');
  });
  it('手動記帳保留文字；無效、不完整 JSON 回退至分類', () => {
    expect(receiptTitle({ description: '午餐', category: '飲食' })).toBe('午餐');
    expect(receiptTitle({ description: '123', category: '其他' })).toBe('123');
    for (const description of ['{"discount":0,', '{"items":null}', '[]']) {
      expect(receiptTitle({ description, category: '飲食' })).toBe('飲食');
    }
  });
});

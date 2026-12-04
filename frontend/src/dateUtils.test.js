import { describe, expect, it } from 'vitest';
import { getDefaultTripDay, getTripDayForDate, getTripDays, toLocalDateInputValue } from './dateUtils';

describe('旅程日期預設', () => {
  it('旅程開始前選 Day 1、結束後選最後一天，期間選對應 Day', () => {
    expect(getDefaultTripDay('2026-12-10', '2026-12-12', new Date(2026, 11, 9, 23, 59))).toBe(1);
    expect(getDefaultTripDay('2026-12-10', '2026-12-12', new Date(2026, 11, 11, 0, 1))).toBe(2);
    expect(getDefaultTripDay('2026-12-10', '2026-12-12', new Date(2026, 11, 13, 0, 0))).toBe(3);
  });

  it('以裝置本地曆日計算跨日邊界，不受時間影響', () => {
    expect(toLocalDateInputValue(new Date(2026, 11, 1, 0, 1))).toBe('2026-12-01');
    expect(toLocalDateInputValue(new Date(2026, 11, 1, 23, 59))).toBe('2026-12-01');
    expect(getTripDayForDate('2026-12-01', '2026-12-02', new Date(2026, 11, 2, 0, 0))).toBe(2);
    expect(getTripDays('2026-12-01', '2026-12-02')).toBe(2);
  });

  it('只有旅程內日期會回傳今天所在 Day，可供今天標記與 AI 日期驗證使用', () => {
    expect(getTripDayForDate('2026-12-01', '2026-12-03', new Date(2026, 11, 2))).toBe(2);
    expect(getTripDayForDate('2026-12-01', '2026-12-03', new Date(2026, 11, 4))).toBeNull();
  });
});

const DAY_MS = 24 * 60 * 60 * 1000;

export function toLocalDateInputValue(date = new Date()) {
  const year = date.getFullYear();
  const month = String(date.getMonth() + 1).padStart(2, '0');
  const day = String(date.getDate()).padStart(2, '0');
  return `${year}-${month}-${day}`;
}

function parseLocalDate(value) {
  if (!value || !/^\d{4}-\d{2}-\d{2}$/.test(value)) return null;
  const [year, month, day] = value.split('-').map(Number);
  const date = new Date(year, month - 1, day);
  return date.getFullYear() === year && date.getMonth() === month - 1 && date.getDate() === day ? date : null;
}

export function getTripDays(startDate, endDate) {
  const start = parseLocalDate(startDate);
  const end = parseLocalDate(endDate);
  if (!start || !end) return 1;
  return Math.max(1, Math.round((end - start) / DAY_MS) + 1);
}

export function getTripDayForDate(startDate, endDate, date = new Date()) {
  const start = parseLocalDate(startDate);
  const end = parseLocalDate(endDate);
  if (!start || !end || Number.isNaN(date.getTime())) return null;
  const localDate = new Date(date.getFullYear(), date.getMonth(), date.getDate());
  if (localDate < start || localDate > end) return null;
  return Math.round((localDate - start) / DAY_MS) + 1;
}

export function getDefaultTripDay(startDate, endDate, date = new Date()) {
  const start = parseLocalDate(startDate);
  const end = parseLocalDate(endDate);
  if (!start || !end) return 1;
  const localDate = new Date(date.getFullYear(), date.getMonth(), date.getDate());
  if (localDate < start) return 1;
  if (localDate > end) return getTripDays(startDate, endDate);
  return getTripDayForDate(startDate, endDate, localDate) || 1;
}

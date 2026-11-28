import { displayTimezone } from './i18n';

const leapYear = (year: number) => year % 4 === 0 && (year % 100 !== 0 || year % 400 === 0);
const monthDays = (year: number) => [31, leapYear(year) ? 29 : 28, 31, 30, 31, 30, 31, 31, 30, 31, 30, 31];

/** Return a canonical calendar date, or null for malformed/legacy values. */
export function parseDueDate(value: unknown): string | null {
  if (typeof value !== 'string' || value.length !== 10 || !/^\d{4}-\d{2}-\d{2}$/.test(value)) return null;
  const [year, month, day] = value.split('-').map(Number);
  return year >= 1 && month >= 1 && month <= 12 && day >= 1 && day <= monthDays(year)[month - 1] ? value : null;
}

// Gregorian calendar day number: no timezone or epoch conversion of a due date.
function calendarDay(value: string): number {
  const [year, month, day] = value.split('-').map(Number);
  const previousYear = year - 1;
  return 365 * previousYear + Math.floor(previousYear / 4) - Math.floor(previousYear / 100) + Math.floor(previousYear / 400)
    + monthDays(year).slice(0, month - 1).reduce((total, days) => total + days, 0) + day;
}

export function deadlineStatus(dueDate: unknown, state: unknown, now: Date, timezone = 'UTC'): 'overdue' | 'due-soon' | null {
  const due = parseDueDate(dueDate);
  if (!due || state === 'done' || Number.isNaN(now.getTime())) return null;
  const parts = new Intl.DateTimeFormat('en', {
    timeZone: displayTimezone(timezone), year: 'numeric', month: '2-digit', day: '2-digit',
  }).formatToParts(now);
  const part = (type: string) => parts.find(item => item.type === type)!.value;
  const today = `${part('year')}-${part('month')}-${part('day')}`;
  const remaining = calendarDay(due) - calendarDay(today);
  return remaining < 0 ? 'overdue' : remaining <= 2 ? 'due-soon' : null;
}

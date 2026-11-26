import { z } from 'zod';
import { GATES } from './state.js';

export const GateSchema = z.enum(GATES);
export const RunIdSchema = z.string().regex(/^[a-f0-9]{32}$/);
export const DigestSchema = z.string().regex(/^[a-f0-9]{64}$/);
export const EventObjectSchema = z.record(z.string(), z.unknown());
export const EventActionSchema = z.enum([
  'create',
  'start',
  'submit',
  'decide',
  'invalidate',
  'finish',
  'fail',
  'exhaust',
]);

export type EventObject = z.infer<typeof EventObjectSchema>;

// Python str.strip includes these whitespace code points and excludes U+FEFF.
export function trimPythonWhitespace(value: string): string {
  const whitespace = /[\p{White_Space}\u001c-\u001f]/u;
  let start = 0;
  let end = value.length;
  while (start < end && whitespace.test(value.charAt(start))) {
    start += 1;
  }
  while (end > start && whitespace.test(value.charAt(end - 1))) {
    end -= 1;
  }
  return value.slice(start, end);
}

export function requireText(event: EventObject, key: string): string {
  const value = event[key];
  if (typeof value !== 'string' || trimPythonWhitespace(value).length === 0) {
    throw new Error(`Invalid event field: ${key}`);
  }
  return value;
}

export function parseRunId(value: unknown): string {
  const result = RunIdSchema.safeParse(value);
  if (!result.success) {
    throw new Error('Invalid run ID');
  }
  return result.data;
}

export function parseEventAction(
  value: unknown,
): z.infer<typeof EventActionSchema> {
  const result = EventActionSchema.safeParse(value);
  if (!result.success) {
    throw new Error('Invalid ledger action');
  }
  return result.data;
}

export function parseDigest(value: unknown): string {
  const result = DigestSchema.safeParse(value);
  if (!result.success) {
    throw new Error('Invalid evidence digest');
  }
  return result.data;
}

export function parseGate(value: unknown): (typeof GATES)[number] {
  const result = GateSchema.safeParse(value);
  if (!result.success) {
    throw new Error(`Invalid gate: ${String(value)}`);
  }
  return result.data;
}

export function parseUtcTimestamp(value: unknown): string {
  if (typeof value !== 'string')
    throw new Error('Event timestamp must be in UTC');
  const match =
    /^(\d{4})(-?)(?:(\d{2})\2(\d{2})|W(\d{2})(?:-?(\d))?)([\s\S])(\d{2})(?:(:?)(\d{2})(?:\9(\d{2})(?:[.,](\d+))?)?|[.,](\d+))?(Z|[+-](\d{2})(?::?(\d{2})(?::?(\d{2})(?:[.,](\d+))?)?)?)$/u.exec(
      value,
    );
  if (!match) throw new Error('Event timestamp must be in UTC');
  const [
    ,
    y,
    ,
    monthText,
    dayText,
    weekText,
    weekdayText,
    ,
    hourText,
    ,
    minuteText,
    secondText,
    ,
    ,
    zone,
    offsetHour,
    offsetMinute,
    offsetSecond,
    offsetFraction,
  ] = match;
  const year = Number(y),
    hour = Number(hourText),
    minute = Number(minuteText ?? 0),
    second = Number(secondText ?? 0);
  let month: number, day: number;
  if (weekText) {
    const week = Number(weekText),
      weekday = Number(weekdayText ?? 1);
    const jan4 = new Date(0);
    jan4.setUTCHours(0, 0, 0, 0);
    jan4.setUTCFullYear(year, 0, 4);
    const jan4Day = jan4.getUTCDay() || 7;
    const date = new Date(jan4);
    date.setUTCDate(5 - jan4Day + (week - 1) * 7 + weekday - 1);
    const actualYear = date.getUTCFullYear();
    const jan1 = new Date(0);
    jan1.setUTCHours(0, 0, 0, 0);
    jan1.setUTCFullYear(year, 0, 1);
    const jan1Day = jan1.getUTCDay();
    const leap = year % 4 === 0 && (year % 100 !== 0 || year % 400 === 0);
    const weekCount = jan1Day === 4 || (jan1Day === 3 && leap) ? 53 : 52;
    if (
      year < 1 ||
      week < 1 ||
      week > weekCount ||
      weekday < 1 ||
      weekday > 7 ||
      actualYear < 1 ||
      actualYear > 9999
    )
      throw new Error('Event timestamp must be in UTC');
    month = date.getUTCMonth() + 1;
    day = date.getUTCDate();
  } else {
    month = Number(monthText);
    day = Number(dayText);
  }
  const leap = year % 4 === 0 && (year % 100 !== 0 || year % 400 === 0);
  const days = [31, leap ? 29 : 28, 31, 30, 31, 30, 31, 31, 30, 31, 30, 31];
  if (
    year < 1 ||
    month < 1 ||
    month > 12 ||
    day < 1 ||
    day > (days[month - 1] ?? 0) ||
    hour > 23 ||
    minute > 59 ||
    second > 59
  )
    throw new Error('Event timestamp must be in UTC');
  if (
    zone &&
    (zone.toUpperCase() === 'Z' ||
      [offsetHour, offsetMinute, offsetSecond, offsetFraction]
        .filter((part): part is string => part !== undefined)
        .every((part) => /^0+$/.test(part)))
  )
    return value;
  throw new Error('Event timestamp must be in UTC');
}

export function parseVersion(value: unknown): number {
  const version = value === undefined ? 1 : value;
  if (
    typeof version !== 'number' ||
    !Number.isInteger(version) ||
    ![1, 2].includes(version)
  ) {
    throw new Error('Unsupported ledger version');
  }
  return version;
}

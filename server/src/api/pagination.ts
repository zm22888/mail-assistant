import { and, eq, isNull, lt, or, type AnyColumn } from 'drizzle-orm';

export const FIRST_PAGE = 'start';

export type DateCursor = { date: number | null; id: string };

export function encodeDateCursor(date: number | null, id: string): string {
  return Buffer.from(JSON.stringify({ date, id })).toString('base64url');
}

export function decodeDateCursor(value: string): DateCursor | null {
  try {
    const { date, id } = JSON.parse(Buffer.from(value, 'base64url').toString('utf8'));
    if ((date === null || Number.isFinite(date)) && typeof id === 'string' && id) return { date, id };
  } catch {
    // 游标必须来自一个有效的分页响应。
  }
  return null;
}

/** 与 ORDER BY date DESC, id DESC 一致，包含排在末尾的无日期邮件。 */
export function beforeDateCursor(date: AnyColumn, id: AnyColumn, cursor: DateCursor) {
  const earlierId = lt(id, cursor.id);
  if (cursor.date === null) return and(isNull(date), earlierId);
  return or(lt(date, cursor.date), and(eq(date, cursor.date), earlierId), isNull(date));
}

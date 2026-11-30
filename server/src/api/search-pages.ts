import { randomUUID } from 'node:crypto';
import type { SearchOutcome } from '../db/fts';

const MAX_SNAPSHOTS = 12;
const EXPIRY_MS = 15 * 60_000;
const snapshots = new Map<string, { scope: string; result: SearchOutcome; expiresAt: number }>();

function pageOf(result: SearchOutcome, id: string, offset: number, pageSize: number) {
  const nextOffset = offset + pageSize;
  return {
    ...result,
    ids: result.ids.slice(offset, nextOffset),
    nextCursor: nextOffset < result.ids.length ? `${id}:${nextOffset}` : null,
  };
}

/** 缓存相关度排序后的 ID，邮件入库改变 bm25 权重时仍按原次序分页。 */
export function startSearchPages(scope: string, result: SearchOutcome, pageSize: number) {
  if (result.ids.length <= pageSize) return { ...result, nextCursor: null };
  const now = Date.now();
  for (const [id, snapshot] of snapshots) {
    if (snapshot.expiresAt <= now) snapshots.delete(id);
  }
  if (snapshots.size >= MAX_SNAPSHOTS) {
    const oldest = snapshots.keys().next().value;
    if (oldest) snapshots.delete(oldest);
  }
  const id = randomUUID();
  snapshots.set(id, { scope, result, expiresAt: now + EXPIRY_MS });
  return pageOf(result, id, 0, pageSize);
}

export function continueSearchPages(scope: string, cursor: string, pageSize: number) {
  const [id, rawOffset, extra] = cursor.split(':');
  const offset = Number(rawOffset);
  const snapshot = snapshots.get(id);
  if (extra !== undefined || !snapshot || snapshot.scope !== scope || snapshot.expiresAt <= Date.now() ||
    !Number.isSafeInteger(offset) || offset <= 0 || offset >= snapshot.result.ids.length) return null;
  snapshots.delete(id);
  snapshot.expiresAt = Date.now() + EXPIRY_MS;
  snapshots.set(id, snapshot);
  return pageOf(snapshot.result, id, offset, pageSize);
}

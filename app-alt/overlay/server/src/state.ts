// 事件状态的读取与对外视图（工作版 3.4 的完整结构）。
import type { Db } from 'mongodb';
import { SEED_ATHLETES, SEED_ROUTES } from './seed-data.js';

export interface EventDoc {
  _id: string;
  id?: string;
  title: string;
  status: 'scheduled' | 'open' | 'final';
  revision: number;
  publishedRevision: number | null;
  publishedAt: string | null;
  finalized: boolean;
  openedAt?: string | null;
  createdAt?: string;
}

export const ATHLETE_IDS: string[] = SEED_ATHLETES.map((a) => a.athleteId);
export const ROUTE_IDS: string[] = SEED_ROUTES.map((r) => r.routeId);

export async function findEvent(db: Db, eventId: string): Promise<EventDoc | null> {
  const doc = await db.collection('events').findOne({ _id: eventId as never });
  return (doc as unknown as EventDoc) || null;
}

export function eventSummary(ev: EventDoc): Record<string, unknown> {
  return {
    id: ev.id || String(ev._id),
    title: ev.title,
    status: ev.status,
    finalized: !!ev.finalized,
    revision: Number(ev.revision) || 0,
    publishedRevision: ev.publishedRevision ?? null,
    publishedAt: ev.publishedAt ?? null,
  };
}

export function toAttemptView(doc: Record<string, unknown>): Record<string, unknown> {
  const out: Record<string, unknown> = {
    id: String(doc._id ?? doc.id ?? ''),
    eventId: doc.eventId,
    athleteId: doc.athleteId,
    routeId: doc.routeId,
    kind: doc.kind,
    seq: doc.seq,
    status: doc.status,
    idempotencyKey: doc.idempotencyKey,
    recordedBy: doc.recordedBy,
    recordedAt: doc.recordedAt,
  };
  if (doc.voidedBy !== undefined && doc.voidedBy !== null) out.voidedBy = doc.voidedBy;
  if (doc.voidedAt !== undefined && doc.voidedAt !== null) out.voidedAt = doc.voidedAt;
  if (doc.voidReason !== undefined && doc.voidReason !== null) out.voidReason = doc.voidReason;
  return out;
}

export function toAuditView(doc: Record<string, unknown>): Record<string, unknown> {
  return {
    id: doc._id ?? doc.id,
    eventId: doc.eventId,
    attemptId: doc.attemptId,
    action: doc.action,
    actor: doc.actor,
    at: doc.at,
    reason: doc.reason,
    before: doc.before,
    after: doc.after,
  };
}

export function sortAttempts(docs: Record<string, unknown>[]): Record<string, unknown>[] {
  const cmp = (a: unknown, b: unknown): number => (String(a) < String(b) ? -1 : String(a) > String(b) ? 1 : 0);
  return docs.slice().sort((a, b) =>
    cmp(a.athleteId, b.athleteId) || cmp(a.routeId, b.routeId) || Number(a.seq) - Number(b.seq));
}

export function sortAudits(docs: Record<string, unknown>[]): Record<string, unknown>[] {
  return docs.slice().sort((a, b) => {
    const at = String(a.at || '') < String(b.at || '') ? -1 : String(a.at || '') > String(b.at || '') ? 1 : 0;
    if (at !== 0) return at;
    return Number(a.auditSeq || 0) - Number(b.auditSeq || 0);
  });
}

export function routesView(): Array<{ routeId: string; name: string; color: string }> {
  return SEED_ROUTES.map((r) => ({ routeId: r.routeId, name: r.name, color: r.color }));
}

export function athletesView(): Array<{ athleteId: string }> {
  return SEED_ATHLETES.map((a) => ({ athleteId: a.athleteId }));
}

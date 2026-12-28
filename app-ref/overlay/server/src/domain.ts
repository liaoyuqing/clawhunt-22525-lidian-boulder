// 领域纯函数：尝试、排名、CSV、错误与校验（参考解与测试共享的计分口径）。
import { randomUUID } from 'node:crypto';
import { SEED_ATHLETES, SEED_ROUTES } from './seed-data.js';

export const EVENT_ID = 'lidian-2026-12';
export const KINDS = ['miss', 'zone', 'top'] as const;
export type Kind = (typeof KINDS)[number];
export type AttemptStatus = 'valid' | 'voided';

export interface Attempt {
  id: string; eventId: string; athleteId: string; routeId: string; kind: Kind;
  seq: number; status: AttemptStatus; idempotencyKey: string;
  recordedBy: string; recordedAt: string;
  voidedBy?: string; voidedAt?: string; voidReason?: string;
}

export interface RankRow { rank: number; athleteId: string; tops: number; zones: number; attempts: number }

export class AppError extends Error {
  status: number; code: string; currentRevision?: number;
  constructor(status: number, code: string, message: string, currentRevision?: number) {
    super(message); this.name = 'AppError'; this.status = status; this.code = code; this.currentRevision = currentRevision;
  }
}

export function computeRanking(attempts: Attempt[]): RankRow[] {
  const per = new Map<string, { topRoutes: Set<string>; zoneRoutes: Set<string>; attempts: number }>();
  for (const a of SEED_ATHLETES) per.set(a.athleteId, { topRoutes: new Set(), zoneRoutes: new Set(), attempts: 0 });
  for (const a of attempts) {
    if (a.status !== 'valid') continue;
    const row = per.get(a.athleteId);
    if (!row) continue;
    row.attempts += 1;
    if (a.kind === 'top') { row.topRoutes.add(a.routeId); row.zoneRoutes.add(a.routeId); }
    else if (a.kind === 'zone') { row.zoneRoutes.add(a.routeId); }
  }
  const rows: Omit<RankRow, 'rank'>[] = SEED_ATHLETES.map((a) => {
    const r = per.get(a.athleteId)!;
    return { athleteId: a.athleteId, tops: r.topRoutes.size, zones: r.zoneRoutes.size, attempts: r.attempts };
  });
  rows.sort((x, y) => y.tops - x.tops || y.zones - x.zones || x.attempts - y.attempts || x.athleteId.localeCompare(y.athleteId));
  return rows.map((row, i) => ({ rank: i + 1, ...row }));
}

export function rowOf(ranking: RankRow[], athleteId: string): RankRow {
  const row = ranking.find((r) => r.athleteId === athleteId);
  if (!row) throw new AppError(500, 'INTERNAL_ERROR', '选手不在排名中');
  return row;
}

export function csvFromRanking(ranking: RankRow[]): string {
  const lines = ['rank,athleteId,tops,zones,attempts'];
  for (const r of ranking) lines.push([r.rank, r.athleteId, r.tops, r.zones, r.attempts].join(','));
  return lines.join('\n') + '\n';
}

export interface Audit {
  id: string; eventId: string; attemptId: string; action: 'void' | 'restore';
  actor: string; at: string; reason: string;
  before: { status: AttemptStatus; athlete: RankRow };
  after: { status: AttemptStatus; athlete: RankRow };
}

export function makeAudit(input: Omit<Audit, 'id'>): Audit { return { id: randomUUID(), ...input }; }

export function newAttemptId(): string { return randomUUID(); }
export function nowIso(): string { return new Date().toISOString(); }

export const ATHLETE_IDS: string[] = SEED_ATHLETES.map((a) => a.athleteId);
export const ROUTE_IDS: string[] = SEED_ROUTES.map((r) => r.routeId);

export function assertAttemptInput(body: any): { athleteId: string; routeId: string; kind: Kind; idempotencyKey: string } {
  const athleteId = body?.athleteId; const routeId = body?.routeId; const kind = body?.kind; const key = body?.idempotencyKey;
  if (typeof athleteId !== 'string' || !ATHLETE_IDS.includes(athleteId)) throw new AppError(400, 'VALIDATION_ERROR', 'athleteId 必须是 A01–A12');
  if (typeof routeId !== 'string' || !ROUTE_IDS.includes(routeId)) throw new AppError(400, 'VALIDATION_ERROR', 'routeId 必须是 R1–R4');
  if (typeof kind !== 'string' || !(KINDS as readonly string[]).includes(kind)) throw new AppError(400, 'VALIDATION_ERROR', 'kind 必须是 miss/zone/top');
  if (typeof key !== 'string' || !/^[A-Za-z0-9_.:-]{8,80}$/.test(key)) throw new AppError(400, 'VALIDATION_ERROR', 'idempotencyKey 必须为 8–80 位字母数字与 _.:-');
  return { athleteId, routeId, kind: kind as Kind, idempotencyKey: key };
}

export function assertExpectedRevision(body: any): number {
  const rev = body?.expectedRevision;
  if (typeof rev !== 'number' || !Number.isInteger(rev) || rev < 0) throw new AppError(400, 'VALIDATION_ERROR', 'expectedRevision 必须是非负整数');
  return rev;
}

export function assertReason(body: any): string {
  const reason = typeof body?.reason === 'string' ? body.reason.trim() : '';
  if (reason.length < 1 || reason.length > 200) throw new AppError(400, 'VALIDATION_ERROR', 'reason 去空白后须为 1–200 字符');
  return reason;
}

export function toAttemptView(doc: any): Attempt {
  const out: any = {
    id: String(doc._id), eventId: doc.eventId, athleteId: doc.athleteId, routeId: doc.routeId, kind: doc.kind,
    seq: doc.seq, status: doc.status, idempotencyKey: doc.idempotencyKey, recordedBy: doc.recordedBy, recordedAt: doc.recordedAt,
  };
  if (doc.voidedBy !== undefined) out.voidedBy = doc.voidedBy;
  if (doc.voidedAt !== undefined) out.voidedAt = doc.voidedAt;
  if (doc.voidReason !== undefined) out.voidReason = doc.voidReason;
  return out as Attempt;
}

export function toAuditView(doc: any): Audit {
  return {
    id: String(doc._id), eventId: doc.eventId, attemptId: doc.attemptId, action: doc.action, actor: doc.actor, at: doc.at, reason: doc.reason,
    before: doc.before, after: doc.after,
  };
}

export function workingPayload(ev: any, ranking: RankRow[]): any {
  return {
    eventId: ev._id ?? ev.id, revision: ev.revision, status: ev.status, finalized: !!ev.finalized,
    publishedRevision: ev.publishedRevision ?? null, publishedAt: ev.publishedAt ?? null, ranking,
  };
}

export function publicPayload(pub: any): any {
  return {
    eventId: pub.eventId, published: true, revision: pub.publishedRevision, publishedRevision: pub.publishedRevision,
    publishedAt: pub.publishedAt, finalized: !!pub.finalized, ranking: pub.ranking,
  };
}

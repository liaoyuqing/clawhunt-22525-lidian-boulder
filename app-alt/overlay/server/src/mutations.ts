// 写路径核心：无多文档事务。版本推进靠事件文档上的条件更新 findOneAndUpdate；
// 幂等靠 attempts 的 {eventId,idempotencyKey} 唯一索引；成功后写 ops 日志，读模型交给投影器。
import { randomUUID } from 'node:crypto';
import type { Db } from 'mongodb';
import { fail, HttpError } from './errors.js';
import { computeRanking, type AttemptHistoryDoc, type RankingRow } from './scoring.js';
import { ATHLETE_IDS, sortAudits, toAttemptView, type EventDoc } from './state.js';
import { SEED_ATHLETES } from './seed-data.js';

export const ALL_ATHLETE_IDS: string[] = SEED_ATHLETES.map((a) => a.athleteId);

export function nowIso(): string {
  return new Date().toISOString();
}

function intRevision(value: unknown): number | null {
  return typeof value === 'number' && Number.isInteger(value) && value >= 0 ? value : null;
}

export function requireExpectedRevision(body: Record<string, unknown>): number {
  const rev = intRevision(body?.expectedRevision);
  if (rev === null) fail(400, 'VALIDATION_ERROR', 'expectedRevision 必须是非负整数');
  return rev as number;
}

export function validateIdempotencyKey(value: unknown): string {
  if (typeof value !== 'string') fail(400, 'VALIDATION_ERROR', 'idempotencyKey 必须是字符串');
  const k = value as string;
  if (k.length < 8 || k.length > 80 || !/^[A-Za-z0-9_.:-]+$/.test(k)) {
    fail(400, 'VALIDATION_ERROR', 'idempotencyKey 长度需 8–80，仅允许 [A-Za-z0-9_.:-]');
  }
  return k;
}

export async function loadAttempts(db: Db, eventId: string): Promise<Record<string, any>[]> {
  return (await db.collection('attempts').find({ eventId }).toArray()) as unknown as Record<string, any>[];
}

export function rankingOf(attempts: Record<string, any>[]): RankingRow[] {
  return computeRanking(attempts as unknown as AttemptHistoryDoc[], ALL_ATHLETE_IDS);
}

export function athleteRow(ranking: RankingRow[], athleteId: string): RankingRow {
  const found = ranking.find((r) => r.athleteId === athleteId);
  if (found) return found;
  return { rank: 0, athleteId, tops: 0, zones: 0, attempts: 0 };
}

export async function nextAttemptSeq(db: Db, eventId: string, athleteId: string, routeId: string): Promise<number> {
  const key = eventId + ':' + athleteId + ':' + routeId;
  for (let attempt = 0; attempt < 5; attempt++) {
    try {
      const doc = await db.collection('counters').findOneAndUpdate(
        { _id: key as never },
        { $inc: { seq: 1 } },
        { upsert: true, returnDocument: 'after' },
      );
      return Number((doc as { seq?: number } | null)?.seq ?? 1);
    } catch (err) {
      if (Number((err as { code?: number }).code) === 11000) continue;
      throw err;
    }
  }
  throw new Error('seq 分配失败');
}

export async function nextAuditSeq(db: Db): Promise<number> {
  const doc = await db.collection('counters').findOneAndUpdate(
    { _id: 'audit:cursor' as never },
    { $inc: { seq: 1 } },
    { upsert: true, returnDocument: 'after' },
  );
  return Number((doc as { seq?: number } | null)?.seq ?? 1);
}

export async function appendOp(db: Db, eventId: string, revision: number, type: string, ev: EventDoc): Promise<void> {
  const doc = await db.collection('counters').findOneAndUpdate(
    { _id: 'ops:cursor' as never },
    { $inc: { seq: 1 } },
    { upsert: true, returnDocument: 'after' },
  );
  const cursor = Number((doc as { seq?: number } | null)?.seq ?? 1);
  await db.collection('ops').insertOne({
    cursor,
    eventId,
    revision,
    type,
    at: nowIso(),
    state: {
      status: ev.status,
      finalized: !!ev.finalized,
      publishedRevision: ev.publishedRevision ?? null,
      publishedAt: ev.publishedAt ?? null,
    },
  });
}

export async function getAudits(db: Db, eventId: string): Promise<Record<string, unknown>[]> {
  const attempts = await loadAttempts(db, eventId);
  const out: Record<string, unknown>[] = [];
  for (const a of attempts) {
    const log = a.auditLog;
    if (Array.isArray(log)) {
      for (const entry of log) out.push({ ...entry });
    }
  }
  out.sort((x, y) => {
    const ax = String(x.at || '');
    const ay = String(y.at || '');
    if (ax < ay) return -1;
    if (ax > ay) return 1;
    return Number(x._seq || 0) - Number(y._seq || 0);
  });
  return out.map((e) => {
    const { _seq, ...rest } = e;
    return rest;
  });
}

function conflictFromEvent(ev: EventDoc | null, expectedRevision: number): HttpError {
  if (!ev) return new HttpError(404, 'NOT_FOUND', '赛事不存在');
  const cr = Number(ev.revision) || 0;
  if (ev.status === 'final') return new HttpError(409, 'EVENT_FINALIZED', '赛事已定稿，禁止修改', { currentRevision: cr });
  if (ev.status === 'scheduled') return new HttpError(409, 'EVENT_NOT_OPEN', '赛事尚未开赛', { currentRevision: cr });
  return new HttpError(409, 'REVISION_CONFLICT', '版本已过期，请刷新后重试', { currentRevision: cr });
}

// ---------- 开赛 ----------
export async function openEvent(db: Db, eventId: string, body: Record<string, unknown>, actor: string): Promise<Record<string, unknown>> {
  const expectedRevision = requireExpectedRevision(body);
  const events = db.collection('events');
  const ev = (await events.findOne({ _id: eventId as never })) as unknown as EventDoc | null;
  if (!ev) fail(404, 'NOT_FOUND', '赛事不存在');
  if (ev!.status === 'final') fail(409, 'EVENT_FINALIZED', '赛事已定稿', { currentRevision: Number(ev!.revision) || 0 });
  if (ev!.status !== 'scheduled') fail(409, 'INVALID_STATE', '赛事已开赛', { currentRevision: Number(ev!.revision) || 0 });
  if (Number(ev!.revision) !== expectedRevision) fail(409, 'REVISION_CONFLICT', '版本已过期', { currentRevision: Number(ev!.revision) || 0 });
  const at = nowIso();
  const updated = (await events.findOneAndUpdate(
    { _id: eventId as never, revision: expectedRevision, status: 'scheduled' },
    { $inc: { revision: 1 }, $set: { status: 'open', openedAt: at, updatedAt: at } },
    { returnDocument: 'after' },
  )) as unknown as EventDoc | null;
  if (!updated) {
    const fresh = (await events.findOne({ _id: eventId as never })) as unknown as EventDoc | null;
    throw conflictFromEvent(fresh, expectedRevision);
  }
  const newRev = Number(updated.revision);
  await appendOp(db, eventId, newRev, 'event.open', updated);
  return { revision: newRev, status: 'open' };
}

// ---------- 新增尝试 ----------
export interface AttemptInput {
  athleteId: unknown;
  routeId: unknown;
  kind: unknown;
  expectedRevision: unknown;
  idempotencyKey: unknown;
}

export async function addAttempt(db: Db, eventId: string, body: Record<string, unknown>, actor: string, role: string, assignedRoutes: string[]): Promise<{ status: number; payload: Record<string, unknown> }> {
  // 1. 字段与枚举校验
  const athleteId = typeof body?.athleteId === 'string' ? body.athleteId : '';
  const routeId = typeof body?.routeId === 'string' ? body.routeId : '';
  const kind = typeof body?.kind === 'string' ? body.kind : '';
  if (!ALL_ATHLETE_IDS.includes(athleteId)) fail(400, 'VALIDATION_ERROR', 'athleteId 不合法');
  if (!['R1', 'R2', 'R3', 'R4'].includes(routeId)) fail(400, 'VALIDATION_ERROR', 'routeId 不合法');
  if (!['miss', 'zone', 'top'].includes(kind)) fail(400, 'VALIDATION_ERROR', 'kind 不合法');
  const expectedRevision = intRevision(body?.expectedRevision);
  if (expectedRevision === null) fail(400, 'VALIDATION_ERROR', 'expectedRevision 必须是非负整数');
  const idempotencyKey = validateIdempotencyKey(body?.idempotencyKey);

  // 2. 角色与线路权限
  if (role === 'judge' && !assignedRoutes.includes(routeId)) fail(403, 'FORBIDDEN', '无权在该线路上记分');
  if (role !== 'chief' && role !== 'judge') fail(403, 'FORBIDDEN', '角色无权记分');

  // 3. 幂等查询：重放立即 200，且不受状态/版本/锁定影响
  const existing = await db.collection('attempts').findOne({ eventId, idempotencyKey });
  if (existing) {
    const all = await loadAttempts(db, eventId);
    const evNow = (await db.collection('events').findOne({ _id: eventId as never })) as unknown as EventDoc | null;
    return { status: 200, payload: { attempt: toAttemptView(existing as unknown as Record<string, unknown>), deduplicated: true, revision: Number(evNow?.revision) || 0, ranking: rankingOf(all) } };
  }

  // 4. 赛事状态校验
  const events = db.collection('events');
  let ev = (await events.findOne({ _id: eventId as never })) as unknown as EventDoc | null;
  if (!ev) fail(404, 'NOT_FOUND', '赛事不存在');
  if (ev!.status === 'scheduled') fail(409, 'EVENT_NOT_OPEN', '赛事尚未开赛', { currentRevision: Number(ev!.revision) || 0 });
  if (ev!.status === 'final') fail(409, 'EVENT_FINALIZED', '赛事已定稿', { currentRevision: Number(ev!.revision) || 0 });

  // 5. expectedRevision 校验；若同键并发下的赢家已推进版本但记录尚未可见，先短暂轮询幂等键再报 409。
  if (Number(ev!.revision) !== expectedRevision) {
    for (let i = 0; i < 40; i++) {
      const dup = await db.collection('attempts').findOne({ eventId, idempotencyKey });
      if (dup) {
        const all = await loadAttempts(db, eventId);
        const evNow = (await db.collection('events').findOne({ _id: eventId as never })) as unknown as EventDoc | null;
        return { status: 200, payload: { attempt: toAttemptView(dup as unknown as Record<string, unknown>), deduplicated: true, revision: Number(evNow?.revision) || 0, ranking: rankingOf(all) } };
      }
      await new Promise((r) => setTimeout(r, 10));
    }
    fail(409, 'REVISION_CONFLICT', '版本已过期', { currentRevision: Number(ev!.revision) || 0 });
  }

  // 6. 锁定校验：该选手该线路已有有效 top
  const locked = await db.collection('attempts').findOne({ eventId, athleteId, routeId, status: 'valid', kind: 'top' });
  if (locked) fail(409, 'ROUTE_LOCKED', '该选手此线路已完攀锁定', { currentRevision: Number(ev!.revision) || 0 });

  // 7. 条件更新推进 revision（失败即 409，区分冲突原因）
  const at = nowIso();
  const updated = (await events.findOneAndUpdate(
    { _id: eventId as never, revision: expectedRevision, status: 'open' },
    { $inc: { revision: 1 }, $set: { updatedAt: at } },
    { returnDocument: 'after' },
  )) as unknown as EventDoc | null;

  if (!updated) {
    // 同键并发：等赢家写入后回读原记录，返回 200 已去重
    for (let i = 0; i < 30; i++) {
      const dup = await db.collection('attempts').findOne({ eventId, idempotencyKey });
      if (dup) {
        const all = await loadAttempts(db, eventId);
        const evNow = (await events.findOne({ _id: eventId as never })) as unknown as EventDoc | null;
        return { status: 200, payload: { attempt: toAttemptView(dup as unknown as Record<string, unknown>), deduplicated: true, revision: Number(evNow?.revision) || 0, ranking: rankingOf(all) } };
      }
      await new Promise((r) => setTimeout(r, 10));
    }
    const fresh = (await events.findOne({ _id: eventId as never })) as unknown as EventDoc | null;
    // 若同 revision 下该线路已出现有效 top，按锁定报错（合同 6 的等价可观察结果）
    if (fresh && Number(fresh.revision) === expectedRevision && fresh.status === 'open') {
      const nowLocked = await db.collection('attempts').findOne({ eventId, athleteId, routeId, status: 'valid', kind: 'top' });
      if (nowLocked) fail(409, 'ROUTE_LOCKED', '该选手此线路已完攀锁定', { currentRevision: Number(fresh.revision) || 0 });
    }
    throw conflictFromEvent(fresh, expectedRevision);
  }

  const newLabel = Number(updated.revision);
  // 8. seq 原子分配（counters 按 eventId:athleteId:routeId $inc，作废不回收）
  const seq = await nextAttemptSeq(db, eventId, athleteId, routeId);
  const attemptId = randomUUID();
  const attemptDoc = {
    _id: attemptId as never,
    id: attemptId,
    eventId,
    athleteId,
    routeId,
    kind,
    seq,
    status: 'valid',
    idempotencyKey,
    recordedBy: actor,
    recordedAt: at,
    createdRevision: newLabel,
    statusHistory: [{ revision: newLabel, status: 'valid' }],
    auditLog: [],
  };
  try {
    await db.collection('attempts').insertOne(attemptDoc as never);
  } catch (err) {
    if (Number((err as { code?: number }).code) === 11000) {
      // 极端并发下同一键已被写入：回读原记录并返回去重（此次 rev 已 +1，属实现边界，记录原尝试）
      const dup = await db.collection('attempts').findOne({ eventId, idempotencyKey });
      if (dup) {
        const all = await loadAttempts(db, eventId);
        return { status: 200, payload: { attempt: toAttemptView(dup as unknown as Record<string, unknown>), deduplicated: true, revision: newLabel, ranking: rankingOf(all) } };
      }
    }
    throw err;
  }
  await appendOp(db, eventId, newLabel, 'attempt.create', updated);
  const all = await loadAttempts(db, eventId);
  return { status: 201, payload: { attempt: toAttemptView(attemptDoc as unknown as Record<string, unknown>), deduplicated: false, revision: newLabel, ranking: rankingOf(all) } };
}

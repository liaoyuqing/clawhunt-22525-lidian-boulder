// 仲裁（作废/恢复）、公示、定稿、CSV：条件更新 + 审计嵌入 tries + op 日志。
import { randomUUID } from 'node:crypto';
import type { Db } from 'mongodb';
import { fail } from './errors.js';
import { computeRanking, type AttemptHistoryDoc, type RankingRow } from './scoring.js';
import { ATHLETE_IDS, toAttemptView, type EventDoc } from './state.js';
import { appendOp, athleteRow, loadAttempts, nextAuditSeq, nowIso, rankingOf, requireExpectedRevision } from './mutations.js';

export function csvFromRanking(ranking: RankingRow[]): string {
  const lines = ['rank,athleteId,tops,zones,attempts'];
  for (const r of ranking) lines.push([r.rank, r.athleteId, r.tops, r.zones, r.attempts].join(','));
  return lines.join('\n') + '\n';
}

function normalizeReason(value: unknown): string {
  if (typeof value !== 'string') fail(400, 'VALIDATION_ERROR', 'reason 必须是字符串');
  const trimmed = (value as string).trim();
  if (trimmed.length < 1 || trimmed.length > 200) fail(400, 'VALIDATION_ERROR', 'reason 去空白后需 1–200 字符');
  return trimmed;
}

function oldStatusFromDoc(doc: Record<string, any>): string {
  return String(doc.status || 'valid');
}

async function bumpRevisionOrThrow(db: Db, eventId: string, expectedRevision: number): Promise<EventDoc> {
  const at = nowIso();
  const updated = (await db.collection('events').findOneAndUpdate(
    { _id: eventId as never, revision: expectedRevision, status: 'open' },
    { $inc: { revision: 1 }, $set: { updatedAt: at } },
    { returnDocument: 'after' },
  )) as unknown as EventDoc | null;
  if (!updated) {
    const fresh = (await db.collection('events').findOne({ _id: eventId as never })) as unknown as EventDoc | null;
    if (!fresh) fail(404, 'NOT_FOUND', '赛事不存在');
    const cr = Number(fresh!.revision) || 0;
    if (fresh!.status === 'final') fail(409, 'EVENT_FINALIZED', '赛事已定稿', { currentRevision: cr });
    if (fresh!.status === 'scheduled') fail(409, 'EVENT_NOT_OPEN', '赛事尚未开赛', { currentRevision: cr });
    fail(409, 'REVISION_CONFLICT', '版本已过期，请刷新后重试', { currentRevision: cr });
  }
  return updated as EventDoc;
}

async function precheckWritable(db: Db, eventId: string, expectedRevision: number): Promise<EventDoc> {
  const ev = (await db.collection('events').findOne({ _id: eventId as never })) as unknown as EventDoc | null;
  if (!ev) fail(404, 'NOT_FOUND', '赛事不存在');
  if (ev!.status === 'final') fail(409, 'EVENT_FINALIZED', '赛事已定稿，禁止修改', { currentRevision: Number(ev!.revision) || 0 });
  if (ev!.status === 'scheduled') fail(409, 'EVENT_NOT_OPEN', '赛事尚未开赛', { currentRevision: Number(ev!.revision) || 0 });
  if (Number(ev!.revision) !== expectedRevision) fail(409, 'REVISION_CONFLICT', '版本已过期', { currentRevision: Number(ev!.revision) || 0 });
  return ev!;
}

function auditSeqOf(doc: Record<string, any>): number {
  return Number(doc._seq || 0);
}

// ---------- 作废 ----------
export async function voidAttempt(db: Db, eventId: string, attemptId: string, body: Record<string, unknown>, actor: string): Promise<Record<string, unknown>> {
  const reason = normalizeReason(body?.reason);
  const expectedRevision = requireExpectedRevision(body);
  const ev = await precheckWritable(db, eventId, expectedRevision);

  const attempt = (await db.collection('attempts').findOne({ _id: attemptId as never, eventId })) as unknown as Record<string, any> | null;
  if (!attempt) fail(404, 'NOT_FOUND', '尝试不存在');
  if (attempt!.status !== 'valid') fail(409, 'INVALID_STATE', '尝试已作废', { currentRevision: Number(ev.revision) || 0 });

  const updated = await bumpRevisionOrThrow(db, eventId, expectedRevision);
  const newRev = Number(updated.revision);
  const at = nowIso();

  const beforeRanking = rankingOf(await loadAttempts(db, eventId));
  const beforeRow = athleteRow(beforeRanking, String(attempt!.athleteId));

  const changed = (await db.collection('attempts').findOneAndUpdate(
    { _id: attemptId as never, eventId, status: 'valid' },
    {
      $set: { status: 'voided', voidedBy: actor, voidedAt: at, voidReason: reason },
      $push: { statusHistory: { revision: newRev, status: 'voided' } } as never,
    },
    { returnDocument: 'after' },
  )) as unknown as Record<string, any> | null;
  if (!changed) fail(409, 'INVALID_STATE', '尝试状态已变化', { currentRevision: newRev });

  const afterRanking = rankingOf(await loadAttempts(db, eventId));
  const afterRow = athleteRow(afterRanking, String(attempt!.athleteId));
  const auditId = randomUUID();
  const seq = await nextAuditSeq(db);
  const audit = {
    id: auditId,
    eventId,
    attemptId,
    action: 'void' as const,
    actor,
    at,
    reason,
    before: { status: 'valid', athlete: { tops: beforeRow.tops, zones: beforeRow.zones, attempts: beforeRow.attempts, rank: beforeRow.rank } },
    after: { status: 'voided', athlete: { tops: afterRow.tops, zones: afterRow.zones, attempts: afterRow.attempts, rank: afterRow.rank } },
    _seq: seq,
  };
  await db.collection('attempts').updateOne({ _id: attemptId as never }, { $push: { auditLog: audit } as never });
  await appendOp(db, eventId, newRev, 'attempt.void', updated);
  const { _seq, ...auditView } = audit;
  return { attempt: toAttemptView(changed as Record<string, unknown>), audit: auditView, revision: newRev, ranking: afterRanking };
}

// ---------- 恢复 ----------
export async function restoreAttempt(db: Db, eventId: string, attemptId: string, body: Record<string, unknown>, actor: string): Promise<Record<string, unknown>> {
  const reason = normalizeReason(body?.reason);
  const expectedRevision = requireExpectedRevision(body);
  const ev = await precheckWritable(db, eventId, expectedRevision);

  const attempt = (await db.collection('attempts').findOne({ _id: attemptId as never, eventId })) as unknown as Record<string, any> | null;
  if (!attempt) fail(404, 'NOT_FOUND', '尝试不存在');
  if (attempt!.status !== 'voided') fail(409, 'INVALID_STATE', '尝试并非已作废状态', { currentRevision: Number(ev.revision) || 0 });

  if (attempt!.kind === 'top') {
    const other = await db.collection('attempts').findOne({
      eventId, athleteId: attempt!.athleteId, routeId: attempt!.routeId, status: 'valid', kind: 'top', _id: { $ne: attemptId },
    } as never);
    if (other) fail(409, 'RESTORE_CONFLICT', '该选手此线路已有另一条有效完攀，不能恢复', { currentRevision: Number(ev.revision) || 0 });
  }

  const updated = await bumpRevisionOrThrow(db, eventId, expectedRevision);
  const newRev = Number(updated.revision);
  const at = nowIso();

  const beforeRanking = rankingOf(await loadAttempts(db, eventId));
  const beforeRow = athleteRow(beforeRanking, String(attempt!.athleteId));

  const changed = (await db.collection('attempts').findOneAndUpdate(
    { _id: attemptId as never, eventId, status: 'voided' },
    {
      $set: { status: 'valid' },
      $unset: { voidedBy: '', voidedAt: '', voidReason: '' },
      $push: { statusHistory: { revision: newRev, status: 'valid' } } as never,
    },
    { returnDocument: 'after' },
  )) as unknown as Record<string, any> | null;
  if (!changed) fail(409, 'INVALID_STATE', '尝试状态已变化', { currentRevision: newRev });

  const afterRanking = rankingOf(await loadAttempts(db, eventId));
  const afterRow = athleteRow(afterRanking, String(attempt!.athleteId));
  const auditId = randomUUID();
  const seq = await nextAuditSeq(db);
  const audit = {
    id: auditId,
    eventId,
    attemptId,
    action: 'restore' as const,
    actor,
    at,
    reason,
    before: { status: 'voided', athlete: { tops: beforeRow.tops, zones: beforeRow.zones, attempts: beforeRow.attempts, rank: beforeRow.rank } },
    after: { status: 'valid', athlete: { tops: afterRow.tops, zones: afterRow.zones, attempts: afterRow.attempts, rank: afterRow.rank } },
    _seq: seq,
  };
  await db.collection('attempts').updateOne({ _id: attemptId as never }, { $push: { auditLog: audit } as never });
  await appendOp(db, eventId, newRev, 'attempt.restore', updated);
  const { _seq, ...auditView } = audit;
  return { attempt: toAttemptView(changed as Record<string, unknown>), audit: auditView, revision: newRev, ranking: afterRanking };
}

// ---------- 公示 ----------
export async function publishEvent(db: Db, eventId: string, body: Record<string, unknown>): Promise<Record<string, unknown>> {
  const expectedRevision = requireExpectedRevision(body);
  await precheckWritable(db, eventId, expectedRevision);

  const at = nowIso();
  const updated = (await db.collection('events').findOneAndUpdate(
    { _id: eventId as never, revision: expectedRevision, status: 'open' },
    { $inc: { revision: 1 }, $set: { publishedRevision: expectedRevision + 1, publishedAt: at, updatedAt: at } },
    { returnDocument: 'after' },
  )) as unknown as EventDoc | null;
  if (!updated) {
    const fresh = (await db.collection('events').findOne({ _id: eventId as never })) as unknown as EventDoc | null;
    if (fresh?.status === 'final') fail(409, 'EVENT_FINALIZED', '赛事已定稿', { currentRevision: Number(fresh.revision) || 0 });
    fail(409, 'REVISION_CONFLICT', '版本已过期', { currentRevision: Number(fresh?.revision) || 0 });
  }
  const newRev = Number(updated!.revision);
  const ranking = rankingOf(await loadAttempts(db, eventId));
  const snap = {
    eventId,
    publishedRevision: newRev,
    publishedAt: at,
    finalized: false,
    ranking,
  };
  await db.collection('publishedSnapshots').updateOne(
    { eventId, publishedRevision: newRev },
    { $setOnInsert: snap },
    { upsert: true },
  );
  await appendOp(db, eventId, newRev, 'event.publish', updated!);
  return { revision: newRev, publishedRevision: newRev, publishedAt: at, ranking };
}

// ---------- 定稿 ----------
export async function finalizeEvent(db: Db, eventId: string, body: Record<string, unknown>): Promise<Record<string, unknown>> {
  const expectedRevision = requireExpectedRevision(body);
  const ev = await precheckWritable(db, eventId, expectedRevision);

  if (ev.publishedRevision === null || ev.publishedRevision === undefined || Number(ev.publishedRevision) !== Number(ev.revision)) {
    fail(409, 'UNPUBLISHED_CHANGES', '存在未公示改动，不能定稿', { currentRevision: Number(ev.revision) || 0 });
  }

  const at = nowIso();
  const newRev = expectedRevision + 1;
  const updated = (await db.collection('events').findOneAndUpdate(
    { _id: eventId as never, revision: expectedRevision, status: 'open', publishedRevision: expectedRevision },
    { $inc: { revision: 1 }, $set: { status: 'final', finalized: true, publishedRevision: newRev, publishedAt: at, updatedAt: at } },
    { returnDocument: 'after' },
  )) as unknown as EventDoc | null;
  if (!updated) {
    const fresh = (await db.collection('events').findOne({ _id: eventId as never })) as unknown as EventDoc | null;
    if (fresh?.status === 'final') fail(409, 'EVENT_FINALIZED', '赛事已定稿', { currentRevision: Number(fresh.revision) || 0 });
    fail(409, 'REVISION_CONFLICT', '版本已过期', { currentRevision: Number(fresh?.revision) || 0 });
  }

  const ranking = rankingOf(await loadAttempts(db, eventId));
  await db.collection('publishedSnapshots').updateOne(
    { eventId, publishedRevision: newRev },
    { $setOnInsert: { eventId, publishedRevision: newRev, publishedAt: at, finalized: true, ranking } },
    { upsert: true },
  );
  await appendOp(db, eventId, newRev, 'event.finalize', updated!);
  return { revision: newRev, status: 'final', finalized: true, publishedRevision: newRev, ranking };
}

// ---------- 观众榜（公开） ----------
export async function publicBoard(db: Db, eventId: string): Promise<Record<string, unknown>> {
  const ev = (await db.collection('events').findOne({ _id: eventId as never })) as unknown as EventDoc | null;
  if (!ev) fail(404, 'NOT_FOUND', '赛事不存在');
  const snaps = await db.collection('publishedSnapshots').find({ eventId }).sort({ publishedRevision: -1 }).limit(1).toArray();
  if (snaps.length === 0) {
    return { published: false, event: { id: String(ev!._id), title: ev!.title }, ranking: [] };
  }
  const snap = snaps[0] as unknown as Record<string, any>;
  return {
    published: true,
    event: { id: String(ev!._id), title: ev!.title },
    revision: snap.publishedRevision,
    publishedRevision: snap.publishedRevision,
    publishedAt: snap.publishedAt,
    finalized: !!snap.finalized,
    ranking: snap.ranking,
  };
}

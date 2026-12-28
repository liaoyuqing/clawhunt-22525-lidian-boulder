// 参考解 HTTP 路由：写操作在 MongoDB 事务内校验 expectedRevision、追加尝试/写审计、推进版本并写入 outbox（streamEvents / publishedEvents）；
// 中继进程读取 outbox 分发 SSE；SSE 端直接读 outbox 做 Last-Event-ID 历史补发。
import express, { type Request, type Response, type NextFunction } from 'express';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import type { ClientSession, Db } from 'mongodb';
import { authenticate, signToken, verifyToken, type SessionUser } from './auth.js';
import type { Hub } from './sse.js';
import {
  AppError, EVENT_ID, assertAttemptInput, assertExpectedRevision, assertReason, computeRanking, csvFromRanking,
  makeAudit, newAttemptId, nowIso, publicPayload, rowOf, toAttemptView, toAuditView, workingPayload,
} from './domain.js';

type Authed = Request & { user?: SessionUser };

function wrap(fn: (req: Authed, res: Response) => Promise<void>) {
  return (req: Request, res: Response, next: NextFunction): void => { fn(req as Authed, res).catch(next); };
}

function lastEventIdOf(req: Request): number | null {
  const raw = req.header('last-event-id') ?? req.query.lastEventId;
  if (raw === undefined || raw === null || raw === '') return null;
  const value = Array.isArray(raw) ? raw[0] : raw;
  const n = Number(value);
  return Number.isInteger(n) && n >= 0 ? n : null;
}

export async function createApp(db: Db, hub: Hub): Promise<express.Express> {
  const app = express();
  app.disable('x-powered-by');
  app.use(express.json({ limit: '1mb' }));

  const users = db.collection('users');
  const events = db.collection('events');
  const attempts = db.collection('attempts');
  const streamEvents = db.collection('streamEvents');
  const publishedEvents = db.collection('publishedEvents');
  const audits = db.collection('audits');
  const publishedBoards = db.collection('publishedBoards');

  async function runTxn<T>(fn: (session: ClientSession) => Promise<T>): Promise<T> {
    const session = db.client.startSession();
    try {
      let result: T | undefined;
      await session.withTransaction(async () => { result = await fn(session); });
      return result as T;
    } finally { await session.endSession(); }
  }

  async function rankingNow(eventId: string, session?: ClientSession): Promise<any[]> {
    const docs = await attempts.find({ eventId }, session ? { session } : {}).toArray();
    return computeRanking(docs.map((d) => toAttemptView(d)));
  }

  const requireAuth = (req: Request, res: Response, next: NextFunction): void => {
    const headerToken = req.header('x-session-token');
    const queryToken = typeof req.query.token === 'string' ? req.query.token : undefined;
    const user = verifyToken(headerToken || queryToken || '');
    if (!user) { res.status(401).json({ error: { code: 'UNAUTHENTICATED', message: '需要登录' } }); return; }
    (req as Authed).user = user;
    next();
  };

  // ── 公开接口 ────────────────────────────────────────────────────────────
  app.get('/api/health', wrap(async (_req, res) => {
    try { await db.command({ ping: 1 }); res.json({ ok: true, db: true, service: 'lidian-boulder' }); }
    catch { res.status(503).json({ ok: false, db: false, service: 'lidian-boulder' }); }
  }));

  app.post('/api/login', wrap(async (req, res) => {
    const username = typeof req.body?.username === 'string' ? req.body.username : '';
    const passphrase = typeof req.body?.passphrase === 'string' ? req.body.passphrase : '';
    const user = await authenticate(db, username, passphrase);
    if (!user) throw new AppError(401, 'INVALID_CREDENTIALS', '用户名或口令不正确');
    res.json({ token: signToken(user), user });
  }));

  app.get('/api/public/events/:eventId/board', wrap(async (req, res) => {
    const eventId = String(req.params.eventId);
    const ev = await events.findOne({ _id: eventId as never });
    if (!ev) throw new AppError(404, 'NOT_FOUND', '赛事不存在');
    const pub = await publishedBoards.findOne({ _id: eventId as never });
    if (!pub) { res.json({ published: false, event: { id: eventId, title: ev.title }, ranking: [] }); return; }
    res.json({
      published: true, event: { id: eventId, title: ev.title }, revision: pub.publishedRevision, publishedRevision: pub.publishedRevision,
      publishedAt: pub.publishedAt, finalized: !!pub.finalized, ranking: pub.ranking,
    });
  }));

  // 公示流（公开）：读 publishedEvents 做补发，随后订阅内存事件。
  app.get('/api/public/events/:eventId/stream', wrap(async (req, res) => {
    const eventId = String(req.params.eventId);
    const ev = await events.findOne({ _id: eventId as never });
    if (!ev) throw new AppError(404, 'NOT_FOUND', '赛事不存在');
    res.status(200);
    res.setHeader('Content-Type', 'text/event-stream; charset=utf-8');
    res.setHeader('Cache-Control', 'no-cache, no-transform');
    res.setHeader('Connection', 'keep-alive');
    res.setHeader('X-Accel-Buffering', 'no');
    res.flushHeaders();
    const last = lastEventIdOf(req);
    const queue: any[] = [];
    let lastSent = -1;
    let replaying = true;
    let closed = false;
    const send = (payload: any): void => {
      const rev = Number(payload?.publishedRevision);
      if (!Number.isInteger(rev) || rev <= lastSent) return;
      lastSent = rev;
      res.write('id: ' + rev + '\nevent: published\ndata: ' + JSON.stringify(payload) + '\n\n');
    };
    const unsub = hub.subscribe('public', eventId, (payload) => { if (replaying) queue.push(payload); else send(payload); });
    res.write('retry: 1000\n\n');
    const docs = await publishedEvents.find({ eventId }).sort({ publishedRevision: 1 }).toArray();
    if (last === null) { if (docs.length) send(docs[docs.length - 1].payload); }
    else { for (const d of docs) if (Number(d.publishedRevision) > last) send(d.payload); }
    replaying = false;
    for (const p of queue) send(p);
    queue.length = 0;
    const hb = setInterval(() => { if (!closed) res.write(': ping\n\n'); }, 15000);
    hb.unref?.();
    req.on('close', () => { closed = true; clearInterval(hb); unsub(); });
  }));

  // ── 工作版接口 ──────────────────────────────────────────────────────────
  app.get('/api/events/:eventId', requireAuth, wrap(async (req, res) => {
    const eventId = String(req.params.eventId);
    const user = (req as Authed).user!;
    const ev = await events.findOne({ _id: eventId as never });
    if (!ev) throw new AppError(404, 'NOT_FOUND', '赛事不存在');
    const allAttempts = await attempts.find({ eventId }).sort({ athleteId: 1, routeId: 1, seq: 1 }).toArray();
    const isChief = user.role === 'chief';
    const visible = isChief ? allAttempts : allAttempts.filter((a) => user.assignedRoutes.includes(a.routeId));
    const allAudits = isChief ? await audits.find({ eventId }).sort({ at: 1, _id: 1 }).toArray() : [];
    const routes = isChief ? (ev.routes || []) : (ev.routes || []).filter((r: any) => user.assignedRoutes.includes(r.routeId));
    res.json({
      event: { id: ev._id, title: ev.title, status: ev.status, finalized: !!ev.finalized, revision: ev.revision, publishedRevision: ev.publishedRevision ?? null, publishedAt: ev.publishedAt ?? null },
      athletes: ev.athletes || [],
      routes,
      revision: ev.revision, status: ev.status, finalized: !!ev.finalized, publishedRevision: ev.publishedRevision ?? null,
      ranking: isChief ? computeRanking(allAttempts.map((d) => toAttemptView(d))) : [],
      attempts: visible.map((d) => toAttemptView(d)),
      audits: allAudits.map((d) => toAuditView(d)),
    });
  }));

  app.post('/api/events/:eventId/open', requireAuth, wrap(async (req, res) => {
    const eventId = String(req.params.eventId);
    const user = (req as Authed).user!;
    const expectedRevision = assertExpectedRevision(req.body);
    if (user.role !== 'chief') throw new AppError(403, 'FORBIDDEN', '仅裁判长可开赛');
    const result = await runTxn(async (session) => {
      const ev = await events.findOne({ _id: eventId as never }, { session });
      if (!ev) throw new AppError(404, 'NOT_FOUND', '赛事不存在');
      if (ev.finalized || ev.status === 'final') throw new AppError(409, 'EVENT_FINALIZED', '赛事已定稿', ev.revision);
      if (ev.status !== 'scheduled') throw new AppError(409, 'INVALID_STATE', '只能从未开赛状态开赛', ev.revision);
      if (expectedRevision !== ev.revision) throw new AppError(409, 'REVISION_CONFLICT', '版本已过期', ev.revision);
      const newRev = ev.revision + 1;
      const upd = await events.updateOne({ _id: eventId as never, revision: ev.revision }, { $set: { status: 'open', openedAt: nowIso(), revision: newRev } }, { session });
      if (upd.modifiedCount !== 1) throw new AppError(409, 'REVISION_CONFLICT', '版本已过期', ev.revision);
      const ev2 = { ...ev, status: 'open', revision: newRev };
      await streamEvents.insertOne({ eventId, revision: newRev, payload: workingPayload(ev2, []), dispatched: false, createdAt: nowIso() }, { session });
      return { revision: newRev, status: 'open' };
    });
    res.json(result);
  }));

  app.post('/api/events/:eventId/attempts', requireAuth, wrap(async (req, res) => {
    const eventId = String(req.params.eventId);
    const user = (req as Authed).user!;
    const input = assertAttemptInput(req.body);
    const expectedRevision = assertExpectedRevision(req.body);
    if (user.role !== 'chief' && !(user.role === 'judge' && user.assignedRoutes.includes(input.routeId))) throw new AppError(403, 'FORBIDDEN', '无权记录该线路');

    const replay = async (doc: any): Promise<void> => {
      const ev = await events.findOne({ _id: eventId as never });
      res.json({ attempt: toAttemptView(doc), deduplicated: true, revision: ev?.revision ?? 0, ranking: await rankingNow(eventId) });
    };

    const existing = await attempts.findOne({ eventId, idempotencyKey: input.idempotencyKey });
    if (existing) { await replay(existing); return; }

    let outcome: any;
    try {
      outcome = await runTxn(async (session) => {
        const ev = await events.findOne({ _id: eventId as never }, { session });
        if (!ev) throw new AppError(404, 'NOT_FOUND', '赛事不存在');
        const dup = await attempts.findOne({ eventId, idempotencyKey: input.idempotencyKey }, { session });
        if (dup) return { dedup: true, attemptDoc: dup };
        if (ev.finalized || ev.status === 'final') throw new AppError(409, 'EVENT_FINALIZED', '赛事已定稿', ev.revision);
        if (ev.status !== 'open') throw new AppError(409, 'EVENT_NOT_OPEN', '赛事未开赛', ev.revision);
        if (expectedRevision !== ev.revision) throw new AppError(409, 'REVISION_CONFLICT', '版本已过期', ev.revision);
        const top = await attempts.findOne({ eventId, athleteId: input.athleteId, routeId: input.routeId, kind: 'top', status: 'valid' }, { session });
        if (top) throw new AppError(409, 'ROUTE_LOCKED', '该选手该线路已完攀锁定', ev.revision);
        const last = await attempts.find({ eventId, athleteId: input.athleteId, routeId: input.routeId }, { session }).sort({ seq: -1 }).limit(1).toArray();
        const seq = (last[0]?.seq ?? 0) + 1;
        const doc = {
          _id: newAttemptId() as never, eventId, athleteId: input.athleteId, routeId: input.routeId, kind: input.kind, seq,
          status: 'valid', idempotencyKey: input.idempotencyKey, recordedBy: user.username, recordedAt: nowIso(),
        };
        await attempts.insertOne(doc, { session });
        const newRev = ev.revision + 1;
        const upd = await events.updateOne({ _id: eventId as never, revision: ev.revision }, { $set: { revision: newRev } }, { session });
        if (upd.modifiedCount !== 1) throw new AppError(409, 'REVISION_CONFLICT', '版本已过期', ev.revision);
        const ranking = await rankingNow(eventId, session);
        await streamEvents.insertOne({ eventId, revision: newRev, payload: workingPayload({ ...ev, revision: newRev }, ranking), dispatched: false, createdAt: nowIso() }, { session });
        return { dedup: false, attemptDoc: doc, revision: newRev, ranking };
      });
    } catch (err: any) {
      const dup = await attempts.findOne({ eventId, idempotencyKey: input.idempotencyKey });
      if (dup) { await replay(dup); return; }
      throw err;
    }
    if (outcome.dedup) { await replay(outcome.attemptDoc); return; }
    res.status(201).json({ attempt: toAttemptView(outcome.attemptDoc), deduplicated: false, revision: outcome.revision, ranking: outcome.ranking });
  }));

  function arbitration(action: 'void' | 'restore') {
    return wrap(async (req, res) => {
      const eventId = String(req.params.eventId);
      const user = (req as Authed).user!;
      const expectedRevision = assertExpectedRevision(req.body);
      const reason = assertReason(req.body);
      if (user.role !== 'chief') throw new AppError(403, 'FORBIDDEN', '仅裁判长可仲裁改判');
      const attemptId = String(req.params.attemptId);
      const result = await runTxn(async (session) => {
        const ev = await events.findOne({ _id: eventId as never }, { session });
        if (!ev) throw new AppError(404, 'NOT_FOUND', '赛事不存在');
        if (ev.finalized || ev.status === 'final') throw new AppError(409, 'EVENT_FINALIZED', '赛事已定稿', ev.revision);
        if (ev.status !== 'open') throw new AppError(409, 'EVENT_NOT_OPEN', '赛事未开赛', ev.revision);
        if (expectedRevision !== ev.revision) throw new AppError(409, 'REVISION_CONFLICT', '版本已过期', ev.revision);
        const doc = await attempts.findOne({ _id: attemptId as never, eventId }, { session });
        if (!doc) throw new AppError(404, 'NOT_FOUND', '尝试不存在');
        const beforeStatus = String(doc.status);
        if (action === 'void' && beforeStatus !== 'valid') throw new AppError(409, 'INVALID_STATE', '该尝试已作废');
        if (action === 'restore' && beforeStatus !== 'voided') throw new AppError(409, 'INVALID_STATE', '该尝试未被作废');
        if (action === 'restore' && doc.kind === 'top') {
          const other = await attempts.findOne({ eventId, athleteId: doc.athleteId, routeId: doc.routeId, kind: 'top', status: 'valid', _id: { $ne: doc._id } }, { session });
          if (other) throw new AppError(409, 'RESTORE_CONFLICT', '该线路已有另一条有效完攀');
        }
        const beforeAll = await attempts.find({ eventId }, { session }).toArray();
        const rankingBefore = computeRanking(beforeAll.map((d) => toAttemptView(d)));
        const athleteBefore = rowOf(rankingBefore, doc.athleteId);
        const at = nowIso();
        if (action === 'void') {
          await attempts.updateOne({ _id: doc._id }, { $set: { status: 'voided', voidedBy: user.username, voidedAt: at, voidReason: reason } }, { session });
        } else {
          await attempts.updateOne({ _id: doc._id }, { $set: { status: 'valid' }, $unset: { voidedBy: '', voidedAt: '', voidReason: '' } }, { session });
        }
        const afterDoc = await attempts.findOne({ _id: doc._id }, { session });
        const afterAll = await attempts.find({ eventId }, { session }).toArray();
        const rankingAfter = computeRanking(afterAll.map((d) => toAttemptView(d)));
        const athleteAfter = rowOf(rankingAfter, doc.athleteId);
        const audit = makeAudit({
          eventId, attemptId, action, actor: user.username, at, reason,
          before: { status: beforeStatus as any, athlete: athleteBefore },
          after: { status: String(afterDoc!.status) as any, athlete: athleteAfter },
        });
        await audits.insertOne({ ...audit, _id: audit.id as never }, { session });
        const newRev = ev.revision + 1;
        const upd = await events.updateOne({ _id: eventId as never, revision: ev.revision }, { $set: { revision: newRev } }, { session });
        if (upd.modifiedCount !== 1) throw new AppError(409, 'REVISION_CONFLICT', '版本已过期', ev.revision);
        await streamEvents.insertOne({ eventId, revision: newRev, payload: workingPayload({ ...ev, revision: newRev }, rankingAfter), dispatched: false, createdAt: at }, { session });
        return { attempt: toAttemptView(afterDoc), audit, revision: newRev, ranking: rankingAfter };
      });
      res.json(result);
    });
  }
  app.post('/api/events/:eventId/attempts/:attemptId/void', requireAuth, arbitration('void'));
  app.post('/api/events/:eventId/attempts/:attemptId/restore', requireAuth, arbitration('restore'));

  app.post('/api/events/:eventId/publish', requireAuth, wrap(async (req, res) => {
    const eventId = String(req.params.eventId);
    const user = (req as Authed).user!;
    const expectedRevision = assertExpectedRevision(req.body);
    if (user.role !== 'chief') throw new AppError(403, 'FORBIDDEN', '仅裁判长可公示');
    const result = await runTxn(async (session) => {
      const ev = await events.findOne({ _id: eventId as never }, { session });
      if (!ev) throw new AppError(404, 'NOT_FOUND', '赛事不存在');
      if (ev.finalized || ev.status === 'final') throw new AppError(409, 'EVENT_FINALIZED', '赛事已定稿', ev.revision);
      if (ev.status !== 'open') throw new AppError(409, 'EVENT_NOT_OPEN', '赛事未开赛', ev.revision);
      if (expectedRevision !== ev.revision) throw new AppError(409, 'REVISION_CONFLICT', '版本已过期', ev.revision);
      const ranking = await rankingNow(eventId, session);
      const newRev = ev.revision + 1;
      const at = nowIso();
      const upd = await events.updateOne({ _id: eventId as never, revision: ev.revision }, { $set: { revision: newRev, publishedRevision: newRev, publishedAt: at } }, { session });
      if (upd.modifiedCount !== 1) throw new AppError(409, 'REVISION_CONFLICT', '版本已过期', ev.revision);
      const pubDoc = { _id: eventId as never, eventId, publishedRevision: newRev, publishedAt: at, finalized: false, ranking };
      await publishedBoards.replaceOne({ _id: eventId as never }, pubDoc, { upsert: true, session });
      await publishedEvents.insertOne({ eventId, publishedRevision: newRev, payload: publicPayload(pubDoc), dispatched: false, createdAt: at }, { session });
      await streamEvents.insertOne({ eventId, revision: newRev, payload: workingPayload({ ...ev, revision: newRev, publishedRevision: newRev, publishedAt: at }, ranking), dispatched: false, createdAt: at }, { session });
      return { revision: newRev, publishedRevision: newRev, publishedAt: at, ranking };
    });
    res.json(result);
  }));

  app.post('/api/events/:eventId/finalize', requireAuth, wrap(async (req, res) => {
    const eventId = String(req.params.eventId);
    const user = (req as Authed).user!;
    const expectedRevision = assertExpectedRevision(req.body);
    if (user.role !== 'chief') throw new AppError(403, 'FORBIDDEN', '仅裁判长可定稿');
    const result = await runTxn(async (session) => {
      const ev = await events.findOne({ _id: eventId as never }, { session });
      if (!ev) throw new AppError(404, 'NOT_FOUND', '赛事不存在');
      if (ev.finalized || ev.status === 'final') throw new AppError(409, 'EVENT_FINALIZED', '赛事已定稿', ev.revision);
      if (ev.status !== 'open') throw new AppError(409, 'EVENT_NOT_OPEN', '赛事未开赛', ev.revision);
      if (expectedRevision !== ev.revision) throw new AppError(409, 'REVISION_CONFLICT', '版本已过期', ev.revision);
      const pub = await publishedBoards.findOne({ _id: eventId as never }, { session });
      if (!pub || Number(pub.publishedRevision) !== ev.revision) throw new AppError(409, 'UNPUBLISHED_CHANGES', '存在尚未公示的改动，请先公示', ev.revision);
      const ranking = await rankingNow(eventId, session);
      const newRev = ev.revision + 1;
      const at = nowIso();
      const upd = await events.updateOne({ _id: eventId as never, revision: ev.revision }, { $set: { revision: newRev, status: 'final', finalized: true, publishedRevision: newRev, publishedAt: at } }, { session });
      if (upd.modifiedCount !== 1) throw new AppError(409, 'REVISION_CONFLICT', '版本已过期', ev.revision);
      const pubDoc = { _id: eventId as never, eventId, publishedRevision: newRev, publishedAt: at, finalized: true, ranking };
      await publishedBoards.replaceOne({ _id: eventId as never }, pubDoc, { upsert: true, session });
      await publishedEvents.insertOne({ eventId, publishedRevision: newRev, payload: publicPayload(pubDoc), dispatched: false, createdAt: at }, { session });
      await streamEvents.insertOne({ eventId, revision: newRev, payload: workingPayload({ ...ev, revision: newRev, status: 'final', finalized: true, publishedRevision: newRev, publishedAt: at }, ranking), dispatched: false, createdAt: at }, { session });
      return { revision: newRev, status: 'final', finalized: true, publishedRevision: newRev, ranking };
    });
    res.json(result);
  }));

  app.get('/api/events/:eventId/export.csv', requireAuth, wrap(async (req, res) => {
    const eventId = String(req.params.eventId);
    const ev = await events.findOne({ _id: eventId as never });
    if (!ev) throw new AppError(404, 'NOT_FOUND', '赛事不存在');
    const ranking = await rankingNow(eventId);
    res.setHeader('Content-Type', 'text/csv; charset=utf-8');
    res.setHeader('Content-Disposition', 'attachment; filename="' + eventId + '.csv"');
    res.send(csvFromRanking(ranking));
  }));

  // 工作版 SSE：先订阅（缓存）→ 读 outbox 补发 → 冲刷缓存 → 持续推送。
  app.get('/api/events/:eventId/stream', requireAuth, wrap(async (req, res) => {
    const eventId = String(req.params.eventId);
    const ev = await events.findOne({ _id: eventId as never });
    if (!ev) throw new AppError(404, 'NOT_FOUND', '赛事不存在');
    res.status(200);
    res.setHeader('Content-Type', 'text/event-stream; charset=utf-8');
    res.setHeader('Cache-Control', 'no-cache, no-transform');
    res.setHeader('Connection', 'keep-alive');
    res.setHeader('X-Accel-Buffering', 'no');
    res.flushHeaders();
    const last = lastEventIdOf(req);
    const queue: any[] = [];
    let lastSent = -1;
    let replaying = true;
    let closed = false;
    const send = (payload: any): void => {
      const rev = Number(payload?.revision);
      if (!Number.isInteger(rev) || rev <= lastSent) return;
      lastSent = rev;
      res.write('id: ' + rev + '\nevent: ranking\ndata: ' + JSON.stringify(payload) + '\n\n');
    };
    const unsub = hub.subscribe('working', eventId, (payload) => { if (replaying) queue.push(payload); else send(payload); });
    res.write('retry: 1000\n\n');
    const docs = await streamEvents.find({ eventId }).sort({ revision: 1 }).toArray();
    if (last === null) { if (docs.length) send(docs[docs.length - 1].payload); }
    else { for (const d of docs) if (Number(d.revision) > last) send(d.payload); }
    replaying = false;
    for (const p of queue) send(p);
    queue.length = 0;
    const hb = setInterval(() => { if (!closed) res.write(': ping\n\n'); }, 15000);
    hb.unref?.();
    req.on('close', () => { closed = true; clearInterval(hb); unsub(); });
  }));

  // API 404 与静态资源（SPA 回退到 index.html）。
  app.use('/api', (_req, res) => { res.status(404).json({ error: { code: 'NOT_FOUND', message: '接口不存在' } }); });
  const here = path.dirname(fileURLToPath(import.meta.url));
  const webDist = path.resolve(here, '..', 'web', 'dist');
  app.use(express.static(webDist));
  app.get(/^(?!\/api\/).*/, (_req, res) => { res.sendFile(path.join(webDist, 'index.html')); });

  app.use((err: any, _req: Request, res: Response, _next: NextFunction) => {
    if (res.headersSent) { try { res.end(); } catch { /* 已断开 */ } return; }
    if (err instanceof AppError) {
      const body: any = { error: { code: err.code, message: err.message } };
      if (err.currentRevision !== undefined) body.error.currentRevision = err.currentRevision;
      res.status(err.status).json(body); return;
    }
    if (err?.type === 'entity.parse.failed') { res.status(400).json({ error: { code: 'VALIDATION_ERROR', message: '请求体不是合法 JSON' } }); return; }
    if (err?.code === 11000) { res.status(409).json({ error: { code: 'INVALID_STATE', message: '并发写入冲突，请重试' } }); return; }
    res.status(500).json({ error: { code: 'INTERNAL_ERROR', message: String(err?.message || '服务端错误') } });
  });
  return app;
}

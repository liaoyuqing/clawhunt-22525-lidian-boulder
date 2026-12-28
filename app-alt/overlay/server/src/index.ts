// 替代解（alt）服务端入口：Express + MongoDB。无多文档事务：
// 唯一索引幂等 + 条件更新版本 + op 日志 + 游标投影读模型 + 读模型 SSE。
import express, { type NextFunction, type Request, type Response } from 'express';
import { MongoClient, type Db } from 'mongodb';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { authenticate, signToken, tokenFromRequest, verifyPassphrase, verifyToken, type SessionUser } from './auth.js';
import { ensureIndexes } from './db.js';
import { HttpError, sendHttpError } from './errors.js';
import { addAttempt, getAudits, loadAttempts, openEvent, rankingOf } from './mutations.js';
import { rebuildMissingReadModels, startProjector } from './projector.js';
import { computeRanking } from './scoring.js';
import {
  ATHLETE_IDS, athletesView, eventSummary, findEvent, routesView, sortAttempts, toAttemptView, type EventDoc,
} from './state.js';
import { handlePublishedStream, handleWorkStream } from './sse.js';
import { csvFromRanking, finalizeEvent, publicBoard, publishEvent, restoreAttempt, voidAttempt } from './workflow.js';

type Handler = (req: Request, res: Response) => Promise<void> | void;

function wrap(handler: Handler) {
  return (req: Request, res: Response, next: NextFunction): void => {
    Promise.resolve(handler(req, res)).catch(next);
  };
}

function bodyObj(req: Request): Record<string, unknown> {
  return (req.body && typeof req.body === 'object' ? req.body : {}) as Record<string, unknown>;
}

function requireChief(req: Request, res: Response): SessionUser | null {
  const user = (req as Request & { user?: SessionUser }).user;
  if (!user) { res.status(401).json({ error: { code: 'UNAUTHENTICATED', message: '需要登录' } }); return null; }
  if (user.role !== 'chief') { res.status(403).json({ error: { code: 'FORBIDDEN', message: '仅裁判长可执行此操作' } }); return null; }
  return user;
}

export async function createAltApp(db: Db): Promise<express.Express> {
  const app = express();
  app.use(express.json({ limit: '1mb' }));

  app.get('/api/health', wrap(async (_req, res) => {
    try {
      await db.command({ ping: 1 });
      res.json({ ok: true, db: true, service: 'lidian-boulder' });
    } catch {
      res.status(503).json({ ok: false, db: false, service: 'lidian-boulder' });
    }
  }));

  app.post('/api/login', wrap(async (req, res) => {
    const body = bodyObj(req);
    const username = typeof body.username === 'string' ? body.username : '';
    const passphrase = typeof body.passphrase === 'string' ? body.passphrase : '';
    const doc = await db.collection('users').findOne({ username });
    if (!doc || !verifyPassphrase(passphrase, String(doc.salt), String(doc.passHash))) {
      res.status(401).json({ error: { code: 'INVALID_CREDENTIALS', message: '用户名或口令不正确' } });
      return;
    }
    const user: SessionUser = {
      username: String(doc.username),
      role: doc.role === 'chief' ? 'chief' : 'judge',
      displayName: String(doc.displayName),
      assignedRoutes: Array.isArray(doc.assignedRoutes) ? doc.assignedRoutes.map(String) : [],
    };
    res.json({ token: signToken(user), user });
  }));

  // 工作版读取 3.4
  app.get('/api/events/:eventId', authenticate, wrap(async (req, res) => {
    const user = (req as Request & { user: SessionUser }).user;
    const eventId = String(req.params.eventId);
    const ev = await findEvent(db, eventId);
    if (!ev) { res.status(404).json({ error: { code: 'NOT_FOUND', message: '赛事不存在' } }); return; }
    const atts = (await loadAttempts(db, eventId)).map((d) => toAttemptView(d));
    const sorted = sortAttempts(atts as Record<string, unknown>[]);
    const base = {
      event: eventSummary(ev),
      athletes: athletesView(),
      revision: Number(ev.revision) || 0,
      status: ev.status,
      finalized: !!ev.finalized,
      publishedRevision: ev.publishedRevision ?? null,
    };
    if (user.role === 'chief') {
      const allRaw = await loadAttempts(db, eventId);
      const ranking = computeRanking(allRaw as never, ATHLETE_IDS);
      const audits = await getAudits(db, eventId);
      res.json({ ...base, routes: routesView(), ranking, attempts: sorted, audits });
    } else {
      const routes = routesView().filter((r) => user.assignedRoutes.includes(r.routeId));
      const only = sorted.filter((a) => user.assignedRoutes.includes(String(a.routeId)));
      res.json({ ...base, routes, ranking: [], attempts: only, audits: [] });
    }
  }));

  // 开赛
  app.post('/api/events/:eventId/open', authenticate, wrap(async (req, res) => {
    const chief = requireChief(req, res); if (!chief) return;
    const out = await openEvent(db, String(req.params.eventId), bodyObj(req), chief.username);
    res.json(out);
  }));

  // 新增尝试
  app.post('/api/events/:eventId/attempts', authenticate, wrap(async (req, res) => {
    const user = (req as Request & { user: SessionUser }).user;
    const out = await addAttempt(db, String(req.params.eventId), bodyObj(req), user.username, user.role, user.assignedRoutes);
    res.status(out.status).json(out.payload);
  }));

  // 作废
  app.post('/api/events/:eventId/attempts/:attemptId/void', authenticate, wrap(async (req, res) => {
    const chief = requireChief(req, res); if (!chief) return;
    const out = await voidAttempt(db, String(req.params.eventId), String(req.params.attemptId), bodyObj(req), chief.username);
    res.json(out);
  }));

  // 恢复
  app.post('/api/events/:eventId/attempts/:attemptId/restore', authenticate, wrap(async (req, res) => {
    const chief = requireChief(req, res); if (!chief) return;
    const out = await restoreAttempt(db, String(req.params.eventId), String(req.params.attemptId), bodyObj(req), chief.username);
    res.json(out);
  }));

  // 公示
  app.post('/api/events/:eventId/publish', authenticate, wrap(async (req, res) => {
    const chief = requireChief(req, res); if (!chief) return;
    const out = await publishEvent(db, String(req.params.eventId), bodyObj(req));
    res.json(out);
  }));

  // 定稿
  app.post('/api/events/:eventId/finalize', authenticate, wrap(async (req, res) => {
    const chief = requireChief(req, res); if (!chief) return;
    const out = await finalizeEvent(db, String(req.params.eventId), bodyObj(req));
    res.json(out);
  }));

  // CSV 导出：chief 或 judge，?token= 也可
  app.get('/api/events/:eventId/export.csv', authenticate, wrap(async (req, res) => {
    const eventId = String(req.params.eventId);
    const ev = await findEvent(db, eventId);
    if (!ev) { res.status(404).json({ error: { code: 'NOT_FOUND', message: '赛事不存在' } }); return; }
    const all = await loadAttempts(db, eventId);
    const ranking = computeRanking(all as never, ATHLETE_IDS);
    res.setHeader('Content-Type', 'text/csv; charset=utf-8');
    res.setHeader('Content-Disposition', 'attachment; filename="' + eventId + '.csv"');
    res.send(csvFromRanking(ranking));
  }));

  // 工作版 SSE
  app.get('/api/events/:eventId/stream', wrap(async (req, res) => {
    await handleWorkStream(db, req, res, String(req.params.eventId));
  }));

  // 公示流（公开）
  app.get('/api/public/events/:eventId/stream', wrap(async (req, res) => {
    await handlePublishedStream(db, req, res, String(req.params.eventId));
  }));

  // 观众榜（公开）
  app.get('/api/public/events/:eventId/board', wrap(async (req, res) => {
    const out = await publicBoard(db, String(req.params.eventId));
    res.json(out);
  }));

  // 静态资源：相对编译产物定位 web/dist（兼容 dist/index.js 与 dist/server/index.js 两种布局）。
  const here = path.dirname(fileURLToPath(import.meta.url));
  const candidates = [path.resolve(here, '..', 'web', 'dist'), path.resolve(here, '..', '..', 'web', 'dist')];
  const webDist = candidates.find((p) => fs.existsSync(path.join(p, 'index.html'))) || candidates[0];
  app.use(express.static(webDist));
  app.get(/^(?!\/api\/).*/, (_req, res) => { res.sendFile(path.join(webDist, 'index.html')); });

  // 未匹配的 API 路由统一 404 JSON
  app.use('/api', (req: Request, res: Response) => {
    res.status(404).json({ error: { code: 'NOT_FOUND', message: '接口不存在：' + req.method + ' ' + req.path } });
  });

  app.use((err: unknown, _req: Request, res: Response, _next: NextFunction) => {
    if (err instanceof HttpError) { sendHttpError(res, err); return; }
    const anyErr = err as { type?: string; message?: string; status?: number };
    if (anyErr && anyErr.type === 'entity.parse.failed') {
      res.status(400).json({ error: { code: 'VALIDATION_ERROR', message: '请求 JSON 无法解析' } });
      return;
    }
    console.error('alt server error', err);
    res.status(500).json({ error: { code: 'INTERNAL_ERROR', message: anyErr?.message || '服务器内部错误' } });
  });

  return app;
}

export async function ensureAltReady(db: Db): Promise<void> {
  await ensureIndexes(db);
  try {
    const ev = (await db.collection('events').findOne({ _id: 'lidian-2026-12' as never })) as unknown as EventDoc | null;
    if (ev) await rebuildMissingReadModels(db, ev);
  } catch (err) {
    console.error('alt ready check error', err);
  }
}

export async function main(): Promise<void> {
  const mongoUrl = process.env.MONGO_URL || 'mongodb://mongo:27017/lidian?replicaSet=rs0';
  const port = Number(process.env.PORT || 28090);
  const client = new MongoClient(mongoUrl);
  await client.connect();
  const db = client.db();
  await ensureAltReady(db);
  startProjector(db);
  const app = await createAltApp(db);
  app.listen(port, () => { console.log('lidian alt app listening on port ' + port); });
  console.log('lidian alt service ready: event lidian-2026-12, port ' + port);
}

const isMain = process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url);
if (isMain) {
  main().catch((err) => { console.error('alt startup failed', err); process.exitCode = 1; });
}

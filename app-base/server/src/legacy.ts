// 旧版（v0）记分册服务端：能登录、开赛、整表录入、排名、导出 CSV。
// 旧版特征：评分整份覆盖保存、无版本校验、无逐次尝试、无角色线路限制、无 SSE。
import express, { type Request, type Response, type NextFunction } from 'express';
import { createHmac, randomBytes, scryptSync, timingSafeEqual } from 'node:crypto';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import type { Db } from 'mongodb';
import { EVENT_ID, SEED_ATHLETES, SEED_EVENT, SEED_ROUTES, SEED_USERS } from './seed-data.js';

export const LEGACY_COLLECTIONS = ['users', 'events', 'scores'];
const SIGNING_KEY = process.env.SESSION_SIGNING_KEY || 'lidian-local-signing-key-22525';

export function hashPassphrase(passphrase: string, salt: string): string {
  return scryptSync(passphrase, salt, 32).toString('hex');
}

export function verifyPassphrase(passphrase: string, salt: string, expectedHex: string): boolean {
  const got = Buffer.from(hashPassphrase(passphrase, salt), 'hex');
  const want = Buffer.from(expectedHex, 'hex');
  return got.length === want.length && timingSafeEqual(got, want);
}

function b64u(input: Buffer | string): string {
  return Buffer.from(input).toString('base64url');
}

export function signToken(user: { username: string; role: string; displayName: string; assignedRoutes: string[] }): string {
  const header = b64u(JSON.stringify({ alg: 'HS256', typ: 'LID' }));
  const payload = b64u(JSON.stringify({ sub: user.username, role: user.role, name: user.displayName, routes: user.assignedRoutes, exp: Math.floor(Date.now() / 1000) + 12 * 3600 }));
  const sig = createHmac('sha256', SIGNING_KEY).update(header + '.' + payload).digest('base64url');
  return header + '.' + payload + '.' + sig;
}

export interface SessionUser { username: string; role: string; displayName: string; assignedRoutes: string[] }

export function verifyToken(token: string): SessionUser | null {
  try {
    const [h, p, s] = token.split('.');
    if (!h || !p || !s) return null;
    const expect = createHmac('sha256', SIGNING_KEY).update(h + '.' + p).digest('base64url');
    if (expect.length !== s.length || !timingSafeEqual(Buffer.from(expect), Buffer.from(s))) return null;
    const payload = JSON.parse(Buffer.from(p, 'base64url').toString('utf8'));
    if (typeof payload.exp !== 'number' || payload.exp * 1000 < Date.now()) return null;
    return { username: String(payload.sub), role: String(payload.role), displayName: String(payload.name), assignedRoutes: Array.isArray(payload.routes) ? payload.routes.map(String) : [] };
  } catch { return null; }
}

export function emptyTable(): Record<string, Record<string, { result: string; tries: number }>> {
  const table: Record<string, Record<string, { result: string; tries: number }>> = {};
  for (const a of SEED_ATHLETES) {
    table[a.athleteId] = {};
    for (const r of SEED_ROUTES) table[a.athleteId][r.routeId] = { result: '', tries: 0 };
  }
  return table;
}

export interface LegacyRankRow { rank: number; athleteId: string; tops: number; zones: number; attempts: number }

export function rankLegacyTable(table: Record<string, Record<string, { result: string; tries: number }>>): LegacyRankRow[] {
  const rows = SEED_ATHLETES.map((a) => {
    let tops = 0; let zones = 0; let attempts = 0;
    for (const r of SEED_ROUTES) {
      const cell = table[a.athleteId]?.[r.routeId] || { result: '', tries: 0 };
      if (cell.result === 'top') { tops += 1; zones += 1; }
      else if (cell.result === 'zone') { zones += 1; }
      attempts += Number(cell.tries) || 0;
    }
    return { athleteId: a.athleteId, tops, zones, attempts };
  });
  rows.sort((x, y) => y.tops - x.tops || y.zones - x.zones || x.attempts - y.attempts || x.athleteId.localeCompare(y.athleteId));
  return rows.map((row, i) => ({ rank: i + 1, ...row }));
}

export function legacyCsv(ranking: LegacyRankRow[]): string {
  const lines = ['rank,athleteId,tops,zones,attempts'];
  for (const r of ranking) lines.push([r.rank, r.athleteId, r.tops, r.zones, r.attempts].join(','));
  return lines.join('\n') + '\n';
}

function auth(req: Request, res: Response, next: NextFunction): void {
  const token = String(req.header('x-session-token') || req.query.token || '');
  const user = verifyToken(token);
  if (!user) { res.status(401).json({ error: { code: 'UNAUTHENTICATED', message: '需要登录' } }); return; }
  (req as Request & { user: SessionUser }).user = user;
  next();
}

export async function createLegacyApp(db: Db): Promise<express.Express> {
  const app = express();
  app.use(express.json({ limit: '1mb' }));
  const users = db.collection('users');
  const events = db.collection('events');
  const scores = db.collection('scores');

  app.get('/api/health', async (_req, res) => {
    try { await db.command({ ping: 1 }); res.json({ ok: true, db: true, service: 'lidian-boulder-legacy' }); }
    catch { res.status(503).json({ ok: false, db: false, service: 'lidian-boulder-legacy' }); }
  });

  app.post('/api/login', async (req, res) => {
    const username = String(req.body?.username || '');
    const passphrase = String(req.body?.passphrase || '');
    const doc = await users.findOne({ username });
    if (!doc || !verifyPassphrase(passphrase, String(doc.salt), String(doc.passHash))) {
      res.status(401).json({ error: { code: 'INVALID_CREDENTIALS', message: '用户名或口令不正确' } }); return;
    }
    const user = { username: String(doc.username), role: String(doc.role), displayName: String(doc.displayName), assignedRoutes: (doc.assignedRoutes || []).map(String) };
    res.json({ token: signToken(user), user });
  });

  app.get('/api/events/:eventId', auth, async (req, res) => {
    const event = await events.findOne({ _id: req.params.eventId as never });
    if (!event) { res.status(404).json({ error: { code: 'NOT_FOUND', message: '赛事不存在' } }); return; }
    const doc = await scores.findOne({ _id: req.params.eventId as never });
    res.json({ event: { id: event._id, title: event.title, status: event.status, revision: event.revision, finalized: !!event.finalized }, routes: SEED_ROUTES, athletes: SEED_ATHLETES, table: doc?.table || emptyTable() });
  });

  app.post('/api/events/:eventId/open', auth, async (req, res) => {
    const event = await events.findOne({ _id: req.params.eventId as never });
    if (!event) { res.status(404).json({ error: { code: 'NOT_FOUND', message: '赛事不存在' } }); return; }
    if (event.status !== 'scheduled') { res.status(409).json({ error: { code: 'INVALID_STATE', message: '只能开赛一次' } }); return; }
    await events.updateOne({ _id: event._id as never }, { $set: { status: 'open', openedAt: new Date().toISOString() }, $inc: { revision: 1 } });
    res.json({ status: 'open', revision: Number(event.revision || 0) + 1 });
  });

  // 旧版核心：整份评分表覆盖保存（无 expectedRevision、无逐次尝试、无线路限制）。
  app.put('/api/events/:eventId/scores', auth, async (req, res) => {
    const event = await events.findOne({ _id: req.params.eventId as never });
    if (!event) { res.status(404).json({ error: { code: 'NOT_FOUND', message: '赛事不存在' } }); return; }
    if (event.status !== 'open') { res.status(409).json({ error: { code: 'EVENT_NOT_OPEN', message: '赛事未开赛或已结束' } }); return; }
    const incoming = req.body?.scores;
    if (!incoming || typeof incoming !== 'object') { res.status(400).json({ error: { code: 'VALIDATION_ERROR', message: 'scores 必须是整表对象' } }); return; }
    const table = emptyTable();
    for (const a of SEED_ATHLETES) {
      for (const r of SEED_ROUTES) {
        const cell = incoming[a.athleteId]?.[r.routeId];
        if (cell && typeof cell === 'object') {
          const result = cell.result === 'top' || cell.result === 'zone' ? cell.result : '';
          const tries = Math.max(0, Math.min(99, Math.floor(Number(cell.tries) || 0)));
          table[a.athleteId][r.routeId] = { result, tries };
        }
      }
    }
    const rev = Number(event.revision || 0) + 1;
    await scores.replaceOne({ _id: event._id as never }, { _id: event._id as never, table, savedAt: new Date().toISOString(), savedBy: (req as Request & { user: SessionUser }).user.username }, { upsert: true });
    await events.updateOne({ _id: event._id as never }, { $inc: { revision: 1 } });
    res.json({ table, revision: rev });
  });

  app.get('/api/events/:eventId/ranking', auth, async (req, res) => {
    const doc = await scores.findOne({ _id: req.params.eventId as never });
    res.json({ ranking: rankLegacyTable(doc?.table || emptyTable()) });
  });

  app.get('/api/events/:eventId/export.csv', auth, async (req, res) => {
    const doc = await scores.findOne({ _id: req.params.eventId as never });
    res.setHeader('Content-Type', 'text/csv; charset=utf-8');
    res.setHeader('Content-Disposition', 'attachment; filename="' + req.params.eventId + '.csv"');
    res.send(legacyCsv(rankLegacyTable(doc?.table || emptyTable())));
  });

  const here = path.dirname(fileURLToPath(import.meta.url));
  const webDist = path.resolve(here, '..', 'web', 'dist');
  app.use(express.static(webDist));
  app.get(/^(?!\/api\/).*/, (_req, res) => { res.sendFile(path.join(webDist, 'index.html')); });
  app.use((err: Error, _req: Request, res: Response, _next: NextFunction) => {
    res.status(500).json({ error: { code: 'INTERNAL_ERROR', message: err.message } });
  });
  return app;
}

export async function seedLegacy(db: Db, drop: boolean): Promise<void> {
  if (drop) { for (const n of LEGACY_COLLECTIONS) { try { await db.collection(n).drop(); } catch { /* 集合可能尚不存在 */ } } }
  await db.collection('users').createIndex({ username: 1 }, { unique: true });
  for (const u of SEED_USERS) {
    const salt = 'legacy-' + u.username + '-salt';
    await db.collection('users').updateOne({ username: u.username }, { $set: { username: u.username, role: u.role, displayName: u.displayName, assignedRoutes: u.assignedRoutes, salt, passHash: hashPassphrase(u.passphrase, salt) } }, { upsert: true });
  }
  await db.collection('events').updateOne({ _id: EVENT_ID as never }, { $set: { ...SEED_EVENT, _id: EVENT_ID, athletes: SEED_ATHLETES, routes: SEED_ROUTES } }, { upsert: true });
  await db.collection('scores').updateOne({ _id: EVENT_ID as never }, { $setOnInsert: { _id: EVENT_ID, table: emptyTable(), savedAt: new Date().toISOString(), savedBy: 'seed' } }, { upsert: true });
}

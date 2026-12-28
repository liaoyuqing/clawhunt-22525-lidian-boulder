// SSE：工作版流按 Last-Event-ID 从 readModels 补发并轮询；公示流从 publishedSnapshots 取。
import type { Db } from 'mongodb';
import type { Request, Response } from 'express';
import { verifyToken, tokenFromRequest } from './auth.js';

function sseFrame(eventName: string, id: number, data: unknown): string {
  return 'id: ' + id + '\nevent: ' + eventName + '\ndata: ' + JSON.stringify(data) + '\n\n';
}

function workData(doc: Record<string, unknown>): Record<string, unknown> {
  return {
    eventId: doc.eventId,
    revision: doc.revision,
    status: doc.status,
    finalized: !!doc.finalized,
    publishedRevision: doc.publishedRevision ?? null,
    publishedAt: doc.publishedAt ?? null,
    ranking: doc.ranking,
  };
}

function publishedData(doc: Record<string, unknown>): Record<string, unknown> {
  return {
    eventId: doc.eventId,
    published: true,
    revision: doc.publishedRevision,
    publishedRevision: doc.publishedRevision,
    publishedAt: doc.publishedAt,
    finalized: !!doc.finalized,
    ranking: doc.ranking,
  };
}

function parseLastEventId(req: Request): number | null {
  const raw = req.header('last-event-id') ?? (typeof req.query.lastEventId === 'string' ? req.query.lastEventId : undefined);
  if (raw === undefined || raw === null || raw === '') return null;
  const n = Number(raw);
  return Number.isFinite(n) ? Math.trunc(n) : null;
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function prepareSse(res: Response): void {
  res.status(200);
  res.setHeader('Content-Type', 'text/event-stream; charset=utf-8');
  res.setHeader('Cache-Control', 'no-cache, no-transform');
  res.setHeader('Connection', 'keep-alive');
  res.setHeader('X-Accel-Buffering', 'no');
  res.flushHeaders();
  res.write('retry: 1000\n\n');
}

export async function handleWorkStream(db: Db, req: Request, res: Response, eventId: string): Promise<void> {
  const user = verifyToken(tokenFromRequest(req));
  if (!user) { res.status(401).json({ error: { code: 'UNAUTHENTICATED', message: '需要登录' } }); return; }
  const ev = await db.collection('events').findOne({ _id: eventId as never });
  if (!ev) { res.status(404).json({ error: { code: 'NOT_FOUND', message: '赛事不存在' } }); return; }

  prepareSse(res);
  req.socket.setTimeout(0);
  req.socket.setNoDelay(true);

  const lastId = parseLastEventId(req);
  let lastSent = -1;
  if (lastId !== null) {
    const history = await db.collection('readModels')
      .find({ eventId, revision: { $gt: lastId } }).sort({ revision: 1 }).toArray();
    for (const doc of history) {
      res.write(sseFrame('ranking', Number(doc.revision), workData(doc as Record<string, unknown>)));
      lastSent = Number(doc.revision);
    }
    if (lastSent < 0) lastSent = lastId;
  } else {
    // 无 Last-Event-ID：只发当前最新 revision 的一条快照（等投影器追平，最多 1.5 秒）。
    const targetRevision = Number((ev as { revision?: number }).revision || 0);
    let latest: Record<string, unknown> | null = null;
    for (let i = 0; i < 50; i++) {
      const doc = await db.collection('readModels').find({ eventId }).sort({ revision: -1 }).limit(1).toArray();
      latest = (doc[0] as unknown as Record<string, unknown>) || null;
      if (latest && Number(latest.revision) >= targetRevision) break;
      await sleep(30);
    }
    if (latest) {
      res.write(sseFrame('ranking', Number(latest.revision), workData(latest)));
      lastSent = Number(latest.revision);
    } else {
      lastSent = targetRevision;
    }
  }

  let closed = false;
  let busy = false;
  const tick = async (): Promise<void> => {
    if (closed || busy) return;
    busy = true;
    try {
      const docs = await db.collection('readModels')
        .find({ eventId, revision: { $gt: lastSent } }).sort({ revision: 1 }).limit(200).toArray();
      for (const doc of docs) {
        if (closed) return;
        res.write(sseFrame('ranking', Number(doc.revision), workData(doc as Record<string, unknown>)));
        lastSent = Number(doc.revision);
      }
    } catch (err) {
      console.error('alt work stream poll error', err);
    } finally {
      busy = false;
    }
  };
  const timer = setInterval(() => { void tick(); }, 120);
  req.on('close', () => { closed = true; clearInterval(timer); });
  res.on('error', () => { closed = true; clearInterval(timer); });
}

export async function handlePublishedStream(db: Db, _req: Request, res: Response, eventId: string): Promise<void> {
  const ev = await db.collection('events').findOne({ _id: eventId as never });
  if (!ev) { res.status(404).json({ error: { code: 'NOT_FOUND', message: '赛事不存在' } }); return; }

  prepareSse(res);
  _req.socket.setTimeout(0);
  _req.socket.setNoDelay(true);

  const lastId = parseLastEventId(_req);
  let lastSent = -1;
  const snapshots = db.collection('publishedSnapshots');
  if (lastId !== null) {
    const history = await snapshots.find({ eventId, publishedRevision: { $gt: lastId } }).sort({ publishedRevision: 1 }).toArray();
    for (const doc of history) {
      res.write(sseFrame('published', Number(doc.publishedRevision), publishedData(doc as Record<string, unknown>)));
      lastSent = Number(doc.publishedRevision);
    }
    if (lastSent < 0) lastSent = lastId;
  } else {
    const doc = await snapshots.find({ eventId }).sort({ publishedRevision: -1 }).limit(1).toArray();
    if (doc[0]) {
      res.write(sseFrame('published', Number(doc[0].publishedRevision), publishedData(doc[0] as Record<string, unknown>)));
      lastSent = Number(doc[0].publishedRevision);
    } else {
      lastSent = 0;
    }
  }

  let closed = false;
  let busy = false;
  const tick = async (): Promise<void> => {
    if (closed || busy) return;
    busy = true;
    try {
      const docs = await snapshots.find({ eventId, publishedRevision: { $gt: lastSent } }).sort({ publishedRevision: 1 }).limit(200).toArray();
      for (const doc of docs) {
        if (closed) return;
        res.write(sseFrame('published', Number(doc.publishedRevision), publishedData(doc as Record<string, unknown>)));
        lastSent = Number(doc.publishedRevision);
      }
    } catch (err) {
      console.error('alt published stream poll error', err);
    } finally {
      busy = false;
    }
  };
  const timer = setInterval(() => { void tick(); }, 120);
  _req.on('close', () => { closed = true; clearInterval(timer); });
  res.on('error', () => { closed = true; clearInterval(timer); });
}

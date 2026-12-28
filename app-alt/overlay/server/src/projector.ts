// 游标投影器：按 ops 的 cursor 顺序读取，从 attempts 的 statusHistory 重算该 revision 的排名，
// 写入 readModels（每个 revision 一条完整快照），并推进 meta.projectorCursor。
import type { Db } from 'mongodb';
import { computeRankingAsOf, type AttemptHistoryDoc } from './scoring.js';
import { ATHLETE_IDS, type EventDoc } from './state.js';

export interface OpDoc {
  cursor: number;
  eventId: string;
  revision: number;
  type: string;
  at: string;
  state: {
    status: string;
    finalized: boolean;
    publishedRevision: number | null;
    publishedAt: string | null;
  };
}

interface ProjectorState {
  timer: ReturnType<typeof setInterval> | null;
  running: boolean;
}

const states = new WeakMap<Db, ProjectorState>();

async function readCursor(db: Db): Promise<number> {
  const doc = await db.collection('meta').findOne({ _id: 'projectorCursor' as never });
  return Number((doc as { cursor?: number } | null)?.cursor || 0);
}

async function writeCursor(db: Db, cursor: number): Promise<void> {
  await db.collection('meta').updateOne({ _id: 'projectorCursor' as never }, { $set: { cursor } }, { upsert: true });
}

export async function projectPending(db: Db): Promise<number> {
  let cursor = await readCursor(db);
  let processed = 0;
  for (let round = 0; round < 20; round++) {
    const ops = await db.collection('ops').find({ cursor: { $gt: cursor } }).sort({ cursor: 1 }).limit(50).toArray();
    if (ops.length === 0) break;
    for (const raw of ops) {
      const op = raw as unknown as OpDoc;
      const attempts = (await db.collection('attempts').find({ eventId: op.eventId }).toArray()) as unknown as AttemptHistoryDoc[];
      const ranking = computeRankingAsOf(attempts, op.revision, ATHLETE_IDS);
      const snapshot = {
        eventId: op.eventId,
        revision: op.revision,
        status: op.state.status,
        finalized: !!op.state.finalized,
        publishedRevision: op.state.publishedRevision ?? null,
        publishedAt: op.state.publishedAt ?? null,
        ranking,
      };
      try {
        await db.collection('readModels').updateOne(
          { eventId: op.eventId, revision: op.revision },
          { $setOnInsert: snapshot },
          { upsert: true },
        );
      } catch (err) {
        // 并发 upsert 的重复键可忽略：该 revision 的快照已存在。
        if (String((err as { code?: number }).code) !== '11000') throw err;
      }
      cursor = Number(op.cursor);
      processed++;
    }
    await writeCursor(db, cursor);
  }
  return processed;
}

export function startProjector(db: Db): ProjectorState {
  let st = states.get(db);
  if (!st) {
    st = { timer: null, running: false };
    states.set(db, st);
  }
  if (st.timer) return st;
  st.timer = setInterval(() => {
    if (st!.running) return;
    st!.running = true;
    projectPending(db)
      .catch((err) => { console.error('alt projector error', err); })
      .finally(() => { st!.running = false; });
  }, 80);
  // 启动即先跑一轮，缩短首轮延迟。
  st.running = true;
  projectPending(db).catch((err) => console.error('alt projector error', err)).finally(() => { st!.running = false; });
  return st;
}

export function stopProjector(db: Db): void {
  const st = states.get(db);
  if (st?.timer) { clearInterval(st.timer); st.timer = null; }
}

export async function rebuildMissingReadModels(db: Db, event: EventDoc): Promise<void> {
  // 启动时兜底：当前 revision 的读模型缺失时立即补一条（正常情况下由投影器补）。
  const existing = await db.collection('readModels').findOne({ eventId: String(event._id), revision: Number(event.revision) });
  if (existing) return;
  const attempts = (await db.collection('attempts').find({ eventId: String(event._id) }).toArray()) as unknown as AttemptHistoryDoc[];
  const ranking = computeRankingAsOf(attempts, Number(event.revision), ATHLETE_IDS);
  await db.collection('readModels').updateOne(
    { eventId: String(event._id), revision: Number(event.revision) },
    { $setOnInsert: { eventId: String(event._id), revision: Number(event.revision), status: event.status, finalized: !!event.finalized, publishedRevision: event.publishedRevision ?? null, publishedAt: event.publishedAt ?? null, ranking } },
    { upsert: true },
  );
}

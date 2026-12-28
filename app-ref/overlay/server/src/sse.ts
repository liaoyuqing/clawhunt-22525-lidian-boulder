// SSE 订阅中心 + 事务 outbox 中继：业务事务只写 streamEvents/publishedEvents；中继轮询后分发到内存订阅者。
import type { Db } from 'mongodb';

type Sub = (payload: any) => void;

export class Hub {
  private subs = new Map<string, Set<Sub>>();
  subscribe(kind: 'working' | 'public', eventId: string, cb: Sub): () => void {
    const key = kind + ':' + eventId;
    let set = this.subs.get(key);
    if (!set) { set = new Set(); this.subs.set(key, set); }
    set.add(cb);
    return () => { const s = this.subs.get(key); if (s) { s.delete(cb); if (s.size === 0) this.subs.delete(key); } };
  }
  emit(kind: 'working' | 'public', eventId: string, payload: any): void {
    const set = this.subs.get(kind + ':' + eventId);
    if (!set) return;
    for (const cb of Array.from(set)) { try { cb(payload); } catch { /* 单个订阅者异常不影响其它订阅者 */ } }
  }
}

export interface Relay { stop(): void }

export function startRelay(db: Db, hub: Hub, intervalMs = 60): Relay {
  let stopped = false;
  const streamEvents = db.collection('streamEvents');
  const publishedEvents = db.collection('publishedEvents');

  async function drainWorking(): Promise<void> {
    for (;;) {
      const doc = await streamEvents.findOneAndUpdate(
        { dispatched: { $ne: true } },
        { $set: { dispatched: true, dispatchedAt: new Date().toISOString() } },
        { sort: { revision: 1 }, returnDocument: 'after' },
      );
      if (!doc) return;
      hub.emit('working', String(doc.eventId), doc.payload);
    }
  }

  async function drainPublic(): Promise<void> {
    for (;;) {
      const doc = await publishedEvents.findOneAndUpdate(
        { dispatched: { $ne: true } },
        { $set: { dispatched: true, dispatchedAt: new Date().toISOString() } },
        { sort: { publishedRevision: 1 }, returnDocument: 'after' },
      );
      if (!doc) return;
      hub.emit('public', String(doc.eventId), doc.payload);
    }
  }

  const timer = setInterval(() => {
    if (stopped) return;
    drainWorking().catch(() => undefined);
    drainPublic().catch(() => undefined);
  }, intervalMs);
  timer.unref?.();
  return { stop(): void { stopped = true; clearInterval(timer); } };
}

// 中继在进程启动后立即跑一轮，降低首个事件的延迟。
export function kickRelay(db: Db, hub: Hub): void {
  const streamEvents = db.collection('streamEvents');
  const publishedEvents = db.collection('publishedEvents');
  const tick = async (): Promise<void> => {
    const w = await streamEvents.findOneAndUpdate({ dispatched: { $ne: true } }, { $set: { dispatched: true } }, { sort: { revision: 1 }, returnDocument: 'after' });
    if (w) hub.emit('working', String(w.eventId), w.payload);
    const p = await publishedEvents.findOneAndUpdate({ dispatched: { $ne: true } }, { $set: { dispatched: true } }, { sort: { publishedRevision: 1 }, returnDocument: 'after' });
    if (p) hub.emit('public', String(p.eventId), p.payload);
  };
  tick().catch(() => undefined);
}

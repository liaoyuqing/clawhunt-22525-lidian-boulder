// 数据库集合清单与索引定义（替代解：读模型 readModels + 公示快照 publishedSnapshots + op 日志 ops）。
import type { Db } from 'mongodb';

export const ALL_COLLECTIONS = [
  'users', 'events', 'routes', 'athletes', 'attempts', 'audits',
  'counters', 'ops', 'readModels', 'publishedSnapshots', 'meta', 'scores',
];

export async function dropAllCollections(db: Db): Promise<void> {
  for (const name of ALL_COLLECTIONS) {
    try { await db.collection(name).drop(); } catch { /* 集合可能尚不存在 */ }
  }
}

export async function ensureIndexes(db: Db): Promise<void> {
  await db.collection('users').createIndex({ username: 1 }, { unique: true, name: 'uniq_username' });
  await db.collection('attempts').createIndex(
    { eventId: 1, idempotencyKey: 1 },
    { unique: true, name: 'uniq_attempts_event_idempotency' },
  );
  await db.collection('attempts').createIndex(
    { eventId: 1, athleteId: 1, routeId: 1, seq: 1 },
    { name: 'query_attempts_route_seq' },
  );
  await db.collection('audits').createIndex({ eventId: 1, at: 1 }, { name: 'query_audits_at' });
  await db.collection('readModels').createIndex(
    { eventId: 1, revision: 1 },
    { unique: true, name: 'uniq_readmodels_revision' },
  );
  await db.collection('publishedSnapshots').createIndex(
    { eventId: 1, publishedRevision: 1 },
    { unique: true, name: 'uniq_published_snapshot' },
  );
  await db.collection('ops').createIndex({ cursor: 1 }, { unique: true, name: 'uniq_ops_cursor' });
  await db.collection('ops').createIndex({ eventId: 1, revision: 1 }, { unique: true, name: 'uniq_ops_revision' });
}

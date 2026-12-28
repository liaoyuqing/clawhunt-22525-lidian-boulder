// 数据库连接、索引与种子（参考解）。
import { MongoClient, type Db } from 'mongodb';
import { EVENT_ID, SEED_ATHLETES, SEED_EVENT, SEED_ROUTES, SEED_USERS } from './seed-data.js';
import { hashPassphrase, newSalt } from './auth.js';

export const COLLECTIONS = ['users', 'events', 'attempts', 'counters', 'streamEvents', 'publishedEvents', 'audits', 'publishedBoards'];

export async function connectDb(url: string): Promise<{ client: MongoClient; db: Db }> {
  const client = new MongoClient(url);
  await client.connect();
  return { client, db: client.db() };
}

export async function ensureIndexes(db: Db): Promise<void> {
  await db.collection('users').createIndex({ username: 1 }, { unique: true });
  await db.collection('attempts').createIndex({ eventId: 1, idempotencyKey: 1 }, { unique: true });
  await db.collection('attempts').createIndex({ eventId: 1, athleteId: 1, routeId: 1, seq: 1 });
  await db.collection('attempts').createIndex({ eventId: 1, athleteId: 1, routeId: 1, status: 1, kind: 1 });
  await db.collection('streamEvents').createIndex({ eventId: 1, revision: 1 }, { unique: true });
  await db.collection('streamEvents').createIndex({ dispatched: 1, revision: 1 });
  await db.collection('publishedEvents').createIndex({ eventId: 1, publishedRevision: 1 }, { unique: true });
  await db.collection('publishedEvents').createIndex({ dispatched: 1, publishedRevision: 1 });
  await db.collection('audits').createIndex({ eventId: 1, at: 1 });
}

export async function seedDatabase(db: Db, drop: boolean): Promise<void> {
  if (drop) {
    for (const name of COLLECTIONS) { try { await db.collection(name).drop(); } catch { /* 集合可能尚不存在 */ } }
  }
  await ensureIndexes(db);
  await db.collection('users').deleteMany({});
  for (const u of SEED_USERS) {
    const salt = newSalt();
    await db.collection('users').insertOne({ username: u.username, role: u.role, displayName: u.displayName, assignedRoutes: u.assignedRoutes, salt, passHash: hashPassphrase(u.passphrase, salt) });
  }
  for (const name of ['attempts', 'counters', 'streamEvents', 'publishedEvents', 'audits', 'publishedBoards']) await db.collection(name).deleteMany({});
  await db.collection('events').deleteMany({});
  await db.collection('events').insertOne({
    ...SEED_EVENT, _id: EVENT_ID as never, routes: SEED_ROUTES, athletes: SEED_ATHLETES,
  });
}

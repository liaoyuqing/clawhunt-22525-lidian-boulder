// 替代解种子脚本：
//   node dist/server/seed.js --drop  → 清空相关集合、重建索引、写入固定种子（users 5、event 1、routes 4、athletes 12）。
// 口令只存 scrypt 派生值 + 随机盐（passHash、salt），不存明文。退出码 0。
import { MongoClient, type Db } from 'mongodb';
import { randomBytes, scryptSync } from 'node:crypto';
import { ALL_COLLECTIONS, dropAllCollections, ensureIndexes } from './db.js';
import { EVENT_ID, SEED_ATHLETES, SEED_EVENT, SEED_ROUTES, SEED_USERS } from './seed-data.js';
import { computeRanking } from './scoring.js';

function makeSalt(): string {
  return randomBytes(16).toString('hex');
}

function hash(passphrase: string, salt: string): string {
  return scryptSync(passphrase, salt, 32).toString('hex');
}

export async function seedAlt(db: Db, drop: boolean): Promise<void> {
  if (drop) await dropAllCollections(db);
  await ensureIndexes(db);

  for (const u of SEED_USERS) {
    const existing = await db.collection('users').findOne({ username: u.username });
    const salt = existing && typeof existing.salt === 'string' ? String(existing.salt) : makeSalt();
    const passHash = hash(u.passphrase, salt);
    await db.collection('users').updateOne(
      { username: u.username },
      { $set: { username: u.username, role: u.role, displayName: u.displayName, assignedRoutes: u.assignedRoutes, salt, passHash } },
      { upsert: true },
    );
  }

  await db.collection('events').updateOne(
    { _id: EVENT_ID as never },
    { $set: { _id: EVENT_ID as never, ...SEED_EVENT } },
    { upsert: true },
  );

  for (const r of SEED_ROUTES) {
    await db.collection('routes').updateOne({ routeId: r.routeId }, { $set: { ...r } }, { upsert: true });
  }
  for (const a of SEED_ATHLETES) {
    await db.collection('athletes').updateOne({ athleteId: a.athleteId }, { $set: { ...a } }, { upsert: true });
  }

  // 起始 revision 0 的读模型快照（全 0 排名），保证无 Last-Event-ID 的工作版流也有当前最新一条可发。
  const zeroRanking = computeRanking([], SEED_ATHLETES.map((a) => a.athleteId));
  await db.collection('readModels').updateOne(
    { eventId: EVENT_ID, revision: 0 },
    { $setOnInsert: { eventId: EVENT_ID, revision: 0, status: SEED_EVENT.status, finalized: false, publishedRevision: null, publishedAt: null, ranking: zeroRanking } },
    { upsert: true },
  );
  await db.collection('meta').updateOne({ _id: 'projectorCursor' as never }, { $setOnInsert: { cursor: 0 } }, { upsert: true });
}

async function main(): Promise<void> {
  const mongoUrl = process.env.MONGO_URL || 'mongodb://mongo:27017/lidian?replicaSet=rs0';
  const drop = process.argv.includes('--drop');
  const client = new MongoClient(mongoUrl);
  await client.connect();
  const db = client.db();
  await seedAlt(db, drop);
  const counts = {
    users: await db.collection('users').countDocuments(),
    events: await db.collection('events').countDocuments(),
    routes: await db.collection('routes').countDocuments(),
    athletes: await db.collection('athletes').countDocuments(),
    attempts: await db.collection('attempts').countDocuments(),
    audits: await db.collection('audits').countDocuments(),
    publishedSnapshots: await db.collection('publishedSnapshots').countDocuments(),
  };
  console.log('lidian alt seed done ' + JSON.stringify({ drop, counts, collections: ALL_COLLECTIONS.length }));
  await client.close();
}

main().catch((err) => { console.error('alt seed failed', err); process.exit(1); });

// 旧版入口：Express + MongoDB，静态资源来自 web/dist。
import { MongoClient } from 'mongodb';
import { createLegacyApp, seedLegacy } from './legacy.js';
import { EVENT_ID, SEED_ATHLETES, SEED_EVENT, SEED_ROUTES } from './seed-data.js';

async function main(): Promise<void> {
  const mongoUrl = process.env.MONGO_URL || 'mongodb://mongo:27017/lidian?replicaSet=rs0';
  const port = Number(process.env.PORT || 28080);
  const client = new MongoClient(mongoUrl);
  await client.connect();
  const db = client.db();
  const force = process.argv.includes('--seed') || process.env.LIDIAN_SEED === '1';
  const existing = await db.collection('events').findOne({ _id: EVENT_ID as never });
  if (force || !existing) await seedLegacy(db, force);
  const app = await createLegacyApp(db);
  app.listen(port, () => { console.log('lidian legacy app listening on port ' + port); });
  console.log('legacy ready: ' + SEED_ATHLETES.length + ' athletes, ' + SEED_ROUTES.length + ' routes, event ' + EVENT_ID + ', initial=' + SEED_EVENT.status);
}

main().catch((err) => { console.error('legacy startup failed', err); process.exitCode = 1; });

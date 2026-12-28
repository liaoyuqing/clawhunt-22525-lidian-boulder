// 参考解入口：连接 MongoDB、确保索引（空库自动种子）、启动 outbox 中继与 Express。
import { connectDb, ensureIndexes, seedDatabase } from './db.js';
import { createApp } from './app.js';
import { Hub, startRelay } from './sse.js';
import { EVENT_ID } from './seed-data.js';

async function main(): Promise<void> {
  const mongoUrl = process.env.MONGO_URL || 'mongodb://mongo:27017/lidian?replicaSet=rs0';
  const port = Number(process.env.PORT || 28090);
  const { client, db } = await connectDb(mongoUrl);
  await ensureIndexes(db);
  const ev = await db.collection('events').findOne({ _id: EVENT_ID as never });
  if (!ev) await seedDatabase(db, false);
  const hub = new Hub();
  const relay = startRelay(db, hub, 60);
  const app = await createApp(db, hub);
  const server = app.listen(port, () => { console.log('lidian reference app listening on port ' + port); });
  const shutdown = (): void => { relay.stop(); server.close(); void client.close(); };
  process.on('SIGTERM', shutdown);
  process.on('SIGINT', shutdown);
}

main().catch((err) => { console.error('reference startup failed', err); process.exitCode = 1; });

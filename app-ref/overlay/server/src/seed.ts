// 参考解种子命令：node dist/server/seed.js --drop
import { connectDb, seedDatabase } from './db.js';

async function main(): Promise<void> {
  const mongoUrl = process.env.MONGO_URL || 'mongodb://mongo:27017/lidian?replicaSet=rs0';
  const { client, db } = await connectDb(mongoUrl);
  await seedDatabase(db, process.argv.includes('--drop'));
  await client.close();
  console.log('reference seed complete');
}
main().catch((err) => { console.error('reference seed failed', err); process.exitCode = 1; });

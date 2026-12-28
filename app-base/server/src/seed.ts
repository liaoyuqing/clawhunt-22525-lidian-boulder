// 旧版种子命令：node dist/server/seed.js --drop
import { MongoClient } from 'mongodb';
import { seedLegacy } from './legacy.js';

async function main(): Promise<void> {
  const mongoUrl = process.env.MONGO_URL || 'mongodb://mongo:27017/lidian?replicaSet=rs0';
  const client = new MongoClient(mongoUrl);
  await client.connect();
  await seedLegacy(client.db(), process.argv.includes('--drop'));
  await client.close();
  console.log('legacy seed complete');
}
main().catch((err) => { console.error('legacy seed failed', err); process.exitCode = 1; });

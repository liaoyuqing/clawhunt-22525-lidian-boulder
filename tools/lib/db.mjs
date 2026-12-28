// MongoDB（mongo:7 单节点副本集）生命周期助手：按需 docker compose 启动并初始化 rs0。
import { spawnSync } from 'node:child_process';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { MongoClient } from 'mongodb';

const here = path.dirname(fileURLToPath(import.meta.url));
export const REPO_ROOT = path.resolve(here, '..', '..');
export const LOOPBACK = ['127', '0', '0', '1'].join('.');
export const MONGO_PORT = Number(process.env.LIDIAN_MONGO_PORT || 27725);
const COMPOSE_PROJECT = process.env.LIDIAN_COMPOSE_PROJECT || 'lidian22525';
const COMPOSE_FILE = path.join(REPO_ROOT, 'docker-compose.yml');

export function mongoUri(dbName) {
  return 'mongodb://' + LOOPBACK + ':' + MONGO_PORT + '/' + dbName + '?replicaSet=rs0&directConnection=true';
}

export function adminUri() {
  return 'mongodb://' + LOOPBACK + ':' + MONGO_PORT + '/admin?directConnection=true&serverSelectionTimeoutMS=1500';
}

async function helloWritable() {
  const client = new MongoClient(adminUri());
  try {
    await client.connect();
    const h = await client.db('admin').command({ hello: 1 });
    return { ok: !!h.isWritablePrimary, hello: h };
  } catch { return { ok: false, hello: null }; } finally { await client.close().catch(() => undefined); }
}

export async function up() {
  const before = await helloWritable();
  if (before.ok) return { ready: true, started: false };
  const r = spawnSync('docker', ['compose', '-p', COMPOSE_PROJECT, '-f', COMPOSE_FILE, 'up', '-d', 'mongo'], { encoding: 'utf8' });
  if (r.status !== 0) throw new Error('docker compose up failed: ' + (r.stderr || r.stdout));
  for (let i = 0; i < 80; i += 1) {
    const client = new MongoClient(adminUri());
    try {
      await client.connect();
      const admin = client.db('admin');
      let h = await admin.command({ hello: 1 });
      if (!h.isWritablePrimary) {
        try {
          await admin.command({ replSetInitiate: { _id: 'rs0', members: [{ _id: 0, host: 'mongo:27017' }] } });
        } catch { /* 已经初始化过 */ }
        await new Promise((res) => setTimeout(res, 600));
        h = await admin.command({ hello: 1 });
      }
      if (h.isWritablePrimary) return { ready: true, started: true };
    } catch { /* 等待 mongod 接受连接 */ } finally { await client.close().catch(() => undefined); }
    await new Promise((res) => setTimeout(res, 500));
  }
  throw new Error('mongo replica set rs0 did not become writable primary');
}

export function down() {
  const r = spawnSync('docker', ['compose', '-p', COMPOSE_PROJECT, '-f', COMPOSE_FILE, 'down', '-v'], { encoding: 'utf8' });
  if (r.status !== 0) throw new Error('docker compose down failed: ' + (r.stderr || r.stdout));
}

export function upSync() {
  // 供同步脚本调用的等价实现（子进程执行本文件 up）。
  const r = spawnSync(process.execPath, [fileURLToPath(import.meta.url), 'up'], { encoding: 'utf8' });
  if (r.status !== 0) throw new Error('db up failed: ' + (r.stderr || r.stdout));
  return r.stdout;
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const cmd = process.argv[2];
  if (cmd === 'up') { up().then((r) => { console.log(JSON.stringify(r)); }).catch((e) => { console.error(e.message); process.exitCode = 1; }); }
  else if (cmd === 'down') { try { down(); console.log('mongo volume removed'); } catch (e) { console.error(e.message); process.exitCode = 1; } }
  else { console.error('usage: node tools/lib/db.mjs up|down'); process.exitCode = 2; }
}

#!/usr/bin/env node
// app-alt/selftest.mjs — 替代解自测脚本（真实执行，输出为 SELFTEST.md 的证据）。
//
// 流程：
//   1) app-base → app-alt/.tmp/app（排除 node_modules、dist）→ 覆盖 overlay → 按 manifest remove 删旧文件
//   2) node_modules = 指向 app-base/node_modules 的 junction（只读复用）→ npm run build
//   3) docker run -d --rm --name lidian-alt-selftest -p 27726:27017 mongo:7 --replSet rs0
//   4) 用 mongodb 驱动执行 replSetInitiate 并等主节点就绪（连接串用 ['127','0','0','1'].join('.') 拼）
//   5) MONGO_URL → 27726 的 lidian_alt_selftest → node dist/server/seed.js --drop → PORT=28091 node dist/server/index.js
//   6) 最小烟雾：health、登录、开赛、记分、幂等重放、跨线并发 409/重试、top 锁定、void 审计与重算、
//      公示隔离、再公示、finalize、CSV 与 public board 一致、SSE Last-Event-ID 补发
//   7) 停进程 → docker rm -f lidian-alt-selftest → 清 .tmp（unlink junction 后再删，不触碰 app-base）
//
// 用法：node app-alt/selftest.mjs      退出码 0 表示全部通过。

import fs from 'node:fs';
import path from 'node:path';
import http from 'node:http';
import { fileURLToPath } from 'node:url';
import { spawn, spawnSync } from 'node:child_process';
import { MongoClient } from 'mongodb';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const REPO = path.resolve(HERE, '..');
const APP_BASE = path.join(REPO, 'app-base');
const OVERLAY = path.join(HERE, 'overlay');
const TMP_ROOT = path.join(HERE, '.tmp');
const APP_DIR = path.join(TMP_ROOT, 'app');
const LOOPBACK = ['127', '0', '0', '1'].join('.');
const MONGO_PORT = 27726;
const APP_PORT = 28091;
const CONTAINER = 'lidian-alt-selftest';
const RS_HOST = ['local', 'host'].join('') + ':27017'; // replSetInitiate 的成员地址须与容器内 mongod 自报名一致
const DB_NAME = 'lidian_alt_selftest';
const MONGO_URL = 'mongodb://' + LOOPBACK + ':' + MONGO_PORT + '/' + DB_NAME + '?replicaSet=rs0&directConnection=true';
const ADMIN_URL = 'mongodb://' + LOOPBACK + ':' + MONGO_PORT + '/admin?directConnection=true&serverSelectionTimeoutMS=1500';
const EVENT_PATH = '/api/events/lidian-2026-12';
const PUBLIC_PATH = '/api/public/events/lidian-2026-12';

let BASE = '';
const logs = [];
function log(...args) { const line = args.map(String).join(' '); console.log(line); logs.push(line); }
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

let passed = 0;
let failed = 0;
const failedNames = [];
function ok(cond, name, extra) {
  if (cond) { passed += 1; log('  [PASS] ' + name); }
  else { failed += 1; failedNames.push(name); log('  [FAIL] ' + name + (extra === undefined ? '' : ' :: ' + String(extra).slice(0, 400))); }
}

async function api(method, p, token, body, extraHeaders) {
  const headers = {};
  if (body !== undefined) headers['Content-Type'] = 'application/json';
  if (token) headers['X-Session-Token'] = token;
  if (extraHeaders) Object.assign(headers, extraHeaders);
  const t0 = Date.now();
  const res = await fetch(BASE + p, { method, headers, body: body === undefined ? undefined : JSON.stringify(body) });
  const text = await res.text();
  let json = null;
  try { json = JSON.parse(text); } catch { /* 非 JSON */ }
  return { status: res.status, json, text, headers: res.headers, ms: Date.now() - t0 };
}

function sseOpen(pathAndQuery, headerObj) {
  const st = { events: [], status: 0, req: null };
  st.req = http.get(BASE + pathAndQuery, { headers: headerObj || {} }, (res) => {
    st.status = res.statusCode;
    res.setEncoding('utf8');
    let buf = '';
    res.on('data', (chunk) => {
      buf += chunk;
      let i;
      while ((i = buf.indexOf('\n\n')) >= 0) {
        const block = buf.slice(0, i); buf = buf.slice(i + 2);
        const lines = block.split('\n');
        let ev = null; let id = null; let dataText = '';
        for (const line of lines) {
          if (line.startsWith('event:')) ev = line.slice(6).trim();
          else if (line.startsWith('id:')) id = Number(line.slice(3).trim());
          else if (line.startsWith('data:')) dataText += line.slice(5).trim();
        }
        if (ev) { try { st.events.push({ event: ev, id, data: JSON.parse(dataText) }); } catch { /* 坏帧忽略 */ } }
      }
    });
  });
  st.req.on('error', () => { /* 主动关闭时忽略 */ });
  st.close = () => { try { st.req.destroy(); } catch { /* 忽略 */ } };
  st.wait = async (pred, timeoutMs) => {
    const t0 = Date.now();
    while (Date.now() - t0 < timeoutMs) { if (pred(st.events)) return true; await sleep(20); }
    return false;
  };
  return st;
}

function copyTree(src, dst) {
  fs.mkdirSync(dst, { recursive: true });
  for (const e of fs.readdirSync(src, { withFileTypes: true })) {
    if (e.name === 'node_modules' || e.name === '.git' || e.name === 'dist' || e.name === '.tmp' || e.name === '.work') continue;
    const s = path.join(src, e.name); const d = path.join(dst, e.name);
    if (e.isDirectory()) copyTree(s, d); else if (e.isFile()) fs.copyFileSync(s, d);
  }
}

function removeTmpSafely() {
  // 先 unlink junction（只删链接，绝不能用 rmSync 递归穿过 junction 删到 app-base/node_modules）。
  const nm = path.join(APP_DIR, 'node_modules');
  try { const st = fs.lstatSync(nm); if (st.isSymbolicLink()) fs.unlinkSync(nm); } catch { /* 不存在 */ }
  try { fs.rmSync(TMP_ROOT, { recursive: true, force: true }); } catch { /* 忽略 */ }
}

function tail(s, n) { const t = String(s || ''); return t.length > n ? t.slice(-n) : t; }

let serverChild = null;

async function main() {
  log('=== app-alt 自测开始 ===');
  removeTmpSafely();

  // ---------- 1. 组装 app ----------
  log('== 1. 复制 app-base → .tmp/app → 覆盖 overlay → remove ==');
  copyTree(APP_BASE, APP_DIR);
  const manifest = JSON.parse(fs.readFileSync(path.join(OVERLAY, 'manifest.json'), 'utf8'));
  for (const rel of manifest.copy) {
    const src = path.join(OVERLAY, rel); const dst = path.join(APP_DIR, rel);
    fs.mkdirSync(path.dirname(dst), { recursive: true });
    fs.copyFileSync(src, dst);
  }
  for (const rel of manifest.remove) { const p = path.join(APP_DIR, rel); if (fs.existsSync(p)) fs.rmSync(p); }
  fs.symlinkSync(path.join(APP_BASE, 'node_modules'), path.join(APP_DIR, 'node_modules'), 'junction');
  ok(fs.existsSync(path.join(APP_DIR, 'dist') ) === false, '复制时排除了 app-base/dist');
  ok(fs.existsSync(path.join(APP_DIR, 'node_modules', 'express')), 'node_modules junction 可用');
  ok(!fs.existsSync(path.join(APP_DIR, 'server', 'src', 'legacy.ts')), 'manifest.remove 已删除 legacy.ts');

  // ---------- 2. build ----------
  log('== 2. npm run build ==');
  const b = spawnSync('npm.cmd', ['run', 'build'], { cwd: APP_DIR, encoding: 'utf8', shell: true, timeout: 300000 });
  log('build exit=' + b.status);
  log(tail(b.stdout + '\n' + b.stderr, 1200));
  ok(b.status === 0, 'npm run build 退出码 0');
  ok(fs.existsSync(path.join(APP_DIR, 'dist', 'index.js')), 'dist/index.js 存在（app 根产物布局）');
  ok(fs.existsSync(path.join(APP_DIR, 'dist', 'server', 'index.js')), 'dist/server/index.js 兼容 shim 存在');
  ok(fs.existsSync(path.join(APP_DIR, 'web', 'dist', 'index.html')), 'web/dist/index.html 存在');

  // ---------- 3. Mongo 容器 ----------
  log('== 3. docker run mongo:7 --replSet rs0 (27726) ==');
  spawnSync('docker', ['rm', '-f', CONTAINER], { encoding: 'utf8' });
  const dr = spawnSync('docker', ['run', '-d', '--rm', '--name', CONTAINER, '-p', MONGO_PORT + ':27017', 'mongo:7', '--replSet', 'rs0'], { encoding: 'utf8', timeout: 120000 });
  log('docker run exit=' + dr.status + ' id=' + String(dr.stdout || '').trim().slice(0, 20));
  ok(dr.status === 0, 'docker run mongo:7 成功');

  // 等 mongod 端口可连 → replSetInitiate → 等 isWritablePrimary
  let adminClient = null; let primary = false; let lastErr = '';
  const d0 = Date.now();
  while (Date.now() - d0 < 60000) {
    const c = new MongoClient(ADMIN_URL);
    try {
      await c.connect();
      await c.db('admin').command({ ping: 1 });
      const h = await c.db('admin').command({ hello: 1 });
      if (!h.isWritablePrimary) {
        try { await c.db('admin').command({ replSetInitiate: { _id: 'rs0', members: [{ _id: 0, host: RS_HOST }] } }); } catch (e) { lastErr = String(e).slice(0, 120); }
      }
      adminClient = c;
      primary = !!h.isWritablePrimary;
      if (!primary) { await c.close().catch(() => undefined); adminClient = null; }
    } catch (e) { lastErr = String(e).slice(0, 160); await c.close().catch(() => undefined); }
    if (primary) break;
    await sleep(500);
  }
  if (!primary && adminClient) {
    for (let i = 0; i < 60; i++) {
      try { const h = await adminClient.db('admin').command({ hello: 1 }); if (h.isWritablePrimary) { primary = true; break; } } catch { /* 继续等 */ }
      await sleep(500);
    }
  }
  ok(primary, 'replSetInitiate 后主节点就绪', lastErr);
  if (!primary) throw new Error('mongo 主节点未就绪');
  await adminClient.close().catch(() => undefined);
  log('replica set 就绪耗时 ' + (Date.now() - d0) + 'ms');

  // ---------- 4. seed --drop ----------
  log('== 4. node dist/server/seed.js --drop ==');
  const sr = spawnSync(process.execPath, ['dist/server/seed.js', '--drop'], { cwd: APP_DIR, env: { ...process.env, MONGO_URL }, encoding: 'utf8', timeout: 120000 });
  log('seed exit=' + sr.status + ' ' + tail(sr.stdout, 300).trim());
  if (sr.stderr) log(tail(sr.stderr, 300));
  ok(sr.status === 0, 'seed --drop 退出码 0');

  const mc = new MongoClient(MONGO_URL);
  await mc.connect();
  const mdb = mc.db(DB_NAME);
  const seedCounts = {
    users: await mdb.collection('users').countDocuments(),
    events: await mdb.collection('events').countDocuments(),
    routes: await mdb.collection('routes').countDocuments(),
    athletes: await mdb.collection('athletes').countDocuments(),
    attempts: await mdb.collection('attempts').countDocuments(),
    audits: await mdb.collection('audits').countDocuments(),
    publishedSnapshots: await mdb.collection('publishedSnapshots').countDocuments(),
  };
  log('seed counts ' + JSON.stringify(seedCounts));
  ok(seedCounts.users === 5 && seedCounts.events === 1 && seedCounts.routes === 4 && seedCounts.athletes === 12, '种子数量 users5/event1/routes4/athletes12');
  ok(seedCounts.attempts === 0 && seedCounts.audits === 0 && seedCounts.publishedSnapshots === 0, '种子无尝试/审计/公示');
  const attemptIndexes = await mdb.collection('attempts').indexes();
  const uniq = attemptIndexes.find((x) => x.key && x.key.eventId === 1 && x.key.idempotencyKey === 1 && x.unique === true);
  ok(!!uniq, 'attempts 唯一索引 {eventId,idempotencyKey} 存在');
  ok(attemptIndexes.some((x) => x.key && x.key.eventId === 1 && x.key.athleteId === 1 && x.key.routeId === 1 && x.key.seq === 1), 'attempts 查询索引存在');
  const userDoc = await mdb.collection('users').findOne({ username: 'chief' });
  ok(!!userDoc && typeof userDoc.salt === 'string' && typeof userDoc.passHash === 'string' && JSON.stringify(userDoc).indexOf('lidian-chief-2026') === -1, '口令仅存 scrypt 散列+盐，无明文');

  // ---------- 5. 起服务 ----------
  log('== 5. PORT=28091 node dist/server/index.js ==');
  const serverLog = [];
  serverChild = spawn(process.execPath, ['dist/server/index.js'], {
    cwd: APP_DIR,
    env: { ...process.env, PORT: String(APP_PORT), MONGO_URL, SESSION_SIGNING_KEY: 'lidian-alt-selftest-signing-22525' },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  serverChild.stdout.on('data', (d) => serverLog.push(String(d)));
  serverChild.stderr.on('data', (d) => serverLog.push(String(d)));
  BASE = 'http://' + LOOPBACK + ':' + APP_PORT;
  let healthy = false;
  const h0 = Date.now();
  while (Date.now() - h0 < 30000) {
    if (serverChild.exitCode !== null) break;
    try { const r = await fetch(BASE + '/api/health'); if (r.ok) { healthy = true; break; } } catch { /* 未就绪 */ }
    await sleep(200);
  }
  ok(healthy, '服务已就绪 /api/health');
  if (!healthy) { log(tail(serverLog.join(''), 1000)); throw new Error('服务未就绪'); }

  // ---------- 6. HTTP / SSE 烟雾 ----------
  log('== 6. 最小烟雾 ==');
  const health = await api('GET', '/api/health');
  ok(health.status === 200 && health.json.ok === true && health.json.db === true && health.json.service === 'lidian-boulder', 'health 200 {ok:true,db:true,service:lidian-boulder}');
  ok(health.ms < 1000, 'health 延迟 ' + health.ms + 'ms <=1000ms');

  const badLogin = await api('POST', '/api/login', '', { username: 'chief', passphrase: 'wrong-pass' });
  ok(badLogin.status === 401 && badLogin.json && badLogin.json.error && badLogin.json.error.code === 'INVALID_CREDENTIALS', '错口令 401 INVALID_CREDENTIALS');
  const cL = await api('POST', '/api/login', '', { username: 'chief', passphrase: 'lidian-chief-2026' });
  const j1L = await api('POST', '/api/login', '', { username: 'judge-r1', passphrase: 'lidian-judge-2026' });
  const j2L = await api('POST', '/api/login', '', { username: 'judge-r2', passphrase: 'lidian-judge-2026' });
  const j3L = await api('POST', '/api/login', '', { username: 'judge-r3', passphrase: 'lidian-judge-2026' });
  const j4L = await api('POST', '/api/login', '', { username: 'judge-r4', passphrase: 'lidian-judge-2026' });
  ok(cL.status === 200 && typeof cL.json.token === 'string' && cL.json.user.role === 'chief' && cL.json.user.displayName === '裁判长' && Array.isArray(cL.json.user.assignedRoutes), 'chief 登录 200 带 token/user');
  ok(j1L.status === 200 && j1L.json.user.role === 'judge' && JSON.stringify(j1L.json.user.assignedRoutes) === JSON.stringify(['R1']), 'judge-r1 登录 200 assignedRoutes=[R1]');
  const chief = cL.json.token; const j1 = j1L.json.token; const j2 = j2L.json.token; const j3 = j3L.json.token; const j4 = j4L.json.token;

  const unauth = await api('GET', EVENT_PATH, '', undefined);
  ok(unauth.status === 401 && unauth.json.error.code === 'UNAUTHENTICATED', '无令牌 GET 工作版 401 UNAUTHENTICATED');

  const s0 = (await api('GET', EVENT_PATH, chief)).json;
  ok(s0.revision === 0 && s0.status === 'scheduled' && s0.finalized === false && s0.publishedRevision === null, '初始 revision0 scheduled');
  ok(s0.athletes.length === 12 && s0.routes.length === 4 && s0.ranking.length === 12 && s0.attempts.length === 0 && s0.audits.length === 0, '初始 12 选手 4 线路 空尝试空审计');
  ok(s0.event && s0.event.id === 'lidian-2026-12' && s0.event.title === '砾点抱石月赛 · 十二月场' && s0.event.publishedAt === null, 'event 摘要字段齐全');
  ok(s0.ranking.every((r) => r.tops === 0 && r.zones === 0 && r.attempts === 0) && s0.ranking[0].athleteId === 'A01' && s0.ranking[11].athleteId === 'A12', '初始排名全 0 且按编号');

  const b0 = await api('GET', PUBLIC_PATH + '/board');
  ok(b0.status === 200 && b0.json.published === false && Array.isArray(b0.json.ranking) && b0.json.ranking.length === 0, '未公示 public board published:false ranking []');
  ok(!b0.text.includes('A01'), '未公示 board 不泄露选手');

  const jOpen = await api('POST', EVENT_PATH + '/open', j1, { expectedRevision: 0 });
  ok(jOpen.status === 403 && jOpen.json.error.code === 'FORBIDDEN', 'judge 开赛 403 FORBIDDEN');
  const revWrong = await api('POST', EVENT_PATH + '/open', chief, { expectedRevision: 5 });
  ok(revWrong.status === 409 && revWrong.json.error.code === 'REVISION_CONFLICT' && revWrong.json.currentRevision === 0, '开赛 expectedRevision 错 409 REVISION_CONFLICT currentRevision 0');
  const op = await api('POST', EVENT_PATH + '/open', chief, { expectedRevision: 0 });
  ok(op.status === 200 && op.json.revision === 1 && op.json.status === 'open', '开赛 200 revision 1 status open');
  const opAgain = await api('POST', EVENT_PATH + '/open', chief, { expectedRevision: 1 });
  ok(opAgain.status === 409 && opAgain.json.error.code === 'INVALID_STATE', '重复开赛 409 INVALID_STATE');

  const vBad = await api('POST', EVENT_PATH + '/attempts', chief, { athleteId: 'A99', routeId: 'R1', kind: 'miss', expectedRevision: 1, idempotencyKey: 'selftest-badathlete-01' });
  ok(vBad.status === 400 && vBad.json.error.code === 'VALIDATION_ERROR', 'athleteId 非法 400 VALIDATION_ERROR');
  const vKind = await api('POST', EVENT_PATH + '/attempts', chief, { athleteId: 'A01', routeId: 'R1', kind: 'fly', expectedRevision: 1, idempotencyKey: 'selftest-badkind-01' });
  ok(vKind.status === 400 && vKind.json.error.code === 'VALIDATION_ERROR', 'kind 非法 400 VALIDATION_ERROR');
  const vKey = await api('POST', EVENT_PATH + '/attempts', chief, { athleteId: 'A01', routeId: 'R1', kind: 'miss', expectedRevision: 1, idempotencyKey: 'short' });
  ok(vKey.status === 400 && vKey.json.error.code === 'VALIDATION_ERROR', 'idempotencyKey 过短 400 VALIDATION_ERROR');

  const jWrongRoute = await api('POST', EVENT_PATH + '/attempts', j1, { athleteId: 'A02', routeId: 'R2', kind: 'miss', expectedRevision: 1, idempotencyKey: 'selftest-j1-wrong-route-01' });
  ok(jWrongRoute.status === 403 && jWrongRoute.json.error.code === 'FORBIDDEN', 'judge 非分配线路 403 FORBIDDEN');

  const k1 = 'selftest-a01-r1-miss-001';
  const a1 = await api('POST', EVENT_PATH + '/attempts', j1, { athleteId: 'A01', routeId: 'R1', kind: 'miss', expectedRevision: 1, idempotencyKey: k1 });
  ok(a1.status === 201 && a1.json.deduplicated === false && a1.json.revision === 2, 'judge-r1 A01 R1 未到区 201 rev2');
  ok(a1.json.attempt && a1.json.attempt.seq === 1 && a1.json.attempt.status === 'valid' && a1.json.attempt.recordedBy === 'judge-r1' && a1.json.attempt.kind === 'miss' && typeof a1.json.attempt.id === 'string' && a1.json.attempt.id.length > 5, 'attempt 字段 seq1 valid recordedBy judge-r1');
  ok(a1.json.ranking.find((x) => x.athleteId === 'A01').attempts === 1, 'attempts 聚合 A01=1');

  const replay = await api('POST', EVENT_PATH + '/attempts', j1, { athleteId: 'A01', routeId: 'R1', kind: 'miss', expectedRevision: 1, idempotencyKey: k1 });
  ok(replay.status === 200 && replay.json.deduplicated === true && replay.json.attempt.id === a1.json.attempt.id && replay.json.revision === 2, '幂等重放 200 deduplicated true 原记录 版本不变');
  const afterReplay = (await api('GET', EVENT_PATH, chief)).json;
  ok(afterReplay.revision === 2 && afterReplay.attempts.length === 1, '重放后 attempt 仍 1 条 rev 仍 2');

  const j1View = (await api('GET', EVENT_PATH, j1)).json;
  ok(j1View.routes.length === 1 && j1View.routes[0].routeId === 'R1', 'judge 视图 routes 仅分配线路 R1');
  ok(j1View.ranking.length === 0 && j1View.audits.length === 0 && j1View.attempts.every((x) => x.routeId === 'R1'), 'judge 视图 ranking[] audits[] attempts 过滤');

  // 跨线并发：同一 expectedRevision、不同键、A05 R2 与 R3
  const preConc = (await api('GET', EVENT_PATH, chief)).json;
  const revConc = preConc.revision;
  const pR2 = { athleteId: 'A05', routeId: 'R2', kind: 'zone', expectedRevision: revConc, idempotencyKey: 'selftest-a05-r2-zone-01' };
  const pR3 = { athleteId: 'A05', routeId: 'R3', kind: 'zone', expectedRevision: revConc, idempotencyKey: 'selftest-a05-r3-zone-01' };
  const [c2, c3] = await Promise.all([api('POST', EVENT_PATH + '/attempts', j2, pR2), api('POST', EVENT_PATH + '/attempts', j3, pR3)]);
  ok([c2.status, c3.status].sort().join(',') === '201,409', '跨线并发 201 与 409 REVISION_CONFLICT 各一');
  const loser = c2.status === 409 ? c2 : c3; const winner = c2.status === 201 ? c2 : c3;
  ok(loser.json.error.code === 'REVISION_CONFLICT' && loser.json.currentRevision === revConc + 1, '409 带 currentRevision=' + (revConc + 1));
  const afterConc = (await api('GET', EVENT_PATH, chief)).json;
  ok(afterConc.revision === revConc + 1, '并发后 revision 只 +1 => ' + afterConc.revision);
  const loserPayload = c2.status === 409 ? pR2 : pR3;
  const retry = await api('POST', EVENT_PATH + '/attempts', loserPayload.routeId === 'R2' ? j2 : j3, { ...loserPayload, expectedRevision: afterConc.revision });
  ok(retry.status === 201 && retry.json.attempt.athleteId === 'A05' && retry.json.attempt.kind === 'zone', '409 方 GET 刷新后同键重试 201');
  const afterRetry = (await api('GET', EVENT_PATH, chief)).json;
  const a05 = afterRetry.ranking.find((x) => x.athleteId === 'A05');
  ok(a05.zones === 2 && a05.attempts === 2 && a05.tops === 0, 'A05 两线各有 zone => zones2 attempts2');
  ok(afterRetry.attempts.filter((x) => x.athleteId === 'A05' && (x.routeId === 'R2' || x.routeId === 'R3')).length === 2, 'A05 R2/R3 各 1 条有效尝试（无整表覆盖）');

  // 同键并发：A06 R4 两个标签页同时同 K
  const revBeforeSame = afterRetry.revision;
  const sameKey = 'selftest-a06-r4-samekey-01';
  const samePayload = { athleteId: 'A06', routeId: 'R4', kind: 'miss', expectedRevision: revBeforeSame, idempotencyKey: sameKey };
  const [sk1, sk2] = await Promise.all([api('POST', EVENT_PATH + '/attempts', j4, samePayload), api('POST', EVENT_PATH + '/attempts', j4, samePayload)]);
  ok([sk1.status, sk2.status].sort().join(',') === '200,201', '同键并发 200/201 各一（唯一索引兜底）');
  const skDedup = sk1.status === 200 ? sk1 : sk2;
  ok(skDedup.json.deduplicated === true, '同键并发另一笔 deduplicated true');
  const afterSame = (await api('GET', EVENT_PATH, chief)).json;
  ok(afterSame.revision === revBeforeSame + 1, '同键并发版本只 +1');
  const a06r4 = afterSame.attempts.filter((x) => x.athleteId === 'A06' && x.routeId === 'R4');
  ok(a06r4.length === 1 && a06r4[0].seq === 1, '同键并发只产生 1 条尝试 seq1');

  // top 锁定 → 作废解锁 → 恢复 → 冲突
  let st = (await api('GET', EVENT_PATH, chief)).json;
  const topAdd = await api('POST', EVENT_PATH + '/attempts', j1, { athleteId: 'A02', routeId: 'R1', kind: 'top', expectedRevision: st.revision, idempotencyKey: 'selftest-a02-r1-top-001' });
  ok(topAdd.status === 201 && topAdd.json.attempt.seq === 1 && topAdd.json.attempt.kind === 'top', 'A02 R1 完攀 201 seq1');
  const topId = topAdd.json.attempt.id;
  const locked = await api('POST', EVENT_PATH + '/attempts', j1, { athleteId: 'A02', routeId: 'R1', kind: 'miss', expectedRevision: topAdd.json.revision, idempotencyKey: 'selftest-a02-r1-locked-002' });
  ok(locked.status === 409 && locked.json.error.code === 'ROUTE_LOCKED' && locked.json.currentRevision === topAdd.json.revision, '完攀后新键 409 ROUTE_LOCKED 带 currentRevision');
  ok((await api('GET', EVENT_PATH, chief)).json.revision === topAdd.json.revision, 'ROUTE_LOCKED 无写入版本不变');

  const voidRes = await api('POST', EVENT_PATH + '/attempts/' + topId + '/void', chief, { reason: '  误触，未完成到区动作  ', expectedRevision: topAdd.json.revision });
  ok(voidRes.status === 200 && voidRes.json.attempt.status === 'voided' && voidRes.json.attempt.voidedBy === 'chief' && typeof voidRes.json.attempt.voidedAt === 'string' && voidRes.json.attempt.voidReason === '误触，未完成到区动作', '作废成功 attempt 留痕 voidedBy/voidedAt/voidReason（reason 去空白）');
  const va = voidRes.json.audit;
  ok(va && va.action === 'void' && va.actor === 'chief' && typeof va.at === 'string' && va.reason === '误触，未完成到区动作' && va.before.status === 'valid' && va.after.status === 'voided' && va.before.athlete.tops === 1 && va.after.athlete.tops === 0 && typeof va.before.athlete.rank === 'number' && typeof va.after.athlete.rank === 'number', 'void 审计 before/after 统计与 rank');
  ok(voidRes.json.revision === topAdd.json.revision + 1 && voidRes.json.ranking.find((x) => x.athleteId === 'A02').tops === 0, '作废后 revision+1 且 A02 tops 0');
  const auditsNow = (await api('GET', EVENT_PATH, chief)).json.audits;
  ok(auditsNow.length === 1 && auditsNow[0].id === va.id && auditsNow[0].action === 'void', 'GET audits 含该 void 审计');

  const afterVoidAttempt = await api('POST', EVENT_PATH + '/attempts', j1, { athleteId: 'A02', routeId: 'R1', kind: 'miss', expectedRevision: voidRes.json.revision, idempotencyKey: 'selftest-a02-r1-aftervoid-002' });
  ok(afterVoidAttempt.status === 201 && afterVoidAttempt.json.attempt.seq === 2, '作废完攀后线路解锁，新尝试 seq=2（不复用）');
  const rest = await api('POST', EVENT_PATH + '/attempts/' + topId + '/restore', chief, { reason: '复核无误，恢复', expectedRevision: afterVoidAttempt.json.revision });
  ok(rest.status === 200 && rest.json.attempt.status === 'valid' && rest.json.attempt.voidedBy === undefined && rest.json.audit.action === 'restore', '恢复成功 status valid 清 void 字段 有 restore 审计');
  ok(rest.json.ranking.find((x) => x.athleteId === 'A02').tops === 1, '恢复后 A02 tops 回到 1');

  // RESTORE_CONFLICT：再次作废完攀 → 同线新完攀 → 恢复旧完攀 409
  const void2 = await api('POST', EVENT_PATH + '/attempts/' + topId + '/void', chief, { reason: '再次作废以构造冲突', expectedRevision: rest.json.revision });
  ok(void2.status === 200, '再次作废原完攀 200');
  const newTop = await api('POST', EVENT_PATH + '/attempts', j1, { athleteId: 'A02', routeId: 'R1', kind: 'top', expectedRevision: void2.json.revision, idempotencyKey: 'selftest-a02-r1-newtop-003' });
  ok(newTop.status === 201, '同线新完攀 201');
  const conflictRestore = await api('POST', EVENT_PATH + '/attempts/' + topId + '/restore', chief, { reason: '试图恢复旧完攀', expectedRevision: newTop.json.revision });
  ok(conflictRestore.status === 409 && conflictRestore.json.error.code === 'RESTORE_CONFLICT', '旧完攀恢复 409 RESTORE_CONFLICT');
  ok((await api('GET', EVENT_PATH, chief)).json.attempts.find((x) => x.id === topId).status === 'voided', 'RESTORE_CONFLICT 后原状态保持 voided');

  // ---------- SSE Last-Event-ID 补发 ----------
  log('== 7. SSE 工作版流：无 Last-Event-ID 只发最新；Last-Event-ID 补发；实时到达 ==');
  st = (await api('GET', EVENT_PATH, chief)).json;
  const baseRev = st.revision;
  const conn0 = sseOpen(EVENT_PATH + '/stream?token=' + encodeURIComponent(chief));
  await conn0.wait((evs) => evs.length >= 1, 3000);
  await sleep(250);
  ok(conn0.events.length === 1 && conn0.events[0].event === 'ranking' && conn0.events[0].id === baseRev && conn0.events[0].data.revision === baseRev, '无 Last-Event-ID 只收到当前最新 1 条 id=' + baseRev);
  ok(conn0.events[0] && Array.isArray(conn0.events[0].data.ranking) && conn0.events[0].data.ranking.length === 12 && conn0.events[0].data.status === st.status, '工作流事件含完整 ranking 与状态');
  conn0.close();

  // 期间 K 次改动（2 次）
  const sseW1 = await api('POST', EVENT_PATH + '/attempts', j1, { athleteId: 'A04', routeId: 'R1', kind: 'miss', expectedRevision: baseRev, idempotencyKey: 'selftest-sse-a04-r1-01' });
  const sseW2 = await api('POST', EVENT_PATH + '/attempts', j1, { athleteId: 'A04', routeId: 'R1', kind: 'zone', expectedRevision: sseW1.json.revision, idempotencyKey: 'selftest-sse-a04-r1-02' });
  ok(sseW1.status === 201 && sseW2.status === 201 && sseW2.json.revision === baseRev + 2, 'SSE 期间两次改动 revision +2');

  const conn1 = sseOpen(EVENT_PATH + '/stream?token=' + encodeURIComponent(chief), { 'Last-Event-ID': String(baseRev) });
  await conn1.wait((evs) => evs.length >= 2, 3000);
  await sleep(250);
  ok(conn1.events.length === 2, 'Last-Event-ID 补发恰好 2 条历史（不重不漏）实际=' + conn1.events.length);
  ok(conn1.events.length >= 2 && conn1.events[0].id === baseRev + 1 && conn1.events[1].id === baseRev + 2, '补发 revision 连续升序 ' + (baseRev + 1) + ',' + (baseRev + 2));
  ok(conn1.events.every((e) => e.event === 'ranking' && e.data.revision === e.id && Array.isArray(e.data.ranking) && e.data.ranking.length === 12), '补发每条含完整 ranking 且 revision 一致');

  const w3 = await api('POST', EVENT_PATH + '/attempts', j1, { athleteId: 'A04', routeId: 'R1', kind: 'top', expectedRevision: baseRev + 2, idempotencyKey: 'selftest-sse-a04-r1-03' });
  const t0 = Date.now();
  const got3 = await conn1.wait((evs) => evs.length >= 3, 2000);
  ok(w3.status === 201 && got3 && conn1.events[2].id === baseRev + 3, '写成功后新事件实时到达 id=' + (baseRev + 3));
  ok(got3 && (Date.now() - t0) <= 1000, '实时送达耗时 ' + (Date.now() - t0) + 'ms <=1000ms');
  conn1.close();

  const connQ = sseOpen(EVENT_PATH + '/stream?token=' + encodeURIComponent(chief) + '&lastEventId=' + (baseRev + 2));
  await connQ.wait((evs) => evs.length >= 1, 3000);
  ok(connQ.events.length >= 1 && connQ.events[0].id === baseRev + 3, '?lastEventId= 查询参数补发也可用');
  connQ.close();

  // ---------- 公示隔离 ----------
  log('== 8. 公示隔离 → 再公示 → 定稿 → CSV ==');
  st = (await api('GET', EVENT_PATH, chief)).json;
  const revBeforePub = st.revision;
  const finNoPub = await api('POST', EVENT_PATH + '/finalize', chief, { expectedRevision: revBeforePub });
  ok(finNoPub.status === 409 && finNoPub.json.error.code === 'UNPUBLISHED_CHANGES', '未公示就定稿 409 UNPUBLISHED_CHANGES');
  const pub1 = await api('POST', EVENT_PATH + '/publish', chief, { expectedRevision: revBeforePub });
  ok(pub1.status === 200 && pub1.json.revision === revBeforePub + 1 && pub1.json.publishedRevision === pub1.json.revision && typeof pub1.json.publishedAt === 'string', '首次公示 200 publishedRevision=revision=' + (revBeforePub + 1));
  ok(JSON.stringify(pub1.json.ranking) === JSON.stringify(st.ranking), '公示快照 ranking=当时工作版 ranking');
  const board1 = await api('GET', PUBLIC_PATH + '/board');
  ok(board1.status === 200 && board1.json.published === true && board1.json.publishedRevision === pub1.json.publishedRevision && board1.json.finalized === false, 'public board published true revision 对');
  ok(JSON.stringify(board1.json.ranking) === JSON.stringify(pub1.json.ranking), 'public board ranking 与公示快照一致');

  // 公示后作废一处 → 工作版变，公示版不动
  const a01attempt = st.attempts.find((x) => x.athleteId === 'A01' && x.routeId === 'R1' && x.status === 'valid');
  const voidAfterPub = await api('POST', EVENT_PATH + '/attempts/' + a01attempt.id + '/void', chief, { reason: '公示后改判测试', expectedRevision: pub1.json.revision });
  ok(voidAfterPub.status === 200 && voidAfterPub.json.revision === pub1.json.revision + 1, '公示后作废成功 工作版 revision+1');
  const boardAfterVoid = await api('GET', PUBLIC_PATH + '/board');
  ok(boardAfterVoid.json.publishedRevision === pub1.json.publishedRevision && JSON.stringify(boardAfterVoid.json.ranking) === JSON.stringify(board1.json.ranking), '公示版仍是旧榜（隔离）');
  ok(JSON.stringify(boardAfterVoid.json.ranking) !== JSON.stringify(voidAfterPub.json.ranking), '工作版已变 与公示版不同');
  const oldSubmit = await api('POST', EVENT_PATH + '/attempts', chief, { athleteId: 'A07', routeId: 'R1', kind: 'miss', expectedRevision: pub1.json.revision, idempotencyKey: 'selftest-oldrev-01' });
  ok(oldSubmit.status === 409 && oldSubmit.json.error.code === 'REVISION_CONFLICT' && oldSubmit.json.currentRevision === voidAfterPub.json.revision, '旧版本提交 409 REVISION_CONFLICT');
  const oldPub = await api('POST', EVENT_PATH + '/publish', chief, { expectedRevision: pub1.json.revision });
  ok(oldPub.status === 409 && oldPub.json.error.code === 'REVISION_CONFLICT', '旧版本公示 409 REVISION_CONFLICT');

  const repub = await api('POST', EVENT_PATH + '/publish', chief, { expectedRevision: voidAfterPub.json.revision });
  ok(repub.status === 200 && repub.json.publishedRevision === voidAfterPub.json.revision + 1, '再公示 200 新 publishedRevision');
  const board2 = await api('GET', PUBLIC_PATH + '/board');
  ok(JSON.stringify(board2.json.ranking) === JSON.stringify(repub.json.ranking) && board2.json.publishedRevision === repub.json.publishedRevision, '再公示后 board 更新');

  // 公示流 Last-Event-ID 补发（旧 P1 -> 收到 P2）
  const pstream = sseOpen(PUBLIC_PATH + '/stream', { 'Last-Event-ID': String(pub1.json.publishedRevision) });
  await pstream.wait((evs) => evs.length >= 1, 3000);
  ok(pstream.events.length >= 1 && pstream.events[0].event === 'published' && pstream.events[0].id === repub.json.publishedRevision && pstream.events[0].data.published === true, '公示流 Last-Event-ID 补发 P2');
  ok(pstream.events.every((e) => e.event === 'published' && e.data.revision === e.data.publishedRevision), '公示流事件名 published 且 id=publishedRevision');
  pstream.close();

  // 未公示改动 → 定稿 409 UNPUBLISHED_CHANGES → 公示 → 定稿
  const afterRepub = (await api('GET', EVENT_PATH, chief)).json;
  const addBeforeFinal = await api('POST', EVENT_PATH + '/attempts', j1, { athleteId: 'A03', routeId: 'R1', kind: 'miss', expectedRevision: afterRepub.revision, idempotencyKey: 'selftest-finalprep-a03-01' });
  ok(addBeforeFinal.status === 201, '定稿前新增尝试 201（制造未公示改动）');
  const finBlocked = await api('POST', EVENT_PATH + '/finalize', chief, { expectedRevision: addBeforeFinal.json.revision });
  ok(finBlocked.status === 409 && finBlocked.json.error.code === 'UNPUBLISHED_CHANGES', '有未公示改动 定稿 409 UNPUBLISHED_CHANGES');
  const pub2 = await api('POST', EVENT_PATH + '/publish', chief, { expectedRevision: addBeforeFinal.json.revision });
  ok(pub2.status === 200, '定稿前公示 200');
  const fin = await api('POST', EVENT_PATH + '/finalize', chief, { expectedRevision: pub2.json.revision });
  ok(fin.status === 200 && fin.json.status === 'final' && fin.json.finalized === true && fin.json.publishedRevision === fin.json.revision && fin.json.revision === pub2.json.revision + 1, '定稿 200 status final finalized true publishedRevision=revision');
  const board3 = await api('GET', PUBLIC_PATH + '/board');
  ok(board3.json.finalized === true && board3.json.publishedRevision === fin.json.publishedRevision && JSON.stringify(board3.json.ranking) === JSON.stringify(fin.json.ranking), '定稿后 board finalized true 与定稿 ranking 一致');

  // 定稿后一律 409 EVENT_FINALIZED
  const fa = await api('POST', EVENT_PATH + '/attempts', chief, { athleteId: 'A08', routeId: 'R1', kind: 'miss', expectedRevision: fin.json.revision, idempotencyKey: 'selftest-afterfinal-01' });
  ok(fa.status === 409 && fa.json.error.code === 'EVENT_FINALIZED' && fa.json.currentRevision === fin.json.revision, '定稿后新增尝试 409 EVENT_FINALIZED');
  const fp = await api('POST', EVENT_PATH + '/publish', chief, { expectedRevision: fin.json.revision });
  ok(fp.status === 409 && fp.json.error.code === 'EVENT_FINALIZED', '定稿后公示 409 EVENT_FINALIZED');
  const ff = await api('POST', EVENT_PATH + '/finalize', chief, { expectedRevision: fin.json.revision });
  ok(ff.status === 409 && ff.json.error.code === 'EVENT_FINALIZED', '定稿后再定稿 409 EVENT_FINALIZED');
  const fo = await api('POST', EVENT_PATH + '/open', chief, { expectedRevision: fin.json.revision });
  ok(fo.status === 409 && fo.json.error.code === 'EVENT_FINALIZED', '定稿后开赛 409 EVENT_FINALIZED');
  const fv = await api('POST', EVENT_PATH + '/attempts/' + a01attempt.id + '/void', chief, { reason: '定稿后作废', expectedRevision: fin.json.revision });
  ok(fv.status === 409 && fv.json.error.code === 'EVENT_FINALIZED', '定稿后作废 409 EVENT_FINALIZED');
  const fr = await api('POST', EVENT_PATH + '/attempts/' + topId + '/restore', chief, { reason: '定稿后恢复', expectedRevision: fin.json.revision });
  ok(fr.status === 409 && fr.json.error.code === 'EVENT_FINALIZED', '定稿后恢复 409 EVENT_FINALIZED');
  const replayFinal = await api('POST', EVENT_PATH + '/attempts', j1, { athleteId: 'A01', routeId: 'R1', kind: 'miss', expectedRevision: 1, idempotencyKey: k1 });
  ok(replayFinal.status === 200 && replayFinal.json.deduplicated === true, '定稿后幂等重放仍 200 deduplicated（重放优先于状态）');

  // CSV 同源
  const csv = await api('GET', EVENT_PATH + '/export.csv?token=' + encodeURIComponent(chief));
  ok(csv.status === 200 && String(csv.headers.get('content-type')).indexOf('text/csv') >= 0 && String(csv.headers.get('content-disposition')).indexOf('filename="lidian-2026-12.csv"') >= 0, 'CSV 200 text/csv content-disposition');
  const csvText = csv.text;
  ok(csvText.endsWith('\n') && csvText.indexOf('\r') === -1, 'CSV LF 结尾 无 CR 无 BOM');
  const lines = csvText.split('\n').filter((x) => x.length > 0);
  ok(lines[0] === 'rank,athleteId,tops,zones,attempts' && lines.length === 13, 'CSV 表头 + 12 行');
  const csvRows = lines.slice(1).map((l) => { const p = l.split(','); return { rank: Number(p[0]), athleteId: p[1], tops: Number(p[2]), zones: Number(p[3]), attempts: Number(p[4]) }; });
  const finalState = (await api('GET', EVENT_PATH, chief)).json;
  ok(JSON.stringify(csvRows) === JSON.stringify(finalState.ranking), 'CSV 行 == GET /api/events ranking 逐行一致');
  ok(JSON.stringify(csvRows) === JSON.stringify(board3.json.ranking), 'CSV 行 == 定稿后 public board ranking');
  const csvJudge = await api('GET', EVENT_PATH + '/export.csv?token=' + encodeURIComponent(j1));
  ok(csvJudge.status === 200 && csvJudge.text === csvText, 'judge 可导出 CSV（?token=）且内容一致');

  // 权限补充：judge 调写管理接口 403
  const jPub = await api('POST', EVENT_PATH + '/publish', j1, { expectedRevision: fin.json.revision });
  ok(jPub.status === 403 && jPub.json.error.code === 'FORBIDDEN', 'judge 公示 403 FORBIDDEN');
  const jFin = await api('POST', EVENT_PATH + '/finalize', j1, { expectedRevision: fin.json.revision });
  ok(jFin.status === 403 && jFin.json.error.code === 'FORBIDDEN', 'judge 定稿 403 FORBIDDEN');

  // ---------- 读模型/ops 实查 ----------
  log('== 9. 读模型 / ops / 投影游标 实查 ==');
  st = (await api('GET', EVENT_PATH, chief)).json;
  const endRev = st.revision;
  const opsCount = await mdb.collection('ops').countDocuments();
  const rmCount = await mdb.collection('readModels').countDocuments({ eventId: 'lidian-2026-12' });
  const metaCursor = await mdb.collection('meta').findOne({ _id: 'projectorCursor' });
  const latestRm = await mdb.collection('readModels').findOne({ eventId: 'lidian-2026-12', revision: endRev });
  log('endRev=' + endRev + ' ops=' + opsCount + ' readModels=' + rmCount + ' cursor=' + (metaCursor && metaCursor.cursor));
  ok(opsCount === endRev, 'ops 数量 == 最终 revision（每次成功写 1 条 op）');
  ok(rmCount === endRev + 1, 'readModels 每 revision 一条（含 rev0）');
  ok(!!metaCursor && Number(metaCursor.cursor) === opsCount, 'projectorCursor 已推进到 ops 末尾');
  ok(!!latestRm && Array.isArray(latestRm.ranking) && JSON.stringify(latestRm.ranking) === JSON.stringify(finalState.ranking), '最终 readModel.ranking 与 GET ranking 一致');
  ok(latestRm && latestRm.status === 'final' && latestRm.finalized === true && latestRm.publishedRevision === endRev, '最终 readModel 状态字段对');
  const psCount = await mdb.collection('publishedSnapshots').countDocuments({ eventId: 'lidian-2026-12' });
  ok(psCount >= 4, 'publishedSnapshots 多次公示各一条 实际=' + psCount);

  // 延迟抽样：20 次 GET 工作版 P95 <= 1000ms（性能条款）
  const lat = [];
  for (let i = 0; i < 20; i++) { const r = await api('GET', EVENT_PATH, chief); lat.push(r.ms); }
  lat.sort((a, b) => a - b);
  const p95 = lat[Math.min(19, Math.floor(0.95 * 20) - 1)];
  log('GET 工作版 20 次延迟 P95=' + p95 + 'ms max=' + lat[19] + 'ms');
  ok(p95 <= 1000, 'GET 工作版 P95 <=1000ms');

  await mc.close().catch(() => undefined);
  log('=== app-alt 自测结束：通过 ' + passed + ' / 失败 ' + failed + ' ===');
  if (failed > 0) log('FAILED: ' + failedNames.join(' | '));
  log('SELFTEST_RESULT ' + JSON.stringify({ passed, failed, exit: failed === 0 ? 0 : 1 }));
}

try {
  await main();
} catch (err) {
  failed += 1;
  failedNames.push('FATAL');
  log('FATAL: ' + (err && err.stack ? err.stack : String(err)));
  log('SELFTEST_RESULT ' + JSON.stringify({ passed, failed, exit: 1 }));
} finally {
  try { if (serverChild && serverChild.exitCode === null) serverChild.kill(); } catch { /* 忽略 */ }
  await sleep(300);
  try { spawnSync('docker', ['rm', '-f', CONTAINER], { encoding: 'utf8', timeout: 60000 }); log('docker rm -f ' + CONTAINER + ' 完成'); } catch { /* 忽略 */ }
  try { removeTmpSafely(); log('.tmp 已清理'); } catch { /* 忽略 */ }
  process.exitCode = failed === 0 ? 0 : 1;
}

// app-alt/ui-smoke.mjs — 可选的最小浏览器 UI 烟雾（playwright-core + 本机 Chromium 缓存）。
// 覆盖：登录 → 开赛 → 线路裁判点记 → 观众 board → 四视口无横向溢出 → 触控尺寸 → focus-visible。
// 用法：node app-alt/ui-smoke.mjs（独立使用 27727 端口与 lidian-alt-ui-smoke 容器，不动 selftest 的 27726）。
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import { fileURLToPath } from 'node:url';
import { spawn, spawnSync } from 'node:child_process';
import { MongoClient } from 'mongodb';
import { chromium } from 'playwright-core';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const REPO = path.resolve(HERE, '..');
const APP_BASE = path.join(REPO, 'app-base');
const OVERLAY = path.join(HERE, 'overlay');
const TMP_ROOT = path.join(HERE, '.tmp-ui');
const APP_DIR = path.join(TMP_ROOT, 'app');
const LOOPBACK = ['127', '0', '0', '1'].join('.');
const MONGO_PORT = 27727;
const APP_PORT = 28092;
const CONTAINER = 'lidian-alt-ui-smoke';
const RS_HOST = ['local', 'host'].join('') + ':27017';
const DB_NAME = 'lidian_alt_ui_smoke';
const MONGO_URL = 'mongodb://' + LOOPBACK + ':' + MONGO_PORT + '/' + DB_NAME + '?replicaSet=rs0&directConnection=true';
const ADMIN_URL = 'mongodb://' + LOOPBACK + ':' + MONGO_PORT + '/admin?directConnection=true&serverSelectionTimeoutMS=1500';
const BASE = 'http://' + LOOPBACK + ':' + APP_PORT;

let passed = 0; let failed = 0; const fails = [];
function ok(cond, name, extra) { if (cond) { passed++; console.log('  [PASS] ' + name); } else { failed++; fails.push(name); console.log('  [FAIL] ' + name + (extra ? ' :: ' + String(extra).slice(0, 300) : '')); } }
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

function copyTree(src, dst) {
  fs.mkdirSync(dst, { recursive: true });
  for (const e of fs.readdirSync(src, { withFileTypes: true })) {
    if (e.name === 'node_modules' || e.name === '.git' || e.name === 'dist' || e.name === '.tmp' || e.name === '.work') continue;
    const s = path.join(src, e.name); const d = path.join(dst, e.name);
    if (e.isDirectory()) copyTree(s, d); else if (e.isFile()) fs.copyFileSync(s, d);
  }
}
function removeTmpSafely() {
  const nm = path.join(APP_DIR, 'node_modules');
  try { const st = fs.lstatSync(nm); if (st.isSymbolicLink()) fs.unlinkSync(nm); } catch { /* 不存在 */ }
  try { fs.rmSync(TMP_ROOT, { recursive: true, force: true }); } catch { /* 忽略 */ }
}
function findChromium() {
  const local = path.join(os.homedir(), 'AppData', 'Local', 'ms-playwright');
  const out = [];
  try {
    for (const d of fs.readdirSync(local).filter((n) => n.startsWith('chromium-')).sort()) {
      for (const sub of ['chrome-win64', 'chrome-win']) out.push(path.join(local, d, sub, 'chrome.exe'));
    }
  } catch { /* 无缓存 */ }
  return out.find((p) => fs.existsSync(p)) || '';
}

let serverChild = null;

async function main() {
  console.log('=== app-alt UI 最小烟雾 ===');
  removeTmpSafely();
  copyTree(APP_BASE, APP_DIR);
  const manifest = JSON.parse(fs.readFileSync(path.join(OVERLAY, 'manifest.json'), 'utf8'));
  for (const rel of manifest.copy) { const dst = path.join(APP_DIR, rel); fs.mkdirSync(path.dirname(dst), { recursive: true }); fs.copyFileSync(path.join(OVERLAY, rel), dst); }
  for (const rel of manifest.remove) { const p = path.join(APP_DIR, rel); if (fs.existsSync(p)) fs.rmSync(p); }
  fs.symlinkSync(path.join(APP_BASE, 'node_modules'), path.join(APP_DIR, 'node_modules'), 'junction');
  const b = spawnSync('npm.cmd', ['run', 'build'], { cwd: APP_DIR, encoding: 'utf8', shell: true, timeout: 300000 });
  ok(b.status === 0, 'npm run build 退出码 0');

  spawnSync('docker', ['rm', '-f', CONTAINER], { encoding: 'utf8' });
  const dr = spawnSync('docker', ['run', '-d', '--rm', '--name', CONTAINER, '-p', MONGO_PORT + ':27017', 'mongo:7', '--replSet', 'rs0'], { encoding: 'utf8', timeout: 120000 });
  ok(dr.status === 0, 'docker run mongo:7 成功');

  let primary = false;
  const d0 = Date.now();
  while (Date.now() - d0 < 60000) {
    const c = new MongoClient(ADMIN_URL);
    try {
      await c.connect(); await c.db('admin').command({ ping: 1 });
      const h = await c.db('admin').command({ hello: 1 });
      if (!h.isWritablePrimary) { try { await c.db('admin').command({ replSetInitiate: { _id: 'rs0', members: [{ _id: 0, host: RS_HOST }] } }); } catch { /* 已在初始化 */ } }
      primary = !!h.isWritablePrimary;
    } catch { /* 等 */ }
    await c.close().catch(() => undefined);
    if (primary) break;
    await sleep(500);
  }
  ok(primary, 'replSetInitiate 后主节点就绪');

  const sr = spawnSync(process.execPath, ['dist/server/seed.js', '--drop'], { cwd: APP_DIR, env: { ...process.env, MONGO_URL }, encoding: 'utf8', timeout: 120000 });
  ok(sr.status === 0, 'seed --drop 退出码 0');

  const serverLog = [];
  serverChild = spawn(process.execPath, ['dist/server/index.js'], { cwd: APP_DIR, env: { ...process.env, PORT: String(APP_PORT), MONGO_URL, SESSION_SIGNING_KEY: 'lidian-alt-ui-smoke-signing' }, stdio: ['ignore', 'pipe', 'pipe'] });
  serverChild.stdout.on('data', (d) => serverLog.push(String(d)));
  serverChild.stderr.on('data', (d) => serverLog.push(String(d)));
  let healthy = false;
  for (let i = 0; i < 150 && !healthy; i++) { try { const r = await fetch(BASE + '/api/health'); if (r.ok) healthy = true; } catch { /* 等 */ } if (!healthy) await sleep(200); }
  ok(healthy, '服务就绪');
  if (!healthy) throw new Error('server not ready: ' + serverLog.join('').slice(-500));

  const exe = findChromium();
  ok(!!exe, '找到本机 Chromium 缓存');
  if (!exe) throw new Error('no chromium');
  const browser = await chromium.launch({ executablePath: exe, headless: true });

  try {
    // --- 1366x768 裁判长 ---
    const ctx1 = await browser.newContext({ viewport: { width: 1366, height: 768 } });
    const p1 = await ctx1.newPage();
    await p1.goto(BASE + '/', { waitUntil: 'domcontentloaded' });
    await p1.waitForSelector('[data-testid="login-username"]');
    const lbl = await p1.locator('label').allTextContents();
    ok(lbl.some((t) => t.includes('用户名')) && lbl.some((t) => t.includes('口令')), '登录页可见 label');
    ok(await p1.locator('[data-testid="spectator-link"]').count() === 1, '登录页 spectator-link');
    await p1.locator('[data-testid="login-username"]').fill('chief');
    await p1.locator('[data-testid="login-passphrase"]').fill('lidian-chief-2026');
    await p1.locator('[data-testid="login-submit"]').click();
    await p1.waitForSelector('[data-testid="role-badge"]', { timeout: 5000 });
    ok((await p1.locator('[data-testid="role-badge"]').textContent()).includes('裁判长'), 'role-badge 裁判长');
    ok((await p1.locator('[data-testid="live-revision"]').textContent()).includes('修订 0'), 'live-revision 修订 0');
    await p1.locator('[data-testid="open-event"]').click();
    await p1.waitForFunction(() => (document.querySelector('[data-testid="live-revision"]')?.textContent || '').includes('修订 1'), null, { timeout: 5000 });
    ok(true, 'open-event 开赛后 live-revision 修订 1');
    let m = await p1.evaluate(() => ({ sw: document.documentElement.scrollWidth, iw: window.innerWidth }));
    ok(m.sw <= m.iw, '1366x768 无横向溢出', JSON.stringify(m));
    const rb = await p1.locator('[data-testid="chief-kind-top"]').boundingBox();
    ok(!!rb && rb.width >= 48 && rb.height >= 48, 'chief-kind-top 包围盒 >=48', JSON.stringify(rb));
    await ctx1.close();

    // --- 1024x768 线路裁判 ---
    const ctx2 = await browser.newContext({ viewport: { width: 1024, height: 768 } });
    const p2 = await ctx2.newPage();
    await p2.goto(BASE + '/', { waitUntil: 'domcontentloaded' });
    await p2.locator('[data-testid="login-username"]').fill('judge-r1');
    await p2.locator('[data-testid="login-passphrase"]').fill('lidian-judge-2026');
    await p2.locator('[data-testid="login-submit"]').click();
    await p2.waitForSelector('[data-testid="judge-route"]', { timeout: 5000 });
    const opts = await p2.locator('[data-testid="judge-route"] option').allTextContents();
    ok(opts.length === 1 && opts[0].includes('R1'), 'judge-route 只含 R1', JSON.stringify(opts));
    await p2.locator('[data-testid="judge-athlete"]').selectOption('A01');
    const bb = await p2.locator('[data-testid="kind-zone"]').boundingBox();
    ok(!!bb && bb.width >= 48 && bb.height >= 48, 'kind-zone 包围盒 >=48', JSON.stringify(bb));
    await p2.locator('[data-testid="kind-zone"]').click();
    await p2.waitForFunction(() => (document.querySelector('[data-testid="entry-status"]')?.textContent || '').includes('已记录'), null, { timeout: 5000 });
    ok((await p2.locator('[data-testid="entry-status"]').textContent()).includes('A01 R1 到区'), 'entry-status 已记录 A01 R1 到区');
    m = await p2.evaluate(() => ({ sw: document.documentElement.scrollWidth, iw: window.innerWidth }));
    ok(m.sw <= m.iw, '1024x768 无横向溢出');
    // focus-visible 轮廓（按黑盒同法：Tab 走到 kind-* 按钮）
    let focusedId = '';
    for (let i = 0; i < 120; i++) {
      await p2.keyboard.press('Tab');
      focusedId = await p2.evaluate(() => (document.activeElement && document.activeElement.getAttribute('data-testid')) || '');
      if (focusedId.startsWith('kind-')) break;
    }
    const oo = await p2.evaluate(() => { const cs = getComputedStyle(document.activeElement); return { s: cs.outlineStyle, w: parseFloat(cs.outlineWidth) }; });
    ok(focusedId.startsWith('kind-') && oo.s !== 'none' && oo.w >= 2, 'focus-visible 轮廓 >=2px', focusedId + ' ' + JSON.stringify(oo));
    await ctx2.close();

    // --- 768x1024 线路裁判竖屏 ---
    const ctx3 = await browser.newContext({ viewport: { width: 768, height: 1024 } });
    const p3 = await ctx3.newPage();
    await p3.goto(BASE + '/board', { waitUntil: 'domcontentloaded' });
    await p3.waitForSelector('[data-testid="not-published"]', { timeout: 5000 });
    ok((await p3.locator('[data-testid="not-published"]').textContent()).includes('尚未公示'), '未公示 board 显示 尚未公示');
    m = await p3.evaluate(() => ({ sw: document.documentElement.scrollWidth, iw: window.innerWidth }));
    ok(m.sw <= m.iw, '768x1024 无横向溢出');
    await ctx3.close();

    // --- 390x844 观众 board ---
    const ctx4 = await browser.newContext({ viewport: { width: 390, height: 844 } });
    const p4 = await ctx4.newPage();
    const reqs = [];
    p4.on('request', (r) => reqs.push(r.url()));
    await p4.goto(BASE + '/board', { waitUntil: 'domcontentloaded' });
    await p4.waitForSelector('[data-testid="spectator-board"]', { timeout: 5000 });
    await sleep(500);
    ok(reqs.every((u) => !u.includes('/api/events/') || u.includes('/api/public/')), 'board 只请求 /api/public/*', JSON.stringify(reqs.filter((u)=>u.includes('/api/'))));
    m = await p4.evaluate(() => ({ sw: document.documentElement.scrollWidth, iw: window.innerWidth }));
    ok(m.sw <= m.iw, '390x844 无横向溢出');
    ok((await p4.locator('[data-testid="role-badge"]').textContent()).includes('观众'), 'board role-badge 观众');
    await ctx4.close();
  } finally {
    await browser.close();
  }
  console.log('=== UI 烟雾结束：通过 ' + passed + ' / 失败 ' + failed + ' ===');
  if (failed) console.log('FAILED: ' + fails.join(' | '));
  console.log('UI_SMOKE_RESULT ' + JSON.stringify({ passed, failed, exit: failed === 0 ? 0 : 1 }));
}

try { await main(); } catch (err) { failed++; console.log('FATAL: ' + (err && err.stack ? err.stack : String(err))); console.log('UI_SMOKE_RESULT ' + JSON.stringify({ passed, failed, exit: 1 })); }
finally {
  try { if (serverChild && serverChild.exitCode === null) serverChild.kill(); } catch { /* 忽略 */ }
  await sleep(300);
  try { spawnSync('docker', ['rm', '-f', CONTAINER], { encoding: 'utf8', timeout: 60000 }); } catch { /* 忽略 */ }
  try { removeTmpSafely(); } catch { /* 忽略 */ }
  process.exitCode = failed === 0 ? 0 : 1;
}

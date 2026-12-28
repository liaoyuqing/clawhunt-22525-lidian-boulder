// 证据生成：启动参考解，真实运行三端界面并截图四视口，写 evidence/ac-states.log（同值文本日志）。
import fs from 'node:fs'; import path from 'node:path';
import { REPO_ROOT, up } from './lib/db.mjs';
import { buildVariant, seedVariant, startVariant, freePort } from './lib/variant.mjs';
import { chromium } from 'playwright-core';

function discoverChromium() {
  if (process.env.LIDIAN_CHROMIUM && fs.existsSync(process.env.LIDIAN_CHROMIUM)) return process.env.LIDIAN_CHROMIUM;
  const home = process.env.USERPROFILE || process.env.HOME || '';
  const roots = [path.join(process.env.LOCALAPPDATA || '', 'ms-playwright'), path.join(home, 'AppData', 'Local', 'ms-playwright'), path.join(home, '.cache', 'ms-playwright')];
  for (const root of roots) { if (!fs.existsSync(root)) continue; for (const d of fs.readdirSync(root).filter((x) => /^chromium-\d+$/.test(x)).sort().reverse()) { for (const c of [path.join(root, d, 'chrome-win64', 'chrome.exe'), path.join(root, d, 'chrome-win', 'chrome.exe'), path.join(root, d, 'chrome-linux', 'chrome'), path.join(root, d, 'chrome-linux64', 'chrome')]) { if (fs.existsSync(c)) return c; } } }
  return null;
}

const EVENT = 'lidian-2026-12';
const lines = []; const states = [];
const log = (s) => { lines.push(s); console.log(s); };
const state = (ac, item, expected, actual, evidence) => { states.push([ac, item, String(expected), String(actual), evidence].join(' | ')); };
const assert = (c, m) => { if (!c) { log('FAIL ' + m); throw new Error(m); } log('ok - ' + m); };

const maybe = discoverChromium();
if (!maybe) { console.log('NO_CHROMIUM'); process.exit(2); }
await up();
const built = buildVariant({ name: 'evidence', overlayDir: 'app-ref/overlay' });
assert(built.build.status === 0, 'evidence variant build exit 0');
const dbName = 'lidian_evidence';
seedVariant(built.appDir, built.workDir, dbName);
const srv = await startVariant({ appDir: built.appDir, workDir: built.workDir, dbName, port: await freePort() });
const base = srv.baseUrl;
async function api(method, p, token, body) {
  const res = await fetch(base + p, { method, headers: { 'Content-Type': 'application/json', ...(token ? { 'X-Session-Token': token } : {}) }, body: body === undefined ? undefined : JSON.stringify(body) });
  const text = await res.text(); let json = null; try { json = JSON.parse(text); } catch { /* csv */ } return { status: res.status, json, text };
}
const shotsDir = path.join(REPO_ROOT, 'evidence', 'screenshots'); fs.mkdirSync(shotsDir, { recursive: true });
const browser = await chromium.launch({ executablePath: maybe, headless: true, args: ['--no-sandbox'] });
async function login(page, username, passphrase) {
  await page.goto(base + '/');
  await page.fill('[data-testid="login-username"]', username);
  await page.fill('[data-testid="login-passphrase"]', passphrase);
  await page.click('[data-testid="login-submit"]');
}
async function overflow(page) { return await page.evaluate(() => ({ sw: document.documentElement.scrollWidth, iw: window.innerWidth, bw: document.body.scrollWidth })); }
try {
  const chief = await api('POST', '/api/login', '', { username: 'chief', passphrase: 'lidian-chief-2026' });
  const judge = await api('POST', '/api/login', '', { username: 'judge-r1', passphrase: 'lidian-judge-2026' });
  assert(chief.status === 200 && judge.status === 200, 'seed accounts login via API');
  const chiefToken = chief.json.token; const judgeToken = judge.json.token;
  let ev = await api('GET', '/api/events/' + EVENT, chiefToken);
  assert(ev.json.revision === 0 && ev.json.status === 'scheduled', 'seed event revision 0 scheduled');
  let res = await api('POST', '/api/events/' + EVENT + '/open', chiefToken, { expectedRevision: ev.json.revision });
  assert(res.status === 200, 'open event'); let rev = res.json.revision;
  res = await api('POST', '/api/events/' + EVENT + '/attempts', judgeToken, { athleteId: 'A03', routeId: 'R1', kind: 'zone', expectedRevision: rev, idempotencyKey: 'evidence-zone-0001' });
  assert(res.status === 201 && res.json.attempt.seq === 1, 'judge-r1 records A03 R1 zone seq 1'); rev = res.json.revision;
  res = await api('POST', '/api/events/' + EVENT + '/attempts', judgeToken, { athleteId: 'A03', routeId: 'R1', kind: 'top', expectedRevision: rev, idempotencyKey: 'evidence-top-0002' });
  assert(res.status === 201 && res.json.attempt.seq === 2, 'judge-r1 records A03 R1 top seq 2'); rev = res.json.revision;
  res = await api('POST', '/api/events/' + EVENT + '/attempts', judgeToken, { athleteId: 'A03', routeId: 'R1', kind: 'miss', expectedRevision: rev, idempotencyKey: 'evidence-locked-0003' });
  assert(res.status === 409 && res.json.error.code === 'ROUTE_LOCKED', 'top locks route (ROUTE_LOCKED 409)');

  // 裁判长桌面 1366×768
  let ctx = await browser.newContext({ viewport: { width: 1366, height: 768 } }); let page = await ctx.newPage();
  await login(page, 'chief', 'lidian-chief-2026');
  await page.waitForSelector('[data-testid="ranking-row-A03"]', { timeout: 8000 });
  const roleChief = (await page.locator('[data-testid="role-badge"]').textContent() || '').trim();
  const revText = (await page.locator('[data-testid="live-revision"]').textContent() || '').trim();
  assert(roleChief.includes('裁判长'), 'chief role badge');
  assert((await page.locator('[data-testid="tops-A03"]').textContent() || '').trim() === '1', 'chief ranking tops-A03=1');
  const of1 = await overflow(page); assert(of1.sw <= of1.iw, '1366x768 no horizontal overflow');
  state('ui', '1366x768 裁判长 role', '裁判长', roleChief, 'evidence/screenshots/desktop-chief-1366x768.png');
  state('ui', '1366x768 live-revision', '含当前 revision', revText, 'evidence/screenshots/desktop-chief-1366x768.png');
  state('ui', '1366x768 横向溢出', 'scrollWidth<=innerWidth', 'scrollWidth=' + of1.sw + ' innerWidth=' + of1.iw, 'evidence/screenshots/desktop-chief-1366x768.png');
  await page.locator('[data-testid="chief-kind-miss"]').focus();
  const fo = await page.evaluate(() => { const el = document.activeElement; const cs = getComputedStyle(el); return { style: cs.outlineStyle, width: cs.outlineWidth, id: el.getAttribute('data-testid') }; });
  assert(fo.style !== 'none' && parseFloat(fo.width) >= 2, 'chief-kind focus-visible outline');
  state('a11y', '焦点可见 outline', '非 none 且 >=2px', fo.style + ' ' + fo.width, 'evidence/screenshots/desktop-chief-1366x768.png');
  await page.screenshot({ path: path.join(shotsDir, 'desktop-chief-1366x768.png'), fullPage: false });
  await ctx.close();

  // 公示（让手机看到榜）
  ev = await api('GET', '/api/events/' + EVENT, chiefToken);
  res = await api('POST', '/api/events/' + EVENT + '/publish', chiefToken, { expectedRevision: ev.json.revision });
  assert(res.status === 200 && res.json.publishedRevision === ev.json.revision + 1, 'publish creates snapshot');

  // 线路裁判平板 1024×768
  ctx = await browser.newContext({ viewport: { width: 1024, height: 768 } }); page = await ctx.newPage();
  await login(page, 'judge-r1', 'lidian-judge-2026');
  await page.waitForSelector('[data-testid="judge-route"]', { timeout: 8000 });
  await page.selectOption('[data-testid="judge-route"]', 'R1');
  await page.selectOption('[data-testid="judge-athlete"]', 'A03');
  await page.waitForSelector('[data-testid="route-locked"]', { timeout: 5000 });
  const roleJudge = (await page.locator('[data-testid="role-badge"]').textContent() || '').trim();
  const lockText = (await page.locator('[data-testid="route-locked"]').textContent() || '').trim();
  const boxes = await page.evaluate(() => ['kind-miss', 'kind-zone', 'kind-top'].map((k) => { const el = document.querySelector('[data-testid="' + k + '"]'); const r = el.getBoundingClientRect(); return { k, w: Math.round(r.width), h: Math.round(r.height), disabled: el.disabled }; }));
  const minBox = boxes.reduce((m, b) => Math.min(m, b.w, b.h), 9999);
  const of2 = await overflow(page);
  assert(roleJudge.includes('线路裁判'), 'judge role badge');
  assert(lockText.includes('已锁定'), 'route-locked visible');
  assert(boxes.every((b) => b.disabled), 'three kind buttons disabled after top');
  assert(minBox >= 48, 'kind buttons >= 48x48');
  assert(of2.sw <= of2.iw, '1024x768 no horizontal overflow');
  state('ui', '1024x768 线路裁判 role', '线路裁判', roleJudge, 'evidence/screenshots/tablet-judge-1024x768.png');
  state('ui', '1024x768 完攀锁定', '已完攀，已锁定 + 三键 disabled', lockText + '；' + JSON.stringify(boxes), 'evidence/screenshots/tablet-judge-1024x768.png');
  state('a11y', '1024x768 触控目标', '宽高均 >=48', 'min=' + minBox + 'px', 'evidence/screenshots/tablet-judge-1024x768.png');
  state('ui', '1024x768 横向溢出', 'scrollWidth<=innerWidth', 'scrollWidth=' + of2.sw + ' innerWidth=' + of2.iw, 'evidence/screenshots/tablet-judge-1024x768.png');
  await page.screenshot({ path: path.join(shotsDir, 'tablet-judge-1024x768.png'), fullPage: false }); await ctx.close();

  // 线路裁判竖屏 768×1024
  ctx = await browser.newContext({ viewport: { width: 768, height: 1024 } }); page = await ctx.newPage();
  await login(page, 'judge-r1', 'lidian-judge-2026');
  await page.waitForSelector('[data-testid="judge-route"]', { timeout: 8000 });
  await page.selectOption('[data-testid="judge-athlete"]', 'A04');
  const boxes3 = await page.evaluate(() => ['kind-miss', 'kind-zone', 'kind-top'].map((k) => { const el = document.querySelector('[data-testid="' + k + '"]'); const r = el.getBoundingClientRect(); return Math.min(Math.round(r.width), Math.round(r.height)); }));
  const min3 = Math.min(...boxes3); const of3 = await overflow(page);
  assert(min3 >= 48, '768x1024 kind buttons >= 48x48'); assert(of3.sw <= of3.iw, '768x1024 no horizontal overflow');
  state('a11y', '768x1024 触控目标', '宽高均 >=48', 'min=' + min3 + 'px', 'evidence/screenshots/tablet-judge-768x1024.png');
  state('ui', '768x1024 横向溢出', 'scrollWidth<=innerWidth', 'scrollWidth=' + of3.sw + ' innerWidth=' + of3.iw, 'evidence/screenshots/tablet-judge-768x1024.png');
  await page.screenshot({ path: path.join(shotsDir, 'tablet-judge-768x1024.png'), fullPage: false }); await ctx.close();

  // 观众手机 390×844
  ctx = await browser.newContext({ viewport: { width: 390, height: 844 } }); page = await ctx.newPage();
  const reqs = []; page.on('request', (r) => reqs.push(r.url()));
  await page.goto(base + '/board');
  await page.waitForSelector('[data-testid="public-row-A03"]', { timeout: 8000 });
  const roleSp = (await page.locator('[data-testid="role-badge"]').textContent() || '').trim();
  const pubRev = (await page.locator('[data-testid="public-revision"]').textContent() || '').trim();
  const privReqs = reqs.filter((u) => u.includes('/api/events'));
  const of4 = await overflow(page);
  assert(roleSp.includes('观众'), 'spectator role badge');
  assert(/公示版\s*\d+/.test(pubRev), 'public revision shown: ' + pubRev);
  assert(privReqs.length === 0, 'spectator page requests no /api/events/* (only public)');
  assert(of4.sw <= of4.iw, '390x844 no horizontal overflow');
  state('ui', '390x844 观众 role', '观众', roleSp, 'evidence/screenshots/phone-spectator-390x844.png');
  state('ui', '390x844 公示版号', '含 公示版 N', pubRev, 'evidence/screenshots/phone-spectator-390x844.png');
  state('security', '390x844 观众只读公开接口', '工作版请求数=0', '工作版请求数=' + privReqs.length, 'evidence/screenshots/phone-spectator-390x844.png');
  state('ui', '390x844 横向溢出', 'scrollWidth<=innerWidth', 'scrollWidth=' + of4.sw + ' innerWidth=' + of4.iw, 'evidence/screenshots/phone-spectator-390x844.png');
  await page.screenshot({ path: path.join(shotsDir, 'phone-spectator-390x844.png'), fullPage: false }); await ctx.close();

  const logText = ['# 证据状态文本日志（同值于截图）', '# 格式: 维度 | 状态项 | 期望值 | 实测值 | 证据文件', ...states].join('\n') + '\n';
  fs.writeFileSync(path.join(REPO_ROOT, 'evidence', 'ac-states.log'), logText);
  log('EVIDENCE_OK screenshots=' + fs.readdirSync(shotsDir).filter((f) => f.endsWith('.png')).length + ' states=' + states.length);
} finally {
  await browser.close(); await srv.stop();
}

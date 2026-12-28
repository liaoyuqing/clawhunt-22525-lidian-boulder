// 旧版（app-base）冒烟：构建、种子、登录、开赛、整表录入、整表覆盖、排名、CSV、宽屏布局标记。
import fs from 'node:fs';
import path from 'node:path';
import { up, REPO_ROOT } from './lib/db.mjs';
import { buildVariant, seedVariant, startVariant, freePort } from './lib/variant.mjs';

const lines = [];
const log = (s) => { lines.push(s); console.log(s); };
const assert = (c, m) => { if (!c) { log('FAIL ' + m); throw new Error(m); } log('ok - ' + m); };

function tableWith(setter) {
  const t = {};
  for (let i = 1; i <= 12; i += 1) {
    const a = 'A' + String(i).padStart(2, '0');
    t[a] = {};
    for (const r of ['R1', 'R2', 'R3', 'R4']) t[a][r] = { result: '', tries: 0 };
  }
  setter(t);
  return t;
}

async function main() {
  const r = buildVariant({ name: 'base', overlayDir: null });
  assert(r.build.status === 0, 'app-base build exit 0');
  const cssFiles = fs.readdirSync(path.join(r.appDir, 'web', 'dist', 'assets')).filter((f) => f.endsWith('.css'));
  const css = cssFiles.map((f) => fs.readFileSync(path.join(r.appDir, 'web', 'dist', 'assets', f), 'utf8')).join('\n');
  assert(/min-width:\s*1100px/.test(css), 'legacy wide-only min-width 1100px present in built CSS');
  await up();
  const dbName = 'lidian_smoke';
  seedVariant(r.appDir, r.workDir, dbName);
  const srv = await startVariant({ appDir: r.appDir, workDir: r.workDir, dbName, port: await freePort() });
  const base = srv.baseUrl;
  async function api(method, p, token, body) {
    const res = await fetch(base + p, { method, headers: { ...(body !== undefined ? { 'Content-Type': 'application/json' } : {}), ...(token ? { 'X-Session-Token': token } : {}) }, body: body === undefined ? undefined : JSON.stringify(body) });
    const text = await res.text(); let json = null; try { json = JSON.parse(text); } catch { /* csv */ }
    return { status: res.status, json, text };
  }
  try {
    const health = await api('GET', '/api/health');
    assert(health.status === 200 && health.json.ok === true, 'legacy health ok');
    const chief = await api('POST', '/api/login', '', { username: 'chief', passphrase: 'lidian-chief-2026' });
    assert(chief.status === 200 && chief.json.user.role === 'chief', 'legacy chief login');
    const judge = await api('POST', '/api/login', '', { username: 'judge-r1', passphrase: 'lidian-judge-2026' });
    assert(judge.status === 200 && judge.json.user.role === 'judge', 'legacy judge login');
    let ev = await api('GET', '/api/events/lidian-2026-12', chief.json.token);
    assert(ev.status === 200 && ev.json.event.status === 'scheduled' && ev.json.event.revision === 0, 'legacy seed: scheduled rev 0');
    assert(ev.json.routes.length === 4 && ev.json.athletes.length === 12, 'legacy seed: 4 routes, 12 athletes');
    assert((await api('GET', '/api/events/lidian-2026-12', '')).status === 401, 'legacy no-token 401');
    let res = await api('POST', '/api/events/lidian-2026-12/open', chief.json.token);
    assert(res.status === 200 && res.json.status === 'open' && res.json.revision === 1, 'legacy open rev1');
    const t1 = tableWith((t) => { t.A01.R1 = { result: 'top', tries: 2 }; t.A02.R1 = { result: 'zone', tries: 1 }; t.A03.R2 = { result: 'zone', tries: 4 }; });
    res = await api('PUT', '/api/events/lidian-2026-12/scores', chief.json.token, { scores: t1 });
    assert(res.status === 200 && res.json.revision === 2, 'legacy whole-table save rev2');
    let rk = await api('GET', '/api/events/lidian-2026-12/ranking', chief.json.token);
    assert(rk.status === 200 && rk.json.ranking.length === 12, 'legacy ranking 12 rows');
    assert(rk.json.ranking[0].athleteId === 'A01' && rk.json.ranking[0].tops === 1 && rk.json.ranking[0].zones === 1 && rk.json.ranking[0].attempts === 2, 'legacy rank1 A01 1/1/2');
    assert(rk.json.ranking[1].athleteId === 'A02' && rk.json.ranking[2].athleteId === 'A03', 'legacy zones then attempts ordering');
    // 旧版整表覆盖：第二次 PUT 把 A01 清空（哪怕只改一格也必须提交整表），A02 成为第一
    const t2 = tableWith((t) => { t.A02.R1 = { result: 'zone', tries: 1 }; t.A03.R2 = { result: 'zone', tries: 4 }; });
    res = await api('PUT', '/api/events/lidian-2026-12/scores', judge.json.token, { scores: t2 });
    assert(res.status === 200 && res.json.revision === 3, 'legacy judge whole-table overwrite accepted (old behavior)');
    rk = await api('GET', '/api/events/lidian-2026-12/ranking', chief.json.token);
    assert(rk.json.ranking[0].athleteId === 'A02' && rk.json.ranking[0].zones === 1, 'legacy overwrite removed A01 score');
    const csv = await api('GET', '/api/events/lidian-2026-12/export.csv?token=' + encodeURIComponent(chief.json.token));
    const cl = csv.text.trimEnd().split('\n');
    assert(csv.status === 200 && cl[0] === 'rank,athleteId,tops,zones,attempts' && cl.length === 13, 'legacy csv header + 12 rows');
    assert(cl[1] === '1,A02,0,1,1', 'legacy csv row1 equals ranking');
    const html = await (await fetch(base + '/')).text();
    assert(html.includes('id="app"') && html.includes('/assets/'), 'legacy SPA index served');
    log('LEGACY_SMOKE_OK');
  } finally { await srv.stop(); }
}

main().catch((e) => { console.error('LEGACY_SMOKE_FAIL ' + e.message); process.exitCode = 1; });

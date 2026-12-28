// AC2 冷启复现：清卷重建两次，核对种子摘要与索引集合一致；两次都启动参考解核对 health 与初始工作版；最后重跑旧版冒烟。
import fs from 'node:fs'; import path from 'node:path'; import crypto from 'node:crypto'; import { spawnSync } from 'node:child_process';
import { MongoClient } from 'mongodb';
import { REPO_ROOT, up, down, mongoUri } from './lib/db.mjs';
import { buildVariant, seedVariant, startVariant, freePort } from './lib/variant.mjs';
const lines = []; const failures = [];
const log = (s) => { lines.push(s); console.log(s); };
const assert = (c, m, extra) => { log((c ? 'ok - ' : 'FAIL - ') + m + (extra !== undefined ? ' :: ' + extra : '')); if (!c) failures.push(m); };
const EVENT = 'lidian-2026-12';

async function dbDigest(dbName) {
  const client = new MongoClient(mongoUri(dbName)); await client.connect();
  try {
    const db = client.db();
    const ev = await db.collection('events').findOne({});
    const counts = {}; for (const c of ['users', 'events', 'attempts', 'counters', 'streamEvents', 'publishedEvents', 'audits', 'publishedBoards']) counts[c] = await db.collection(c).countDocuments({});
    const indexes = {};
    for (const c of ['users', 'events', 'attempts', 'counters', 'streamEvents', 'publishedEvents', 'audits', 'publishedBoards']) {
      try { indexes[c] = (await db.collection(c).indexes()).map((ix) => ix.name + ':' + JSON.stringify(ix.key) + (ix.unique ? ':unique' : '')).sort(); } catch { indexes[c] = []; }
    }
    const doc = {
      event: ev ? { id: String(ev._id), title: ev.title, status: ev.status, revision: ev.revision, publishedRevision: ev.publishedRevision ?? null, finalized: !!ev.finalized, athletes: (ev.athletes || []).length, routes: (ev.routes || []).length } : null,
      counts, indexes,
    };
    const digest = crypto.createHash('sha256').update(JSON.stringify(doc)).digest('hex');
    return { doc, digest, indexes };
  } finally { await client.close(); }
}

const outPath = path.join(REPO_ROOT, 'run-logs', 'AC2-cold.txt');
const built = buildVariant({ name: 'cold', overlayDir: 'app-ref/overlay' });
assert(built.build.status === 0, 'reference variant build exit 0');
const digests = [];
try {
  for (let round = 1; round <= 2; round += 1) {
    log('=== cold round ' + round + ' ===');
    down(); await up();
    const dbName = 'lidian_cold';
    seedVariant(built.appDir, built.workDir, dbName);
    const d = await dbDigest(dbName);
    digests.push(d.digest);
    log('digest=' + d.digest);
    log('counts=' + JSON.stringify(d.doc.counts));
    log('indexes.attempts=' + JSON.stringify(d.indexes.attempts));
    assert(d.doc.event && d.doc.event.id === EVENT && d.doc.event.status === 'scheduled' && d.doc.event.revision === 0 && d.doc.event.finalized === false && d.doc.event.publishedRevision === null, 'round ' + round + ': seed event scheduled/revision 0/unpublished', JSON.stringify(d.doc.event));
    assert(d.doc.event.athletes === 12 && d.doc.event.routes === 4, 'round ' + round + ': 12 athletes, 4 routes');
    assert(d.doc.counts.users === 5 && d.doc.counts.events === 1 && d.doc.counts.attempts === 0 && d.doc.counts.audits === 0 && d.doc.counts.publishedBoards === 0, 'round ' + round + ': seed counts users=5 events=1 attempts/audits/published=0');
    assert(d.indexes.attempts.some((x) => x.includes('"idempotencyKey":1') && x.endsWith(':unique')), 'round ' + round + ': attempts idempotencyKey unique index present');
    assert(d.indexes.streamEvents.some((x) => x.includes('"revision":1') && x.endsWith(':unique')), 'round ' + round + ': streamEvents revision unique index present');
    const srv = await startVariant({ appDir: built.appDir, workDir: built.workDir, dbName, port: await freePort() });
    try {
      const health = await (await fetch(srv.baseUrl + '/api/health')).json();
      assert(health.ok === true && health.db === true && health.service === 'lidian-boulder', 'round ' + round + ': health ok');
      const login = await (await fetch(srv.baseUrl + '/api/login', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ username: 'chief', passphrase: 'lidian-chief-2026' }) })).json();
      assert(typeof login.token === 'string' && login.user && login.user.role === 'chief', 'round ' + round + ': chief login');
      const evRes = await (await fetch(srv.baseUrl + '/api/events/' + EVENT, { headers: { 'X-Session-Token': login.token } })).json();
      assert(evRes.revision === 0 && evRes.status === 'scheduled' && evRes.finalized === false && evRes.publishedRevision === null, 'round ' + round + ': GET event revision 0 scheduled');
      assert(Array.isArray(evRes.ranking) && evRes.ranking.length === 12 && evRes.ranking.every((r) => r.tops === 0 && r.zones === 0 && r.attempts === 0), 'round ' + round + ': ranking 12 rows all zero');
      assert(Array.isArray(evRes.attempts) && evRes.attempts.length === 0 && Array.isArray(evRes.audits) && evRes.audits.length === 0, 'round ' + round + ': no attempts/audits');
      assert(evRes.routes.length === 4 && evRes.athletes.length === 12, 'round ' + round + ': routes/athletes in working state');
      const board = await (await fetch(srv.baseUrl + '/api/public/events/' + EVENT + '/board')).json();
      assert(board.published === false && Array.isArray(board.ranking) && board.ranking.length === 0, 'round ' + round + ': public board unpublished, empty ranking');
    } finally { await srv.stop(); }
  }
  assert(digests.length === 2 && digests[0] === digests[1], 'two cold rebuild digests identical', digests.join(' == '));
  log('=== legacy smoke ===');
  const smoke = spawnSync(process.execPath, ['tools/smoke-legacy.mjs'], { cwd: REPO_ROOT, encoding: 'utf8', timeout: 240000 });
  const smokeOut = (smoke.stdout || '') + (smoke.stderr || '');
  log(smokeOut.trim());
  assert(smoke.status === 0 && smokeOut.includes('LEGACY_SMOKE_OK'), 'legacy smoke exit 0 + LEGACY_SMOKE_OK', 'exit=' + smoke.status);
} catch (e) {
  log('COLD_EXCEPTION ' + (e && e.stack || e)); failures.push('exception');
}
lines.push('SUMMARY failures=' + failures.length + ' digests_equal=' + (digests.length === 2 && digests[0] === digests[1]));
const verdict = failures.length === 0 ? 'COLD_OK' : 'COLD_FAIL';
lines.push(verdict);
fs.mkdirSync(path.dirname(outPath), { recursive: true });
fs.writeFileSync(outPath, lines.join('\n') + '\n');
console.log(verdict);
process.exitCode = failures.length === 0 ? 0 : 1;

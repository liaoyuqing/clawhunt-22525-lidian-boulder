// AC4 反例/多解验证：10 份基于参考解的定点变异必须被独立验证器拒绝；参考解与替代解两套正确实现必须全套通过。
import fs from 'node:fs';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { REPO_ROOT, up } from './lib/db.mjs';
import { buildVariant, seedVariant, startVariant, freePort } from './lib/variant.mjs';
import { executeSuite, parseTap } from './lib/runner.mjs';

function discoverChromium() {
  if (process.env.LIDIAN_CHROMIUM && fs.existsSync(process.env.LIDIAN_CHROMIUM)) return process.env.LIDIAN_CHROMIUM;
  const home = process.env.USERPROFILE || process.env.HOME || '';
  const roots = [path.join(process.env.LOCALAPPDATA || '', 'ms-playwright'), path.join(home, 'AppData', 'Local', 'ms-playwright'), path.join(home, '.cache', 'ms-playwright')];
  for (const root of roots) {
    if (!fs.existsSync(root)) continue;
    for (const d of fs.readdirSync(root).filter((x) => /^chromium-\d+$/.test(x)).sort().reverse()) {
      for (const c of [path.join(root, d, 'chrome-win64', 'chrome.exe'), path.join(root, d, 'chrome-win', 'chrome.exe'), path.join(root, d, 'chrome-linux', 'chrome'), path.join(root, d, 'chrome-linux64', 'chrome'), path.join(root, d, 'chrome-mac', 'Chromium.app', 'Contents', 'MacOS', 'Chromium')]) {
        if (fs.existsSync(c)) return c;
      }
    }
  }
  return null;
}

const logsDir = path.join(REPO_ROOT, 'run-logs');
fs.mkdirSync(logsDir, { recursive: true });
await up();
const chromium = discoverChromium();
const mutDir = path.join(REPO_ROOT, 'blackbox', 'counterexamples');
const files = fs.readdirSync(mutDir).filter((f) => f.endsWith('.json')).sort();
const mutants = [];

for (const file of files) {
  const m = JSON.parse(fs.readFileSync(path.join(mutDir, file), 'utf8'));
  const rec = { id: m.id, name: m.name, rationale: m.rationale, mustFail: m.mustFail || [], expected: 'reject' };
  const t0 = Date.now();
  try {
    const built = buildVariant({ name: 'mut-' + m.id, overlayDir: 'app-ref/overlay', edits: m.edits });
    if (built.build.status !== 0) { rec.rejected = false; rec.error = 'build failed: ' + (built.build.stdout + built.build.stderr).slice(-600); }
    else {
      const dbName = 'lidian_mut_' + m.id;
      seedVariant(built.appDir, built.workDir, dbName);
      const srv = await startVariant({ appDir: built.appDir, workDir: built.workDir, dbName, port: await freePort() });
      try {
        const r = spawnSync(process.execPath, ['--import', 'tsx', '--test', '--test-reporter=tap', 'blackbox/tests/api.test.ts'], { cwd: REPO_ROOT, encoding: 'utf8', env: { ...process.env, LIDIAN_BASE_URL: srv.baseUrl }, timeout: 180000 });
        const output = (r.stdout || '') + (r.stderr || '');
        fs.writeFileSync(path.join(logsDir, 'opposition-' + m.id + '.log'), output);
        const p = parseTap(output);
        const exit = r.status === null ? 1 : r.status;
        const missing = (m.mustFail || []).filter((t) => !p.failures.includes(t));
        rec.exit = exit; rec.tests = p.tests; rec.pass = p.pass; rec.fail = p.fail;
        rec.failures = p.failures; rec.mustFailMissing = missing;
        rec.rejected = exit !== 0 && p.fail > 0 && missing.length === 0;
      } finally { await srv.stop(); }
    }
  } catch (e) {
    rec.rejected = false; rec.error = String((e && e.message) || e);
  }
  rec.duration_ms = Date.now() - t0;
  mutants.push(rec);
  console.log('MUTANT ' + m.id + ' rejected=' + rec.rejected + ' exit=' + rec.exit + ' fail=' + rec.fail + ' missingMustFail=' + JSON.stringify(rec.mustFailMissing || []) + ' ' + (rec.error ? ('ERR=' + rec.error.slice(0, 200)) : ''));
}

const impls = [];
for (const variant of ['ref', 'alt']) {
  for (const suite of ['api', 'ui']) {
    const res = await executeSuite({ name: variant, variant, dbName: 'lidian_opp_' + variant + '_' + suite, suite, chromium });
    fs.writeFileSync(path.join(logsDir, 'opposition-' + variant + '-' + suite + '.log'), res.output || '');
    const rec = { variant, suite, exit: res.exit, tests: res.tests, pass: res.pass, fail: res.fail, ok: res.ok, failures: res.failures, perf: res.perf, duration_ms: res.durationMs };
    impls.push(rec);
    console.log('CORRECT ' + variant + '/' + suite + ' ok=' + rec.ok + ' exit=' + rec.exit + ' tests=' + rec.tests + ' pass=' + rec.pass + ' fail=' + rec.fail + (rec.perf ? (' p95_get_ms=' + rec.perf.p95GetMs + ' p95_write_ms=' + rec.perf.p95WriteMs) : ''));
  }
}

const rejected = mutants.filter((m) => m.rejected).length;
const accepted = ['ref', 'alt'].filter((v) => impls.filter((i) => i.variant === v).every((i) => i.ok) && impls.filter((i) => i.variant === v).length === 2).length;
const verdict = (rejected === 10 && accepted === 2) ? 'REJECT_10; ACCEPT_2' : 'FAILED';
const out = {
  generatedAt: new Date().toISOString(),
  verifier: 'blackbox/tests/api.test.ts + blackbox/tests/ui.test.ts',
  mutants: { total: mutants.length, rejected, expectedReject: 10, details: mutants },
  correctImplementations: impls,
  accepted,
  verdict,
};
fs.writeFileSync(path.join(logsDir, 'AC4-opposition.json'), JSON.stringify(out, null, 2) + '\n');
console.log(verdict);
process.exitCode = verdict === 'FAILED' ? 1 : 0;

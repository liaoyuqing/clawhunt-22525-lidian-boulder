// 黑盒验收入口：node tools/verify.mjs --variant ref|alt|base [--suite api|ui|all] [--log 路径]
// 也支持 --app-dir <目录> 对任一按题包构建约定产出的可运行工程跑黑盒验收。
import fs from 'node:fs';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { REPO_ROOT, up, mongoUri } from './lib/db.mjs';
import { executeSuite, parseTap } from './lib/runner.mjs';
import { copyTree, nodeModulesTemplate, freePort } from './lib/variant.mjs';

function arg(name, def) { const i = process.argv.indexOf('--' + name); return i >= 0 && process.argv[i + 1] ? process.argv[i + 1] : def; }

export function discoverChromium() {
  if (process.env.LIDIAN_CHROMIUM && fs.existsSync(process.env.LIDIAN_CHROMIUM)) return process.env.LIDIAN_CHROMIUM;
  const home = process.env.USERPROFILE || process.env.HOME || '';
  const roots = [path.join(process.env.LOCALAPPDATA || '', 'ms-playwright'), path.join(home, 'AppData', 'Local', 'ms-playwright'), path.join(home, '.cache', 'ms-playwright'), path.join(home, 'Library', 'Caches', 'ms-playwright')];
  for (const root of roots) {
    if (!fs.existsSync(root)) continue;
    const dirs = fs.readdirSync(root).filter((d) => /^chromium-\d+$/.test(d)).sort().reverse();
    for (const d of dirs) {
      const candidates = [
        path.join(root, d, 'chrome-win64', 'chrome.exe'), path.join(root, d, 'chrome-win', 'chrome.exe'),
        path.join(root, d, 'chrome-linux', 'chrome'), path.join(root, d, 'chrome-linux64', 'chrome'),
        path.join(root, d, 'chrome-mac', 'Chromium.app', 'Contents', 'MacOS', 'Chromium'),
      ];
      for (const c of candidates) if (fs.existsSync(c)) return c;
    }
  }
  return null;
}

async function runAppDir(appDir, suites, chromium) {
  const abs = path.resolve(appDir);
  const workRoot = path.join(REPO_ROOT, '.work');
  const target = path.join(workRoot, 'external-app');
  fs.rmSync(target, { recursive: true, force: true });
  copyTree(abs, target);
  const nm = path.join(target, 'node_modules');
  const ownNm = path.join(abs, 'node_modules');
  if (fs.existsSync(ownNm)) fs.symlinkSync(ownNm, nm, process.platform === 'win32' ? 'junction' : 'dir');
  else fs.symlinkSync(nodeModulesTemplate(), nm, process.platform === 'win32' ? 'junction' : 'dir');
  const b = spawnSync('npm', ['run', 'build'], { cwd: target, encoding: 'utf8', shell: process.platform === 'win32' });
  if (b.status !== 0) { console.log('EXTERNAL_BUILD_FAILED exit=' + b.status); console.log((b.stdout + b.stderr).slice(-2000)); return 1; }
  const { startVariant } = await import('./lib/variant.mjs');
  const dbName = 'lidian_ext_' + Date.now();
  const seed = spawnSync(process.execPath, ['dist/seed.js', '--drop'], { cwd: target, encoding: 'utf8', env: { ...process.env, MONGO_URL: mongoUri(dbName) } });
  if (seed.status !== 0) { console.log('EXTERNAL_SEED_FAILED exit=' + seed.status); console.log((seed.stdout + seed.stderr).slice(-2000)); return 1; }
  const srv = await startVariant({ appDir: target, workDir: path.join(workRoot, 'external-app'), dbName, port: await freePort() });
  let exit = 0;
  try {
    for (const suite of suites) {
      const file = suite === 'api' ? 'blackbox/tests/api.test.ts' : 'blackbox/tests/ui.test.ts';
      const r = spawnSync(process.execPath, ['--import', 'tsx', '--test', '--test-reporter=tap', file], { cwd: REPO_ROOT, encoding: 'utf8', env: { ...process.env, LIDIAN_BASE_URL: srv.baseUrl, ...(chromium ? { LIDIAN_CHROMIUM: chromium } : {}) }, timeout: 240000 });
      const out = (r.stdout || '') + (r.stderr || '');
      const p = parseTap(out);
      console.log('SUITE ' + suite + ' exit=' + r.status + ' tests=' + p.tests + ' pass=' + p.pass + ' fail=' + p.fail);
      if (r.status !== 0) { exit = 1; console.log(out.slice(-4000)); }
      if (suite === 'api') {
        const reseed = spawnSync(process.execPath, ['dist/seed.js', '--drop'], { cwd: target, encoding: 'utf8', env: { ...process.env, MONGO_URL: mongoUri(dbName) } });
        if (reseed.status !== 0) { exit = 1; console.log('RESEED_FAILED'); }
      }
    }
  } finally { await srv.stop(); }
  return exit;
}

async function main() {
  const variant = arg('variant', '');
  const appDir = arg('app-dir', '');
  const suiteArg = arg('suite', 'all');
  const suites = suiteArg === 'all' ? ['api', 'ui'] : [suiteArg];
  const chromium = discoverChromium();
  if (!chromium && suites.includes('ui')) { console.log('NO_CHROMIUM: 安装 Chromium 或设置 LIDIAN_CHROMIUM'); process.exitCode = 2; return; }
  await up();
  if (appDir) { process.exitCode = await runAppDir(appDir, suites, chromium); return; }
  if (!variant) { console.log('用法: node tools/verify.mjs --variant ref|alt|base [--suite api|ui|all] 或 --app-dir <目录>'); process.exitCode = 2; return; }
  if (variant === 'base') { console.log('app-base 为旧版，黑盒验收预期失败；旧版请跑 npm run smoke:legacy'); process.exitCode = 2; return; }
  const logDir = path.join(REPO_ROOT, 'run-logs');
  fs.mkdirSync(logDir, { recursive: true });
  const allResults = [];
  let failed = false;
  for (const suite of suites) {
    const dbName = 'lidian_verify_' + variant + '_' + suite;
    const res = await executeSuite({ name: variant, variant, dbName, suite, chromium });
    const logPath = path.join(logDir, 'acceptance-' + variant + '-' + suite + '.log');
    fs.writeFileSync(logPath, res.output || '');
    console.log('SUITE ' + variant + '/' + suite + ' exit=' + res.exit + ' tests=' + res.tests + ' pass=' + res.pass + ' fail=' + res.fail + ' ok=' + res.ok + ' log=' + path.relative(REPO_ROOT, logPath));
    if (res.failures?.length) console.log('FAILED: ' + res.failures.join(' | '));
    if (res.perf) console.log('PERF p95_get_ms=' + res.perf.p95GetMs + ' p95_write_ms=' + res.perf.p95WriteMs);
    allResults.push({ variant, suite, exit: res.exit, tests: res.tests, pass: res.pass, fail: res.fail, ok: res.ok, failures: res.failures, perf: res.perf, duration_ms: res.durationMs });
    if (!res.ok) failed = true;
  }
  fs.writeFileSync(path.join(logDir, 'acceptance-' + variant + '-summary.json'), JSON.stringify({ variant, results: allResults, verifiedAt: new Date().toISOString() }, null, 2));
  process.exitCode = failed ? 1 : 0;
  console.log(failed ? 'ACCEPTANCE_FAIL ' + variant : 'ACCEPTANCE_OK ' + variant);
}
main().catch((err) => { console.error('verify failed', err); process.exitCode = 1; });

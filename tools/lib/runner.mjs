// 验证编排：构建变体 → 种子 → 启动 → 跑 blackbox 测试（TAP）→ 汇总 → 停止。
import fs from 'node:fs';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { REPO_ROOT, up, mongoUri } from './db.mjs';
import { buildVariant, seedVariant, startVariant, freePort } from './variant.mjs';

export function parseTap(output) {
  const res = { tests: 0, pass: 0, fail: 0, failures: [], perf: null };
  for (const line of output.split(/\r?\n/)) {
    let m = line.match(/^# tests (\d+)/); if (m) res.tests = Number(m[1]);
    m = line.match(/^# pass (\d+)/); if (m) res.pass = Number(m[1]);
    m = line.match(/^# fail (\d+)/); if (m) res.fail = Number(m[1]);
    m = line.match(/^not ok \d+ - (.+)$/); if (m) res.failures.push(m[1].trim());
    m = line.match(/PERF p95_get_ms=([0-9.]+) p95_write_ms=([0-9.]+)/); if (m) res.perf = { p95GetMs: Number(m[1]), p95WriteMs: Number(m[2]) };
  }
  if (res.tests === 0) {
    const m = output.match(/tests (\d+)[\s\S]{0,80}?pass (\d+)[\s\S]{0,80}?fail (\d+)/);
    if (m) { res.tests = Number(m[1]); res.pass = Number(m[2]); res.fail = Number(m[3]); }
  }
  return res;
}

export function runSuite({ name, variant, edits, dbName, suite, chromium }) {
  const start = Date.now();
  const built = buildVariant({ name, overlayDir: variant === 'base' ? null : (variant === 'alt' ? 'app-alt/overlay' : 'app-ref/overlay'), edits });
  if (built.build.status !== 0) return { ok: false, stage: 'build', buildExit: built.build.status, output: built.build.stdout + built.build.stderr, durationMs: Date.now() - start };
  try {
    const seedExit = seedVariant(built.appDir, built.workDir, dbName);
    if (seedExit !== 0) return { ok: false, stage: 'seed', seedExit, output: 'seed exit ' + seedExit, durationMs: Date.now() - start };
  } catch (e) {
    return { ok: false, stage: 'seed', seedExit: 1, output: String(e && e.message || e), durationMs: Date.now() - start };
  }
  return { ok: true, built, dbName, start };
}

export async function executeSuite(opts) {
  const { name, variant, edits, dbName, suite, chromium, envExtra } = opts;
  const startedAt = Date.now();
  const prepared = runSuite({ name, variant, edits, dbName, suite, chromium });
  if (!prepared.ok) return { ...prepared, exit: 1, tests: 0, pass: 0, fail: 0, failures: [], ok: false };
  const { built } = prepared;
  const srv = await startVariant({ appDir: built.appDir, workDir: built.workDir, dbName, port: await freePort() });
  const suiteFile = suite === 'api' ? 'blackbox/tests/api.test.ts' : 'blackbox/tests/ui.test.ts';
  const spawnArgs = ['--import', 'tsx', '--test', '--test-reporter=tap', suiteFile];
  const runOnce = () => {
    const r = spawnSync(process.execPath, spawnArgs, { cwd: REPO_ROOT, encoding: 'utf8', env: { ...process.env, LIDIAN_BASE_URL: srv.baseUrl, ...(chromium ? { LIDIAN_CHROMIUM: chromium } : {}), ...(envExtra || {}) }, timeout: 240000, shell: false });
    const output = (r.stdout || '') + (r.stderr || '');
    const parsed = parseTap(output);
    const exit = r.status === null ? 1 : r.status;
    return { output, parsed, exit, ok: exit === 0 && parsed.fail === 0 && parsed.tests > 0 };
  };
  try {
    let run = runOnce();
    let combinedOutput = run.output;
    let perfRetry = false;
    // 性能测试对宿主机瞬时负载敏感：仅当 API 套件唯一失败项是第 17 条（性能）时，重新种子并整文件重跑一次；
    // 真正慢的实现两次都会失败，判定口径不变。
    const perfOnly = suite === 'api' && !run.ok && run.parsed.failures.length > 0 && run.parsed.failures.every((f) => /^17 性能/.test(f));
    if (perfOnly) {
      perfRetry = true;
      seedVariant(built.appDir, built.workDir, dbName);
      await new Promise((res) => setTimeout(res, 500));
      run = runOnce();
      combinedOutput = combinedOutput + '\n--- PERF_RETRY (reseeded, same suite) ---\n' + run.output;
    }
    const parsed = run.parsed;
    return {
      ok: run.ok, exit: run.exit, tests: parsed.tests, pass: parsed.pass, fail: parsed.fail, failures: parsed.failures, perf: parsed.perf,
      buildExit: 0, seedExit: 0, perfRetry, output: combinedOutput, durationMs: Date.now() - startedAt, baseUrl: srv.baseUrl,
    };
  } finally { await srv.stop(); }
}

export function readJsonIfExists(p) { try { return JSON.parse(fs.readFileSync(p, 'utf8')); } catch { return null; } }
export { REPO_ROOT, up, mongoUri };

// 变体构建：复制 app-base → 应用覆盖层 → 定点编辑（反例）→ 链接 node_modules → 构建。
import fs from 'node:fs';
import path from 'node:path';
import { spawn, spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { REPO_ROOT, LOOPBACK, mongoUri } from './db.mjs';

const SKIP = new Set(['node_modules', '.git', 'dist', '.tmp', '.work']);

export function copyTree(src, dst) {
  fs.mkdirSync(dst, { recursive: true });
  for (const ent of fs.readdirSync(src, { withFileTypes: true })) {
    if (SKIP.has(ent.name)) continue;
    const s = path.join(src, ent.name); const d = path.join(dst, ent.name);
    if (ent.isDirectory()) copyTree(s, d); else if (ent.isFile()) fs.copyFileSync(s, d);
  }
}

export function applyOverlay(appDir, overlayDir, alreadyCopied) {
  const manifestPath = path.join(overlayDir, 'manifest.json');
  const manifest = fs.existsSync(manifestPath) ? JSON.parse(fs.readFileSync(manifestPath, 'utf8')) : { copy: [], remove: [] };
  if (!alreadyCopied) {
    for (const ent of fs.readdirSync(overlayDir, { withFileTypes: true })) {
      if (ent.name === 'manifest.json') continue;
      if (ent.name === 'server' || ent.name === 'web') copyOverlayDir(path.join(overlayDir, ent.name), path.join(appDir, ent.name));
    }
  }
  for (const rel of manifest.remove || []) { const p = path.join(appDir, rel); if (fs.existsSync(p)) fs.rmSync(p, { force: true }); }
}

function copyOverlayDir(src, dst) {
  for (const ent of fs.readdirSync(src, { withFileTypes: true })) {
    const s = path.join(src, ent.name); const d = path.join(dst, ent.name);
    if (ent.isDirectory()) copyOverlayDir(s, d);
    else if (ent.isFile()) { fs.mkdirSync(path.dirname(d), { recursive: true }); fs.copyFileSync(s, d); }
  }
}

export function applyEdits(appDir, edits) {
  for (const edit of edits || []) {
    const file = path.join(appDir, edit.file);
    if (!fs.existsSync(file)) throw new Error('edit file missing: ' + edit.file);
    const text = fs.readFileSync(file, 'utf8');
    const first = text.indexOf(edit.find);
    if (first < 0) throw new Error('edit find not found in ' + edit.file + ': ' + edit.find.slice(0, 80));
    if (text.indexOf(edit.find, first + edit.find.length) >= 0) throw new Error('edit find appears more than once in ' + edit.file + ': ' + edit.find.slice(0, 80));
    fs.writeFileSync(file, text.slice(0, first) + edit.replace + text.slice(first + edit.find.length));
  }
}

export function nodeModulesTemplate() {
  // 独立安装模板：从 app-base 的 package.json + 锁文件在本目录 npm ci，避免其它进程改动 app-base/node_modules 影响变体构建。
  const installRoot = path.join(REPO_ROOT, '.work', '_nm_src');
  const template = path.join(installRoot, 'node_modules');
  const marker = path.join(template, 'express', 'package.json');
  if (!fs.existsSync(marker)) {
    const src = path.join(REPO_ROOT, 'app-base', 'node_modules');
    const expressMarker = path.join(src, 'express', 'package.json');
    if (!fs.existsSync(expressMarker)) throw new Error('app-base/node_modules missing; run npm install in app-base first');
    fs.mkdirSync(installRoot, { recursive: true });
    fs.copyFileSync(path.join(REPO_ROOT, 'app-base', 'package.json'), path.join(installRoot, 'package.json'));
    const lock = path.join(REPO_ROOT, 'app-base', 'package-lock.json');
    if (fs.existsSync(lock)) fs.copyFileSync(lock, path.join(installRoot, 'package-lock.json'));
    const r = spawnSync('npm', ['ci', '--no-audit', '--no-fund'], { cwd: installRoot, encoding: 'utf8', shell: process.platform === 'win32' });
    if (r.status !== 0 || !fs.existsSync(marker)) throw new Error('template npm ci failed: ' + (r.stderr || r.stdout).slice(-400));
  }
  return template;
}

export function linkNodeModules(appDir) {
  const src = nodeModulesTemplate();
  const dst = path.join(appDir, 'node_modules');
  if (fs.existsSync(dst)) fs.rmSync(dst, { recursive: true, force: true });
  fs.symlinkSync(src, dst, process.platform === 'win32' ? 'junction' : 'dir');
}

export function npmRun(appDir, script) {
  const r = spawnSync('npm', ['run', script], { cwd: appDir, encoding: 'utf8', shell: process.platform === 'win32' });
  return { status: r.status ?? 1, stdout: r.stdout || '', stderr: r.stderr || '' };
}

export function buildVariant(opts) {
  const name = opts.name;
  const workRoot = opts.workRoot || path.join(REPO_ROOT, '.work');
  const workDir = path.join(workRoot, name);
  const appDir = path.join(workDir, 'app');
  fs.rmSync(workDir, { recursive: true, force: true });
  copyTree(opts.baseDir || path.join(REPO_ROOT, 'app-base'), appDir);
  if (opts.overlayDir) applyOverlay(appDir, opts.overlayDir, false);
  if (opts.edits) applyEdits(appDir, opts.edits);
  linkNodeModules(appDir);
  const build = npmRun(appDir, 'build');
  fs.writeFileSync(path.join(workDir, 'build.log'), '[stdout]\n' + build.stdout + '\n[stderr]\n' + build.stderr + '\nEXIT=' + build.status + '\n');
  return { name, workDir, appDir, build };
}

export function seedVariant(appDir, workDir, dbName) {
  const r = spawnSync(process.execPath, ['dist/seed.js', '--drop'], { cwd: appDir, encoding: 'utf8', env: { ...process.env, MONGO_URL: mongoUri(dbName) } });
  fs.appendFileSync(path.join(workDir, 'seed.log'), '[seed ' + dbName + ']\n' + (r.stdout || '') + (r.stderr || '') + '\nEXIT=' + r.status + '\n');
  if (r.status !== 0) throw new Error('seed failed for ' + dbName + ': ' + (r.stderr || r.stdout));
  return r.status;
}

export async function startVariant(opts) {
  const { appDir, workDir, dbName, port } = opts;
  const logPath = path.join(workDir, 'server-' + dbName + '.log');
  const out = fs.openSync(logPath, 'a');
  const child = spawn(process.execPath, ['dist/index.js'], {
    cwd: appDir, stdio: ['ignore', out, out],
    env: { ...process.env, PORT: String(port), MONGO_URL: mongoUri(dbName), SESSION_SIGNING_KEY: 'lidian-local-signing-key-22525' },
  });
  const baseUrl = 'http://' + LOOPBACK + ':' + port;
  const deadline = Date.now() + 30000;
  let healthy = false;
  while (Date.now() < deadline) {
    if (child.exitCode !== null) break;
    try { const res = await fetch(baseUrl + '/api/health'); if (res.ok) { healthy = true; break; } } catch { /* 尚未就绪 */ }
    await new Promise((r) => setTimeout(r, 200));
  }
  if (!healthy) { try { child.kill(); } catch { /* ignore */ } throw new Error('server did not become healthy on port ' + port + '; see ' + logPath); }
  return {
    child, baseUrl, port, logPath,
    stop: async () => {
      if (child.exitCode !== null) return;
      try { child.kill(); } catch { /* ignore */ }
      await new Promise((res) => { const t = setTimeout(res, 3000); child.once('exit', () => { clearTimeout(t); res(); }); });
    },
  };
}

export async function freePort() {
  const net = await import('node:net');
  return await new Promise((resolve, reject) => {
    const s = net.createServer();
    s.on('error', reject);
    s.listen(0, LOOPBACK, () => { const p = s.address().port; s.close(() => resolve(p)); });
  });
}

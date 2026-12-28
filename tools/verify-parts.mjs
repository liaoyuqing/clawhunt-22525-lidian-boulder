// AC1 结构自检：题包四件套、授权/日志目录、rubric 条数、反例数、app-base 不含新版答案。
import fs from 'node:fs'; import path from 'node:path'; import { REPO_ROOT } from './lib/db.mjs';
const lines = []; const failures = [];
function check(cond, label, extra) { lines.push((cond ? 'OK   ' : 'FAIL ') + label + (extra !== undefined ? ' :: ' + extra : '')); if (!cond) failures.push(label); }
const exists = (rel) => fs.existsSync(path.join(REPO_ROOT, rel));
const read = (rel) => fs.readFileSync(path.join(REPO_ROOT, rel), 'utf8');

for (const rel of [
  'README.md',
  'dossier/TASK.md', 'dossier/CONTRACT.md', 'dossier/TRAJECTORIES.md', 'dossier/SEED.md', 'dossier/ACCEPTANCE.md',
  'app-base/package.json', 'app-base/package-lock.json', 'app-base/tsconfig.server.json', 'app-base/vite.config.ts',
  'app-base/server/src/index.ts', 'app-base/server/src/legacy.ts', 'app-base/server/src/seed.ts', 'app-base/server/src/seed-data.ts',
  'app-base/web/src/main.tsx', 'app-base/web/src/styles.css', 'app-base/README.md',
  'app-ref/apply.mjs', 'app-ref/overlay/manifest.json', 'app-ref/overlay/server/src/app.ts', 'app-ref/overlay/server/src/domain.ts', 'app-ref/overlay/server/src/sse.ts', 'app-ref/overlay/web/src/main.tsx', 'app-ref/README.md',
  'app-alt/overlay/manifest.json', 'app-alt/overlay/server/src/index.ts', 'app-alt/overlay/server/src/projector.ts', 'app-alt/overlay/web/src/main.tsx', 'app-alt/README.md',
  'blackbox/README.md', 'blackbox/RUBRIC.md', 'blackbox/REVIEW.md', 'blackbox/lib/http.ts', 'blackbox/lib/browser.ts', 'blackbox/lib/model.ts', 'blackbox/tests/api.test.ts', 'blackbox/tests/ui.test.ts', 'blackbox/tsconfig.json',
  'rights/PROVENANCE.csv', 'rights/LICENSES.md', 'rights/ORIGINALITY.md', 'rights/SBOM.json',
  'docker-compose.yml', 'tools/db.mjs', 'tools/dev.mjs', 'tools/smoke-legacy.mjs', 'tools/verify-parts.mjs', 'tools/verify-rights.mjs', 'tools/verify-cold.mjs', 'tools/verify-opposition.mjs', 'tools/verify-all.mjs', 'tools/verify.mjs', 'tools/generate-sbom.mjs',
  'evidence/ac-states.log',
  'run-logs/acceptance-ref-api.log', 'run-logs/acceptance-ref-ui.log', 'run-logs/acceptance-alt-api.log', 'run-logs/acceptance-alt-ui.log', 'run-logs/AC4-opposition.json',
]) {
  check(exists(rel), 'exists ' + rel, exists(rel) ? String(fs.statSync(path.join(REPO_ROOT, rel)).size) + 'B' : 'missing');
}

// package.json 的每个 node tools/... script 目标必须存在（防止悬空入口）
const rootPkg = JSON.parse(read('package.json'));
for (const [name, cmd] of Object.entries(rootPkg.scripts || {})) {
  const m = String(cmd).match(/(?:^|\s)node\s+(tools\/[^\s]+\.mjs)/);
  check(!!m && exists(m[1]), 'package script target exists: ' + name, m ? m[1] : String(cmd));
}

// 任务说明四要素
const contract = read('dossier/CONTRACT.md');
check(/Last-Event-ID/.test(contract), 'contract mentions Last-Event-ID');
check(/expectedRevision/.test(contract), 'contract mentions expectedRevision');
check(/ROUTE_LOCKED/.test(contract), 'contract mentions ROUTE_LOCKED');
check(/data-testid/.test(contract), 'contract mentions data-testid anchors');
const task = read('dossier/TASK.md');
check(/1366×768/.test(task) && /1024×768/.test(task) && /768×1024/.test(task) && /390×844/.test(task), 'task lists four viewports');

// rubric 条数
const rubric = read('blackbox/RUBRIC.md');
const items = rubric.split(/\r?\n/).filter((l) => /^\s*[-*]\s*\[[ xX]\]/.test(l));
check(items.length >= 50, 'rubric yes/no items >= 50', items.length);

// 验证器测试数
const apiTests = (read('blackbox/tests/api.test.ts').match(/^test\('/gm) || []).length;
const uiTests = (read('blackbox/tests/ui.test.ts').match(/^test\('/gm) || []).length;
check(apiTests >= 15, 'API tests count', apiTests);
check(uiTests >= 6, 'UI tests count', uiTests);
lines.push('INFO verifier tests total=' + (apiTests + uiTests));

// 10 份反例
const mutDir = path.join(REPO_ROOT, 'blackbox', 'counterexamples');
const mutFiles = fs.existsSync(mutDir) ? fs.readdirSync(mutDir).filter((f) => f.endsWith('.json')).sort() : [];
check(mutFiles.length === 10, 'counterexamples count == 10', mutFiles.join(','));
let mutBad = 0;
for (const f of mutFiles) { const m = JSON.parse(fs.readFileSync(path.join(mutDir, f), 'utf8')); if (!Array.isArray(m.edits) || !m.edits.length || !Array.isArray(m.mustFail) || !m.mustFail.length) mutBad += 1; }
check(mutBad === 0, 'every counterexample has edits + mustFail');
check(read('tools/verify-opposition.mjs').includes('REJECT_10; ACCEPT_2'), 'opposition script emits promised verdict string');
check(read('tools/verify-opposition.mjs').includes('opposition-') && read('tools/verify-opposition.mjs').includes('AC4-opposition.json'), 'opposition script writes logs + AC4 json');

// app-base 不含新版答案
const baseSrc = ['app-base/server/src/index.ts', 'app-base/server/src/legacy.ts', 'app-base/server/src/seed.ts', 'app-base/server/src/seed-data.ts', 'app-base/web/src/main.tsx', 'app-base/web/src/styles.css'].map(read).join('\n');
check(!/computeRanking|streamEvents|publishedBoards|Last-Event-ID|ROUTE_LOCKED|\/attempts/.test(baseSrc), 'app-base does not contain new-version answer code');
check(baseSrc.includes('/api/events/:eventId/scores'), 'legacy whole-table endpoint present in app-base');

// 授权与 SBOM
const sbom = JSON.parse(read('rights/SBOM.json'));
check(sbom.bomFormat === 'CycloneDX' && Array.isArray(sbom.components) && sbom.components.length >= 20, 'SBOM valid CycloneDX with components', sbom.components ? sbom.components.length : 0);
const providers = sbom.components.map((c) => c.name);
for (const d of ['express', 'mongodb', 'preact', 'vite', 'playwright-core', 'typescript']) check(providers.includes(d), 'SBOM includes ' + d);
const provenanceHeader = read('rights/PROVENANCE.csv').split(/\r?\n/)[0];
check(provenanceHeader.includes('许可') && provenanceHeader.includes('AI训练许可'), 'PROVENANCE.csv has license + AI training columns');

// 日志
for (const rel of ['run-logs/AC2-cold.txt', 'run-logs/AC5-rights.txt', 'run-logs/AC1-parts.txt']) {
  // 本脚本写 AC1-parts；其余日志若尚未生成只记 INFO，由 verify:all 顺序保证最终存在
  if (exists(rel)) check(fs.statSync(path.join(REPO_ROOT, rel)).size > 0, 'log non-empty ' + rel);
}

lines.push('SUMMARY failures=' + failures.length + ' rubric_items=' + items.length + ' api_tests=' + apiTests + ' ui_tests=' + uiTests + ' counterexamples=' + mutFiles.length + ' sbom_components=' + (sbom.components ? sbom.components.length : 0));
const verdict = failures.length === 0 ? 'PARTS_OK' : 'PARTS_FAIL';
lines.push(verdict);
const outPath = path.join(REPO_ROOT, 'run-logs', 'AC1-parts.txt');
fs.mkdirSync(path.dirname(outPath), { recursive: true });
fs.writeFileSync(outPath, lines.join('\n') + '\n');
console.log(lines.join('\n'));
console.log(verdict);
process.exitCode = failures.length === 0 ? 0 : 1;
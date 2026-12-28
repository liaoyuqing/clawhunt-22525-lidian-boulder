// 一键自检：parts → rights → cold → opposition；汇总写 run-logs/verify-all.txt。
import fs from 'node:fs'; import path from 'node:path'; import { spawnSync } from 'node:child_process';
import { REPO_ROOT } from './lib/db.mjs';
const steps = [['parts', 'tools/verify-parts.mjs'], ['rights', 'tools/verify-rights.mjs'], ['cold', 'tools/verify-cold.mjs'], ['opposition', 'tools/verify-opposition.mjs']];
let ok = true; const blocks = [];
for (const [name, script] of steps) {
  const t0 = Date.now();
  const r = spawnSync(process.execPath, [script], { cwd: REPO_ROOT, encoding: 'utf8', timeout: 1500000 });
  const output = (r.stdout || '') + (r.stderr || '');
  const exit = r.status === null ? 1 : r.status;
  const tail = output.trim().split(/\r?\n/).slice(-3).join(' | ');
  console.log('STEP ' + name + ' exit=' + exit + ' ms=' + (Date.now() - t0) + ' tail=' + tail);
  blocks.push('=== ' + name + ' exit=' + exit + ' ===\n' + output);
  if (exit !== 0) ok = false;
}
const verdict = ok ? 'ALL_OK' : 'ALL_FAIL';
const out = blocks.join('\n') + '\nVERDICT ' + verdict + '\n';
fs.writeFileSync(path.join(REPO_ROOT, 'run-logs', 'verify-all.txt'), out);
console.log(verdict);
process.exitCode = ok ? 0 : 1;

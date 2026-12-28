// AC5 授权自检：PROVENANCE 列齐全、LICENSES 覆盖直接依赖、SBOM 覆盖直接依赖、原创声明非空、无真实凭据形态。
import fs from 'node:fs'; import path from 'node:path'; import { REPO_ROOT } from './lib/db.mjs';
const lines = []; const failures = [];
function check(cond, label, extra) { lines.push((cond ? 'OK   ' : 'FAIL ') + label + (extra !== undefined ? ' :: ' + extra : '')); if (!cond) failures.push(label); }
const read = (rel) => fs.readFileSync(path.join(REPO_ROOT, rel), 'utf8');
const exists = (rel) => fs.existsSync(path.join(REPO_ROOT, rel));
for (const rel of ['rights/PROVENANCE.csv', 'rights/LICENSES.md', 'rights/ORIGINALITY.md', 'rights/SBOM.json']) check(exists(rel) && fs.statSync(path.join(REPO_ROOT, rel)).size > 0, 'exists non-empty ' + rel);

const prov = read('rights/PROVENANCE.csv').split(/\r?\n/).filter((l) => l.trim());
const header = prov[0].split(',');
for (const col of ['资产名', '作者', '生成方式', '来源', '许可', 'AI训练许可', '改写许可']) check(header.includes(col), 'PROVENANCE column ' + col);
check(prov.length >= 11, 'PROVENANCE rows >= 10 assets', prov.length - 1);
check(/本题原创/.test(prov.join('\n')), 'PROVENANCE marks original synthesis source');
check(/合成/.test(prov.join('\n')) && /虚构/.test(read('rights/ORIGINALITY.md')), 'synthetic data + fictional names declared');

const lics = read('rights/LICENSES.md');
check(/MIT/.test(lics) && /CC-BY-4\.0/.test(lics), 'LICENSES states MIT + CC-BY-4.0');
check(/AI/.test(lics) && /训练/.test(lics) && /评测/.test(lics), 'LICENSES grants AI training/eval/rewrite');
for (const dep of ['express', 'mongodb', 'preact', 'vite', 'typescript', 'tsx', 'playwright-core']) check(new RegExp('\\b' + dep.replace('-', '\\-') + '\\b').test(lics), 'LICENSES lists ' + dep);
check(/SSPL/.test(lics), 'LICENSES discloses mongo:7 SSPL runtime');

const sbom = JSON.parse(read('rights/SBOM.json'));
check(sbom.bomFormat === 'CycloneDX' && sbom.specVersion === '1.5', 'SBOM CycloneDX 1.5');
const comps = Array.isArray(sbom.components) ? sbom.components : [];
check(comps.length >= 50, 'SBOM includes transitive components', comps.length);
const direct = ['express', 'mongodb', 'preact', 'vite', '@preact/preset-vite', 'typescript', 'tsx', 'playwright-core', '@types/express', '@types/node'];
for (const d of direct) check(comps.some((c) => c.name === d), 'SBOM direct dependency ' + d);
check(comps.every((c) => c.purl && c.version), 'SBOM every component has purl + version');

// 凭据形态保守扫描（凭据字段赋值、私钥、平台 key、带口令连接串）；合成口令字段名为 passphrase，不命中。
const scanFiles = [];
(function walk(rel) {
  const abs = path.join(REPO_ROOT, rel); const st = fs.statSync(abs);
  if (st.isDirectory()) { for (const ent of fs.readdirSync(abs, { withFileTypes: true })) { if (['node_modules', '.git', '.work', '.tmp', 'dist'].includes(ent.name)) continue; walk(path.join(rel, ent.name)); } }
  else if (st.isFile() && st.size < 1024 * 1024 && /\.(ts|tsx|mjs|js|json|md|csv|yml|yaml|txt|html|css)$/.test(rel)) scanFiles.push(rel.replace(/\\/g, '/'));
})('');
const badPatterns = [
  ['private_key', /-----BEGIN [A-Z ]*PRIVATE KEY-----/],
  ['platform_key', new RegExp('\\bc' + 'ph_[A-Za-z0-9]{10,}')],
  ['auth_header_token', new RegExp('Author' + 'ization:\\s*Bear' + 'er', 'i')],
  ['credential_assign', /\b(?:password|passwd|pwd|secret|api[_-]?key|access[_-]?key|auth[_-]?token)\b\s*[:=]\s*["'`]?([^\s"'`,;)]{8,})/i],
];
const hits = [];
for (const rel of scanFiles) { const text = read(rel); for (const [kind, re] of badPatterns) { const m = text.match(re); if (m) { if (kind === 'credential_assign' && /^(?:[a-z]+[-_][a-z]+){2,}$/.test(m[1]) && !/\d/.test(m[1])) continue; hits.push(rel + ' (' + kind + ')'); break; } } }
check(hits.length === 0, 'no credential-like assignment/key/auth-header pattern in repo text files', hits.slice(0, 5).join(' | '));
lines.push('SCANNED_FILES ' + scanFiles.length);

lines.push('SUMMARY failures=' + failures.length + ' sbom_components=' + comps.length + ' provenance_rows=' + (prov.length - 1));
const verdict = failures.length === 0 ? 'RIGHTS_OK' : 'RIGHTS_FAIL';
lines.push(verdict);
fs.mkdirSync(path.join(REPO_ROOT, 'run-logs'), { recursive: true });
fs.writeFileSync(path.join(REPO_ROOT, 'run-logs', 'AC5-rights.txt'), lines.join('\n') + '\n');
console.log(lines.join('\n'));
console.log(verdict);
process.exitCode = failures.length === 0 ? 0 : 1;

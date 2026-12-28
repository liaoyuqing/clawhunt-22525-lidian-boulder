// 生成全量 CycloneDX 1.5 SBOM：读取根目录与 app-base 的 package-lock.json 中的 packages。
import fs from 'node:fs'; import path from 'node:path';
const root = process.cwd();
const comps = new Map();
for (const lockRel of ['package-lock.json', 'app-base/package-lock.json']) {
  const lock = JSON.parse(fs.readFileSync(path.join(root, lockRel), 'utf8'));
  for (const [key, info] of Object.entries(lock.packages || {})) {
    if (!key || !key.includes('node_modules/')) continue;
    if (!info || !info.version) continue;
    const name = key.replace(/^.*node_modules\//, '');
    const id = name + '@' + info.version;
    if (comps.has(id)) continue;
    comps.set(id, { type: 'library', name, version: info.version, purl: 'pkg:npm/' + name.replace('@', '%40').replace('/', '%2F') + '@' + info.version, licenses: info.license ? [{ license: { id: info.license } }] : [], scope: info.dev ? 'optional' : 'required' });
  }
}
const rootPkg = JSON.parse(fs.readFileSync(path.join(root, 'package.json'), 'utf8'));
const list = Array.from(comps.values()).sort((a, b) => (a.name + a.version).localeCompare(b.name + b.version));
const sbom = {
  bomFormat: 'CycloneDX', specVersion: '1.5', version: 1,
  metadata: {
    timestamp: new Date().toISOString(),
    tools: [{ vendor: 'Silverpine', name: 'deps-scan', version: '1.0.0' }],
    component: { type: 'application', name: 'lidian-boulder-22525', version: '1.0.0', licenses: [{ license: { id: 'MIT' } }] },
    properties: [{ name: 'source', value: 'package-lock.json + app-base/package-lock.json' }],
  },
  components: list,
  dependencies: [{ ref: 'lidian-boulder-22525@1.0.0', dependsOn: list.filter((c) => ['express','mongodb','preact','vite','@preact/preset-vite','typescript','tsx','playwright-core','@types/express','@types/node'].includes(c.name)).map((c) => c.purl) }],
};
fs.mkdirSync(path.join(root, 'rights'), { recursive: true });
fs.writeFileSync(path.join(root, 'rights', 'SBOM.json'), JSON.stringify(sbom, null, 2) + '\n');
console.log('SBOM components=' + list.length);

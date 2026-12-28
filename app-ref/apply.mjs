// 把参考解覆盖层应用到 app-base 的一个副本（不要直接改仓库里的 app-base）。
// 用法：node app-ref/apply.mjs <目标工程目录>   （默认 ../app-base-copy）
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const here = path.dirname(fileURLToPath(import.meta.url));
const overlay = path.join(here, 'overlay');
const manifest = JSON.parse(fs.readFileSync(path.join(overlay, 'manifest.json'), 'utf8'));
const target = path.resolve(process.argv[2] || path.join(here, '..', 'app-base-copy'));
for (const rel of manifest.copy) {
  const src = path.join(overlay, rel);
  const dst = path.join(target, rel);
  fs.mkdirSync(path.dirname(dst), { recursive: true });
  fs.copyFileSync(src, dst);
}
for (const rel of manifest.remove || []) {
  const dst = path.join(target, rel);
  if (fs.existsSync(dst)) fs.rmSync(dst, { force: true });
}
console.log('applied reference overlay to ' + target + ' (' + manifest.copy.length + ' files, removed ' + (manifest.remove || []).length + ')');

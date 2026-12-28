// 数据库 CLI：node tools/db.mjs up|down（转调 tools/lib/db.mjs 的 up/down）。
// up：按需启动 mongo:7 单节点副本集并等主节点可写；down：停止并删除数据卷。
import { up, down } from './lib/db.mjs';

const cmd = process.argv[2];
async function main() {
  if (cmd === 'up') {
    const r = await up();
    console.log('mongo ready ' + JSON.stringify(r));
  } else if (cmd === 'down') {
    down();
    console.log('mongo volume removed');
  } else {
    console.error('usage: node tools/db.mjs up|down');
    process.exitCode = 2;
  }
}
main().catch((e) => { console.error('db cli failed: ' + (e && e.message || e)); process.exitCode = 1; });

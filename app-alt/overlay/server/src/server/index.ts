// 兼容入口：把 dist/server/index.js 转发到主入口 dist/index.js（构建布局双兼容）。
import { main } from '../index.js';

main().catch((err) => { console.error('alt startup failed', err); process.exitCode = 1; });

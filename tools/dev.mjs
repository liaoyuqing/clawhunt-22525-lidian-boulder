// 开发启动入口：node tools/dev.mjs base|ref|alt [--once]
// 流程：确保 MongoDB 副本集就绪 → 复制 app-base + 应用对应 overlay → 构建 → 装种子 → 启动并打印实际访问地址与测试账号。
// 默认前台常驻（Ctrl+C 停止）；--once 或 LIDIAN_DEV_ONCE=1 时在健康检查通过后打印信息并退出 0，供脚本/CI 验收。
import { up } from './lib/db.mjs';
import { buildVariant, seedVariant, startVariant, freePort } from './lib/variant.mjs';

const argv = process.argv.slice(2);
const variant = argv.find((a) => !a.startsWith('-')) || 'ref';
const once = argv.includes('--once') || process.env.LIDIAN_DEV_ONCE === '1';
const VARIANTS = {
  base: { overlayDir: null, label: '旧版 app-base' },
  ref: { overlayDir: 'app-ref/overlay', label: '参考解 app-ref' },
  alt: { overlayDir: 'app-alt/overlay', label: '替代实现 app-alt' },
};

async function main() {
  const spec = VARIANTS[variant];
  if (!spec) { console.error('usage: node tools/dev.mjs base|ref|alt [--once]'); process.exitCode = 2; return; }
  const db = await up();
  console.log('mongo ready ' + JSON.stringify(db));
  const built = buildVariant({ name: 'dev-' + variant, overlayDir: spec.overlayDir });
  if (built.build.status !== 0) {
    console.error('build failed (exit ' + built.build.status + '); see ' + built.workDir + '/build.log');
    console.error((built.build.stdout + built.build.stderr).slice(-1200));
    process.exitCode = 1; return;
  }
  console.log('built ' + spec.label + ' -> ' + built.appDir);
  const dbName = 'lidian_dev_' + variant;
  seedVariant(built.appDir, built.workDir, dbName);
  console.log('seeded database ' + dbName + ' (event lidian-2026-12, scheduled, revision 0)');
  const port = await freePort();
  const srv = await startVariant({ appDir: built.appDir, workDir: built.workDir, dbName, port });
  console.log('LISTENING ' + srv.baseUrl);
  console.log('观众榜 ' + srv.baseUrl + '/board');
  console.log('账号: chief / lidian-chief-2026（裁判长）；judge-r1..judge-r4 / lidian-judge-2026（各管 R1..R4）');
  console.log('server log: ' + srv.logPath);
  if (once) { await srv.stop(); console.log('DEV_ONCE_OK ' + variant); return; }
  console.log('Ctrl+C 停止服务');
  let stopping = false;
  const stop = async () => { if (stopping) return; stopping = true; await srv.stop(); process.exit(0); };
  process.on('SIGINT', () => { void stop(); });
  process.on('SIGTERM', () => { void stop(); });
  srv.child.on('exit', (code) => { if (!stopping) { console.log('server exited with code ' + code); process.exitCode = code || 1; } });
}

main().catch((e) => { console.error('dev failed: ' + (e && e.message || e)); process.exitCode = 1; });

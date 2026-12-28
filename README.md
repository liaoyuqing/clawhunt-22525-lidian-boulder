# 砾点抱石月赛：触屏记分与公示榜 · 题包 22525

一道 **Express + MongoDB + TypeScript + Preact/Vite** 的跨端适配全栈题：把旧版宽屏记分册演进为三端应用——裁判长桌面（1366×768）、线路裁判平板（1024×768 与竖屏 768×1024）、观众手机（390×844）。固定数据：1 场月赛 `lidian-2026-12`、4 条线路 R1–R4、12 名编号选手 A01–A12。全部馆名、赛事、账号、口令与成绩均为**原创合成的虚构数据**。

题包包含：任务书与完整契约、可独立运行的旧版 workspace、参考解、架构不同的第二套正确实现、独立黑盒验证器（HTTP/SSE/浏览器/CSV）、75 条是/否 rubric、10 份反例、两组正确实现、来源与授权、真实测试日志与截图证据。

## 目录结构

| 路径 | 内容 |
| --- | --- |
| `dossier/` | 任务书 `TASK.md`、接口/计分/SSE/界面锚点契约 `CONTRACT.md`、三段现场轨迹 `TRAJECTORIES.md`、固定种子 `SEED.md`、逐条验收 `ACCEPTANCE.md` |
| `app-base/` | 可独立安装/构建/启动的**旧版** workspace：登录、开赛、整表评分保存、排名、CSV；宽屏固定布局、无 SSE、无逐次尝试。不含新版答案 |
| `app-ref/` | **参考解**：overlay 源码（服务端 MongoDB 事务 + outbox 中继 + SSE 续传；前端三端界面）、`apply.mjs`、说明 |
| `app-alt/` | **替代实现**：overlay 源码 + 独立前端，架构为唯一索引幂等 + 条件更新版本 + 游标投影读模型 + 轮询读模型 SSE；无多文档事务；含自测脚本与记录 |
| `blackbox/` | **独立验证器**（TypeScript + `node:test` + `playwright-core`）：API 20 条用例、浏览器 8 条用例、75 条 rubric、独立编写复核记录、10 份反例 JSON |
| `rights/` | `PROVENANCE.csv`、`LICENSES.md`、`ORIGINALITY.md`、全量 CycloneDX 1.5 `SBOM.json`（253 个组件） |
| `evidence/` | 四视口截图与同值文本日志 `ac-states.log` |
| `run-logs/` | 真实命令输出：`AC1-parts.txt`、`AC2-cold.txt`、`AC5-rights.txt`、`AC4-opposition.json`、`acceptance-*.log`、`opposition-*.log`、`verify-all.txt` |
| `tools/` | 验证编排与开发脚本（Mongo 生命周期、变体构建、TAP 汇总、旧版冒烟、SBOM、证据） |
| `docker-compose.yml` | `mongo:7` 单节点副本集（rs0）与数据卷 |

## 环境要求

- Node.js 22（本机实测 22.22.2）、npm（实测 11.12.1）、Docker（实测 29.10.1，带 compose 插件）。
- 浏览器验收需要 Chromium：脚本自动探测 Playwright 缓存中的 `chromium-*`（Windows 的 `chrome-win64`/`chrome-win`、Linux、macOS 路径），也可用环境变量 `LIDIAN_CHROMIUM` 指定可执行文件；无缓存时执行 `npx playwright install chromium`。
- 不依赖任何云账号、外部数据库、外网 CDN 或真实凭据。

## 快速开始

在仓库根目录：

```text
npm install
npm --prefix app-base install
npm run db:up            # 起 mongo:7 单节点副本集（Compose），删除旧卷用 npm run db:down
npm run dev:ref          # 构建并启动参考解：装种子 → 启动 → 打印本机访问地址
npm run dev:base         # （可选）构建并启动旧版 app-base
```

`dev:ref` / `dev:base` 默认前台常驻，Ctrl+C 停止；非交互验收可 `LIDIAN_DEV_ONCE=1 npm run dev:ref`（构建、种子、健康检查通过后打印地址与账号并退出 0）。`npm run db:down` 停止并删除 Mongo 数据卷。

终端会打印实际访问地址与端口；业务用端口由脚本选择本机空闲端口。测试账号（合成）：

| 用户名 | 口令 | 角色 | 线路 |
| --- | --- | --- | --- |
| `chief` | `lidian-chief-2026` | 裁判长 | R1–R4 |
| `judge-r1` | `lidian-judge-2026` | 线路裁判 | R1 |
| `judge-r2` | `lidian-judge-2026` | 线路裁判 | R2 |
| `judge-r3` | `lidian-judge-2026` | 线路裁判 | R3 |
| `judge-r4` | `lidian-judge-2026` | 线路裁判 | R4 |

登录页在 `/`；观众手机榜在 `/board`（无需登录）。

## 验证命令与预期输出

| 命令 | 作用 | 预期与产物 |
| --- | --- | --- |
| `npm run verify:parts` | AC1 结构自检（四件套、文件、rubric 条数、10 份反例、SBOM、app-base 不含答案） | `PARTS_OK` → `run-logs/AC1-parts.txt` |
| `npm run verify:rights` | AC5 授权自检（PROVENANCE 列、LICENSES、SBOM、原创声明、凭据形态扫描） | `RIGHTS_OK` → `run-logs/AC5-rights.txt` |
| `npm run verify:cold` | AC2 冷启复现：删除 Mongo 数据卷后重建两次，比较种子/索引摘要，两次均起参考解核对 health 与工作版，再重跑旧版冒烟 | `COLD_OK` → `run-logs/AC2-cold.txt` |
| `npm run smoke:legacy` | 旧版 app-base 冒烟：构建、宽屏 CSS 标记、登录、开赛、整表保存（含 judge 覆盖）、排名、CSV、SPA | `LEGACY_SMOKE_OK` |
| `npm run verify:opposition` | AC4：10 份反例必须被验证器拒绝；ref 与 alt 两套正确实现必须通过 API+UI 全套 | `REJECT_10; ACCEPT_2` → `run-logs/AC4-opposition.json` |
| `node tools/verify.mjs --variant ref --suite all` | 只对参考解跑黑盒 API+UI | `ACCEPTANCE_OK ref` → `run-logs/acceptance-ref-*.log` |
| `node tools/verify.mjs --variant alt --suite all` | 只对替代实现跑黑盒 API+UI | `ACCEPTANCE_OK alt` → `run-logs/acceptance-alt-*.log` |
| `npm run verify:all` | 顺序执行 parts → rights → cold → opposition | `ALL_OK` → `run-logs/verify-all.txt` |
| `node tools/verify.mjs --app-dir <目录>` | 对任一按题包构建约定（`npm run build`、`dist/seed.js --drop`、`dist/index.js`）产出的工程跑黑盒验收 | 按套件退出码 0/1 |

`npm run db:up` 起库；应用在宿主机以 Node 运行并由脚本注入数据库连接（`MONGO_URL` 指向 Compose 发布的端口，库名带 `replicaSet=rs0` 与 `directConnection=true`）。数据库仅单节点副本集（支持多文档事务），不需要分片。

## 题目契约摘要

- 计分：尝试 `kind ∈ {miss, zone, top}`，服务端按 `(athleteId, routeId)` 分配 `seq`；聚合只算 `valid`；`tops`=有效 top 线路数，`zones`=有效 zone 或 top 线路数，`attempts`=有效尝试总数；排序 `tops` 降序 → `zones` 降序 → `attempts` 升序 → 编号升序。
- 版本与幂等：所有写请求带 `expectedRevision`；过期一律 409 `REVISION_CONFLICT` 且无副作用；同 `idempotencyKey` 重放（含并发、过期版本、甚至定稿后）返回 200 且只计一次；`expectedRevision` 已过期且键未落库则 409。
- 仲裁：仅 chief；作废/恢复保留原记录并写审计（actor、at、reason、before/after 状态与该选手统计/名次）；重复 top 恢复返回 409 `RESTORE_CONFLICT`。
- 公示：publish 推进版本并生成不可变快照；作废/恢复只改工作版；观众只读最近公示快照；重新公示后旧版本写 409。
- 定稿：仅在已公示且无未公示改动时允许；定稿后所有写请求 409 `EVENT_FINALIZED`。
- SSE：工作流 `ranking`（id=revision）与公开流 `published`（id=publishedRevision）；`Last-Event-ID` 补发缺失历史，不重不漏。
- CSV：`rank,athleteId,tops,zones,attempts`，与同一时刻排行榜逐行一致。
- 三端界面、`data-testid` 锚点、触控 ≥48px、键盘、焦点可见、`aria-live`、无横向溢出等见 `dossier/CONTRACT.md` 第 5 节。

## 独立验证器

`blackbox/` 只通过 HTTP、SSE、浏览器与 CSV 观察被测系统，不读实现源码；由独立子代理仅依据 `dossier/` 编写（独立性与复核记录见 `blackbox/REVIEW.md`）。运行约定：

```text
npx tsx --test blackbox/tests/api.test.ts   # 需先启动被测服务并设置 LIDIAN_BASE_URL（指向已种子化的服务）
npx tsx --test blackbox/tests/ui.test.ts    # 另需全新种子数据库；Chromium 自动探测或 LIDIAN_CHROMIUM
```

种子必须是最新重建的（`event.revision=0`、`scheduled`、无尝试/审计/公示）。用根目录脚本可自动完成构建、种子、启动、隔离数据库与 TAP 汇总。

## 已知边界（如实说明）

- 交付提案写的是「Compose 起库、应用并装种子」：本仓库由 Compose 提供 MongoDB，应用与种子由宿主机 Node 脚本启动并注入连接；应用未打进容器镜像。这不影响任何验收项。
- 两套正确实现的后端架构不同（事务+outbox vs 唯一索引+条件更新+游标投影读模型），前端也由各自作者独立编写；二者都通过同一套黑盒验证器。
- 性能阈值为本机实测：预热后 20 次 GET 与 20 次新增尝试的 P95 ≤1000ms（单机单副本集，非生产压测）。
- 题目未做商标或全网查重；如名称冲突只需改 `seed-data.ts` 与文档文案。

## 来源与授权

见 `rights/PROVENANCE.csv`、`rights/LICENSES.md`、`rights/ORIGINALITY.md`、`rights/SBOM.json`。原创代码 MIT、原创文档/数据 CC-BY-4.0，均授权用于 AI 模型训练、评测、改写与再分发；第三方依赖仅经 npm 安装、不随仓库分发源码；`mongo:7` 非仓库分发，其 SSPL 适用范围请使用者自行确认。
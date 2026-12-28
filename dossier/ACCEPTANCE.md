# 逐条验收（ACCEPTANCE）

本文件把订单 AC 映射到题包产物、验证器与证据；实测值以 `run-logs/` 中的命令输出为准（仓库根 `README.md` 列出复跑命令）。

## AC1 · 一道完整的「Express + MongoDB·跨端适配」题：任务说明、初始 workspace、参考解、verifier 齐全

- 任务说明：`dossier/TASK.md`（任务书）、`dossier/CONTRACT.md`（接口/计分/事件/SSE/界面锚点）、`dossier/TRAJECTORIES.md`（三段现场轨迹）、`dossier/SEED.md`（固定合成种子）、`dossier/ACCEPTANCE.md`（本文件）。
- 初始 workspace：`app-base/`，可独立安装、构建、启动、装种子；保留旧版模块关系（登录、开赛、整表评分保存、排名、CSV），保留 Mongo 服务与种子业务数据；可跑旧版冒烟（`npm run smoke:legacy`），不含新版答案。
- 参考解：`app-ref/`，含参考源码覆盖层（`overlay/`：服务端按事务追加尝试、校验版本写审计、事务内写 outbox、relay 发 SSE；前端 Preact 三端界面）、`apply.mjs` 与 `README.md`（补丁/构建说明）。
- verifier：`blackbox/`，独立黑盒验证器（HTTP/SSE/浏览器/CSV；`node:test` + TypeScript + `playwright-core`），`blackbox/RUBRIC.md` ≥50 条是/否 rubric，`blackbox/REVIEW.md` 独立编写复核签核记录，反例清单与目标失败测试见 `blackbox/counterexamples/`。
- 自检命令：`npm run verify:parts`（输出 `PARTS_OK` 并写 `run-logs/AC1-parts.txt`）。

## AC2 · 环境能独立启动并稳定复现

- 依赖：Node 22（包内 `package.json` + 锁文件）、`mongo:7` 单节点副本集（`docker-compose.yml`）、Chromium（`playwright-core`，自动探测本机 Playwright 缓存，可在无缓存机器上 `npx playwright install chromium`）。
- 启动：`npm run db:up` 起 Compose 中的 Mongo 并初始化副本集；`npm run dev:ref` 构建并装种子启动参考解；`npm run smoke:legacy` 走通旧版登录、开赛、整表录入、排名、CSV。
- 冷启复现：`npm run verify:cold` 清除 Mongo 数据卷后重建两次，核对两次的种子摘要与索引集合一致，并重跑旧版冒烟；写 `run-logs/AC2-cold.txt`。

## AC3 · verifier 由工程师独立设计复核，覆盖功能与回归，含正确性检查，适用时含性能/交互

- 独立编写：`blackbox/` 由独立子代理 `verifier-author` 仅读 `dossier/` 契约编写（不读 `app-ref/` 源码），复核记录见 `blackbox/REVIEW.md`；题包作者仅按契约对齐接口细节，不改判分口径（详见该文件「独立性与变更」小节）。
- 覆盖：旧版回归（`smoke:legacy` + 新版保留登录/开赛/记分/排名/CSV 的 API 用例）；角色越权；同键重试/并发同键；跨线并发落点；服务端序号；完攀锁定与作废解锁；过期版本 409；SSE `Last-Event-ID` 补发不丢不重；仲裁作废/恢复与审计；公示隔离与重新公示；定稿禁改；CSV 与榜单/页面同源；浏览器四视口布局、触控 ≥48px、键盘、焦点可见、`aria-live` 播报、无横向溢出、离线待同步。
- 性能：预热后对工作版读取与新增尝试做 20 次采样，报告 P95（阈值 ≤1000ms），结果写入 `run-logs/AC3-results.json`。
- 签核：`blackbox/REVIEW.md`（独立作者自检 + 作者复核记录）。

## AC4 · 不完整实现与规避测试不通过；不同正确实现均通过

- 反例：`blackbox/counterexamples/` 10 份（前端藏按钮服务端不验角色；同键重复计次；整份覆盖吞并同选手另线；忽略 `expectedRevision`；观众读工作版未公示数据；作废物理删除记录；排名漏到区；完攀后仍可加点；CSV 与榜不同源；非裁判长可仲裁/硬编码）。每份都写明基于参考解的定点改动与**必须失败的测试名**。
- 正确实现：`app-ref/`（事务 + outbox relay + SSE）与 `app-alt/`（唯一索引幂等 + 条件更新版本 + 游标投影读模型 + SSE）两套，均需通过 API 与浏览器全套验证。
- 命令：`npm run verify:opposition`，输出 `REJECT_10; ACCEPT_2`，明细写 `run-logs/AC4-opposition.json`。

## AC5 · 附来源与授权说明

- `rights/PROVENANCE.csv`：逐项列资产名、作者、生成方式、日期、来源、许可及 AI 训练/改写权限；全部内容为本题原创合成，无真实赛事、个人信息、生产数据、外购素材或真实凭据。
- `rights/LICENSES.md`：本仓库原创内容授权（允许 AI 训练、评测、改写、再分发）与第三方依赖许可清单；`rights/SBOM.json`（CycloneDX 1.5，列出直接依赖与版本）。
- `rights/ORIGINALITY.md`：原创声明与未使用外部素材说明。
- 自检命令：`npm run verify:rights`（输出 `RIGHTS_OK` 并写 `run-logs/AC5-rights.txt`）。

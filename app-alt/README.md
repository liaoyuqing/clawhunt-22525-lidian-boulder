# app-alt · 替代解（第二套正确实现）

本目录是 ClawHunt 订单 22525 题包的第二套正确实现（alt-author 编写，仅读 dossier/ 与 app-base 构建骨架，
未读 app-ref/）。它与参考解（app-ref）之间不共享源码，架构路线刻意不同。

## 目录

- `overlay/`：可直接覆盖到 app-base 上的完整新版应用源码（server + web）。
  - `overlay/server/src/index.ts`：Express 入口（全部 HTTP 路由 + 静态托管）
  - `overlay/server/src/seed.ts`：种子脚本（`--drop` 清空相关集合并重建索引后写入种子）
  - `overlay/server/src/auth.ts`：scrypt 口令散列 + HMAC 会话令牌（跨重启可用）
  - `overlay/server/src/scoring.ts`：`computeRanking` 纯函数（工作版 GET / CSV / 投影共用同一口径）
  - `overlay/server/src/mutations.ts`：开赛 + 新增尝试（唯一索引幂等 + 条件更新）
  - `overlay/server/src/workflow.ts`：作废/恢复/公示/定稿/观众榜/CSV
  - `overlay/server/src/projector.ts`：游标投影器（ops → readModels）
  - `overlay/server/src/sse.ts`：工作版流 / 公示流（Last-Event-ID 补发 + 轮询）
  - `overlay/server/src/db.ts` / `errors.ts` / `state.ts`
  - `overlay/web/src/main.tsx` + `styles.css`：Preact + Vite + TypeScript 三端界面
  - `overlay/manifest.json`：`copy` 列表（全部文件）与 `remove` 列表（删除 app-base 旧文件 legacy.ts）
- `selftest.mjs`：自测脚本（构建 → 起 Mongo → 跑完整 API/SSE 烟雾 → 清理）
- `SELFTEST.md`：自测命令、退出码与实际输出摘要

## 架构（与参考解的关键差异）

参考解路线：MongoDB 多文档事务 + outbox relay + SSE。
替代解路线（本目录）：**不用多文档事务**，改用：

1. **唯一索引幂等**：`attempts` 上唯一索引 `{eventId:1, idempotencyKey:1}`。
   写尝试先查同键已有记录 → 立即 200 `{deduplicated:true}`；并发同键时靠该索引兜底
   （insert 触发 E11000 后回读原记录返回 200；输掉版本条件的同键请求也会轮询回读原记录）。
   幂等查询排在状态/版本/锁定校验之前（CONTRACT 3.3 可观察顺序）。
2. **条件更新推进 revision**：`events.findOneAndUpdate({_id:eventId, revision: expectedRevision, ...stateFilter}, {$inc:{revision:1}, $set:{...}})`。
   未命中 → 重读事件区分 `REVISION_CONFLICT`（currentRevision）/ `EVENT_NOT_OPEN` / `EVENT_FINALIZED` /
   `ROUTE_LOCKED`（同 revision 同线已被完攀抢先）。
3. **seq 原子分配**：`counters` 集合 `_id = ${eventId}:${athleteId}:${routeId}` 的 `$inc seq`；
   作废不回收（永不复用）。
4. **写操作只追加 op 日志 + 更新源数据；读模型由独立投影器异步构建**：
   每次成功的写（开赛/新增/作废/恢复/公示/定稿）把 `{cursor, eventId, revision, state:{status,finalized,publishedRevision,publishedAt}}`
   追加到 `ops`（自增 cursor），随后进程内 projector 每 ~80ms 按 cursor 顺序读取，
   用 `attempts.statusHistory` 的 `computeRankingAsOf(attempts, revision)` 重新计算该 revision 的排名，
   写入 `readModels`（每个 revision 一条完整快照：eventId、revision、status、finalized、publishedRevision、
   publishedAt、ranking），并推进 `meta.projectorCursor`。
   公示/定稿 op 额外写 `publishedSnapshots`（key = publishedRevision）。
5. **SSE 从读模型/公示快照发出**：工作版流按 `Last-Event-ID` 从 `readModels` 读 `revision > N` 的历史逐条发送；
   没有历史（无 Last-Event-ID）只发最新一条快照；随后每 ~120ms 轮询新的 readModels 发新事件。
   事件名 `ranking`，id = revision。公示流从 `publishedSnapshots` 取，事件名 `published`，id = publishedRevision。
6. **GET /api/events/:id 与 CSV 直接由事件 + attempts 用同一纯函数 `computeRanking` 计算**，
   与读模型内容保持一致（投影结果也由同一函数按 revision 状态重放得出）。

其他要点：`PORT` 默认 28090；`MONGO_URL` 默认 `mongodb://mongo:27017/lidian?replicaSet=rs0`（仓库内不写回环地址）；
静态目录相对编译产物定位 `web/dist`（`dist/server/index.js` → `../../web/dist`）；`index.ts` 启动先 ensure 索引再监听。

## 构建运行

variant runner 会：复制 app-base → 复制 overlay 下所有 server/、web/ 文件覆盖 → 按 manifest 的 remove 删除 →
`npm run build` → `node dist/server/seed.js --drop` → `node dist/server/index.js`。

手动等价命令（Windows）：

```
robocopy app-base app-alt\.tmp\app /E /XD node_modules dist
xcopy app-alt\overlay\server app-alt\.tmp\app\server /E /Y
xcopy app-alt\overlay\web app-alt\.tmp\app\web /E /Y
del app-alt\.tmp\app\server\src\legacy.ts
cd app-alt\.tmp\app && npm run build
set MONGO_URL=mongodb://<mongo>:27017/lidian_alt_selftest& set PORT=28091
node dist/server/seed.js --drop && node dist/server/index.js
```

## 与参考解的实现差异（逐项）

| 维度 | 参考解 | 本替代解 |
| --- | --- | --- |
| 一致性 | MongoDB 多文档事务 | 无事务：唯一索引 + 条件更新 + op 日志 |
| 幂等 | 事务内查 attempts | 唯一索引 {eventId,idempotencyKey}；E11000 回读 |
| 版本推进 | 事务内 update | findOneAndUpdate({_id, revision, stateFilter}, $inc) 条件更新，失配 409 |
| seq | 事务内查询 max+1 | counters 集合 $inc 原子分配，作废不回收 |
| 读模型 | 事务内同写/实时查询 | 独立 projector 按 ops.cursor 异步投影 readModels（每 revision 一条快照） |
| SSE | outbox relay | 从 readModels / publishedSnapshots 读，Last-Event-ID 历史逐条 + 120ms 轮询 |
| 公示快照 | 事务内同写 | publishedSnapshots（key=publishedRevision），op 驱动 |
| 工作读/CSV | 查询聚合 | 与投影同用一个 computeRanking 纯函数直接算 |

接口契约（dossier/CONTRACT.md）全部对齐：状态机、错误码、角色/线路权限、仲裁审计 before/after、
RESTORE_CONFLICT、定稿前置 UNPUBLISHED_CHANGES、SSE 续传、CSV 同源与全部前端 data-testid 锚点。

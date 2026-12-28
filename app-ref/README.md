# app-ref · 参考解（事务 + outbox 中继 + SSE 续传）

参考解以 overlay 形式提供：把 `app-ref/overlay/` 覆盖到 `app-base/` 的副本上即可得到完整新版应用（服务端全部替换、前端替换、旧版 `server/src/legacy.ts` 移除）。`overlay/manifest.json` 列出 `copy` 与 `remove`。

## 与旧版相比实现了什么

- **三端界面**（Preact + Vite）：裁判长桌面、线路裁判平板、观众手机 `/board`；`data-testid` 锚点、触控目标 ≥48×48px、`:focus-visible` 3px 轮廓、`aria-live=polite` 读屏播报、无横向溢出、不依赖外部资源。
- **逐次尝试**：`POST /api/events/:id/attempts`，服务端按 `(athleteId, routeId)` 分配连续 `seq`（作废不回收），有效 top 后锁定并返回 409 `ROUTE_LOCKED`。
- **并发与幂等**：`attempts` 唯一索引 `{eventId, idempotencyKey}`；请求前与事务内两次幂等查询；唯一键冲突时回读原记录返回 200 `deduplicated:true`；事务内校验 `expectedRevision` 并以 `{_id, revision: ev.revision}` 条件更新事件，过期/并发失败一律 409 `REVISION_CONFLICT`（带 `currentRevision`）且事务回滚无副作用。
- **仲裁**：`void` / `restore` 仅 chief；原记录保留只改 `status` 与作废字段；写审计（actor/at/reason/before/after 状态与该选手 `tops/zones/attempts/rank`）；`restore` 一个 top 时若已有另一有效 top 返回 409 `RESTORE_CONFLICT`。
- **公示隔离**：`publishedBoards` 保存不可变快照；作废/恢复只改工作版；重新公示推进版本并写 `publishedEvents`；定稿要求 `publishedRevision === revision`，否则 409 `UNPUBLISHED_CHANGES`；定稿后全部写接口 409 `EVENT_FINALIZED`。
- **SSE 续传**：每次成功写事务同时向 `streamEvents` 插入该 revision 的完整工作版快照（事务内 outbox）；`published` 快照同样在公示/定稿事务内写入 `publishedEvents`。中继（60ms 轮询）把未分发 outbox 条目发到内存 Hub；SSE 处理器**先订阅缓存**，再按 `Last-Event-ID` 从 outbox 读历史补发（无 `Last-Event-ID` 只发最新），随后冲刷缓存并持续推送，按 revision 去重。
- **CSV 同源**：`/export.csv` 与工作版/公示榜共用 `computeRanking` 纯函数。

## 目录

```text
app-ref/
  apply.mjs                       # node app-ref/apply.mjs <目标 app 目录>：按 manifest 复制 overlay 并删除 remove 列表
  overlay/manifest.json           # copy/remove 清单
  overlay/server/src/
    domain.ts                     # 计分、排名、CSV、审计、校验、错误
    auth.ts                       # scrypt 口令校验 + HMAC 令牌（X-Session-Token / ?token=）
    db.ts                         # 连接、索引、种子（随机盐）
    sse.ts                        # Hub + outbox 中继
    app.ts                        # 全部 Express 路由、事务写、SSE
    index.ts                      # 入口（ensure indexes、空库自动种子、中继、监听 PORT||28090）
    seed.ts                       # 种子 CLI：node dist/seed.js --drop
  overlay/web/src/
    api.ts                        # fetch 封装、会话、离线队列存储、幂等键
    main.tsx                      # 登录 / 裁判长 / 线路裁判 / 观众榜 / EventSource 续传与自动重试
    styles.css
```

## 构建与运行

在仓库根：

```text
npm run db:up
npm run dev:ref          # 自动：复制 app-base → 覆盖 app-ref/overlay → 构建 → 种子 → 启动 → 打印地址
```

或手工：

```text
cp -r app-base app-ref-build && node app-ref/apply.mjs app-ref-build
cd app-ref-build && npm install && npm run build
node dist/seed.js --drop          # MONGO_URL 指向副本集库
MONGO_URL=<副本集连接> PORT=28090 node dist/index.js
```

编译产物为 `dist/index.js`、`dist/seed.js` 等（`tsconfig.server.json` 的 rootDir 是 `server/src`），静态目录解析为 app 根的 `web/dist`。`MONGO_URL` 缺省为 `mongodb://mongo:27017/lidian?replicaSet=rs0`（Compose 内部服务名）；`SESSION_SIGNING_KEY` 缺省为本地合成值。

## 自测

- `node tools/verify.mjs --variant ref --suite all`：独立验证器 API 20 条 + 浏览器 8 条；预期 `ACCEPTANCE_OK ref`，日志 `run-logs/acceptance-ref-*.log`。
- `npm run verify:opposition`：参考解与替代实现都通过、10 份反例全拒；预期 `REJECT_10; ACCEPT_2`。
- 实测结果：API 20/20（P95 读 24.1ms、写 159.1ms 量级，以 `run-logs/AC4-opposition.json` 为准），UI 8/8。

## 设计说明与取舍

- 单进程 Express + 进程内 Hub；outbox（`streamEvents`/`publishedEvents`）持久化在 MongoDB 中，重启后 SSE 的历史补发仍可读。
- 事务使用 MongoDB 单节点副本集（rs0）；`runTxn` 通过 `session.withTransaction` 在瞬态冲突时重试，重试回调会重新读取事件版本，因此并发失败会稳定落到 409。
- `POST /attempts` 的幂等查询先于状态/版本/锁定校验：定稿后或锁定后重放已成功的同一键仍返回 200 原记录，不产生写入。
- 审计写在同一事务内，不会出现「尝试变更了但无审计」或「有审计但尝试未变」的中间态被读到。

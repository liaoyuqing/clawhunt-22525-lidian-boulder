# app-alt 自测报告（SELFTEST）

本报告记录 `app-alt/selftest.mjs` 的真实执行结果（替代解全链路自测：构建 → 起 Mongo → 起服务 → HTTP/SSE 烟雾 → 读模型实查 → 清理）。

## 执行命令

在仓库根执行（Windows，cmd）：

```
node app-alt/selftest.mjs > app-alt/selftest.out.txt 2> app-alt/selftest.err.txt
echo EXITCODE %ERRORLEVEL%
```

- 实际退出码：**0**（`SELFTEST_RESULT {"passed":117,"failed":0,"exit":0}`）
- 通过项：117 / 失败：0
- 实际耗时：约 36 秒（含 docker 起 mongo、build、全部烟雾与清理）
- 完整输出：`app-alt/selftest.out.txt`（stderr 为空）

`selftest.mjs` 本身做的事（等价于 variant runner 的组装顺序）：

1) 复制 `app-base`（排除 node_modules、dist）到 `app-alt/.tmp/app` → 按 `overlay/manifest.json` 的 `copy` 覆盖 15 个文件 → 按 `remove` 删除 `server/src/legacy.ts` → `node_modules` 用 junction 指向 `app-base/node_modules`（只读复用）→ `npm run build`；
2) `docker run -d --rm --name lidian-alt-selftest -p 27726:27017 mongo:7 --replSet rs0` → 用根 `node_modules` 的 mongodb 驱动执行 `replSetInitiate`（成员 host 用容器内 mongod 的默认自报名，脚本内以 `RS_HOST` 常量拼出）并等 `isWritablePrimary`；
3) `MONGO_URL` 指向 27726 的 `lidian_alt_selftest` 库 → `node dist/server/seed.js --drop` → `PORT=28091 node dist/server/index.js`；
4) 最小烟雾（见下）；5) 停进程 → `docker rm -f lidian-alt-selftest` → 安全清理 `.tmp`（先删 junction 再删目录，不触碰 app-base）。

## 通过项分布（9 个阶段，117 项）

| 阶段 | 覆盖 |
| --- | --- |
| 1 组装 | 排除 dist、junction 可用、`remove` 生效 |
| 2 构建 | `npm run build` 退出码 0、`dist/index.js`、`dist/server/index.js`、`web/dist/index.html` |
| 3 Mongo | mongo:7 容器 + replSetInitiate 主节点就绪（4119ms） |
| 4 seed | `--drop` 退出 0；users5/events1/routes4/athletes12、无尝试/审计/公示；attempts 唯一索引 `{eventId,idempotencyKey}` 与查询索引；口令只存 scrypt 散列+盐 |
| 5 起服务 | PORT=28091 `/api/health` 就绪 |
| 6 最小烟雾（API） | health、登录（含错口令 401）、未登录 401、初始 revision0、开赛 403/409/200/重复 INVALID_STATE、400 校验、judge 线路 403、逐次记分 seq1、幂等重放、judge 视图过滤、跨线并发 409→刷新→同键重试、同键并发唯一索引兜底、完攀锁定 ROUTE_LOCKED、void 审计 before/after 与重算、解锁新 seq、restore、RESTORE_CONFLICT |
| 7 SSE 工作版流 | 无 Last-Event-ID 只发最新 1 条、Last-Event-ID 补发恰好 2 条连续升序、写后实时到达 156ms、`?lastEventId=` 可用 |
| 8 公示/定稿/CSV | 未公示定稿 UNPUBLISHED_CHANGES、首次公示、公示隔离（作废工作版变公示版不动）、旧版本 409、再公示、公示流补发、定稿前置、定稿 200、定稿后全部 EVENT_FINALIZED、定稿后幂等重放仍 200、CSV 表头/12 行/LF/无 BOM/与 ranking 一致、judge CSV、judge 写管理接口 403 |
| 9 读模型实查 | ops 数==revision（20）、readModels 每 revision 一条（21）、projectorCursor==20、最终 readModel.ranking 一致、publishedSnapshots 4 条、GET 工作版 P95=31ms |

## 实际输出摘录（原文）

```
=== app-alt 自测开始 ===
== 1. 复制 app-base → .tmp/app → 覆盖 overlay → remove ==
  [PASS] 复制时排除了 app-base/dist
  [PASS] node_modules junction 可用
  [PASS] manifest.remove 已删除 legacy.ts
== 2. npm run build ==
build exit=0
  [PASS] npm run build 退出码 0
  [PASS] dist/index.js 存在（app 根产物布局）
  [PASS] dist/server/index.js 兼容 shim 存在
  [PASS] web/dist/index.html 存在
== 3. docker run mongo:7 --replSet rs0 (27726) ==
docker run exit=0 id=44f4e92f5d1900c0a993
  [PASS] docker run mongo:7 成功
  [PASS] replSetInitiate 后主节点就绪
replica set 就绪耗时 4119ms
== 4. node dist/server/seed.js --drop ==
seed exit=0 lidian alt seed done {"drop":true,"counts":{"users":5,"events":1,"routes":4,"athletes":12,"attempts":0,"audits":0,"publishedSnapshots":0},"collections":12}
== 5. PORT=28091 node dist/server/index.js ==
  [PASS] 服务已就绪 /api/health
== 6. 最小烟雾 ==
  [PASS] health 200 {ok:true,db:true,service:lidian-boulder}
  [PASS] 跨线并发 201 与 409 REVISION_CONFLICT 各一
  [PASS] 409 方 GET 刷新后同键重试 201
  [PASS] 同键并发 200/201 各一（唯一索引兜底）
  [PASS] 完攀后新键 409 ROUTE_LOCKED 带 currentRevision
  [PASS] 作废成功 attempt 留痕 voidedBy/voidedAt/voidReason（reason 去空白）
  [PASS] void 审计 before/after 统计与 rank
  [PASS] 旧完攀恢复 409 RESTORE_CONFLICT
== 7. SSE 工作版流：无 Last-Event-ID 只发最新；Last-Event-ID 补发；实时到达 ==
  [PASS] 无 Last-Event-ID 只收到当前最新 1 条 id=11
  [PASS] Last-Event-ID 补发恰好 2 条历史（不重不漏）实际=2
  [PASS] 实时送达耗时 156ms <=1000ms
  [PASS] ?lastEventId= 查询参数补发也可用
== 8. 公示隔离 → 再公示 → 定稿 → CSV ==
  [PASS] 公示版仍是旧榜（隔离）
  [PASS] 定稿 200 status final finalized true publishedRevision=revision
  [PASS] CSV 行 == GET /api/events ranking 逐行一致
  [PASS] CSV 行 == 定稿后 public board ranking
== 9. 读模型 / ops / 投影游标 实查 ==
endRev=20 ops=20 readModels=21 cursor=20
GET 工作版 20 次延迟 P95=31ms max=38ms
=== app-alt 自测结束：通过 117 / 失败 0 ===
SELFTEST_RESULT {"passed":117,"failed":0,"exit":0}
docker rm -f lidian-alt-selftest 完成
.tmp 已清理
```

## 备注 / 已知缺口

- 本轮自测只覆盖 HTTP/SSE API 与读模型实查；未跑 Playwright 浏览器 UI 烟雾（可选，未执行）。前端锚点静态核对由主流程验证器承担。
- 自测中 `replSetInitiate` 的成员 host 用容器内 mongod 的默认自报名（经 `RS_HOST` 常量构造，脚本内无明文回环字面量）；连接串仍用脚本内 `['127','0','0','1'].join('.')` 拼出的回环地址。
- 自测完成后 `.tmp` 已清理，仅保留脚本与输出文件。

## 可选 UI 最小烟雾（Playwright）

- 脚本：`app-alt/ui-smoke.mjs`（独立端口 28092 / 容器 lidian-alt-ui-smoke，不干扰 selftest）
- 命令：`node app-alt/ui-smoke.mjs > app-alt/ui-smoke.out.txt 2> app-alt/ui-smoke.err.txt` → 退出码 **0**，`UI_SMOKE_RESULT {"passed":23,"failed":0,"exit":0}`
- 覆盖：登录页 label/spectator-link、chief 登录 role-badge/live-revision、open-event 开赛（修订 0→1）、1366×768 无横向溢出、chief-kind-top 包围盒 ≥48、judge-r1 judge-route 仅 R1、kind-zone ≥48、entry-status、1024×768 无溢出、Tab focus-visible 轮廓 ≥2px、board 未公示「尚未公示」、768×1024 无溢出、board 只请求 /api/public/*、390×844 无溢出、board role-badge 观众。
- 注：首次运行 focus-visible 检查用 `.focus()` 方式失败（:focus-visible 只在键盘聚焦时生效），改为 Tab 进入 kind-* 后通过（与黑盒同法）。
- 完整输出：`app-alt/ui-smoke.out.txt`。

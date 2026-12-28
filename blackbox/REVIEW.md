# REVIEW — 独立编写声明、自检与已知局限

订单：22525 · 角色：独立验证器作者（verifier-author）· 日期：2026-12-28

## 1. 独立编写声明

- 本目录（`blackbox/`）的全部内容由独立子代理 verifier-author 编写。
- 编写时**只**读取了 `dossier/` 下的 5 个文件（TASK.md、CONTRACT.md、TRAJECTORIES.md、
  ACCEPTANCE.md、SEED.md）与 `app-base/package.json`、`app-base/tsconfig*.json`（仅为确认工具链）。
- **未读** `app-ref/`、`app-alt/` 的源码，未读任何其他身份/订单目录；未访问任何平台/网络接口，
  未触碰 repo-queue，未执行 git push。写入范围仅 `blackbox/`。
- 验证器是黑盒：只通过 HTTP、SSE、浏览器页面与导出文件观察系统，不读实现源码、不直接查数据库。
- 全部文档使用中文；未包含敏感字符串，所有运行地址来自环境变量 `LIDIAN_BASE_URL`。

## 2. 对 CONTRACT 的解读（歧义按字面）

1. **judge 视图空集合**（§3.4）：judge 的 GET 工作版即便数据已存在也必须 `ranking=[]`、`audits=[]`
   且只含分配线路。已用 04 与 12b 两处断言（前后各一次）。
2. **审计的 `before.status` / `after.status`**（§3.5 的 `{ status, athlete: {...} }`）：
   按字面理解为「该尝试记录在动作前/后的 status」，即 `before.status="valid"`、`after.status="voided"`
   （restore 反之）。不把它当赛事 status。
3. **SSE 的 id 为整数 revision**（§4.1）：HTTP 里表现为十进制字符串；断言时按数值比较。
4. **`?token=` 查询参数**（§1）：SSE 与 CSV 都允许；我们的 SSE 用 `X-Session-Token` 请求头连接，
   CSV 两种方式都测（请求头 + `?token=`）。
5. **「同一 key 并发 5 次」**（§3.3 并发要求）：恰好 1 个 201（`deduplicated:false`）＋其余 200
   `deduplicated:true`；revision 只 +1，只留 1 条记录。
6. **「旧 revision 提交 → 409」**：取「刚失效的上一个 revision」（published/republish 前的值）
   提交验证 `REVISION_CONFLICT`，并确认 `error.currentRevision` 等于当前 revision。
7. **定稿后幂等重放**：§3.3 的处理顺序把「幂等查询」排在第 3 步、状态校验在第 4 步之前，
   所以定稿后用旧 key 重放仍应 200 `deduplicated:true`（18 的收尾断言按此字面）。
8. **开赛后再次开赛**：§3.2 说「仅 scheduled 可开赛，否则 409 INVALID_STATE」，已按此断言（05）。
9. **恢复后 voided** 字段**：§3.5 说「清空 voidedBy/voidedAt/voidReason」，断言这三个字段为空/缺省。
10. **`expectedRevision` 缺失**：§3.1 要求所有写请求必须携带，缺了按 400 `VALIDATION_ERROR` 断言（06）。
11. **同分排序的 athleteId 比较**：按字符串升序（A01 < A02 … < A12）理解。
12. **工作版 SSE 对 judge 也推全场**：§4.1 明确「对 chief 与 judge 都推送全场排名快照」，不测限制。

## 3. 自检清单（如实记录）

| 项目 | 结果 |
| --- | --- |
| `npx tsc -p blackbox/tsconfig.json --noEmit` | **通过**（exit 0，无输出） |
| esbuild 逐文件语法解析（--format=esm） | 5 个 ts 文件全部通过 |
| 敏感字符串扫描（凭据前缀、认证头字面、占位词、40 位十六进制串、字面回环地址） | 0 命中 |
| 引用路径 | 全部相对 `blackbox/`；运行地址均来自 `LIDIAN_BASE_URL` |
| 测试数量 | api.test.ts 20 个 test；ui.test.ts 8 个 test；共 28 个 |
| RUBRIC 条数 | 75 条是/否（`- [ ] R01...`） |
| 实跑验证（自检，用本地已构建的参考运行产物 + 全新种子库） | `api.test.ts`：20/20 通过（exit 0，duration ~13s）；`ui.test.ts`：8/8 通过（exit 0，duration ~40s，LIDIAN_CHROMIUM 指向本机 chromium-1260） |

typecheck 与语法检查是静态的；上面的实跑自检是在本机参考运行产物上做的，未读取任何实现源码。

> 说明：上表「实跑验证」只针对本地已构建的参考运行产物（.work/ref 的构建产物），没有读取 app-ref 源码；
> 该结果仅供自检参考，正式判定由 runner 在全新种子数据库上重跑。

## 4. 测试清单

### api.test.ts（node:test，串行、共享状态，按本顺序执行）

01 health 健康检查与初始工作版
02 登录失败：401 INVALID_CREDENTIALS 且不改变状态
03 未认证 401 与未知赛事 404
04 judge 读取隔离：只含分配线路，ranking=[]，audits=[]
05 开赛：开赛前写尝试 EVENT_NOT_OPEN；仅 chief；状态机与版本
06 新增尝试字段校验：非法枚举/缺字段 → 400 VALIDATION_ERROR 且无副作用
07 judge 记非分配线路 → 403 FORBIDDEN
08 计分与排名：三种 kind、top 计入 zones、attempts 口径、排序四层规则、12 行 rank 连续
09 完攀锁定：top 后任何 kind → 409 ROUTE_LOCKED；作废解锁后 seq 续增；RESTORE_CONFLICT 保持状态
10 幂等：同 key 重试 200 deduplicated=true 且版本不变；并发 5 次只产生 1 条
11 并发与版本：同 revision 两键并发只一成功；409 刷新后同 key 重试成功；过期写无副作用
12 仲裁作废与恢复：仅 chief、reason 校验、记录保留、统计重算、审计 before/after
12b judge 工作版视图在所有数据存在时仍隔离
13 公示隔离：未公示不泄露；publish 快照；void 只动工作版；旧 revision 409；重新公示
14 公示流：作废/恢复不产生事件；新公示推送；Last-Event-ID 补发不重不漏
15 工作版 SSE：无 Last-Event-ID 只收 1 条快照；带 N 补发 N+1..当前 不重不漏；新写入 ≤5s 到达
16 CSV：chief 与 judge 可取、?token= 可用、无令牌 401、格式与工作版 ranking 逐行一致
17 性能：预热后 20 次 GET 与 20 次新增尝试，P95 ≤1000ms 并输出 PERF 行
18 定稿：UNPUBLISHED_CHANGES → publish → finalize → 定稿后全部写接口 409 EVENT_FINALIZED
19 定稿后只读与 SSE 快照仍可读（收尾核对）

### ui.test.ts（playwright-core，四视口，串行共享则数据库）

U01 1366×768 登录页键盘可完成、role-badge/live-revision、open-event 开赛且无整页刷新
U02 1024×768 线路裁判 judge-r1：只看到 R1；到区→entry-status/live-region；≥48；焦点；完攀锁定；无溢出
U03 768×1024 竖屏线路裁判：同一流程（A04）、无横向溢出、≥48、焦点、锁定
U04 裁判长实时更新：judge-r2 经 API 记 A05 R2 到区后 chief 页 6 秒内 zones-A05 变 1（SSE）
U05 390×844 观众手机：未公示 not-published；公示后 public-row-A01 与 public-revision；只请求 /api/public/*
U06 离线待同步（judge-r2 页）：待同步 1 → 待同步 0 且 A11 R2 恰 1 条 miss
U07 键盘操作：裁判长快速记分区 Tab 聚焦 chief-kind-* 焦点可见，Enter 成功记分
U08 四视口横向溢出统一巡检（1366×768 / 1024×768 / 768×1024 / 390×844）

## 5. 已知局限

- API 文件严重依赖「从全新种子开始、用例按文件顺序串行」的 runner 约定；如果单独挑一个 test
  运行，前置状态不存在会失败（这是按任务说明的共享 DB 串行约定设计，README 已写）。
- ui.test.ts 也假定另一份全新种子（revision=0、scheduled）；它里面 U02 的 A03 R1 是首次点记
  （断言 第 1 次），U04 的 A05 R2 首次、U06 的 A11 R2 首次、U07 的 A06 R4 首次，互不干扰。
- 文案断言只取 CONTRACT 第 5 节明确列出的词（裁判长/线路裁判/未到区/到区/完攀/已完攀，已锁定/
  尚未公示/公示版）；契约允许「文案可微调但语义保持」，因此断言用 `includes` 的方式做语义匹配。
- 未做：服务重启后的持久化验证、撤销后的跨重启审计、Cookie 禁用验证、直接数据库索引检查；
  这些不在本验证器的黑盒观测范围（或需 runner 配合）。
- 性能阈值依赖运行机器；已用预热与 P95、且写路径用非锁定线路（A01 R2）避免误触 ROUTE_LOCKED。
- SSE 相关断言用「收到第 N 条即通过」的显式超时（5s）而非固定 sleep；只有「无事件」的判断用了
  700ms 的观察窗口（公示流不应推送），属合理等待。
- 全部断言失败信息带实际值（状态码/body 片段/ranking 文本）。

## 6. 集成期记录（题包作者，2026-12-28）

- 验证器 `blackbox/tests/*.ts` 的断言与 `blackbox/RUBRIC.md` 的判分口径**未被题包作者修改**。
- 一次 `npm run verify:all` 中，参考解 API 套件第 17 条（性能）在宿主机负载抖动下 P95 写为 1114.6ms 而失败（其余 19 条通过）；同一实现单独运行时写 P95 为 55–159ms。
- 为消除环境瞬时抖动，`tools/lib/runner.mjs` 增加重试：仅当 API 套件失败项**全部**是第 17 条（性能）时，重新种子并整文件重跑一次 `api.test.ts`；真正慢于阈值的实现两次都会失败，判定口径（P95 ≤1000ms）不变。日志会带 `PERF_RETRY` 标记。
- 集成时修复的 alt 实现缺陷：同键并发时的版本回查、裁判长快速记分状态写入与 409 同键重试；均为修实现以符合契约，未放宽验证器。

# blackbox — 砾点抱石月赛 黑盒验证器（订单 22525）

本目录是独立验证器，只通过 HTTP、SSE、浏览器页面与导出文件观察被测系统，
依据 `dossier/CONTRACT.md`（及 TASK / TRAJECTORIES / SEED / ACCEPTANCE）的字面契约断言。
不读实现源码，不直接访问数据库。

## 目录

```
blackbox/
  lib/http.ts           fetch 封装（X-Session-Token、JSON、错误解析）与 Node http SSE 读取器
  lib/model.ts          计分排名纯函数期望模型（与 CONTRACT §2 同口径）
  lib/browser.ts        Chromium 可执行文件探测（LIDIAN_CHROMIUM）与 playwright-core 启动
  tests/api.test.ts     黑盒 API / SSE / CSV / 性能 测试（node:test）
  tests/ui.test.ts      四视口浏览器交互与无障碍测试（playwright-core）
  tsconfig.json         noEmit、strict、NodeNext
  README.md / RUBRIC.md / REVIEW.md
```

## 环境要求

- Node 22（仓库根 `npm install` 已完成：tsx、typescript、playwright-core）
- 一个已按种子初始化的被测服务（每测试文件开始时由外部 runner 负责重新种子：
  event revision=0、status=scheduled、无任何尝试/审计/公示）。**不要**自行启动或重置数据库。
- 必填环境变量：`LIDIAN_BASE_URL`（含协议与端口，如 `http://<host>:<port>`；测试自行拼接路径）。
- 可选环境变量：`LIDIAN_CHROMIUM` —— Chromium 可执行文件全路径。

### Chromium 探测

`lib/browser.ts` 的顺序：

1. 环境变量 `LIDIAN_CHROMIUM`（若设置了但文件不存在会直接报错）；
2. Windows：`%LOCALAPPDATA%\ms-playwright\chromium-*\chrome-win\chrome.exe`（取版本号最大者；也试 `chrome-win64`）；
3. Linux：`~/.cache/ms-playwright/chromium-*/chrome-linux*/chrome`；
4. macOS：`~/Library/Caches/ms-playwright/chromium-*/chrome-mac*/Chromium.app/Contents/MacOS/Chromium`。

都找不到时给出清晰报错；可在联网机器执行 `npx playwright install chromium` 后重试，
或直接设置 `LIDIAN_CHROMIUM`。

## 运行

在仓库根（cwd 必须为仓库根）执行：

```text
npx tsx --test blackbox/tests/api.test.ts blackbox/tests/ui.test.ts
```

也可分开跑（各自需要一份全新种子）：`npx tsx --test blackbox/tests/api.test.ts`。

- 同一个测试文件内 node:test 顶层用例**串行**、共享同一服务与数据库；
  `api.test.ts` 内部按 revision 追踪推进状态，**不要打乱用例顺序**。
- `api.test.ts` 全程自带状态追踪（`rev` 变量），从不写死 revision 字面量（除初始 0）；
  期望排名由 `lib/model.ts` 的 `computeRanking(attempts)` 以及手工精确表双重对照。
- `ui.test.ts` 另起时由 runner 重新种子（revision=0、scheduled）。
- 时限：API 文件整体 < 90 秒；UI 文件整体 < 150 秒。所有等待都是显式轮询（`waitForFunction` / `waitForSelector`，
  超时 3–8 秒），不用长 sleep。

性能用例会在 stdout 打一行供 runner 解析：

```text
PERF p95_get_ms=<..> p95_write_ms=<..>
```

## 测试覆盖矩阵

### api.test.ts（20 个 test）

| 测试名 | 覆盖的契约条款 / 轨迹 |
| --- | --- |
| 01 health 健康检查与初始工作版 | CONTRACT §1 GET /api/health；§3.4 工作版结构；SEED 初始状态；五个账号登录 |
| 02 登录失败：401 INVALID_CREDENTIALS 且不改变状态 | §1 登录失败 |
| 03 未认证 401 与未知赛事 404 | §1 未认证 401 UNAUTHENTICATED；§3.4 404 NOT_FOUND；公共榜无需令牌 |
| 04 judge 读取隔离：只含分配线路，ranking=[]，audits=[] | §3.4 judge 视图 |
| 05 开赛：开赛前写尝试 EVENT_NOT_OPEN；仅 chief；状态机与版本 | §3.2 状态机；§3.1 revision；轨迹Ⅰ-1 |
| 06 新增尝试字段校验：非法枚举/缺字段 → 400 VALIDATION_ERROR | §3.3 第 1 步字段校验 |
| 07 judge 记非分配线路 → 403 FORBIDDEN | §1/§3.3 第 2 步角色线路校验 |
| 08 计分与排名：三种 kind、top 计入 zones、attempts 口径、排序四层规则 | §2 计分口径；轨迹Ⅰ-3/4 |
| 09 完攀锁定：top 后 409 ROUTE_LOCKED；作废解锁；seq 续增；RESTORE_CONFLICT | §3.3 第 6 步；§3.5 restore 冲突；轨迹Ⅰ-4、Ⅱ-4 |
| 10 幂等：同 key 顺序重试 200 deduplicated=true 且版本不变；并发 5 次只 1 条 | §3.3 第 3 步；§3.3 并发要求；轨迹Ⅱ-2 |
| 11 并发与版本：同 revision 两键并发只一成功；409 刷新后同 key 重试成功；过期写无副作用 | §3.1 expectedRevision；§3.3 并发要求；轨迹Ⅱ-1 |
| 12 仲裁作废与恢复：仅 chief、reason 校验、记录保留、统计重算、审计 before/after | §3.5 作废/恢复/审计；轨迹Ⅲ-1/2 |
| 12b judge 工作版视图在所有数据存在时仍隔离 | §3.4 judge 视图 |
| 13 公示隔离：未公示不泄露；publish 快照；void 只动工作版；旧 revision 409；重新公示 | §3.6 公示隔离；§3.1；轨迹Ⅲ-3/4 |
| 14 公示流：作废/恢复不产生事件；新公示推送；Last-Event-ID 补发 | §4.2 公示流 |
| 15 工作版 SSE：无 Last-Event-ID 只 1 条快照；带 N 补发不重不漏；实时到达 ≤5s | §4.1 工作版流；轨迹Ⅱ-5 |
| 16 CSV：chief/judge 可取、?token=、无令牌 401、格式与工作版 ranking 一致 | §3.7 export.csv 格式；轨迹Ⅲ-7 |
| 17 性能：预热后 20 次 GET 与 20 次新增尝试 P95 ≤1000ms；输出 PERF 行 | AC3 性能要求 |
| 18 定稿：UNPUBLISHED_CHANGES → publish → finalize → 定稿后全部 409 EVENT_FINALIZED | §3.7 定稿；§3.2；轨迹Ⅲ-5/6 |
| 19 定稿后只读与 SSE 快照仍可读（收尾核对） | §3.7 定稿后；§4.1 快照 |

### ui.test.ts（8 个 test）

| 测试名 | 覆盖的契约条款 / 轨迹 |
| --- | --- |
| U01 1366×768 登录页键盘可完成、role-badge/live-revision、open-event 开赛且无整页刷新 | §5 通用锚点；§5.1；轨迹Ⅰ-1 |
| U02 1024×768 线路裁判 judge-r1：只看到 R1；到区→entry-status/live-region；≥48；焦点；完攀锁定；无溢出 | §5 线路裁判锚点；触控/焦点/无溢出；轨迹Ⅰ-2/3/4 |
| U03 768×1024 竖屏线路裁判：同一流程（A04）、无横向溢出、≥48、焦点、锁定 | §5 四视口无溢出；轨迹Ⅰ-5 |
| U04 裁判长实时更新：judge-r2 经 API 记 A05 R2 到区后 chief 页 6 秒内 zones-A05 变 1（SSE） | §5.1 工作流连接；§4.1；轨迹Ⅰ-7 |
| U05 390×844 观众手机：未公示 not-published；公示后 public-row-A01 与 public-revision；只请求 /api/public/* | §3.6 观众榜；§5.1 观众只请求 /api/public/*；轨迹Ⅰ-6/7 |
| U06 离线待同步（judge-r2 页）：待同步 1 → 待同步 0 且 A11 R2 恰 1 条 miss | §5.1 离线队列；轨迹Ⅱ-6 |
| U07 键盘操作：裁判长快速记分区 Tab 聚焦 chief-kind-* 焦点可见，Enter 成功记分 | §5 键盘；轨迹Ⅰ-8 |
| U08 四视口横向溢出统一巡检（四视口） | §5 全视口 scrollWidth ≤ innerWidth |

## 约定与解释（详见 REVIEW.md）

- 所有写请求都从 `GET /api/events/lidian-2026-12` 读到的 `revision` 追踪，不写死 revision 字面量。
- `judge` 的 `GET` 视图 `ranking`/`audits` 为 `[]`（CONTRACT §3.4 原文）。
- SSE 的 `id` 为整数 revision 的字符串形式；`data` 为单行 JSON。
- `?token=` 查询参数用于 CSV 与 SSE 均可（契约 §1 允许）。

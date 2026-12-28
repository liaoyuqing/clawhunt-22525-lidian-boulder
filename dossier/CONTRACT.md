# 接口、计分与事件契约（CONTRACT）

本文件是黑盒验收的唯一接口依据。除明确说明外，所有接口同源（应用自身端口），JSON 请求/响应均为 `UTF-8`、`Content-Type: application/json`。

## 1. 角色、认证与通用约定

- 角色：`chief`（裁判长，全部线路）、`judge`（线路裁判，仅 `assignedRoutes` 内线路）。观众无需登录，只能访问 `/api/public/*` 与 `/board` 页面。
- 登录：`POST /api/login`，请求 `{ "username": string, "passphrase": string }`，成功 200：
  `{ "token": string, "user": { "username": string, "role": "chief"|"judge", "displayName": string, "assignedRoutes": string[] } }`。
  失败 401 `INVALID_CREDENTIALS`。令牌有效期至少 12 小时；服务端重启后已签发令牌仍可用（同一 `SESSION_SIGNING_KEY`）。
- 认证传递：API 请求头 `X-Session-Token: <token>`；SSE 与 CSV 下载因浏览器限制可用查询参数 `?token=<token>`（也接受请求头）。**不要**使用 Cookie 作为唯一认证。
- 未携带/无效令牌：401 `UNAUTHENTICATED`；角色或线路不允许：403 `FORBIDDEN`。
- 错误响应统一：HTTP 4xx/5xx + `{ "error": { "code": string, "message": string, ... } }`。`REVISION_CONFLICT` 额外带 `currentRevision`；`ROUTE_LOCKED` 带 `currentRevision`；`EVENT_FINALIZED` 带 `currentRevision`。
- 错误码：`VALIDATION_ERROR`(400)、`UNAUTHENTICATED`(401)、`INVALID_CREDENTIALS`(401)、`FORBIDDEN`(403)、`NOT_FOUND`(404)、`REVISION_CONFLICT`(409)、`ROUTE_LOCKED`(409)、`EVENT_NOT_OPEN`(409)、`EVENT_FINALIZED`(409)、`INVALID_STATE`(409)、`UNPUBLISHED_CHANGES`(409)、`RESTORE_CONFLICT`(409)。
- `GET /api/health`（公开）：200 `{ "ok": true, "db": true, "service": "lidian-boulder" }`，需实际探测 MongoDB。

## 2. 计分与排名（唯一口径）

一场月赛 `eventId = lidian-2026-12`；选手 `A01`–`A12`；线路 `R1`–`R4`。

- 一次「尝试」字段：`{ id, eventId, athleteId, routeId, kind, seq, status, idempotencyKey, recordedBy, recordedAt, voidedBy?, voidedAt?, voidReason? }`。
  - `kind ∈ { "miss", "zone", "top" }`，界面文案分别为「未到区」「到区」「完攀」。
  - `seq`：服务端按 `(athleteId, routeId)` 分配的尝试序号，从 1 开始，每次接受新尝试 +1；即使原尝试随后被作废也不复用。
  - `status ∈ { "valid", "voided" }`；作废不删除记录。
  - `id` 为新尝试生成的非空字符串（建议 UUID）；`recordedAt` 为 ISO 8601 时间；`recordedBy` 为用户名。
- 聚合只统计 `status === "valid"` 的尝试：
  - `tops` = 存在有效 `top` 的线路数；
  - `zones` = 存在有效 `zone` 或有效 `top` 的线路数（`top` 计入 `zones`）；
  - `attempts` = 全部线路有效尝试总数（含未到区、到区、完攀）。
- 排名条目：`{ rank, athleteId, tops, zones, attempts }`，固定返回全部 12 名选手。排序：`tops` 降序 → `zones` 降序 → `attempts` 升序 → `athleteId` 升序；`rank` 为 1..12 的连续整数。
- `GET /api/events/lidian-2026-12`（需登录）返回工作版全量状态（见 3.4）。`ranking` 必须由与 CSV、公示榜相同的纯函数计算。

## 3. 状态机、版本与接口

### 3.1 版本号 `revision`

- 每个改变业务状态的成功请求使 `revision` 恰好 +1（开赛、新增尝试、作废、恢复、公示、定稿）。幂等重放不改变版本。
- 除登录、只读接口外，所有写请求都必须携带 `expectedRevision`（整数 ≥0）；与当前 `revision` 不相等 → 409 `REVISION_CONFLICT`，响应带 `currentRevision`，且**不得产生任何写入**。
- 写请求字段 `idempotencyKey`：字符串，长度 8–80，仅 `[A-Za-z0-9_.:-]`，由客户端为每次「点击」生成；重试与离线补发必须复用同一个键。

### 3.2 赛事状态

`scheduled` →（开赛）→ `open` →（定稿）→ `final`。

- `POST /api/events/lidian-2026-12/open`，仅 chief，body `{ expectedRevision }`；仅 `scheduled` 可开赛，否则 409 `INVALID_STATE`；已定稿 409 `EVENT_FINALIZED`。成功 200 `{ revision, status: "open" }`。
- 计分、作废、恢复、公示只允许在 `open` 状态：`scheduled` → 409 `EVENT_NOT_OPEN`；`final` → 409 `EVENT_FINALIZED`（幂等重放除外，见 3.3）。
- 定稿后一切写请求（含再次定稿、开赛、公示）→ 409 `EVENT_FINALIZED`。

### 3.3 新增尝试

`POST /api/events/lidian-2026-12/attempts`，chief 或 judge（judge 只能记 `assignedRoutes` 内线路，否则 403 `FORBIDDEN`）。
body：`{ athleteId, routeId, kind, expectedRevision, idempotencyKey }`。

处理顺序（契约要求可观察）：
1. 校验字段与枚举；`athleteId` 必须在 A01–A12，`routeId` 必须在 R1–R4，否则 400 `VALIDATION_ERROR`。
2. 角色与线路权限校验。
3. 幂等查询：若同 `eventId` 下已存在相同 `idempotencyKey` 的尝试，立即 200 返回 `{ attempt: <原记录>, deduplicated: true, revision: <当前 revision>, ranking: <当前 ranking> }`，不新增记录、不改版本（即使赛事已定稿或该线路已锁定）。
4. 赛事状态校验（`scheduled`→409 `EVENT_NOT_OPEN`；`final`→409 `EVENT_FINALIZED`）。
5. `expectedRevision` 校验，失败 409 `REVISION_CONFLICT`。
6. 锁定校验：若 `(athleteId, routeId)` 已存在有效 `top`，任何 `kind` 都 409 `ROUTE_LOCKED`（带 `currentRevision`）。
7. 接受：`seq` = 该 `(athleteId, routeId)` 已有最大 `seq` + 1（含已作废记录，永不复用），写入 `status: "valid"`；`revision` +1。
8. 成功 201 `{ attempt, deduplicated: false, revision, ranking }`。

并发要求：
- 同一 `idempotencyKey` 并发多次（同端或两端、同标签页或两个标签页）：只产生 1 条尝试（唯一索引兜底），其余请求得到 200 `deduplicated: true` 且 version 不再变化。
- 同一 `expectedRevision` 下不同键并发写同一选手不同线路：至多一个成功，其余 409 `REVISION_CONFLICT`；409 方刷新拿到新 `revision` 后重试必须成功。最终两条线各有一条有效尝试，都被计入排名（不允许整表覆盖）。
- 客户端在 409 后可用同一 `idempotencyKey` 重试吗？**不可以**：该键若已成功会产生幂等重放；若上次 409 未写入则仍可用同一键。客户端在已成功（收到 200/201）后再次点击必须生成新键。

### 3.4 读取工作版

`GET /api/events/lidian-2026-12`，需登录。

- chief 响应 200：
  `{ event: { id, title, status, finalized, revision, publishedRevision, publishedAt }, athletes: [{ athleteId }], routes: [{ routeId, name, color }], revision, status, finalized, publishedRevision, ranking: [12 条], attempts: [全部，含作废，按 athleteId, routeId, seq 升序], audits: [按 at 升序全部审计] }`。
- judge 响应 200：同上结构，但 `routes` 只含被分配线路，`attempts` 只含被分配线路（含作废，按 athleteId, routeId, seq 升序），`ranking` 为 `[]`，`audits` 为 `[]`。
- 不存在赛事 404 `NOT_FOUND`。

### 3.5 作废与恢复（仲裁）

`POST /api/events/lidian-2026-12/attempts/:attemptId/void`，仅 chief（judge 403）。
body：`{ reason: string（去空白后 1–200 字符）, expectedRevision }`。
- 找不到尝试 404 `NOT_FOUND`；尝试已作废 409 `INVALID_STATE`；reason 为空/超长 400 `VALIDATION_ERROR`。
- 成功：尝试 `status` 置 `voided`，写 `voidedBy`、`voidedAt`、`voidReason`；`seq` 与记录保留；该选手 `tops/zones/attempts` 与 `rank` 按剩余有效尝试重算；`revision` +1；写一条审计。
- 200 `{ attempt, audit, revision, ranking }`。

`POST /api/events/lidian-2026-12/attempts/:attemptId/restore`，仅 chief。
body：`{ reason, expectedRevision }`。
- 尝试必须为 `voided`，否则 409 `INVALID_STATE`。
- 若尝试是 `top` 且该 `(athleteId, routeId)` 已有另一条有效 `top` → 409 `RESTORE_CONFLICT`（不恢复）。
- 成功：`status` 置 `valid`，清空 `voidedBy/voidedAt/voidReason`；重算；`revision` +1；写审计；200 `{ attempt, audit, revision, ranking }`。

审计条目字段：`{ id, eventId, attemptId, action: "void"|"restore", actor, at, reason, before: { status, athlete: { tops, zones, attempts, rank } }, after: { status, athlete: { tops, zones, attempts, rank } } }`。`before` 是该选手在本动作前的统计与名次，`after` 是动作后；`actor` 为用户名；`at` 为 ISO 时间。审计与尝试变更必须原子提交（同一事务或等价机制，不出现有尝试变更无审计、或有审计无变更的中间态可见）。

### 3.6 公示与观众榜

`POST /api/events/lidian-2026-12/publish`，仅 chief，body `{ expectedRevision }`。仅 `open` 状态可公示。
- 成功：`revision` +1，以**该新 revision 对应的**工作版排名生成不可变公示快照，`publishedRevision = 新 revision`；200 `{ revision, publishedRevision, publishedAt, ranking }`。
- 公示只推进快照；此后的作废/恢复只改工作版与 `revision`，不改 `publishedRevision` 与已公示内容，直到再次公示。

观众读取：`GET /api/public/events/lidian-2026-12/board`（公开，无需令牌）
- 尚未公示：200 `{ published: false, event: { id, title }, ranking: [] }`（不得泄露工作版排名、尝试、审计或任何选手成绩）。
- 已公示：200 `{ published: true, event: { id, title }, revision, publishedRevision, publishedAt, finalized, ranking }`；其中 `ranking`、`publishedRevision`、`publishedAt`、`finalized` 全部来自最近一次公示/定稿快照，与工作版后续改动无关。
- 未公示前若工作版已有点记，观众榜仍必须是 `published:false`。

### 3.7 定稿与 CSV

`POST /api/events/lidian-2026-12/finalize`，仅 chief，body `{ expectedRevision }`。
- 仅 `open` 状态；若尚未公示，或最近公示的 `publishedRevision` 不等于当前 `revision`（存在未公示改动）→ 409 `UNPUBLISHED_CHANGES`。
- 成功：`revision` +1，`status` 置 `final`，`finalized: true`，`publishedRevision = 新 revision`，公示快照更新为该 revision（排名内容与定稿前一致）；200 `{ revision, status: "final", finalized: true, publishedRevision, ranking }`。
- 定稿后一切写请求 409 `EVENT_FINALIZED`。

`GET /api/events/lidian-2026-12/export.csv`（chief 或 judge；浏览器可用 `?token=`）：
- 200，`Content-Type: text/csv; charset=utf-8`，`Content-Disposition: attachment; filename="lidian-2026-12.csv"`。
- 内容：表头 `rank,athleteId,tops,zones,attempts`，随后按排名顺序 12 行，LF 换行，文件以 LF 结尾，无 BOM。
- 行内容必须与同一时刻 `GET /api/events/lidian-2026-12` 的 `ranking` 逐行一致；定稿后也必须与观众榜 `ranking` 一致。

## 4. SSE 推送与断线续传

### 4.1 工作版流（需令牌）

`GET /api/events/lidian-2026-12/stream?token=<token>`（或 `X-Session-Token` 头），`Content-Type: text/event-stream`。
- 事件名固定 `ranking`，`id` 为整数 `revision`，`data` 为单行 JSON：`{ eventId, revision, status, finalized, publishedRevision, publishedAt, ranking }`。
- 连接建立后先发一行 `retry: 1000`。
- 请求带 `Last-Event-ID: N`（或 `?lastEventId=N`）：按 `revision` 升序补发所有 `revision > N` 的历史事件（每个 revision 恰好一条，不重不漏），随后持续推送新事件。历史事件必须包含该 revision 对应的完整 `ranking` 与状态（不得只发增量摘要）。
- 无 `Last-Event-ID`：只发当前最新 revision 的一条快照，随后推送新事件（不得回放全部历史）。
- 写请求成功后，新版本的 `ranking` 事件必须送达所有已连接的工作版流（允许短暂异步，≤1 秒）。
- judge 连接工作版流：只允许看到与 3.4 judge 视图一致的数据？**不**——工作版流对 chief 与 judge 都推送全场排名快照（榜单本身是公开可公示信息）；接受此约定。

### 4.2 公示流（公开）

`GET /api/public/events/lidian-2026-12/stream`（无需令牌）。
- 事件名固定 `published`，`id` 为整数 `publishedRevision`，`data` 为与 4.1 相同结构但只含公示快照的 JSON：`{ eventId, published: true, revision: <publishedRevision>, publishedRevision, publishedAt, finalized, ranking }`。
- 每次公示或定稿产生新的 `publishedRevision` 时推送一次；作废/恢复不产生任何公示流事件，也不改变已公示内容。
- 带 `Last-Event-ID: N` 或 `?lastEventId=N`：按 `publishedRevision` 升序补发 `> N` 的公示事件；无则只发当前最新公示快照（若尚无公示则不发事件，保持连接）。

### 4.3 客户端续传要求

- 前端使用 `EventSource`；浏览器自动重连带 `Last-Event-ID`。手动实现重连时也必须带上次收到的版本号。
- 客户端按 `revision` 去重：已处理过的版本忽略；版本跳号时调用 `GET /api/events/:id` 重新对齐。

## 5. 前端界面契约与测试锚点

同一前端工程构建为静态资源由 Express 托管。页面路径：`/` 为登录入口（含跳转 `/board` 的观众链接）；`/board` 为观众手机榜（无需登录）。登录成功后按 `user.role` 自动进入裁判长或线路裁判视图；令牌保存在 `sessionStorage`。

模板中必须包含以下 `data-testid` 锚点（浏览器验收依赖；文案可微调但需保持语义）：

| 区域 | 锚点 | 说明 |
| --- | --- | --- |
| 通用 | `login-username` / `login-passphrase` / `login-submit` / `login-error` | 登录表单输入、提交、错误提示；输入框有可见 `<label>`（用户名 / 口令） |
| 通用 | `role-badge` | 当前角色文案：裁判长 / 线路裁判 / 观众 |
| 通用 | `live-revision` | 文本含当前版本，如 `修订 5`（观众端为 `公示版 5`） |
| 通用 | `live-region` | `aria-live="polite"` 的读屏播报区（`role="status"`），成功、冲突重试、错误、名次更新都要写入文本 |
| 通用 | `connection-status` | `在线` / `重连中` / `离线待同步` 之一 |
| 裁判长 | `open-event` | 开赛按钮（赛事未开赛时可见/可用） |
| 裁判长 | `ranking-table`、`ranking-row-<athleteId>`、`rank-<athleteId>`、`tops-<athleteId>`、`zones-<athleteId>`、`attempts-<athleteId>` | 工作版实时名次表与各单元格（数字为纯文本） |
| 裁判长 | `chief-route` / `chief-athlete` / `chief-kind-miss` / `chief-kind-zone` / `chief-kind-top` / `chief-entry-status` | 裁判长快速记分：线路下拉、选手下拉、三个按钮、最近一次结果文本 |
| 裁判长 | `attempt-list`、`attempt-row`（带 `data-attempt-id`、`data-athlete-id`、`data-route-id`、`data-seq`、`data-status`）、`attempt-action` | 尝试列表与行内「作废/恢复」按钮 |
| 裁判长 | `arb-reason`、`arb-confirm`、`arb-cancel` | 选中尝试后的理由输入、确认、取消（未选中时可不存在） |
| 裁判长 | `publish-button` / `finalize-button` / `export-csv` | 公示、定稿、CSV 下载链接 |
| 线路裁判 | `judge-route` / `judge-athlete` | 线路下拉（只含分配线路）与选手下拉 |
| 线路裁判 | `kind-miss` / `kind-zone` / `kind-top` | 三个逐次点记按钮，文案「未到区」「到区」「完攀」，尺寸 ≥48×48 像素，带动态 `aria-label` |
| 线路裁判 | `entry-status` | 最近一次点记结果，如 `已记录 A03 R1 到区（第 2 次尝试）` |
| 线路裁判 | `route-locked` | 当前选手该线路存在有效完攀时显示 `已完攀，已锁定`，且三个点记按钮 `disabled` |
| 线路裁判 | `pending-count` | 离线/重试中的待同步点击数量，文本含 `待同步 N` |
| 线路裁判 | `route-attempts` | 分配线路的尝试列表（按选手、序号；含作废状态文本） |
| 观众 | `spectator-board` / `public-ranking` / `public-row-<athleteId>`（含 `public-rank-<athleteId>`、`public-tops-<athleteId>`、`public-zones-<athleteId>`、`public-attempts-<athleteId>`） | 公示榜容器、表格与各行单元格 |
| 观众 | `not-published` | 尚未公示时的文本「尚未公示」（已公示后不出现） |
| 观众 | `public-revision` | 已公示版本，如 `公示版 3`；未公示时可为空或 `尚未公示` |

交互与无障碍要求：

- 触控目标（`kind-*`、`chief-kind-*`、`attempt-action`、`arb-confirm`、`publish-button`、`finalize-button` 等按钮）渲染后的包围盒宽高均 ≥48 CSS 像素（观众端无操作按钮）。
- 所有交互控件为原生可聚焦元素（`<button>`、`<select>`、`<input>`、`<a href>`）；`:focus-visible` 有明显轮廓（`outline` 非 `none`、宽度 ≥2px）。
- 仅键盘可完成：登录 → 开赛 → 选线路/选手 → 点记 → 公示；Enter/Space 触发按钮。
- `.kind` 等状态不能只靠颜色区分：按钮带文字，尝试列表含「已作废/有效」文字，状态区有文字。
- 在 1366×768、1024×768、768×1024、390×844 视口下：`document.documentElement.scrollWidth <= window.innerWidth`（整页无横向滚动/溢出）。
- 页面不得依赖外部 CDN、字体或脚本；所有资源由本应用提供。

### 5.1 客户端行为要求（可被浏览器测试观察）

- 线路裁判每次点击生成新 `idempotencyKey`，请求带当前 `revision`。成功（200/201）后用响应中的 `ranking`/revision 或工作流推送更新界面，并写入 `entry-status` 与 `live-region`。
- 点击后遇到 409 `REVISION_CONFLICT`：自动用 `GET /api/events/:id` 刷新 `revision` 与锁定状态，然后用**同一个** `idempotencyKey` 重试一次；`live-region` 出现冲突/刷新提示；用户不需要手动刷新页面。
- 点击后网络失败（浏览器离线）：点击进入本地待同步队列（持久化到 `localStorage`，刷新页面仍保留），`pending-count` 显示数量；恢复在线后自动按原顺序用原 `idempotencyKey` 重发；全部成功后队列清空、`pending-count` 回到 0。
- 裁判长/线路裁判的工作流连接断开后自动重连（`EventSource` 自动重连或手动带 `Last-Event-ID`）；`connection-status` 从 `重连中` 回到 `在线`；断线期间错过的名字/名次变化在重连后补齐显示。
- 观众页面只请求 `/api/public/events/:id/board` 与 `/api/public/events/:id/stream`（不得请求工作版接口）。
- 登录页 `/` 上有 `data-testid="spectator-link"` 的链接指向 `/board`，文案「观众榜」。

## 6. 对实现方式的约束

- 服务端：Node 22、TypeScript、Express、MongoDB（单节点副本集）。不得把业务状态只放内存；重启后版本、尝试、审计、公示快照均需持久。
- 两套正确实现都必须满足本契约；验证器只看接口与页面，不读源码。
- 不得硬编码种子成绩或预置排名来通过页面断言；所有数字来自数据库中的尝试记录（种子初始为空）。

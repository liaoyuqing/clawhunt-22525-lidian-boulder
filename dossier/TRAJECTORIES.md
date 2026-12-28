# 三段现场轨迹（TRAJECTORIES）

轨迹是验收叙事的脚本：每条给出入口、操作与可观察预期，黑盒验证器按此覆盖；具体 HTTP/SSE/页面细节以 `CONTRACT.md` 为准。

## 轨迹Ⅰ · 三块屏各司其职

1. 裁判长在 1366×768 桌面打开 `/`，用 `chief` 登录，看到 `role-badge=裁判长`；初始赛事 `scheduled`，点 `open-event` 开赛（revision 0→1）。
2. 线路裁判 `judge-r1` 在平板 1024×768 打开 `/` 登录，只看到分配线路 R1；`judge-route` 仅有 R1。
3. 线路裁判选 `A01`、线路 `R1`，依次点「未到区」「到区」：两次都成功，`entry-status` 分别显示第 1、2 次尝试；`live-region` 同步播报；两次点击产生两条有效尝试，`attempts` 聚合为 2。
4. 再点「完攀」：成功，`route-locked` 出现「已完攀，已锁定」，三个点记按钮禁用；此时 `A01` 在 R1：`tops=1, zones=1, attempts=3`，名次第 1。再次强行提交新键到 R1 → 409 `ROUTE_LOCKED`。
5. 切到 768×1024 竖屏：布局自适应，无横向溢出，按钮包围盒仍 ≥48×48。
6. 观众在 390×844 打开 `/board`：尚未公示时显示「尚未公示」，看不到任何工作版数据；`/board` 不请求工作版接口。
7. 裁判长在桌面点 `publish-button`（需要当前 expectedRevision）→ 观众手机无需刷新，经公示流收到新公示版，出现排名表：A01 第 1（完攀 1、到区 1、尝试 3），其余 0/0/0 按编号紧随；`public-revision` 显示公示版号；页面无横向溢出。
8. 全键盘：裁判长 Tab 聚焦「完攀」按钮可见轮廓，按 Enter 触发成功；尝试列表与按钮不只靠颜色区分（有「未到区/到区/完攀/已作废/有效」文字）。

## 轨迹Ⅱ · 再让现场分数不打架

1. 同一位选手 `A05` 被 R2、R3 两条线同时点记（两位线路裁判各自用当前 revision 提交「到区」）：至多一笔 200/201，另一笔 409 `REVISION_CONFLICT`；409 方 `GET` 刷新拿到新 revision 后重试同一键成功。最终 A05 在 R2、R3 各有一条有效「到区」，`zones=2, attempts=2`，没有任何整表覆盖。
2. 同一键重试：`judge-r2` 用 `idempotencyKey=K` 提交「未到区」成功；网络重试再次提交同一 `K`（即使 revision 已前进）→ 200 `deduplicated:true`，返回原尝试，版本不变；两个标签页同时提交同一 `K` → 只产生 1 条尝试，`seq` 只 +1。
3. 服务端序号：`(A05,R2)` 依次记录的尝试 `seq=1,2,3,...`；作废其中一条后再记，新尝试 `seq` 继续递增，不复用。
4. 完攀后拒记：完攀有效后任何新键 → 409 `ROUTE_LOCKED`；作废该完攀后线路解锁，可再记并得到更大的 `seq`。
5. SSE 续传：工作流客户端记录最后 `id` 为 `N`，断开；期间发生 K 次改动（每次 revision +1）；重连带 `Last-Event-ID: N` → 先收到恰好 K 条历史事件（revision 连续、每条含完整 ranking），随后新改动实时到达；不丢失也不重复；无 `Last-Event-ID` 的新连接只收到当前最新一条。
6. 离线续传：线路裁判页面离线时点「到区」→ 点击进入本地待同步队列，`pending-count` 显示 1；恢复在线 → 自动用原 `idempotencyKey` 重发成功，`pending-count` 回到 0，只产生 1 条尝试。

## 轨迹Ⅲ · 最后让改判可解释

1. 裁判长在尝试列表选择 `A05` 在 R2 的一条「到区」尝试，点 `attempt-action`（作废），填写理由「误触，未完成到区动作」并确认：尝试仍在列表中且标记「已作废」，`voidedBy=chief`、`voidedAt`、`voidReason` 可查；A05 的 `zones` 从 2 降到 1、名次按剩余有效记录重算，其他选手只按排序顺延；审计新增一条 `action=void`，含操作者、时间、原因、`before/after` 的尝试状态与该选手 `tops/zones/attempts/rank`。
2. 恢复：裁判长对同一条已作废尝试点恢复并填写理由 → 尝试回到 `valid`，聚合恢复；审计再增一条 `action=restore`。若误作废的是完攀且该线路期间已产生新的有效完攀 → 恢复返回 409 `RESTORE_CONFLICT`，原状态保持。
3. 工作版与公示版隔离：轨迹Ⅰ已公示。执行一次作废后，裁判长桌面工作版 `ranking` 立即变化（revision +1）；手机观众榜仍是旧公示版（`publishedRevision` 与排名不变）；此时用旧 revision 提交新尝试或公示 → 409 `REVISION_CONFLICT`。
4. 裁判长重新公示：观众榜更新为新排名与新 `publishedRevision`（revision 再次 +1）；之后任何旧版本号提交 → 409。
5. 定稿前置：若工作版有未公示改动（`publishedRevision != revision`），点定稿 → 409 `UNPUBLISHED_CHANGES`。先公示再定稿：200，`status=final`、`finalized=true`、`publishedRevision=revision`。
6. 定稿后：新增尝试（新键）、作废、恢复、公示、再次定稿、开赛全部 409 `EVENT_FINALIZED`；已定稿的公示榜仍可读；CSV 行与观众榜/工作版 `ranking` 逐行一致。
7. CSV 同源：任一时刻 `GET /export.csv` 的表头与 12 行数据 == 同时刻 `GET /api/events/:id` 的 `ranking`；定稿后也 == 观众榜 `ranking`。
8. 角色边界：`judge` 尝试作废/恢复/公示/定稿/开赛/导出 CSV 之外的写接口 → 403 `FORBIDDEN`；无令牌访问工作版接口 → 401；观众端无任何写入口。

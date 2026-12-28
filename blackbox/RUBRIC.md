# blackbox RUBRIC — 是/否 判定清单（订单 22525）

每条为一个可判定的「是/否」陈述；括号内为该条的对应测试名或命令（测试名取 `blackbox/tests/api.test.ts` / `blackbox/tests/ui.test.ts` 的 `test(...)` 前缀）。
逐条按「是 = 通过 / 否 = 失败」记录；所有条目都为「是」时黑盒验收通过。

## 功能与计分（CONTRACT §1–§3）

- [ ] R01 服务健康检查返回 200 且 `{ok:true, db:true, service:"lidian-boulder"}`（01）
- [ ] R02 种子初始 `GET /api/events/lidian-2026-12` 的 revision=0、status=scheduled、finalized=false、publishedRevision=null、attempts=[]、audits=[]（01）
- [ ] R03 种子五个测试账号（chief、judge-r1..r4）都能用 SEED 口令登录并返回 role/username/displayName/assignedRoutes（01）
- [ ] R04 错误口令或不存在用户登录返回 401 INVALID_CREDENTIALS，且不改变任何状态（02）
- [ ] R05 无令牌访问工作版 / 写接口 / CSV 均返回 401 UNAUTHENTICATED（03）
- [ ] R06 访问不存在赛事返回 404 NOT_FOUND（03）
- [ ] R07 judge 的 GET 工作版只含其 assignedRoutes 的线路，attempts 只含这些线路，ranking=[]、audits=[]（04、12b）
- [ ] R08 开赛前新增尝试返回 409 EVENT_NOT_OPEN，且不产生任何写入（05）
- [ ] R09 judge 不能开赛（403 FORBIDDEN）；chief 用正确 expectedRevision 开赛后 revision 0→1、status=open（05）
- [ ] R10 已 open 后再次开赛返回 409 INVALID_STATE（05）
- [ ] R11 新增尝试字段非法（athleteId/routeId 越界、kind 非法、缺 idempotencyKey、key 过短/非法字符、缺 expectedRevision）返回 400 VALIDATION_ERROR（06）
- [ ] R12 judge 记非分配线路返回 403 FORBIDDEN，且 revision/尝试数不变（07）
- [ ] R13 计分口径：tops=有有效 top 的线路数，zones=有有效 zone 或 top 的线路数（top 计入 zones），attempts=全部线路有效尝试总数（08）
- [ ] R14 排名排序四层：tops 降序 → zones 降序 → attempts 升序 → athleteId 升序，同分按编号（08）
- [ ] R15 ranking 固定返回 12 名选手、rank 为 1..12 连续整数、无缺行（08）
- [ ] R16 每条 attempt 的 seq 在 (athleteId,routeId) 内从 1 起单调递增，新尝试带非空 id、合法 recordedAt/recordedBy、status=valid（08）
- [ ] R17 每次成功写请求使 revision 恰好 +1（开赛、新增尝试、作废、恢复、公示、定稿）（05、08、12、13、18）
- [ ] R18 完攀（有效 top）后该 (athlete,route) 任何 kind 的新键尝试返回 409 ROUTE_LOCKED 并带 currentRevision（09）
- [ ] R19 作废该 top 后线路解锁；后续新尝试 seq 继续递增、不复用（09）
- [ ] R20 若已存在另一条有效 top，restore 旧 top 返回 409 RESTORE_CONFLICT 且原状态保持（09）
- [ ] R21 同一 idempotencyKey 顺序重试返回 200 deduplicated=true、原 attempt 原样、revision 与记录数不变（10）
- [ ] R22 同 key 重试即使 expectedRevision 已过期也按幂等规则 200（10）
- [ ] R23 同一 idempotencyKey 并发 5 次只产生 1 条尝试（唯一索引兜底），其余 200 deduplicated=true，revision 只 +1（10）
- [ ] R24 同 expectedRevision 下两个不同 key 并发写同一选手两条不同线路：恰一个 201，其余 409 REVISION_CONFLICT 带 currentRevision（11）
- [ ] R25 409 方刷新 revision 后用同一 key 重试成功，最终两条线路都计入排名（无整表覆盖）（11）
- [ ] R26 过期 expectedRevision 的单次写返回 409 且无副作用（revision、尝试数、审计数、排名不变）（11）
- [ ] R27 作废尝试必须是 chief；judge 作废/恢复/公示/定稿/开赛均 403 FORBIDDEN（05、12）
- [ ] R28 void 的 reason 去空白后为空或超长 200 字符返回 400 VALIDATION_ERROR（12）
- [ ] R29 作废后原记录仍在且 status=voided，voidedBy/voidedAt/voidReason 正确、seq 保留（12）
- [ ] R30 作废后该选手 tops/zones/attempts 与 rank 按剩余有效记录重算，其他选手的统计不变（12）
- [ ] R31 审计含 actor/at/reason 与 before/after 的 status 与 athlete 四项统计（tops/zones/attempts/rank）（12）
- [ ] R32 restore 恢复有效、清空 voided* 字段并写 action=restore 的审计（12）
- [ ] R33 作废一条普通 zone 尝试后恢复成功并回到原排名（12）
- [ ] R34 对已 voided 尝试重复 void 或对 valid 尝试 restore 返回 409 INVALID_STATE（09、12）
- [ ] R35 未公示时 public board 为 published:false 且 ranking=[]，不泄露任何工作版数据（13）
- [ ] R36 publish 后 public board 的 publishedRevision 与 ranking 与当时工作版一致（13）
- [ ] R37 publish 后 void 使工作版 revision+1 且排名变，但 public board 的 publishedRevision 与 ranking 不变（13）
- [ ] R38 旧 revision 提交新增尝试或 publish 返回 409 REVISION_CONFLICT，无写入（13）
- [ ] R39 重新 publish 后 public board 更新，且 publishedRevision 等于新 revision（13）
- [ ] R40 有未公示改动时 finalize 返回 409 UNPUBLISHED_CHANGES（13、18）
- [ ] R41 先 publish 再 finalize 返回 200，status=final、finalized=true、publishedRevision=revision（18）
- [ ] R42 定稿后新键记分/作废/恢复/publish/finalize/open 全部 409 EVENT_FINALIZED（18）
- [ ] R43 定稿后 public board 的 finalized=true，ranking 与工作版一致（18）
- [ ] R44 定稿后幂等重放仍 200 deduplicated=true（3.3 第 3 步先于状态校验）（18）
- [ ] R45 CSV 表头 `rank,athleteId,tops,zones,attempts`、12 行、LF、末尾 LF、无 BOM、Content-Type text/csv; charset=utf-8（16）
- [ ] R46 CSV 行与同一时刻 GET 工作版 ranking 逐行一致（16、18）
- [ ] R47 CSV 定稿后与 public board 的 ranking 一致（18）
- [ ] R48 CSV 可由 chief 与 judge 取；?token= 查询参数亦可；无令牌 401（16）
- [ ] R49 CSV Content-Disposition 为 attachment; filename="lidian-2026-12.csv"（16）
- [ ] R50 工作版 SSE 无 Last-Event-ID 新连接只收到 1 条当前快照（id=当前 revision）（15）
- [ ] R51 带 Last-Event-ID=N 的连接按 revision 升序补发 N+1..当前 每条一次，不重不漏，每条含完整 ranking（15）
- [ ] R52 工作版 SSE 连接期间一次新写入在 ≤5s 内实时到达（15）
- [ ] R53 SSE 首行 retry: 1000；Content-Type 为 text/event-stream；data 为单行 JSON（14、15）
- [ ] R54 公示流只在新公示/定稿时产生事件；作废/恢复不产生（14）
- [ ] R55 公示流带 Last-Event-ID 按 publishedRevision 补发、无 ID 只发最新快照（14）
- [ ] R56 工作版 SSE 的 data 含 eventId/revision/status/finalized/publishedRevision/publishedAt/ranking 七个字段（15）
- [ ] R57 性能：预热后 20 次 GET 工作版与 20 次新增尝试，P95 ≤1000ms，并输出 `PERF p95_get_ms=.. p95_write_ms=..` 行（17）
- [ ] R58 四视口（1366×768、1024×768、768×1024、390×844）无横向溢出 scrollWidth ≤ innerWidth（U01–U08）
- [ ] R59 1366×768 登录页可纯键盘 Tab/Enter 登录 chief，role-badge 显示裁判长、live-revision 显示修订数（U01）
- [ ] R60 点 open-event 后 live-revision 变化，且页面内 window 标记仍在（无整页刷新）（U01）
- [ ] R61 1024×768 与 768×1024 线路裁判只看到分配线路（judge-route 只含 R1），三按钮文案为 未到区/到区/完攀（U02、U03）
- [ ] R62 点「到区」后 entry-status 含 A03 R1 到区 与 第 1 次，live-region（aria-live=polite、role=status）文本变化（U02）
- [ ] R63 kind-* 三按钮包围盒宽高 ≥48 CSS 像素（U02、U03）
- [ ] R64 focus 后 computed outlineStyle != none 且 outlineWidth ≥2px（U02、U03、U07）
- [ ] R65 完攀后 route-locked 出现（已完攀，已锁定）且三按钮 disabled（U02、U03）
- [ ] R66 裁判长页已打开时，judge-r2 用 API 记 A05 R2 到区后，chief 页不刷新 6 秒内 zones-A05 变 1（U04）
- [ ] R67 390×844 未公示时 /board 显示 not-published 且无排名行（U05）
- [ ] R68 公示后观众页不刷新 6 秒内出现 public-row-A01 等行与 public-revision，12 行齐全（U05）
- [ ] R69 观众页只请求 /api/public/*（监听 request，无 /api/events 请求）（U05）
- [ ] R70 离线点「未到区」→ pending-count 含 待同步 1；恢复在线 8 秒内回 待同步 0，A11 R2 新增恰好 1 条 miss（U06）
- [ ] R71 裁判长快速记分区 Tab 聚焦 chief-kind-* 焦点可见，按 Enter 成功记分（chief-entry-status 更新）（U07）
- [ ] R72 触控目标与控件：所有交互控件为原生可聚焦元素；不靠颜色区分状态（按钮带文字、尝试列表含 已作废/有效）（U02、U07）
- [ ] R73 所有测试只通过 HTTP/SSE/浏览器观察，不读源码，不使用硬编码回环地址（运行地址来自 LIDIAN_BASE_URL）（全部）
- [ ] R74 typecheck 通过：`npx tsc -p blackbox/tsconfig.json --noEmit` 无输出且退出码 0（命令）
- [ ] R75 API 测试整体 < 90 秒；UI 测试整体 < 150 秒（运行计时）

## 使用方式

- 逐条运行 `npx tsx --test blackbox/tests/api.test.ts blackbox/tests/ui.test.ts`，把提交结果按测试名映射到上表。
- 任何一条为「否」即判不通过：黑盒验证器不采信实现方自述，只认可复现观察。
- 条目前缀 R 编号仅供引用，评审表可按需重排。

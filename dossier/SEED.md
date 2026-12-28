# 固定种子数据（SEED）

种子只含合成数据；`app-base/server/src/seed-data.ts` 是唯一数据源，参考解与替代解复用同一文件。

## 赛事

| 字段 | 值 |
| --- | --- |
| `id` | `lidian-2026-12` |
| `title` | 砾点抱石月赛 · 十二月场 |
| `status`（初始） | `scheduled` |
| `revision`（初始） | `0` |
| `publishedRevision` | `null` |
| `finalized` | `false` |

## 线路（4 条）

| routeId | 名称 | 颜色词（仅文案） |
| --- | --- | --- |
| R1 | 起砾线 | 青 |
| R2 | 折光面 | 黄 |
| R3 | 悬臂梁 | 橙 |
| R4 | 压轴角 | 紫 |

## 选手（12 名，仅编号）

`A01 A02 A03 A04 A05 A06 A07 A08 A09 A10 A11 A12`，无姓名、无头像、无任何个人信息。

## 测试账号（本地合成，仅用于题包）

| 用户名 | 口令 | 角色 | 分配线路 |
| --- | --- | --- | --- |
| `chief` | `lidian-chief-2026` | chief（裁判长） | 全部 R1–R4 |
| `judge-r1` | `lidian-judge-2026` | judge（线路裁判） | R1 |
| `judge-r2` | `lidian-judge-2026` | judge | R2 |
| `judge-r3` | `lidian-judge-2026` | judge | R3 |
| `judge-r4` | `lidian-judge-2026` | judge | R4 |

口令在库中仅存 `scrypt` 派生值与随机盐（`passHash`、`salt` 字段），不存明文；登录请求字段名为 `passphrase`。这些口令是本地合成测试值，不属于真实凭据。

## 索引（参考解与替代解都需要的业务索引）

- `attempts`: 唯一索引 `{eventId:1, idempotencyKey:1}`；查询索引 `{eventId:1, athleteId:1, routeId:1, seq:1}`。
- `counters`: `_id` 为 `${eventId}:${athleteId}:${routeId}`，字段 `seq`。
- `users`: 唯一索引 `{username:1}`。
- `streamEvents`: 唯一索引 `{eventId:1, revision:1}`。
- `publishedEvents`: 唯一索引 `{eventId:1, publishedRevision:1}`。
- `audits`: 索引 `{eventId:1, at:1}`。

## 旧版（app-base）评分表

旧版把每位选手在每条线上的结果存成整表：`scores[athleteId][routeId] = { result: '' | 'zone' | 'top', tries: number }`；保存用 `PUT` 整份覆盖（无版本校验）。旧版种子初始所有格为 `result: ''`, `tries: 0`，开赛后由裁判长整表保存。

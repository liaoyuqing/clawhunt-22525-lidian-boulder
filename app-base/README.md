# app-base · 旧版记分册（v0，初始 workspace）

这是题目的起点：一个裁判长在宽屏笔记本上单人使用的抱石月赛记分册。**只作为旧版 workspace，不包含新版任何答案。**

## 旧版保留的能力

- 登录（裁判长 `chief`、线路裁判 `judge-r1`–`judge-r4`，合成口令见 `dossier/SEED.md`）；
- 开赛；
- **整表录入与整份覆盖保存**：`PUT /api/events/lidian-2026-12/scores` 一次提交整张 `scores[athleteId][routeId] = { result, tries }`，后写覆盖前写，**没有** `expectedRevision`、没有逐次尝试、没有角色/线路限制；
- 排名：完攀数降序 → 到区数降序 → 尝试数升序 → 编号升序；
- CSV 导出：`rank,athleteId,tops,zones,attempts`；
- 宽屏桌面 UI（`web/src/styles.css` 固定 `min-width: 1100px`，窄屏横向溢出）。

## 旧版的已知缺陷（正是新版要解决的）

1. 只有宽屏桌面，没有平板/手机布局；
2. 无实时推送（无 SSE）；
3. 评分整份覆盖保存：同一选手多条线路无法并发逐次落点，后提交者覆盖先提交者；
4. 没有服务端尝试序号、完攀锁定、幂等键、版本冲突 409；
5. 没有仲裁（作废/恢复不删记录、审计）与工作版/公示版隔离、定稿禁改；
6. 登录角色的线路分配未在旧版保存接口生效（judge 也能整表覆盖）。

## 目录

```text
app-base/
  package.json            # build=tsc -p tsconfig.server.json && vite build；start=node dist/index.js；seed=node dist/seed.js
  tsconfig.server.json    # rootDir=server/src、outDir=dist → 产物 dist/index.js、dist/seed.js、dist/legacy.js …
  tsconfig.web.json
  vite.config.ts          # root=web、outDir=web/dist
  server/src/index.ts     # Express 入口：连接 MongoDB（缺省或空库自动种子），托管 web/dist
  server/src/legacy.ts    # 旧版服务端：登录/开赛/整表保存/排名/CSV + scrypt 口令校验 + HMAC 令牌
  server/src/seed.ts      # 种子命令：node dist/seed.js --drop
  server/src/seed-data.ts # 唯一数据源（旧版/参考解/替代实现共用）
  web/src/main.tsx        # Preact 宽屏旧版 UI
  web/src/styles.css      # 固定 min-width: 1100px
```

## 单独运行（不依赖根脚本）

需先安装依赖并构建，需要 MongoDB（单节点副本集即可；推荐用仓库根 `docker-compose.yml` 的 `mongo:7`）：

```text
npm install
npm run build
npm run seed -- --drop
npm start                 # 需通过环境变量 MONGO_URL 指定副本集连接（形如 mongodb://<主机>:<端口>/<库>?replicaSet=rs0&directConnection=true）
```

`PORT` 缺省为 28080；`SESSION_SIGNING_KEY` 可用环境变量覆盖（缺省为本机合成值）。在仓库根可直接运行 `npm run dev:base`（自动构建、种子、启动并注入 `MONGO_URL`），或 `npm run smoke:legacy` 跑旧版冒烟。

## 旧版 API（供对照，非新版契约）

| 方法 | 路径 | 说明 |
| --- | --- | --- |
| GET | `/api/health` | `{ ok, db, service: "lidian-boulder-legacy" }` |
| POST | `/api/login` | `{ username, passphrase }` → `{ token, user }` |
| GET | `/api/events/:id` | 需令牌；返回赛事、routes、athletes 与整表 `table` |
| POST | `/api/events/:id/open` | 需令牌；`scheduled` → `open`，revision +1 |
| PUT | `/api/events/:id/scores` | 需令牌；请求体 `{ scores: 整表 }`，整份覆盖，无版本校验 |
| GET | `/api/events/:id/ranking` | 需令牌；`{ ranking }` |
| GET | `/api/events/:id/export.csv` | 需令牌（或 `?token=`） |

新版契约（逐次尝试、版本、SSE、仲裁、公示、定稿等）见 `dossier/CONTRACT.md`；参考解见 `app-ref/`。

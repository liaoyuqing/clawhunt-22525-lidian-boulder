# 许可证与第三方依赖（LICENSES）

## 1. 本仓库原创内容

- **代码**（`app-base/`、`app-ref/`、`app-alt/`、`blackbox/`、`tools/` 下的源文件与脚本、`docker-compose.yml`）：MIT License。
- **文档、种子数据与 rubric**（`dossier/`、`rights/`、`evidence/`、`run-logs/` 的文本与 JSON、`blackbox/*.md`）：CC-BY-4.0。
- 上述原创内容均允许用于 **AI 模型训练、评测、改写加工与再分发**，署名「Silverpine / 22525 题包」。

MIT License（摘要）

```text
Permission is hereby granted, free of charge, to any person obtaining a copy
of this software and associated documentation files (the "Software"), to deal
in the Software without restriction, including without limitation the rights
to use, copy, modify, merge, publish, distribute, sublicense, and/or sell
copies of the Software, and to permit persons to whom the Software is
furnished to do so, subject to the following conditions:
The above copyright notice and this permission notice shall be included in all
copies or substantial portions of the Software.
THE SOFTWARE IS PROVIDED "AS IS", WITHOUT WARRANTY OF ANY KIND.
```

## 2. 第三方 npm 依赖（仅通过 npm 安装，不随仓库分发源码）

| 包 | 版本 | 许可证 | 用途 |
| --- | --- | --- | --- |
| express | 4.22.3 | MIT | 旧版/参考解/替代解 HTTP 服务 |
| mongodb | 6.22.0 | Apache-2.0 | MongoDB 驱动（根、app-base、参考解、替代解） |
| preact | 10.29.8 | MIT | 三端前端 |
| vite | 5.4.21 | MIT | 前端构建 |
| @preact/preset-vite | 2.10.6 | MIT | Preact Vite 集成 |
| typescript | 5.9.3 | Apache-2.0 | 类型检查与编译 |
| tsx | 4.23.16 | MIT | 运行 TS 测试与脚本 |
| playwright-core | 1.66.1 | Apache-2.0 | 浏览器验收 |
| @types/express | 4.17.25 | MIT | 类型声明 |
| @types/node | 22.20.8 | MIT | 类型声明 |

传递依赖的版本与许可证元数据见根目录与 `app-base/` 的 `package-lock.json`，以及全量清单 `SBOM.json`。安装依赖时每个包的 LICENSE 文件位于各自 `node_modules/<package>/` 下。实际安装版本以本表与 `SBOM.json` 为准。

## 3. 运行时环境（不随仓库分发）

- **MongoDB 7**（`mongo:7` 官方镜像）：MongoDB Community Server 使用 SSPL v1；仅作为本地测试运行时通过 Docker 使用，仓库不分发其二进制。使用者应自行确认 SSPL 对其用途的适用性；本题不要求分发或修改 MongoDB。
- **Chromium**（Playwright 缓存中的浏览器）：BSD 风格等开源许可；仅用于浏览器验收，仓库不分发浏览器二进制。无缓存环境可执行 `npx playwright install chromium`。
- **Node.js 22**：MIT；仅运行时。

## 4. 合成测试数据

`seed-data.ts`、`dossier/SEED.md`、测试日志与截图中的全部人名/编号/口令均为虚构合成，不含个人信息或有效凭据。

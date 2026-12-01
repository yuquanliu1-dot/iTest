# iTest

**把回归测试，交给一个可控的 Agent。**

> [English](README.md) · 中文文档

AI-first 测试管理平台：用一句话管理用例、环境与计划。基于 [pi](https://github.com/badlogic/pi-mono) agent 框架的空间助手把「需求 → 用例 → 实测验证 → 固化 → 计划执行 → 归因」串成对话式工作流；同时保留传统页面（用例/计划/报告）供人工精修。

## 先读这篇文章

录制脚本一改就废，意图驱动又慢又飘，AI Coding 之后回归只能盲跑。这篇文章讲清了整套设计思路：意图驱动与机械指令双引擎，用例随版本自愈，版本变更按影响面自动筛选用例。

**[开源自动化回归测试，交给一个可靠的 Agent](https://mp.weixin.qq.com/s/kgM6LAq_zphtbBPu956v_w)**（微信公众号「失控之境」）—— 2026-10-20

## 界面截图

**AI 助手** —— 一句话说清需求，助手自己探查环境、把对象暂存等你确认，并说明它能做什么。

![AI 助手](docs/screenshots/assistant.png)

**用例编辑** —— 每个步骤都标着类型（`AGENT` / 机械），未固化的步骤就地标红，一眼看出哪些还没在真实浏览器里跑通。

![用例编辑](docs/screenshots/case-edit.png)

**计划执行（实时）** —— 浏览器实时执行并带实时画面，timeline 逐条记录用例的结论与失败归因。

![计划执行（实时）](docs/screenshots/plan-run-live.png)

## 为什么是 iTest

回归自动化通常卡在这三道坎，iTest 对每个坎都给出了工程上的解：

| 行业痛点 | iTest 的回答 |
|---|---|
| 录制脚本，一改就废——脚本绑定页面结构与定位符，一次版本变更大批用例集体失效 | AI 在真实浏览器里实测你的需求，每条步骤都带着执行证明落库（零验收重跑） |
| 意图驱动测试，慢且不可控——每一步都靠模型推理，速度与 token 成本双高，换个上下文行为就变 | 双模式回放：AI 只负责探索与验证，可机械回放的步骤固化后走 playwright-core 高速精准执行；机械步骤失败才按分类器降级 AI 临场兜底 |
| AI Coding 提速，覆盖却跟不上——提交频率成倍增长，测试资产更新仍靠人肉 | 需求 → 用例设计方法论内置在助手 system prompt（`reqDesign.ts`：正常流/边界/非法输入/状态流转/权限等维度逐一表态），repo 沙箱工具（`repo_read`/`repo_grep`/`static_locator`）让用例锚定真实源码，变更点不再靠人肉评估 |

## 产品特性

- **双模式回放**：AI 驱动（`aiTask`）与机械脚本（compiled DSL）双引擎，兼顾覆盖能力与运行效率
- **AI Native 工作台**：AI 助手贯穿用例生成、调试、执行与归因全流程，自然语言直达执行
- **数据驱动测试**：数据集（`/p/:projectId/datasets`）与用例参数绑定，一行数据一条场景
- **用例随版本自愈**：实测即验收：步骤在生成时即被真实执行证明；页面结构变化时 `step_locator_cache` 自愈重编
- **覆盖设计内建**：需求进来先做覆盖设计（功能/异常/边界/安全/UIUX 逐维度表态，`reqDesign.ts` + `packages/shared/coverage.ts`），不臆造预期值
- **目标全部收进环境**：一个环境可容纳任意数量的 web / 数据库 / SSH / 移动端 / 桌面端对象，每类至多勾选一个默认；用例按名字（web）或 label（移动端/桌面端/数据库/SSH）绑定目标，执行时在用例绑定的环境里解析——N 个前端、N 个后端、N 台桌面机、N 台设备共存，不需要拆项目
- **探索式测试会话**：给 Agent 一份章程 + 一个视角即可开测；单视角或并行视角矩阵（通用测试员 / 新手 / 高级用户 / 无障碍 / 安全）在真实浏览器里自由探索，发现（findings）带证据截图入账本，确认后可直接升格为草稿用例
- **跨服务、跨用例取数**：步骤可捕获运行时值（`saveAs` / `{{var}}`），同一计划执行中后续用例可直接读取；每个命名 web 服务自动注入 `{{web_<name>}}` origin 变量，一条用例即可驱动多个服务，无需硬编码主机
- **Web / 桌面端 / 移动端全覆盖**：Web 走 playwright-core，Electron 桌面应用经带令牌的 CDP 中继，iOS/Android 走 agent-device SDK，同一套平台管理

## 架构

Turborepo monorepo：

- `apps/api`：Node 22 + Express 5 + Drizzle + PostgreSQL + Redis（执行队列 worker + 计划调度器）
- `apps/web`：React 19 + Vite + Tailwind v4 + assistant-ui（端口 5173）
- `apps/recorder`：Chrome Manifest V3 扩展（Web 用例录制）
- `apps/api/src/pi`：空间助手后端 —— pi AgentSession、空间工具集（暂存/验证/固化/技能/MCP）、SSE 事件流；探索运行器与视角矩阵（`apps/api/src/pi/exploration`）
- `apps/api/src/execute`：执行引擎 —— playwright-core（Web）/ 桌面中继 CDP（Electron）/ agent-device SDK（移动端）/ SSH `runCommand`、AI 兜底降级、失败归因
- `packages/shared`：步骤 DSL + Zod schema + 回放工具
- `packages/ui`：设计令牌（`tokens.css`）+ 工具类

## 端口

| 服务 | 端口 |
|---|---|
| Web | 127.0.0.1:5173 |
| API | 127.0.0.1:54321 |
| PostgreSQL | 127.0.0.1:5432（容器 `itest-pg`） |
| Redis | 127.0.0.1:6379（容器 `itest-redis`） |

## 启动

```bash
cp .env.example .env   # 至少改 AUTH_JWT_SECRET / RECORDER_TOKEN_SECRET
pnpm install
pnpm dev   # docker compose 起 PG/Redis → drizzle migrate → turbo 并行起 web + api
```

访问 http://localhost:5173。种子账号 `admin/admin123`（首登强制改密）。

前提：本机装有 Docker（PG/Redis）与 Node 22 + pnpm 9。

## 核心流程

四步跑通回归：**接入需求 → 生成用例 → 执行验证 → 查看报告**。需求进来，报告出去，中间交给 iTest。

1. `/settings` 配置 LLM provider（mock / openai / anthropic / google，model 留空用 provider 默认）
2. `/` 项目 → 版本空间（`/p/:projectId/v/:versionId/…`）：AI 助手 / 用例 / 执行计划 / 执行历史 / 工作台
3. **AI 助手**：一句话建用例 → AI 检索同类用例 + 实测系统（`observe` 语义树/探针）→ `collect_case_steps` 编译 → 暂存面板保存；实测画面实时可看（`browser_live`）
4. 传统路径：用例详情「录制补充」（Chrome 扩展）、「AI 补充步骤」、「执行」；步骤可编辑、复制粘贴、撤销、失败重编
5. `/p/.../plans` 计划编排（关联用例 + 环境 + 定时调度）→ 执行历史含逐步截图与失败归因

## 环境与目标

环境（项目 → 环境）是所有渠道目标的唯一配置处；同一类型可有多个对象共存，每个对象带 label，每类至多一个勾选「默认」：

| 渠道 | 对象 payload | 用例绑定（引用键） |
|---|---|---|
| Web | scheme / host / port + 可选 `name`、账号密码 / loginUrl | `webServiceRef` = 对象 `name`；空 = 环境默认 |
| 数据库 | 连接配置 | `sql` 步骤 `dbRef`；空 = 默认 db 对象 |
| SSH | host / port / user + 密码或私钥 | `runCommand` 步骤 `sshRef` |
| 桌面端（Electron） | host / port + token | `desktopServiceRef` = 对象 label |
| 移动端（iOS / Android） | os / deviceRef + 可选远程端点与 token | `mobileServiceRef` = 对象 label（外加 `appRef.bundleId`） |

- 例：2 个前端 + 2 个后端 = 4 个 web 对象；5 台桌面机、3 台手机不过是同一环境里的更多行。设备只能经由用例绑定的环境访问——label 是引用键，具体机器/udid 存在对象 payload 里。
- 执行时的环境解析链：计划组环境 → 用例默认环境 → 版本环境 → 项目默认环境。
- 未指定设备 ref 时使用环境里勾选的默认对象；默认对象不完整时直接报错，不会静默换一台机器。
- `httpRequest` 步骤没有按步的 web 引用：写绝对 URL，或用任意命名 web 服务自动注入的 `{{web_<name>}}` origin 变量。

## 探索式测试

`/p/.../explorations` 用一份**章程**加一个或多个**视角**开启会话（`packages/shared/exploration.ts`：通用测试员、新手、高级用户、无障碍、安全）。选 ≥2 个视角即对同一章程启动并行视角矩阵，归入同一矩阵 id。

- Agent 自行浏览、探测与判定；发现（findings）带证据截图入账本并做「开发问题 vs 缺陷」归因，确认项可直接升格为草稿用例。
- 轮次预算与墙钟可配（软预算：超限优雅收尾，已发现内容全部保留）；会话过程实时落库，可在线观看。
- 可选的代码范围会把运行器指向一个仓库检出，供只读参考。

## 空间助手（pi）

- **作用域**：线程按版本空间隔离（`workspacePath ≡ versionId`），左栏 ThreadList 支持切换/改名/删除/收缩。
- **工具集**（`apps/api/src/pi/space/tools/`）：inspect_page / announce_plan / manage_cases / manage_scenarios / manage_environments / manage_plans / http_probe / sql_probe / collect_case_steps / manage_skill / manage_mcp / query_history 等；另有桌面实测通道 `attach_desktop` 与 repo 沙箱工具 `repo_ls` / `repo_read` / `repo_grep` / `static_locator` / `repo_run`（`apps/api/src/repo.ts`）。
- **技能（skills）**：内容存磁盘目录树（容器 `skills/` 卷，DB 只留元数据），支持导入/编辑/脚本执行；发布前跑 `export-skills-to-disk.mjs` 导出。
- **推荐追问**：每轮回答落定后按线程转写生成 3 条追问建议。
- **图片附件**：composer 截图直接进对话（模型 `input` 须声明 `image`，网关别名模型漏声明会静默剥图）。
- **会话持久化**：AgentSession 是进程内存态（`SessionManager.inMemory()`）——重启 api 后历史线程列表为空属预期，DB 只存线程元数据与暂存对象。

## 用例执行（真实浏览器）

执行走 playwright-core 驱动本机 chromium（headless），逐步截图存到 `apps/api/screenshots/<reportId>/`。
chromium 二进制 **不会** 随 `pnpm install` 下载，需要本机已存在：

- `npx playwright install chromium`（缓存 `~/Library/Caches/ms-playwright` / `~/.cache/ms-playwright`）；或
- 设置 `CHROMIUM_PATH` 指向系统 chromium。

机械步骤失败时按分类器判定可降级 AI 临场执行（`aiTask`），降级结果回写报告；无浏览器时回退 mock 路径并在报告标注。

## Chrome 扩展加载

先 `pnpm --filter @itest/recorder build` 编译 modules/，再加载扩展：

1. 打开 `chrome://extensions/`
2. 开启「开发者模式」
3. 「加载已解压的扩展程序」 → 选择 `apps/recorder/` 目录

跨机器时把 `RECORDER_PUBLIC_WS_URL` 指向 API 端口（`ws://<host>:54321/recorder`）；ws 明文 + token 走 query，勿暴露公网。

## 移动端测试

支持 **iOS Simulator** 与 **Android Emulator**，基于 [agent-device](https://github.com/callstack/agent-device) SDK（`apps/api/src/execute/mobileEngine.ts`）。

- 移动端/桌面端设备对象都放在测试环境里（项目 → 环境）；用例按 label 绑定（`mobileServiceRef` / `desktopServiceRef`），执行时在绑定的环境里解析。
- 用例 `platform='mobile'` 后执行自动路由 MobileEngine；报告 header 显示设备 pill。
- 移动端设备对象可指向**远程设备机**（另一台机器上的 agent-device proxy）——见 [docs/remote-device-machine.md](docs/remote-device-machine.md)；或保持本地模式，由 api 主机直接驱动模拟器——见 [docs/local-mobile-emulator.md](docs/local-mobile-emulator.md)。
- 手动验证：`node apps/api/probe-mobile.mjs`（`DRY_RUN=1` 仅打印请求序列）。
- 边界：暂不支持真机 / 云设备 / 屏幕录制。

## 桌面端测试（Electron）

通过一个小中继驱动另一台机器上已在运行的 Electron 应用：

- 在桌面机上把中继跑在应用旁边（`infra/desktop-node/relay.mjs`；同一份文件也由 web 应用在 `/relay.mjs` 提供，字节一致性有测试锁定），配置应用的 CDP 端口、中继端口与 bearer token。
- 在环境里添加**桌面端对象**（host / port / token）。用例 `platform='desktop'` 后按 label 绑定，经 CDP 直接附着应用已打开的窗口回放（`apps/api/src/execute/desktopEngine.ts`）；登录准备、storageState、窗口策略都是 Web 专属语义。
- 助手可在对话中把实测通道附着到桌面端对象（`attach_desktop`），随后照常使用 inspect / observe 工具操作应用窗口。
- 边界：Electron CDP 没有浏览器上下文管理（以 `noDefaults` 连接）；窗口最小化或隐藏会停止合成，截图需要窗口可见；只选取并驱动一个应用窗口。

## 测试与质量

```bash
pnpm verify  # lint + typecheck + test（web + api）
```

后端测试需要 Docker（vitest globalSetup 起一个共享 PG 容器，每个测试文件在容器内拿到自己的独立数据库）；apps/api 已固化 `TESTCONTAINERS_RYUK_DISABLED=true`。

## 部署

`infra/docker/`：`api.Dockerfile` / `web.Dockerfile`（nginx 反代 + WS 直通）/ `release.sh` + `deploy.sh`（镜像打包 → 远端加载 → 容器滚动 → smoke）。prod 迁移随 api 容器启动 `drizzle-kit push` 自动应用，无独立 migrate 步骤。skills 卷每次部署前自动 tar 备份。

## 已知边界

- 助手线程会话为内存态：api 重启后旧线程只剩元数据（列表按 `messageCount>0` 过滤后为空）
- 后台线程不流式：rail 的运行指示只对当前打开线程真实
- 上传文件：单个 ≤ 50MB，按 sha256 跨用例复用；多文件/拖拽不支持
- 密码加密：AES-256-GCM，密钥来自 `ENCRYPTION_KEY`（base64 32 字节），丢失即不可恢复
- 组件识别仅覆盖 AntD / Element / iView；多标签页录制只接管派生 tab
- 生产环境必须更换 `AUTH_JWT_SECRET` / `RECORDER_TOKEN_SECRET`，并配置 `ENCRYPTION_KEY`

## 贡献

欢迎通过 PR 贡献。`main` 分支受保护：合并前需要 **至少 1 个 approving review**，且所有对话需被解决。请先开 issue 讨论较大改动，避免白做。

- 提交前跑 `pnpm verify`（lint + typecheck + test）——后端测试需要 Docker（vitest globalSetup 起一个共享 PG 容器）
- 不要提交任何密钥/凭据：本地配置走 `.env`（参考 `.env.example`），`infra/docker/deploy.d/` 与 `infra/docker/.env.production` 已被 gitignore

## 许可证

本项目采用 [Apache License 2.0](LICENSE)。

`apps/api/scripts/skill-creator-content/` 是 Anthropic 官方 `skill-creator` 技能的逐字节拷贝，遵循其自带的 Apache-2.0 `LICENSE.txt`（该文件保留未改动），详情见 [NOTICE](NOTICE)。

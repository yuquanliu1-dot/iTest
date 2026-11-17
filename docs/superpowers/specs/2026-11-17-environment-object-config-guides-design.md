# 环境对象配置引导优化（桌面端 + 移动端）设计稿

日期：2026-11-17 · 状态：已批准（mockup 两轮评审通过，含修订：环境卡片不加虚线引导）
Mockup：`/tmp/itest-desktop-config-mockup.html`（评审用临时文件，不进仓库）

## 1. 背景与目标

桌面端 / 移动端对象并入环境后（a7753dd8 批次），配置表单只有字段 + 一行 help，接入方的
真实操作流程（在另一台机器上启动中继 / 代理）完全不可见，全部藏在 `infra/desktop-node/README.md`
和 `docs/remote-device-machine.md` 两个 runbook 里。用户不知道：

- 桌面端：要先在被测机启动带调试端口的应用，再启动 relay.mjs；host 必须填 IP；9444 是中继端口不是应用的 9333。
- 移动端：远程模式要在设备机装 agent-device（版本必须与平台一致）、启动 proxy；本地/远程两种模式语义；app 须预装。

目标：把 runbook 的接入步骤内嵌到添加/编辑弹窗，配以「令牌生成 → 命令即就绪」的智能辅助，
失败时把原始错误翻译成「下一步做什么」。**不动数据模型、不动绑定/执行链路。**

## 2. 决策记录

| 决策 | 内容 |
| --- | --- |
| 视觉方案 | B 表单引导 + 智能辅助（用户选定，mockup 两轮评审通过） |
| 环境卡片 | **不加**任何虚线引导行（用户明确否决）；仅修 emptyObjects 文案枚举（补移动端/桌面端） |
| 桌面端令牌流向 | 平台 [生成] → 填进中继命令 → 用户整条复制到桌面机执行 |
| 移动端令牌流向 | 同为平台 [生成] → 填进 proxy 命令（runbook 支持 `--daemon-auth-token` 固定 token，比"代理随机生成再抄回"少一次搬运） |
| 成功提示 | 文案保持现状（`连接成功 · N 个窗口`），不加提示行 |
| 指引折叠状态 | 不持久化，每次打开默认展开 |
| 失败提示面 | 弹窗内左下角探测 → 行内结果（沿用 testDb/testSsh 模式）；对象行探测 → toast（提示拼进消息文本，showToast 只有单消息位） |

## 3. 桌面端弹窗（objectType === 'desktop'）

### 3.1 接入指引块（弹窗顶部，可收起）

标题「接入指引 · 3 步」+ 副标题「第 1、2 步在要被测的桌面机上执行」。内容与命令来自
`infra/desktop-node/relay.mjs` / README，已实证的链路：

1. **启动被测应用，开启调试端口**（why：平台要连它才能操作界面）
   命令：`./myapp --remote-debugging-port=9333 --remote-allow-origins=*` + [复制]
   说明行：myapp 换成实际可执行文件；9333 是调试端口，下两处保持一致即可。
2. **生成访问令牌，并启动中继**（why：中继负责把平台的指令转发给应用）
   - 访问令牌 input + [生成]（frontend `crypto.getRandomValues` 24 字节 hex = 48 字符，对齐 `openssl rand -hex 24`）
   - 命令块：`RELAY_TOKEN=<令牌> RELAY_PORT=<端口字段值|9444> CDP_PORT=9333 node relay.mjs` + [复制]
     - 令牌未生成时显示占位 `<先生成令牌>`（斜体灰）
     - **RELAY_PORT 实时跟随「中继端口」字段**（空则回 9444）
   - [下载 relay.mjs] + 说明：中继脚本由平台提供，放到桌面机任意目录即可
3. **回本表单填「桌面主机」和「中继端口」→ 保存 → 点左下角「探测窗口」验证**

折叠钮（收起/展开）只切换三个 step 的显隐，无持久化。

### 3.2 编辑态特例

令牌永不回显。编辑态令牌留空 = 保留已存密文；此时命令块令牌仍是 `<先生成令牌>` 占位，
额外 hint：留空保留原令牌，如需完整命令请重新生成（保存后会替换原令牌）。

### 3.3 表单字段 hint（新增两条，放字段下方）

- 桌面主机：⚠ 必须填桌面机的局域网 IP，不能填域名（应用调试端口只认 IP）
- 中继端口：ⓘ 中继的监听端口（默认 9444）——不是被测应用的调试端口 9333

原 `desktopHelp` 一行保留在表单尾。

### 3.4 下载 relay.mjs（静态资源）

- `apps/web/public/relay.mjs`：`infra/desktop-node/relay.mjs` 的字节级拷贝，进 git
- 漂移闸：web 侧 vitest 断言两文件内容相等（防止只改一份）
- 按钮 = `<a href="/relay.mjs" download>` 套 btn-mini 样式（nginx 直接服务，无需鉴权——脚本本身无凭据，token 是运行时环境变量）

### 3.5 弹窗级探测（未保存可测）

新增路由 **`POST /api/environments/probe-desktop`**，镜像 test-db/test-ssh 的表单值探测模式：

- Body：`{ objectId?, host: string, port: int 1..65535, token? }`（zod 校验，同 TestDbBody 风格）
- 令牌解析：表单 token 优先；空且带 objectId → 复用路由文件里现成的 `storedSecret()` 回退（解密失败 → ok:false 带原因）；都没有 → 不带 Authorization 头探测
- **不检查 enabled**（连通性测试语义；已存对象的行内探测保持原有 enabled 闸）
- 响应沿用既有约定：HTTP 200 + `{ ok, windows, error? }`
- objectId 给出时校验其 objectType 必须是 desktop（否则 400 invalid_object_type）——镜像既有对象级探测的类型闸，防止拿移动端对象的令牌去探测桌面主机

service 层重构：`probeEnvironmentObject` 里「connectOverCDP → 列窗口」核心抽成
`probeDesktopRelay(host, port, token?)`，两个入口共用；原函数保留行查找 / 类型闸 / enabled 闸 /
密文损坏重抛 `invalid_object_secret` 的语义不变。

## 4. 移动端弹窗（objectType === 'mobile'）

### 4.1 远程设备机接入指引块（同样式）

标题「远程设备机接入指引 · 3 步」+ 副标题「都在设备机（跑模拟器的那台机器）上操作」。
内容来自 `docs/remote-device-machine.md`：

1. **安装 agent-device，版本必须与平台一致**（why：版本不齐会报 rpcProtocolVersion）
   命令：`npm i -g agent-device@0.21.23` + [复制]
   需求行**跟随「系统」字段联动**：iOS → 「macOS + Xcode，再执行 agent-device prepare ios-runner」；
   Android → 「装 Android SDK，并先启动一个模拟器（adb 在 PATH 上）」
   版本号写进 i18n，**漂移闸**：web 测试读 `apps/api/node_modules/agent-device/package.json`
   的已装版本，断言 zh/en 文案都含 `@<该版本>`（SDK 升级时测试红 → 提醒改文案）。
2. **生成访问令牌，在设备机启动代理**
   - 访问令牌 input + [生成]（32 字节 hex = 64 字符，对齐 runbook 的 `openssl rand -hex 32`）
   - 命令块：`agent-device proxy --host 0.0.0.0 --port 4310 --daemon-auth-token <令牌>` + [复制]（未生成时同占位）
3. **回本表单填「远程端点」（http://设备机IP:4310）→ 保存 → 点左下角「测试连接」**
   附加说明行：被测 app 要预先安装到设备机上（远程模式平台不会自动装包）

编辑态特例与桌面端一致（令牌不回显、留空保留、占位提示）。

### 4.2 表单字段 hint

- 设备标识：ⓘ 平台按它选设备：填模拟器名称 / udid（Android 为模拟器名或序列号）
- 远程端点：ⓘ 留空 = 本地模式（用 api 所在机器上的模拟器）；填 = 远程设备机，须含 http:// 和端口，且必须配令牌

原 `mobileHelp` 保留在表单尾。

### 4.3 移动端测试连接（新增能力，今天完全没有）

新增路由 **`POST /api/environments/test-mobile`**：

- Body：`{ objectId?, endpoint?, token? }`
- endpoint 空 → `{ ok: false, error: '本地模式没有可测的对端' }`（前端同时置灰按钮，双保险）
- endpoint 解析：须合法 http/https URL；**非回环 host 且令牌解析为空 → 直接 ok:false**
  「非 127.0.0.1 端点必须配令牌」（镜像运行时闸，失败前移）
- 探测（**两段式**；2026-11-17 实施时按实测 SDK 修正，理由见下）：
  - 段一 `GET <endpoint>/health` —— 只证「代理在不在」：带 `Authorization: Bearer` 与
    `x-agent-device-token`（runbook：api 两头都发），超时 5s，fetch（Authorization 不属 undici
    丢受保护头清单）；3xx 不跟随（跟随会把令牌头带到跳转目标）；非 2xx → ok:false
  - 段二 `POST <endpoint>/rpc` —— 才证「令牌对不对」：真实 agent-device 代理的 `/health`
    **不带鉴权**（SDK 的请求处理器在 `/health` 分支直接 return，走不到令牌校验），只探
    `/health` 的话错令牌/旧令牌也会报「连接成功」。`/rpc` 才是代理真正校验令牌的路由
    （令牌不符 → 401 `Invalid proxy token`）。请求体用只读的 JSON-RPC `server/discover`，
    同样带两个令牌头
  - 判定：段一 2xx 且段二 2xx → ok:true；段二 401 → ok:false「代理响应 401：令牌无效」
    （映射 §5 的令牌不一致提示）；段二 404 → ok:false（不是 agent-device 代理）；其余非
    2xx → ok:false
- 响应：`{ ok: true, latencyMs }` / `{ ok: false, error }`（同 test-db 约定）
- 令牌回退：表单 token 优先，空且带 objectId → `storedSecret()` 复用
- objectId 给出时校验其 objectType 必须是 mobile（400 invalid_object_type，同上）

前端按钮态：远程端点为空 → 测试连接置灰；行内结果显示「连接成功 · <latencyMs>ms」（复用 common:connected）。

## 5. 失败错误 → 「下一步做什么」映射（前端纯函数）

`probeFailureHint(error: string): string | null`（中英各一套 i18n 文案）：

| 原始错误含 | 映射提示 |
| --- | --- |
| `ECONNREFUSED` / `fetch failed` / `ETIMEDOUT` / `timeout` | 中继/代理没启动，或地址端口填错——在目标机执行第 ② 步命令后再试（桌面端额外带 RELAY_PORT 与端口一致、移动端带端口与端点 URL 一致） |
| `401` / `Unauthorized` / `Invalid proxy token` | 令牌不一致——重新点「生成」，复制新命令到目标机重启后再试 |
| 其余 | null（只展示原始错误，不编造原因） |

消费点：① 弹窗内探测/测试连接的行内失败结果（红字：原始错误一行 + 提示一行）；
② 对象行探测 toast：`探测失败 · <原始错误> —— <提示>`（拼进单消息，showToast 无描述位）。
成功路径文案不变。

## 6. 明确不做

- 环境卡片虚线引导行（用户否决）；只把 `emptyObjects` 文案枚举补全（数据库、SSH 主机、Web 服务、移动端或桌面端）
- 成功 toast 加提示行
- 指引折叠状态持久化、按对象记住「已接入」
- 本地模式（桌面端被测机本机 / 移动端 api 宿主机）的环境搭建指引——属平台运维，不入对象表单
- 不改后端数据模型、绑定链路、执行链路；AI 助手 environments 工具无需同步（纯 UI + 两个新探测端点，工具 guideline 不涉及）

## 7. i18n（zh-CN + en-US 同步增补）

新增 key（`environments:` 命名空间，最终措辞以实现为准、双语同步）：
`guideTitle / guideSubtitle / guideCollapse / guideExpand / guideStep1Title / guideStep1Why / guideStep1Note /
guideStep2Title / guideStep2Why / guideStep2TokenPlaceholder / guideStep3Title / guideStepDownloadRelay /
guideStepDownloadRelayNote / guideStep3Note / hostIpHint / relayPortHint / deviceRefHint / endpointHint /
editTokenKeepHint / probeBtn / testConnBtn / testConnLocalMode / hintRelayDown / hintTokenMismatch`
+ `emptyObjects` 文案修订。

## 8. 测试计划

- **api**（镜像 environments-probe.test.ts 的 playwright-core mock 手法 + storedSecret 模式）：
  - probe-desktop：表单值直测（stub 连接成功断言 Authorization 头）；token 空 + objectId → 用已存密文；无 token → 无 headers 键；不可达 → 200 + ok:false + ECONNREFUSED（真实客户端打到 port 1）；objectId 指向非桌面对象 → 400 invalid_object_type
  - test-mobile：本地起真实 http server 当 stub proxy，**按真实 SDK 建模**（`/health` 无鉴权即
    200；`/rpc` 令牌不符 → 401 `Invalid proxy token`；其余路由 404）——/health 200 → ok+latency；
    错令牌 → ok:false + 401（回归钉子：只探 /health 时错令牌会假成功）；/health 非 200 →
    ok:false 且不发 /rpc；拒连 → ok:false + fetch failed；非回环无 token → ok:false（不发请求）；
    endpoint 空 → ok:false 本地模式提示
- **web**（EnvironmentsPage.test.tsx 追加 + 纯函数单测）：
  - `relayCommand(port, token)` / `proxyCommand(token)` / `probeFailureHint` 纯函数表驱动
  - 弹窗渲染：桌面/移动弹窗打开出现指引块；[生成] 填令牌并更新命令回显；系统切换更新需求行；远程端点空时测试连接置灰
  - 漂移闸：public/relay.mjs ≡ infra/desktop-node/relay.mjs；i18n 版本号 ≡ apps/api 已装 agent-device 版本
- 全量回归：api 现有 environments 系测试 + web EnvironmentsPage.test.tsx 全绿

## 9. 波及面（文件清单）

| 文件 | 改动 |
| --- | --- |
| `apps/api/src/services/environments.service.ts` | 抽 `probeDesktopRelay(host, port, token?)`；`probeEnvironmentObject` 委托之，语义不变 |
| `apps/api/src/routes/environments.ts` | +`POST /environments/probe-desktop`、+`POST /environments/test-mobile`（zod body + storedSecret 回退，同 test-db/test-ssh 模式） |
| `apps/web/src/api/client.ts` | +`environments.probeDesktop()` / `environments.testMobile()` |
| `apps/web/src/pages/EnvironmentsPage.tsx` | 两个弹窗的指引块/生成钮/命令块/下载链接/字段 hint/弹窗级探测；行探测 toast 提示映射；ObjFormState 不加字段（令牌复用 token，端口复用 desktopPort） |
| `apps/web/src/i18n/locales/{zh-CN,en-US}/environments.json` | 新 key + emptyObjects 修订 |
| `apps/web/public/relay.mjs` | 新增（字节级拷贝） |
| `apps/web/src/lib/`（或页内） | 纯函数：relayCommand / proxyCommand / probeFailureHint + 单测 |
| 测试 | api 2 个新 describe；web EnvironmentsPage.test.tsx 追加 + 漂移闸测试 |

并行会话禁区不碰：`Explorations.tsx` / `Explorations.test.tsx` / 两个 explorations i18n / `repairQueue.ts` / `repairWorker.ts`。

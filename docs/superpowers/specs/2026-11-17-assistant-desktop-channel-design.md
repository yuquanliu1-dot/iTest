# AI 助手桌面实测通道（attach_desktop）设计稿

日期：2026-11-17 · 状态：已批准（三选一里用户选 A：完整对齐，不做只读 inspect_desktop）

## 1. 背景与目标

助手「实测建用例」通道目前是 web-only：`assistantBrowser.bootstrapInto` 只会从环境 web 服务
的 baseUrl 启动本地 headless Chromium；`inspect_page` 拒绝 file://；`navigate` 有 origin 闸。
被测对象是 Electron 桌面应用时，助手如实报告「无法实测」——元素清单与文案无从取证，
桌面用例只能靠录制扩展或手写。

但中继链路本身已经打通（DesktopEngine 回放 + probeDesktopRelay 都在用
`connectOverCDP(Bearer, noDefaults)`），且 .19 实测确认：走中继在 Electron 窗口上
`evaluate` 元素清单与 `ariaSnapshot({mode:'ai'})`（带 [ref=eN] 的语义树）都工作；
仅 `page.screenshot` 因窗口最小化（visibilityState=hidden、合成器不出帧）超时。

目标：给助手实测通道加 desktop 分支——显式 `attach_desktop` 工具附着到环境桌面端对象，
observe/click/fill/press/select/scroll/wait/read_text/collect_case_steps 全链在 Electron
窗口上可用；用例落库带 platform='desktop'，保存时自动绑定默认桌面对象。**不动固化/自愈
服务（solidifyService 仍 web-only）、不开移动端建例通道。**

## 2. 决策记录

| 决策 | 内容 | 理由 |
| --- | --- | --- |
| 目标选择 | 显式 `attach_desktop(label?)` 工具，不做 bootstrap 猜测 | 附着语义与 DesktopEngine「收养现有窗口」一致；项目摘要已列出桌面对象名，模型有据可依 |
| web/desktop 共存 | 附着桌面时替换：先断开已有 web 浏览器再连 CDP | 单 `deps.page` + 单 live view，其余工具零改动；双通道会让 live view/轨迹/闸全面复杂化 |
| navigate | 桌面模式直接 toolErr 拒绝 | 桌面无导航语义，应用当前状态即起点（DesktopEngine 同约定） |
| vision 探针 | 跳过 visionProbeFailure（隐藏窗口挂 30s），改 5s 短超时截图探针 | 失败 → vision=false 并告知；语义树不受影响 |
| live view | 同 key 重建（registerLiveView 自带同 key teardown）+ 重发 browser_live start | liveUrl 不变，前端 rail 无缝续看 |
| 轨迹 | 附着时清空 trail | 防止 web+desktop 动作混进同一条 collect_case_steps 编译 |
| 凭据替换 | valueSub 置 undefined | 桌面无 `__ITEST_*__` 登录替换语义 |
| platform 落库 | stage 链路全量透传：工具 → ai_stage_cases.platform → 保存路由 → test_cases | 不做这步建出来的用例按 web 回放必挂 |
| mobile 不开放 | stage_case 的 platform 只收 'web'\|'desktop' | mobile 需要 appRef.bundleId 配置 UI，尚不存在 |
| desktopServiceRef | 保存时自动解析默认桌面对象 label 绑定；解析不到存 null | 与 CaseDetail 切平台自动绑定同约定；用户仍可在用例页手选 |

## 3. attach_desktop 工具（apps/api/src/pi/space/assistantBrowser.ts + nativeTools.ts）

### 3.1 导出函数 `attachDesktopChannel(ctx, deps, label?)`

流程（新文件逻辑放 assistantBrowser.ts，与 bootstrapInto 平行）：

1. `resolveEnv({ versionId }, { expectedProjectId: ctx.projectId })`（复用 web bootstrap 的
   解析与连接池语义；resolveEnv 之后任一步失败 → close 这个新 envCtx 再抛）。
2. `envCtx.resolveDesktopEntry(label ?? null)`：null → 报错「环境没有可用的桌面端对象…」；
   命中但 `enabled=false` / 缺 token → 各自报错。
3. 模式替换：`ch.browser` 已存在（web）→ `browser.close()`（disconnect-only）置 null，
   同时 `ch.envCtx?.close()`（旧 web 连接池一并退役）；`ch.envCtx = 新 envCtx`。
4. `chromium.connectOverCDP('http://host:port', { headers: { Authorization: Bearer token },
   noDefaults: true, timeout: 15000 })` — 与 DesktopEngine 逐字同参。
5. `browser.contexts()[0]` 为空 → 报错（应用未运行）；`pickWindow`（首个非 about:blank，
   fallback 首个 page）为空 → 报错。
6. deps 原地改写：`page = 窗口`、`desktop = true`、`scopeOrigins = []`、`valueSub =
   undefined`、`vision = 5s 截图探针结果`。
7. 轨迹清空 `ch.trail.length = 0`。
8. live view：`ch.live?.close()` → `registerLiveView('assistant:'+threadId)` →
   `setPage(窗口)` → `emit browser_live phase:'start'`（liveUrl 同 web：key 不变）。
9. 返回附着信息：窗口 title/url、label、截图可用与否。

`AssistantChannel` 增加字段无需：desktop 标记直接放 `ToolDeps.desktop?: boolean`（observe.ts
接口加可选字段），工具闸按 deps 读。

### 3.2 工具注册（nativeTools.ts）

`attach_desktop` **不经过 wrap**（wrap 的 lazy ensure 会先引导 web 通道）：

- 参数：`label?: string`（可选，环境桌面对象名）。
- execute：调 `attachDesktopChannel(ctx, deps, params.label)`；失败 toolErr（含 120 字符
  截断，同 wrap 风格）；成功 toolOk 带附着信息与下一步指引。
- promptGuidelines：
  - 被测对象是桌面应用（Electron）时先调 attach_desktop；附着后 navigate 不可用，
    直接 observe 看语义树 → click/fill 操作。
  - 截图/live view 依赖被测窗口在节点机上可见（最小化时截图不可用，语义树仍可用）。
  - 桌面用例 stage_case 必须带 `platform:'desktop'`。
  - 不要在同一会话轨迹混用 web 与 desktop 动作；切换目标后轨迹已清空，重走流程即可。
- 工具 description 说明「附着到环境桌面端对象的现有应用窗口（attach 语义，不启动不关闭应用）」。

### 3.3 navigate 闸（browser-tools/browser.ts createNavigateTool）

execute 开头：`if (deps.desktop) return toolErr('桌面实测通道不支持 navigate：已附着在桌面
应用的现有窗口上，应用当前状态即起点。用 observe 看当前界面。')`。其余工具不动
（back 在桌面页上无害，保留）。

## 4. stage 链路 platform 透传

1. `apps/api/src/db/schema.ts`：`aiStageCases` 加 `platform: text('platform').notNull().default('web')`；
   dev 侧 `db.ts` 的 SCHEMA_SQL 同步该列（dev 库新列手工对齐的既有纪律）。
2. `stage-tools.ts`：
   - `StagedCase` 加 `platform?: 'web' | 'desktop'`；
   - `StageCaseInput` 加 `platform: z.enum(['web','desktop']).optional()`（mobile 拒收，
     报错文案指向 appRef 配置缺失）；
   - `asStagedCase` / `stageCase` 落库读/写该列（null 行读作 'web'）；
   - `stage_case` 工具 parameters 加 `platform`（Type.Union(Literal web | Literal desktop)），
     description 补一句「桌面被测对象必须带 platform:'desktop'」；
   - `STAGE_PROMPT_GUIDELINES` 补一行 platform 纪律。
3. `stageRoute.ts` 保存（cases 段）：
   - `createCaseWithSteps` 入参带 `platform: row.platform ?? 'web'`；
   - platform==='desktop' 时：`resolveEnv({ versionId, planEnvId: row.defaultEnvId ?? undefined })`
     → `resolveDesktopEntry(null)` → 命中则带 `desktopServiceRef: entry.label`，未命中存 null
     （用例页可手选）；envCtx 用完 close。
4. `cases.service.ts`：`CreateCaseInput` 加 `platform?: string` 与 `desktopServiceRef?: string | null`
   （createCase 直接展开落 testCases，无需额外校验；desktopServiceRef 的归属校验在 PATCH 路由
   已有，创建路径从 stage 来的 label 源自环境摘要，风险可忽略）。
5. Web StagePanel（apps/web 暂存面板）：staged case 行渲染 platform==='desktop' 时加
   「桌面」徽标（纯展示；保存请求不带 platform，后端从库行读）。

## 5. 错误映射（attach 失败 → 下一步提示）

| 失败 | 提示 |
| --- | --- |
| 无 label 且环境无默认桌面对象 / label 未命中 | 「环境没有可用的桌面端对象[label 未命中]：先在 项目→环境 里添加桌面端对象（host/port/token），或在对话里指明对象名」 |
| enabled=false | 「桌面端对象 X 已停用：在环境管理里启用后再试」 |
| 连接超时/拒绝 | 「无法连接桌面机 host:port（15s 超时）：确认该机 relay.mjs 在跑、端口/令牌与环境配置一致」 |
| contexts()[0] 为空 | 「已连上中继但应用没有浏览器上下文：确认被测应用已在桌面机上启动且带 --remote-debugging-port」 |
| 无可用窗口 | 「应用没有可操作的窗口：确认主窗口已打开」 |

## 6. 测试

- `assistantBrowser` 桌面附着（新 test 文件，vitest + vi.mock('playwright-core')）：
  connectOverCDP 收到 Bearer 头与 noDefaults:true；窗口收养（contexts/pages mock）；
  web→desktop 切换先关 web browser；attach 后 deps.page/desktop/scopeOrigins/valueSub/trail
  各就各位；live view 重发 browser_live start。
- navigate 闸：deps.desktop=true 时 navigate 返回错误文案；false 时走原逻辑。
- stage-tools：platform 落库/读回；zod 拒 'mobile'。
- stageRoute：desktop 平台透传 + desktopServiceRef 自动绑定（mock resolveEnv）；无桌面对象
  → null 不阻断。

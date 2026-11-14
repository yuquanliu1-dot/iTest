# 聊天内实测建用例：AI 助手建用例流程重构设计

日期：2026-11-14
状态：已与用户对齐，待实现计划

## 1. 背景与问题

现有 AI 助手建用例流程（CASE_AUTHORING_FLOW，6 步）过于臃肿：

1. `manage_cases search` 关键词搜同类用例
2. 对话产出自然语言草稿 → `stage_case` 暂存
3. `verify_case`（full）：真实浏览器逐步跑 `runAiTask`（每步 5~8 轮 LLM 视觉循环）+ 断言判定 LLM + 终态 visionAssert LLM + compiled 机械干跑 —— **浏览器第 1 次完整执行**
4. `solidify_case`：轨迹新鲜则零执行机械映射，否则 **浏览器第 2 次**
5. `verify_case mode='mechanical'`：**浏览器第 3 次** + 终态判定再 1 次 LLM
6. 暂存面板保存落库

单条用例最少 2 次、常见 3 次完整浏览器执行；LLM 调用 ≈ 对话轮数 + 步数×(5~8) + 断言数 + 终态×2；中途写 4~5 张中间表（ai_stage_cases、ai_stage_case_ops、step_action_cache、login_state、live_view）。verify 失败修复循环还会翻倍。

与此同时，探索式测试会话（2026-11-10 落地）已经建成了完整的实测基建：15 个浏览器/系统工具（observe a11y 语义树、aria-ref 定位、`validatedRoleLocator` 执行证明、sql_probe、repo_read）、升格链路 `trailToCaseSteps` 能把执行过的动作轨迹**零 LLM 机械编译**成 DSL 步骤。这套基建正是「实测建用例」需要的全部能力，只是目标不同（探索为找 bug，建用例为产出用例）。

## 2. 决策记录

| 问题 | 决策 |
|---|---|
| 新旧流程关系 | **完全替代**：删除 verify_case full / solidify / mechanical 验收链，AI 建用例只走新流程 |
| 交互形态 | **聊天内交互**：助手会话内实时实测，不明确处直接在对话里问用户 |
| 产出粒度 | **agent 自主拆分**：需求含多个独立场景时拆多条用例分别实测，单一场景产一条 |
| 用例类型 | **混合**：一个用例内可穿插 UI + API/SQL 步骤，也支持独立 API/SQL 用例 |
| 架构方案 | **方案 A**：把探索浏览器工具抽共享模块挂载进助手会话 + http/sql 探针 + 暂存工具 |

关键技术事实：助手与探索同属 pi AgentSession 运行时，助手工具本就经 `defineTool` 包装（`pi/space/session.ts:700`），放开返回图片块即可挂载带图工具；探索工具为 pi 原生 ToolDefinition（支持图片）。

## 3. 新流程（对话内循环）

新 CASE_AUTHORING_FLOW guide 驱动，用户发需求后 agent 按需循环：

1. **检索上下文**：`manage_cases search`（关键词搜类似用例，取 NL + compiled 全文作参照）；R2 成功轨迹 few-shot（现成工具，不变）。
2. **实测**：挂载的浏览器工具逐动作真跑（navigate/click/fill/press/select/observe/screenshot/read_text…），每个动作现场产出 `validatedRoleLocator`（getByRole count===1 执行证明）；API 步用 `http_probe` 试发看响应；SQL 步用 `sql_probe` 试查。
3. **不明确时三通道**：observe 看页面实证 → repo_read/repo_grep 看代码 → 对话里直接问用户。
4. **暂存**：每完成一个场景即 `stage_case`（NL 元数据 + compiled DSL 步骤，步步带执行证明）；混合用例 = UI 步与 http/sql 步自由穿插（DSL 30 种 kind 本就支持）。
5. **交付**：暂存面板审查 → 勾选保存落库（既有 UX 不动）。

## 4. 工具集改造

### 4.1 共享浏览器工具模块

- 把 `pi/exploration/tools/browser.ts` 等的动作工具（click/fill/navigate/press/select/scroll/back/wait/observe/screenshot/read_text，含 a11y 语义树、aria-ref 目标、validatedRoleLocator）抽成共享层；探索 runner 与助手两侧都从共享模块构建，**探索行为零变化**。
- 助手侧 `defineTool` 包装处放开工具结果返回图片块（现仅 text）。

### 4.2 新增工具

- `http_probe`：受控 HTTP 请求试发，复用 `execute/httpRequest` 的 node:http 实现 + 自签放行语义（`rawRequest` 改导出）；返回状态/响应头/响应体截断供 agent 判定，并回传可直接入暂存的 `compiledStep`（断言值必须取自真实响应）。
- `sql_probe`：探索已有（forensics.ts 抽共享），挂进助手工具集（只读，envCtx.dbs 非空才挂载）。
- `collect_case_steps`：把本线程浏览器实测轨迹零 LLM 机械编译为 `{instruction, compiled}` 列表（复用 `trailToCaseSteps`），agent 按场景挑选后经 `stage_case` 暂存——compiled 由系统编译而非模型手写，杜绝 DSL 形状错误。
- `authorize_destructive`：破坏性动作授权位（对话内用户同意后调用），对应探索的 allowDestructive 闸。

### 4.3 stage_case：形状已存在，零 schema 改动

`stage_case` 参数本就支持 `steps: [{action, assertion?, compiled?}]`（stage-tools.ts:577-593，compiled 经 normalizeCompiledStep 归一），保存路径也已把 `compiled` 写入 test_steps（stageRoute.ts:160-164，升格链路同源）。本设计在暂存侧**无代码扩展**——质量来自 guide 纪律 + collect_case_steps/探针回传的 compiledStep，而非新字段。

### 4.4 浏览器生命周期

- 助手线程首次实测时惰性起浏览器，复用探索的环境绑定 + 登录态缓存（冷缓存时调 login.ts 抽出的共享登录例程一次；perform_login 工具行为不变）；线程结束/超时释放（10min 空闲 TTL）。单线程单浏览器实例，多场景串行。
- live view：复用 `registerLiveView`，经新 SSE 事件 `browser_live`（phase/liveUrl/seq）供前端 live view 取流——替代旧 verify_progress 携带 liveUrl 的通道。

## 5. 删除 / 保留 / 改造清单

| 处置 | 对象 |
|---|---|
| 删 | `verify_case`、`solidify_case` 工具（`pi/space/tools/verifyCase.ts`、`solidifyCase.ts`）及 `buildSpaceTools` 注册；verify/solidify 实时进度卡（SSE 事件 + `spaceEventsStore` 切片 + `SpaceThreadPane` 卡片）；孤立模块（核实零消费方后删）：verifyTrace、browserSessions 等；**批量固化功能整体下线**（`execute/batchSolidify.ts` 内部直接调被删工具 :163/:190，连带 solidifyRoute/solidifyService、routes/cases.ts 的 solidify-batches 端点、GroupsPage 入口、`lib/solidifyProgress.ts`——旧 compile-missing 用例由运行时 aiTask 兜底 + 对话内单条实测补齐覆盖；`solidify_batches` 表保留不做破坏性迁移） |
| 保留（原设计误判，研究后更正） | `step_action_cache`/aiTaskCache **原样保留**——其写入发生在计划执行回放期（存量 aiTask 用例回放自愈），与 verify_case 工具无耦合，删除会破坏存量用例的自愈闭环 |
| 改写 | CASE_AUTHORING_FLOW_ZH/EN guide → 新循环；REQ_DESIGN_METHOD 保留；CAPABILITY_BOUNDARY 同步删能力 |
| 保留 | stage_case / 暂存面板（交付 UX）/ manage_cases / 轨迹库检索 / aiTask 执行器（存量用例回放）/ step_locator_cache 自愈 / aiActionMap |
| 改造 | CaseDetail「去固化」按钮 → 「去 AI 实测补齐」（引导 agent 加载该用例实测后经 stage_case_op 补 compiled）；R2 轨迹库成功判据从「verify_case 通过 + 落库」改为「stage_case 调用（步骤带执行证明）+ 对应用例确认落库」（trajectory-worker 证据解析换锚点：JSONL 找 stage_case 调用，localId→caseId 溯源机制不变）；failure-lessons / session-signals 的 verify_case 信号锚点同步换新流程信号；README（中英）特性表述；`toolMeta.ts` 保留 verify/solidify 两行（历史线程渲染需要）；nginx.conf 注释顺带更新 |

## 6. 质量闸门（取代 mechanical 验收的不变量）

- **执行证明不变量**：暂存用例的每条 compiled 步骤必须可追溯到本次会话的执行证据——浏览器步 = validatedRoleLocator（count===1 现场证明）或轨迹动作机械映射；http/sql 步 = 探针试发成功。无证据不许以 compiled 形状入暂存。
- 无稳定定位器的步骤保持 NL instruction（compile-missing），回放走既有运行时 aiTask 兜底，不新增机制；新流程不主动产出 aiTask 步骤 kind，存量 aiTask 用例回放不受影响。
- **期望值实证**：浏览器场景 expected 取自执行时 observe/read_text 的真实值；API 步 expectedOutcome（状态码/notContains）取自试发响应。不臆造。

**成本模型对比（核心收益）**：实测即验收——动作执行 1 次，零额外验收轮；浏览器执行 2~3 次 → 1 次；每步 5~8 轮视觉循环 → 每动作 1 轮工具调用（observe 语义树替代截图视觉循环是关键）。

## 7. 错误处理与边界

- **环境/登录**：复用探索的环境绑定 + 登录态缓存（冷缓存跑一次共享登录例程，见 4.4）；loginStateCache 30min 盲存问题探索/助手两侧同病，本批次不修。
- **破坏性步骤**：实测改删类操作前对话内征求用户同意 + 自建数据原则（自建唯一记录再改删，不碰存量数据），沿用探索误操作闸纪律。
- **浏览器崩溃/线程中断**：浏览器惰性重启；已暂存用例已落 ai_stage_cases 不受影响。
- **http_probe 安全边界**：只允许发给当前环境绑定的 origin（复用探索范围闸的白名单语义——起点 origin 唯一），防止建用例会话被当内网扫描器。

## 8. 测试策略

- **单测**：共享浏览器工具模块（测试随代码从探索侧搬）；http_probe（含 origin 白名单拒绝用例）；stage_case 带证明形状；R2 轨迹证据判据新锚点。
- **集成**：dev 环境真浏览器走查三条线——纯 UI 用例、UI+API/SQL 混合用例、追问交互（agent 问→用户答→继续实测）。
- **回归**：探索会话升格链路行为对照（共享模块抽取前后）；存量用例回放/计划执行不受影响（删的只是助手工具，执行层不动）。
- **发版验证**：prod228 发版 + 真实需求端到端建一条用例。

## 9. 非目标

- loginStateCache 30min 盲存修复（两侧同病，单独立项）
- 用例检索 embedding/向量相似度升级（关键词检索继续用，后续可选）
- 独立运行器页面/探索会话建用例 charter（方案 B/C 已否）
- 移动端用例实测
- file-to-cases skill（docx/xlsx 建用例）改造——它不依赖 verify_case/solidify_case，维持现状

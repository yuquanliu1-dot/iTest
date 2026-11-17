# 计划级跨用例变量通道设计稿

日期：2026-11-17 · 状态：已批准（用户三项决策：自动进入 / 只做跨用例事实传递 / 报告里可见）

## 1. 背景与目标

平台现在有 web / mobile / desktop 三个执行端，但**一个用例只有一个执行端**
（`test_cases.platform` 单列，`runCase.ts:419/467/534` 按平台分派引擎）。
跨端协同场景（先在桌面端操作，再在 web 端查看结果）只能拆成多个用例放进同一个执行计划。

拆开之后缺一根线：**桌面端运行时才知道的事实（订单号、生成的记录 id、弹窗里的验证码…）
没法交给后面的 web 用例**。目前用例之间唯一能传的是「执行前就有的输入」——
数据集列（`rowPlan.vars`）和环境里的 web origin（`web_<name>`），
两者都是**用例执行前**就确定的值，不是运行时才产生的事实。

今天用例内已经能捕获运行时值：`extract` 动作把页面文本写进 `vars`，
`httpRequest` / `runCommand` 的 `saveAs` 把响应/命令输出写进 `vars`
（`cdp.ts:730/854/890`）。但 `vars` 在**每次用例执行时新建**
（`cdp.ts:1299`：`const vars = { ...(ctx.initialVars ?? {}) }`），
用完即弃，跨用例无处可去。

**目标**：让同一次计划执行里，前面用例捕获到的运行时事实，能被后面的用例消费，
且不受分组边界和执行端限制（桌面端捕获 → web 端消费）。

## 2. 决策记录

| 决策 | 内容 |
| --- | --- |
| 通道形态 | **计划级变量表**：一次计划执行内共享的一张 `name → value` 表 |
| 进入方式 | **自动进入**：任何 `extract` / `saveAs` 捕获的值都进表，**不新增 DSL 字段** |
| 同名冲突 | **后写覆盖**（最后一次捕获生效），覆盖时在服务端日志记录来源用例 |
| 覆盖维度 | **只做跨用例传递运行时事实**；**不做数据集行级配对**（A 的第 1 行 ↔ B 的第 1 行无对应） |
| 可见面 | 产出的值显示在**产出步骤的报告结果**里；消费失败时错误信息说明「计划变量未产出」 |
| 不做的事 | 不传会话（桌面端的登录态进不了 web 浏览器）；不改数据模型（不加表、不加列、不迁移） |

### 2.1 为什么不做数据集行级配对

数据驱动用例今天在计划里的执行形状是「A 跑完 N 行，再 B 跑完 N 行」，
行与行之间没有对应关系。要做行级配对，执行引擎得改成按行交错（A1→B1→A2→B2），
这会破坏现有的「分组串行 + 组内串行」两级模型，且要求两个用例绑定同一数据集。
本次不做，作为已知限制写进文档。

### 2.2 为什么不传会话

计划里今天唯一跨用例传的状态是分组级登录准备导出的 `storageState`，
而它**只在同组、同为 web 的用例之间生效**（`runPlan.ts:376-379/444`）。
桌面端应用（Electron）没有浏览器 cookie 概念，桌面端点「登录」不可能让 web 侧带上登录态。
因此跨端协同的形状永远是：**桌面端负责产生事实 → web 端自己登录 → web 端用事实去查**。
web 组需要配自己的「登录准备」，这与变量通道是两件事，各自成立。

## 3. 概念模型

一次计划执行 = 一张 **计划级变量表**（`PlanVarScope`）：

```
分组1 [桌面] 用例A: extract orderNo  →  8823
                  ↓ 写入计划级变量表
              { orderNo: "8823" }
                  ↓ 读取（注入 initialVars）
分组2 [web]   用例B: fill {{orderNo}}  →  读到的就是 8823
```

表的具体形状（`apps/api/src/execute/planVars.ts`）：

```ts
export interface PlanVarScope {
  /** 变量名 → 值。消费方从这里取初始变量。 */
  values: Record<string, string>;
  /** 变量名 → 产出它的用例标题。仅用于同名覆盖时在服务端日志里说清来源，不进报告。 */
  sources: Record<string, string>;
}
```

- 表的生命周期 = **一次计划执行**（`runPlanAsync` 的生命周期）。每次运行重新开始，不跨运行保留。
- 表是**扁平**的：`name → value`，同名后写覆盖。
- 表在**一次执行内跨分组、跨执行端**共享（这正是「桌面 → web」需要的）。
- 表在内存里（一次计划执行全程在同一个进程内跑完，见 `runPlan.ts` 的两级循环与
  `enqueuePlanRun.ts:124/128` / `execWorker.ts:51` 的入口），**不落库、不改表**。

## 4. 运行时链路

### 4.1 数据流

```
runPlanAsync
  └─ planScope: PlanVarScope = { values: {}, sources: {} }   ← 一次执行一张表
       │
       ├─ 每个业务用例执行前：
       │     runCase(caseId, { planScope })
       │       └─ runCaseOnceInner:
       │            initialVars = { ...planScope.values, ...webVars, ...(rowVars ?? {}) }
       │            （数据集列优先于计划变量；web_ 前缀是系统保留前缀）
       │
       ├─ 用例执行中：extract / saveAs 捕获 → 写进用例内 vars（原有行为不变）
       │                同时把捕获值记进该步骤的执行结果 capturedVars
       │
       └─ 用例执行后：
            runCase 返回 producedVars（该用例各步骤捕获值的合并）
            仅当用例 **通过** 时，runPlan 才把它并进 planScope.values
            同名覆盖时记一条日志：变量名 + 新的来源用例 + 被覆盖掉的来源用例
```

登录准备用例（分组级）同样走 `runCase`，它的捕获也并入表。

**失败用例的捕获不进表**：用例失败说明它后半段的状态不可信，
让它产出的值流到后面会制造更隐蔽的错误。捕获值仍留在它自己那份报告里（可查）。

### 4.2 优先级

`initialVars = { ...planScope.values, ...webVars, ...rowVars }`

| 来源 | 优先级 | 理由 |
| --- | --- | --- |
| 数据集行变量 `rowVars` | 最高 | 用例自己的输入数据，最具体 |
| 系统变量 `web_<name>` | 中 | 环境里 web 服务的 origin，前缀保留，不会与业务名撞 |
| 计划变量 `planScope.values` | 最低 | 环境里的事实，最泛 |

同名时数据集列胜出（作者把两处取了同一个名字，属于计划写法错误，日志会记一条）。

### 4.3 捕获点

只有三处会产生可传递的值（都在 `apps/api/src/execute/cdp.ts` 的 dispatch 里）：

| 动作 | 位置 | 说明 |
| --- | --- | --- |
| `extract` | `cdp.ts:730` `vars[action.varName] = resolved` | 页面文本 / 输入框值 / 正则捕获组 |
| `httpRequest.saveAs` | `cdp.ts:890` | 响应体（点路径）或状态码 |
| `runCommand.saveAs` | `cdp.ts:854` | 命令 stdout / stderr（可带正则） |

`sql` 没有 `saveAs`（`packages/shared/src/step-dsl.ts:289` 的 `SqlAction` 无该字段），不涉及。

**保留前缀**：变量名以 `web_` 开头的捕获不进表（`web_` 是环境 web 服务 origin 的系统前缀），
记一条日志说明被跳过，避免它悄悄顶掉系统的 origin 变量。

三处捕获在写完用例内 `vars` 之后，额外把值记进本步骤的执行结果
（`ExecStepResult.capturedVars`），供报告展示与用例级汇总。

## 5. 失败语义

用例引用了一个没拿到的变量时，今天的报错是 `var-missing: {{name}} (template="...")`。
在计划执行里，这个错误有两种成因，用户分不清：

1. 变量名拼错 / 数据集里根本没这列；
2. 前序用例本该产出它，但没产出（产出它的用例失败了、或它压根没写 extract）。

在计划执行里（`ctx.planScope` 存在时），错误信息补一句区分：

```
var-missing: {{orderNo}} (template="fill 订单号")
  └ 计划变量未产出：本次计划已产出的变量：userName, token；请确认前序用例用 extract/saveAs 捕获了 {{orderNo}} 且该用例通过
```

实现上只在 `cdp.ts` 步骤循环的 catch 段做一次消息加工（`rawMsg` 之后），
不去改 13 处 `var-missing` 抛出点。已产出的变量名最多列 10 个，超出只给数量。

单用例执行（不在计划里）保持原报错文案不变。

## 6. 可见面

**产出侧**：报告的步骤结果里多一块「捕获变量」，例如

```
第 2 步  extract
  捕获变量：orderNo = 8823
```

落在报告行的 `stepResults` 里（与 `sql` / `http` / `command` 结果同处），不新增表、不新增列。

**消费侧**：消费用例失败时，失败步骤的错误信息里带「计划变量未产出」的说明（见 §5）。

**不做的**：计划运行详情页不新增「本次运行变量」面板（需要落库或聚合全部报告）。
需要看某次运行产出了什么时，看产出用例的那份报告即可。

## 7. 创作侧

### 7.1 AI 提示词

现在提示词把变量来源写死成「数据集列或**前置** extract/saveAs」
（`apps/api/src/agent/prompts/step-dsl-spec.ts:29`），
`stage-tools.ts:476` 还写着「步骤里的 {{变量名}} 必须与数据集列名逐字一致」。
按现状，AI 不会在跨用例场景里写出 `{{orderNo}}`，也不会为「要被别的用例消费」的值生成 extract。

要改三处：

| 文件 | 改动 |
| --- | --- |
| `apps/api/src/agent/prompts/step-dsl-spec.ts` | 变量来源补上「同一执行计划中前序用例产出的变量」 |
| `apps/api/src/pi/space/tools/stage-tools.ts` | 放宽「必须与数据集列名逐字一致」；新增一条：产出要被同计划后续用例消费的值，必须用 `extract`（或 `saveAs`）捕获，变量名取业务含义名（如 `orderNo`） |
| `apps/api/src/pi/space/tools/case-ops-tools.ts` | 「数据集列名即回放初始变量」补上计划变量来源 |

### 7.2 变量体检文案

`buildVariableReport` 把「本用例内没有定义」的 `{{name}}` 归入 `undefined` 桶
（`apps/api/src/lib/variable-report.ts:146`），这个桶**只提示不拦截**（唯一会 422 的是 `regexIssues`），
所以引用跨用例变量在保存时不会被拦。但文案会让人以为写错了：

- 现状（`cases:varUndefined`）：「步骤 {{order}} 引用了未定义变量 {{name}}（{{field}}）」
- 改为：说明它可能来自数据集中列，或同计划前序用例的捕获。

`reports:varUndefined`（回放失败时的同类提示）一并改。

## 8. 改动清单

### 后端 `apps/api`

| 文件 | 改动 |
| --- | --- |
| `src/execute/planVars.ts`（新增） | 纯逻辑：`PlanVarScope` 类型、`mergeInitialVars`（优先级合并）、`collectProducedVars`（从步骤结果汇总捕获值）、`missingVarHint`（缺失提示文案） |
| `src/execute/cdp.ts` | `ExecContext` 加 `planScope?`；`ExecStepResult` 加 `capturedVars?`；dispatch 的 `extract` / `httpRequest` / `runCommand` 三处捕获写进 `captureSink`；步骤循环 catch 段加工 `var-missing` 文案 |
| `src/execute/engine.ts` | `EngineInput` 加 `planScope?` |
| `src/execute/webEngine.ts` / `desktopEngine.ts` | 把 `input.planScope` 透传进 `ExecContext` |
| `src/execute/runCase.ts` | `runCase` 入参加 `planScope?`；合并进 `initialVars`；从步骤结果汇总 `producedVars` 并随返回值给出 |
| `src/execute/runPlan.ts` | 持有 `planScope`；每个用例执行前传入，用例通过后并入产出值；同名覆盖记日志 |

### 前端 `apps/web`

| 文件 | 改动 |
| --- | --- |
| `src/components/report/ReportStepTimeline.tsx` | 步骤结果渲染「捕获变量」块 |
| `src/i18n/locales/{zh-CN,en-US}/reports.json` | 新增 `capturedVars` 键 |
| `src/i18n/locales/{zh-CN,en-US}/cases.json` | `varUndefined` 文案改写 |
| `src/i18n/locales/{zh-CN,en-US}/reports.json` | `varUndefined` 文案改写 |

### 提示词 `apps/api`

| 文件 | 改动 |
| --- | --- |
| `src/agent/prompts/step-dsl-spec.ts` | 变量来源补计划级 |
| `src/pi/space/tools/stage-tools.ts` | 放宽变量名约束 + 新增「跨用例消费要 capture」的规则 |
| `src/pi/space/tools/case-ops-tools.ts` | 变量来源说明同步 |

**不改**：`packages/shared/src/step-dsl.ts`（不新增 DSL 字段，因此不需要重编译 shared 产物）、
数据库 schema（不加表不加列）、执行引擎的分组/组内串行模型。

## 9. 已知限制

1. **不做数据集行级配对**：数据驱动产出方跑 N 行时，N 个捕获值按最后一行生效。
2. **同名后写覆盖**：两个用例产出同名变量时，后一个赢；日志会记来源用例，报告里能看到两次捕获。
3. **失败用例的捕获不进表**：产出用例失败 → 消费方拿不到值（报「计划变量未产出」）。
4. **只传值，不传会话**：桌面端的登录态进不了 web 浏览器（§2.2）。
5. **不落库**：计划级变量表只在内存里，执行结束即消失；要看产出值，看产出用例的报告。

## 10. 测试策略

| 层 | 用例 | 验证点 |
| --- | --- | --- |
| 纯逻辑（`test/plan-vars.test.ts`） | 优先级合并 | 数据集列 > 系统 `web_` > 计划变量 |
| 纯逻辑 | 捕获值汇总 | 多步骤 / 多数据集行的汇总规则 |
| 纯逻辑 | 缺失提示文案 | 有/无计划作用域两种形态 |
| 集成（`test/plan-run-vars.test.ts`，仿 `plan-run-groups.test.ts` 的执行器 mock） | 两个用例跨分组传递 | 用例 B 的 `initialVars` 拿到用例 A 捕获的值 |
| 集成 | 失败用例不外传 | 产出用例失败 → 消费用例拿不到值，报「计划变量未产出」 |
| 集成 | 单用例执行不受影响 | 不在计划里执行时 `initialVars` 与报错文案不变 |
| 前端（`ReportStepTimeline` 渲染） | 捕获变量块 | 有 capturedVars 时渲染，无则不渲染 |

## 11. 自检

- **规格覆盖**：捕获点（§4.3）、优先级（§4.2）、失败语义（§5）、可见面（§6）、
  创作侧（§7）、改动清单（§8）逐条对应用户的三项决策与 §2 的非目标。
- **类型一致**：`PlanVarScope` / `planScope` / `capturedVars` / `producedVars` 四个名字在
  §3/§4/§8/§10 中一致；`planScope` 是唯一贯穿链路的字段（`EngineInput` → `ExecContext`）。
- **占位符**：无 TBD / TODO；所有引用都是仓库里真实存在的文件与行号。

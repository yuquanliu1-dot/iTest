# 移动端 / 桌面端 并入「环境」 设计稿

**日期**：2026-11-17
**状态**：设计稿，待用户审阅
**背景**：用户要求把「设备目标」「执行节点」两个项目级资源合并进「环境」，与 web 端平级；同时把这两个模块的用户可见名称改为「移动端」「桌面端」。

---

## 1. 目标与已定决策

把当前两张**项目级**表收进**环境**：

| 现在（项目级） | 之后（环境内的对象类型） |
|---|---|
| `device_targets` 表 + 「设备目标」页 + 项目导航入口 | 环境对象 `object_type='mobile'` —— 用户可见名「移动端」 |
| `execution_nodes` 表 + 「执行节点」页 + 项目导航入口 | 环境对象 `object_type='desktop'` —— 用户可见名「桌面端」 |

**已定决策（用户 2026-11-17 确认）**：

1. **绑定模型 = 与 web 完全一致**。用例绑环境（`test_cases.default_env_id`）+ 选该环境内的某个对象（引用键 = 对象的 `label`，web 例外用 `payload.name`，见 3.1），环境链（用例 → 版本 → 项目默认）与 web 同源。
2. **存量干净切换**。`device_targets` / `execution_nodes` 两张表、对应路由、两个页面、导航入口、AI 工具 `manage_devices` 一并删除，不做兼容页。prod 已核实相关数据 0 行（`device_targets=0 / execution_nodes=0 / cases_with_mobile=0 / cases_with_desktop=0 / reports_with_device=0`）。
3. **AI 侧扩展 `manage_environments`**：`objectType` 增加 `mobile` / `desktop`，删除 `manage_devices` 工具。

### 命名对照（用户可见）

| 旧 | 新（zh-CN） | 新（en-US） |
|---|---|---|
| 设备目标 | 移动端 | Mobile |
| 执行节点 | 桌面端 | Desktop |
| 设备目标（移动用例） | 移动端（移动用例） | Mobile (mobile cases) |

与用例表单里既有的平台标签（`cases:platformMobile` = 移动端 / `cases:platformDesktop` = 桌面端）对齐。

---

## 2. 现状

### 2.1 环境模型（目标宿主）

```
test_environments (id, project_id, name, is_default)
  └── environment_objects (id, environment_id, object_type, label, payload jsonb, is_default)
        object_type ∈ { db, ssh, web }
```

- `web` 对象 payload：`{ name?, scheme, host, port?, user?, loginUrl?, password? }`；`name` 走 `VAR_NAME_RE`、≤64、**环境内唯一**（`assertWebPayload`），用例用 `web_service_ref` 存这个 name；空 ref → `is_default` 对象 → 否则第一个。
- 凭据统一走 `payload.secret`（AES-256-GCM 三元组 `{c,i,t}`）：输入明文 `password`/`privateKey` → `normalizeObjectPayload` 加密；留空 = 保留旧值；输出走 `maskObjectPayload` 掩码 + `hasSecret` 标记。
- 执行期由 `execute/envContext.ts` 的 `resolveEnv()` 解析出 `EnvCtx`（webServices / dbs / sshHosts），db/ssh 的引用键是对象 `label`，web 的引用键是 payload `name`。
- 环境链：`planEnvId → caseEnvId(default_env_id) → version 环境 → 项目默认环境`（`resolveEnv`）。

### 2.2 待并入的两个资源

**device_targets**（`services/deviceTargets.service.ts` / `routes/deviceTargets.ts`）：
`id, project_id, name, mobile_os, device_ref, app_bundle_id, app_path, launch_args jsonb, remote_endpoint, remote_auth_token(jsonb 密文), enabled?`
- 执行时真正被读的只有：`mobile_os` / `device_ref` / `remote_endpoint` / `remote_auth_token`（解密）。
- `app_bundle_id` / `app_path` / `launch_args` **执行链不读**（应用包信息走用例的 `app_ref`），属冗余字段。

**execution_nodes**（`services/executionNodes.service.ts` / `routes/executionNodes.ts`）：
`id, project_id, name, host, port(relay TCP 端口), auth_token(jsonb 密文), enabled`
- 执行时读 `host` / `port` / `auth_token`；`enabled=false` 时拒绝绑定 / 探测 / 执行。
- 独有能力：**探测**（`POST /execution-nodes/:id/probe`）：`chromium.connectOverCDP('http://{host}:{port}', {headers:{Authorization:'Bearer '+token}})` → 返回首个 context 的窗口列表。

### 2.3 绑定与消费

| 位置 | 现状 |
|---|---|
| `test_cases.mobile_device_target_id` | uuid FK → device_targets，`on delete set null` |
| `test_cases.desktop_node_id` | uuid FK → execution_nodes，`on delete set null` |
| `test_cases.mobile_os` | varchar(16) |
| `test_cases.app_ref` | jsonb `{bundleId, appPath?, launchArgs?}`（**执行链实际使用的应用包来源**） |
| `test_cases.default_env_id` | uuid FK → test_environments（web 用的环境绑定） |
| `test_cases.web_service_ref` | varchar(64)（环境内 web 对象名） |
| `plan_cases.target_override` / `plan_case_groups.target_config` | jsonb `{ deviceTargetId?, browserContext? }` |
| `reports.device_target_id` | uuid FK → device_targets（历史快照） |
| `reports.device_name` | varchar(128) 快照（改名不回溯历史报告） |

执行链：
- `execute/runCase.ts` L257：`deviceTargetId = targetOverride.deviceTargetId ?? caseRow.mobileDeviceTargetId`；L478：`desktopNodeId = caseRow.desktopNodeId`。
- `execute/mobileEngine.ts` `prepare()`：按 id `resolveDeviceTarget()` → 拿 `mobileOs/deviceRef/remoteEndpoint/authToken` → `acquireDevice()`（agent-device client）。
- `execute/desktopEngine.ts` `prepare()/execute()`：按 id `resolveExecutionNode()` → 拿 `host/port/authToken` → `connectOverCDP` → 复用已有窗口执行。
- `execute/engine.ts` `EngineInput`：`deviceTargetId` / `desktopNodeId` / `mobileOs` / `appRef` 是引擎契约。

### 2.4 Web / AI 现状

- 页面：`apps/web/src/pages/DeviceTargetsPage.tsx`、`ExecutionNodesPage.tsx`；路由 `/p/:projectId/device-targets`、`/p/:projectId/execution-nodes`；项目导航两个 IconButton（`ProjectsHome.tsx` L953-956）。
- 用例表单：`CaseDetail.tsx` L1445-1459 桌面端下拉（来自 `api.executionNodes.list`）；移动端设备选择在移动录制弹窗里（`MobileRecorder.tsx`，`api.deviceTargets.list`）。
- API client：`api/client.ts` L925-946 `deviceTargets` / `executionNodes`（含 `usage` / `probe`）。
- AI 工具：`pi/space/tools/devices.ts` 的 `manage_devices`（list/get/upsert/delete，upsert+delete 走确认卡）；`pi/space/tools/environments.ts` 的 `manage_environments`（list/get/upsert/set_secret/delete，支持 db/ssh/web 对象）。
- 摘要：`pi/space/summary.ts` L102 列出项目设备目标。

---

## 3. 目标模型

### 3.1 环境对象新增两种类型

`environment_objects.object_type` 取值扩展为 `{ db, ssh, web, mobile, desktop }`。

**mobile payload**
```jsonc
{
  "os": "ios",                   // 'ios' | 'android'
  "deviceRef": "iPhone 15",      // 设备寻址标识（simulator name / android emulator 名）
  "remoteEndpoint": "http://10.0.0.5:4310",  // 可选：远程设备机 agent-device proxy；空 = 本机模拟器
  "token": "<明文>"              // 远程设备机 token；仅 remoteEndpoint 存在时必填 → 加密进 payload.secret
}
```

**desktop payload**
```jsonc
{
  "host": "192.168.30.50",       // relay 主机（LAN IP 或可解析名）
  "port": 4311,                  // relay TCP 端口（转发到本机 loopback CDP 端口）
  "enabled": true,               // 软开关：停用后拒绝绑定 / 探测 / 执行
  "token": "<明文>"              // relay token → 加密进 payload.secret
}
```

**引用键 = 对象的 `label`（不是 payload.name）**

web 对象把引用键放在 `payload.name`（因为同一环境可能有多个 web 服务，而 `label` 只是展示名）。但 web 的代价是「两个名字」：label（展示/upsert 身份）+ name（引用键），表单要填两个。

mobile / desktop 只有一个名字 —— 设备的称呼本身。**引用键直接用 `environment_objects.label`**：
- 表单只填一个「名称」输入框；
- upsert 身份（`(envId, objectType, label)` 合并）与引用键天然是同一个字符串，不存在「改了 label 但 ref 还指着旧值」；
- 与 db / ssh 对象的既有做法一致（`resolveDb(ref)` / `resolveSshEntry(ref)` 都按 `label` 匹配）。
- 代价：label 不再受 `VAR_NAME_RE` 约束，可以是中文设备名（这正是想要的），因此引用列长度取 `varchar(120)`（对齐 `environment_objects.label`），不是 web 的 64。
- 唯一性：写入时按 **(环境, 类型)** 校验 label 唯一（web 只校验 name 唯一，db/ssh 没校验 —— mobile/desktop 补上，否则引用键会撞车）。

**要点**：
- 应用包信息（bundleId / appPath / launchArgs）**留在用例的 `app_ref`**，不进对象 payload —— 执行链本来就读 `app_ref`，对象里再存一份就是双来源。device_targets 的 `app_bundle_id` / `app_path` / `launch_args` 列随之废弃（执行链从未读）。
- `mobile_os` 从 `test_cases` 移到对象 payload `os`（**单一来源**：设备是什么系统由设备自己说）。
- token 走 `payload.secret` 既有机制：`normalizeObjectPayload` 对 mobile/desktop 取 `out.token` 加密；留空 = 保留旧密文；`maskObjectPayload` 掩码 + `hasSecret`。

### 3.2 用例侧

| 列 | 变化 |
|---|---|
| `mobile_device_target_id` | **删除** |
| `desktop_node_id` | **删除** |
| `mobile_os` | **删除**（OS 来自 mobile 对象 payload.os） |
| `app_ref` | 不变 |
| `default_env_id` | 不变（web / mobile / desktop 共用同一个环境绑定） |
| `web_service_ref` | 不变 |
| `mobile_service_ref` | **新增** varchar(120)：环境内 mobile 对象的 `label` |
| `desktop_service_ref` | **新增** varchar(120)：环境内 desktop 对象的 `label` |

平台切换校验（`routes/cases.ts` L360-381）随之改写：
- `platform='mobile'` → 必须有 `default_env_id` 且该环境存在 mobile 对象；`mobileOs` / `mobileDeviceTargetId` 清空逻辑删除，`mobile_service_ref` 保留。
- `platform='desktop'` → 必须有 `default_env_id` 且该环境存在 desktop 对象；清空 `mobile_service_ref`。
- `platform='web'` → 清空 `mobile_service_ref` / `desktop_service_ref`。

### 3.3 报告

- `reports.device_target_id`（FK → device_targets）**删除**（表没了，id 失去意义；`device_name` 快照已足够）。
- `reports.device_name` 保留：mobile 回放时写入所选移动端对象的 `label`。
- `reports.desktop_name` **新增** varchar(128)：desktop 回放时写入所选桌面端对象的 `label`（原来桌面端在报告里没有任何主机标识）。

### 3.4 计划级覆盖

`plan_cases.target_override` / `plan_case_groups.target_config` 的形状：
`{ deviceTargetId?: string; browserContext?: 'incognito' | 'persistent' }` → `{ mobileServiceRef?: string; browserContext?: 'incognito' | 'persistent' }`。

---

## 4. 执行链改造

### 4.1 EnvCtx 扩展

`execute/envContext.ts` 的 `resolveEnv()` 增加两族条目（形态照抄 db/ssh 的写法）：

```ts
interface MobileEntry { label: string; os: 'ios'|'android'; deviceRef: string; remoteEndpoint?: string; token?: string; isDefault: boolean }
interface DesktopEntry { label: string; host: string; port: number; token: string; enabled: boolean; isDefault: boolean }
```

- `resolveMobileEntry(ref)`：`ref` 命中 `label` → 命中；空 ref → `is_default` 对象 → 否则第一个（与 web / db / ssh 一致）。
- `resolveDesktopEntry(ref)`：同上。
- 完整性判定照 db/ssh 的口径（先选默认再校验完整，**不回退**到别的条目）：
  - mobile 完整 = `deviceRef` 非空；配了 `remoteEndpoint` 则 `token` 必填。
  - desktop 完整 = `host` 非空 + `port` 是整数 + `token` 非空。
- `token` 从 `payload.secret` 解密（`safeDecrypt`），空则缺配置。

### 4.2 引擎契约

`execute/engine.ts` `EngineInput`：
- 删 `deviceTargetId` / `desktopNodeId`。
- 加 `mobile?: MobileEntry`（已解析好，含 os/deviceRef/remoteEndpoint/token）与 `desktop?: DesktopEntry`（已解析好，含 host/port/token/enabled）。

**解析位置**：由 `runCase.ts` 用 `envCtx` 解析后传给引擎（引擎不再自己查库 —— 引擎不再拥有"按 id 找资源"的能力，因为资源已经是环境对象）。`runCase` 的解析优先级：

```
mobileRef = targetOverride.mobileServiceRef ?? caseRow.mobileServiceRef ?? null
desktopRef = caseRow.desktopServiceRef ?? null
```

- mobile：`envCtx.resolveMobileEntry(mobileRef)` → 缺失/不完整 → `EngineUnavailable`（消息点名环境与可用项，照 db/ssh 的措辞）。
- desktop：`envCtx.resolveDesktopEntry(desktopRef)` → 缺失 → `EngineUnavailable`；`enabled=false` → `EngineUnavailable`（原 409 `node_disabled` 的执行期等价物）。

### 4.3 引擎实现

- `mobileEngine.prepare()`：输入从 `input.deviceTargetId` 改为 `input.mobile`；缺 `mobile` → `EngineUnavailable('mobile case missing mobile device configuration')`；`mobile.remoteEndpoint` 存在但无 token → 明确报错（保留原语义）。
- `desktopEngine.prepare()/execute()`：输入从 `input.desktopNodeId` 改为 `input.desktop`；用 `desktop.host/port/token` 直连 CDP；`enabled=false` 时拒绝。

### 4.4 探测（probe）

原 `POST /execution-nodes/:id/probe` 迁到环境对象上：

```
POST /api/environment-objects/:objectId/probe   （仅 desktop 类型）
```

路径与既有对象路由族（`PATCH /api/environment-objects/:id`、`DELETE /api/environment-objects/:id`）保持一致，权限用 `assertEnvironmentVisible(object.environmentId)` 判定。

实现复用 `executionNodes.service.ts` 的 CDP 探测逻辑（`connectOverCDP` + 取首个 context 的窗口列表），返回 `{ ok, windows[] }`；停用对象返回 409。

---

## 5. API 改造清单

### 5.1 新增 / 改

| 文件 | 改动 |
|---|---|
| `db/schema.ts` | `test_cases` 删 3 列、加 2 列；`reports` 删 1 列、加 1 列；**删 `deviceTargets` / `executionNodes` 两张表**；`environmentObjects` 无结构变化（`object_type` 是 varchar） |
| `services/environments.service.ts` | `OBJECT_TYPES` 加 `'mobile' \| 'desktop'`；新增 `assertMobilePayload` / `assertDesktopPayload`；`normalizeObjectPayload` 对 mobile/desktop 取 `token` 加密；create/insert/upsert/update 的分型分支加两个类型 |
| `routes/environments.ts` | `ObjectTypeEnum` 加两个类型；新增 `POST /:environmentId/objects/:objectId/probe` |
| `services/projectAccess.ts` | 删 `resolveDeviceTargetProjectId` / `assertDeviceTargetVisible` / `resolveExecutionNodeProjectId` / `assertExecutionNodeVisible` |
| `routes/cases.ts` | 平台切换校验改写（见 3.2）；删 deviceTarget / node 可见性断言 |
| `services/cases.service.ts` | case 类型与读写字段改（`mobileServiceRef` / `desktopServiceRef`） |
| `routes/plans.ts` / `services/plans.service.ts` | `targetOverride` 形状改名 |
| `routes/reports.ts` | 查询去掉 `deviceTargetId`，加 `desktopName` |
| `execute/envContext.ts` | 新增 mobile/desktop 条目族与解析器 |
| `execute/engine.ts` / `runCase.ts` / `mobileEngine.ts` / `desktopEngine.ts` | 见第 4 节 |
| `pi/space/tools/environments.ts` | `objectType` 枚举加两类型；payload 描述；`set_secret` 支持 token；新增 `action='probe'`（desktop） |
| `pi/space/summary.ts` | 设备列表改为「各环境的 mobile 对象」 |
| `pi/space/tools/stage-tools.ts` / `stageRoute.ts` | 环境对象的 `objectType` 联合加两类型 |

### 5.2 删除

| 文件 | 原因 |
|---|---|
| `db/schema.ts` 的 `deviceTargets` / `executionNodes` | 表被环境对象取代 |
| `services/deviceTargets.service.ts` | 同上 |
| `services/executionNodes.service.ts` | 同上（探测逻辑迁入 environments.service / 新 probe 路由） |
| `routes/deviceTargets.ts` / `routes/executionNodes.ts` | 路由随资源删除 |
| `app.ts` 中两个路由的注册 | 同上 |
| `pi/space/tools/devices.ts`（`manage_devices`） | AI 改用 `manage_environments` |
| `pi/space/tools/index.ts` 中 `buildDevicesTools` 注册 | 同上 |
| `pi/space/tools/stage.ts` 的 `StageKind='device'` | 同上 |
| `pi/space/i18n.ts` 的 `device.updated` / `device.deleted` | 只被 manage_devices 使用 |

---

## 6. Web 改造清单

| 文件 | 改动 |
|---|---|
| `pages/EnvironmentsPage.tsx` | 对象类型增加 `mobile` / `desktop`：图标（tablet / monitor）、标签、表单字段、secret（token）输入与掩码、校验提示。**名称输入框写入对象的 `label`**（引用键），不再有第二个 payload.name |
| `pages/CaseDetail.tsx` | 平台区新增「移动端」「桌面端」下拉，选项来自**所选环境**的对象（环境变化时下拉重置）；删 `api.executionNodes.list` 依赖 |
| `features/mobile-recorder/MobileRecorder.tsx` | 设备下拉改为「环境的 mobile 对象」（优先用例绑定环境，其次项目默认环境） |
| `pages/DeviceTargetsPage.tsx` / `ExecutionNodesPage.tsx` | **删除** |
| `App.tsx` | 删两条路由与页面导入 |
| `pages/ProjectsHome.tsx` | 删两个导航 IconButton 与 i18n 键引用 |
| `api/client.ts` | 删 `deviceTargets` / `executionNodes` 客户端；case / plan 类型改字段；新增环境对象 probe |
| `i18n/locales/{zh-CN,en-US}/device.json` / `node.json` | **删除** |
| `i18n/locales/*/environments.json` | 新增 `objTypes.mobile` / `objTypes.desktop` + 两种对象的表单文案 |
| `i18n/locales/*/cases.json` | `desktopNodeLabel` → 桌面端/Desktop；`desktopNodeUnbound` / `desktopNoNodesHint` / `desktopNoNodesAction` 同步改名 |
| `i18n/locales/*/projects.json` | 删 `deviceTargets` / `executionNodes` 两个入口键 |
| `i18n/locales/*/mobile.json` | `selectTarget` / `pleaseSelectTarget` 文案改「移动端」 |

---

## 7. 迁移

- prod 已核实 0 行存量；dev 需在动手前复核同样 4 个计数。
- schema 变更经 **drizzle-kit push**（容器启动自动执行，prod 迁移机制即此）落地：删列 + 删表 + 加列 + 加表。
- 无需数据搬迁（没有存量设备/节点要搬进环境）。
- 报告历史行：`device_name` 快照保留原值；`device_target_id` 随列删除消失（不影响历史展示）。

---

## 8. 风险与验证

| 风险 | 应对 |
|---|---|
| 回放链断（用例连不上模拟器 / 桌面机） | 引擎契约改为"解析后传入"必须逐处对齐：`runCase` → `EngineInput` → `mobileEngine` / `desktopEngine`；写集成测试断言解析结果（os/deviceRef/remoteEndpoint/token、host/port/token） |
| 环境对象 label 与既有 web name 语义混淆 | mobile/desktop 的 label 唯一性**按 (环境, 类型)** 判定；引用键各自独立 |
| 计划级覆盖改名遗漏 | `plans.service` / `routes/plans` / `runPlan` / `runCase` 四处一起改；grep `deviceTargetId` 归零 |
| 并行会话改动被卷入 | 每个任务只 `git add` 计划清单里的文件，提交前读 `git diff --cached` |
| dev/prod 旧表残留导致 drizzle push 冲突 | 先复核计数为 0，再 push |

**验证清单**：

1. api 单测：环境对象 mobile/desktop 的 CRUD、label 唯一冲突（同环境同类型撞名 / 跨类型不撞）、token 掩码与留空保留、remoteEndpoint 无 token 报错、desktop 停用拒绝探测。
2. api 单测：`resolveEnv` 的 mobile/desktop 解析（命中 / 空 ref 取默认 / 缺失报错文案）。
3. api 回归：全量 `pnpm test`（当前基线 118 例红是 console capture 类噪声，判定回归按同文件集 before/after 对照）。
4. web 单测：EnvironmentsPage 两种新对象表单渲染与保存；CaseDetail 环境下拉联动。
5. 迁移演练：dev 库 push 后查 `information_schema` 闭环（新列在、旧列不在、旧表不在）。

---

## 9. 不做（本次范围外）

- 不做真机（USB iPhone / Android）接入 —— 设备对象只描述模拟器/虚拟机与远程设备机。
- 不把「远程设备机」做成独立资源 —— 它仍是 mobile 对象的一个字段（`remoteEndpoint` + `token`）。
- 不改用例 `app_ref` 语义（应用包仍属用例）。
- 不做环境对象跨项目共享（环境仍是项目级）。
- 不保留旧页面 / 旧 API 的只读兼容层（存量为 0，直接切换）。

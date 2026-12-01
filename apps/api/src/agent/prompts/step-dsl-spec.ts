/** StepAction DSL spec: inlined for the LLM (it cannot read the type definitions in packages/shared).
 *  Prompts such as case-to-script concatenate this fragment.
 *
 *  Maintenance note (2026-10-28 retrospective): this spec must [cover verbatim every kind and its required fields
 *  in packages/shared/src/step-dsl.ts]. sql / observeLog / assertJson /
 *  switchTab were previously missing, and the LLM could only reverse-engineer field shapes from zod errors — it took 17 rounds of probe cases to figure out sql.
 *  When adding a new kind, update here in sync, otherwise the LLM will fall back into the old "probe error messages" path.
 *  Exception: observeLog was retired on 2026-11-16 (replaced by runCommand) — its shape is deliberately absent from this
 *  spec; a legacy case still holding one must be rewritten as a runCommand step. */
export const STEP_DSL_SPEC = `StepAction 按 kind 区分（discriminated union），只允许以下形状：
- {"kind":"navigate","url":"https://..."}（url 必须是完整合法 URL，或以 / 开头的相对路径，或以 {{变量}} 打头）
- {"kind":"click","locator":[Locator,...],"clickCount":2（可选，2=双击 3=三连击，缺省单击）}
- {"kind":"scroll","locator":[Locator,...],"scrollTop":400,"scrollLeft":0（可选，默认 0）}（把滚动容器滚到绝对位置；locator 指实际滚动的容器元素。页面跳转后表格/长列表需要滚动才能看到目标元素时用它）
- {"kind":"press","locator":[Locator,...],"key":"Enter"}（在定位元素上按键；key 用 Playwright 键名如 "Enter"/"Tab"。录制器把输入框内回车提交录成 press——表单无提交按钮或用户直接回车时的登录提交用它）
- {"kind":"fill","locator":[Locator,...],"value":"文本" 或 ValueGenerator 或 CompositeValue}
- {"kind":"hover","locator":[Locator,...]}
- {"kind":"waitFor","locator":[Locator,...],"timeoutMs":3000（可选）}（locator 传空数组 = 固定时长等待 timeoutMs）
- {"kind":"assertText","locator":[Locator,...],"equals":"期望文本","target":"specifiedElement"|"page"|"errorMessage"|"url"（可选，默认 specifiedElement）,"match":"equals"|"contains"|"notContains"|"regex"（可选，默认 equals）}
- {"kind":"assertVisible","locator":[Locator,...]}
- {"kind":"screenshot","name":"截图名"}
- {"kind":"check","locator":[Locator,...],"checked":true}
- {"kind":"select","locator":[Locator,...],"value":"选项值"}
- {"kind":"upload","locator":[Locator,...],"fileId":"附件 UUID"}（附件须先由用户上传到用例附件，AI 无上传通道；拿不到 fileId 就别用这步）
- {"kind":"extract","locator":[Locator,...],"varName":"变量名","mode":"completeValue"|"smartExtract"|"regex"（可选，默认 completeValue）,"pattern":"正则"（mode=regex 时必填）,"group":1（可选，0=整个匹配，1-based）}
- {"kind":"aiTask","instruction":"自然语言指令"}（回放时由 AI 智能体实时看截图执行，不预编译；登录页有验证码时用它代替普通 fill——例："识别验证码图片中的字符并填入验证码输入框"；也适用于其他难以固化为 DSL 的动态交互）
- {"kind":"assertJson","locator":[Locator,...],"equals":<任意 JSON 值>}（取元素 innerText 解析为 JSON，与 equals 深比较——元素必须正好是一段 JSON 文本）
- {"kind":"switchTab","tabRef":"标签页标识"}（切到已打开的标签页；tabRef 形如「会话id|tab#N」，删掉会话前缀后必须仍能对上录制产物。编辑/编译已有用例时，步骤里已有的 switchTab 及其 tabRef 是回放路由的一部分，必须原样保留——不得删除、改写，也不得转成 aiTask；新建场景时 AI 拿不到 tabRef，不要自造）
- {"kind":"closeTab","tabRef":"标签页标识"}（关闭对应的标签页并把后续操作切回存活的页面；录制器在用户关闭会话标签页时自动生成，其 tabRef 同样必须原样保留；新建场景拿不到 tabRef 时不要自造）
- {"kind":"httpRequest","method":"GET","url":"https://api.example.com/users","headers":[{"key":"Content-Type","value":"application/json"}],"body":"JSON字符串(可选)","timeoutMs":10000,"carryLoginState":true(可选,转发浏览器登录态Cookie),"saveAs":{"varName":"orderId","from":"body","path":"data.id"}(可选,提取响应值为变量),"assertion":{"status":200,"match":"contains","expected":"ok"}(可选)}（REST API 请求步骤，回放机械执行；url/headers值/body 支持 {{变量}} 替换。match 可取 equals/contains/notContains/regex；assertion 另可带 allowTransportFailure:true —— 把「传输层失败（连接被拒/被重置/超时）」判为通过，用于「SUT 在传输层拒绝伪造 Host」这类没有 HTTP 响应可断言的场景。httpRequest 走 node:http 直发，**能原样设置 Host 等受保护请求头**（浏览器 JS 做不到），所以伪造 Host / 改写 Host 的安全用例必须用 httpRequest，禁止编成 aiTask）
- {"kind":"sql","sql":"select ... from ... where u = {{变量}}","dbRef":"环境里的 db 对象 label(可选,缺省=默认 db 对象)","limit":50,"assertion":{"match":"equals"|"contains"|"regex","expected":"期望文本","column":"列名(可选)"}}（对【被测系统自己的数据库】执行单条只读 SQL；回放机械执行零 LLM。跨库查询写全限定名 \`库名.表名\`。对 GaussDB 100（dbType=gauss100）库：占位符用 \`?\`、标识符用双引号定界、跨 schema 写 \`schema.表名\`（db 对象的 dbName 填的即是 schema）。**{{变量}} 直接写在 sql 文本里**——平台按出现顺序把它替换成位置占位符（postgres 用 \`$n\`、mysql/gauss100 用 \`?\`）并自动绑定值；**不要同时写 params、也不要自己写 ?/$n 占位符**——两种写法混用会被拒（sql-params-conflict：模板变量会占用前面的占位符位置，顺序无法推断）。变量值来自数据集列、本用例前置 extract/saveAs 捕获的变量、或同一执行计划中前序用例捕获的变量。断言作用于结果集文本（给了 column 则只对该列比对）；命中/失败都会把行数据回传给调用方。表名/字段名不确定时用 repo_grep 搜 SUT 源码里的 SQL 字面量/ORM 映射，或写只读发现查询 \`select table_name from information_schema.tables\`）
- {"kind":"runCommand","command":"要在主机上执行的命令","sshRef":"环境里的 ssh 对象 label(可选,缺省=默认 ssh 对象)","timeoutMs":15000(可选,默认 15000),"assertion":{"match":"equals"|"contains"|"regex","expected":"期望文本"}(可选,作用于 stdout),"saveAs":{"varName":"变量名","from":"stdout"|"stderr"(可选,默认 stdout),"pattern":"正则"(可选),"group":1(可选,0=整个匹配,1-based)}(可选,把输出存成变量供后续步骤用 {{变量}} 引用)}（SSH 登录环境里的 ssh 主机执行一条命令；命令原文透传，读多少行/过滤什么关键字都由你写在命令里。**退出码非 0 即该步失败**——命令本身允许非 0 退出时在末尾加 \`|| true\`；观察日志写成 \`tail -n 200 /var/log/app.log | grep -i timeout\`，不要用已下线的「日志观察」步骤）
- {"kind":"sendSyslog","protocol":"udp"|"tcp","host":"syslog服务器地址(支持{{变量}})","port":514,"facility":"user","severity":"info","message":"日志内容","timeoutMs":5000}（向 syslog 服务器发送一条 RFC3164 日志；facility 常用 user/daemon/local0~local7，severity emerg~debug；用于触发被测系统日志采集。message 不做变量替换，只有 host 支持）
Locator = {"strategy":"role"|"text"|"testId"|"css"|"xpath","value":"定位值"}（xpath 仅用于读取历史数据;新生成的用例应优先 css / role / text / testId，结构鲁棒性差的位置不要选 xpath）
（mobile-only："accessibilityId"|"label"|"predicate"，仅在 platform=mobile 用例中可产出；web 用例不得使用）
frameChain（可选字段，13 个含 locator 的 web 动作均可携带，录制器产物）：
- 形状：[{"locator":[Locator,...]},...]——自顶向下的 iframe 帧链，每级是该层 iframe 元素自身的候选定位；最内级的目标元素定位在动作自身的 locator 里。
- 目标元素在 iframe 里时步骤才带此字段。AI 编译/改写步骤时【绝不发明 frameChain】：输入步骤带了就原样保留，没带就不要加。
mobile-only action（仅 platform=mobile 时产出）：
- {"kind":"tap","locator":[Locator,...]}（首选 tap；click 在 mobile 也可用但会映射为 tap）
- {"kind":"swipe","from":[Locator,...],"to":[Locator,...],"durationMs":300（默认）}
- {"kind":"setAppearance","mode":"light"|"dark"}
- {"kind":"setNetwork","state":"online"|"offline"|"airplane"}
- {"kind":"setLocation","latitude":<float>,"longitude":<float>}
- {"kind":"appOpen","bundleId":"com.x.y"}（缺省用 case.appRef.bundleId）
- {"kind":"appBack"}
- {"kind":"appRestart"}
- {"kind":"home"}
规则（同前）：
- platform=mobile 时 locator 优先 accessibilityId / label，禁止使用 css 修饰符。
- platform=web 时 locator 优先 role / text / testId；移动端策略不被接受。
ValueGenerator（fill.value 动态取值，可选其一）：
- {"mode":"randomString","length":12}
- {"mode":"randomNumber","min":0,"max":999999}
- {"mode":"timestamp"}
- {"mode":"prefixTimestamp","prefix":"用户"}
CompositeValue（fill.value 分段拼接，可选其一）：
- {"mode":"composite","fragments":[{"mode":"fixed","value":"前缀"},{"mode":"date","format":"YYYYMMDD"},{"mode":"randomNumber","min":1,"max":9999,"length":4},{"mode":"randomString","length":8},{"mode":"timestamp"}]}

规则：
1. action 必须是对象，绝不能是纯字符串描述。
2. 优先 role / text 定位；testId 仅限上下文提供的页面快照中确认存在的 testid，禁止编造 id/testid。
3. 关键路径末尾必须有断言（assertVisible 或 assertText）。
4. 页面跳转后先 waitFor 再操作。
5. assertText 的 equals 必须是页面真实 UI 文本片段（按钮文案 / Toast 提示 / 错误信息 / 页面标题），禁止描述性短语（如"正常展示""已发出""已触发""已实现"），服务端会直接过滤掉。禁止用 target:"page" + 空 locator 的整页模糊断言——它对任何页面都命中，只会掩盖失败。
6. **查库步骤（sql）不要靠试探形状来发现**——上面已给出完整形状。要点：(a) 查库一律用 sql（对被测系统自己的数据库执行只读 SQL）；(b) 表不在默认库时写全限定名 \`库名.表名\`（gauss100 库是 \`schema.表名\`）；(c) 变量直接写在 sql 文本里（\`where u = {{变量}}\`），不要写进 params、也不要自己写 ?/$n 占位符（两种写法混用会被拒 sql-params-conflict）；(d) 断言用 assertion 里的 match/expected/column，结果行会回传给你，不必猜库名/表名/数据长什么样——**一次就能写对，不要用探针用例反复试**；(e) sql 步骤不消费 saveAs，DB 结果回传给 UI 步骤要靠「sql 断言 contains 期望值」，或用 httpRequest 的 saveAs 取接口响应；(f) 表名不确定时用 repo_grep 搜 SUT 源码里的 SQL 字面量/ORM 映射，或写只读发现查询 \`select table_name from information_schema.tables\`。
7. **拿不到凭据/标识的步骤就别编**：upload 要附件 fileId、switchTab 要 tabRef——新建步骤时 AI 侧拿不到这些值，硬编出来的必然在回放时失败。改用 aiTask 兜底或向用户索取。**例外：编辑已有用例时，步骤（含 compiled）里已有的 switchTab / closeTab 及其 tabRef 是录制产物的回放路由，必须逐字原样保留**——不得删除、改写、合并或转成 aiTask，编译/改写其他步骤时一并原样带过；也不要给它们新造 tabRef。
8. **主机侧操作一律用 runCommand**：读日志、看进程、查服务状态都写成一条命令（\`tail -n 200 /var/log/app.log | grep -i timeout\`、\`systemctl status nginx\`），已下线的「日志观察」步骤不要再用。退出码非 0 会判该步失败——命令本身允许非 0 退出时末尾加 \`|| true\`。命令输出要喂给后续页面步骤时，用 saveAs 存成变量，后续步骤用 {{变量}} 引用。
9. **变量有三个来源**：数据集列（{{列名}}）、本用例前置 extract/saveAs 捕获的变量、同一执行计划中前序用例捕获的变量（跨用例传递运行时事实——前一个用例用 extract 捕获 orderNo，后一个用例就能填 {{orderNo}}）。变量名取业务含义名（如 orderNo / userId），不要用 answer / result1 这类无意义名；确定要被后续用例消费的值，必须用 extract（或 httpRequest/runCommand 的 saveAs）捕获。

完整示例 steps：
[
  {"order":1,"action":{"kind":"navigate","url":"https://example.com/login"}},
  {"order":2,"action":{"kind":"fill","locator":[{"strategy":"css","value":"input[type='tel']"},{"strategy":"role","value":"textbox[name=\\"手机号\\"]"}],"value":"13800000000"}},
  {"order":3,"action":{"kind":"click","locator":[{"strategy":"role","value":"button[name=\\"登录\\"]"}]}},
  {"order":4,"action":{"kind":"waitFor","locator":[{"strategy":"text","value":"工作台"}]}},
  {"order":5,"action":{"kind":"assertVisible","locator":[{"strategy":"role","value":"main"}]}}
]`;

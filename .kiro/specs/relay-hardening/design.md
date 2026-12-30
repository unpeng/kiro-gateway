# 设计：中转站加固（2.1.1，第一批）

工作区：`d:\Repository\kiro-gateway`。基线是 2.1.0 工作树（未提交，`git status` 见派发指令）。以下行号以 2.1.0 工作树为准，动手前用 grep 重新定位。

## 1. relay.js

### 1.1 流收尾（R1）
- `pumpStream` 里的 `done(clean)`（约 1664–1690）：
  - 新增判据 `const complete = clean && converter.sawMessageStop`。`AnthropicStreamConverter` 加一个 `sawMessageStop` 字段，在 `message_stop` 事件上置为 true。
  - 客户端还在且 `!complete` 时：不调 `flush()`、不调 `finish()`，写 `encodeException("InternalServerException", { message })`。message 按原因区分：上游报错用原来的 `converter.upstreamError`；断流写「中转站连接中断」；没有 `message_stop` 就结束写「中转站回复不完整」。然后 `res.end()`。
  - `complete` 时保持现状：先 flush 再 finish。
  - 统计：`endOnce(complete && !converter.upstreamError || clientClosed)`。客户端断开不计失败（E3）。
  - 响应头之前客户端断开的分支（约 1576–1582）同样不计失败，与上面一致。
- `body.on("end")` 进入 `done(true)` 之前，先把 `buffer` 里剩余的非空内容当作最后一行交给 `processLine`（N1）。
- `message_stop` 之后的 `gateway_usage` 照常解析，积分逻辑不动。
- `message_stop` 之后又收到 `error` 时，已经完整，不改成 exception（L12），只记日志。

### 1.2 x-session-id（R2）
`/^[\x21-\x7e]{1,64}$/.test(convId)` 为 true 且 `convId !== "unknown"` 时才带上这个头。

### 1.3 Key 脱敏（R2）
新增 `redactKey(text)`：中转站 Key 非空且长度 ≥ 8 时，把 Key 的所有出现替换成 `***`。以下位置都要套用：
- `sendKiroError` 的 detail；
- 非 2xx 日志里的 `errText`；
- `getJson` 和模型列表错误日志里的 `text.slice`；
- `shortErr` 的返回值。

### 1.4 max_tokens（R3）
- `buildAnthropicRequest` 和 `applyEffort` 都执行完、上游模型名已确定后，统一调一次新函数 `clampMaxTokens(body)`：
  - 在 `_modelCache` 里按 `body.model` 查 `maxOutputTokens`，大于 0 时取 `min`。
  - 截断后如果 thinking 开着，重新用 `setThinkingBudget` 保证预算 < `max_tokens − 4096`，且 ≥ 1024。预算放不下时关闭 thinking，并记一条日志。
- 默认值仍是配置值（E5）。

### 1.5 input_schema（R3）
`const input_schema = { ...(isPlainObject(schema) ? schema : {}), type: "object" }; if (!isPlainObject(input_schema.properties)) input_schema.properties = {};`

### 1.6 output_config（R3、E8）
`applyEffort` 只有在既没有改用档位变体模型、也没有设置 thinking 预算时，才保留 `output_config: { effort }`。其余情况把它删掉。

### 1.7 非 SSE 2xx 与 413（R4）
- `handleGenerate` 拿到 2xx 后，如果 `content-type` 不含 `text/event-stream`：
  - 用 `readBody` 读出响应体；
  - 尝试解析出 `error.message` 或 `message`；
  - 交给 `sendKiroError(502, text)`。按现有映射，502 会变成 500 InternalServerException。
  - 统计计为失败。
- `sendKiroError`：`upstreamStatus === 413` 时，直接走 `CONTENT_LENGTH_EXCEEDS_THRESHOLD` 分支。

### 1.8 意图分类（R5）
`isIntentClassifierRequest` 只检查 `conversationState.currentMessage.userInputMessage.content`。`allUserContents` 和 `findClassifierContent` 如果不再被使用，就删掉。

### 1.9 测试导出
`module.exports` 为测试导出 `AnthropicStreamConverter`（已有），新增导出 `clampMaxTokens`。导出名照现有风格写。

## 2. extension.js

### 2.1 配置只认全局（R6）
- `get(key, def)` 改为：
  ```js
  const v = cfg().inspect(key)?.globalValue;
  return v === undefined ? def : v;
  ```
  所有调用方不用改。
- `onDidChangeConfiguration` 照旧监听。工作区值变化导致事件触发时，读到的全局值没变，行为自然不变。
- package.json 的每个 `kiroGateway.*` 属性加 `"scope": "application"`。加上：
  ```json
  "capabilities": {
    "untrustedWorkspaces": {
      "supported": "limited",
      "restrictedConfigurations": [<全部 kiroGateway.* 键>]
    }
  }
  ```
  `codewhisperer.config.*` 是 Kiro 的键，不加 scope。

### 2.2 来源校验（R7）
- 在 `ProxyServer._dispatch` 里，处理完 `HEALTH_PATH` 和 `YIELD_PATH` 分支之后、`srv._yielded` 判断之前，调用 `rejectForeign(req, res, this.port)`。
- 拒绝规则：`req.headers.origin` 存在，或者 `req.headers.host` 不在 `{127.0.0.1, localhost, [::1]}` × `{this.port}` 这个集合里。
- 被拒绝的请求返回 `403 {"message":"forbidden"}` 并关闭连接。
- 日志按「原因 + 平面」做节流，每 60 秒最多一条。
- `this.port` 用的是本服务器实际绑定的端口，递增之后也是对的。
- 待命窗口把请求转交给持有者时（`_passToHolder`），Host 头原样转发，由持有者做校验。所以 `_passToHolder` 要在 `rejectForeign` 之后执行，不能跳过校验。

### 2.3 端口递增（R8、E6）
- `ProxyServer` 新增几项：
  - `basePort`：配置端口；
  - `port`：当前尝试或实际使用的端口；
  - `plane`：`"krs"` 或 `"cps"`；
  - `avoid()`：回调，返回本窗口另一平面当前的端口。
- `_tryBind` 遇到 EADDRINUSE 时执行 `probeHolder()`：
  - 对方是同类、且 `info.plane === this.plane` → 在这个端口待命（与现有逻辑一致）。
  - 其他情况 → `this.port = 下一个候选端口`，立即重试绑定（不等 3 秒）。
  - 下一个候选端口：从当前端口 +1 起，跳过 `avoid()` 的值。
  - 从 `basePort` 起累计试满 20 个都失败，就设为 `conflict`，记日志，然后回到 `basePort`，按现有的 3 秒重试节奏重新扫。
- 兼容旧版本：`holderInfo()` 新增 `plane` 字段。对方 info 里没有 `plane` 字段（2.0.x 或 2.1.0）时，只有在 `port === basePort` 的情况下才认作同平面的同类。
- 待命期间的 3 秒重试，从当前待命的端口开始，不回到 `basePort`。持有者退出后，本窗口就在同一个端口接管。
- 新增 `onPortChanged` 回调：端口绑定成功、进入待命、让位后重新绑定，都会调用它。宿主在回调里排一次 `applyState({ silent: true })`。
  - 这一步顺带修了 B10：conflict 解除、绑定成功之后，会重新同步端点。
  - 要防重入：已经有一次排队时不再重复排。
- `syncEndpoints` 写端点时，用两个 server 的实际端口（`krsServer.port` / `cpsServer.port`），不再用 `getRelayPorts()`。`waitUntilReachable` 探测的也是实际端口。
- 待命窗口写入的是持有者的端口。同一用户的所有窗口写出的端点因此一致，不会互相覆盖成不同的值。

### 2.4 精确判断本机端点（R9）
- 新函数 `isOwnEndpoint(e)`：
  ```js
  try { u = new URL(e.endpoint) } catch { return false }
  ```
  hostname 属于 `{127.0.0.1, localhost, [::1]}`，并且端口满足下面任一条件时返回 true：
  - `krsBase ≤ port < krsBase + 20`；
  - `cpsBase ≤ port < cpsBase + 20`。
- `pointsToLocal(list)` 改为 `Array.isArray(list) && list.some(isOwnEndpoint)`。名字保持 `pointsToLocal`，或者整体改名为 `pointsToGateway`（全仓库同步修改），二选一，开发时定。

### 2.5 占位 profile（R10）
- `_applyStateImpl`：把 `if (_serving && !serving) forgetPlantedProfile();` 改成 `if (!serving) forgetPlantedProfile();`。
- `forgetPlantedProfile` 找不到文件时不记日志，避免每次 apply 都刷屏。它已有的「不是占位，保留」日志改成只在 arn 变化时记一次。
- `_serving` 如果不再有其他用途，就删掉。

### 2.6 通知不阻塞（R10）
`_applyStateImpl` 末尾的 `await vscode.window.showInformationMessage(...)` 改成不等待：
```js
vscode.window.showInformationMessage(...).then((pick) => {
  if (pick === confirm) vscode.commands.executeCommand("workbench.action.reloadWindow");
});
```

### 2.7 自动放行删除校验（R11）
`removeAutoAllowRule`：在 marker 后面定位到列表项后，用已有的 `parseRuleItems` 或等价解析，读出这一项的键值。只有 `capability === "all"`、`effect === "allow"`，并且没有其他键时，才删除这一项和 marker。否则只删 marker，并记一条日志「自动放行标记后不是插件写入的规则，只移除标记」。

## 3. package.json

- 按 §2.1 加 `scope` 和 `capabilities`。
- `activationEvents`: `["*"]`。
- `version`: `2.1.1`。
- `package` 脚本里的 `--allow-star-activation` 保留。

## 4. 文档

- CHANGELOG 在最上面新增 `## 2.1.1 — <当天日期>`，按 requirements R13 写，用英文。
- README 两份：
  - 在设置相关段落补一句：设置只认用户设置，工作区设置不生效。
  - 在「Several windows / 多窗口」一节补端口递增规则和日志里的标识。
  - 补一句：本机代理只接受 Kiro 自己发出的请求，浏览器页面的请求会被拒绝。

## 5. 验证

- `node --check extension.js relay.js`。
- `%TEMP%\kk-work\test-220-midstream-error.js`：断流、截断相关的断言会因 R1 失效，按新行为更新这部分。其余错误映射的断言不能动。每处修改都要在报告里列出来。
- 新增 `%TEMP%\kk-work\test-211-relay.js`，覆盖：
  - R1 的五个验收点；
  - R2；
  - R3：max_tokens 截断、schema 透传、output_config 三种模式；
  - R4：200 + JSON、413；
  - R5。
  - 用假中转站，端口 29900 以上。可以复用 `%TEMP%\kk-work\review-210\repro.js` 的写法。
- 扩展 `%TEMP%\kk-work\test-210-host.js`，或新增 `test-211-host.js`，覆盖：
  - R6：workspaceValue 不生效；
  - R7：Origin/Host 拒绝与放行；
  - R8：无关 server 占住端口时递增，端点写入实际端口；两个实例识别持有者；
  - R9：三个用户端点保持不变，本插件端点会被恢复；
  - R10：占位 profile 被删除，真实 profile 保留；通知不阻塞；
  - R11。
  - 沙箱端口用 29830 起，无关占用用 29830 本身。
- `npm run package`：VSIX 内容与工作树一致，`package.json` 带 scope。
- 换行：CRLF 文件改完后 `\n` 与 `\r\n` 计数相等。

## 6. 改文件注意事项

与 `.kiro/specs/relay-only/design.md` §7 相同：
- CRLF 文件用单行锚点或 Python 脚本修改；
- 不用 PowerShell Set-Content；
- 临时脚本放在 `%TEMP%\kk-work\`。

## 7. 第一轮审查后的修订（用户 2026-12-30 回复「按照建议」确认）

### 7.1 旧版直连端口不识别（审查 B1，决定：不补）
直连没有用户使用过，按「不留兼容层」不识别 2.0.20 的 19820/19821。`isOwnEndpoint` 保持「中转站配置端口起各 20 个」。`test-210-host.js` 保持开发改过的 29830/29831 版本。不改代码。

### 7.2 收到 message_stop 即完整（审查 N2）
`pumpStream` 的 `done`：`complete = converter.sawMessageStop && !converter.upstreamError`，不再要求 `clean`。收到 `message_stop` 之后 socket 断开（例如等 `gateway_usage` 期间），照常 flush + finish，计为成功。没收到 `message_stop` 的判定不变。

### 7.3 EACCES 继续递增（审查 N5）
`ProxyServer._tryBind` 的错误分支：`EACCES` 与「EADDRINUSE 且不是同平面同类」同样处理，取下一个候选端口立即重试；20 个都失败才进 conflict，回到 `basePort` 按 3 秒节奏重扫。其他错误码保持现状。

### 7.4 effort 预算默认值只有一处（审查 N9）
`relayPrefs()` 的 `effortBudgets`：用 `{ ...(cfg().inspect("relayEffortBudgets")?.defaultValue || {}), ...(全局值 || {}) }`，删除 extension.js 里硬编码的档位默认值。可以给 `get()` 旁边加一个 `getMerged(key)` 辅助函数，只给这一个对象型配置用。

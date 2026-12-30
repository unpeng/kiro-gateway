# 任务：中转站加固（2.1.1，第一批）

工作区：`d:\Repository\kiro-gateway`。只改工作树，不提交。细节以 `design.md` 为准。

- [x] 1. relay.js 流收尾
  - 改哪里：`pumpStream` 的 `done`、`body.on("end")` 剩余行处理、`AnthropicStreamConverter.sawMessageStop`、统计口径（design §1.1）。
  - 完成判据：满足 requirements R1 的 5 条验收。
  - 验证：`test-211-relay.js` 的 R1 用例；`test-220` 的非断流断言不变并全部通过。

- [x] 2. relay.js 请求与错误
  - 改哪里：x-session-id 校验、`redactKey`、`clampMaxTokens`、input_schema 透传、output_config、非 SSE 2xx、413、意图分类只看当前消息（design §1.2–§1.8）。
  - 完成判据：满足 R2–R5 的验收。
  - 验证：`test-211-relay.js` 对应用例。

- [x] 3. extension.js 配置只认全局 + package.json
  - 改哪里：`get()`；package.json 加 scope、capabilities，`activationEvents` 只留 `"*"`，version 改为 2.1.1（design §2.1、§3）。
  - 完成判据：满足 R6、R12 的验收；package.json 是合法 JSON。
  - 验证：host 测试的 R6 用例；用 Python 解析 package.json，确认每个 `kiroGateway.*` 都有 `scope: application`。

- [x] 4. extension.js 来源校验
  - 改哪里：`ProxyServer._dispatch` 加 `rejectForeign`，日志节流（design §2.2）。
  - 完成判据：满足 R7 的验收。
  - 验证：host 测试的 R7 用例。

- [x] 5. extension.js 端口递增
  - 改哪里：`ProxyServer` 的 basePort/plane/avoid/递增扫描、`holderInfo.plane`、`onPortChanged` 触发 applyState、`syncEndpoints` 改用实际端口（design §2.3）。
  - 完成判据：满足 R8 的验收；旧版本持有者（无 plane 字段）在配置端口上仍被识别为同类。
  - 验证：host 测试的 R8 用例，包括双实例。

- [x] 6. extension.js 端点判断、占位 profile、通知、自动放行
  - 改哪里：`isOwnEndpoint`、`pointsToLocal`、`forgetPlantedProfile` 的调用时机与日志、通知不 await、`removeAutoAllowRule` 校验（design §2.4–§2.7）。
  - 完成判据：满足 R9、R10、R11 的验收。
  - 验证：host 测试对应用例。

- [x] 7. 文档
  - 改哪里：CHANGELOG 新增 2.1.1 条目，README 两份（design §4）。
  - 完成判据：CHANGELOG 标题是 `## 2.1.1 — YYYY-MM-DD`；README 写明三条新规则。
  - 验证：grep。

- [x] 8. 整体验证
  - 按 design §5 逐项执行，`npm run package`，检查换行。
  - 完成判据：全部通过；报告里分列「已验证」和「未验证」。真实 Kiro 的端到端验证（尤其是 R7 里 kiro-agent 实际发出的 Host 头）列为未验证。

## 审查返工（第 1 轮，用户 2026-12-30 确认）

- [x] 9. 按 design.md §7 修订
  - 改哪里：
    - `relay.js` 的 `pumpStream` `done`：`complete = sawMessageStop && !upstreamError`（§7.2）；
    - `extension.js` 的 `ProxyServer._tryBind`：EACCES 继续递增（§7.3）；
    - `extension.js` 的 `relayPrefs` effortBudgets 读 package.json 默认值，删硬编码（§7.4）。
    - §7.1 不改代码。
  - 完成判据：
    - `test-211-relay.js` 新增「message_stop 后断开 → 完整、failed=0」「message_delta(max_tokens)+message_stop 末行无换行 → MAX_TOKENS 且无 exception」两例并通过；
    - `test-211-host.js` 新增「basePort 绑定报 EACCES → 递增到下一个端口并写入端点」一例（可用桩模拟 listen 报 EACCES）并通过；
    - effortBudgets 未设全局值时面板仍得到 package.json 的五档默认值；
    - 原有测试全部仍通过。
  - 验证：`node --check`；`test-220`、`test-210-host`、`test-211-relay`、`test-211-host`；`npm run package`；CRLF 计数。

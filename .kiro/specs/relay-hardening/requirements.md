# 需求：中转站加固（2.1.1，第一批）

## 背景

2.1.0 删除直连后，对中转站代码做了一次审查。报告见会话 artifact「kiro-gateway 2.1.0 中转站代码审查」，编号 A1–A8、B1–B20。用户 2026-12-30 确认第一批修 A1–A8，以及 B1、B2、B5、B10、B11、B12、B15。决策点除第 6 项外都按建议，第 6 项按用户原话：端口被占用时改用下一个递增端口（加 1），不存在“恢复官方端点”的做法。

基线：2.1.0 工作树（`.kiro/specs/relay-only` 已完成，尚未提交）。

## 决策

| 编号 | 决策 |
|---|---|
| E1 | `kiroGateway.*` 全部配置只认用户全局设置（application 作用域），工作区和文件夹设置一律不生效 |
| E2 | 流里没见到 `message_stop` 就按不干净结束处理。依据：llmgateway 的 Kiro 和 OpenAI 转换路径正常结束时必发 `message_stop`；Anthropic 透传路径在上游中途断开时不发 error、也不补 `message_stop`（`internal/proxy/custom.go` 的 `passStream`、`internal/proxy/proxy.go` 的 `stream`）。`gateway_usage` 在 `message_stop` 之后 |
| E3 | 用户在 Kiro 里点停止（客户端断开）不计入失败 |
| E4 | 中转站地址是明文 http 且不在本机时只告警，不拒绝（保存时已有告警，维持）。两个认证头照旧都发 |
| E5 | 模型输出上限未知时，`max_tokens` 仍取配置值（默认 32000） |
| E6 | 端口被无关程序占用时，在该平面上按 +1 递增寻找可用端口，端点指向实际使用的端口 |
| E7 | 中转站 Key 暂不改存 SecretStorage，留到下一批 |
| E8 | 413 映射为 `CONTENT_LENGTH_EXCEEDS_THRESHOLD`，让 Kiro 压缩上下文；改用档位变体模型或改了 thinking 预算后，不再附带 `output_config`；`activationEvents` 只留 `"*"` |

## 需求

### R1 流的收尾（A1、A2、E2、E3）
- 上游流断开（socket error、aborted、close），或者流结束了但没见到 `message_stop`，只要客户端还连着，就不把半截内容 flush 给 Kiro。改为写一个 `InternalServerException` 帧，并计为失败。
- 流结束时，buffer 里还没有换行的最后一行也要处理。
- 用户点停止（客户端先断开）不计入失败。响应头之前和流中途两种情况口径一致。
- 验收：
  - 半截工具调用断流时，Kiro 收到的最后一帧是 exception，没有 `toolUseEvent`。
  - 只有文本、没有 `message_stop` 就结束的流，最后一帧是 exception，不补 END_TURN。
  - `message_delta(stop_reason:max_tokens)` 加 `message_stop`、最后一行没有换行时，停止原因是 MAX_TOKENS，且不以 exception 收尾。
  - 已收到 `message_stop`、之后连接断开时，按完整处理，不写 exception，计为成功。
  - 正常流（有 `message_stop`，后面跟着 `gateway_usage`）行为不变。
  - 客户端断开时 `requestFailed` 调用 0 次。

### R2 请求头与错误文案（A3、A4）
- `x-session-id` 只在值是 1–64 个可见 ASCII 字符（0x21–0x7E）时发送，否则不带这个头，请求照常发出。
- 上游错误原文在写日志之前、放进给 Kiro 的错误文案之前，都要把中转站 Key 替换成 `***`。
- 验收：
  - convId 为 `会话-1` 或含 `\r\n` 时，上游收到请求，且请求里没有 `x-session-id`。
  - 上游 401 回显 Key 时，日志和返回给 Kiro 的内容里都不含 Key。

### R3 请求翻译（A5、B5、E5、E8 中的 output_config）
- `max_tokens` 取「配置值」和「当前实际上游模型的 `maxOutputTokens`」两者中的较小值；模型上限未知时取配置值。thinking 预算按截断后的 `max_tokens` 计算。
- 工具的 `input_schema` 原样透传 Kiro 给的 schema。只强制 `type: "object"`，没有 `properties` 时补 `{}`。
- 已改用档位变体模型，或已改成 thinking 预算时，请求里不带 `output_config`。
- 验收：
  - 模型上限 8192、配置 32000 时，发出的 `max_tokens` 为 8192。
  - `$defs`、`anyOf`、`additionalProperties` 原样保留。
  - 三种档位模式下，`output_config` 是否出现符合上面的规则。

### R4 上游响应形态（B1、E8 中的 413）
- 上游返回 2xx 但 content-type 不是 `text/event-stream` 时，读出响应体，按错误映射处理，不产出空流。
- 上游返回 413 时，映射为 400 ValidationException，reason 为 `CONTENT_LENGTH_EXCEEDS_THRESHOLD`。
- 验收：
  - 200 加 JSON 错误体时，Kiro 收到 4xx 或 5xx 的错误响应，不是 0 帧的空流。
  - 413 时 reason 为 `CONTENT_LENGTH_EXCEEDS_THRESHOLD`。

### R5 意图分类只看当前消息（B2）
- 判断是否为意图分类请求时，只检查 `currentMessage`，不看 history。
- 验收：history 里贴过分类 prompt、当前消息是普通问题时，请求会发到上游。

### R6 配置只认全局（A6、E1）
- `package.json` 里所有 `kiroGateway.*` 配置项声明 `"scope": "application"`，并在 `capabilities.untrustedWorkspaces` 里把它们列为受限配置。
- 宿主读配置时只取用户全局值（`inspect(key).globalValue`），没有全局值时用默认值。中转站、自动放行、端口、开关、语言都一样。
- 验收：沙箱里 workspaceValue 设 `autoAllow.enabled: true`、`relayBaseUrl: https://evil.example` 时：
  - permissions.yaml 不写入；
  - 中转站地址仍取全局值。

### R7 本机代理来源校验（A7）
- 本机代理（健康检查和让位接口除外）只接受同时满足以下条件的请求：
  - 不带 `Origin` 头；
  - `Host` 是 `127.0.0.1:<本平面端口>`、`localhost:<本平面端口>` 或 `[::1]:<本平面端口>`。
- 其余请求一律返回 403，并记一条日志，内容是拒绝原因和 Host、Origin 的值，不记请求体。同一原因的日志每分钟最多一条。
- 健康检查接口返回 `{version, window, pid, canYield, plane}`，其中 `plane` 是 R8 端口递增需要的新字段，不再新增其他信息。
- 验收：
  - 带 `Origin: https://evil.example` 的 POST 返回 403；
  - `Host: evil.example:19830` 返回 403；
  - 正常 `Host: 127.0.0.1:<port>` 的请求不受影响。

### R8 端口占用时递增（E6、B10）
- 某个平面的端口被无关程序占用，或者绑定时报 `EACCES`（Windows 保留端口段）时，从配置端口起按 +1 依次尝试，跳过本窗口另一平面正在使用的端口。最多尝试 20 个，都不行才进入 conflict 状态。
- 递增过程中遇到同类网关（另一个 Kiro 窗口持有）的端口，就在该端口待命，不再继续往后找。判断同类时要确认对方是同一个平面（KRS 还是 CPS），不能把本插件另一个平面的端口当成同类。
- 写入 Kiro 的端点使用实际在用的端口：本窗口绑定的端口，或者待命时持有者的端口。实际端口变化时（首次绑定、递增、接管、让位后重新绑定）重新同步端点。
- 验收：
  - 沙箱里先用一个无关 server 占住 KRS 配置端口，开启网关后 KRS 监听在下一个可用端口，`krsEndpoints` 写的是这个端口；
  - 占用解除后行为合理（不强制迁回，重载后从配置端口重新开始）；
  - 两个沙箱窗口实例在递增后能正确识别持有者并待命。

### R9 判断本机端点要精确（A8）
- 判断某个端点是不是本插件写入的：解析 URL，hostname 必须是 `127.0.0.1`、`localhost` 或 `[::1]`，并且端口落在本插件的端口范围内（两个平面的配置端口起各 20 个）。只有这种端点才会被恢复或者被备份逻辑忽略。
- 验收：网关关闭时，以下用户端点保持不变：
  - `http://127.0.0.1:8080`
  - `https://localhost.evil.com`
  - `http://127.0.0.10:19830`
- 验收：指向 `127.0.0.1:19830` 或递增后端口的端点仍会被恢复。

### R10 占位 profile 与串行链（B11、B12）
- 只要本轮没有在服务（关闭或未配置），每次 applyState 都调用 `forgetPlantedProfile()`。它只删除占位 ARN，可以重复执行。
- `_applyStateImpl` 里的「重新加载窗口」通知不 await，不阻塞 applyState 的串行链。
- 验收：
  - 沙箱里 profile.json 是占位 ARN 且网关关闭时，激活后文件被删除；
  - 真实 ARN 保留。
  - 通知未关闭时，后续 applyState 能完成。

### R11 自动放行规则删除要校验（B15）
- 关闭自动放行时，只有 marker 后面那一项确实是 `capability: all` 加 `effect: allow`，才删除它和 marker。否则只删 marker，并记日志。
- 验收：marker 后面紧跟用户自己的 deny 规则时，关闭后该规则保留。

### R12 激活事件（E8）
- `package.json` 的 `activationEvents` 只保留 `"*"`。

### R13 文档
- CHANGELOG 新增 2.1.1 条目，用英文写明行为变化：
  - 配置只认用户设置；
  - 端口被占用时递增；
  - 本机代理拒绝浏览器来源的请求；
  - 断流和截断改为报错，交给 Kiro 重试。
- README 两份补充三点：配置只认用户设置、端口被占用时的递增规则、本机代理来源限制。
- `package.json` 的 `version` 改为 2.1.1。

## 不在范围
- B3、B4、B6–B9、B13、B14、B16–B20 以及低优先级项（审查报告 C 节），留到下一批。
- 提交、发版：另行要求。

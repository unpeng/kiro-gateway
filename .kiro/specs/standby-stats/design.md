# 设计：待命窗口隐藏「今日 · 本机」统计（2.1.2）

工作区：`d:\Repository\kiro-gateway`。基线为 v2.1.1，提交 `1f3cfd7`，开发前工作树干净。行号以 2.1.1 为准，动手前用 grep 重新定位。

## 1. 宿主 `extension.js`

### 1.1 记录持有者窗口名（R2）
- `ProxyServer` 新增字段 `holderWindow`，默认 `""`。
- `_tryBind` 在探测到同类持有者、进入 `standby` 的分支里（约 741 行，`holder.sameKind` 分支），写入 `this.holderWindow = String(holder.info?.window || "")`。
  - 待命期间每 3 秒会重试一次。只有值发生变化时才调用 `panelProvider.pushState()`，不要每次重试都推送。
- 以下情况把 `holderWindow` 清空：
  - 绑定成功（`listen` 回调）；
  - `stop()`；
  - 端口改用别的号（递增到下一个端口）。
- 新增函数 `gatewayHolderWindow()`：`krsServer && krsServer.state === "standby"` 时返回 `krsServer.holderWindow`，否则返回 `""`。
- `pushState` 新增字段 `holderWindow: gatewayHolderWindow()`。

### 1.2 接管时重新加载统计（R3）
- `listen` 回调里已经有 `const wasStandby = this.state === "standby"`（约 773 行）。
- 当 `wasStandby && this === krsServer` 时：先 `loadStats(); ensureToday();`，再调用 `panelProvider.pushState()`。
- `loadStats` 会整体替换 `_stats`。替换前，如果 `_statsFlushTimer` 还在等待，先清掉它，避免之后把待命窗口激活时读到的旧值写回去。待命窗口本来不累加计数，这只是防御性处理。
- 让位（`_yieldPort`）时，持有者已经在每次请求后通过 `flushStatsSoon` 保存了统计，所以不需要额外处理。为保险起见，在 `_yieldPort` 里如果 `_statsFlushTimer` 还在等待，就立即调用一次 `persistStatsNow()`。

## 2. 面板

### 2.1 store
- `webview-ui/dist/assets/index-relayform.js` 的 pinia store：
  - state 初始值加 `holderWindow:""`；
  - `state` 消息的 case 里加 `this.holderWindow=String(e.holderWindow||"")`。
- 用 Python 定位 `gatewayPlanes` 的初始值和赋值，在它旁边加。`gatewayPlanes` 在文件里只出现一次，开发时确认 state 初始值和 case 赋值各在哪里，以实际代码为准。
- 改完后复制一份 `.mjs` 副本，跑 `node --check`。

### 2.2 `kk-usage.js` 的 `KkToday`
- 渲染函数开头判断：`const standby = (props.store.gatewayPlanes || {}).krs === "standby";`
- `standby` 为真时，返回只含 `head` 和提示的卡片：
  - head 只显示标题「今日 · 本机」，不显示清零按钮和确认按钮；
  - 提示用一个新的 `kku-note` 段落。持有者窗口名非空时用「带窗口名」的文案，否则用通用文案（见 requirements R1）。
- 词条加到 `kk-usage.js` 自带的英文字典里，中文作键，与现有 `T()` 的用法一致。窗口名放在 `T()` 之外拼接，不要放进翻译键。
- 样式：`kku-note` 使用卡片现有的次要文字颜色（与 `kku-sub` 相同的变量），加上合适的上下内边距，不新增颜色。
- `standby` 为假时，渲染逻辑与 2.1.1 完全一致。
- 这个文件是手写源码，没有压缩，直接编辑即可。注意它在工作树里是 CRLF 换行。

## 3. 文档与版本
- `package.json` 的 `version` 改为 `2.1.2`。
- CHANGELOG 在最上面新增 2.1.2 条目，用英文。
- README 两份：在用量页「Today · this machine / 今日 · 本机」那一条后面补一句，说明待命窗口显示的是提示，不是统计。

## 4. 验证
- `node --check extension.js`；`index-relayform.js` 和 `kk-usage.js` 复制成 `.mjs` 后跑 `node --check`。
- 回归：`%TEMP%\kk-work\` 下的 `test-220-midstream-error.js`、`test-210-host.js`、`test-211-relay.js`、`test-211-host.js` 全部通过。
- 新增 `%TEMP%\kk-work\test-212-host.js`，复用 test-211-host 的双进程写法，端口从 29830 起，覆盖以下几点：
  - R2：待命实例的 `holderWindow` 等于持有实例的窗口名，持有实例的这个字段为空；
  - R3：持有实例累计请求后退出，待命实例接管后 `stats.requests` 从保存的值继续累加；
  - 待命期间连续重试多次，`pushState` 只因 `holderWindow` 变化推送一次。
- 面板 harness 放在 `%TEMP%\kk-work\ph212\`，可以复制 `ph210` 的结构。分别注入 `gatewayPlanes.krs` 为 standby（有窗口名、无窗口名两种）和 listening，中英文都检查：
  - standby：没有清零按钮，没有统计格子，提示文本正确，额度卡和记录卡还在；
  - listening：和 2.1.1 一样；
  - 控制台没有报错。
- `npm run package` 打出 `kiro-gateway-2.1.2.vsix`，解包后和工作树比对。
- 换行：CRLF 文件改完后，`\n` 与 `\r\n` 的计数相等。
- 本机 Kiro 正在占用 19830/19831，测试不要绑定这两个端口。
- 不提交、不推送、不安装 VSIX。

## 5. 改文件注意事项
同 `.kiro/specs/relay-only/design.md` §7：
- CRLF 文件改用单行锚点，或者写 Python 脚本修改；
- 不要用 PowerShell 的 Set-Content；
- 临时脚本放在 `%TEMP%\kk-work\`；
- 压缩包按括号配对定位，读其中的中文时先用 Python 切片写成 UTF-8 文件再看。

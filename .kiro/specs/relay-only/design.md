# 设计：删除 APIKEY 直连，只保留中转站

工作区：`d:\Repository\kiro-gateway`。基线是 v2.0.20（提交 `5bdf7a2`），开发前工作树干净。

## 1. 决策

| 编号 | 决策 | 结论 |
|---|---|---|
| D1 | 面板怎么改 | 在压缩包 `index-relayform.js` 里删除直连的渲染、setup、store 代码（见 §3），不重写面板 |
| D2 | 直连残留数据 | 直连没有用户使用过，不写迁移和清理代码，也不保留任何读取旧键的逻辑 |
| D3 | 固定提示词 | 保留这个功能，把直连设置页里的提示词界面原样搬到中转站「设置」子页签 |
| D4 | 版本号 | 2.1.0 |
| D5 | `.cursor/rules/no-ban-retry-path.mdc` | 删除。它约束的是直连重试路径，路径删了，规则也就不需要了 |
| D6 | 中转站端口 | 继续用 19830/19831，不改成 19820，避免和其他窗口里没升级的 2.0.x 抢端口 |

## 2. 宿主 `extension.js`

### 2.1 删除（行号为 2.0.20 的大致位置）

| 范围 | 内容 |
|---|---|
| 51–65 | `UPSTREAM_AGENT` |
| 182–263、271 | `HOP_BY_HOP`、profileArn 清洗、`KIRO_VERSION/SYSTEM/NODE`、`_machineId` |
| 296–458 | Key 管理、region、`getPorts` |
| 646–1441 | JSON 凭证、token 刷新、`resolveAuth`、profileArn、导入凭证 |
| 1442–1459 | `getHideApiKey`、`getAutoRefresh` 及对应的 setter |
| 1477–1778 | 重试规则、`getSwitchPrefs`、GEN_ENDPOINTS、端点回退、限流判定、`logEndpointChain` |
| 1866–1911 | `_keyStats`、`_keyFpCache`、`keyFingerprint`、`keyBucket`、`pruneKeyStats` |
| 2017–2139 | `keyStatsSnapshot`、模型倍率、`operationName`、`modelIdFromBody` |
| 2178–2192 | `statsAddCredits` |
| 2244–3018 | 失败分类、冷却、健康、选号、自动切换、自动删除 |
| 3068–3124、3128–3159、3167–3491 | `applyRetryReply`、重试规则匹配、`stripHopByHop`、`maskKeyLong`、UA 与鉴权头、官方 KRS 透传、`makeProxyHandler` |
| 3492–4386 | `makeKrsHandler`、`makeCpsHandler` |
| 5155–6979 | 直连 API 调用、region 探测、用量、健康巡检、liveness、续号 |
| 面板类 | `publishImportedAccounts`、`syncAccounts`，以及 §3.2 列出的直连消息 case |
| activate | `loadKeyHealth`、`loadRenewPending`、`migrateLegacyKey`、`syncKeyAddedAt`、`logEndpointChain`、`syncRenewLoop`、`ensureRegionDetected`、首次巡检的 setTimeout；`test`、`importJsonFiles`、`switchMode`、`livenessCheckNow` 四个命令；配置监听里的 liveness、endpoint、region、apiKeys 分支 |
| deactivate | `stopRenewLoop`、`stopHealthSweep`、`stopLivenessScheduler`、`_activeSyncTimer`、`_keyHealthSaveTimer`、`_dropTimer` |

删除时以符号为准，不以行号为准。每删一段都要用 grep 确认没有剩余的调用方。

### 2.2 保留后需要改的交织点

- **`set()`**：删除 `activeApiKey` 时写共享文件的分支。
- **模式相关**：删除 `MODE_*`、`getMode`、`isRelayMode`、`modeLabel`、`setMode`、`switchModeTo`。
  - `activePorts()` 改名为 `getRelayPorts()` 的直接调用，全仓库替换，不保留旧名。
  - `credentialsReady()` 改为直接调用 `relay.relayConfigured()`。
- **`redirectRegions()`**：改为返回固定列表 `REDIRECT_REGIONS = ["us-east-1", "eu-central-1"]`。原实现依赖 `getRegion()` 和整条 Key/region 链。
- **`onPortOwnershipChanged()`**：函数体只调用直连调度器，删除这个函数及它在 ProxyServer 里的两处调用。
- **`_applyStateImpl()`**：
  - 只构造 `relay.makeRelayKrsHandler()` 和 `relay.makeRelayCpsHandler()`；
  - 删除 `_boundMode` 和模式切换日志，改用一个布尔值 `_serving`，表示上一轮是否绑定了监听；
  - `if (_serving && !现在在服务) forgetPlantedProfile()`；
  - 删除 `syncHealthSweep()` 和 `syncLivenessScheduler()`。
- **`syncEndpoints()`**（R5 要求）：
  - 开启、已配置、两个端口都可达：覆盖端点（同现状）。
  - 开启、已配置、端口不可达：不动端点（同现状）。
  - 其余情况（关闭，或没配置中转站）：恢复官方端点。
  - 原来「`!credentialsReady()` 时不动端点」是为多窗口看不到 JSON 凭证设计的。中转站配置在全局 settings，所有窗口都能看到，这个前提已经不成立。
- **`updateStatusBar()`**：图标固定为 `$(arrow-swap)`。文案只保留中转站分支，运行中显示「Kiro Gateway: 中转站」。
- **`pushState()`**：只保留这些字段：
  - `enabled`、`relayPorts`、`relay`、`registered`、`obsolete`、`prompts`、`autoAllow`；
  - `gateway`、`gatewayPlanes`、`version`、`releaseDate`、`repoUrl`。
  - 不再发送 `mode`。删除对 `publishImportedAccounts` 的调用。
- **`pushStats()`**：只保留 `stats` 和 `at`。
- **统计函数**：
  - `statsRequestStarted`、`statsAddOutBytes`、`statsRequestFailed` 删掉 `key` 参数，`relay.js` 的调用方同步修改。
  - `resetStats`、`ensureToday`、`loadStats`、`persistStatsNow` 去掉 `_keyStats`、`KEY_STATS_STATE_KEY`、`MODEL_RATES_STATE_KEY`。
  - 如果 `statsAddOutBytes` 删完后已没有调用方，就整个删除。
- **`toggle` case 的文案**：「走你的 API Key」改为「走中转站」。
- **配置监听**：`needsApply` 只保留 `enabled`、`relayBaseUrl`、`relayApiKey`、`relayPorts`。
- **`HOST_EN`**：删掉只在直连代码里出现的中文键。每个键都 grep 一遍，确认剩余代码里不再出现才删。
- **`log("activate · 模式=…")`**：改为 `log("activate · 中转站")`，或者直接删除。
- **顶部注释**：文件头和各节标题注释里描述两种模式的文字，改成只描述中转站。

### 2.3 `relay.js`

- 统计调用改为 `requestStarted(bytes)`、`requestFailed()`，不再传 `""`。
- host 默认实现同步修改。
- 注释里「Official direct mode … / behavior matches official direct mode / same scheme as official direct mode」这类句子改成不提直连的说法。
- 逻辑不做其他改动。

## 3. 面板 `webview-ui/dist/assets/index-relayform.js`

单行压缩，约 152KB。下文字符偏移以 2.0.20 为准，动手前用 Python 重新定位。

### 3.1 改法（D1）

- **渲染函数**：
  - 删除顶部 Segmented 模式切换（约 103030）和 `page!==mode` 提示（约 103120–103450）。
  - 状态卡的 `isRelay?A:B` 只保留 A（约 103826–104590）。
  - 删除三个直连页签：密钥 104712–112333，设置 119340–129999，自动续号 130001–137964。连同它们在 slot 数组里的逗号一起删，删完括号要配平。
  - 删除直连专用弹窗（约 138330–141400）：批量添加、批量删除、测试、删除 Key、删除当前 Key。
  - 页签容器 `u(ci,{activeKey:zn.value…})` 里只剩中转站一个页签时：容器可以保留，`activeKey` 固定为 `"relay"`；也可以把中转站页签的内容直接放到容器的位置。哪种对 patchFlag 更安全，开发时定，并在报告里说明。
- **setup**：删除只被已删节点引用的函数和状态，包括：
  - key 列表的搜索、多选、导出、删除，重试规则，续号参数表，端点状态、探活状态、冷却、档位颜色；
  - `fo`、`xo`、`wo`；
  - regionAuto 的 watcher（约 97900）；
  - onMounted 里的 `S.autoRefresh&&S.keyCount>0&&On()`；
  - `Wo`、`Go`、`Yo` 以及页签修正的 watch。
  - 提示词防抖 `Gn`、`Yn` 保留，供 D3 使用。
  - 每删一个标识符都要确认全文件没有其他引用。
- **store**：
  - 删除直连 state 字段（requirements 附表，即 context 调查里的「直连」一类），以及 `mode`、`page`、`pageChosen`。
  - getter：删除 `isRelay`、`viewRelay`、`accounts`、`accountLoading`、`creditTotals`；`credentialsReady` 改为 `relay.configured`。
  - 删除 §3.2 里直连消息对应的 action。
  - `onHostMessage` 删除这些 case：`accountResult`、`accountDone`、`testing`、`testResult`、`renewTesting`、`renewTestResult`。
  - `state` case 里删除对直连字段的赋值。
  - `error` case 里删除对 `renewTest`、`syncing` 的复位。
- **持久化插件**（约 142730）：键列表全是直连字段，删除这个插件注册。如果删不干净，就把列表改成空数组。
- **D3 搬迁**：把直连设置页里「固定提示词」这一块的 vnode 子树原样移到中转站「设置」子页签，放在「转发参数」组之后、本机分区之前。它依赖的 setup 状态和 store 的 `prompts`、`setPrompt` 都保留。新增的缓存节点使用未被占用的 `t[n]` 下标，或者不缓存。
- **`index-DumDsY2F-20260808142753.js`**：未被引用的副本，从仓库删除。
- **`kk-usage.js`**：`KkToday` 里 `store.mode === "relay"` 的判断改为恒走中转站文案，删掉直连分支和直连词条。

### 3.2 删除的面板消息类型

宿主和面板两侧都要删除：
- `addKey`、`addKeys`、`importJsonFiles`、`deleteKey`、`deleteKeys`、`deleteKeyDisableGateway`、`selectKey`、`copyKey`、`exportKeys`、`test`
- `saveRegion`、`detectRegion`、`setHideApiKey`、`setAutoRefresh`、`fetchAccount`、`setAutoSwitch`、`clearCooldowns`
- `setEndpointPrefs`、`resetEndpointState`、`setLivenessPrefs`、`livenessCheckNow`、`setRetry`
- `setRenew`、`testRenewKeys`、`importTestKeys`、`importPending`、`dropPending`、`renewNow`、`renewReset`
- `setMode`；如果 `setAutoReload` 没有调用方，也删除

保留的消息类型：`ready`、`getStats`、`resetStats`、`toggle`、`reload`、`openExternal`、`getLogs`、`copyLogs`、`setLanguage`、`setAutoAllow`、`setPrompt`、`setRelay`、`testRelay`、`refreshRelayModels`、`fetchRelayUsage`。

### 3.3 手改压缩产物的规则

- 子节点按 Vue 编译器的方式标 patchFlag：文本是 1，文本加样式是 5。给组件传会变化的 props 时，要带 PROPS 标记和动态属性列表。
- `t[n]` 缓存下标是写死的槽位。删除后留下的空洞不用管，不要重新编号。新增节点使用未被占用的下标。
- 渲染函数开头的组件别名，没用到的可以留着，不要误删中转站还在用的。
- 改完后复制成 `.mjs` 副本，跑 `node --check`。

## 4. 配置、命令与升级

### 4.1 `package.json` 与 nls

- 删除配置项：
  - `apiKeys`、`activeApiKey`、`apiKey`、`region`、`ports`、`mode`；
  - `livenessCheckEnabled`、`livenessCheckIntervalSec`、`livenessRealCheckPerKeyIntervalSec`、`autoDeleteOnDead`；
  - `preferredEndpoint`、`endpointFallback`、`endpointCooldownMs`、`endpointRounds`、`endpointRoundDelayMs`；
  - `throttleRetryForever`、`throttleBackoffCapMs`、`serverErrorRetry`、`serverErrorRetryMax`。
- 删除命令：`kiroGateway.test`、`kiroGateway.importJsonFiles`、`kiroGateway.switchMode`、`kiroGateway.livenessCheckNow`。
- 三个 nls 文件删除对应的键：nls.2–5、7–20、44–48。
- 改写以下键：
  - nls.0：去掉「model list and chat keep using the official address」里对直连的暗示，按中转站重写；
  - nls.23：去掉 19820/19821；
  - nls.43：「routed through your Kiro API key」改为「routed through the relay」。
- 剩余键不重新编号。
- `description`、`keywords` 去掉 apikey、ksk、json。
- `version` 改为 2.1.0。

### 4.2 残留数据（D2）

不写迁移和清理代码。直连的配置项、globalState 键、共享 active-id 文件的读写代码随 §2.1 一起删除即可，不新增任何处理旧数据的逻辑。

## 5. 文档

- **README.md 和 README.zh-CN.md**：
  - 开头改成只介绍中转站；
  - 删除「API key direct / API Key 直连」整节；
  - 「Routes / 线路」整节删除；
  - 「Today」里关于 API key route 的说法删除；
  - 「Development / 开发」里的四处手改说明，改为中转站页现有的手改点。
- **CHANGELOG.md**：在最上面新增 `## 2.1.0 — <当天日期>`，用英文说明两点：删除了 API key 直连及其设置与命令；没配中转站时网关会恢复官方端点。旧条目不改。
- **`.vscodeignore`**：加入 `.kiro/**`。
- 删除 `.cursor/rules/no-ban-retry-path.mdc`（D5）。如果 `.cursor/` 目录因此变空，一并删除。

## 6. 零残留检查

在 `extension.js`、`relay.js`、`package.json`、`package.nls*.json`、README 两份、`webview-ui/dist/assets/index-relayform.js`、`kk-usage.js` 中搜索下列内容，结果应为零命中（CHANGELOG 旧条目除外）：

- 符号：
  - `MODE_OFFICIAL`、`isRelayMode`、`getMode`、`switchModeTo`；
  - `makeKrsHandler`、`makeCpsHandler`、`makeProxyHandler`；
  - `getApiKeys`、`resolveAuth`、`kiroUserAgent`、`machineId`；
  - `syncHealthSweep`、`runLivenessScan`、`syncRenewLoop`；
  - `GEN_ENDPOINTS`、`throttleRetryForever`、`endpointRoundDelayMs`；
  - `ensureRegionDetected`、`jsonCreds`、`keyStats`。
- 文案：`APIKEY 直连`、`API key direct`、`19820`、`19821`。
- 面板消息：§3.2 列出的所有消息类型字符串，写成带引号的形式，如 `"addKey"`。

## 7. 改文件注意事项

- `extension.js`、`relay.js`、`CHANGELOG.md`、`package.json` 在工作树里是 CRLF。改完用 Python 统计 `\n` 和 `\r\n` 的数量，两者应相等。
  - str_replace 用单行锚点；多行锚点在 CRLF 文件里匹配不上。
  - 大段删除可以用 Python 脚本按符号边界切，保留 CRLF，写入用 UTF-8。
- 不要用 PowerShell 的 `Set-Content`。
- 读压缩包里的中文：先用 Python 切片写成 UTF-8 文件，再用 read_file 读。直接 print 到终端会乱码，grep_search 读不了超长行。
- 临时脚本放在 `%TEMP%\kk-work\` 下，不要放进仓库。

## 8. 验证

- `node --check extension.js` 和 `node --check relay.js`。
- 面板：把 `index-relayform.js` 和 `kk-usage.js` 复制成 `.mjs` 后跑 `node --check`。
- `node "%TEMP%\kk-work\test-220-midstream-error.js"`：中转站流式和错误映射全部通过。脚本依赖的导出如果因为统计签名变化需要调整，按新签名改脚本，但不能改断言的含义。
- 宿主沙箱：写一个加载脚本 `%TEMP%\kk-work\test-210-host.js`，给 `vscode` 做桩后加载真实的 `extension.js`，验证以下几点：
  - `activate` 不抛异常；
  - 「`enabled=true`、端点指向 19820、没配中转站」时，`syncEndpoints` 恢复官方端点；
  - 已配中转站时，端点覆盖为 19830/19831；
  - 面板 `ready` 后收到的 `state` 只含 §2.2 列出的字段。
- 面板 harness：复制 `dist` 到 `%TEMP%\kk-work\ph210\`，复用 `ph216/` 的垫片，起服务后注入 `state` 和 `stats`，用 Playwright 截图检查以下几点：
  - 没有模式切换，没有直连页签；
  - 中转站的「用量」「连接」「设置」三个子页签都能渲染；
  - 「设置」里有固定提示词；
  - 控制台没有错误。
  - 截图放在工作区的临时目录下，用完删除。
- `npm run package` 打出 VSIX，用 Python `zipfile` 检查：
  - 里面没有 `.kiro/`、`.cursor/` 和 `index-DumDsY2F-*`；
  - `extension/extension.js` 和工作树里的文件一致。
- §6 的零残留检查。

## 9. 第二轮修订（用户 2026-12-30 回复「按建议」确认）

### 9.1 收窄恢复端点的范围
- 现状：`syncEndpoints()` 在网关关闭或未配置中转站时调用 `restoreEndpoint()`；没有内存备份时写入 `[]`，会清掉用户自己填的非本机 `codewhisperer.config.krsEndpoints/cpsEndpoints`。
- 改法：`restoreEndpoint(key, backupKey)` 开头判断，只有当前生效值（`cw.get(key)`）或磁盘值（`readEndpointFromSettingsFile(key)`）里有任何一项的 endpoint 指向 `127.0.0.1` 或 `localhost` 时才恢复；否则直接返回 `false`，不写入。恢复时的目标值逻辑不变（内存备份，备份为空或指向本机时用 `[]`）。
- 本机判断与 `overrideEndpoint`、`restoreEndpoint` 里已有的 `/127\.0\.0\.1|localhost/` 用同一个函数，抽成 `pointsToLocal(list)`，三处共用。
- R5 的验收不变：端点指向 19820、未配中转站时仍恢复为官方。新增验收：端点是用户自填的非本机地址、未配中转站时，激活后保持原值不变。

### 9.2 中转站「设置」子页签显示注册表状态
- 2.0.20 直连「设置」页的「运行状态与维护」小节里，有显示 `registered`（已登记到 extensions.json）和 `obsolete`（被标记 .obsolete）的状态条。把这块 vnode 子树搬到中转站「设置」子页签末尾，本机分区之后。
- 原子树从 2.0.20 的 `index-relayform.js` 里取：`git show 5bdf7a2:webview-ui/dist/assets/index-relayform.js`。只搬状态显示，不搬其中与直连相关的按钮或文案；如果该小节有依赖已删除 setup 函数的部分，只保留纯显示。
- store 恢复 `registered`、`obsolete` 两个字段（初始值与 `state` case 赋值），宿主已经在发送。
- 中英文词条：沿用原小节的词条，补回 `kkEn` 或面板字典中被删的对应项。
- 遵守 §3.3 的 patchFlag 与 `t[n]` 规则；新增缓存节点用当前文件未被占用的下标。

### 9.3 小问题
- `extension.js` 的 `HOST_EN` 删除 `" 秒"` 和 `"出错: "` 两个未被引用的键（删前 grep 确认）。
- `relay.js` 文件头两行连续的空 `//` 合并为一行。
- README 两份「开发 / Development」一节：
  - 补一句：面板是在压缩产物上就地改过的（删除直连界面、搬入固定提示词与注册表状态），从 Vue 工程重新构建会把直连界面带回来，需要按 2.1.0 的产物重新删改；
  - 「Do not commit API keys, refresh tokens, or account export files.」改为「Do not commit relay API keys.」，中文版对应改为「不要提交中转站 API Key。」。
- `.vscodeignore` 删除已不存在目录的 `.cursor/**` 行。
- `kk-usage.js` 工作树换行恢复为原来的状态：查 `git show 5bdf7a2:webview-ui/dist/assets/kk-usage.js` 在工作树检出时的换行（基线工作树是 CRLF 还是 LF 以 `git ls-files --eol` 和基线检出为准），与之保持一致。

### 9.4 验证
- `node --check` 四个文件（面板两份用 .mjs 副本）。
- `test-220-midstream-error.js` 全过。
- `test-210-host.js` 增加一例：端点为用户自填非本机地址（如 `https://example.internal`）、未配中转站时，激活后 `krsEndpoints/cpsEndpoints` 保持原值，且没有写入调用。原有 5 项仍全过。
- 面板 harness：中转站「设置」子页签末尾出现注册表状态，`registered=true/false`、`obsolete=true/false` 的显示正确，中英文都检查；控制台无错误。
- `npm run package` 重新打包，VSIX 内容与工作树一致。
- §6 零残留检查仍为 0 命中。

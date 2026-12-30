# 任务：删除 APIKEY 直连，只保留中转站

工作区：`d:\Repository\kiro-gateway`。所有任务只改工作树，不提交、不推送。细节以 `design.md` 为准。

- [x] 1. 宿主：删除直连代码
  - 改哪里：`extension.js`，删除 design.md §2.1 列出的全部符号。
  - 完成判据：
    - 被删符号在剩余代码中零引用；
    - `node --check extension.js` 通过；
    - CRLF 计数一致。
  - 验证：`node --check extension.js`；用 grep 检查 §6 列出的符号。

- [x] 2. 宿主：拆开交织点
  - 改哪里：`extension.js`，逐条处理 design.md §2.2，包括 `set`、模式函数、`credentialsReady`、`redirectRegions`、`onPortOwnershipChanged`、`_applyStateImpl`、`syncEndpoints`、`updateStatusBar`、`pushState`、`pushStats`、统计签名、`toggle` 文案、配置监听、`HOST_EN`、注释。
  - 完成判据：
    - `pushState` 只含 §2.2 列出的字段；
    - `syncEndpoints` 在「未配置或已关闭」时恢复端点；
    - 不再有任何模式分叉。
  - 验证：`node --check extension.js`。

- [x] 3. 宿主：确认没有残留数据处理
  - 改哪里：`extension.js`。按 design.md §4.2，不新增迁移或清理代码；原有读写直连 globalState 键、共享 active-id 文件的代码随任务 1 删除。
  - 完成判据：grep `jsonCreds`、`keyHealth`、`renewPending`、`keyStats`、`modelRates`、`active-key-id` 零命中。
  - 验证：grep。

- [x] 4. relay.js：统计签名与注释
  - 改哪里：`relay.js`，按 design.md §2.3 修改，不改其他逻辑。
  - 完成判据：`node --check relay.js` 通过；`test-220-midstream-error.js` 全部通过。
  - 验证：`node --check relay.js`；`node "%TEMP%\kk-work\test-220-midstream-error.js"`。

- [x] 5. 面板：删除直连，搬迁提示词
  - 改哪里：
    - `webview-ui/dist/assets/index-relayform.js`，按 design.md §3.1 和 §3.3 修改；
    - `kk-usage.js` 的 `KkToday` 改为固定走中转站文案；
    - 删除 `index-DumDsY2F-20260808142753.js`。
  - 完成判据：
    - 面板不再发送 §3.2 列出的直连消息；
    - 固定提示词出现在中转站「设置」子页签；
    - `.mjs` 副本通过 `node --check`。
  - 验证：`node --check` 检查两个 `.mjs` 副本；任务 8 的面板 harness。

- [x] 6. 配置、命令、nls
  - 改哪里：`package.json`、`package.nls.json`、`package.nls.zh-cn.json`、`package.nls.zh-tw.json`，按 design.md §4.1 修改；`version` 改为 2.1.0。
  - 完成判据：
    - 四个文件都是合法 JSON；
    - `package.json` 引用的 `%kiroGateway.nls.N%` 在三个 nls 文件中都存在，nls 中没有未被引用的键。
  - 验证：写一个 Python 脚本做交叉核对。

- [x] 7. 文档与打包配置
  - 改哪里：`README.md`、`README.zh-CN.md`、`CHANGELOG.md`（新增 2.1.0，日期写当天）、`.vscodeignore`（加 `.kiro/**`）；删除 `.cursor/rules/no-ban-retry-path.mdc`，按 design.md §5 修改。
  - 完成判据：README 中除「开发」一节的维护说明（design §9.3）外搜不到「直连」「API key direct」「19820」；CHANGELOG 标题格式为 `## 2.1.0 — YYYY-MM-DD`（宿主靠这个格式读取日期）。
  - 验证：grep。

- [x] 8. 整体验证
  - 按 design.md §8 逐项执行：
    - `node --check`；
    - `test-220`；
    - 新写宿主沙箱 `%TEMP%\kk-work\test-210-host.js`，覆盖 §8 列出的 5 个检查点；
    - 面板 harness 截图；
    - `npm run package` 后检查 VSIX 内容；
    - §6 零残留检查。
  - 完成判据：全部通过，报告中分别列出「已验证」和「未验证」两类结果。真实 Kiro 里的端到端验证需要用户自己安装并重载窗口，列入「未验证」。

## 第二轮（用户 2026-12-30 确认）

- [x] 9. 收窄恢复端点的范围
  - 改哪里：`extension.js` 的 `restoreEndpoint`，抽出 `pointsToLocal(list)` 供 `overrideEndpoint`、`restoreEndpoint` 共用，按 design.md §9.1。
  - 完成判据：当前生效值和磁盘值都不指向本机时不写入；指向本机时行为与现在一致。
  - 验证：`node --check extension.js`；`test-210-host.js` 新增用例与原 5 项全过。

- [x] 10. 面板显示注册表状态
  - 改哪里：`webview-ui/dist/assets/index-relayform.js`，按 design.md §9.2 从基线 `5bdf7a2` 搬回状态显示到中转站「设置」子页签末尾，store 恢复 `registered`、`obsolete`。
  - 完成判据：harness 中四种取值组合显示正确，中英文无缺词，控制台无错误。
  - 验证：`.mjs` 副本 `node --check`；面板 harness。

- [x] 11. 小问题与重新打包
  - 改哪里：按 design.md §9.3 修改 `extension.js`、`relay.js`、两份 README、`.vscodeignore`、`kk-usage.js` 换行。
  - 完成判据：§9.4 全部通过；`npm run package` 重新打包成功，VSIX 与工作树一致。
  - 验证：design.md §9.4 列出的全部命令。

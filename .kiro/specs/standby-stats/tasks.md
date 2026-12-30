# 任务：待命窗口隐藏「今日 · 本机」统计（2.1.2）

工作区：`d:\Repository\kiro-gateway`。只改工作树，不提交。细节以 `design.md` 为准。

- [x] 1. 宿主：持有者窗口名与接管时重新加载统计
  - 改哪里：`extension.js` 中的以下位置（design §1）：
    - `ProxyServer.holderWindow`；
    - 待命分支写入 holderWindow，只在值变化时推送；
    - 绑定、停止、递增端口时清空 holderWindow；
    - 新增 `gatewayHolderWindow()`；
    - `pushState.holderWindow`；
    - `listen` 回调在 `wasStandby` 时执行 `loadStats` 和 `ensureToday`；
    - `_yieldPort` 让位前立即写一次统计。
  - 完成判据：满足 requirements R2、R3 的验收；原有测试全部通过。
  - 验证：`node --check extension.js`；`test-212-host.js`；test-210、test-211 两个 host 测试。

- [x] 2. 面板：store 与 KkToday
  - 改哪里：`index-relayform.js` 的 store 加 `holderWindow`；`kk-usage.js` 的 `KkToday` 在待命时显示提示（design §2）。
  - 完成判据：满足 R1 的验收；两份 `.mjs` 副本都能通过 `node --check`。
  - 验证：`ph212` 面板 harness 跑中文和英文，覆盖三种状态。

- [x] 3. 文档与版本
  - 改哪里：`package.json` 的 version 改为 2.1.2；CHANGELOG 新增 2.1.2 条目；README 两份各补一句（design §3）。
  - 完成判据：CHANGELOG 标题格式为 `## 2.1.2 — YYYY-MM-DD`。
  - 验证：grep。

- [x] 4. 整体验证
  - 按 design §4 逐项执行，并运行 `npm run package`。
  - 完成判据：全部通过；报告中分开列出「已验证」和「未验证」两部分。真实 Kiro 里的多窗口表现列为未验证。

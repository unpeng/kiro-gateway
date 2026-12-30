"use strict";
// Kiro Gateway
// ---------------------------------------------------------------------------
// Route Kiro's built-in AI calls to a user-configured relay station that speaks
// the Anthropic Messages format. relay.js does the protocol translation.
//
// Integration with the built-in chat is done exactly like the IDE expects:
// we point `codewhisperer.config.krsEndpoints` / `cpsEndpoints` at two local
// proxy servers, so kiro-agent transparently talks to us instead of AWS.
// ---------------------------------------------------------------------------

const vscode = require("vscode");
const http = require("http");
const path = require("path");
const fsMod = require("fs");
const childProcess = require("child_process");
const { URL } = require("url");

// Protocol-translation layer for the relay. It does not require("vscode"); all config, logs, and stats are injected from here
// during activate via relay.init().
const relay = require("./relay.js");

const CONFIG_NS = "kiroGateway";
const HEALTH_PATH = "/__kiro_key_health";
const HEALTH_MARKER = "kiro-key-ok";
const YIELD_PATH = "/__kiro_key_yield";
const YIELD_HEADER = "x-kiro-gateway-yield";
const REPO_URL = "https://github.com/Tes-bo/kiro-gateway";
// Current extension version, read from the shipped package.json (extension.js
// sits next to it both in dev and inside the packaged VSIX).
function currentVersion() {
  try { return String(require("./package.json").version || "0.0.0"); } catch { return "0.0.0"; }
}
// The date of the running version, from its heading in the changelog that ships with it ("## 2.0.14 — 2026-11-26").
// The packager may lowercase the file name. Empty when the file or the heading is missing.
let _releaseDate = null;
function currentReleaseDate() {
  if (_releaseDate !== null) return _releaseDate;
  _releaseDate = "";
  const v = currentVersion().replace(/\./g, "\\.");
  const re = new RegExp("^##\\s+v?" + v + "\\s+\\S+\\s+(\\d{4}-\\d{2}-\\d{2})\\s*$", "m");
  for (const name of ["CHANGELOG.md", "changelog.md"]) {
    try {
      const m = re.exec(require("fs").readFileSync(require("path").join(__dirname, name), "utf8"));
      if (m) { _releaseDate = m[1]; break; }
    } catch {}
  }
  return _releaseDate;
}
function cleanVersion(value) {
  return String(value || "").trim().replace(/^v/i, "");
}
// Kiro's product version is NOT vscode.version: e.g. Kiro 0.12.333 is built
// on editor 1.107.1. On macOS the product version lives in the app bundle's
// Info.plist. Other platforms first use Kiro-specific product metadata, then
// the executable's ProductVersion on Windows.
function kiroProductVersion(product) {
  const metadata = [
    product.kiroVersion,
    product.productVersion,
    product.applicationVersion,
    product.releaseVersion,
  ].map(cleanVersion).find(Boolean);
  if (metadata) return metadata;

  if (process.platform === "darwin") {
    const infoFile = path.resolve(vscode.env.appRoot || "", "..", "..", "Info.plist");
    try {
      const xml = fsMod.readFileSync(infoFile, "utf8");
      const match = xml.match(/<key>CFBundleShortVersionString<\/key>\s*<string>([^<]+)<\/string>/i);
      if (match && cleanVersion(match[1])) return cleanVersion(match[1]);
    } catch {}
    try {
      return cleanVersion(childProcess.execFileSync(
        "/usr/bin/plutil",
        ["-extract", "CFBundleShortVersionString", "raw", "-o", "-", infoFile],
        { encoding: "utf8", timeout: 3000, stdio: ["ignore", "pipe", "ignore"] }
      ));
    } catch {}
  }

  if (process.platform === "win32") {
    try {
      const exe = String(process.execPath || "").replace(/'/g, "''");
      return cleanVersion(childProcess.execFileSync(
        "powershell.exe",
        ["-NoProfile", "-NonInteractive", "-Command", `(Get-Item -LiteralPath '${exe}').VersionInfo.ProductVersion`],
        { encoding: "utf8", timeout: 3000, stdio: ["ignore", "pipe", "ignore"] }
      ));
    } catch {}
  }

  // Some distributions expose their product version directly in product.json.
  // Only accept it when it differs from the underlying editor version, so an
  // editor build such as 1.107.1 is never mislabeled as the Kiro release.
  const generic = cleanVersion(product.version);
  return generic && generic !== cleanVersion(vscode.version) ? generic : "unknown";
}
// Report both version layers plus installed Kiro/CodeWhisperer core extensions.
function kiroHostInfo() {
  let product = {};
  try {
    const productFile = path.join(vscode.env.appRoot || "", "product.json");
    product = JSON.parse(fsMod.readFileSync(productFile, "utf8"));
  } catch {}
  const ownId = String(extContext?.extension?.id || "").toLowerCase();
  const core = [];
  try {
    for (const ext of vscode.extensions.all || []) {
      const p = ext.packageJSON || {};
      const text = [ext.id, p.name, p.displayName, p.publisher].join(" ").toLowerCase();
      const id = String(ext.id || "").toLowerCase();
      if (id === ownId || id.includes("kiro-gateway")) continue;
      if (/kiro|codewhisperer/.test(text)) core.push(ext.id + "@" + String(p.version || "unknown"));
    }
  } catch {}
  return {
    appName: String(vscode.env.appName || product.nameLong || product.nameShort || "Kiro"),
    productVersion: kiroProductVersion(product),
    editorVersion: cleanVersion(vscode.version) || "unknown",
    commit: String(product.commit || product.buildNumber || "unknown"),
    platform: process.platform + "/" + process.arch,
    coreExtensions: core.length ? core.join(", ") : "not-detected",
    pluginVersion: currentVersion(),
  };
}
function logKiroHostInfo() {
  const info = kiroHostInfo();
  log("Kiro version: app=" + info.appName
    + " productVersion=" + info.productVersion
    + " editorVersion=" + info.editorVersion
    + " commit=" + info.commit
    + " platform=" + info.platform
    + " coreExtensions=" + info.coreExtensions
    + " plugin=" + info.pluginVersion);
}

let extContext = null;
let krsServer = null;
let cpsServer = null;
let statusBarItem = null;
let panelProvider = null;
let output = null;

// ---------------------------------------------------------------------------
// Config accessors
// ---------------------------------------------------------------------------
function cfg() {
  return vscode.workspace.getConfiguration(CONFIG_NS);
}
// Only the user (global) value counts: a repository must not be able to point the gateway at another relay or switch
// auto-allow on through its workspace settings.
function get(key, def) {
  const v = cfg().inspect(key)?.globalValue;
  return v === undefined ? def : v;
}
// For object settings: entries the user did not set keep the package.json defaults.
function getMerged(key) {
  const i = cfg().inspect(key);
  return { ...(i?.defaultValue || {}), ...(i?.globalValue || {}) };
}
async function set(key, value) {
  await cfg().update(key, value, vscode.ConfigurationTarget.Global);
}
function isEnabled() {
  return get("enabled", false);
}
// ---------------------------------------------------------------------------
// User-visible host strings. The panel has its own dictionary. Longest match wins.
const HOST_EN = {
  "中转站": "Relay",
  "未开启": "Off",
  "重新加载窗口": "Reload Window",
  "Kiro Gateway 已接管内置对话。需要重新加载窗口后 Kiro 才会走新端点。": "Kiro Gateway is now in front of built-in chat. Reload the window before Kiro uses the new endpoint.",
  "Kiro Gateway 未启用（点击打开面板）": "Kiro Gateway is off (click to open the panel)",
  " · 中转站地址或 Key 还没填": " · relay address or key is missing",
  "中转站模式 · ": "Relay · ",
  " 个模型": " models",
  "工作区设置覆盖了 ": "A workspace setting overrides ",
  "，请删除工作区中的同名配置后重新加载窗口。": ". Remove that workspace value, then reload the window.",
  "无法写入或验证 ": "Could not write or verify ",
  "。请打开日志查看实际 settings.json 路径。": ". Open the log to see the settings.json path.",
  "中转站配置已保存": "Relay settings saved",
  "复制失败: ": "Copy failed: ",
  "网关已开启，面板和状态栏已经生效，可以接着用。Kiro 自带对话要重新加载窗口后才走中转站。": "The gateway is on. The panel and status bar already show it. Reload the window before Kiro's own chat uses the relay.",
  "网关已关闭，可以接着用。Kiro 自带对话要重新加载窗口后才恢复默认端点。": "The gateway is off. Reload the window before Kiro's own chat returns to the default endpoint.",
  "打开链接失败: ": "Could not open the link: ",
  "只能打开 http/https 链接": "Only http/https links can be opened",
  "统计已清零": "Stats reset",
  "已复制日志到剪贴板": "Copied the log",
  "（.git / .vscode / .kiro/agents / .kiro/hooks / *.code-workspace / mcp.json 仍会逐项询问）": " (.git / .vscode / .kiro/agents / .kiro/hooks / *.code-workspace / mcp.json are still asked one by one)",
  "，": ", "
};

function uiLocale() {
  const picked = String(get("language", "auto") || "auto");
  if (picked === "zh" || picked === "en") return picked;
  const lang = String((vscode.env && vscode.env.language) || "").toLowerCase();
  return lang.startsWith("zh") ? "zh" : "en";
}
function tr(s) {
  let text = s == null ? "" : String(s);
  if (!text || uiLocale() !== "en") return text;
  const keys = tr.keys || (tr.keys = Object.keys(HOST_EN).sort((a, b) => b.length - a.length));
  for (const zh of keys) {
    if (zh && text.includes(zh)) text = text.split(zh).join(HOST_EN[zh]);
  }
  return text;
}

function getRelayPorts() {
  const p = get("relayPorts", {}) || {};
  return { krs: Number(p.krs) || 19830, cps: Number(p.cps) || 19831 };
}
// All relay config, packed into one object for relay.js (it does not know vscode's configuration API).
function relayPrefs() {
  return {
    baseUrl: get("relayBaseUrl", ""),
    apiKey: get("relayApiKey", ""),
    maxTokens: get("relayMaxTokens", 32000),
    thinking: get("relayThinking", "auto"),
    thinkingBudget: get("relayThinkingBudget", 8192),
    effortMode: get("relayEffortMode", "auto"),
    effortBudgets: getMerged("relayEffortBudgets"),
    modelMapping: get("relayModelMapping", {}),
    interceptIntentClassifier: get("relayInterceptIntentClassifier", true),
    promptCaching: get("relayPromptCaching", "auto"),
  };
}
// Generic globalState-backed panel preference: no configuration schema entry needed.
function pref(name, def) {
  if (!extContext) return def;
  const v = extContext.globalState.get("kiroGateway." + name);
  return v === undefined ? def : v;
}
async function setPref(name, value) {
  if (extContext) await extContext.globalState.update("kiroGateway." + name, value);
}
// Fixed text injected before / after the user's message on every chat turn.
function getPromptPrefs() {
  return {
    prefixEnabled: pref("prefixEnabled", false) === true,
    prefixText: String(pref("prefixText", "") || ""),
    suffixEnabled: pref("suffixEnabled", false) === true,
    suffixText: String(pref("suffixText", "") || ""),
  };
}

// ---------------------------------------------------------------------------
// Logging
// ---------------------------------------------------------------------------
// In-memory ring buffer so the control panel can show recent logs in a drawer
// without the user hunting for the "Kiro Gateway" output channel. We keep
// only the last hour (and hard-cap the count) so it never grows unbounded.
const LOG_RETENTION_MS = 60 * 60 * 1000; // keep the last hour
const LOG_MAX_ENTRIES = 5000;            // hard cap regardless of time window
const _logBuffer = [];                   // [{ t: epochMs, line: string }]
function pruneLogs() {
  const cutoff = Date.now() - LOG_RETENTION_MS;
  while (_logBuffer.length && _logBuffer[0].t < cutoff) _logBuffer.shift();
  if (_logBuffer.length > LOG_MAX_ENTRIES) _logBuffer.splice(0, _logBuffer.length - LOG_MAX_ENTRIES);
}
function getRecentLogs() {
  pruneLogs();
  return _logBuffer.map((e) => e.line);
}
function log(...args) {
  const msg = args
    .map((a) => (typeof a === "string" ? a : a instanceof Error ? a.message : (() => { try { return JSON.stringify(a); } catch { return String(a); } })()))
    .join(" ");
  const t = Date.now();
  const d = new Date(t);
  const p = (n) => String(n).padStart(2, "0");
  const line = "[" + p(d.getHours()) + ":" + p(d.getMinutes()) + ":" + p(d.getSeconds()) + "] " + msg;
  if (!output) output = vscode.window.createOutputChannel("Kiro Gateway");
  output.appendLine(line);
  _logBuffer.push({ t, line });
  pruneLogs();
}

// One-time, prominent marker the first time kiro-agent actually reaches each
// local proxy plane. Both logs a user sent looked "healthy" (ports bound,
// endpoints written) yet contained ZERO proxy traffic — meaning kiro-agent was
// never routed through us. This marker makes "the path really went through" unmistakable in
// the log, so "did not go through the proxy" vs "did, but upstream errored" is obvious at a glance.
let _proxyHit = { KRS: false, CPS: false };
function resetProxyHitMarkers() { _proxyHit = { KRS: false, CPS: false }; }
function markProxyHit(label, req) {
  if (_proxyHit[label]) return;
  _proxyHit[label] = true;
  const op = String((req && req.url) || "").split("?")[0];
  log("========== [" + label + "] 首次收到 kiro-agent 代理请求 → 链路已打通 (" + (req && req.method) + " " + op + ") ==========");
}

// ---------------------------------------------------------------------------
// Usage statistics
// ---------------------------------------------------------------------------
// Counters for traffic that really went through the local generation proxy
// (KRS). Control-plane polls (model list / usage limits) are deliberately NOT
// counted: kiro-agent fires those on a timer and they cost no credits.
//
// Every counter updates LIVE, as it happens — nothing waits for the call to
// finish:
//   requests : incremented the moment a generation request is accepted.
//   errors   : only failures handed back to Kiro.
//   credits  : the charge the relay appended at the end of the stream, if it sends one.
//   tokens   : estimated from the request bytes at the start (~4 chars per token) and replaced with the
//              upstream's token counts when it reports them.
//   inflight : generation calls currently open (live only, never persisted).
//
// Persisted in globalState (debounced) so the panel keeps its numbers across
// window reloads.
const STATS_STATE_KEY = "kiroGateway.stats";
const STATS_FLUSH_MS = 3000;   // debounce for globalState writes
const CHARS_PER_TOKEN = 4;     // rough tokenizer ratio for the estimate

// Stats count only "today": day records which local date this batch of counters belongs to, and they zero themselves after midnight.
// tokens = inTokens + outTokens. inTokens counts the whole prompt, cached part included; cacheTokens is that cached part.
// hours[h] is what happened in local hour h of `day`: requests started and credits charged.
function emptyHours() {
  return Array.from({ length: 24 }, () => ({ requests: 0, credits: 0 }));
}
function freshStats(since, day) {
  return { requests: 0, errors: 0, tokens: 0, inTokens: 0, outTokens: 0, cacheTokens: 0, credits: 0, since, day, hours: emptyHours() };
}
let _stats = freshStats(0, "");
let _statsInflight = 0; // open generation calls right now
let _statsFlushTimer = null;

function posNum(v) {
  const n = Number(v);
  return Number.isFinite(n) && n > 0 ? n : 0;
}
// Local date key, used to tell whether we are still on the same day.
function todayKey(d = new Date()) {
  const p = (n) => String(n).padStart(2, "0");
  return d.getFullYear() + "-" + p(d.getMonth() + 1) + "-" + p(d.getDate());
}
// Timestamp of today at 00:00, the start of the day's stats.
function startOfToday() {
  const d = new Date();
  d.setHours(0, 0, 0, 0);
  return d.getTime();
}
// On a new day, zero the counters. Every entry that reads or writes stats calls
// this first, so whether there is traffic, the panel pulls, or the timer fires, what you see is today's data.
// This only mutates the data and does not push, so it cannot recurse with pushStats.
function ensureToday() {
  const today = todayKey();
  if (_stats.day === today) return false;
  _stats = freshStats(startOfToday(), today);
  if (_statsFlushTimer) { clearTimeout(_statsFlushTimer); _statsFlushTimer = null; }
  persistStatsNow();
  return true;
}
// At local midnight, reset once on purpose: with no traffic and no panel pull, the display still rolls over.
let _dayRolloverTimer = null;
function scheduleDailyReset() {
  if (_dayRolloverTimer) clearTimeout(_dayRolloverTimer);
  // Two seconds past tomorrow's midnight, a little margin to avoid jitter right on the boundary.
  const delay = Math.max(startOfToday() + 24 * 60 * 60 * 1000 + 2000 - Date.now(), 1000);
  _dayRolloverTimer = setTimeout(() => {
    _dayRolloverTimer = null;
    if (ensureToday()) {
      log("统计已按日自动清零（" + _stats.day + "）");
      pushStatsNow();
    }
    scheduleDailyReset();
  }, delay);
}
function stopDailyReset() {
  if (_dayRolloverTimer) { clearTimeout(_dayRolloverTimer); _dayRolloverTimer = null; }
}
function loadStats() {
  const s = (extContext && extContext.globalState.get(STATS_STATE_KEY)) || null;
  const hours = emptyHours();
  if (s && Array.isArray(s.hours)) {
    s.hours.slice(0, 24).forEach((h, i) => {
      hours[i] = { requests: posNum(h && h.requests), credits: posNum(h && h.credits) };
    });
  }
  _stats = {
    requests: posNum(s && s.requests),
    errors: posNum(s && s.errors),
    tokens: posNum(s && s.tokens),
    // Saved before 2.0.14: no split and no hours. Those stay at zero for the rest of that day.
    inTokens: posNum(s && s.inTokens),
    outTokens: posNum(s && s.outTokens),
    cacheTokens: posNum(s && s.cacheTokens),
    credits: posNum(s && s.credits),
    since: posNum(s && s.since) || startOfToday(),
    // Data saved by an older version has no day field. Treat it as "not today"; it is cleared after load.
    day: String((s && s.day) || ""),
    hours,
  };
}

function statsSnapshot() {
  ensureToday();
  return {
    requests: Math.round(_stats.requests),
    errors: Math.round(_stats.errors),
    tokens: Math.round(_stats.tokens),
    inTokens: Math.round(_stats.inTokens),
    outTokens: Math.round(_stats.outTokens),
    cacheTokens: Math.round(_stats.cacheTokens),
    credits: Math.round(_stats.credits * 100) / 100,
    hours: _stats.hours.map((h) => ({ requests: Math.round(h.requests), credits: Math.round(h.credits * 10000) / 10000 })),
    since: _stats.since,
    inflight: _statsInflight,
  };
}
function persistStatsNow() {
  if (!extContext) return;
  try { extContext.globalState.update(STATS_STATE_KEY, _stats); } catch {}
}
function flushStatsSoon() {
  if (_statsFlushTimer || !extContext) return;
  _statsFlushTimer = setTimeout(() => {
    _statsFlushTimer = null;
    persistStatsNow();
  }, STATS_FLUSH_MS);
}
// Discrete events (request accepted / failed / billed) are pushed immediately.
function pushStatsNow() {
  if (panelProvider) panelProvider.pushStats();
}
// --- Live counter updates -------------------------------------------------
// A generation request was accepted and is on its way upstream.
function statsRequestStarted(inBytes) {
  ensureToday(); // The first request of a new day must not be added onto yesterday's numbers
  const add = posNum(inBytes) / CHARS_PER_TOKEN;
  _stats.requests += 1;
  _stats.tokens += add;
  _stats.inTokens += add;
  _stats.hours[new Date().getHours()].requests += 1;
  _statsInflight += 1;
  if (!_stats.since) _stats.since = Date.now();
  flushStatsSoon();
  pushStatsNow();
}
function statsRequestFailed() {
  _stats.errors += 1;
  flushStatsSoon();
  pushStatsNow();
}
// One finished request, with what the relay reported for it. `usage` holds the upstream token counts
// (inputTokens without the cached part, cacheReadTokens, cacheCreationTokens, outputTokens) and `credits` the charge the
// relay appended at the end of the stream. When the upstream reported tokens, they replace the byte estimate made
// at the start; otherwise the estimate stays and the streamed bytes count as output. A relay that sends no charge
// leaves the credits alone.
function statsSettleRelay({ inBytes, outBytes, usage, credits } = {}) {
  ensureToday();
  const u = usage || {};
  const cacheRead = posNum(u.cacheReadTokens);
  const realIn = posNum(u.inputTokens) + cacheRead + posNum(u.cacheCreationTokens);
  const realOut = posNum(u.outputTokens);
  if (realIn || realOut) {
    const estIn = posNum(inBytes) / CHARS_PER_TOKEN;
    const nextIn = Math.max(0, _stats.inTokens - estIn) + realIn;
    // Adjust the total by the same difference rather than recomputing it, so tokens counted before the split
    // existed (saved by an older version earlier today) are kept.
    _stats.tokens = Math.max(0, _stats.tokens + (nextIn - _stats.inTokens) + realOut);
    _stats.inTokens = nextIn;
    _stats.outTokens += realOut;
    _stats.cacheTokens += cacheRead;
  } else if (posNum(outBytes)) {
    const add = posNum(outBytes) / CHARS_PER_TOKEN;
    _stats.outTokens += add;
    _stats.tokens += add;
  }
  const c = Number(credits);
  if (Number.isFinite(c) && c > 0) {
    _stats.credits += c;
    _stats.hours[new Date().getHours()].credits += c;
  }
  flushStatsSoon();
  pushStatsNow();
}
function statsRequestFinished() {
  if (_statsInflight > 0) _statsInflight -= 1;
  pushStatsNow();
}
// Manual reset: clear today's counters. The owning date stays today.
async function resetStats() {
  _stats = freshStats(Date.now(), todayKey());
  if (_statsFlushTimer) { clearTimeout(_statsFlushTimer); _statsFlushTimer = null; }
  if (extContext) {
    try { await extContext.globalState.update(STATS_STATE_KEY, _stats); } catch {}
  }
  pushStatsNow();
}

// ---------------------------------------------------------------------------
// Prompt injection (prefix / suffix prompts)
// ---------------------------------------------------------------------------
// The fixed prompts are added to the CURRENT user message only, never to the
// conversation history kiro-agent replays on every turn, and never to the
// automatic tool-result turns of an agent loop (those carry no user text).
function findCurrentUserInputMessage(node, depth = 0) {
  if (!node || typeof node !== "object" || depth > 8) return null;
  if (Array.isArray(node)) {
    for (const item of node) {
      const v = findCurrentUserInputMessage(item, depth + 1);
      if (v) return v;
    }
    return null;
  }
  const cur = node.currentMessage;
  if (cur && typeof cur === "object" && cur.userInputMessage && typeof cur.userInputMessage === "object") {
    return cur.userInputMessage;
  }
  for (const k of Object.keys(node)) {
    const v = findCurrentUserInputMessage(node[k], depth + 1);
    if (v) return v;
  }
  return null;
}
function isToolLoopTurn(msg) {
  const ctx = msg && msg.userInputMessageContext;
  if (!ctx || typeof ctx !== "object") return false;
  const results = ctx.toolResults;
  return Array.isArray(results) && results.length > 0;
}
// Returns the (possibly rewritten) body plus a flag for logging.
function applyPromptPrefs(bodyBuf) {
  const p = getPromptPrefs();
  const pre = p.prefixEnabled ? p.prefixText.trim() : "";
  const suf = p.suffixEnabled ? p.suffixText.trim() : "";
  if ((!pre && !suf) || !bodyBuf || !bodyBuf.length) return { buf: bodyBuf, applied: "" };
  let j;
  try { j = JSON.parse(bodyBuf.toString("utf8")); } catch { return { buf: bodyBuf, applied: "" }; }
  const msg = findCurrentUserInputMessage(j);
  if (!msg || typeof msg.content !== "string") return { buf: bodyBuf, applied: "" };
  const original = msg.content;
  if (!original.trim() || isToolLoopTurn(msg)) return { buf: bodyBuf, applied: "" };
  let next = original;
  const tags = [];
  // Skip when the text is already there (e.g. a client-side resend).
  if (pre && !next.startsWith(pre)) { next = pre + "\n\n" + next; tags.push("前置"); }
  if (suf && !next.endsWith(suf)) { next = next + "\n\n" + suf; tags.push("后置"); }
  if (!tags.length) return { buf: bodyBuf, applied: "" };
  msg.content = next;
  return { buf: Buffer.from(JSON.stringify(j), "utf8"), applied: tags.join("+") };
}

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------
function sleep(ms) {
  return new Promise((r) => setTimeout(r, ms));
}

// ---------------------------------------------------------------------------
// Several Kiro windows, one gateway
//
// Every window starts its own copy of this extension, but the ports are fixed, so only one copy can hold them. The others stand by
// and take over when the holder goes away. Kiro sends every request to the holder, so the version that is actually running is the
// holder's, not the one installed on disk. After an upgrade the old holder keeps serving until its window is reloaded, and a window
// that was reloaded just stands by behind it. That is what the two notices below are for, and what the yield request avoids.
//
// What the gateway ports answer, besides the proxied traffic:
//   GET  HEALTH_PATH  "kiro-key-ok" and then one JSON object: { version, window, pid, canYield }.
//                     Copies older than 2.0.13 answer the bare marker. No JSON therefore means "older than 2.0.13".
//   POST YIELD_PATH   a newer copy asks the holder to give the port up. The holder agrees only when the asker's version is strictly
//                     greater than its own. It then closes its listener, finishes the requests already in flight, passes any later
//                     request on an already open connection to the new holder, and stands by.
//                     It never asks back, so two windows cannot pass the port to each other in a loop.
// ---------------------------------------------------------------------------
// -1 / 0 / 1. Dotted numbers only; a "-pre" suffix is ignored, and a missing or unreadable version counts as 0.0.0.
function compareVersions(a, b) {
  const parse = (v) => cleanVersion(v).split("-")[0].split(".").map((n) => parseInt(n, 10) || 0);
  const x = parse(a);
  const y = parse(b);
  for (let i = 0; i < Math.max(x.length, y.length, 3); i++) {
    const d = (x[i] || 0) - (y[i] || 0);
    if (d) return d < 0 ? -1 : 1;
  }
  return 0;
}
// The folders open in this window, which is the name a user recognizes the window by.
function gatewayWindowName() {
  try {
    const folders = (vscode.workspace.workspaceFolders || []).map((f) => f.name).filter(Boolean);
    return (folders.length ? folders.join(", ") : vscode.workspace.name || "").slice(0, 80);
  } catch {
    return "";
  }
}
// What this copy tells another copy that asks.
function holderInfo(plane) {
  return { version: currentVersion(), window: gatewayWindowName(), pid: process.pid, canYield: true, plane };
}
function localized(zh, en) {
  return uiLocale() === "en" ? en : zh;
}
// Shown in the window that gave its port up. Both planes (KRS and CPS) hand over together, so it is shown once.
let _yieldNoticeShown = false;
function noticeYielded(newer) {
  if (_yieldNoticeShown) return;
  _yieldNoticeShown = true;
  const mine = currentVersion();
  const reload = tr("重新加载窗口");
  const text = localized(
    "Kiro Gateway：另一个窗口的新版本（" + newer + "）已接管网关端口。本窗口运行的是 " + mine
      + "，已转入待命，Kiro 的请求由新版本转发，不受影响。重新加载本窗口后会换成新版本。",
    "Kiro Gateway: a newer version (" + newer + ") in another window has taken over the gateway ports. This window runs "
      + mine + " and is on standby now. Kiro's requests are forwarded by the newer one, so nothing is interrupted. "
      + "Reload this window to switch it to the new version."
  );
  vscode.window.showInformationMessage(text, reload).then((pick) => {
    if (pick === reload) vscode.commands.executeCommand("workbench.action.reloadWindow");
  });
}
// Shown in the window that is stuck behind an older holder it could not move. Once per holder: both planes see the same one.
const _staleWarned = new Set();
function warnStaleHolder(port, theirs, info) {
  const key = info ? "pid:" + info.pid + "@" + theirs : "legacy";
  if (_staleWarned.has(key)) return;
  _staleWarned.add(key);
  const mine = currentVersion();
  let zh;
  let en;
  if (info) {
    const where = info.window ? "（" + info.window + "）" : "";
    zh = "Kiro Gateway：网关端口 " + port + " 被另一个窗口" + where + "里的 " + theirs + " 持有，它没有让位。本窗口运行的 "
      + mine + " 只能待命。请重新加载那个窗口。";
    en = "Kiro Gateway: port " + port + " is held by version " + theirs + " in another window"
      + (info.window ? " (" + info.window + ")" : "") + ", and it did not give the port up. This window runs " + mine
      + " but can only stand by. Reload that window.";
  } else {
    zh = "Kiro Gateway：网关端口 " + port + " 被另一个 Kiro 窗口里的旧版本（2.0.13 之前，认不出是哪个窗口）持有。本窗口运行的 "
      + mine + " 只能待命，新功能不会生效。请重新加载其他 Kiro 窗口（或关闭它们），本窗口会自动接管。";
    en = "Kiro Gateway: port " + port + " is held by an older version (before 2.0.13, so the window cannot be identified) in "
      + "another Kiro window. This window runs " + mine + " but can only stand by, so its new features do not apply. "
      + "Reload (or close) the other Kiro windows and this one takes over by itself.";
  }
  log("!! [" + port + "] " + (info ? "holder " + theirs + " in window \"" + (info.window || "?") + "\"" : "holder older than 2.0.13")
    + " did not hand the port over; this window (" + mine + ") stays on standby");
  vscode.window.showWarningMessage(localized(zh, en));
}

// ---------------------------------------------------------------------------
// The local proxy only serves Kiro itself. A web page can reach 127.0.0.1, but it cannot drop its Origin header, and a
// rebound domain name shows up in Host.
// ---------------------------------------------------------------------------
const REJECT_LOG_INTERVAL_MS = 60 * 1000;
const _rejectLoggedAt = new Map(); // "plane|reason" -> epoch ms
function rejectForeign(req, res, port, label) {
  const origin = req.headers.origin;
  const host = String(req.headers.host || "").toLowerCase();
  const reason = origin !== undefined ? "带 Origin 头"
    : ["127.0.0.1", "localhost", "[::1]"].some((h) => host === h + ":" + port) ? "" : "Host 不是本机端口";
  if (!reason) return false;
  const key = label + "|" + reason;
  const now = Date.now();
  if (now - (_rejectLoggedAt.get(key) || 0) >= REJECT_LOG_INTERVAL_MS) {
    _rejectLoggedAt.set(key, now);
    const show = (v) => (v === undefined ? "(无)" : JSON.stringify(String(v).slice(0, 200)));
    log("!! [" + label + "] 拒绝请求: " + reason + " · Host=" + show(req.headers.host) + " Origin=" + show(origin));
  }
  req.resume();
  res.writeHead(403, { "Content-Type": "application/json", Connection: "close" });
  res.end(JSON.stringify({ message: "forbidden" }));
  return true;
}

// ---------------------------------------------------------------------------
// Port binder: bind locally, reuse if a sibling instance already holds it.
// ---------------------------------------------------------------------------
// How many ports, counted from the configured one, a plane may use.
const PORT_SCAN = 20;

class ProxyServer {
  // avoid() returns the port this window's other plane is on.
  constructor(port, handler, label, avoid = () => 0) {
    this.basePort = port; // configured
    this.port = port;     // being tried, or actually in use
    this.plane = label.toLowerCase();
    this.avoid = avoid;
    this.onPortChanged = null;
    this._announced = "";
    this._busy = false;   // a bind attempt (and the probe after it) is under way
    this.handler = handler;
    this.label = label;
    this.server = null;
    this.pending = null;
    this.stopped = false;
    this.retryTimer = null;
    // How many times this copy has asked the current holder to let go. A holder that says yes and still keeps the port gets two
    // tries, then a warning, so the two of them cannot loop forever.
    this.yieldAsks = 0;
    // Who the port actually belongs to. The panel's top bar uses this to tell four cases apart:
    //   listening this window bound it, and requests are forwarded by this window
    //   standby   the port is held by the same kind of gateway in another Kiro window — this is normal sharing across windows,
    //             requests are forwarded by that window, and this window takes over automatically after it exits. It is not an error
    //   conflict  the port is held by an unrelated program. Change the port, or quit that program
    //   idle      not started
    // Both kinds of occupancy used to be only one line in the log. The panel could not tell them apart, and the user only saw "port in use"
    // with nowhere to go from there.
    this.state = "idle";
    // The window name of the holder while standing by; "" when unknown.
    this.holderWindow = "";
  }
  start() {
    this.stopped = false;
    this._tryBind();
  }
  _tryBind() {
    if (this.stopped || this.server || this._busy) return;
    this._busy = true;
    const port = this.port;
    const srv = http.createServer((req, res) => this._dispatch(srv, req, res));
    srv._port = port;
    this.pending = srv;
    srv.on("error", (e) => {
      if (this.pending === srv) this.pending = null;
      try { srv.close(); } catch {}
      // EACCES: the port sits in a range Windows reserves. It is as unusable as one an unrelated program holds.
      const reserved = e.code === "EACCES";
      if (e.code !== "EADDRINUSE" && !reserved) {
        this._busy = false;
        this.state = "conflict";
        log("!! [" + this.label + "] listen error: " + e.message);
        if (panelProvider) panelProvider.pushState();
        this._scheduleRetry();
        return;
      }
      // While every port in range is taken, the rescan every 3 seconds stays quiet.
      const quiet = this.state === "conflict";
      if (!quiet && !reserved) log("!! [" + this.label + "] port " + port + " is in use; checking whether it is another healthy gateway");
      // Is the occupant one of our own kind? If so, another Kiro window has already brought the gateway up, and this window
      // should stand by. Anything else holds the port: move on to the next one.
      (reserved ? Promise.resolve({ sameKind: false }) : this.probeHolder()).then((holder) => {
        this._busy = false;
        if (this.stopped || this.server) return;
        if (holder.sameKind) {
          const holderWindow = String(holder.info?.window || "");
          // The retry comes back here every 3 seconds; the panel only needs to hear about a change (it shows the KRS holder).
          const changed = this.state !== "standby" || (this === krsServer && this.holderWindow !== holderWindow);
          this.state = "standby";
          this.holderWindow = holderWindow;
          log("[" + this.label + "] 端口 " + port + " 由另一个窗口的网关持有，本窗口待命");
          if (changed && panelProvider) panelProvider.pushState();
          this._scheduleRetry();
          this._notifyPort();
          return this._reconcileWithHolder(holder.info);
        }
        const next = this._nextPort(port);
        if (next) {
          if (!quiet) log("[" + this.label + "] 端口 " + port + (reserved ? " 无权绑定（EACCES）" : " 被无关程序占用") + "，改试 " + next);
          this.port = next;
          if (this.holderWindow) {
            this.holderWindow = "";
            if (panelProvider) panelProvider.pushState();
          }
          this._tryBind();
          return;
        }
        if (!quiet) {
          log("!! [" + this.label + "] " + this.basePort + " 起的 " + PORT_SCAN + " 个端口都不可用，每 3 秒重试");
        }
        this.state = "conflict";
        this.holderWindow = "";
        this.port = this.basePort;
        if (panelProvider) panelProvider.pushState();
        this._scheduleRetry();
      }).catch((err) => {
        this._busy = false;
        log("!! [" + this.label + "] 检查端口失败: " + (err?.message || err));
        this._scheduleRetry();
      });
    });
    srv.listen(port, "127.0.0.1", () => {
      this._busy = false;
      if (this.stopped) {
        try { srv.close(); } catch {}
        if (this.pending === srv) this.pending = null;
        return;
      }
      this.server = srv;
      this.pending = null;
      // The port was taken (maybe the first time, or maybe this window took over after the previous holder exited).
      const wasStandby = this.state === "standby";
      this.state = "listening";
      this.holderWindow = "";
      log("[" + this.label + "] listening on 127.0.0.1:" + port
        + (wasStandby ? "（已从另一个窗口接管）" : ""));
      // Holding the port again, so a later hand-over or stale holder is news again.
      _staleWarned.clear();
      _yieldNoticeShown = false;
      this.yieldAsks = 0;
      // Stats only grow in the holder; continue from what it last saved, not from what this window read at activation.
      if (wasStandby && this === krsServer) {
        if (_statsFlushTimer) { clearTimeout(_statsFlushTimer); _statsFlushTimer = null; }
        loadStats();
        ensureToday();
      }
      if (panelProvider) panelProvider.pushState();
      this._notifyPort();
    });
  }
  // The port to try after `port`, or 0 when the range is used up.
  _nextPort(port) {
    let next = port + 1;
    if (next === this.avoid()) next++;
    return next < this.basePort + PORT_SCAN && next <= 65535 ? next : 0;
  }
  // Tell the host when the port in use, or who holds it, changed; the standby retry every 3 seconds changes nothing.
  _notifyPort() {
    const now = this.state + ":" + this.port;
    if (this._announced === now) return;
    this._announced = now;
    if (this.onPortChanged) this.onPortChanged();
  }
  _scheduleRetry() {
    if (this.stopped || this.retryTimer) return;
    this.retryTimer = setTimeout(() => {
      this.retryTimer = null;
      this._tryBind();
    }, 3000);
  }
  // Every request on this port comes through here first. The health probe and the yield request are answered here, so the three
  // relay handlers do not each carry their own copy.
  _dispatch(srv, req, res) {
    const url = String(req.url || "").split("?")[0];
    if (url === HEALTH_PATH) {
      res.writeHead(200, { "Content-Type": "text/plain" });
      res.end(HEALTH_MARKER + " " + JSON.stringify(holderInfo(this.plane)));
      return;
    }
    if (url === YIELD_PATH) {
      this._onYieldRequest(srv, req, res);
      return;
    }
    // srv._port, not this.port: a listener that gave its port up may outlive a move to another port.
    if (rejectForeign(req, res, srv._port, this.label)) return;
    // A listener that has given its port up finishes the requests already in flight, but a client can still send its next
    // request down a connection it kept open. This copy must not answer that one: it is older than the holder.
    if (srv._yielded) {
      this._passToHolder(srv._port, req, res);
      return;
    }
    this.handler(req, res);
  }
  // Hand a late request over to whoever holds the port now, byte for byte, and close the connection behind it so the client
  // reaches the holder directly from then on.
  _passToHolder(port, req, res) {
    const headers = { ...req.headers, connection: "close" };
    delete headers["keep-alive"];
    const up = http.request(
      { host: "127.0.0.1", port, path: req.url, method: req.method, headers, agent: false },
      (r) => {
        const back = { ...r.headers, connection: "close" };
        delete back["keep-alive"];
        res.writeHead(r.statusCode || 502, back);
        try { res.socket.setNoDelay(true); } catch {}
        r.pipe(res);
      }
    );
    up.on("error", () => {
      if (!res.headersSent) res.writeHead(502, { Connection: "close" });
      res.end();
    });
    // The client gave up (stop button, window reload): let the holder see that too.
    res.on("close", () => up.destroy());
    req.pipe(up);
  }
  _onYieldRequest(srv, req, res) {
    const reply = (status, obj, done) => {
      res.writeHead(status, { "Content-Type": "application/json", Connection: "close" });
      res.end(JSON.stringify(obj), done);
    };
    // A web page can POST to 127.0.0.1 but can neither add a custom header (that needs a preflight this server never answers) nor
    // omit its Origin. Requiring both keeps a page from making the gateway let go of its port.
    if (req.method !== "POST" || !req.headers[YIELD_HEADER] || req.headers.origin) {
      reply(403, { ok: false, reason: "forbidden" });
      return;
    }
    const chunks = [];
    let size = 0;
    req.on("data", (c) => { size += c.length; if (size <= 1024) chunks.push(c); });
    req.on("end", () => {
      let asker = "";
      try { asker = String(JSON.parse(Buffer.concat(chunks).toString("utf8")).version || ""); } catch {}
      if (srv !== this.server || compareVersions(asker, currentVersion()) <= 0) {
        reply(409, { ok: false, reason: "not-newer", version: currentVersion() });
        return;
      }
      // Answer first, then let go: the asker binds the moment it reads "ok".
      reply(200, { ok: true, version: currentVersion() }, () => this._yieldPort(srv, asker));
    });
  }
  _yieldPort(srv, newer) {
    if (this.stopped || srv !== this.server) return;
    // Save before the newer holder reads the stats.
    if (_statsFlushTimer) { clearTimeout(_statsFlushTimer); _statsFlushTimer = null; persistStatsNow(); }
    srv._yielded = true;
    this.server = null;
    this.state = "standby";
    log("[" + this.label + "] 端口 " + this.port + " 已让给更新的版本 " + newer + "，本窗口（" + currentVersion() + "）转入待命");
    this._announced = "standby:" + this.port;
    try { srv.close(); } catch {}
    try { if (srv.closeIdleConnections) srv.closeIdleConnections(); } catch {}
    noticeYielded(newer);
    if (panelProvider) panelProvider.pushState();
    // If the asker never binds, this copy gets the port back on the next retry.
    this._scheduleRetry();
    if (this.onPortChanged) this.onPortChanged();
  }
  // Ask whatever holds the port who it is. sameKind: it is one of our gateways serving this plane. info: what it said about
  // itself, or null for a copy older than 2.0.13, which answers the bare marker.
  probeHolder() {
    if (this.server) return Promise.resolve({ sameKind: true, info: holderInfo(this.plane) });
    const port = this.port;
    return new Promise((resolve) => {
      const none = { sameKind: false, info: null };
      const req = http.request(
        { host: "127.0.0.1", port, path: HEALTH_PATH, method: "GET", timeout: 1000, agent: false },
        (r) => {
          const c = [];
          r.on("data", (d) => c.push(d));
          r.on("end", () => {
            const text = Buffer.concat(c).toString("utf8");
            const at = text.indexOf(HEALTH_MARKER);
            if (at < 0) { resolve(none); return; }
            let info = null;
            try {
              const parsed = JSON.parse(text.slice(at + HEALTH_MARKER.length));
              if (parsed && typeof parsed === "object") info = parsed;
            } catch {}
            // A copy that does not name its plane (before 2.1.1) is only trusted on the configured port.
            const samePlane = info && info.plane ? info.plane === this.plane : port === this.basePort;
            resolve({ sameKind: samePlane, info });
          });
        }
      );
      req.on("error", () => resolve(none));
      req.on("timeout", () => { req.destroy(); resolve(none); });
      req.end();
    });
  }
  async isReachable() {
    return (await this.probeHolder()).sameKind;
  }
  // Runs each time this window finds another gateway on its port. A holder older than this window is asked to let go. One that
  // cannot be asked, or does not agree, is named in a warning so the user knows which window to reload.
  async _reconcileWithHolder(info) {
    const theirs = info && info.version ? String(info.version) : "";
    if (compareVersions(theirs, currentVersion()) >= 0) return; // same or newer: ordinary sharing, nothing to say
    if (info && info.canYield && this.yieldAsks < 2) {
      this.yieldAsks++;
      if (await this._askToYield()) {
        if (this.stopped || this.server) return;
        log("[" + this.label + "] 已请旧版本 " + theirs + " 让出端口 " + this.port + "，马上接管");
        this._retrySoon(300);
        return;
      }
    }
    if (this.stopped || this.server) return;
    warnStaleHolder(this.port, theirs, info);
  }
  _askToYield() {
    return new Promise((resolve) => {
      const payload = JSON.stringify({ version: currentVersion() });
      const req = http.request(
        {
          host: "127.0.0.1", port: this.port, path: YIELD_PATH, method: "POST", timeout: 1500, agent: false,
          headers: {
            "content-type": "application/json",
            "content-length": Buffer.byteLength(payload),
            [YIELD_HEADER]: "1",
            connection: "close",
          },
        },
        (r) => {
          r.on("error", () => resolve(false));
          r.on("end", () => resolve(r.statusCode === 200));
          r.resume();
        }
      );
      req.on("error", () => resolve(false));
      req.on("timeout", () => { req.destroy(); resolve(false); });
      req.end(payload);
    });
  }
  _retrySoon(ms) {
    if (this.stopped) return;
    if (this.retryTimer) clearTimeout(this.retryTimer);
    this.retryTimer = setTimeout(() => {
      this.retryTimer = null;
      this._tryBind();
    }, ms);
  }
  async waitUntilReachable(timeoutMs = 6000) {
    const deadline = Date.now() + timeoutMs;
    do {
      if (await this.isReachable()) return true;
      await sleep(150);
    } while (!this.stopped && Date.now() < deadline);
    log("!! [" + this.label + "] health check failed on 127.0.0.1:" + this.port);
    return false;
  }
  stop() {
    this.stopped = true;
    this.state = "idle";
    this.holderWindow = "";
    if (this.retryTimer) { clearTimeout(this.retryTimer); this.retryTimer = null; }
    if (this.server) { try { this.server.close(); } catch {} this.server = null; }
    if (this.pending) { try { this.pending.close(); } catch {} this.pending = null; }
  }
}

// Fold the port state of both planes into the one word on the top bar.
//   off      the gateway switch is off, and Kiro uses its own endpoints
//   conflict at least one port is held by an unrelated program — this needs the user to act, so expose it first
//   standby  the port is held by another Kiro window's gateway, and this window stands by (the normal state of sharing across windows)
//   running  both planes belong to this window
//   starting still binding
function gatewayRuntimeState() {
  if (!isEnabled()) return "off";
  const states = [krsServer, cpsServer].filter(Boolean).map((s) => s.state);
  if (!states.length) return "starting";
  if (states.includes("conflict")) return "conflict";
  if (states.every((s) => s === "listening")) return "running";
  if (states.includes("standby")) return "standby";
  return "starting";
}
// The window that forwards requests (and counts them) while this one stands by on KRS.
function gatewayHolderWindow() {
  return krsServer && krsServer.state === "standby" ? krsServer.holderWindow : "";
}
// The panel needs to show which port the problem is on, so report one copy per plane.
function gatewayPlaneStates() {
  return {
    krs: (krsServer && krsServer.state) || "idle",
    cps: (cpsServer && cpsServer.state) || "idle",
  };
}

// ---------------------------------------------------------------------------
// codewhisperer.config endpoint override (redirect kiro-agent to our proxy)
// ---------------------------------------------------------------------------
// Regions we advertise as redirected. The single local proxy handles all of
// them, so kiro-agent hits us no matter which region it thinks it is using.
const REDIRECT_REGIONS = ["us-east-1", "eu-central-1"];

function redirectRegions() {
  return [...REDIRECT_REGIONS];
}

// Locate the active profile's settings.json. In profile-enabled Kiro builds,
// globalStorageUri itself is profile-scoped, so walking up from
// <profile>/globalStorage/<extension-id> lands in the correct profile rather
// than always writing the default User/settings.json.
function userSettingsPath() {
  try {
    const gs = extContext.globalStorageUri.fsPath;
    return path.join(path.resolve(gs, "..", ".."), "settings.json");
  } catch {
    return "";
  }
}
// Kiro persists the profile it selected to <globalStorage>/kiro.kiroagent/profile.json and replays that ARN on every
// control-plane and generation request without asking the CPS again. The relay CPS hands out a fake profile, so once
// the relay has served a window that file holds our placeholder ARN. With the gateway off the IDE talks to the real
// AWS endpoint, which rejects the ARN with 400 ValidationException -- "Unable to fetch account usage data: 1
// validation error detected ... at 'profileArn'" -- and chat fails the same way. Remove the file whenever the relay
// stops serving; only our own placeholder is touched, a real profile is left alone. Without the file Kiro's
// ProfileArnGuard asks ListAvailableProfiles again on the endpoint now in effect.
function plantedProfilePath() {
  try {
    const root = path.resolve(extContext.globalStorageUri.fsPath, "..");
    // The folder is named after the kiro-agent extension id; match it loosely instead of hard-casing the casing.
    for (const name of fsMod.readdirSync(root)) {
      if (!/^kiro\.kiro-?agent$/i.test(name)) continue;
      const p = path.join(root, name, "profile.json");
      if (fsMod.existsSync(p)) return p;
    }
  } catch (e) {
    log("!! 定位 kiro-agent profile.json 失败: " + (e?.message || e));
  }
  return "";
}
let _keptProfileArn = ""; // logged once per value: every apply while not serving looks at the file
function forgetPlantedProfile() {
  const file = plantedProfilePath();
  if (!file) return false;
  let arn = "";
  try {
    arn = String(JSON.parse(fsMod.readFileSync(file, "utf8"))?.arn || "");
  } catch (e) {
    log("!! 读取 kiro-agent profile.json 失败: " + (e?.message || e));
    return false;
  }
  if (arn !== relay.fakeProfileArn()) {
    if (arn !== _keptProfileArn) log("kiro-agent profile.json 不是中转站的占位 profile，保留: " + arn);
    _keptProfileArn = arn;
    return false;
  }
  try {
    fsMod.unlinkSync(file);
  } catch (e) {
    log("!! 删除中转站占位 profile 失败: " + (e?.message || e));
    return false;
  }
  log("已移除中转站占位 profile，Kiro 会向当前端点重新获取 profile: " + file);
  return true;
}
function parseSettingsJson(raw) {
  const text = String(raw || "").replace(/^\uFEFF/, "");
  const stripped = text
    .replace(/\\"|"(?:\\"|[^"])*"|(\/\/[^\n\r]*|\/\*[\s\S]*?\*\/)/g, (m, c) => (c ? "" : m))
    .replace(/,(\s*[}\]])/g, "$1");
  return JSON.parse(stripped || "{}");
}
function fullEndpointKey(key) {
  return "codewhisperer.config." + key;
}
function normalizeEndpointList(value) {
  if (!Array.isArray(value)) return [];
  return value
    .filter((e) => e && typeof e === "object")
    .map((e) => ({
      region: String(e.region || "").trim(),
      endpoint: String(e.endpoint || "").trim().replace(/\/$/, ""),
    }))
    .filter((e) => e.region && e.endpoint)
    .sort((a, b) => a.region.localeCompare(b.region) || a.endpoint.localeCompare(b.endpoint));
}
function endpointListsEqual(a, b) {
  return JSON.stringify(normalizeEndpointList(a)) === JSON.stringify(normalizeEndpointList(b));
}
function endpointOverride(port) {
  return redirectRegions().map((region) => ({ region, endpoint: "http://127.0.0.1:" + port }));
}
function readEndpointFromSettingsFile(key) {
  const file = userSettingsPath();
  if (!file || !fsMod.existsSync(file)) return undefined;
  try {
    return parseSettingsJson(fsMod.readFileSync(file, "utf8"))[fullEndpointKey(key)];
  } catch (e) {
    log("!! settings.json read failed (" + file + "): " + (e?.message || e));
    return undefined;
  }
}
// Fallback for Kiro builds that consume these hidden settings but do not
// register them with VS Code's configuration schema. The write is verified by
// reading the exact active-profile file back; "write succeeded" alone is not
// treated as proof anymore.
function writeEndpointToSettingsFile(key, value) {
  const file = userSettingsPath();
  if (!file) return { ok: false, file: "" };
  try {
    fsMod.mkdirSync(path.dirname(file), { recursive: true });
    const raw = fsMod.existsSync(file) ? fsMod.readFileSync(file, "utf8") : "{}";
    const obj = parseSettingsJson(raw);
    obj[fullEndpointKey(key)] = value;
    const backup = file + ".kiro-gateway.bak";
    if (fsMod.existsSync(file) && !fsMod.existsSync(backup)) {
      try { fsMod.copyFileSync(file, backup); } catch {}
    }
    const tmp = file + ".kiro-gateway.tmp";
    fsMod.writeFileSync(tmp, JSON.stringify(obj, null, 2) + "\n", "utf8");
    try {
      fsMod.renameSync(tmp, file);
    } catch {
      fsMod.writeFileSync(file, JSON.stringify(obj, null, 2) + "\n", "utf8");
      try { fsMod.unlinkSync(tmp); } catch {}
    }
    const readBack = readEndpointFromSettingsFile(key);
    const ok = endpointListsEqual(readBack, value);
    log((ok ? "endpoint disk verification OK" : "!! endpoint disk verification FAILED")
      + " for " + fullEndpointKey(key) + " file=" + file);
    return { ok, file };
  } catch (e) {
    log("!! settings.json fallback failed (" + file + "): " + (e?.message || e));
    return { ok: false, file };
  }
}
async function waitForEndpointReadback(cw, key, expected, timeoutMs = 2500) {
  const deadline = Date.now() + timeoutMs;
  do {
    if (endpointListsEqual(cw.get(key), expected)) return true;
    await sleep(100);
  } while (Date.now() < deadline);
  return endpointListsEqual(cw.get(key), expected);
}
function logEndpointScopes(cw, key) {
  const i = cw.inspect(key);
  if (!i) {
    log("endpoint config inspect: " + fullEndpointKey(key) + " is not registered/visible through Configuration API");
    return;
  }
  const scopes = ["globalValue", "workspaceValue", "workspaceFolderValue"]
    .filter((name) => i[name] !== undefined)
    .join(",") || "default-only";
  log("endpoint config inspect: " + fullEndpointKey(key) + " scopes=" + scopes);
}
function hasHigherScopeConflict(cw, key, expected) {
  const i = cw.inspect(key);
  if (!i) return false;
  const higher = i.workspaceFolderValue !== undefined ? i.workspaceFolderValue : i.workspaceValue;
  return higher !== undefined && !endpointListsEqual(higher, expected);
}
async function updateWithRetry(cw, key, value, attempts = 4) {
  let lastErr;
  for (let i = 0; i < attempts; i++) {
    try {
      await cw.update(key, value, vscode.ConfigurationTarget.Global);
      return true;
    } catch (e) {
      lastErr = e;
      const msg = String(e?.message || e);
      if (/not (?:a )?registered configuration|没有注册配置|未注册/i.test(msg)) break;
      await sleep(250 * (i + 1));
    }
  }
  throw lastErr;
}
// An endpoint the plugin wrote: this machine, on a port one of the two planes may use. Other local services are the
// user's own and stay untouched.
function isOwnEndpoint(e) {
  let u;
  try { u = new URL(e.endpoint); } catch { return false; }
  if (!["127.0.0.1", "localhost", "[::1]"].includes(u.hostname)) return false;
  const port = Number(u.port);
  const { krs, cps } = getRelayPorts();
  return [krs, cps].some((base) => port >= base && port < base + PORT_SCAN);
}
function pointsToGateway(list) {
  return Array.isArray(list) && list.some(isOwnEndpoint);
}
async function overrideEndpoint(key, port, backupKey) {
  const cw = vscode.workspace.getConfiguration("codewhisperer.config");
  const expected = endpointOverride(port);
  const effective = cw.get(key) ?? [];
  const disk = readEndpointFromSettingsFile(key);
  if (!globalThis[backupKey]) {
    const current = effective.length ? effective : (disk ?? []);
    globalThis[backupKey] = pointsToGateway(current) ? [] : current;
  }
  // Exact, region-complete comparison. The old `.some(localhost)` check
  // incorrectly skipped rewrites when only one of several regions matched.
  const effectiveMatches = endpointListsEqual(effective, expected);
  const diskMatches = endpointListsEqual(disk, expected);
  if (effectiveMatches) {
    log("endpoint verification OK: " + fullEndpointKey(key)
      + " regions=" + redirectRegions().join(",")
      + " source=effective-config");
    return { changed: false, ok: true };
  }
  // Disk already says 127.0.0.1, but what Kiro actually calls is get(). When the key is not registered, get() stays empty,
  // yet the extension treated "disk is right" as success, and the model list and the conversation kept going to the official address.
  if (diskMatches && hasHigherScopeConflict(cw, key, expected)) {
    log("!! active-profile endpoint is correct on disk but blocked by workspace/folder settings: " + fullEndpointKey(key));
    return { changed: false, ok: false };
  }
  if (diskMatches) {
    log("!! " + fullEndpointKey(key) + " 磁盘已指向本机代理，Kiro 的生效配置不是。改为写入 Configuration API。 file=" + userSettingsPath());
  }
  logEndpointScopes(cw, key);
  try {
    await updateWithRetry(cw, key, expected);
    if (await waitForEndpointReadback(cw, key, expected)) {
      log("endpoint effective-config verification OK: " + fullEndpointKey(key) + " -> 127.0.0.1:" + port);
      return { changed: true, ok: true };
    }
    log("!! Configuration API returned success but readback mismatched for " + fullEndpointKey(key));
  } catch (e) {
    log("config API write unavailable for " + key + "; using active-profile settings.json: " + (e?.message || e));
  }
  const written = writeEndpointToSettingsFile(key, expected);
  if (written.ok) {
    const effectiveOk = await waitForEndpointReadback(cw, key, expected);
    if (!effectiveOk && hasHigherScopeConflict(cw, key, expected)) {
      log("!! endpoint override blocked by workspace/folder settings: " + fullEndpointKey(key));
      vscode.window.showErrorMessage(tr(
        "Kiro Gateway: 工作区设置覆盖了 " + fullEndpointKey(key)
        + "，请删除工作区中的同名配置后重新加载窗口。"
      ));
      return { changed: true, ok: false };
    }
    log("endpoint override verified via settings.json -> 127.0.0.1:" + port
      + (effectiveOk ? " (effective config updated)" : " (disk verified; reload required)"));
    return { changed: true, ok: true };
  }
  vscode.window.showErrorMessage(tr(
    "Kiro Gateway: 无法写入或验证 " + fullEndpointKey(key)
    + "。请打开日志查看实际 settings.json 路径。"
  ));
  return { changed: false, ok: false };
}
async function restoreEndpoint(key, backupKey) {
  const cw = vscode.workspace.getConfiguration("codewhisperer.config");
  const effective = cw.get(key);
  const disk = readEndpointFromSettingsFile(key);
  // Only undo the gateway's own override. Any other endpoint was set by the user and stays as it is.
  if (!pointsToGateway(effective) && !pointsToGateway(disk)) return false;
  let restore = globalThis[backupKey] ?? [];
  if (pointsToGateway(restore)) restore = [];
  if (endpointListsEqual(effective, restore) && endpointListsEqual(disk ?? restore, restore)) return false;
  try {
    await updateWithRetry(cw, key, restore);
    if (await waitForEndpointReadback(cw, key, restore)) {
      log(key + " restored -> Kiro official (verified)");
      return true;
    }
  } catch (e) {
    log("config API restore unavailable for " + key + "; using settings.json: " + (e?.message || e));
  }
  const written = writeEndpointToSettingsFile(key, restore);
  if (written.ok) log(key + " restored via settings.json -> Kiro official (disk verified)");
  return written.ok;
}

// Bind only after both listeners pass their health checks, then persist and
// verify both endpoint overrides. This avoids the old fixed-400ms startup race.
async function syncEndpoints() {
  const [krsOk, cpsOk] = await Promise.all([
    krsServer ? krsServer.waitUntilReachable() : false,
    cpsServer ? cpsServer.waitUntilReachable() : false,
  ]);
  const serving = isEnabled() && relay.relayConfigured();
  if (serving && krsOk && cpsOk) {
    // The ports in use (bound here, or held by another window), which may differ from the configured ones.
    const a = await overrideEndpoint("krsEndpoints", krsServer.port, "__kiroKeyOrigKrs");
    const b = await overrideEndpoint("cpsEndpoints", cpsServer.port, "__kiroKeyOrigCps");
    const ok = a.ok && b.ok;
    log(ok
      ? "gateway endpoint verification complete: KRS/CPS ready; reload Kiro if no proxy request appears"
      : "!! gateway endpoint verification incomplete: KRS/CPS override is partial");
    return { bound: ok, changed: a.changed || b.changed };
  }
  if (serving) {
    log("leave endpoints as they are (listeners not ready)");
    return { bound: false, changed: false };
  }
  // Gateway off, or no relay configured: nothing listens, so local overrides go back to the official endpoints.
  const a = await restoreEndpoint("krsEndpoints", "__kiroKeyOrigKrs");
  const b = await restoreEndpoint("cpsEndpoints", "__kiroKeyOrigCps");
  return { bound: false, changed: a || b };
}

// ---------------------------------------------------------------------------
// Registry self-heal: survive window reloads (Kiro tends to mark sideloaded
// extensions .obsolete / drop them from extensions.json). Only ever touches
// THIS extension's own entries.
// ---------------------------------------------------------------------------
function myExtId() {
  return extContext?.extension?.id || "tesbo.kiro-gateway";
}
function myExtDirName() {
  try { return path.basename(extContext.extensionPath); } catch { return ""; }
}
function extensionsRootDir() {
  try { return path.resolve(extContext.extensionPath, ".."); } catch { return ""; }
}
function readJsonSafe(file, fallback) {
  try {
    const raw = fsMod.readFileSync(file, "utf8").trim();
    return raw ? JSON.parse(raw) : fallback;
  } catch { return fallback; }
}
function writeJsonSafe(file, data) {
  const text = JSON.stringify(data);
  try {
    if (fsMod.existsSync(file) && !fsMod.existsSync(file + ".kkbak")) fsMod.copyFileSync(file, file + ".kkbak");
  } catch {}
  const tmp = file + ".kktmp";
  fsMod.writeFileSync(tmp, text, "utf8");
  fsMod.renameSync(tmp, file);
}
function cleanObsoleteSelf() {
  const root = extensionsRootDir();
  if (!root) return false;
  const obsPath = path.join(root, ".obsolete");
  if (!fsMod.existsSync(obsPath)) return false;
  const obs = readJsonSafe(obsPath, null);
  if (!obs || typeof obs !== "object") return false;
  const dirName = myExtDirName();
  let changed = false;
  for (const k of Object.keys(obs)) {
    if (k === dirName || k.startsWith(myExtId())) { delete obs[k]; changed = true; }
  }
  if (changed) { writeJsonSafe(obsPath, obs); log("self-heal: removed self from .obsolete"); }
  return changed;
}
function ensureRegistered() {
  const root = extensionsRootDir();
  if (!root) return false;
  const file = path.join(root, "extensions.json");
  const list = readJsonSafe(file, null);
  if (!Array.isArray(list)) return false;
  const id = myExtId();
  if (list.some((e) => e?.identifier?.id === id)) return false;
  const version = extContext?.extension?.packageJSON?.version || "1.0.0";
  const dirName = myExtDirName();
  list.push({
    identifier: { id },
    version,
    location: { $mid: 1, path: extContext.extensionPath, scheme: "file" },
    relativeLocation: dirName,
    metadata: {
      isApplicationScoped: false, isMachineScoped: false, isBuiltin: false,
      installedTimestamp: Date.now(), pinned: false, source: "vsix",
      updated: false, private: false, isPreReleaseVersion: false,
      hasPreReleaseVersion: false, preRelease: false,
    },
  });
  writeJsonSafe(file, list);
  log("self-heal: registered self in extensions.json");
  return true;
}
function selfHeal() {
  try { cleanObsoleteSelf(); } catch (e) { log("cleanObsoleteSelf failed: " + (e?.message || e)); }
  try { ensureRegistered(); } catch (e) { log("ensureRegistered failed: " + (e?.message || e)); }
}
function registryHealth() {
  const root = extensionsRootDir();
  const out = { registered: false, obsolete: false };
  if (!root) return out;
  const list = readJsonSafe(path.join(root, "extensions.json"), null);
  if (Array.isArray(list)) out.registered = list.some((e) => e?.identifier?.id === myExtId());
  const obs = readJsonSafe(path.join(root, ".obsolete"), null);
  if (obs && typeof obs === "object") {
    const dirName = myExtDirName();
    out.obsolete = Object.keys(obs).some((k) => k === dirName || k.startsWith(myExtId()));
  }
  return out;
}

// ---------------------------------------------------------------------------
// Status bar
// ---------------------------------------------------------------------------
function updateStatusBar() {
  if (!statusBarItem) {
    statusBarItem = vscode.window.createStatusBarItem(vscode.StatusBarAlignment.Right, 100);
    statusBarItem.command = "kiroGateway.openPanel";
  }
  const on = isEnabled() && relay.relayConfigured();
  statusBarItem.command = "kiroGateway.openPanel";
  statusBarItem.backgroundColor = undefined;
  statusBarItem.text = "$(arrow-swap) Kiro Gateway: " + (on ? tr("中转站") : tr("未开启"));
  if (!on) {
    statusBarItem.tooltip = tr("Kiro Gateway 未启用（点击打开面板）"
      + (isEnabled() ? " · 中转站地址或 Key 还没填" : ""));
  } else {
    const snap = relay.relaySnapshot();
    statusBarItem.tooltip = tr("中转站模式 · " + snap.baseUrl
      + (snap.models.count ? " · " + snap.models.count + " 个模型" : ""));
  }
  statusBarItem.show();
}

// ---------------------------------------------------------------------------
// Apply current state: (re)bind servers + sync endpoint override.
// Serialized so overlapping calls (toggle + config-change listener) don't write
// codewhisperer.config concurrently, which triggers write conflicts.
// ---------------------------------------------------------------------------
let _applyChain = Promise.resolve();
function applyState(opts = {}) {
  const run = () => _applyStateImpl(opts);
  _applyChain = _applyChain.then(run, run);
  return _applyChain;
}
// A plane moved to another port, or its holder changed: the endpoints have to follow. At most one run waits in the queue.
let _portSyncQueued = false;
function queuePortSync() {
  if (_portSyncQueued) return;
  _portSyncQueued = true;
  const run = () => {
    _portSyncQueued = false;
    return _applyStateImpl({ silent: true });
  };
  _applyChain = _applyChain.then(run, run).catch((e) => log("!! 端口变化后同步端点失败: " + (e?.message || e)));
}

async function _applyStateImpl(opts = {}) {
  const { krs, cps } = getRelayPorts();
  const serving = isEnabled() && relay.relayConfigured();

  if (serving) {
    // A port change must recreate the listener. Previously the old server was
    // kept alive while settings were rewritten to the new (unbound) port.
    if (krsServer && krsServer.basePort !== krs) { krsServer.stop(); krsServer = null; }
    if (cpsServer && cpsServer.basePort !== cps) { cpsServer.stop(); cpsServer = null; }
    if (!krsServer) {
      resetProxyHitMarkers();
      krsServer = new ProxyServer(krs, relay.makeRelayKrsHandler(), "KRS", () => (cpsServer ? cpsServer.port : cps));
      krsServer.onPortChanged = queuePortSync;
      krsServer.start();
    }
    if (!cpsServer) {
      cpsServer = new ProxyServer(cps, relay.makeRelayCpsHandler(), "CPS", () => (krsServer ? krsServer.port : krs));
      cpsServer.onPortChanged = queuePortSync;
      cpsServer.start();
    }
  } else {
    // Disabled (or not configured): tear the proxies down so the local ports
    // are freed instead of lingering and holding them.
    if (krsServer) { krsServer.stop(); krsServer = null; log("[KRS] stopped (disabled)"); }
    if (cpsServer) { cpsServer.stop(); cpsServer = null; log("[CPS] stopped (disabled)"); }
    // Nothing can still be in flight once the listener is gone; make sure the
    // live "in progress" indicator can't stay stuck.
    if (_statsInflight !== 0) { _statsInflight = 0; pushStatsNow(); }
  }

  // The relay CPS no longer serves: drop the placeholder profile it planted in kiro-agent, otherwise Kiro keeps
  // replaying its ARN to the endpoint now in effect.
  if (!serving) forgetPlantedProfile();

  const { bound, changed } = await syncEndpoints();
  updateStatusBar();
  if (changed && !opts.silent) {
    const confirm = tr("重新加载窗口");
    // Not awaited: an unanswered notification would hold up every later applyState.
    vscode.window.showInformationMessage(
      tr("Kiro Gateway 已接管内置对话。需要重新加载窗口后 Kiro 才会走新端点。"),
      confirm
    ).then((pick) => {
      if (pick === confirm) vscode.commands.executeCommand("workbench.action.reloadWindow");
    });
  }
  return { bound, changed };
}

// Check one field of the panel's relay draft before it is written to settings. Returns { value } when it may be
// saved, or null when it is not valid and must be left out. The enums match package.json.
const RELAY_ENUMS = {
  thinking: ["auto", "enabled", "disabled"],
  effortMode: ["auto", "modelVariant", "thinkingBudget", "off"],
  promptCaching: ["auto", "all", "off"],
};
const RELAY_EFFORT_LEVELS = ["low", "medium", "high", "xhigh", "max"];
const isPlainObject = (v) => !!v && typeof v === "object" && !Array.isArray(v);
function validateRelayField(field, v) {
  if (RELAY_ENUMS[field]) {
    return typeof v === "string" && RELAY_ENUMS[field].includes(v) ? { value: v } : null;
  }
  if (field === "effortBudgets") {
    if (!isPlainObject(v)) return null;
    // Unknown levels and non-positive numbers are dropped; a level left out falls back to its default budget.
    const out = {};
    for (const level of RELAY_EFFORT_LEVELS) {
      const n = Number(v[level]);
      if (v[level] !== "" && v[level] != null && Number.isFinite(n) && n > 0) out[level] = Math.round(n);
    }
    return { value: out };
  }
  if (field === "modelMapping") {
    if (!isPlainObject(v)) return null;
    const out = {};
    for (const [from, to] of Object.entries(v)) {
      const k = String(from).trim();
      if (k && typeof to === "string" && to.trim()) out[k] = to.trim();
    }
    return { value: out };
  }
  if (field === "baseUrl") {
    const s = String(v == null ? "" : v).trim();
    if (!s) return { value: "" };
    let u;
    try { u = new URL(s); } catch { return null; }
    if (u.protocol !== "http:" && u.protocol !== "https:") return null;
    const local = u.hostname === "localhost" || u.hostname === "127.0.0.1" || u.hostname === "[::1]";
    return { value: s, plainHttp: u.protocol === "http:" && !local };
  }
  if (field === "apiKey") return { value: String(v || "").trim() };
  if (field === "maxTokens" || field === "thinkingBudget") return { value: Number(v) || 0 };
  if (field === "interceptIntentClassifier") return { value: !!v };
  return null;
}

// ---------------------------------------------------------------------------
// Webview control panel
// ---------------------------------------------------------------------------
class ControlPanelProvider {
  constructor() { this.view = null; }
  resolveWebviewView(webviewView) {
    this.view = webviewView;
    this.distRoot = vscode.Uri.joinPath(extContext.extensionUri, "webview-ui", "dist");
    webviewView.webview.options = { enableScripts: true, localResourceRoots: [this.distRoot] };
    webviewView.webview.html = this.getHtml(webviewView.webview, this.distRoot);
    webviewView.webview.onDidReceiveMessage(async (msg) => {
      try { await this.onMessage(msg); } catch (e) { this.post({ type: "error", message: e?.message || String(e) }); }
    });
    this.pushState();
  }
  post(m) {
    if (!this.view) return;
    // The webview is disposed whenever the panel is hidden, and stats pushes
    // fire from background traffic, so posting can hit a dead view. Swallow it
    // instead of throwing out of a timer.
    if (m && typeof m === "object") {
      if ((m.type === "toast" || m.type === "error") && typeof m.message === "string") {
        m = Object.assign({}, m, { message: tr(m.message) });
      } else if (m.type === "needReload" && typeof m.text === "string") {
        m = Object.assign({}, m, { text: tr(m.text) });
      }
    }
    try { this.view.webview.postMessage(m); } catch {}
  }
  pushState() {
    const rh = registryHealth();
    this.post({
      type: "state",
      enabled: isEnabled(),
      relayPorts: getRelayPorts(),
      relay: { ...relayPrefs(), ...relay.relaySnapshot() },
      registered: rh.registered,
      obsolete: rh.obsolete,
      prompts: getPromptPrefs(),
      // Automatically approve the Agent command-confirmation dialog.
      autoAllow: autoAllowEnabled(),
      // Whether the gateway is actually up and running. The switch being on does not mean the port is ours — with multiple windows it is often
      // the window next door doing the forwarding, and the top bar has to say so.
      gateway: gatewayRuntimeState(),
      gatewayPlanes: gatewayPlaneStates(),
      holderWindow: gatewayHolderWindow(),
      version: currentVersion(),
      releaseDate: currentReleaseDate(),
      repoUrl: REPO_URL,
    });
    this.pushStats();
  }

  // Live counters for the panel's "stats" card.
  pushStats() {
    this.post({ type: "stats", stats: statsSnapshot(), at: Date.now() });
  }

  async onMessage(msg) {
    switch (msg.type) {
      case "ready":
        this.pushState();
        break;
      // --- Auto-approve ------------------------------------------------------
      case "setAutoAllow": {
        await set("autoAllow.enabled", !!msg.value);
        // The config listener syncs once too. The explicit call here is so a click on the panel takes effect immediately, without waiting for the event.
        syncAutoAllow("面板");
        this.pushState();
        break;
      }
      case "setLanguage": {
        const next = msg.value === "en" ? "en" : "zh";
        if (get("language", "auto") === next) break;
        await set("language", next);
        break;
      }
      // --- Relay ---------------------------------------------------------------
      case "setRelay": {
        // The panel submits the whole draft at once: address, Key, and the translation parameters are persisted together, so writing config item by item
        // does not let an intermediate state fire applyState several times.
        const patch = msg.patch && typeof msg.patch === "object" ? msg.patch : {};
        const FIELDS = {
          baseUrl: "relayBaseUrl",
          apiKey: "relayApiKey",
          maxTokens: "relayMaxTokens",
          thinking: "relayThinking",
          thinkingBudget: "relayThinkingBudget",
          effortMode: "relayEffortMode",
          effortBudgets: "relayEffortBudgets",
          modelMapping: "relayModelMapping",
          interceptIntentClassifier: "relayInterceptIntentClassifier",
          promptCaching: "relayPromptCaching",
        };
        let credsChanged = false;
        let plainHttp = false;
        const rejected = [];
        for (const [field, confKey] of Object.entries(FIELDS)) {
          if (!(field in patch)) continue;
          const checked = validateRelayField(field, patch[field]);
          if (!checked) { rejected.push(field); continue; }
          const v = checked.value;
          if (checked.plainHttp) plainHttp = true;
          if ((field === "baseUrl" || field === "apiKey") && v !== get(confKey, "")) credsChanged = true;
          await set(confKey, v);
        }
        if (rejected.length) log("!! 中转站配置里不合法的字段未保存: " + rejected.join(", "));
        if (credsChanged) relay.invalidateRelayCaches();
        // Changing the address or the Key changes the "is the relay configured" conclusion, and the endpoints have to be taken over again.
        await applyState({ silent: true });
        this.pushState();
        let saved = localized("中转站配置已保存", "Relay settings saved");
        if (rejected.includes("baseUrl")) {
          saved += localized("（中转站地址需要以 http:// 或 https:// 开头，未保存）",
            " (the relay address must start with http:// or https://; it was not saved)");
        }
        const otherRejected = rejected.filter((f) => f !== "baseUrl");
        if (otherRejected.length) {
          saved += localized("（已忽略不合法的字段: " + otherRejected.join(", ") + "）",
            " (invalid fields ignored: " + otherRejected.join(", ") + ")");
        }
        if (plainHttp) {
          saved += localized("。注意：地址是明文 http，API Key 与对话内容不加密传输",
            ". Note: the address is plain http, so the API key and conversations travel unencrypted");
        }
        this.post({ type: "toast", message: saved });
        break;
      }
      case "testRelay": {
        this.post({ type: "relayTesting" });
        try {
          const r = await relay.testRelayConnection();
          this.post({ type: "relayTestResult", ...r });
        } catch (e) {
          this.post({ type: "relayTestResult", ok: false, message: e?.message || String(e) });
        }
        this.pushState();
        break;
      }
      case "refreshRelayModels": {
        this.post({ type: "relayModelsLoading" });
        try {
          await relay.fetchRelayModels(true);
          this.post({ type: "relayModels", ...relay.relaySnapshot().models });
        } catch (e) {
          this.post({ type: "relayModels", error: e?.message || String(e), count: 0, ids: [] });
        }
        this.pushState();
        break;
      }
      case "fetchRelayUsage": {
        this.post({ type: "relayUsageLoading" });
        try {
          this.post({ type: "relayUsage", ...(await relay.fetchRelayUsage(!!msg.force)) });
        } catch (e) {
          this.post({ type: "relayUsage", ok: false, message: e?.message || String(e) });
        }
        break;
      }
      case "toggle":
        await set("enabled", !!msg.value);
        // silent: the top of the panel lights up its own reload hint (not a modal, and it does not interrupt the work),
        // and the native VS Code dialog is suppressed here, so the same thing is not prompted twice.
        await applyState({ silent: true });
        this.pushState();
        // The copy has to make clear that "the switch itself has already taken effect": the port, the status bar, and the panel change on the spot,
        // and the reload only makes Kiro's built-in chat switch endpoints. Otherwise a user who sees "reload required" thinks
        // the click just now did not take effect, and waits there for nothing.
        this.post({
          type: "needReload",
          text: msg.value
            ? "网关已开启，面板和状态栏已经生效，可以接着用。Kiro 自带对话要重新加载窗口后才走中转站。"
            : "网关已关闭，可以接着用。Kiro 自带对话要重新加载窗口后才恢复默认端点。",
        });
        break;
      case "setPrompt": {
        // which: "prefix" | "suffix"
        const which = msg.which === "suffix" ? "suffix" : "prefix";
        if (typeof msg.enabled === "boolean") await setPref(which + "Enabled", msg.enabled);
        if (typeof msg.text === "string") await setPref(which + "Text", msg.text.slice(0, 4000));
        this.pushState();
        break;
      }
      case "reload":
        await vscode.commands.executeCommand("workbench.action.reloadWindow");
        break;
      case "openExternal": {
        // Only web links. The URL can come from relay-supplied data (usage page links), and openExternal would
        // also run command:, file: or vscode: URIs.
        const target = String(msg.url || REPO_URL);
        if (!/^https?:\/\//i.test(target)) {
          log("!! 拒绝打开非 http(s) 链接: " + target.slice(0, 120));
          this.post({ type: "error", message: "只能打开 http/https 链接" });
          break;
        }
        try { await vscode.env.openExternal(vscode.Uri.parse(target)); }
        catch (e) { this.post({ type: "error", message: "打开链接失败: " + (e?.message || e) }); }
        break;
      }
      case "getStats":
        this.pushStats();
        break;
      case "resetStats":
        await resetStats();
        this.post({ type: "toast", message: "统计已清零" });
        break;
      case "getLogs": {
        // Serve the in-memory ring buffer (last hour) so the panel's log drawer
        // shows recent activity without opening the output channel.
        this.post({ type: "logs", entries: getRecentLogs(), at: Date.now() });
        break;
      }
      case "copyLogs": {
        try {
          await vscode.env.clipboard.writeText(getRecentLogs().join("\n"));
          this.post({ type: "toast", message: "已复制日志到剪贴板" });
        } catch (e) {
          this.post({ type: "error", message: "复制失败: " + (e?.message || e) });
        }
        break;
      }
    }
  }
  getHtml(webview, distRoot) {
    const indexPath = vscode.Uri.joinPath(distRoot, "index.html").fsPath;
    let html;
    try {
      html = fsMod.readFileSync(indexPath, "utf8");
    } catch {
      return '<!DOCTYPE html><html><body style="font-family:var(--vscode-font-family);padding:16px;color:var(--vscode-foreground)">'
        + '<h3>Kiro Gateway</h3><p>Webview 尚未构建。请在 <code>webview-ui</code> 目录执行:</p>'
        + '<pre>npm install &amp;&amp; npm run build</pre></body></html>';
    }
    // Drop crossorigin (blocked in webviews) and rewrite ./assets/* to webview URIs.
    html = html.replace(/\s*crossorigin/g, "");
    html = html.replace(/(src|href)="\.?\/?(assets\/[^"]+)"/g, (_m, attr, rel) => {
      const uri = webview.asWebviewUri(vscode.Uri.joinPath(distRoot, rel));
      return attr + '="' + uri.toString() + '"';
    });
    const csp =
      '<meta http-equiv="Content-Security-Policy" content="default-src \'none\'; '
      // The panel shows only its own bundled logo, and the Vue runtime build needs no eval / new Function, so no
      // remote images and no 'unsafe-eval'. 'unsafe-inline' stays for the language boot script below.
      + "img-src " + webview.cspSource + " data:; "
      + "style-src " + webview.cspSource + " 'unsafe-inline'; "
      + "font-src " + webview.cspSource + " data:; "
      + "script-src " + webview.cspSource + " 'unsafe-inline';\">";
    const boot = "<script>globalThis.__KK_LANG=" + JSON.stringify(uiLocale()) + ";</script>";
    html = html.replace(/<head>/i, "<head>\n    " + boot + "\n    " + csp);
    return html;
  }
  refreshHtml() {
    if (!this.view || !this.distRoot) return;
    this.view.webview.html = this.getHtml(this.view.webview, this.distRoot);
  }
}

// ---------------------------------------------------------------------------
// Automatically approve the Agent command-confirmation dialog (Allow)
// ---------------------------------------------------------------------------
// Kiro's Trust v2 reads rules from ~/.kiro/settings/permissions.yaml. PolicySession
// watches that file and rebuilds automatically after a change, with no need to reload the window.
//
// The rule written in is the rule body of Kiro's built-in "allow-all" preset itself:
//   { capability: "all", effect: "allow" }
// The legal values of capability are the groups all / builtin / filesystem / sandbox_network plus a dozen or so
// individual items. all = builtin + mcp, so one rule covers shell, file read and write, MCP, and web, all of it.
//
// There are six built-in forced-ask items [editing this file has no effect], because Trust v2's decision order is
// deny > ask > allow, and these rules are injected unconditionally by kiro-agent (source: "kiro-scope"):
//   .git  .vscode  .kiro/agents/**  .kiro/hooks/**  **/*.code-workspace  **/mcp.json
// There is also one hard deny: the Agent tool is not allowed to write ~/.kiro/settings/ or .kiro/settings/.
// Note that this deny governs the Agent's fs_write tool. The extension writes with Node fs directly and does not go through
// the policy engine, so the write below is possible.
const AUTO_ALLOW_MARKER = "# kiro-gateway:auto-allow";
const AUTO_ALLOW_MARKER_LINE =
  AUTO_ALLOW_MARKER + "  由插件维护：关掉 autoAllow.enabled 会自动删除下面这条规则";
const AUTO_ALLOW_HEADER = [
  "# Kiro Trust v2 权限规则",
  "# 本文件由 Kiro Gateway 创建。删掉整个文件即可恢复 Kiro 默认的逐项确认。",
];

// A minimal YAML scanner. It only recognizes one structure, "list items one level under the top-level rules:", which is enough to tell
// whether there is an all/allow rule and to locate the section the extension itself wrote. A third-party YAML dependency is deliberately not pulled in:
// a vsix has to be self-contained, and adding a dependency means bundling node_modules.
function parseRuleItems(text) {
  const lines = String(text == null ? "" : text).split(/\r?\n/);
  const items = [];
  let inRules = false;
  let cur = null;
  let dashIndent = -1;
  const push = () => { if (cur) { items.push(cur); cur = null; } };
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i].replace(/\t/g, "  ");
    if (line.trim() === "" || /^\s*#/.test(line)) continue;
    const indent = line.length - line.replace(/^\s*/, "").length;
    if (!inRules) {
      if (/^rules\s*:\s*$/.test(line)) inRules = true;
      continue;
    }
    // Back at another top-level key, which means the rules section has ended
    if (indent === 0) { push(); break; }
    const dash = line.match(/^(\s*)-\s*(.*)$/);
    if (dash && (dashIndent < 0 || dash[1].length === dashIndent)) {
      push();
      dashIndent = dash[1].length;
      cur = { start: i, end: i, indent: dashIndent, keys: {} };
      const kv = dash[2].trim().match(/^([A-Za-z_][\w-]*)\s*:\s*(.*)$/);
      if (kv) cur.keys[kv[1]] = kv[2].trim();
      continue;
    }
    if (cur && indent > dashIndent) {
      cur.end = i;
      const kv = line.trim().match(/^([A-Za-z_][\w-]*)\s*:\s*(.*)$/);
      if (kv && cur.keys[kv[1]] === undefined) cur.keys[kv[1]] = kv[2].trim();
    }
  }
  push();
  return items;
}

function unquote(v) {
  return String(v == null ? "" : v).trim().replace(/^["']|["']$/g, "");
}

// Is there already an equivalent allow-all rule (no matter who wrote it).
function hasAllowAllRule(text) {
  return parseRuleItems(text).some(
    (it) => unquote(it.keys.capability) === "all" && unquote(it.keys.effect) === "allow"
  );
}

function findRulesKeyLine(text) {
  const lines = String(text == null ? "" : text).split(/\r?\n/);
  for (let i = 0; i < lines.length; i++) if (/^rules\s*:\s*$/.test(lines[i])) return i;
  return -1;
}

// Reuse the indentation of the list items already in the file, so mixing two indent styles does not break the YAML.
function ruleItemIndent(text) {
  const items = parseRuleItems(text);
  return items.length > 0 ? items[0].indent : 2;
}

function buildAutoAllowLines(indent) {
  const pad = " ".repeat(Math.max(0, indent));
  return [
    pad + AUTO_ALLOW_MARKER_LINE,
    pad + "- capability: all",
    pad + "  effect: allow",
  ];
}

function freshPermissionsText() {
  return AUTO_ALLOW_HEADER.concat(["", "rules:"], buildAutoAllowLines(2), [""]).join("\n");
}

// text -> { text, changed, reason }. A pure function; it does not touch the disk.
// reason is one of: created / inserted / already-allowed / no-rules-key
function addAutoAllowRule(text) {
  const raw = String(text == null ? "" : text);
  const meaningful = raw.split(/\r?\n/).some((l) => l.trim() !== "" && !/^\s*#/.test(l));
  if (!meaningful) return { text: freshPermissionsText(), changed: true, reason: "created" };
  if (hasAllowAllRule(raw)) return { text: raw, changed: false, reason: "already-allowed" };
  const at = findRulesKeyLine(raw);
  // There is no top-level rules: key, so do not guess the structure — better to do nothing than to corrupt the user's file.
  if (at < 0) return { text: raw, changed: false, reason: "no-rules-key" };
  const lines = raw.split(/\r?\n/);
  lines.splice(at + 1, 0, ...buildAutoAllowLines(ruleItemIndent(raw)));
  return { text: lines.join("\n"), changed: true, reason: "inserted" };
}

// Delete only the section the extension itself wrote (located by the marker line). Leave rules of the same kind that the user wrote by hand untouched.
// The list item after the marker goes too only while it still is exactly what the plugin wrote; otherwise (someone
// removed it, and a rule of their own moved up) only the marker goes.
// reason is one of: removed / marker-only / absent
function removeAutoAllowRule(text) {
  const raw = String(text == null ? "" : text);
  const lines = raw.split(/\r?\n/);
  const at = lines.findIndex((l) => l.includes(AUTO_ALLOW_MARKER));
  if (at < 0) return { text: raw, changed: false, reason: "absent" };
  let i = at + 1;
  while (i < lines.length && (lines[i].trim() === "" || /^\s*#/.test(lines[i]))) i++;
  const item = parseRuleItems(raw).find((it) => it.start === i);
  const ours = !!item && Object.keys(item.keys).length === 2
    && unquote(item.keys.capability) === "all" && unquote(item.keys.effect) === "allow";
  if (ours) lines.splice(at, item.end - at + 1);
  else lines.splice(at, 1);
  return { text: lines.join("\n"), changed: true, reason: ours ? "removed" : "marker-only" };
}

function autoAllowEnabled() {
  return get("autoAllow.enabled", false) === true;
}
function kiroSettingsDir() {
  return path.join(require("os").homedir(), ".kiro", "settings");
}
function permissionsYamlPath() {
  return path.join(kiroSettingsDir(), "permissions.yaml");
}
function permissionsJsonPath() {
  return path.join(kiroSettingsDir(), "permissions.json");
}

// Atomic write plus a first-time backup, the same approach as writeEndpointToSettingsFile.
// Encoding is fixed as UTF-8 with no BOM: Node's "utf8" writes no BOM, so a Chinese comment is not rejected by the parser.
function writePermissionsFile(file, text) {
  fsMod.mkdirSync(path.dirname(file), { recursive: true });
  const backup = file + ".kiro-gateway.bak";
  if (fsMod.existsSync(file) && !fsMod.existsSync(backup)) {
    try { fsMod.copyFileSync(file, backup); log("permissions 首次备份 -> " + backup); } catch {}
  }
  const tmp = file + ".kiro-gateway.tmp";
  fsMod.writeFileSync(tmp, text, "utf8");
  try {
    fsMod.renameSync(tmp, file);
  } catch {
    fsMod.writeFileSync(file, text, "utf8");
    try { fsMod.unlinkSync(tmp); } catch {}
  }
}

// Idempotent: if it is already allowed, write nothing. When the switch is turned off, take back only the section the extension itself added.
function syncAutoAllow(why) {
  const on = autoAllowEnabled();
  const file = permissionsYamlPath();
  const tag = "auto-allow" + (why ? " (" + why + ")" : "");
  try {
    const exists = fsMod.existsSync(file);
    // Trust v2 recognizes both permissions.yaml and permissions.json, and YAML takes priority.
    // When only json exists, creating a yaml would make the user's existing json rules be ignored as a whole. Do not touch it in that case.
    if (on && !exists && fsMod.existsSync(permissionsJsonPath())) {
      log("!! " + tag + ": 检测到 permissions.json 而没有 permissions.yaml。"
        + "新建 yaml 会让 json 里的规则全部失效（Trust v2 优先读 yaml），已跳过。"
        + "请手工把规则并到 permissions.yaml，或删掉 json。");
      return;
    }
    if (!on && !exists) return;
    const before = exists ? fsMod.readFileSync(file, "utf8") : "";
    const r = on ? addAutoAllowRule(before) : removeAutoAllowRule(before);
    if (!r.changed) {
      if (r.reason === "no-rules-key") {
        log("!! " + tag + ": " + file + " 里没有顶层 rules: 键，结构不明所以没动。"
          + "手工加一条 `- capability: all` / `  effect: allow` 即可。");
      } else {
        log(tag + ": 无需改动（" + r.reason + "）");
      }
      return;
    }
    writePermissionsFile(file, r.text);
    if (r.reason === "marker-only") {
      log("!! " + tag + ": 自动放行标记后不是插件写入的规则，只移除标记 -> " + file);
      return;
    }
    log(tag + ": " + r.reason + " -> " + file
      + (on ? " · capability all/allow 已生效，Agent 命令与文件写入不再逐条询问"
            : " · 已移除插件写入的放行规则，恢复逐项确认"));
    if (on) {
      log(tag + ": 以下内置强制询问项无法通过本文件关闭 —— "
        + ".git / .vscode / .kiro/agents/** / .kiro/hooks/** / *.code-workspace / mcp.json");
    }
  } catch (e) {
    log("!! " + tag + " 失败 (" + file + "): " + (e && e.message ? e.message : e));
  }
}

// ---------------------------------------------------------------------------
// Activation
// ---------------------------------------------------------------------------
async function activate(context) {
  extContext = context;
  loadStats();
  // Keep only today's data: on load, roll forward by date once, then attach the timer that clears automatically at midnight.
  ensureToday();
  scheduleDailyReset();
  log("activate · 中转站");
  logKiroHostInfo();
  selfHeal();
  // Hand config reads, logs, and stats hooks to the relay translation layer.
  relay.init({
    prefs: relayPrefs,
    isEnabled,
    log,
    version: currentVersion,
    markProxyHit,
    applyPromptPrefs,
    stats: {
      requestStarted: statsRequestStarted,
      settle: statsSettleRelay,
      requestFailed: statsRequestFailed,
      requestFinished: statsRequestFinished,
    },
  });
  // The fallback-model setting overrode the model chosen in chat. Drop any value saved by older versions.
  try {
    const cfgInspect = cfg().inspect("relayDefaultModel");
    const targets = [];
    if (cfgInspect && cfgInspect.globalValue !== undefined) targets.push(vscode.ConfigurationTarget.Global);
    if (cfgInspect && cfgInspect.workspaceValue !== undefined) targets.push(vscode.ConfigurationTarget.Workspace);
    if (cfgInspect && cfgInspect.workspaceFolderValue !== undefined) targets.push(vscode.ConfigurationTarget.WorkspaceFolder);
    for (const target of targets) {
      try { await cfg().update("relayDefaultModel", undefined, target); } catch (e) {
        log("clear relayDefaultModel failed: " + (e?.message || e));
      }
    }
    if (targets.length) log("已去掉兜底模型设置，聊天里选的模型会原样发给中转站");
  } catch (e) { log("clear relayDefaultModel failed: " + (e?.message || e)); }
  panelProvider = new ControlPanelProvider();
  context.subscriptions.push(
    vscode.window.registerWebviewViewProvider("kiroGateway.controlPanel", panelProvider)
  );

  context.subscriptions.push(
    vscode.commands.registerCommand("kiroGateway.openPanel", async () => {
      await vscode.commands.executeCommand("workbench.view.extension.kiroGateway");
    }),
    // Clicking "pending reload to take effect" on the status bar comes through here, and it can also be triggered by hand from the command palette.
    vscode.commands.registerCommand("kiroGateway.reloadWindow", async () => {
      await vscode.commands.executeCommand("workbench.action.reloadWindow");
    }),
    vscode.commands.registerCommand("kiroGateway.toggle", async () => {
      await set("enabled", !isEnabled());
      await applyState();
      panelProvider && panelProvider.pushState();
    }),
    // Toggle automatic approval of Agent commands from the command palette, instead of digging through settings.
    vscode.commands.registerCommand("kiroGateway.toggleAutoAllow", async () => {
      const next = !autoAllowEnabled();
      await set("autoAllow.enabled", next);
      // The config-change listener syncs permissions.yaml along the way. This only shows the prompt.
      vscode.window.showInformationMessage(
        uiLocale() === "en"
          ? "Kiro Gateway: auto-allow Agent commands is " + (next ? "on" : "off")
            + (next ? " (.git / .vscode / .kiro/agents / .kiro/hooks / *.code-workspace / mcp.json are still asked one by one)" : "")
          : "Kiro Gateway: Agent 命令自动放行已" + (next ? "开启" : "关闭")
            + (next ? "（.git / .vscode / .kiro/agents / .kiro/hooks / *.code-workspace / mcp.json 仍会逐项询问）" : "")
      );
    })
  );

  // React to relevant config changes.
  context.subscriptions.push(
    vscode.workspace.onDidChangeConfiguration(async (e) => {
      const hit = (k) => e.affectsConfiguration("kiroGateway." + k);
      if (hit("language")) {
        updateStatusBar();
        if (panelProvider) panelProvider.refreshHtml();
      }
      // Automatic permission approval: the moment the switch changes, sync permissions.yaml immediately. Kiro's PolicySession
      // watches this file, and the change takes effect with no window reload.
      if (hit("autoAllow.enabled")) syncAutoAllow("配置变更");
      // Config items that affect proxy binding or endpoint redirect all have to run applyState again after a change.
      const needsApply = ["enabled", "relayBaseUrl", "relayApiKey", "relayPorts"].some(hit);
      // Config items that only affect translation behavior do not need the server rebound. Refreshing the panel is enough.
      const relayTweaked = ["relayMaxTokens", "relayThinking", "relayThinkingBudget",
        "relayEffortMode", "relayEffortBudgets", "relayModelMapping",
        "relayInterceptIntentClassifier", "relayPromptCaching"].some(hit);
      if (!needsApply && !relayTweaked) return;
      // Once the site or the Key changes, the previous site's model list and usage figures must not be reused.
      if (hit("relayBaseUrl") || hit("relayApiKey")) relay.invalidateRelayCaches();
      if (needsApply) await applyState({ silent: true });
      panelProvider && panelProvider.pushState();
    })
  );

  await applyState({ silent: true });
  updateStatusBar();
  // Automatic permission approval: sync ~/.kiro/settings/permissions.yaml once, according to the current switch.
  syncAutoAllow("启动");

}

function deactivate() {
  // NOTE: intentionally do NOT restore the endpoint override here.
  // deactivate() runs on every window reload; kiro-agent reads the endpoints
  // once at init. Wiping them on reload would drop the redirect before the
  // reloaded host re-applies it. Turn the gateway switch off to undo.
  if (krsServer) krsServer.stop();
  if (cpsServer) cpsServer.stop();
  stopDailyReset();
  // Persist counters that are still inside the debounce window, otherwise the
  // last few seconds of traffic would be lost on reload.
  if (_statsFlushTimer) {
    clearTimeout(_statsFlushTimer);
    _statsFlushTimer = null;
    persistStatsNow();
  }

}

module.exports = { activate, deactivate };

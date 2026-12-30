# Kiro Gateway

English | [中文](README.zh-CN.md)

A Kiro extension that routes the built-in chat through a local gateway.

Kiro's chat requests are translated into Anthropic Messages and forwarded to an Anthropic-compatible relay that you configure. The model list comes from that endpoint. The gateway listens on local ports `19830` and `19831`.

The extension id is `tesbo.kiro-gateway`. Commands and settings use the `kiroGateway` prefix, for example `kiroGateway.enabled`.

## Install

Kiro checks [Open VSX](https://open-vsx.org) for extension updates. Once Kiro Gateway is listed there, install it from Kiro's Extensions view. A new version shows up in the Extensions view, under Updates. With **Extensions: Auto Update** turned on, Kiro downloads it for you. After it is installed, the extension entry shows **Restart Extensions**. That restarts the extension host when you choose. The extension does not scan its own install folder and does not ask you to reload for an update.

A copy installed from a VSIX file stays outside that update list. Use the Extensions view if you want later versions to show up there.

Kiro reads the gateway endpoints once, when the window starts. After you turn the gateway on, reload the window.

When the gateway is on but no relay is configured, the extension restores the official endpoints.

## Several windows and upgrades

Every Kiro window starts its own copy of the extension, but the local ports are shared, so only one window holds them. The other windows stand by and take over when the holder goes away. Kiro sends every request to the holder, so the version that counts is the one running in the holder's window, not the one installed on disk.

After you install a new version, reload the window that holds the ports. Reloading only the window you are looking at is not enough: if another window still holds the ports with the old version, that old copy keeps forwarding and the new one stands by behind it.

From 2.0.13 on, a window that starts with a newer version asks an older holder to let go. It takes the ports within a second, the requests already running finish, and the old window shows a notice to reload itself. A holder older than 2.0.13 cannot be asked. The new window then warns that an older version holds the ports, and takes over by itself once the other Kiro windows are reloaded or closed.

To see which copy holds the ports, open Output → Kiro Gateway in each window. `listening on 127.0.0.1:19830` marks the holder, and the `plugin=` line at the top of the same log gives its version. A window on standby logs that another window holds the port.

If an unrelated program holds `19830` or `19831`, the gateway tries the next port up (19832, 19833 …, at most 20 counted from the configured port) and points Kiro at the port it got. The log shows `[KRS] 端口 19830 被无关程序占用，改试 19832` followed by `listening on 127.0.0.1:19832`. It stays on that port after the other program exits; reloading the window starts from the configured port again. Reload the window when the port changed while Kiro was running.

The local proxy only accepts requests made by Kiro itself. Requests from browser pages are refused with 403 and logged as `拒绝请求`.

## Publishing

Publish each release to Open VSX. Kiro can then update it from the Extensions view. The Open VSX namespace is `tesbo`.

Create an access token at [open-vsx.org](https://open-vsx.org) after signing the publisher agreement, then either:

```bash
npm run package
npx --yes ovsx publish *.vsix -p "$OVSX_PAT"
```

or add the token as the `OVSX_PAT` repository secret. The publish workflow runs when a GitHub release is published.

## Relay

1. Open the **Kiro Gateway** sidebar.
2. Enter the Anthropic base URL and the relay API key. A missing `/v1` is added automatically.
3. Test the connection. The test only lists models.
4. Save, turn the gateway on, and reload the window.

Saved relay settings are restored when the panel is opened again.

All `kiroGateway.*` settings are read from your user settings only. Values in workspace or folder settings have no effect.

When the relay reports usage per request, each turn shows "Est. Credits Used" the way Kiro's own service does. The plugin sends `x-gateway-usage: v1`, and the relay appends one `gateway_usage` event with the charge to the end of the stream. A relay that does not support it is unaffected and the turn still shows the elapsed time only.

The panel has three tabs. **Usage** shows today on this machine, the quota, and the relay's own records. **Connection** holds the address, the key, the connection test, and the model list. **Settings** holds the forwarding parameters, the pinned prompts, and the local switches.

- **Today · this machine** counts every request this window's gateway forwarded since 00:00: requests, failures, credits, input tokens (with the cached part), output tokens, and credits per hour. It updates as requests come in. The credits are the charge the relay appends to each stream and the tokens are the upstream's own counts; a relay that sends no charge shows 0. Only the window holding the gateway port counts, so a window on standby shows a line saying which window has the stats instead of this card.
- **Quota** shows the 5-hour and weekly windows, each with used / limit, a bar, the reset time, and the time left. It refreshes when the tab opens, every 60 seconds while it is on screen, and 3 seconds after a request finishes. A window the relay reports no limit for shows "No limit". A seat-pool reading that did not come back shows "No reading", because the pool still has a limit. A key with limits of its own lists those windows instead. These come from a KiroTool-style `/api/pub/quota` with a `windows` list; a relay without one shows both windows as "No limit", plus its credit cap if it reports one.
- **Relay records** is what the relay's usage endpoint reports. For a KiroTool-style relay that is its last N requests, which can span several days. Models are grouped without regard to case. The cache hit rate counts only the records that report a cache read; llmgateway leaves it empty for requests it routed to Kiro, which reports credits only, so those requests stay out of the rate. A key whose records are all Kiro shows no hit rate.

## Theme and language

The panel follows Kiro's light and dark theme. Text follows Kiro's language. Chinese and English are both included. `kiroGateway.language` can force one of them (`auto`, `zh`, or `en`). The button at the top of the panel switches between 中文 and EN.

## Development

`extension.js` and `relay.js` are the extension source. `webview-ui/dist` is the built panel. The Vue project that produced that bundle is not in this repository yet.

`webview-ui/dist/assets/kk-usage.js` is hand-written: the usage cards on the Usage tab. It uses the Vue runtime from the bundle's vendor chunk. The bundle `assets/index-relayform.js` was edited by hand in three places to use it: the import on its first line, the store's `stats` handler (which keeps the new fields), and the three sub-tabs. A rebuilt bundle needs those three again.

The panel was edited in place on the built bundle: the direct-connection UI was removed, and the pinned prompts and registry status were moved into the relay Settings tab. Rebuilding from the Vue project would bring the direct-connection UI back, so the same removals and moves would have to be redone against the 2.1.0 bundle.

Do not commit relay API keys.

## License

MIT. See [LICENSE](LICENSE).

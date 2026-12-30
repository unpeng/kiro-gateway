# Changelog

## 2.1.2 — 2026-12-30

- A window whose gateway is on standby no longer shows the "Today · this machine" card. Those numbers only grow in the window holding the port, so the card is replaced by a line naming that window.
- When a standby window takes the port over, it carries on from the stats the previous holder saved.

## 2.1.1 — 2026-12-30

Hardening of the relay route.

- Settings are read from user settings only. `kiroGateway.*` values in workspace or folder settings are ignored, so a repository cannot change the relay address or switch auto-allow on.
- A port held by an unrelated program, or reserved by Windows, no longer leaves the gateway stuck: each plane tries the next port up (up to 20, counted from the configured one), and Kiro's endpoints point at the port actually in use. Only endpoints on those ports are treated as the gateway's own; other local endpoints you set are left alone.
- The local proxy refuses requests from browser pages: anything with an `Origin` header, or a `Host` other than `127.0.0.1`, `localhost` or `[::1]` on its own port, gets 403.
- A reply that is cut off (the connection drops, or the stream ends without `message_stop`) is now an error that Kiro retries, instead of being shown as a finished answer with a half-written tool call. Stopping a request yourself is not counted as a failure.
- Upstream errors: a 2xx answer that is not an event stream is reported as an error, 413 makes Kiro compact the conversation, and the relay key is masked in error text and logs.
- Request translation: `max_tokens` is capped at the model's output limit, tool schemas are passed through unchanged, `output_config` is sent only when the effort level is not already applied through a variant model or a thinking budget, and only the current message is checked for intent classification. A conversation id that cannot go into a header no longer fails the request.
- A placeholder profile is removed whenever the gateway is not serving, an unanswered reload notification no longer blocks later changes, and turning auto-allow off removes only the rule the plugin wrote.
## 2.1.0 — 2026-12-30

The API key direct route has been removed; the relay is the only route. Its keys and JSON credentials, failover, liveness checks, automatic refill, region detection, panel pages, the `apiKeys`, `mode`, `region`, `ports`, liveness and endpoint settings, and the Test API Key, Import JSON Credential Files, Switch Mode and Check Key Liveness Now commands are gone with it. The pinned prompts are now on the relay's Settings tab.

When the gateway is on but no relay is configured, it now restores the official endpoints, so Kiro is not left pointing at a local port nothing listens on. Only endpoints that point at this machine are restored; endpoints you set yourself are left alone. The Settings tab also shows the extension's registry status again.

## 2.0.20 — 2026-12-29
Errors on the relay route now reach Kiro as errors, so Kiro's own retry and compaction work. A relay that answered with a non-2xx status, or could not be reached, was turned into an assistant reply ("❌ …") that ended the turn normally. It is now returned the way the real endpoint does it: 429 as ThrottlingException with the relay's Retry-After, 5xx, 408 and connection failures as InternalServerException (both retried by Kiro), a too-long prompt as ValidationException with CONTENT_LENGTH_EXCEEDS_THRESHOLD (Kiro compacts), and any other 4xx as ValidationException with the relay's message. An error event in the middle of a reply used to be ignored, so a truncated answer or a half-written tool call looked complete; the stream now ends with an exception and the unfinished tool call is not handed to Kiro.
## 2.0.19 — 2026-12-27
Turning the gateway off, or switching from the relay route to the official route, no longer leaves Kiro with a profile the real AWS endpoint rejects. The relay answers Kiro's profile query with a placeholder profile, and Kiro saves the one profile it is offered to `profile.json` in the kiro-agent storage, then sends that ARN with every later request without asking again. With the gateway off those requests reached AWS, which refused the placeholder ARN: the account panel showed "Unable to fetch account usage data: 1 validation error detected ... at 'profileArn'", and chat with the real account failed the same way. The placeholder file is now removed whenever the relay stops serving; it is removed only when it holds the plugin's own placeholder, a real profile is left alone. Without the file Kiro asks the endpoint in effect for the profile again, so after a reload the real account is used. A placeholder left by 2.0.18 or earlier is removed the next time the relay stops serving; until then, delete the file by hand with the gateway off.
## 2.0.18 — 2026-12-11
Each relay request now carries Kiro's conversation id in an `x-session-id` header (left out when the request has none or the id is longer than 64 characters). A relay that groups requests by conversation, such as llmgateway's session-sticky seat scheduling and its per-conversation logs, could not tell conversations apart before: the plugin sent only `x-client`. Nothing changes for a relay that ignores the header.
## 2.0.17 — 2026-12-11
Kiro's context circle and auto-compaction now follow relays that report token usage only at the end of the stream. Zhipu's Anthropic-compatible endpoint (and other relays in front of it) sends `0` input tokens at `message_start` and the real usage, cache reads included, only in the last `message_delta`. The percentage was worked out only at `message_start` and otherwise taken from the relay's own `contextUsagePercentage`, so for these models no percentage ever reached Kiro: the circle stayed put and a long conversation was never compacted until the upstream refused it. When the relay sends no percentage, it is now worked out from the usage in `message_delta` (input plus cache reads and writes, over the model's context window from `/v1/models`, 200K if the relay does not list one); a value the relay sends still wins, and an identical value is not sent twice.
## 2.0.16 — 2026-11-30
Stopping a request while the relay is still waiting for the first byte now cancels the relay request too. The relay used to keep generating, and charging, until it finished; only a stream that had already started was cancelled. A request body over 64 MB is refused with 413, and a relay that sends no response headers within 120 seconds gets an error instead of waiting up to 30 minutes. A relay stream that closes without an error now ends the response and is counted in today's stats.
Background work runs only in the Kiro window that holds the gateway ports. Other windows used to run the same account probes, liveness generations (each costs a generation), key refills and token refreshes, so every extra window multiplied the traffic. A window starts or stops this work when it takes or hands over the ports.
A JSON credential whose refresh fails is not retried on every request. It waits 30 seconds, then doubles up to 10 minutes; while it waits, an access token that has not expired is still used. A refresh token rejected with `invalid_grant` is not retried until the credential is imported again.
The relay records card decides per record whether the relay's `prompt_tokens` already includes cache reads, so mixing both kinds of relay no longer makes the hit rate jump. Records that report no `prompt_tokens` (only an estimate) are left out of the hit rate.
The panel opens only http and https links, ignores relay settings of the wrong type and key indexes that are not whole numbers, and warns when a remote relay address uses plain http. Its content policy no longer allows `unsafe-eval` or remote images. Pending save and removal timers are cleared when the extension stops. The auto-refresh note says every 30 seconds, as it does.

## 2.0.15 — 2026-11-30
The cache hit rate on the relay records card no longer counts requests that report no cache read. llmgateway (v2.8.55 and later) sends `cache_tokens: null` for requests it routed to Kiro, because Kiro reports only credits and their input is an estimate; their input used to go into the denominator while the hit count stayed 0, which pulled the rate down. The rate now uses only records with a cache read, and the card hides the rate when none have one. Total input still counts every record. Against an older llmgateway, which sends 0 for Kiro requests, the rate is the same as before.
## 2.0.14 — 2026-11-26

The relay page is split into Usage, Connection and Settings tabs, so the numbers are no longer mixed in with the forms. Usage has three cards: today on this machine, the quota, and the relay's own records. The connection and settings forms are the same as before, moved into their tabs.

Today's counters now count relay requests properly. Credits on the relay route were always 0, because the relay translation never reported a charge; they now come from the charge the relay appends to each stream, the same figure Kiro shows as Est. Credits Used. Tokens on the relay route are the upstream's own counts instead of a byte estimate, split into input (with the cached part) and output. Every request and charge also lands in a per-hour bucket, shown as a chart. The API key page uses the same card. Today's numbers saved by an older version keep their totals but have no hourly split.

The quota card always shows the 5-hour and weekly windows. A window the relay reports no limit for shows "No limit", with what was used when the relay says. A seat-pool reading that did not come back shows "No reading" rather than "No limit". A relay that reports no windows at all shows both as "No limit" and its credit cap, if any, on its own row. The card refreshes when the tab opens, every 60 seconds while it is on screen, and 3 seconds after a request finishes; it stops while the panel is hidden.

When the quota cannot be loaded, the card says why. A relay that refuses the key (HTTP 401 or 403 from the usage style that answered before) gets "the relay refused this key" instead of "could not recognize the usage format", and the card lists what each style answered; the same goes to the log. "Open the relay's usage page" goes to `/portal/ui` on llmgateway, the only relay that reports quota windows; other relays keep the site root. The panel footer shows the date of the running version, read from this changelog, instead of the fixed `2026-11-06`.

## 2.0.13 — 2026-11-26

An upgrade no longer gets stuck behind an old copy in another Kiro window. The window that holds the gateway ports now says its version and window name when another copy checks on it. A copy that finds an older holder asks it to let go, takes the ports within a second, and the old window shows a notice to reload. Requests already running finish, and a request that reaches the old holder on a connection kept open is passed on to the new one. A holder older than 2.0.13 cannot be asked, so the new window warns that an older version holds the ports and says to reload the other windows. Two asks at most, then a warning, so a holder that agrees and keeps the port cannot cause a loop.

The relay usage card groups models without regard to case, so `GLM-5.4` and `glm-5.4` count as one model. It also lists the 5-hour and weekly quota, each with its reset time, when the relay sends a `windows` list. A key with limits of its own shows those windows instead (5-hour, daily, weekly, monthly, total). A relay that sends no `windows` keeps the single credit-cap line. The panel footer still shows `2026-11-06`.

## 2.0.12 — 2026-11-26

Relay mode shows "Est. Credits Used" again. The translation never sent Kiro's `meteringEvent` frame, so a relayed turn reported the elapsed time only. Each relay request now carries `x-gateway-usage: v1`. A relay that supports it appends one `gateway_usage` event with the request's charge to the end of the stream, and that charge is passed on to Kiro as the metering frame. A relay that does not support it is unaffected: the header is ignored and no frame is sent. The panel footer still shows `2026-11-06`.

## 2.0.11 — 2026-11-06

Relay mode now uses IPv4 (`family: 4`) and retries at most three times when TLS fails with `before secure TLS`. Same URL, same headers, same body. Timeouts and disconnects after the handshake are not resent. Official direct mode already did this; the chat line "无法连接中转站" was the relay path giving up on the first handshake drop. The panel footer still shows `2026-11-06`.

## 2.0.10 — 2026-11-06

The user-rate wait is 3s, then 6s, then 12s (at most three times). 2.0.9 waited 15s, which is longer than Kiro will hold a request with no bytes, so the toast became "Your connection was interrupted" after a successful resend. Still the same key, same endpoint, same body. The panel footer still shows `2026-11-06`.

## 2.0.9 — 2026-11-06

An HTTP 429 is treated as a user rate limit even when the body is only `ThrottlingException` / `Rate exceeded` and has no `USER_REQUEST_RATE_EXCEEDED` token. 2.0.8 missed those and handed the error to Kiro immediately if patience mode was off. The wait is still the same request, same key, same endpoint. The panel footer still shows `2026-11-06`.

## 2.0.8 — 2026-11-06

A user rate limit (`USER_REQUEST_RATE_EXCEEDED` / "sending requests faster") now waits for `retryAfter` (at least 15 seconds, at most three times) and resends the same request on the same key and endpoint. It does not switch endpoints, switch accounts, or rewrite the user message. The panel keeps one switch, on by default. Keyword match/reply rules and the 2-second retry interval are gone. After the waits are used up, the error goes back to Kiro. The panel footer shows `2026-11-06`.

## 2.0.7 — 2026-11-04

JSON BuilderId now uses Kiro's fixed profile `arn:aws:codewhisperer:us-east-1:638616132270:profile/AAAACCCCXXXX`. Github and Google use the other fixed profile unless the credential already has one. That replaces the IDE login's profile on proxied usage, models, chat, and MCP. A JSON key no longer keeps the official `/mcp` passthrough, and a window without this credential no longer restores official endpoints while the gateway is still on. The imported FREE / used / total chip is shown from the snapshot until live usage returns. The panel footer shows `2026-11-04`.

## 2.0.6 — 2026-11-03

The relay fallback-model field is gone. It was replacing the model selected in chat, so a Haiku turn still went out as whatever id was filled in there. The model id Kiro sends is now forwarded as-is, unless `kiroGateway.relayModelMapping` has an entry for it. A saved fallback value is cleared on startup. The panel footer still shows `2026-11-03`.

## 2.0.5 — 2026-11-03

Relay mode now tells Kiro when a reply has finished. Anthropic `stop_reason` is forwarded as `metadataEvent.stopReason` (`END_TURN`, `MAX_TOKENS`, `TOOL_USE`, and the other reasons Kiro already understands). A completed relay answer is no longer treated as truncated, so Kiro does not retry that turn or append a `Continue` user message. The panel footer still shows `2026-11-03`.

## 2.0.4 — 2026-11-03

The panel follows Kiro's language, with a Chinese / English switch at the top and a `kiroGateway.language` setting (`auto`, `zh`, `en`). The two buttons at the top only change the page. The route that is running stays until you confirm; confirming stops that route and reloads the window. Cancel leaves it running. Code comments in `extension.js` and `relay.js` are English.

## 2.0.3 — 2026-11-03

The Open VSX namespace is `tesbo`. The extension id is `tesbo.kiro-gateway`. Commands, settings, and saved state still use the `kiroGateway` prefix. The panel footer still shows the release date `2026-11-03`.

## 2.0.2 — 2026-11-03

The Open VSX namespace is `kiro-gateway`. The extension id is `kiro-gateway.kiro-gateway`. The `local` namespace already belonged to someone else, so 2.0.1 could not be published there.

Commands, settings, and saved state still use the `kiroGateway` prefix. The panel footer still shows the release date `2026-11-03`.

## 2.0.1 — 2026-11-03

Extension updates are left to Kiro. Install the extension from the Extensions view so Kiro can list a new version there and apply it with Restart Extensions. The extension no longer scans the local install every 10 seconds, and the panel no longer has an update banner or an auto-reload switch.

The panel footer still shows the release date `2026-11-03`.

## 2.0.0 — 2026-11-03

First public release of Kiro Gateway. The extension id is `local.kiro-gateway`. Commands, settings, and saved state use the `kiroGateway` prefix.

This repository starts at 2.0.0. It is the open-source line of the plugin that was previously installed as 1.1.46. Builds numbered 1.1.47 through 1.1.52 are not part of this repository and should not be installed over it.

The panel footer shows the version from `package.json` and the release date `2026-11-03`.

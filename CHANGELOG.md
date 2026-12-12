# Changelog

All notable changes to CorpGate are documented in this file.

The format is based on [Keep a Changelog](https://keepachangelog.com/en/1.1.0/),
and this project adheres to [Semantic Versioning](https://semver.org/spec/v2.0.0.html).

## [1.2.4] - 2026-12-13

### Added
- Per-rule `case_sensitive` flag across SQLite (`patterns.case_sensitive`), `PatternEngine`, `PatternEditorApi` (`POST /api/patterns`, `PUT /api/patterns/:id`), `RulePreviewApi` / `RulePreviewWorker`, and the Rule editor modal (`Switch` for "Case sensitive" / "Учитывать регистр") and rule details display.
- Safe one-time `rule_env_like_case_sensitive_v1` migration setting `case_sensitive: 1` on built-in `pat_env_like` rules (preserving `enabled`, `pattern`, and `label_template`) so lowercase assignments such as `token = "..."` are skipped in linear-time `RE2JS` matching.

### Changed
- Switched `HostLaunch` (used by `start`, `restart`, `open`, `update`, and `mcp-bridge`) to direct detached hidden background spawn (`windowsHide: true`, `stdio: 'ignore'`, `child.unref()`) by default—eliminating `schtasks`/`conhost` overhead and `_npx` cache mismatches from user terminals—while keeping OS scheduler launch available via `--via-scheduler` for sandboxed agents.
- Added an $O(1)$ `byValue` index and revision-scoped caches (`VaultCache`) in `VaultStore` for `snapshot()`, sorted active secrets, and deduplicated `PreparedSecret` variant lists, eliminating repeated per-leaf sorts, `Set` allocations, and redundant snapshot rebuilds.
- Updated `AutoSecretStore.register()` to check `findByValue(realValue)` before computing the 14 `SecretRepresentations.variants`, throttled internal `pruneExpired()` scans to at most once every `60_000` ms per `VaultDatabase`, and added `beginAutoTouchBatch()` / `flushAutoTouchBatch()` in `VaultStore` + `CorpGateProxyServer` to persist touched auto-secrets in one SQLite transaction per request.
- Added optional `onMatch` callback to `TextReplacer.replace` / `replacePrepared` and `VaultStore.maskOutboundText` so `CorpGateProxyServer` records outbound `interceptedSecrets` in the same pass without a redundant full-text `checkAndRecord` scan.
- Extracted `SlidingStreamTransformer.compile()` returning `CompiledSlidingMatcher`, cached it on `VaultSnapshot`, and reused it across `StreamRelay`, `SseTransformer`, and `StreamBuffers` content blocks.
- Added $O(1)$ protection-generation fast-path in `RuntimeSessions.refreshProtection()` (via `VaultStore.protectionGeneration()` / `SecretRedactor.getGeneration()`), generation-scoped `SecretRedactor` snapshot caching, and `includes('$${<')` guard in `SecretRedactor.project()`.
- Added incremental capture memoization in `ResponseChangeEvidence.snapshot()` (invalidating on projection generation changes), single-entry string normalization reuse in `ResponseNormalizer` / `StreamRelay`, shallow-spread delta emission in protocol stream adapters (`AnthropicStream`, `ResponsesStream`, `ChatStream`, `GeminiStream`), cached parent-dir/byte-counter tracking in `RuntimeLogger`, and `transactions_session_url` SQLite index in `VaultDatabase`.
- Optimized frontend rendering by caching `SessionAliases.matcher()`, indexing `SessionOccurrences.turns()` with a `Map`, memoizing `CallInspector` / `SessionOccurrencesView` computations, caching `OverviewStore` session previews across 80 ms stream ticks, caching `CallTokenText` token regexes and `RelativeTime` `Intl.RelativeTimeFormat` instances, moving `SecretTokenBadge` observers/listeners into an opened-only child (keeping `useIntersection` on summary chips), and skipping redundant unchanged `VaultStore` emits when SSE is connected.

### Fixed
- Use `corp-gate@latest` in `HostCommand` host launcher commands (fixing `corp-gate update` stale `_npx` cache mismatch loops, with clean upgrade and removal for pre-`1.2.4` plain `corp-gate` tasks, Run registry entries, Startup shortcuts, and Unix autostart files) and raise default `RuntimeSettings.startupTimeoutMs` to `45000` ms for cold Windows Task Scheduler starts.

## [1.2.3] - 2026-12-13

### Added
- Local in-memory `TransactionTimings` (`maskMs`, `upstreamMs`, `unmaskMs`, `measureMs`, `totalMs`, `requestBytes`, `responseBytes`) recorded per transaction in `CorpGateProxyServer` via `TransactionTimer` and `StreamRelay`.
- Read-only MCP tool `corpgate_get_timings` (`limit?: 1..50`, default `10`) returning sanitized metadata, per-call timing breakdowns, and aggregate bottleneck summary (`corpgate` | `upstream` | `balanced` | `none`) with zero secrets, prompts, or bodies.

### Changed
- Optimized `RuntimeSessions.measure()` to skip redundant `JSON.stringify` passes when `original === record` and eliminate the third full serialization pass while preserving exact UTF-8 byte accounting and deduplication invariants.

### Fixed
- Eliminated the dashboard startup race and «Добавьте провайдера» / «Add a connection» empty-state flash by tracking `initialized` and `fetchVersion` in `ConnectionsStore`, deferring the empty card in `ConnectionsBar` until initialized, running `connectionsStore.fetch()` and `apiClient.getSessions()` in parallel inside `OverviewStore.init()`, and preventing initial SSE `onStatus(true)` from aborting in-flight initialization.

## [1.2.2] - 2026-12-13

### Changed
- Removed the automatic `AUTO_` prefix from auto-detected labels (`IP_...`, `URL_...`, `URI_...`, `TOKEN_...`, `ENV_<NAME>_...`, and custom rules without `$`), with a safe one-time `rule_env_like_no_auto_v1` migration updating unmodified `pat_env_like` templates from `AUTO_ENV_$1` to `ENV_$1` while preserving `enabled` state and user customizations.

### Fixed
- Switched dashboard `ApiClient.getVault()`, `ApiClient.getSession()`, and `EventStreamService` to the same-origin `/api/interface/vault`, `/api/interface/sessions/:id`, and `/api/interface/events` endpoints (with `x-corpgate-display: original` and `403/404/405` fallback to legacy endpoints) so protected secrets in sessions and auto-detected values in Rules show unredacted values instead of hidden placeholders or `—`.
- Added hover `<Tooltip>` (`token → realValue`) on `SecretTokenBadge` tokens, made the `CallSecretsPanel` substitutions bar sticky below the header, and enabled viewport-aware click-to-scroll cycling to inline `[data-inline-token]` occurrences with focus/highlight and `N/M` index display while keeping `Ctrl+Click` vault navigation and inline detail disclosures intact.
- Delayed `request_started` SSE broadcast until `maskedPrompt` and `interceptedSecrets` are recorded so live refreshes during pending/failing upstream calls immediately display masked requests, and surfaced red `HTTP >= 400` status badges and error response bodies across both Simple and Advanced modes (`CallInspector`, `SessionOccurrencesView`, and `SessionCallResponse`).
- Added `ApiClient.isAbortError()` with tagged dedupe abort reasons and increased request timeout to `20000` ms, ignoring superseded `AbortError` cancellations across `overviewStore`, `vaultStore`, `connectionsStore`, `rulesStore`, and `rulePreviewService`.
- Coalesced SSE-triggered `overviewStore.refresh()` (`150` ms) and `vaultStore.scheduleFetch()` (`250` ms), skipped redundant `connectionsStore.fetch()` during SSE refreshes, and throttled `stream_progress` emits (`80` ms, flushing on `transaction_completed`) to eliminate request storms and UI freezes during rapid tool calls and streaming.

## [1.2.1] - 2026-12-12

### Changed
- Expanded built-in `pat_database_uri` pattern (`DATABASE_URI_PATTERN`) to detect driver-suffixed SQL URIs (`postgres`/`postgresql`/`mysql`/`mariadb`/`mssql`/`sqlserver`/`cockroachdb`/`clickhouse`/`oracle` with optional `+<driver>`), `mongodb+srv://`, `rediss://`, `amqp://`/`amqps://`, `nats://`, and `jdbc:(postgresql|mysql|mariadb|sqlserver|oracle|clickhouse)://` URIs (including semicolon-delimited JDBC parameters).
- Added safe one-time `rule_database_uri_v2` migration in `PatternEngine` that upgrades unmodified `pat_database_uri` rules while preserving `enabled` state and leaving user-customized patterns intact.
- Updated `rules.names.database-uri` labels in `web/locales/en-rules.ts` and `web/locales/ru-rules.ts` to cover Database & Broker URIs.

## [1.2.0] - 2026-12-12

### Added
- `corp-gate init` now discovers and configures CorpGate MCP entries and installs the bundled `skills/corp-gate/` agent skill for Claude Code, Codex CLI, Cursor, and OpenCode (even when no custom `BASE_URL` overrides exist), with full backup/created-file tracking and rollback via `corp-gate restore`.
- `corp-gate update` (`npx -y corp-gate@latest update`) one-command updater that stops the running daemon, refreshes active autostart registration and installed skills, restarts on the new version, and reports `previousVersion -> currentVersion`.
- `corp-gate logs [--lines N]` and size-capped `<dataDir>/corpgate.log` file logging with automatic redaction of admin tokens and dashboard tickets.
- User-selectable Windows launch mode (`--window-mode headless|minimized|normal`, persisted in `<dataDir>/launch-mode.json`, interactive choice in `init`, reported by `doctor`, and actionable EDR/policy fallback hint on timeout).
- Single-use 5-minute dashboard login tickets (`?ticket=...`) returned by `corpgate_open_dashboard` so clicking links from MCP clients opens the dashboard without exposing `adminToken` or prompting for a token.
- Top-of-README temporary warning banner advising API / pay-as-you-go providers over consumer subscription accounts, plus a prominent `For AI Agents: Installation Rules` section instructing agents to let humans run `npx` installation/start commands in their own OS terminal.

### Changed
- Raised `engines.node` requirement to `>=22.19.0` to match `undici@^8.13.1` (`zstd` support).
- Clarified `--help` with numbered getting-started steps (`1. start`, `2. init`, `3. autostart`) and marked `setup` explicitly as read-only.

### Fixed
- Derived `cg_session` token deterministically from `adminToken` (HMAC-SHA256) so 30-day browser sessions survive server restarts until `admin.token` is rotated.
- Allowed top-level `GET` document navigations (`Sec-Fetch-Mode: navigate`, `Sec-Fetch-Dest: document`) with `Sec-Fetch-Site: cross-site` for `/?ticket=...` and `/vault/set/:id` so clicking links from web/Electron chat UIs works while keeping strict `same-origin`/`none` checks on `/api/*` and `POST`.
- Fixed Windows browser launch quoting (`windowsVerbatimArguments: true`, `&` escaping, larger `maxBuffer`/`timeout`) and propagated sanitized `launchError` diagnostics to MCP (`corpgate_open_dashboard`, `corpgate_request_secret_input`) and `corp-gate open`.
- Resolved Windows `System32` binaries (`whoami.exe`, `schtasks.exe`, `reg.exe`, `cmd.exe`, `conhost.exe`) via explicit `%SystemRoot%\System32` paths to prevent Git Bash (`/usr/bin/whoami.exe`) `PATH` collisions.

## [1.1.0] - 2026-11-27

### Added
- Interactive `corp-gate init` command to discover overridden `BASE_URL` entries across environment variables, Claude Code (`settings.json`), OpenCode (`opencode.json`), and Codex CLI (`config.toml`), create full backups + `~/.corpgate/RECOVERY.md`, register routes in CorpGate, and atomically rewire selected configs (with one-line shell fallback for env variables).
- `corp-gate restore` command to roll back modified client configs from `~/.corpgate/backups/init-manifest.json`.
- Expanded corporate use cases, visual before/after JSON masking example, status badges, and npm/GitHub discovery keywords.

## [1.0.1] - 2026-11-27

### Added
- Per-connection proxy routing (`direct`, `system`, `custom`) with `NO_PROXY` matching via cached `undici.ProxyAgent` and `GET /api/system-proxy`.
- Proxy configuration UI in the connection modal with automatic `HTTP_PROXY`, `HTTPS_PROXY`, and `NO_PROXY` pre-fill when `System proxy` is selected.
- Built-in JWT detection in `pat_api_keys` with order-independent deduplication tests against `pat_env_like`.

### Security
- Required `cg_session` or `Bearer <adminToken>` on `POST /api/secret-input/session` and `POST /api/secret-input/requests`, using a scoped `HttpOnly` `cg_intake` cookie for active MCP input forms.

### Fixed
- Filtered code expressions (`()`, `[]`, `process.env.`, `os.environ`, `config.`) out of `EnvLikeRule` while preserving dot-separated values such as JWTs.
- Cleaned up legacy `GV_PROBE` text in `probe.ts` and removed the stale internal path from `/api/client-help`.

## [1.0.0] - 2026-11-27

### Added
- Local masking proxy on `127.0.0.1:8767` preserving custom corporate `BASE_URL` upstreams (LiteLLM, Azure OpenAI, Bedrock/Vertex gateways, internal AI proxies, or direct API keys).
- Deterministic zero-knowledge symbolic tokens (`$${<NAME>}`) with pre-computed raw, URL-encoded, Base64, and multi-level JSON-escaped (levels 1-3) representations for byte-exact round-trip restoration.
- Unified recursive JSON masking in `PayloadCodec` (with `inPayloadContent` handling for tool arguments, Anthropic `tool_use.input`, and Gemini `functionCall.args` / `functionResponse.response`, including object key masking) and protocol-aware SSE/tool-call streaming restoration via `SlidingStreamTransformer`.
- Protocol support for OpenAI Chat Completions, OpenAI Responses, Anthropic Messages, Gemini, and the Antigravity wrapper.
- Linear-time `re2js` auto-detection engine (`O(N)`, ReDoS-safe) with starter rules for RFC1918 private IPs, API keys/tokens, database URIs, internal URLs, and `ENV`-style assignments (`AUTO_ENV_<NAME>`), plus custom user rules.
- OS-backed secret encryption (`DPAPI` on Windows, `Keychain` + `AES-256-GCM` on macOS, `Secret Service` on desktop Linux) for both manual Vault entries and `auto_secrets` (10-day TTL), enforced with SQLite `PRAGMA secure_delete = ON`, integrity triggers, `VACUUM` cleanup, and transparent headless fallback.
- Jupyter-style local daemon authentication using `~/.corpgate/admin.token` (`0o600`), 30-day `HttpOnly; SameSite=Strict` `cg_session` cookies, strict loopback `Host`/`Origin`/`sec-fetch-site` validation, and `x-corpgate-display: original` interface checks.
- Authenticated local MCP server (`/mcp`) and stdio bridge (`npx corp-gate mcp-bridge`) protected by `~/.corpgate/mcp-token` (`0o600`, `timingSafeEqual`) and closed CORS, exposing `corpgate_list_variables`, `corpgate_open_dashboard`, `corpgate_request_secret_input`, `corpgate_secret_input_status`, and `corpgate_cancel_secret_input`.
- CLI workflow (`setup`, `start`, `open`, `status`, `doctor`, `probe`, `restart`, `stop`, `autostart`, `mcp-bridge`) with OS-native session startup and optional `skills/corp-gate/` agent skill bundle.
- React + Mantine Web Dashboard with English (default) and Russian localization, sanitized configuration export, and in-memory latest-call monitoring (200 MB LRU budget).

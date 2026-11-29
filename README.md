# CorpGate

A local encrypted Vault and reversible masking proxy (`127.0.0.1:8767`) for AI coding agents — store your credentials, tokens, and internal URLs in the local Vault (with auto-detection as a safety net), mask them before requests leave your machine, and restore the real values in streamed replies and tool calls.

[![npm version](https://img.shields.io/npm/v/corp-gate.svg)](https://www.npmjs.com/package/corp-gate)
[![CI](https://github.com/damix96/corp-gate/actions/workflows/ci.yml/badge.svg)](https://github.com/damix96/corp-gate/actions/workflows/ci.yml)
[![License: MIT](https://img.shields.io/badge/License-MIT-blue.svg)](LICENSE)
[![Node.js >= 22.13](https://img.shields.io/badge/node-%3E%3D22.13.0-brightgreen.svg)](package.json)

![CorpGate round-trip masking: local tool output containing an internal URL and API token is replaced with $${<API_URL>} and $${<API_TOKEN>} before crossing the network to the model provider, then restored to the real values when the model replies or emits tool calls.](docs/assets/corpgate-round-trip.svg)

CorpGate sits between CLI or IDE agents (Claude Code, Codex CLI, OpenCode, Cursor, and any OpenAI, Anthropic, or Gemini client) and your existing `BASE_URL` upstream — corporate LiteLLM, Azure OpenAI, Bedrock/Vertex gateways, internal AI proxies, or direct provider APIs — with no TLS MITM root CA, native Windows/macOS/Linux encrypted Vault storage, and zero telemetry.

## Quick start

Requires Node.js `>=22.13.0` (uses built-in `node:sqlite`). Tested on Windows, macOS, and Linux.

1. Start the local daemon and confirm it is ready:

```sh
npx -y corp-gate start
npx -y corp-gate status
```

Expected output from `status` (fields reflect your local paths and version):

```json
{"state":"ready","port":8767,"url":"http://127.0.0.1:8767"}
```

2. Preview existing overridden `BASE_URL` settings without changing any files:

```sh
npx -y corp-gate init --dry-run
```

`init` scans `ANTHROPIC_BASE_URL`, `OPENAI_BASE_URL`, `OPENAI_API_BASE`, `GEMINI_API_BASE`, `GOOGLE_GEMINI_BASE_URL`, Claude Code (`settings.json`), OpenCode (`opencode.json`), and Codex CLI (`config.toml`). Run `npx -y corp-gate init` interactively to back up matched files, write `~/.corpgate/RECOVERY.md`, register routes in CorpGate, and rewire selected client configs (or print a one-line shell command for environment variables). Run `npx -y corp-gate restore` at any time to roll back from `~/.corpgate/backups/init-manifest.json`.

To configure routes manually instead, run `npx -y corp-gate open` and set **Where requests go** to your existing working gateway URL before editing any client config.

3. Test masking, upstream reachability, and restoration before cutting over a working client:

```sh
npx -y corp-gate probe \
  --connection PREFIX \
  --model MODEL \
  --api-format anthropic \
  --credential-env EXISTING_CREDENTIAL_ENV \
  --credential-header x-api-key
```

Use `--api-format openai` for OpenAI-compatible gateways, `--credential-header authorization --credential-prefix "Bearer "` for Bearer tokens, and `--endpoint PATH` when your route uses a custom path. `probe` sends synthetic values, checks that the outbound prompt was masked and the reply was restored, deletes its temporary test records, and exits nonzero on failure.

4. Optional: print non-destructive MCP setup snippets (`claude`, `codex`, or `cursor`):

```sh
npx -y corp-gate setup --client claude
```

MCP lets an agent list variable names and open a local browser intake form for new secrets outside chat history. MCP does not proxy or mask model traffic by itself; model requests must route through the CorpGate proxy URL shown under **How to connect** in the dashboard.

If an AI client stops replying after setup or reboot, follow [docs/recovery.md](docs/recovery.md). For OS login autostart and full setup steps, see [docs/installation.md](docs/installation.md).

## Why CorpGate

| Approach | What breaks in corporate setups | How CorpGate handles it |
|---|---|---|
| System `HTTPS_PROXY` / TLS MITM | Requires installing a local root CA across OS, Node, and Python runtimes; trips EDR alerts and certificate pinning | Uses plain loopback HTTP via the client's `BASE_URL` setting and opens standard outbound HTTPS using the host CA store |
| Destructive redaction (`***`, `[REDACTED]`) | Breaks URL parsers, JSON payloads, and shell commands that the model generates | Emits deterministic `$${<NAME>}` tokens (`[A-Z0-9_]+`) that keep syntax valid and preserve prompt-cache prefixes across credential rotations |
| Manual `.env` scrubbing or pasting secrets in chat | Slows debugging and leaves credentials in cloud prompt logs | Stores secrets in an OS-encrypted local Vault (with an MCP local browser form outside chat history) and adds regex auto-detection as a safety net |
| CLI secret runners & agent hooks (`PreToolUse` / wrappers) | Force every command through a wrapper or block `.env` reads entirely; hook APIs are client-specific and do not cover arbitrary SDK or IDE traffic | Operates transparently at the HTTP `BASE_URL` layer across OpenAI, Anthropic, and Gemini clients, restoring real values in streamed responses and tool calls |

When not to use CorpGate:

- Your AI tool uses a consumer web subscription that does not expose a configurable `BASE_URL`.
- You need to defend against a deliberately malicious local agent (such as character-by-character steganography or direct outbound sockets bypassing the proxy) or a compromised OS user account. CorpGate prevents accidental leaks to cloud LLMs; it does not replace OS-level user isolation.

## How it works

When local tool output contains a registered or auto-detected value, CorpGate substitutes it before the HTTP request leaves `127.0.0.1:8767`:

```json
// Local CLI / tool output
{
  "url": "https://api.internal.net/v1/orders",
  "auth": { "username": "corp_service_user", "password": "s3cr3t_db_password" }
}
```

```json
// Outbound request sent to upstream BASE_URL
{
  "url": "$${<INTERNAL_API_URL>}/v1/orders",
  "auth": { "username": "$${<SERVICE_USER>}", "password": "$${<SERVICE_PASSWORD>}" }
}
```

When the model replies with `curl -s $${<INTERNAL_API_URL>}/v1/orders`, CorpGate restores the real values in the response body, SSE stream, or tool-call arguments before delivering them to the local client.

- Encodings: pre-computes raw, URL-encoded, slash-escaped, Base64 (store `user:pass` to mask `Authorization: Basic` credentials), and JSON-escaped depths 1 to 3 for byte-exact restoration. Query parameters on the upstream request URL itself (such as `?key=...` for Gemini) stay untouched so provider authentication continues to work.
- Protocols and streaming: recursively traverses JSON payloads (including tool arguments and object keys inside tool content) and restores streamed deltas for OpenAI Chat Completions, OpenAI Responses, Anthropic Messages, Gemini, and the Antigravity wrapper.
- Auto-detection: linear-time `O(N)` `re2js` starter rules (ReDoS-safe) catch RFC1918 private IPs, API keys and JWTs, database URIs, internal URLs, and `ENV`-style assignments (`AUTO_ENV_<NAME>`), alongside custom user rules.
- Per-connection outbound proxy: configure each connection independently as `Direct`, `System proxy` (pre-filled from `HTTP_PROXY`, `HTTPS_PROXY`, and `NO_PROXY`), or `Custom proxy`.

See [docs/architecture.md](docs/architecture.md) for codec internals, `SERVICE_KEYS` handling, and data contracts.

## Security and storage

- Zero telemetry: proxied traffic goes only to the upstream URLs you configure. CorpGate sends no analytics or secret data to external servers.
- Encrypted SQLite Vault: manual Vault entries and `auto_secrets` (10-day TTL) live in `~/.corpgate/vault.db` and are encrypted at rest via the OS secret store (Windows DPAPI, macOS Keychain + AES-256-GCM, Linux desktop Secret Service), backed by SQLite `PRAGMA secure_delete = ON`, integrity triggers, and `VACUUM`. On headless Linux, Docker, or WSL2 without D-Bus, CorpGate transparently falls back to unencrypted storage instead of failing silently.
- Loopback authentication on `127.0.0.1:8767`:
  - Dashboard and Admin API (`/api/*`): protected by `~/.corpgate/admin.token` (`0o600`). Running `npx -y corp-gate open` or invoking `corpgate_open_dashboard` opens `/?token=...`, sets a 30-day `HttpOnly; SameSite=Strict` `cg_session` cookie, and strips the token from the URL. Unauthenticated local processes or third-party browser tabs receive `401`.
  - MCP endpoint (`/mcp`): protected by a separate `~/.corpgate/mcp-token` (`0o600`, checked with `timingSafeEqual`) and closed CORS that rejects any browser `Origin`.
- Ephemeral inspection buffer: latest-call session snapshots stay in process memory (200 MB LRU cap), are never written to SQLite, and clear on restart. You can inspect masked requests and restored replies in the dashboard without leaving call logs on disk.

## CLI reference

| Command | Purpose |
|---|---|
| `npx -y corp-gate start` | Start the local daemon in the current OS user session |
| `npx -y corp-gate init [--dry-run] [--yes]` | Discover overridden client `BASE_URL` configs, back them up, register routes, and rewire selected files |
| `npx -y corp-gate restore` | Roll back client configs using `~/.corpgate/backups/init-manifest.json` |
| `npx -y corp-gate open` | Launch an authenticated browser session for the dashboard |
| `npx -y corp-gate status` / `restart` / `stop` | Inspect daemon state, restart, or gracefully drain and stop |
| `npx -y corp-gate doctor` | Run read-only diagnostics on runtime paths, port, and storage |
| `npx -y corp-gate probe ...` | Verify masking, upstream reachability, and restoration with synthetic values |
| `npx -y corp-gate setup [--client claude\|codex\|cursor]` | Print non-destructive MCP setup fragments |
| `npx -y corp-gate autostart [METHOD]` | Configure OS login autostart (`shortcut`, `scheduler`, `registry`, `launchagent`, `xdg`, `systemd`, `off`) |
| `npx -y corp-gate mcp-bridge` | Run the stdio-to-HTTP MCP bridge for local clients |

Default settings: port `8767` (`--port` / `CORPGATE_PORT`), data directory `~/.corpgate` (`--data-dir` / `CORPGATE_DATA_DIR`), database `~/.corpgate/vault.db` (`--db` / `CORPGATE_DB_PATH`). There is no silent fallback port.

## Status and support

CorpGate is actively maintained at `v1.1.0` under Semantic Versioning (see [CHANGELOG.md](CHANGELOG.md)). Automated tests run in GitHub Actions across Windows, macOS, and Ubuntu on Node.js 22 and 24.

This is a solo-maintained open-source project with no formal SLA. Report bugs, request protocol fixes, or raise security concerns through [GitHub Issues](https://github.com/damix96/corp-gate/issues).

Build and test from source:

```sh
npm ci
npm run build
npm run check:ui
npm test
npm run verify:pack
```

## Documentation and license

- [Installation, autostart, and preserving a corporate BASE_URL](docs/installation.md)
- [Recovery when an AI client stops replying](docs/recovery.md)
- [Architecture and security specification](docs/architecture.md)
- [Optional bundled agent skill](skills/corp-gate/SKILL.md) (never installed automatically; see [installation notes](docs/installation.md#optional-agent-skill))
- [Changelog](CHANGELOG.md)
- Released under the [MIT License](LICENSE).

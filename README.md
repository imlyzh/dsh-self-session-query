<p align="center">
  <img src="./icon.svg" width="56" height="56" alt="Current session query icon" />
</p>

<h1 align="center">@imlyzh/dsh-self-session-query</h1>

<p align="center">
  <strong>Strictly single-session history recall for DeepSeek Harness — with a direct one-click switch in the model menu.</strong>
</p>

<p align="center">
  English | <a href="./README.zh.md">简体中文</a>
</p>

<p align="center">
  <img src="https://img.shields.io/badge/DSH-%5E0.4.0--rc.1-4A84EC" alt="DSH ^0.4.0-rc.1" />
  <img src="https://img.shields.io/badge/dependencies-0-3CD4A6" alt="Zero Dependencies" />
  <img src="https://img.shields.io/badge/license-MIT-blue" alt="MIT License" />
</p>

---

## Why This Plugin Exists

Long agent sessions in DeepSeek Harness rely on automatic context compaction (`@deepseek-ai/dsh-compaction-basic`), which replaces older turns with a summary plus a bounded recent-message quote—without a built-in transcript index for the model to look up compacted details. Meanwhile, the official experimental `@deepseek-ai/dsh-tool-session-query` grants cross-session access across every session sharing the same workspace `cwd`, with no switch to restrict it to the active session.

`@imlyzh/dsh-self-session-query` fills that exact gap:

- **Recall compacted details on demand** from the current session's lossless event log.
- **Hard single-session isolation** — zero cross-session access by design (no `session_id` parameter anywhere).
- **Direct per-session switch in the model menu** — sits right next to **Agent teamwork** with a one-click toggle (no nested sub-pane) and costs **0 tool-schema tokens** when off.

## Features

- **Direct Model-Menu Toggle**: Renders a native-styled `role="switch"` row directly inside `conversation.input.model.options` (immediately beside **Agent teamwork** / **智能体团队协作**).
- **Zero Token Cost When Off**: Defaults to `defaultEnabled: false`. While disabled for a session, `agent.ctx.tools.restrict()` hides all three tools from schema presentation, lookup, and execution.
- **Durable Per-Session State**: Persists each session's toggle choice in DSH's built-in `storage-json` KV store (`self_session_query`), surviving page reloads and app restarts without appending custom events to the session log.
- **Hard Single-Session Isolation**:
  - No tool exposes a `session_id` argument (`additionalProperties: false` + runtime `Reflect.ownKeys` allowlist).
  - Every query is pinned to `exec.agent.session.id` and double-checked against returned session/event metadata.
  - Full-text search automatically caps at `lastStepStartSeq - 1`, excluding the active step while keeping all earlier and compacted turns searchable.
- **Zero Dependencies & Zero Build Step**: Pure ESM Host (`index.js`) and browser Client (`client.js`) modules with no npm runtime dependencies and no private Harness UI imports. Works on both **Electron Desktop IPC** and **Web GUI HTTP**.

## Architecture

```text
Composer Model Menu (conversation.input.model.options)
  └── Current session query [Switch]  (client.js, order: 1)
        │
        │  GET / POST api/self-session-query.state  (owner-only Fetch route)
        ▼
Host Plugin (@imlyzh/dsh-self-session-query / index.js)
  ├── Durable KV Store (storage-json unit: self_session_query)
  ├── Per-Agent Tool Gate (agent.ctx.tools.restrict + execute guard)
  └── Read-Only Tools (strictly pinned to exec.agent.session.id)
        ├── current_session_search       ──▶ ctx.sessionSearch.searchSession
        ├── current_session_event_read   ──▶ ctx.sessionQuery.readEvent
        └── current_session_event_trace  ──▶ ctx.sessionQuery.traceEvent
```

## Tools Exposed (When Enabled)

| Tool | Purpose | Key Parameters |
| --- | --- | --- |
| `current_session_search` | Full-text search over earlier events in this session (including compacted history, excluding the active step). | `query` *(required)*, `fields`, `seq_from`, `seq_to`, `time_from`, `time_to` |
| `current_session_event_read` | Read the complete raw JSON of one event in this session by sequence number, plus optional neighboring summaries. | `seq` *(required)*, `before`, `after` |
| `current_session_event_trace` | Inspect replacement, compaction, and derivation links for an event (`replacedBy`, `replacementChain`, `replacedEventSeqs`). | `seq` *(required)* |

### Typical Compaction Recall Flow

1. Search for a keyword or identifier from earlier in the conversation with `current_session_search`.
2. Inspect the exact original payload (and surrounding context) with `current_session_event_read`.
3. Optionally call `current_session_event_trace` on a compaction checkpoint or hit to see which original event sequences it replaced.

## Installation

### Requirements

- **DeepSeek Harness** `^0.4.0-rc.1`
- Host `ctx.sessionQuery` (enabled by default in `dsh-base`) for reading and tracing events
- Host `ctx.sessionSearch` (enabled by default in `dsh-base`) for full-text search

### Install from GitHub (Local Directory)

No build step or `pnpm install` is required:

```bash
git clone https://github.com/imlyzh/dsh-self-session-query.git
```

Then install it into your DSH profile using either method:

1. **Desktop / Web UI**: Open **Plugins → Add plugin** and select the cloned `dsh-self-session-query` directory.
2. **Plugin Manager tool**: Call `plugin_manager` with:
   ```json
   { "action": "install_bundle", "target": "/absolute/path/to/dsh-self-session-query" }
   ```

> **Note**: DSH links local plugin directories in place—keep the cloned directory where you installed it. Open a **new session** to verify the switch and tools (existing sessions keep the plugin revision from when they started).

## Usage

1. Open the **model selection menu** in the chat composer.
2. Toggle **Current session query** (right next to **Agent teamwork**) on or off for the current session.
3. Changes apply immediately starting on the next model request and persist across reloads and restarts for that session only.

## Configuration

Configure defaults in `cordis.patch.yml` (or override the `self-session-query` row in your profile's `cordis.patch.yml`):

```yaml
- id: self-session-query
  name: '@imlyzh/dsh-self-session-query'
  config:
    defaultEnabled: false
    maxSearchResults: 50
    searchTimeoutMs: 30000
```

| Option | Type | Default | Description |
| --- | --- | ---: | --- |
| `defaultEnabled` | `boolean` | `false` | Default state for sessions without an explicit saved toggle. Set to `true` to enable in new sessions by default. |
| `maxSearchResults` | `integer` | `50` | Maximum search hits per `current_session_search` call (`>= 1`; capped by host search limit). |
| `searchTimeoutMs` | `integer` | `30000` | Timeout in milliseconds for search, read, and trace calls (`1`–`2147483647`). |

## Security & Isolation Guarantees

- **Schema & runtime parameter fence**: No `session_id` field exists on any tool; `additionalProperties: false` and `Reflect.ownKeys` reject unexpected, symbol, non-enumerable, or accessor properties before touching backend services.
- **Defense-in-depth response verification**: Every response from `sessionSearch` and `sessionQuery` is verified to match `exec.agent.session.id` (and exact target `seq` on reads/traces).
- **Owner-only toggle endpoint**: `/api/self-session-query.state` is registered via `ctx.connection.fetch.register`, enforcing DSH's owner-principal check (`403` for non-owners), strict query/body validation (`400`), and `cache-control: no-store`.
- **Sanitized error boundary**: Backend errors are mapped through a static allowlist so internal stack traces or unrelated session details never leak to the model.

## Development & Testing

Run the full 59-test suite (including real DSH `0.4.0-rc.1` schema validators, Cordis `ToolsService` restrictions, `JsonStorageBackend` restart persistence, and sandboxed Client UI tests) from inside a DSH Desktop shell:

```bash
ELECTRON_RUN_AS_NODE=1 "$DSH_NODE_EXECUTABLE" --test test/self-session-query.test.mjs
```

### Repository Layout

```text
.
├── index.js                          # Host plugin: tools, KV persistence, per-agent restrictions, /api route
├── client.js                         # Web client module: direct model-menu switch
├── cordis.patch.yml                  # Bundle patch inserting the plugin row
├── package.json                      # DSH bundle & client manifest
├── icon.svg                          # 36x36 plugin icon
├── locale/                           # Plugin display metadata (en.json, zh.json)
├── docs/                             # In-app plugin detail guides (DETAIL.md, DETAIL.zh.md)
├── test/self-session-query.test.mjs  # 59 automated contract, isolation, persistence & UI tests
├── README.md                         # English documentation
├── README.zh.md                      # Chinese documentation
└── LICENSE                           # MIT License
```

## License

[MIT](./LICENSE) © 2026 imlyzh

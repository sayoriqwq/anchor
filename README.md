# Anchor

Local human-attention and responsibility control plane for multi-agent work.

Source specification: North `3581870` (`projects/anchor/{index,architecture,logbook,lifecycle,wake,message,surface,consumer,loop}.md`, `runtime/protocol/`).  
Status: **Launch-ready product build on `feat/anchor`** (not globally linked or cut over until approved and merged to `main`). Zero external runtime dependencies beyond `effect@4.1.7`.

## Quick Start (Daily Ergonomic Flow)

Once `anchor` is on `PATH` (or via `./bin/anchor` in this repo), daily work requires **zero environment variables and zero stdin-JSON**:

```fish
# 1. Configure model presets (interactive pi & agy Mates, or headless pi SDK), default roles, and optional terminal surface
anchor config preset set fm --host pi --model deepseek/deepseek-chat --thinking medium --tools coding
anchor config preset set pi-mate --host pi --model deepseek/deepseek-chat --mode interactive --thinking high
anchor config preset set agy-mate --host agy --model gemini-neon --effort xhigh
anchor config role set firstmate fm
anchor config role set mate pi-mate
anchor config network on                     # opt-in live model network for headless managed Pi Mates
anchor config surface set --terminal none    # or --terminal herdr [--herdr-session NAME]

# 2. Initialize current workspace (auto-starts local daemon in ~/.local/state/anchor, registers @alias)
anchor init --name my-project

# 3. Open interactive Pi Firstmate (auto-connects via ANCHOR_AUTOCONNECT=1; bare `pi` stays 100% passive)
anchor open                                  # or just `anchor` in a TTY; `-n` takes over an existing lease

# 4. Inspect Inbox / Now from any directory inside the workspace
anchor view --tui                            # interactive zero-model TUI overlay (Tab, j/k, Enter, r, q)
anchor view --pretty                         # static human-readable snapshot
anchor watch --pretty                        # live SSE stream
anchor doctor                                # check Node, daemon, config, Herdr status, cwd workspace
```

## Architecture & Boundaries

Enforced statically on both `src/` and compiled `dist/` by [scripts/boundaries.mjs](scripts/boundaries.mjs):

- **Seam 1 (Wire v1 over local Unix socket)**: `src/wire/` + `src/daemon/http.ts` + `src/client/wire.ts`. All client/surface/Pi code talks strictly over HTTP/SSE on `control.sock`; never reads SQLite or imports `core`/`storage`/`daemon`/`managed`.
- **Tier-1 Core & Storage**: `src/core/` (pure synchronous governance, lease/assignment epoch fencing, mailbox/delivery, Drift logbook) + `src/storage/sqlite.ts` (Node 26 native `node:sqlite`, dual-file `ATTACH` of `.anchor/logbook.sqlite` + `.anchor/local.sqlite`, rollback journal, OS lock, append-only audit triggers).
- **Seam 2 (Managed & Companion Transport)**: `src/core/transport.ts` + `src/daemon/fleet.ts` (Effect 4 `Scope` + `RcMap<TrackId, Semaphore>` + `FiberMap`) + `src/managed/pi.ts` (headless Pi SDK driver with scoped Mate `anchor_*` tools, optional `readonly`/`coding` tool profiles, per-preset `piAgentDir`, and exact JSONL resume).
- **Tier-2 Interaction Surface**: `src/surface/` + `src/pi/`. Strictly above Seam 1 Wire:
  - **Config & Discovery** ([src/surface/config.ts](src/surface/config.ts)): `~/.config/anchor/config.json` (`ANCHOR_CONFIG_DIR` override), private runtime `~/.local/state/anchor` (`ANCHOR_RUNTIME` override), `cwd` upward `.anchor/` discovery, `@alias` lookup.
  - **Interactive Inbox/Now TUI** ([src/surface/overlay.ts](src/surface/overlay.ts)): zero-model overlay in Pi (`/crew`, `Ctrl+Shift+I`, `/anchor view`) and standalone CLI (`anchor view --tui`), with silent live SSE refresh, Pending/Return prioritized above Notice/anomalies, and Now grouped `active -> done -> parked`.
  - **Focus Widget** ([src/pi/index.ts](src/pi/index.ts)): `/anchor focus [topic|clear]`, persisted via non-LLM custom entry, strictly isolated from background SSE/Inbox updates.
  - **Zero-Model `/branch`** ([src/surface/branch.ts](src/surface/branch.ts)): `/branch [--keep] <topic>` forks the current Pi JSONL into `.anchor/sessions/branches/` with `Context-Only` origin pointer, confirms before trimming when no container is enabled, cleans up on cancel, writes zero Track events, and never acquires a lease.
  - **Firstmate Local 5s Auto-Background** ([src/surface/background.ts](src/surface/background.ts)): `anchor_bash` tool runs locally in Firstmate's real `cwd`/env (never in Daemon), detaches after 5s, delivers exit via local `followUp` when online or unprivileged Wire `notice.emit` into Anchor Inbox when offline/rotated.
  - **Interactive `pi` & `agy` Mates** ([src/surface/mate.ts](src/surface/mate.ts)):
    - Interactive `pi` Mate reuses real user `~/.pi/agent` auth/models (unless `piAgentDir` is explicitly overridden), loads scoped `interactive-mate` `anchor_*` tools in Pi Mate mode (`ANCHOR_ROLE=mate`), sends live presence heartbeats, and resumes exact JSONL via `pi --session <file>`.
    - Interactive `agy` Mate reuses real local `agy` CLI & auth (`--dangerously-skip-permissions`, `--model`, `--effort`, `--conversation <id>`), persists its authoritative conversation reference via `ConversationService/CreateConversation` or explicit `anchor session set <trackId> --conversation "$ANTIGRAVITY_CONVERSATION_ID"` — **never probing Herdr for `agentSessionId`** (immune to subagent UUID overwrite).
    - When `surface.terminal: "herdr"` is explicitly enabled, opens an independent single-pane tab in the Track's workspace with `--no-focus`; when `"none"`, runs locally or prints exact launch command with zero Herdr probes.
  - **Optional Herdr Surface** ([src/surface/herdr.ts](src/surface/herdr.ts)): strictly opt-in (`surface.terminal: "herdr"`). When `"none"` (default), performs **zero probes and zero spawns**. When enabled, provides desktop/Herdr edge nudges (`--sound request|done`) and non-focus-stealing single-pane tabs.

## CLI Reference

Every daily command discovers the workspace from `cwd` (or `-w ROOT` / `-w @alias`) and uses `<runtime>/operator.key` automatically on the default runtime (or `--operator` when an explicit `ANCHOR_RUNTIME` is set). Pass `--json` for raw machine output.

- **Workspace & Lifecycle**:
  - `anchor init [DIR] [--name NAME] [--nudge on|urgent-only|off] [--returns user|firstmate] [--herdr-session S|--no-herdr]`
  - `anchor open [WORKSPACE] [--track ID] [-n|--new] [--preset P] [--model M] [--thinking L] [--dry-run]`
  - `anchor daemon start|status|stop` · `anchor doctor [--json]`
  - `anchor config show | preset set/rm | role set | surface set | network on/off | workspace list`
- **Tracks, Assignments & Governance**:
  - `anchor track open <id> --title "..." [--lifetime one_shot|standing] [--status active|parked]`
  - `anchor track status <id> <active|parked|done> [--reason "..."]` · `anchor track lifetime <id> <one_shot|standing>`
  - `anchor track retire <id> --reason "..." [--review none|digested:...|drifts:id1,id2|skipped:...] [--transfer-to firstmate|mate:id --transfer-where ...]`
  - `anchor phase close <id> --summary "..." --evidence "..." [--cleanup "..."] [--review ...]`
  - `anchor dispatch <id> [--preset P] [--host pi|agy] [--model M] [--thinking L|--effort E] [--interactive|--headless] [--dry-run]`
  - `anchor handover <id> --basis "..." [--preset P] [--host pi|agy|...] [--interactive|--headless|--managed] [--dry-run]`
  - `anchor resume <id> [--conversation ID] [--basis "..."] [--dry-run]` · `anchor suspend|revoke|cleanup ...`
  - `anchor attach <id> --host <host> --model <model> [--key-file PATH]` (auto-provisions a `0600` key file and prints the companion `anchor confirm` command)
  - `anchor confirm --echo '<json>' --handle '<session-ref>'` · `anchor session set|get <trackId> [--conversation ID]`
- **Collaboration, Drift, Mailbox & Notice**:
  - `anchor report <id> -m "..." --evidence "..." [--waiting-for ...] [--next ...]`
  - `anchor pending open <id> -m "..." [--evidence ...] [--kind decision --basis "..." --option "A::costA" --option "B::costB"]`
  - `anchor pending resolve <id> <pendingId> --resolution "..."`
  - `anchor return <id> --report <eventId> -m "..." [--target user|firstmate]`
  - `anchor accept <id> <returnId> --outcome accepted|rejected --reason "..." --user-basis "..." --origin "..."`
  - `anchor tell <id> --text "..." [--mode queue|steer] [--form Fact|Inference|Proposal] [--quote "..." --quote-origin "..."]`
  - `anchor decision list <id>` · `anchor decision record <id> --id D --message "..." --basis "..." --origin "..." [--weight heavy|light]`
  - `anchor approval list <id>` · `anchor approval grant|revoke ...`
  - `anchor drift record <id> --id D --expected "..." --actual "..." --evidence "..." [--epistemic Fact|Inference] [--layer L0|L1|L2|L3|local] [--product North|Anchor|Flow|Kit|consumer]`
  - `anchor drift status <id> <driftId> <open|verified|recurred|retired> --evidence "..." [--note "..."]` · `anchor drift list [trackId]`
  - `anchor mailbox pull` · `anchor mailbox ack <itemId...>` · `anchor mailbox review <batchId>` · `anchor mailbox retry <batchId> --basis "..."`
  - `anchor notice emit --id N --kind K --summary "..." --evidence "..." [--track ID]` · `anchor notice ack <noticeId>`
  - `anchor history [trackId]` · `anchor view [--tui|-i|--pretty|-p|--json]` · `anchor watch [--pretty|-p]`
- **Backward-Compatible Machine/Wire Mode**:
  - `ANCHOR_RUNTIME=DIR ANCHOR_AUTH_FILE=KEY anchor -w ROOT [--op ID] GROUP VERB < fields.json` continues to work unchanged for scripted callers and tests.

## Verify & Isolated Dogfooding

Requires Node 26 and pnpm 12 (`effect-tsgo` 0.74.1 + `tsc@7.0.2`).

```fish
pnpm install --frozen-lockfile
pnpm verify                  # static boundaries (src & dist) + effect-tsgo + tsc + 42 isolated tests
pnpm dogfood -- --smoke      # 5-stage isolated live smoke (config, Pi 1.10 loader, ergonomic CLI, Drift, managed SDK, open/stop)
```

To launch a disposable interactive dogfooding sandbox (never touches `~/.local/share/sayori/`, `~/.pi/agent/`, `~/.local/bin/`, Herdr, or active workspaces):

```fish
pnpm dogfood -- --live --model openai/gpt-4.1 --tools readonly --auth /path/to/private-auth.json
```

## Post-Approval Global Cutover (Manual, After Merge to `main`)

This repository never mutates global paths or `~/.pi/agent/` during builds or tests. Once reviewed and merged to `main`, cut over globally with:

```fish
# 1. Link global entries via Kit (coexists peacefully with north / kit / sayori.run)
kit link   # links ~/.local/share/sayori/anchor and ~/.local/bin/anchor

# 2. Register Pi Firstmate extension via official Pi CLI (passive by default until `anchor open` or `/anchor connect`)
pi install ~/.local/share/sayori/anchor

# 3. Configure presets & verify environment
anchor config preset set fm --host pi --model deepseek/deepseek-chat --thinking medium --tools coding
anchor config preset set agy-mate --host agy --model gemini-neon --effort xhigh
anchor config role set firstmate fm
anchor doctor
```

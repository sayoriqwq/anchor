# Anchor

Local human-attention and responsibility control plane for multi-agent work.

Source specification: North `3581870` (`projects/anchor/{index,architecture,logbook,lifecycle,wake,message,surface,consumer,loop}.md`, `runtime/protocol/`).  
The CLI and Daemon use Node 26 and `effect@4.1.7`. The Pi surface and headless driver use the Pi peer runtime. A source checkout, a built package and a running daemon can be on different revisions: verify them separately.

## Quick Start (Daily Ergonomic Flow)

Once `anchor` is on `PATH` (or via `./bin/anchor` in this repo), daily work requires **zero environment variables and zero stdin-JSON**:

```fish
# 1. Configure model presets (interactive pi & agy Mates, or headless pi SDK), default roles, and optional terminal surface
anchor config preset set fm --host pi --model deepseek/deepseek-chat --thinking medium --tools coding
anchor config preset set pi-mate --host pi --model deepseek/deepseek-chat --mode interactive --thinking high
anchor config preset set agy-mate --host agy --model gemini-neon --effort xhigh
anchor config role set firstmate fm
anchor config role set mate pi-mate
anchor config surface set --terminal none    # default: no terminal probing; managed interactive Mates need opt-in Herdr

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

An interactive preset is a host selection, **not** permission to use the headless SDK. Managed interactive dispatch requires an explicitly configured Pi/AGY preset and `surface.terminal=herdr`. With the network setting absent it uses that host's existing login. An explicit `network off`, `PI_OFFLINE=1` or `ANCHOR_LIVE=0` on the daemon disables such launches. Headless model network access remains opt-in (`allowModelNetwork: true` and a live daemon); provider environment variables are forwarded only on explicit `ANCHOR_LIVE=1`. An explicit private runtime starts offline by default. New launches re-read configuration; changing the daemon environment requires a separately coordinated restart. Do not enable networking just to diagnose a preset.

## Architecture & Boundaries

Enforced statically on both `src/` and compiled `dist/` by [scripts/boundaries.mjs](scripts/boundaries.mjs):

- **Seam 1 (Wire v1 over local Unix socket)**: `src/wire/` + `src/daemon/http.ts` + `src/client/wire.ts`. All client/surface/Pi code talks strictly over HTTP/SSE on `control.sock`; never reads SQLite or imports `core`/`storage`/`daemon`/`managed`.
- **Tier-1 Core & Storage**: `src/core/` (pure synchronous governance, lease/assignment epoch fencing, mailbox/delivery, Drift logbook) + `src/storage/sqlite.ts` (Node 26 native `node:sqlite`, dual-file `ATTACH` of `.anchor/logbook.sqlite` + `.anchor/local.sqlite`, rollback journal, OS lock, append-only audit triggers).
- **Seam 2 (Managed & Companion Transport)**: `src/core/transport.ts` + `src/daemon/fleet.ts` (Effect 4 `Scope` + `RcMap<TrackId, Semaphore>` + `FiberMap`) + `src/managed/pi.ts` (headless Pi SDK driver with scoped Mate `anchor_*` tools, optional `readonly`/`coding` tool profiles, per-preset `piAgentDir`, and exact JSONL resume).
- **Tier-2 Interaction Surface**: `src/surface/` + `src/pi/`. Strictly above Seam 1 Wire:
  - **Config & Discovery** ([src/surface/config.ts](src/surface/config.ts)): `~/.config/anchor/config.json` (`ANCHOR_CONFIG_DIR` override), private runtime `~/.local/state/anchor` (`ANCHOR_RUNTIME` override), `cwd` upward `.anchor/` discovery, `@alias` lookup.
  - **Interactive Inbox/Now TUI** ([src/surface/overlay.ts](src/surface/overlay.ts)): zero-model overlay in Pi (`/crew`, `Ctrl+Shift+I`, `/anchor view`) and standalone CLI (`anchor view --tui`), with silent live SSE refresh, Pending/Return prioritized above Notice/anomalies, and Now grouped `active -> done -> parked`.
  - **Pi stations** ([src/pi/index.ts](src/pi/index.ts)): bare Pi has no active Anchor tools. The session name, role guidance and loadout follow the authenticated station. `/anchor focus [topic|clear]` and `anchor_focus` persist the local topic independently of background updates. `/takeover` requests a fresh idle station; `/anchor takeover GEN` explicitly replaces an existing Firstmate lease in this session. CC can route the `anchor` key to a clickable `◎ crew` badge; without CC use `/crew`.
  - **Zero-Model `/branch`** ([src/surface/branch.ts](src/surface/branch.ts)): `/branch [--keep] <topic>` forks the current Pi JSONL into `.anchor/sessions/branches/` with `Context-Only` origin pointer, confirms before trimming when no container is enabled, cleans up on cancel, writes zero Track events, and never acquires a lease. In the resulting discussion, `/branch --return TEXT` queues a private Context-Only conclusion for the source session; `/branch --promote TRACK` requires explicit user confirmation in the target and atomically creates a parked Track and companion binding. Reopen that same file after an uncertain result; do not open another Track. A new user-confirmed choice can replace an unconfirmed invitation. Once enrolled, a superseded or revoked session reopens as historical, not as a free discussion.
  - **Firstmate Local 5s Auto-Background** ([src/surface/background.ts](src/surface/background.ts)): `anchor_bash` tool runs locally in Firstmate's real `cwd`/env (never in Daemon), detaches after 5s, uses a detached Bash receipt process, and delivers exit via local `followUp` when online or unprivileged Wire `notice.emit` into Anchor Inbox when offline/rotated. View or signal jobs owned by this Pi process with `/anchor jobs` and `/anchor stop JOB`. Logs are private under `.anchor/jobs/`; a failed Notice leaves a `.notice.json` request for reconciliation.
  - **Managed interactive `pi` & `agy`** ([driver](src/managed/interactive.ts), [routing](src/managed/drivers.ts)): CLI and Pi tools send the same Wire intent. Fleet verifies a named, ready agent in its own terminal before committing. Pi also proves the loaded extension, model, thinking level and JSONL file. The first prompt is separate from launch argv. Queue delivery asks the real target to review and explicitly ACK the whole batch; Herdr cannot address an exact steer turn. A repair result means **already committed**: inspect `anchor operation get ID`, `anchor view` and `anchor mailbox review BATCH` before retrying.
    - New dispatch and managed handover can override the preset's thinking or AGY effort. Resume reuses the committed profile and exact reference only. After a crash, reconcile the previous terminal before explicit resume; never open a second copy. AGY registers its real conversation using `anchor session set <trackId> --conversation "$ANTIGRAVITY_CONVERSATION_ID"` from inside the bound agent. Herdr session metadata is never a conversation reference. Before registration, exact resume is unavailable.
    - Herdr `working` means busy. `blocked` triggers an actionable `host-blocked` Notice, **never** automatic approval or a permission bypass. Inspect the named tab yourself. At idle, queued work resumes on the next poll or wake; ambiguous submissions still require reconciliation. A startup dialog may leave an unassigned tab: inspect and close that specific failed start manually, then reconcile its cleanup before dispatching again.
    - `daemon stop` rechecks live stations. Busy, blocked, uncertain or unregistered live AGY stations defer shutdown. Register the real AGY conversation before suspending it. The CLI reports a stop only after observing process exit. Finalization rechecks ownership before releasing an idle, resumable terminal and never discards an unregistered AGY's only tab.
    - After daemon loss, explicit `revoke` or `track retire` can fence the old binding even with Herdr disabled or changed. A cleanup entry is **not** evidence that external work stopped. Inspect the original tab and any side effects, restore the original Herdr session and run `anchor cleanup <trackId> <resourceId>` after the old terminal is gone. A new daemon only verifies absence; it never closes the previous daemon's tab. Unresolved terminal resources fence replacement, including companion confirmation.
    - Without a supported terminal use **companion** `attach` and explicit target-side `confirm`, followed by `mailbox pull` and `mailbox ack`. Existing companion assignments are not automatically converted, closed, or monitored.
  - **Optional Herdr Surface** ([src/surface/herdr.ts](src/surface/herdr.ts)): strictly opt-in (`surface.terminal: "herdr"`). When `"none"` (default), performs **zero probes and zero spawns**. When enabled, provides desktop/Herdr edge nudges (`--sound request|done`) and non-focus-stealing single-pane tabs.

## CLI Reference

Every daily command discovers the workspace from `cwd` (or `-w ROOT` / `-w @alias`) and uses `<runtime>/operator.key` automatically on the default runtime (or `--operator` when an explicit `ANCHOR_RUNTIME` is set). Pass `--json` for raw machine output.

- **Workspace & Lifecycle**:
  - `anchor init [DIR] [--name NAME] [--nudge on|urgent-only|off] [--returns user|firstmate] [--herdr-session S|--no-herdr]`
  - `anchor open [WORKSPACE] [--track ID] [-n|--new] [--preset P] [--model M] [--thinking L] [--dry-run]`
  - `anchor workspace get` · `anchor workspace set [--nudge on|urgent-only|off] [--returns user|firstmate]` (operator only; no config-file edits)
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
  - `anchor report <id> -m "..." --evidence "..." [--waiting-for ...] [--next ...] [--coverage '[{"scope":"Outside","subject":"deployment","done":false}]']`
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
pnpm verify                  # static boundaries (src & dist) + effect-tsgo + tsc + isolated tests
pnpm dogfood --smoke         # isolated offline smoke: config, Pi loader, CLI, Drift, SDK, open/stop
```

For checkout trials use an isolated `PI_CODING_AGENT_DIR` and set each interactive Pi preset's `piAgentDir` to that same directory. Pi deduplicates symlinks to the same package, not two different checkouts. Anchor checks local Anchor packages in that agent directory's `settings.json` before launching. This is not discovery of every possible project extension or remote package. Configure `surface.herdrSession` explicitly for non-default Herdr sessions.

The tests use a protocol substitute for Herdr and offline model streams, not a real terminal or paid model. A live sandbox requires separate permission and private credentials:

```fish
pnpm dogfood --live --model openai/gpt-4.1 --tools readonly --auth /path/to/private-auth.json
```

## Optional installation

Builds and tests do not deploy or update the active service. On a newly authorized installation only, use the Kit links and a **single** Anchor Pi registration. A retained legacy CLI is not a reason to load a second extension:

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

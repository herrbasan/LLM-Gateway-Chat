# AHP delegated turns — the durable task receiver

**Status:** implemented 2026-11-28 · `server/agent-tasks.js` · tests `npm run test:agent-tasks`
**Scope:** the chat backend's side of `agents.send` / `agents.watch` (mcp_server).
**Out of scope by decision:** AHP push, webhooks, MCP-side chat/owner identity.

## 1. Why a durable task exists

`agents.send` is non-blocking: it returns a handle for a turn that runs inside VS
Code. The chat backend must (a) keep observing that turn with no browser
attached, (b) survive a backend restart mid-observation, and (c) wake the
originating conversation exactly once when the turn ends. Those three needs are
one record plus one loop, so they live in one module.

## 2. Two axes — the correction that shapes everything

Measured on the live host (2026-11-28): VS Code reported the turn state
`complete` while the user saw *"Response interrupted: the model stopped before
finishing. Try again."* The BYOK bridge appends that sentence as **ordinary
markdown** and then emits a **normal** `turnComplete` — there is no hard
interruption flag anywhere.

So the receiver keeps two separate fields:

| Field | Values | Meaning |
|---|---|---|
| `terminalState` | `complete` \| `error` \| `cancelled` | what the **host** said about the end of the turn |
| `outcome` | `unknown` \| `interrupted` \| `failed` \| `cancelled` | what the backend can **honestly infer** |

Plus `outcomeBasis` (why) and `confidence` (`high` \| `low` \| `none`).

Derivation (`deriveOutcome`):

| Terminal | Evidence | Outcome | Basis | Confidence |
|---|---|---|---|---|
| `error` | — | `failed` | `terminal-state` | high |
| `cancelled` | — | `cancelled` | `terminal-state` | high |
| `complete` | exact marker sentence | `interrupted` | `interruption-marker` | low |
| `complete` | host-declared `outcome` (v1 vocabulary) | that value | `outcome-field` / `outcomeBasis` | high (low if marker basis) |
| `complete` | `task.interrupted === true` | `interrupted` | `host-interrupted-flag` | high |
| `complete` | error payload | `failed` | `error-payload` | low |
| `complete` | anything else, missing parts | `unknown` | `no-success-evidence` | none |

**There is no `succeeded` in v1.** A host success claim (`outcome: 'succeeded'`,
`success: true`) is not part of the vocabulary and is recorded as `unknown` with
a warning. Nothing is inferred from absence and no successor turn is retried.

The exact marker is
`Response interrupted: the model stopped before finishing. Try again.`
(optionally wrapped in `_`/`*` emphasis). A near miss does **not** count — only
the fixed sentence is interruption evidence.

## 3. Record (`_type: 'agent_task'`, owning user's `chat_<username>` DB)

```
id              atask_<sha256[0..32]>   owner user + conversation + host + session + chat + send handle
owner           { userId, username }
conversationId  the ORIGINATING conversation
target          { host, session, chat, pendingId, turnId }
turnMapping     { pendingId, turnId, at, source: 'send'|'watch' } | null
advisoryTurnId  a turn the steering send did NOT consume — audit only, never identity
sendState       'started' | 'pending' | 'unconfirmed'   (strongest observed)
state           'watching' | 'terminal'
status          'running' | 'waiting-input' | 'stalled' | terminal state (milestone-facing)
lastProgressAt  last real progress (cursor/observed/mapping/input change), not a status flip
observed        last watch state (pending|active|unknown|complete|failed|cancelled)
terminalState   'complete' | 'error' | 'cancelled'   (set with state='terminal')
outcome         'unknown' | 'interrupted' | 'failed' | 'cancelled'
cursor / cursorAt
completion      { eventId, terminalState, outcome, basis, confidence, at, result, error,
                  references, source, message, delivered|null }
lastError       { at, message, attempts } | null
createdAt, updatedAt, terminalAt
```

### pending → turn is the only recoverable identity — and it is guarded

The host holds `pendingId → turnId` (`chat/turnStarted.queuedMessageId`) only on
the **live** event and discards it from materialized state. The receiver writes
the mapping only when the host proves the pending was **consumed**:

| Source | Consumed? | Result |
|---|---|---|
| `agents.send` state `started` | yes | `target.turnId` + `turnMapping.source='send'` |
| `agents.watch` state `active` \| terminal | yes | `target.turnId` + `turnMapping.source='watch'` |
| `agents.send` state `pending` / `unconfirmed` | no | `advisoryTurnId` only |
| `agents.watch` state `pending` / `unknown` | no | `advisoryTurnId` only |

An advisory turn is the **pre-existing active turn** a steering send happened to
echo. It is never identity, it is never used in the task id, and a **terminal
reported for it never completes the task** — the pending may still be queued
behind it. mcp_server is dropping the pending turnId entirely; this guard is the
defence in depth that survives a regression on their side.

With **no** `pendingId` and **no** mapped `turnId` a task has no recoverable
identity beyond its target: `unknown` observations stay `unknown`, and are never
read as consumed, cancelled or failed.

`turns[]` ages and truncates; mcp_server answers `unknown` once its bounded
`fetchTurns` recovery is exhausted. That too is unfinished, never terminal.

## 4. Loop

1. `agents.watch` via the server-side MCP pool and the workshop dispatcher
   (`findWorkshopDispatcher`), payload `{host, session, chat?, turnId|pendingId, since?}` —
   the handles are mutually exclusive: `turnId` once the mapping is proven, else `pendingId`.
2. `since` comes from the in-memory cursor; the **persisted** cursor is written
   throttled (`CHAT_AGENT_TASK_CURSOR_PERSIST_MS`, default 15 s), plus on state
   changes and on terminal.
3. Cursor/snapshot loss (invalid/expired cursor, workshop restart) → clear the
   cursor, re-watch from a fresh snapshot immediately.
4. Anything else (transport, contract error) → keep the task alive, exponential
   backoff capped at `CHAT_AGENT_TASK_BACKOFF_MAX_MS` (default 60 s), one
   transition log per failure signature (`watch failing` / `watch recovered`).
   A contract error (`no task envelope`, contradictory `terminal`/`state`,
   unrecognised `terminalState`) never completes a task.
5. `pending` / `active` / `unknown` → persist progress, poll again
   (`CHAT_AGENT_TASK_POLL_MS`, default 2 s).
6. `terminal` → write the single completion, then deliver.

### Status — the milestone-facing projection

`status` is derived on every successful watch and persisted **only on change**
(one write per transition, never per poll):

- `complete` / `failed` / `cancelled` — terminal, written with the completion.
- `waiting-input` — the envelope carries `task.pending` entries
  (`kind: 'approval' | 'input'`): the agent is blocked on the user. This beats
  stall: a turn awaiting approval advances no stream cursor but is not stalled.
- `stalled` — no **real progress** for `CHAT_AGENT_TASK_STALL_MS`
  (env / `cfg.agentTaskStallMs`, default 120 000). Real progress is strictly
  TASK-SCOPED: the observed state changed, a **proven** pending→turn mapping
  appeared (active/terminal sightings only — a `pending` echo of the
  pre-existing turn is advisory, not progress), the pending-input set changed,
  or the scoped turn marker moved (`task.turn` id/startedAt/parts/state —
  parts grow as the delegated turn streams). The top-level watch cursor is
  **host-global** (unrelated sessions advance it) and is deliberately NOT
  progress — it is followed and persisted only as the drain position. Counting
  it defeated stall detection exactly during multi-session orchestration
  (review fix, 2026-11-28). A stall is a **mark**: the loop keeps
  polling, nothing is cancelled, and progress clears it automatically
  (`stalled` → `running`, logged once each way). `lastProgressAt` is refreshed
  only by real progress — entering `stalled` does not masquerade as one.
- `running` — everything else while `state: 'watching'`.

## 5a. Read surface

`agent_tasks` (internal tool, `internal-tools.js`) is the one status read:
lists the owning user's records with status, target, outcome evidence and
timestamps. Terminal records are hidden by default (they already reported in
the conversation); `id` resolves one record even when terminal,
`include_terminal` lists them, `conversationId`/`limit` filter. There is no
dashboard and no fan-out UI in this milestone.

## 5b. Chat indicator (`#agent-task-indicator`)

A compact accessible strip at the top of the chat pane while the CURRENT
conversation has unfinished delegations: `N delegated · <state>`, state =
highest priority among the conversation's live records (waiting-input >
stalled > running), hidden when none. Binding is strictly the originating
`conversationId` — another chat's tasks never render here.

Freshness rides the existing runner architecture, no new polling:

- **Initial/reconnect:** `buildSnapshot` carries `agentTasks: {count, state}|null`
  (`summarizeConversationTasks` over the user DB, filtered to the conversation).
- **Live:** one `agent.task` broadcast per PERSISTED status transition —
  creation, waiting-input/stalled flips, terminal — via `notifyStatus`
  (server wiring: `peekRunner(...).broadcast`). No mounted runner = no attached
  view = nothing pushed. Unchanged-status polls never notify.
- **View:** `chat.js` keeps the last reading per chat (`AGENT_TASK_INDICATORS`
  map), renders only for `currentChatId`, restores on chat switch, and the
  draft/new-chat path hides it. `runner-client` routes `r.agent.task` frames
  by chatId like every other runner event.

No detail popover, no task management, no board integration — the tooltip
names the state; the `agent_tasks` tool is the model-facing detail read.

## 5. Exactly-once completion

- `completionEventId = <taskId>:<terminalState>` — derived from the **durable**
  task id and the recorded terminal state. It never contains an AHP `serverSeq`:
  that counter resets with the host, so it cannot be an idempotency key.
- The terminal write is a seq-CAS patch; an existing `completion` is returned
  untouched, so a second writer loses instead of overwriting.
- Delivery is `runner.send({ content, completionEventId })`, which:
  - persists `completionEventId` on the user message,
  - on a repeat, re-reads the store, finds the message, does **not** append,
  - wakes the conversation only when the completion message is the tail **and**
    no run is active (the crash window between append and run start) —
    `resumed: true`,
  - otherwise returns `duplicate: true` and leaves the conversation alone.
- `completion.delivered` records `{ at, messageId, duplicate, resumed }`.
  A lost marker only means the next restart re-runs the idempotent injection.

### Crash windows

| Crash point | Recovery | Duplicate risk |
|---|---|---|
| after terminal write, before message append | startup scan delivers; message appended once | none (event id absent ⇒ append) |
| after message append, before run start | startup scan delivers; message found, tail unanswered, no run ⇒ one resume wake | one message, one wake |
| after run started, before `delivered` written | startup scan delivers; message present and answered ⇒ no wake | one message, no second run |
| after `delivered` written | startup scan skips the task | none |
| delivery throws (nDB down) | bounded retries (3) with backoff, then left for the next startup scan | one message on success |

## 6. Lifecycle

- **Create/recover:** `handleSendOutcome` is called from `ConversationRunner.executeToolCalls`
  only for a successful or ambiguous `agents.send` outcome (`started` /
  `pending` / `unconfirmed`); `rejected` creates nothing. The task id is added to
  the tool result (a JSON object gains a `taskId` field; prose gets a trailing
  line) without rewriting what the tool said.
- **Loop ownership:** one in-process loop per task id; a startup scan racing a
  send joins the same promise. The loop is independent of the model run and of
  any view.
- **Startup:** `resumeAgentTasks()` runs in the startup chain — after `startBackend()`
  (user records + mounted DBs) and after `initNvdb()` (a resumed owner gets its
  nVDB mirror), before `server.listen`. Ownership comes from `planOwnerResume`
  (only mounted `chat_<username>` DBs; anything else is logged and skipped, never
  guessed). The manager handle is captured from `agentTasks.init()` at module
  scope, so the scan cannot precede initialization. Watching tasks resume their
  loop; terminal-but-undelivered completions are injected. `resumeAll` failure is
  loud but does not block serving.
- **`unconfirmed` sends:** withdrawing a pending and consuming one are
  indistinguishable, so `unconfirmed` is recorded and never presented as
  delivered.

## 7. mcp_server contract assumptions to keep aligned

1. `agents.watch` returns a `task` object with `state`, `terminal`, `host`,
   `session`, `chat`, optional `pendingId`/`turnId`, optional
   `terminalState`, `outcome`, `outcomeBasis`, `interrupted`, `notes`,
   `result`/`error`/`references`, `source`.

2. The response also carries a top-level `cursor` used as `since`. Absent cursor
   ⇒ the receiver keeps its own.
3. `task.state` stays `pending|active|complete|failed|cancelled|unknown` and
   `terminal === state ∈ {complete,failed,cancelled}`.
4. `terminalState` is the host's word (`complete|error|cancelled`) and is
   preserved. When it is absent the receiver normalizes `failed ⇒ error`.
5. `pendingId → turnId` must be echoed on `task` as soon as mcp_server learns it
   (live `turnStarted.queuedMessageId`), because materialized state drops it.
6. Aging/truncation must surface as `unknown`, never as a synthesized terminal.
7. `agents.send` echoes `{ state, host, session, chat, handle, cursor }`; the
   pending handle arrives as a **string** `handle` (`handle: 'pnd-…'`) and is
   the receiver's `pendingId` (that is what keeps two pending sends in one chat
   from colliding on a task id). `pendingId`/`turnId` are accepted directly
   too; a `turnId` on a `pending`/`unconfirmed` result is recorded as advisory
   only (`advisoryTurnId`) — mcp_server is dropping that field entirely and the
   guard is the defence in depth. The send `cursor` is not consumed (a fresh
   watch snapshot is safe and does not guess the cursor's stream). No success
   claim exists in v1.
8. `task.references` is an array; anything else is recorded as absent.
9. `task.outcome: 'unknown'` is always stored with `confidence: 'none'`,
   whatever `outcomeBasis` accompanies it — nothing was proven.
10. `task.pending` (array, only set when watching by handle) carries the merged
    confirmation view (`kind: 'approval' | 'input'`); it is the observable
    "waiting-for-input". Absent ⇒ not observable; malformed ⇒ contract error.
11. `task.turn` (optional object `{id, startedAt, parts, state}` for the
    watched/active turn) is the task-scoped progress marker; `parts` grows as
    the turn streams. Optional and lenient like `references`: malformed ⇒
    absent, never an error. The top-level `cursor` is HOST-GLOBAL and must
    never be treated as task progress — drain position only.
12. Watch arguments are EXCLUSIVE: the receiver sends `turnId` once the
    pending→turn mapping is proven, otherwise `pendingId` — never both.
    Diagnostic text may arrive as `task.note` (singular) or `task.notes`;
    the receiver accepts both.

# Spike: WorkItem events to a bound AI conversation (#194)

Status: **research and offline reference model. Nothing is implemented, deployed or
connected.** No delivery code, client control, browser automation, real session or
account, connector enrollment, approval or grant change. This document authorizes none
of them.

Pins:

- this repository: `origin/main` at `ec837b605e07fe2688047476c207c8abbed23b5c`. Line
  references are to that tree.
- binding contract: the mctl-api#1234 research proposal, pinned by its author to
  mctl-api `8eeb1a0f873a11464e3631b960ffc863d69bf60c`. It is **not accepted and not
  implemented**. Everything here that rests on it is an assumption, marked **[A1234]**.
  mctl-api source was not read for this spike.

Reference model: `plugin/mctl-bridge/test/spike194/model.ts`, scenarios in
`plugin/mctl-bridge/test/fixtures/spike194/scenarios.json`, tests in
`plugin/mctl-bridge/test/spike194.test.ts`. It lives under `test/`, which
`ops/install.sh` does not ship.

```sh
bun test --cwd plugin/mctl-bridge spike194
```

## 1. Answer

Can MCTL route a bounded event tied to `wi_...` to the correct pre-bound conversation,
with no new task engine, no duplicate attempt and no chat as canonical state?

**In an offline model, yes for Claude Code and a Codex app-server thread, under
conditions. Nothing was shown on a live client. Not for a ChatGPT web chat.**

1. **The sender cannot be a central service. [A1234]** The proposal refuses service,
   relay, agent and delegated callers on every binding route, lets a principal resolve
   only its own bindings, and states that mctl-api never sends into a bound
   conversation; delivery "needs `host_attested`, or must be performed by the owner's
   own client". So the consumer here is **owner-side**: it reads reference events,
   resolves with the owner's own authority and writes only to sessions its own host can
   observe. Whether an unattended local process holding the owner's token counts as a
   "direct human" is an **open owner decision**, and the whole design depends on it.
2. **An `asserted` binding is only a hint. [A1234]** The consumer must find the bound id
   among sessions it observes itself (hook state file, Codex thread it was configured
   with), owned by the same principal. No match is "offline", never "pick another".
3. **The existing events adapter cannot be used unchanged** for conversation delivery
   (section 3.4). The envelope, streams and consumer groups can be reused; its
   redelivery policy cannot. The bridge's intent protocol has the right shape.
4. **At most one attempt has a price: an event can be lost.** A crash before the write
   or a definite refusal ends the event. It has to be visible to the owner (a
   notification or an `errors` listing); the next state change produces a new event.
5. **ChatGPT web: `NO_GO_BROWSER`** (section 6). Notify only.

## 2. Inventory (WP1)

Evidence classes: **code** (read at the pinned SHA), **recorded** (a live result written
in this repository's docs on the stated date; not repeated here), **unknown**.

Four different things must not be conflated: a Claude Code session, a Claude.ai
conversation, a Codex thread, and a ChatGPT web chat or OpenAI API conversation. Nothing
in this repository maps any one of them to another.

### 2.1 Claude Code session

| Question | Finding | Class and source |
|---|---|---|
| Where is the id | hooks receive `session_id`; `hooks/state.py` writes it to `state/<claude pid>.json` with `busy`/`idle` | code: `plugin/mctl-bridge/hooks/state.py:18-41` |
| Environment | the channel process has `CLAUDE_CODE_SESSION_ID`; it goes stale after `/clear` | recorded 2026-11-03, Claude Code 2.1.317: `docs/chatgpt-orchestrator-bridge.md`, gate 2 |
| `/clear` | same pid, new `session_id`; the channel process is not restarted and **events keep reaching the new context** | recorded, same table |
| Bridge reaction | the adapter registers again when the id changes; epoch + 1; anything possibly seen becomes `delivery_unknown`, queued tasks `cancelled` | code: `src/channel.ts:266-268`, `src/bridge.lua:238-276` |
| Resume (slot) | `slot.sh start ... --resume <uuid>`; `slot.sh session-id` reads the newest state file of a running slot | code: `ops/slot.sh:95-101,326-351` |
| Resume and rotation (container) | the entrypoint resumes, pins or **mints a new id** (transcript over a size limit, force-fresh sentinel, `RESUME_SESSION=false`) | code: `entrypoint.sh:955-1070` |
| Push into a live session | Claude Code Channels (`notifications/claude/channel`) from a stdio MCP server; development channels need a dialog answered at every launch; the protocol has no ack, retry or event id | code and recorded: `docs/claude-channels-spike.md` |
| Idle gating | an event arriving during a foreground tool surfaced inside the tool result and was refused as injection | recorded 2026-11-03, gate 2 |
| Delivery latency | emit to ack 1.2-3.8 s when idle, two Haiku slots | recorded 2026-11-03; one setup, not a reliability figure |
| Fork, compaction, IDE and desktop hosts | whether the id is kept, and whether those hosts accept a development channel | **unknown** |

A binding to a session id therefore breaks on `/clear` and on entrypoint rotation, and
nothing tells the binding holder. Rotation under **[A1234]** needs an explicit
`supersedes` bind by the owner's client; until then the event waits and expires.

### 2.2 Codex thread

| Question | Finding | Class and source |
|---|---|---|
| Control surface | app-server daemon, WebSocket on a Unix socket, JSON-RPC | code: `src/appserver.ts`; recorded 2026-11-03, Codex 0.163.0 |
| Discovery | `thread/list {cwd}` is used only by the spike script; the waker and `mctl-codex` use a **configured** thread id (`MCTL_BRIDGE_THREAD_ID`, `etc/thread-id`) | code: `docs/orchestrator-bridge-spike/wake.py:123-127`, `src/waker.ts:420-431`, `ops/install.sh:81` |
| A thread learning its own id | no code here does it | **unknown** |
| Resume and wake | `initialize`, `initialized`, `thread/resume`, `thread/read` (status), `turn/start` | code: `src/waker.ts:106-171,229-233`; recorded (gate 1, slice 4) |
| Busy thread | `turn/start` is **not refused**, the input joins the running turn; idle check and start are not atomic | code comment and recorded: `src/waker.ts:14-18` |
| Idempotency | `clientUserMessageId` is **not deduplicated**; a lost start is settled from history or stays unknown, never retried | code: `src/waker.ts:5-18,273-295` |
| Approvals | server-initiated requests are not answered by this client | code: `src/appserver.ts:157` |
| Authority | the socket allows turns in any thread of the daemon; there is no per-thread scope in this client | code and doc: "Permission boundary" |
| Fork, archive, thread deletion, Codex Desktop access, other CLI versions | | **unknown** |

"Discover the latest thread in a directory" must not be used to choose a destination.

### 2.3 Others

| Host | Id | Push | Class |
|---|---|---|---|
| Claude.ai / app conversation | none known to reach MCTL | none known | **unknown** [A1234 4.2] |
| ChatGPT web chat (`/c/<id>`) | the proposal names an unverified `_meta` hint; no verified relation to the URL id | none used here | **unknown** |
| OpenAI API conversation | held by an API caller; not a ChatGPT web chat | the caller's own | **unknown** |

Using the ChatGPT desktop app over SSH to a Codex app-server (recorded, gate 1) shows
turns of a **Codex thread** in that app. It is not evidence about ordinary ChatGPT chats.

## 3. Event, lookup and delivery (WP2)

### 3.1 Synthetic event

The existing closed envelope `mctl.events/v1` is reused; the model parses it with the
shipped parser.

| Required field | Envelope |
|---|---|
| `event_id` | `id` |
| `work_item_id` | `subject.work_item_id` |
| `state_version` | `subject.state_version` (decimal string) |
| `occurred_at` | `occurred_at` |
| type | `type = workitem.test.updated`, `source = mctl-api`, `subject.kind = workitem.test` |

The model's subject is closed to exactly `kind`, `work_item_id`, `state_version`: a
producer cannot name a user, tenant, session, destination or action. No `aar_` id, no
decision and no consequential operation is in scope. No producer of this type, stream or
route exists, and the canonical schema in `mctlhq/.github` was not read.

### 3.2 Pipeline

1. **Receive**: validate, key by `(principal, host_kind, event_id)`. Same id with another
   item or version is a conflict.
2. **Recheck state** as the owner: older than current is `stale`; newer than readable
   is retried a bounded number of times, never delivered.
3. **Select**: exactly one configured `host_kind`. Hosts without an adapter end as
   `notify_only`.
4. **Resolve [A1234]**: only `bound` continues. `unbound/expired|revoked|none|no_preferred`
   ends the event. No fallback to another binding, host or principal.
5. **Match locally**: another owner's session is refused; two live matches are
   `ambiguous_destination`; offline or busy waits, up to a deadline.
6. **Reserve** (one atomic step): repeat 2-5, check the per-item version watermark, one
   attempt in flight per session and the loop budget, then record the intent.
7. **Write once.** Then `delivered`, `refused` or `delivery_unknown`.
8. **Acknowledge** only from the same session and epoch.

### 3.3 Statuses

| Status | Means | Does not mean |
|---|---|---|
| accepted | the source committed the change and its outbox row | anything was sent |
| published | an entry is on the stream (possibly twice) | anyone read it |
| received / waiting | the owner's consumer holds it | an attempt was made |
| attempting | the one attempt is reserved | the write happened |
| delivered | the transport took the bytes | the model saw them |
| acknowledged | that session called ack | the work is done or approved |
| delivery_unknown | outcome unknown, never resent | not delivered |
| refused / expired / notify_only | terminal, with a reason | |

Stream `XACK` is a fifth thing: transport bookkeeping, done once the ledger durably holds
the event. Waiting events belong in the ledger, not in the stream's pending list, where
they would use up `max_inflight`.

### 3.4 Why not the existing `mctl-events` adapter as it is

| Need | Adapter today | Source |
|---|---|---|
| at most one attempt | redelivers unacknowledged events up to `max_attempts` (default 5), also after a restart | `events/mctl_events/channel.py:511-546,590-639`; `policy.py:89` |
| no retry after an ambiguous write | a failed emit gives the attempt back | `channel.py:316-325,419-430`; TS port `plugin/mctl-events/src/channel.ts:532,740` |
| long-lived replay protection | ack marker and attempt counter live `dedup_ttl_seconds` (default one day) | `policy.py:71`, `channel.py:286-313` |
| pre-bound session | routes by static stream/type/subject policy; no session id, principal or binding | `policy.py:41-57,121-125` |
| idle gate and `/clear` | no hook state is read | `channel.py:449-477` |

Setting `max_attempts=1` narrows the first row but not the others. This was read from
source, not tested.

### 3.5 Reuse options for the real thing

| Option | For | Against |
|---|---|---|
| Owner-side consumer on the existing streams and envelope, with a small durable ledger written like `bridge.lua` (one `FCALL` per transition) | no second bus, no task semantics; matches [A1234] | new code: ledger, resolve client, adapter |
| Hand the event to `mctl-bridge send` with the event id as idempotency key | intent protocol, idle gate, ack, `delivery_unknown` already exist | it makes an event a **task** (admission, `report_result`); needs the orchestrator credential, an authority expansion; `send` takes a slot and addresses whatever session is registered at that moment, with no expected-session argument (`src/bridge.lua:515-541`); slot names are not bindings |

Recommended: the first. Either way mctl-api#1234 and a producer have to exist first.

**Not designed here: fan-out.** An owner-side consumer needs the reference event on a
stream it may read. Who decides the recipients, with what ACL, and what the mere arrival
of `wi_` ids discloses to a reader are open, and are a Valkey ACL change.

## 4. Reference model results (WP3)

All of this is mock behaviour.

| Case | Model outcome |
|---|---|
| one authorized event | one write, `acknowledged` |
| accepted, not published | nothing |
| duplicate entry; same version under a new id; id reused with another version | no second write |
| stale; two versions at once | older `refused/stale` |
| two items, one session | serialized |
| busy; offline then reconnect | waits, then one write |
| offline past the deadline; revoked or expired binding; revoked token | no write |
| other user, other tenant, someone else's session id on a shared host | no write |
| no preferred binding; two live sessions with one id; rotated session | no write |
| lookup timeouts | bounded retry, then `expired` |
| send timeout; missing ack; crash before or after the write | `delivery_unknown`, never resent |
| ack from another epoch, or after settlement | audited, changes nothing |
| two workers on one ledger | one reservation |
| a session that causes a new change on every turn | stopped at the budget (4 per session per hour) |
| `chatgpt_web` | `notify_only` |

Audit records carry event, correlation, work item and binding ids, principal, host kind,
stage and reason. A canary test checks that the bound session id appears neither there nor
in the delivered text.

### 4.1 Acceptance wording, honestly

"One synthetic event for one authorized WorkItem yields at most one attempted delivery
to one selected mock session": holds in the model for every scenario. "Redacted audit
and stable correlation": holds in the model. "Unauthorized, revoked, ambiguous, stale
and replayed deliveries are refused or deduped": holds in the model, with these limits:

- **"At most one" is per principal and selected host kind.** Dedupe and watermark keys
  include both, so two consumers of one owner configured for different hosts would each
  make an attempt. Exactly one selected adapter per owner and item is a configuration
  rule that neither the model nor [A1234] (preference is per host kind) enforces.
- **Revocation after the reserve does not stop the write.** The remote read and the
  local write cannot be one step. A test pins this as a known limit.
- The reserve is atomic only because the model is single-threaded. A real ledger needs
  one server-side step and durable storage (`appendfsync always`, as the bridge uses).
- The model's ledger keys its per-session lock by the raw session id. A real one should
  store the digest and keep ids out of logs, errors and traces.
- Releasing the per-session lock on `delivery_unknown` allows a newer version to be
  written to a session that may still be handling the older one; only the idle gate
  stands in between.
- The budget refuses the event that exceeds it, which breaks a tight loop. A loop slower
  than the budget continues. The envelope has no trustworthy cause or hop field, and the
  bridge's hop limit of 4 does not apply to these events.
- The deadlines, retry counts and budget are placeholders, not measured values.

## 5. Security constraints

No authority is widened. #106, #108, #150 and #188 were **not read** (the issue names
them); the statements below come from the issue text and this repository.

- A slot must not obtain the Codex socket, orchestrator credentials or a peer's keys
  (`docs/chatgpt-orchestrator-bridge.md`, "Permission boundary", slice 4b). A Codex
  adapter needs that socket, so it cannot run as a slot user, and the socket is broader
  than one thread. A first PoC should use a scratch thread, never the orchestrator's.
- Per-slot ledgers and streams, so one Claude slot learns nothing about another's
  bindings or events.
- A delivered event grants nothing. It carries references; the session reads current
  state under its own authorization and its normal permission prompts.
- The delivered text is data from a transport. It is not an operator message and must not
  be shaped to look like one.
- The owner's token on the owner's machine is a new credential placement if the
  consumer is unattended. That needs its own decision (section 1, point 1).

## 6. ChatGPT standard Chat through a browser (WP4)

Research on paper only: no browser, no page, no endpoint was touched, and this session
had no permission to reach the network.

**Verdict: `NO_GO_BROWSER`.** Fallback: notify the owner (a message with the `wi_` id);
the owner opens whichever chat they want. A supported native channel may replace this
once verified.

| Required confirmation | State |
|---|---|
| Service terms and usage policies permit automated submission in the consumer chat | **not verified: no source was read.** Not to be assumed. From the author's background knowledge, unchecked, the consumer terms restrict automated or programmatic extraction; read the current text before relying on either direction |
| Authentication | the profile would hold the whole account session. At minimum: owner signs in by hand, dedicated profile, MCTL never reads or stores passwords, cookies or tokens, no MFA or bot-check handling |
| Legitimate UI control | no documented, supported control interface for this is known here |
| Correct conversation | at best an exact origin and `/c/<id>` match before and after; the URL id has no verified relation to any binding id, and a URL match does not prove account, workspace or branch |
| Delivery and ack | a click is not delivery. Confirming a turn means reading the page (excluded) or the chat calling an MCTL tool (needs connector enrollment, out of scope) |
| At most once | no idempotency key; a timeout after submit is `delivery_unknown` and may have posted |
| Breakage | selectors, dialogs, A/B variants and bot checks change without notice; not measured |
| Shutdown | would need an owner-held kill switch, off by default, no autostart, visible window, stop on any unexpected page, dialog or challenge |

Reopen only with all of: terms read and cited, with a clear permission; a verified
conversation id with a verified relation to the target; an acknowledgement that reads no
transcript; and a separately reviewed human GO. Bypassing detection and private
endpoints stay excluded whatever the outcome.

## 7. Comparison (WP5)

No new measurement was made. "Reliability" below is what the evidence supports, not a
rate.

| Path | Reliability evidence | Cost | Main risks | Verdict |
|---|---|---|---|---|
| Claude Code channel into a session | recorded: addressing, idle, permission-prompt and subagent cases on one host, 2026-11-03; foreground-tool case failed without an idle gate | recorded: adapter 8.6 MB, idle Sonnet session 138 MB, active Haiku slot about 300 MB | research preview; per-launch dialog; no protocol ack; `/clear` and rotation | candidate for a first PoC on a scratch session |
| Codex app-server `turn/start` | recorded: wake and visible turn (gate 1), waker kill and recovery (slice 4) on Codex 0.163.0 | daemon about 60-150 MB; each wake spends model usage | busy join; no dedup; broad socket; protocol may change with CLI versions | candidate second, scratch thread only |
| Native MCP Events / Work | **none: not studied.** mctlhq/.github#432 was not read | unknown | unknown | wait for that study; its no-browser boundary is unchanged |
| Browser (Playwright or similar) | none | not estimated | section 6 | `NO_GO_BROWSER` |
| Notify only | no conversation turn to get wrong; the notification channel's own reliability was not assessed | lowest | the owner must act; notification content must stay reference-only | default for every unsupported or unverified host |

Every delivered event also costs a model turn against the owner's plan; per-turn cost was
not measured.

## 8. If a PoC is approved later

Each step separately approved; none is authorized by this document.

1. Owner decisions: accept [A1234] or its successor; may an unattended owner-side
   process resolve bindings; fan-out and stream ACL; where lost or unknown events are
   shown.
2. mctl-api: bindings implemented; a `workitem.test.updated` producer through the
   existing outbox.
3. Verify the Claude Code id across resume, fork and compaction with cited evidence.
4. Durable ledger with the model's scenarios as its tests, each shown to fail with its
   guarantee reverted.
5. One scratch Claude Code session, synthetic item, measured: attempts, acks,
   `delivery_unknown` rate, latency, turn cost.
6. A real-browser test of a new visible turn in the same `/c/<id>` chat remains a
   separate later gate, closed by section 6.

## 9. Verified and unknown

**Verified** by reading the pinned source: the `code` rows of section 2, section 3.4 and
the `send` signature in 3.5. By running offline tests: the mock model's behaviour in
section 4.

**Taken from earlier records, not repeated:** every `recorded` row, resource figures.

**Assumed:** all of [A1234].

**Unknown or not done:** any live delivery; any real Claude, Codex or ChatGPT behaviour
today or on current versions; the mctl-api outbox, producer and any mctl-api source;
whether an owner-side daemon is acceptable under the binding contract; fan-out; Claude
Code id behaviour on fork and compaction; Codex own-id discovery and fork; any id for
Claude.ai or ChatGPT; ChatGPT terms; native MCP Events / Work; issues #106, #108, #150,
#188, mctlhq/.github#432 and #457; reliability rates and costs.

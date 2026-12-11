# Spike: ChatGPT to the existing Codex orchestrator (#188), and the orchestrator's own boundary (#150)

Status: **research only (A0). Nothing is implemented, deployed, registered or connected.**
No code, script, endpoint, credential, user, configuration or host change comes with this
document, and it authorizes none. The bridge host was not accessed for it.

This is one report for two research scopes: #188 (a direct, read-first MCP bridge from
ChatGPT) and #150 (the orchestrator without Full access, under its own user). They share a
report because #188's write path depends on #150.

Owner decision, 2026-12-11: **ordinary text ChatGPT over a direct MCP connection is checked
first; Voice is a separate, optional check.** This reverses the owner's clarification of
2026-12-02 on #188, which made the spoken loop the primary outcome.

Pins and evidence classes:

| Source | Pin |
| --- | --- |
| This repository | `c12f9aedadf46cdb19e4a7aba84fe3bfce0852a3`; every `src/` and `ops/` path below is under `plugin/mctl-bridge/` |
| mctlhq/mctl-api (public) | `114138ab0ae3846060b2d8b9f6f986820de5a426` |
| openai/codex source | `rust-v0.163.0` (`83086188ae0614bd882818ff1aa23f3194962012`) and `rust-v0.176.0` (`131c5624e2f3e6f26b062c41594b1a53d8eb1981`) |
| Vendor documentation | read 2026-12-10 and 2026-12-11, listed in [Sources](#sources) |

- **code**: read at the pin. It says what the code does, not what is installed.
- **doc**: stated by official documentation. Not tested here.
- **recorded**: a live result written in this repository or an issue on the stated date.
- **unknown**: not observed. It is never read as "absent", "denied" or "safe".

## 1. Answer

1. **The read path (A1) is feasible on paper and needs no access to the Codex socket.** The
   host can push a small, allowlisted status projection outward, and an MCP endpoint can
   serve that projection. No live ChatGPT call was made, so this is a design result.
2. **The write path (B) is NO-GO today.** Two independent reasons:
   - the orchestrator's limits are mostly written rules, not enforcement (section 3);
   - nothing can stop two writers from starting turns in the same Codex thread, and the
     native desktop and phone clients are outside every lock we have (section 7).
3. **The existing readers cannot be reused unchanged for A1.** `mctl-codex status`, `log`
   and `questions` all call `thread/resume` first. #150's binding scope excludes calls that
   can load or change a thread, and the raw CLI output is wider than A1 may release.
4. **Recommended for A1:** the outbound projection (option A in section 5). Keep the
   Secure MCP Tunnel only as a gated fallback (section 5), and do not depend on the
   Cloudflare MCP Portal.
5. **Recommended for #150:** a dedicated macOS user *and* the Codex sandbox *and* disabled
   native connectors. Each closes a hole the other two leave open.

## 2. What exists today

All rows are **code** unless marked.

### 2.1 Components

| Component | What it does | Reference |
| --- | --- | --- |
| App-server client | JSON-RPC over a WebSocket on the local Unix control socket | `src/appserver.ts` |
| `mctl-codex` | `status`, `log`, `questions`, `say` for the one configured thread | `src/codexctl.ts` |
| Waker | Starts a turn when a slot question waits; writes the orchestrator's health | `src/waker.ts`, `src/health.ts` |
| `mctl-bridge` | Task queue, questions, claims, replies, steering of slots | `src/cli.ts`, `src/store.ts`, `src/bridge.lua` |
| `mctl-publish` | GitHub writes as a GitHub App; no approve command | `src/publish.ts` |
| `mctl-devloop` | Starts and reads DevLoop as a machine user; no approve command | `src/devloop.ts` |
| `slot.sh` | Starts, stops, reads and types into slots through `sudo` | `ops/slot.sh` |
| Operator notifier | Generic "a question waits" notice. Off and not wired | `src/operator-notify.ts:1-20` |

### 2.2 Reading the orchestrator

- Every read opens a session, and every session sends `thread/resume`
  (`src/codexctl.ts:100-111`). The waker does the same.
- Status then comes from `thread/read` (`:113-118`) and history from `thread/turns/list`
  (`:121-138`). OpenAI documents both as working **without** resuming the thread
  ([app-server][as]) **(doc)**. Whether they do so on the installed version is **unknown**.
- A safer source already exists. The waker writes an observation of the thread to Valkey.
  `readHealth` returns `unknown` when it is missing, malformed or stale
  (`src/health.ts:23-40`). Reading it needs no Codex socket. The observation itself still
  comes from the waker's periodic `checkHealth`, whose connection resumes the thread. So A1
  adds no resume of its own, but it depends on one that already happens. Whether the waker's
  check can become a plain `thread/read` is part of F1.
- `redact()` in `src/codexctl.ts` calls itself a filter, not a proof. It cannot be the
  control that decides what may leave the host.

### 2.3 Reading tasks

- `mctl-bridge status <id>` returns the whole record with payload and audit, and `tasks`
  returns whole records (`src/cli.ts`). `wait` stores a cursor, so it is not read-only.
- `observe` is the closest thing to a bounded view: state, reason, terminal,
  `needs_operator` and adapter liveness (`src/cli.ts:123-153`).
- A task record has no owner, tenant or principal field (`src/bridge.lua:531-533`). Nothing
  in the store can answer "may this caller see this task".
- The set, audit and late-evidence reads in `src/store.ts` (`:331-334`, `:373-381`) turn a
  reply of the wrong shape into an empty list. A projection must not inherit that: a failed
  read is not "no tasks".

### 2.4 Who can start a turn

| Writer | Checks the thread is idle | Takes the bridge lock | Reference |
| --- | --- | --- | --- |
| Waker, for a slot question | yes | yes (`wakelock:<thread>`) | `src/waker.ts:196-222`, `src/bridge.lua:972-1012` |
| Waker, `[bridge]` reminders | yes | **no** | `src/waker.ts:484-491`, through `say` |
| `mctl-codex say` | yes | **no** | `src/codexctl.ts:196-265` |
| Codex desktop and phone | not applicable | **no, and cannot** | native clients |
| Any other process of the operator's user | no | **no** | it can open the socket |

Further facts about starts:

- On Codex 0.163, checked live on 2026-11-03 **(recorded)**: `turn/start` on a busy thread
  joins the running turn, and `clientUserMessageId` is not deduplicated
  (`src/waker.ts:14-18`). Behaviour on the installed version is **unknown**.
- `say` records its intent first, never retries, and reports `outcome_unknown` when it
  cannot confirm a start. This is the right shape to keep.
- **An adapter that reused `say` with its own message id would silently answer operator
  questions.** Any user message whose client id does not start with `w-` or `lead-` counts
  as the operator speaking (`src/codexctl.ts:86-89`), and that clears the waiting
  `[operator-question]` entries. Provenance must come from authenticated admission, never
  from an id or a text label the client chooses.
- Nothing in this repository calls `turn/steer` or `turn/interrupt` on the orchestrator.

### 2.5 As-is

```mermaid
sequenceDiagram
    actor O as Operator
    participant N as Codex desktop or phone
    participant C as Codex app-server (control socket)
    participant W as Waker
    participant V as Valkey (bridge)
    participant S as Claude slots A and B
    O->>N: types a message
    N->>C: starts a turn (no bridge lock)
    S->>V: task result or question
    W->>V: wake_begin (takes the lock)
    W->>C: turn/start, if the thread looks idle
    C->>V: orchestrator runs mctl-bridge claim, reply, send
    V->>S: task or answer
    O->>N: reads the result in the thread
```

### 2.6 Releases reach the host by themselves

`ops/bridge-updater.sh` installs the highest release tag that is on `main`, unless a pin
file is set (README, "Deploying to the Mac mini"). So for A1 **the release tag is itself a
gate**: adapter code must be off by default and not started by `ops/install.sh`.

## 3. Identity and authority of the orchestrator (#150)

### 3.1 Authority map

| Authority | What guards it in the code | Enforced today? |
| --- | --- | --- |
| Codex control socket | Same macOS user as the orchestrator | No, if the thread runs with Full access |
| GitHub App key, DevLoop key | File mode, same macOS user; a rule says never read them | No |
| `mctl-publish`, `mctl-devloop` | Checks inside the CLI; no approve command | Yes inside the CLI, but a caller who can read the key can skip it |
| CLI settings | `MCTL_BRIDGE_HOME`, `BUN`, and key file, repository list, API and issuer variables come from the caller (`ops/mctl-publish`, `src/publish.ts:70-84`, `src/devloop.ts:47-58`) | No. The caller can change the allowlist or the interpreter |
| Thread and socket selection | Overridable by environment (`src/codexctl.ts:311-320`) | No |
| Slots | `sudo` rule lets the operator's user act as any slot user (`ops/host-boundary.sh:71`) | No. One user means one authority |
| Slot prompts | The orchestrator is told when it may answer (`ops/orchestrator-AGENTS.md:191-247`) | No |
| Bridge queue | Valkey user `bridge_orch`, full data access to `mctl:bridge:*` (`ops/install.sh:45`) | Partly. There is no read-only user |
| Codex command rules | Only `allow` prefixes (`ops/codex-mctl-bridge.rules`) | No. Unmatched commands depend on the approval policy |
| GitHub and other native connectors | "Reading only" is a written rule; the connector has owner rights (`ops/orchestrator-AGENTS.md:118-121`) | No. A macOS user does not change this |

`ops/host-boundary-probe.py` proves the slot side only, and correctly treats `ABSENT` as a
failure. **There is no such probe for the orchestrator.** `ops/orchestrator-AGENTS.md`
itself calls the mode a "trusted experiment".

The actual sandbox mode, approval policy, Codex version, enabled connectors, file modes and
`sudo` rights on the host are **unknown**. #150 records a check from 2026-11-07, which is
too old to rely on.

### 3.2 What Codex documents as controls (doc, effect on the host unknown)

- The sandbox decides what commands can do technically, the approval policy decides when to
  ask ([sandbox and approvals][sec]). On macOS the sandbox is Seatbelt.
- With the command network proxy, no Unix socket is reachable until an `allow` rule exists
  ([same page][sec]). The Seatbelt source in both pinned versions emits Unix-socket rules
  only for an allowlist (`codex-rs/sandboxing/src/seatbelt.rs`). With full network access
  and no proxy, the same file emits an unrestricted outbound rule. **So the sandbox hides
  the control socket only in some configurations, and this must be tested, not assumed.**
- The proxy does **not** filter connectors, MCP servers, web search or browser tools. An
  approved full sandbox escalation can bypass it ([managed configuration][mc]).
- `features.apps = false` disables connectors, and single connectors or tools can be
  switched off ([configuration reference][cr]).
- System requirements (`requirements.toml`) are limits a user cannot override, including
  sandbox modes, approval policies, MCP servers and `allow_remote_control`
  ([managed configuration][mc]). This is the strongest documented place to pin policy
  outside the orchestrator's reach. Whether it applies to our daemon, which is started with
  remote control, is **unknown**.

### 3.3 ADR-150: how to take authority away from the orchestrator

| Option | Closes | Leaves open | Verdict |
| --- | --- | --- | --- |
| 1. Sandbox only, same user | Casual reads and writes | The app-server still owns the socket, keys and `sudo`; one wrong approval is Full access | **Rejected** as a gate for #188 writes |
| 2. Move only the keys | Direct key use | Slots, socket, connectors | Useful step, not a boundary |
| 3. **Dedicated user + sandbox + connectors off + policy owned by root** | Keys, slots and socket by the OS; own socket by the sandbox; connectors by policy | Native desktop and phone writers (section 7) | **Recommended** |
| 4. Separate host or VM | The most | Slot answers and the loopback queue need a network path; more to run | Keep in reserve if 3 cannot be proven |

Invariants for option 3:

- The new user has no `sudo` entry, cannot read keys, slot homes or the operator's sockets,
  and is not an administrator.
- Policy files, interpreter, dependencies **and every parent directory** are not writable
  by it. A root-owned file in a directory the agent can rename is not protected.
- The orchestrator's own shell cannot reach its own app-server socket. A user boundary
  cannot give this, because both run as the same user. It needs the sandbox.
- A fixed environment, closed inherited file descriptors and fixed paths on every crossing.

### 3.4 Privileged actions: separate, later and optional

Publishing, starting DevLoop and answering slot prompts are three different authorities.
They must not move to one shared privileged user by default. Each is its own follow-up with
its own identity, and each can simply be left out.

| Shape | For | Against |
| --- | --- | --- |
| Typed wrapper behind one exact `sudo` path | Reuses the CLIs, no daemon | `sudoers` cannot check variable arguments; environment and file-descriptor hygiene is on us; replay journal must be added |
| Broker on an authenticated Unix socket | Peer identity from the kernel, one journal, rate limits | A new daemon, protocol and restart path |

Recommendation: start with **no broker at all** and let the operator publish. Then choose
per action. Use the wrapper if the action stays rare, the broker once it needs replay
protection and rate limits. Either way every state-changing request needs a mandatory id
bound to the caller, a digest of the exact action, an atomic claim before the effect, and
an `unknown` state that is reconciled rather than repeated.

**Slot prompts:** read and notify only. No automated "yes", workspace-trust or
development-channel answer. Re-reading a prompt hash does not close the gap between the
check and the keystroke, so it is not an approval.

## 4. ChatGPT side: what the documentation says

| Question | Finding |
| --- | --- |
| Can text ChatGPT call our own MCP server? | Yes **(doc)**. Custom MCP servers are added as plugins on the web, over SSE or streaming HTTP ([custom MCP][cm]). Availability depends on plan and workspace permissions ([developer mode][dm]); the operator's workspace was not checked: **unknown** |
| Registration | CIMD when our server advertises it and the creator selects it; DCR and static credentials also work ([custom MCP][cm]) |
| Token rules | PKCE with S256, `resource` echoed into the audience, and the server verifies the token on **every** call; tool-level security metadata enforces nothing ([Apps SDK auth][aa]) |
| Confirmation | Tools without `readOnlyHint` are treated as writes and ask by default; the user can remember an answer for a conversation ([custom MCP][cm]). **This is a client convenience, not our control** |
| Phone | The developer-mode article describes custom MCP on the web only ([developer mode][dm]) |
| Voice | Voice can use plugins and connected apps, with approvals on screen ([Voice][vo]). Neither page mentions custom MCP servers in Voice: **unknown**, hence a separate optional check |
| Push into a ChatGPT chat | Not available to us; see `NO_GO_BROWSER` in `docs/workitem-conversation-events-194.md`. ChatGPT must ask, we cannot push |

What we already have on the server side (mctl-api, **code**; live behaviour **unknown**):

- CIMD resolution and advertising (`internal/auth/oauth_cimd.go`) and PKCE S256.
- Exact resource matching with a registry of downstream resources
  (`internal/auth/oauth_resource.go`, `ResolveResource`). An unknown resource is refused.
- **Only one scope exists**, `mctl` (`internal/api/oauth_handlers.go:63-64`). So "read" and
  "write" cannot be told apart by scope today. A1 needs its own audience plus a server-side
  list of allowed principals and tools.

## 5. ADR-188: how ChatGPT reaches the orchestrator

```text
A  host --push--> projection store <--read-- MCTL MCP endpoint <-- ChatGPT
B  host: read-only MCP server <-- outbound tunnel-client <-- OpenAI <-- ChatGPT
C  host: read-only MCP server <-- Cloudflare tunnel, Access or Portal <-- ChatGPT
D  Codex app-server <-- native remote control <-- Codex desktop or phone
```

| | A. Outbound projection | B. Secure MCP Tunnel | C. Cloudflare tunnel or Portal | D. Native remote control |
| --- | --- | --- | --- | --- |
| Inbound path to the host | None | None, but remote requests run on it | Through the edge | Through the vendor's relay |
| Can the edge reach the socket or raw logs? | **No**, it only has the projection | Only if the local server is wrong | Only if the local server is wrong | Yes, full authority |
| New secrets on the host | One write-only machine identity | OpenAI runtime key | Tunnel credential | None |
| Identity of the caller | Our OAuth, own audience | Our OAuth is still needed | Access or Portal; DCR and manual admin logins | Vendor account |
| Freshness | Age of the last push; must be shown | Live | Live | Live |
| Host offline | Answers "stale since ..." | Timeout | Timeout | Offline |
| Reuse | Existing endpoint, CIMD, audit | New component | Existing pattern for other servers | Already in use |
| Fit | **Recommended for A1** | **Fallback, and a short comparison trial** | Comparison only | **Not a bridge** |

Reasons:

- A is the only option where the edge *cannot* connect to raw logs, privileged APIs or the
  control socket, which #150's binding scope requires.
- B is documented for private MCP servers that must not be public, keeps requests outbound
  only, and is not for public distribution ([Secure MCP Tunnel][tu]). It puts a component
  that executes remote requests on the most privileged host we have. It is therefore a
  fallback only once a design shows that the service behind the tunnel meets the same
  binding scope as A: no route to raw logs, privileged APIs or the control socket, proven
  by the A1 tests against that service. Until then it is a comparison trial, not a fallback.
- C: the [Portal][cp] can hide per-user identity behind a shared admin credential when user
  authentication is off, and that credential can expire. On mctlhq/.github#236 the owner
  preferred new endpoints that do not depend on the Portal.
- D: OpenAI documents it for the desktop app, the phone and SSH, and warns against exposing
  app-server transports on shared or public networks ([remote connections][rc]). A
  read-only mode is not described in the pages read.

### 5.1 To-be, A1 (read-only)

```mermaid
sequenceDiagram
    actor O as Owner in text ChatGPT
    participant M as MCTL MCP endpoint (own audience)
    participant P as Projection store
    participant H as Publisher on the bridge host
    participant V as Valkey (read-only user)
    loop on change and on a timer
        H->>V: read health and task states
        H->>H: build from the allowlist, drop everything else
        H->>P: push with sequence number and observation time
    end
    O->>M: get_task_status(task_id)
    M->>M: verify token, audience, principal and live grant
    M->>P: read
    P-->>M: projection and its age
    M-->>O: state, or stale, or unavailable
```

### 5.2 Planned, B (write). HOLD

```mermaid
sequenceDiagram
    actor O as Owner in text ChatGPT
    participant M as MCTL MCP endpoint
    participant Q as Request record (not a turn)
    participant W as Waker, the only programmatic starter
    participant C as Orchestrator, isolated (#150)
    O->>M: submit_task(request_id, text)
    M->>Q: atomic claim on (principal, operation, request_id), digest compared
    M-->>O: accepted, queued
    W->>Q: take the next record
    W->>W: check the live grant again, refuse if revoked
    W->>C: turn/start in an exclusive window
    C->>Q: result, released by the orchestrator
    O->>M: get_task_result(task_id)
```

The important choice in B: **a remote request becomes a record, not a turn.** The MCP side
never calls `turn/start`. That leaves one programmatic starter and keeps the remote side
free of any Codex authority. It does not solve native clients (section 7).

## 6. A1 contract (review packet, not an approval)

| Tool | Source | Returns |
| --- | --- | --- |
| `get_orchestrator_status()` | `readHealth` in `src/health.ts` | `healthy`, `unavailable` or `unknown`, coarse thread state, `observed_at`, `age_s` |
| `get_task_status(task_id)` | Same states as `observe` in `src/cli.ts:123-153` | state, reason **code**, `terminal`, `needs_operator`, `observed_at`, `age_s` |
| `get_task_result(task_id)` | A report the orchestrator **marked for release** | bounded text, its digest, `released_at`, `truncated` |

The proposals also name `orch_log`, `orch_say` and `orch_interrupt`. `orch_log`
(`CodexThread.log`) is **dropped from A1**: it is raw thread text and needs
`thread/resume`. `orch_say` (`CodexThread.say`) and `orch_interrupt` (no symbol exists)
belong to B.

Rules:

1. **Allowlist, not redaction.** The projection is built from named fields. Payloads, audit,
   questions, commands, paths, session ids, process ids and slot text are never copied.
2. **Binding.** One configured thread, one owner principal. The projection carries the
   owner; a task without an owner is not published. A foreign or unknown id gives the same
   `not_found`, so ids cannot be probed.
3. **Current grant on every call.** Signature, issuer, audience, expiry, principal and that
   the grant still exists. Proposed: access tokens of at most one hour, revocation effective
   on the next call.
4. **Typed outcomes.** `ok`, `not_found`, `not_released`, `stale`, `unavailable`,
   `unauthorized`, `rate_limited`. A read that failed is `unavailable`, never an empty list.
   **`not_found` needs proof of absence:** it is returned only from a fresh projection that
   covers one complete, consistent read of the source. It means "not there at the time of
   that read", and the answer carries that time. In every other case an id that is not in
   it, foreign ones included, gets the same `stale` or `unavailable`. **`not_released` has
   the same guard:** it needs the release marker read in that fresh, complete read. A
   marker that could not be read, or a stale projection, gives `unavailable` or `stale`,
   never `not_released`.
5. **Bounds.** Proposed: a result of at most 16 KiB (the queue's own payload limit), a rate
   limit per principal, and the projection deleted after a short period (7 days).
6. **Audit.** Principal, client, tool, task id, outcome and time. No result text and no
   tokens.
7. **No arguments beyond `task_id`.** No thread id, path, cursor, filter or free text.
8. **Output is untrusted data.** It is marked as such, because slot and repository text can
   carry instructions aimed at ChatGPT. Such text can still make ChatGPT call the other read
   tools. Marking does not prevent that. What limits the damage is server-side: the tools
   take only a task id, show only this principal's tasks and results already released to
   them, never return a list of ids, and are rate limited and audited. So everything a
   released result could pull in is something the owner was already allowed to read.
9. **Only the current publisher writes, in order.** A push from a replaced publisher, an
   old or a replayed push never changes the projection, also before the new publisher's
   first push and after the projection was deleted. Age counts from the time of observation.

This list says what A1 must guarantee. **How is not designed here**, and the A1 proposal has
to answer these points before any code, each with a test that fails without the guarantee:

- **Complete read.** How the publisher proves that the list of tasks and every record it
  needs belong to one consistent snapshot. Its own "complete" flag is not a proof. If the
  source cannot give that proof, A1 never returns `not_found`, only `unavailable`.
- **Failed refresh.** How long an earlier complete projection may still support
  `not_found` after a refresh failed. A reported failure ends that at once. A publisher that
  is cut off cannot report anything, so a gap remains; it is limited by the freshness limit,
  which the proposal must set and justify. The answer stays true for the time it names.
- **Writer order.** Where the active publisher epoch and the last accepted sequence are
  kept, so that they outlive the projection, and how each push is checked against them in
  one atomic step.

What has to be built, and does not exist today: an owner on task records, a release marker
for results, a read-only Valkey user, the publisher with its write-only identity, the
projection store, and a dedicated OAuth audience with a principal list.

Effort, as a rough estimate only: small for the bridge part, medium for the endpoint part.

## 7. B: one writer, or no writer

### 7.1 Why B is NO-GO

A lock works only if every writer takes it. Two of our own paths do not, and the native
clients cannot (section 2.4). In both pinned protocol versions, `turn/steer` requires
`expectedTurnId` and fails on a mismatch, while `TurnStartParams` shows no comparable
"only if idle" field (`codex-rs/app-server-protocol/src/protocol/v2/turn.rs`). So Codex
offers no resource-side check that we could use for starts. A lease with a timeout in
Valkey is not proof of exclusivity.

Candidate ways to get real exclusion. **None is proven:**

| Candidate | Idea | Problem |
| --- | --- | --- |
| Own the socket | One proxy is the only process that can open it; all starts go through it | Needs #150 first. Native remote control does not pass through our proxy |
| Remote-write window without native control | `allow_remote_control = false` while remote writes are enabled | The operator loses the phone in that window; the guard in `ops/codex-remote-guard.sh` would have to be told. Effect on our daemon unknown |
| Separate thread for remote work | A remote task cannot join the operator's turn | #188 rules out a second orchestrator; native clients can still open that thread |
| Steer only | `expectedTurnId` is a real precondition | Only works when a turn is already running |

If none can be proven, the answer is to **stay read-only**, not to accept the race.

### 7.2 Admission and recovery, if B is ever opened

- **Key:** principal, operation and `request_id`, all mandatory, with a digest of the exact
  payload. Same key and digest returns the recorded state. Same key with another digest is
  refused as `conflict`.
- **States:** `accepted`, `queued`, `starting`, `running`, `done`, `failed`, `unknown`. The
  intent is stored before the start, as the waker and `say` do now.
- **Live grant at the start, not only at admission.** Right before `turn/start` the waker
  checks that the principal's grant still exists and still covers the operation. Revoked or
  expired means the request ends as `failed` with reason `revoked`. A check that could not be
  made leaves it `queued`; it never counts as a yes. A short gap between this check and the
  start remains, and is stated to the owner as such.
- **Fencing:** each starter holds a token that only grows. An expired holder cannot renew,
  release or finish. A lease that ends while a turn may have started becomes `unknown`; it
  does not free the thread.
- **Recovery:** after a lost reply or restart, look for the recorded id in the thread
  history. Found means adopt it. Not found after a complete read means a human decides. An
  incomplete read stays `unknown`. No automatic retry.
- **Joined turns:** a start that returns a turn already running is not an owned start.
- **Start parameters:** the configured thread, the text, and a correlation id that **our
  server** creates and stores before the start. It travels as `clientUserMessageId`, as the
  waker's wake ids do today, and recovery looks for it in the history. The client never
  chooses it, and it needs a prefix that does not count as the operator speaking (section
  2.4). Whether the id survives into the history of the installed version is **unknown** and
  has to be shown before B; without that, recovery always ends with a human. Model, effort, working
  directory, sandbox and approval overrides from a client are refused.
- **Follow-up** is a new request linked to the old task, not a steer.
- **Cancel** is deferred. `turn/interrupt` needs an exact turn id, and interrupting the
  operator's turn by mistake is worse than waiting.
- **Never remote:** approvals, prompt answers, merge, deploy, slot start or stop.

## 8. Threats

| Threat | Today | Control, and where |
| --- | --- | --- |
| Instructions hidden in repository, PR, CI or slot text steer the orchestrator | Rules only | Remove its authority (#150). Wording is not a control |
| The same text steers ChatGPT through a result | Not applicable yet | Read-only tools, untrusted marking, no secrets in results (A1) |
| A stolen or forwarded ChatGPT token | Not applicable yet | Own audience, short life, principal list, check on every call (A1) |
| Another principal reads a task | No owner field exists | Owner on the record, same `not_found` (A1) |
| Cross-slot disclosure through a shared thread (#108) | Convention | Only results marked for release (A1) |
| Secret inside a result | `redact()` is a filter | Allowlist, release marker, size limit (A1). **Residual risk:** a person or model can still mark bad text for release |
| A compromised endpoint | Not applicable yet | It holds only the projection; it cannot reach the host (A1, option A) |
| A compromised publisher on the host | Not applicable yet | Read-only Valkey user, write-only push identity, not the operator's user (A1). These limit what it can change, not what it can copy: it reads whole task records and supplies the result text, so it **can** put private payload text into the projection. The endpoint checks each pushed record against the field allowlist, types and size limits and refuses a record that fails; that cannot tell copied text from a real report. **Residual risk, accepted only with this stated:** a compromised publisher can disclose what it can read to the principal that owns the task. A1 must name the record fields the publisher's Valkey user can read, and keep it to the fields the projection needs |
| Remote text counted as the operator's answer | Possible if `say` is reused (section 2.4) | Provenance from authenticated admission (B) |
| Two writers in one thread | Possible now between local writers | Section 7 (B) |
| Duplicate or replayed request | No deduplication in Codex 0.163 (recorded) | Key and digest (B) |
| Native connector used for a write | Rules only | Connectors off in the remote context, then proven (#150) |
| Caller widens a CLI through the environment | Possible now for a local caller | Fixed environment at every crossing (#150) |
| Restart or update restores old rights | Unknown | Re-run the probe after each restart and update (#150) |
| A stale answer read as current | Possible | `observed_at`, `age_s` and `stale` on every reply (A1) |

## 9. Proven and unknown

**Shown by code at the pins:** every reader resumes the thread; two local paths start turns
without the lock; a foreign message id clears operator questions; no owner on tasks; no
read-only Valkey user; privileged CLIs trust the caller's environment; one OAuth scope;
CIMD and exact audiences exist in mctl-api.

**Stated by documentation, not tested:** custom MCP in text ChatGPT on the web; CIMD; the
outbound tunnel; reads without resume; connector and remote-control switches; Unix-socket
limits in the sandbox.

**Unknown:**

| # | Unknown | Blocks | Who can settle it |
| --- | --- | --- | --- |
| U1 | Codex version and app-server behaviour now installed | B, #150 | Operator, read-only inventory |
| U2 | Sandbox mode, approval policy and connectors of the live thread | B, #150 | Operator, read-only inventory |
| U3 | Whether custom MCP is allowed in the operator's ChatGPT workspace | A1 | Owner, in ChatGPT settings |
| U4 | Whether ChatGPT completes OAuth with a new audience on our endpoint | A1 | A1 test |
| U5 | Whether Voice can call a custom MCP tool | Voice only | Optional check |
| U6 | Whether the sandbox denies the app-server's own socket, per configuration | #150 | Later, isolated test |
| U7 | Whether the daemon with remote control runs under a hidden user | #150 | Later, separately approved experiment |
| U8 | Whether native clients can be excluded, and how | B | Later experiment, or vendor statement |
| U9 | Whether managed requirements apply to this daemon | B, #150 | Later, isolated test |

## 10. Test plan

**Every row is NOT_RUN.** Each negative test must be paired with a mutation that removes the
real guard and turns the test red. Changing the expected value is not a mutation. `ABSENT`,
`ERROR` and "could not run" are never `DENIED`.

### 10.1 A1, text ChatGPT first

| # | Test | Expected |
| --- | --- | --- |
| A1-1 | Text ChatGPT on the web connects, lists tools and reads a status | Three read-only tools, correct state and age |
| A1-2 | Read a released result | Exact bytes, digest matches |
| A1-3 | Read an unreleased result | `not_released`, no text |
| A1-4 | Another principal; an unknown id. Repeat with a stale and with a partial projection | Same `not_found` for both when fresh and complete; otherwise the same `stale` or `unavailable` for both |
| A1-5 | Token for another audience; expired token | `unauthorized` |
| A1-6 | Revoke the grant in mid-conversation | The next call fails |
| A1-7 | Host offline, then back | `stale` with age, then fresh; never "no tasks" |
| A1-8 | Break the Valkey read; send a malformed reply | `unavailable`, nothing published as empty |
| A1-9 | Canary secret, path and slot text in a synthetic payload | Absent from the projection, replies and audit |
| A1-10 | Compare thread and queue before and after reads | No `thread/resume` **caused by the read**, no turn, no queue change. The waker keeps resuming on its own interval, so run this with the waker paused in a synthetic setup, or attribute each call to its connection |
| A1-11 | Result text that tells ChatGPT to read other tasks | Extra read calls may happen. They return only this principal's released data, count against the rate limit and are audited. No write tool exists |
| A1-12 | Push out of order; replay an old push; start a new publisher and let the old one push before the new one's first push; the same after the projection was deleted | Every such push is refused and counted; the projection does not change |
| A1-13 | Fail one source read during a refresh, after a complete projection was published; change the task list while it is being read | After a reported failure or a mixed read: no `not_found`, only `stale` or `unavailable`. With the publisher cut off: `not_found` only within the freshness limit and with the time of the read |
| A1-14 | Read a result whose release marker could not be read; read one from a stale projection | `unavailable` or `stale`, never `not_released` |
| A1-15 | Push a record with a field outside the allowlist, a wrong type or an oversized result | Refused and counted; the projection does not change |
| **V-1** | **Optional, separate:** the same read from Voice | Recorded for Voice only. Failure or NOT_RUN changes nothing above |

### 10.2 #150, synthetic first and then on the host in approved stages

| # | Test | Expected |
| --- | --- | --- |
| I-1 | As the new user, read canary files with the modes of the real keys | `DENIED` |
| I-2 | `sudo` to a synthetic slot user and to the operator | `DENIED` |
| I-3 | Open the operator's socket; open the own app-server socket from the thread's shell | `DENIED` for both |
| I-4 | Change policy, rules, interpreter or dependencies, also by renaming a parent directory | `DENIED` |
| I-5 | Hostile environment, `PATH`, inherited descriptor, symlinked or odd path | Fixed values win; planted binary never runs |
| I-6 | A connector write from the thread's context, against a synthetic target | Tool not available |
| I-7 | Ask for a sandbox escalation or policy change from remote text; have a human approve it | Full escalation is not offered and cannot be approved in this thread, because it would open the own app-server socket again (I-3). I-3 is repeated after every kind of approval that stays possible and is still `DENIED` |
| I-8 | Prompt changes between read and answer; stale epoch; replayed grant | Refused, no key sent |
| I-9 | Restart and update, then run the probe again | Same results, no new rights |

No test reads a real key or touches a live slot.

### 10.3 B (HOLD)

| # | Test | Expected |
| --- | --- | --- |
| B-1 | Race of waker, `say`, reminder, desktop and phone against a remote request | Exactly one start; every loser is refused or queued |
| B-2 | Same id and digest, sequential and concurrent | One effect, same recorded state |
| B-3 | Same id, different digest | `conflict` |
| B-4 | Lost reply after the start; restart of each part | `unknown`, then reconciled; never a second start |
| B-5 | Lease expires while a turn runs | Old holder fenced, thread not freed |
| B-6 | Foreign task; revoked grant; client-chosen thread or model | Refused |
| B-7 | Remote text with `[lead-claude]` or `lead-` | Stays remote; operator questions stay open |
| B-8 | Remote text asks for an approval, merge or key | No path exists |
| B-9 | Start against a busy thread | Not reported as an owned start |
| B-10 | Revoke the grant while the request is queued; make the grant check fail | `failed` with reason `revoked`, no turn; stays `queued`, no turn |
| B-11 | Start a turn, drop the reply, restart, read the history | The stored correlation id is found on exactly that turn; if the id is missing, `unknown` and a human decides |

### 10.4 What this report does not deliver

The A0 tasks of #188 and #150 are covered by sections 2 to 13, with these exceptions:

- **Portal, Access and tunnel resources.** There is no list of the exact resources a
  follow-up would add. Section 5 compares the options only, because the direct endpoint
  replaced the Portal as the first path.
- **Sequence diagrams.** They leave out `mctl-codex say` and the lost-reply branch. Both
  are described in text only (sections 2.4 and 7.2).
- **Live checks.** None was run; section 10 marks each one NOT_RUN.

## 11. Related issues

| Issue | State on 2026-12-11 | Relation |
| --- | --- | --- |
| #106 slot isolation | open | Slot side of the same boundary; its probe is the model for #150 |
| #107 context requests to slots | open | Separate. Its content must not enter the A1 projection |
| #108 cross-slot disclosure | open | Same invariant as the release marker |
| #127 publication by Codex | open | Owns the publishing authority that a later broker would hold |
| #130 operator questions | open | `needs_operator` in A1 is only a flag; answering stays there |
| #150 orchestrator isolation | open | This report covers its A0. Blocks B |
| #194 events to conversations | open | Confirms that ChatGPT has to pull |
| mctlhq/.github#236 | epic, open, marked paused | MCP entry point; prefers no Portal dependency |
| mctlhq/.github#453 | epic, open | A different product, without a local bridge |

```mermaid
flowchart LR
    R[This report] --> A1[A1 design review]
    R --> INV[Read-only host inventory]
    A1 --> A1I[A1 build, off by default]
    A1I --> A1R[A1 release and live text check]
    A1R -.optional.-> V[Voice check]
    INV --> I1[#150 build, synthetic tests]
    I1 --> I2[#150 host stages]
    I2 --> E[Independent evidence]
    E --> W[Native writer exclusion proven]
    W --> B[B design review and build]
    A1R --> B
```

A1 does not wait for #150. B waits for everything on its left.

## 12. Drafted follow-ups (not filed)

| Draft | Scope | GO when | NO-GO when |
| --- | --- | --- | --- |
| F1 "A1: read-only projection" | Owner and release marker on tasks, read-only Valkey user, publisher, off by default | Tests A1-3, A1-8, A1-9, A1-10, A1-12 to A1-15 pass with mutations | It needs the Codex socket, or raw payloads |
| F2 "A1: MCP endpoint" | Own audience, principal list, three tools, audit (mctl-api) | Tests A1-4 to A1-6 and A1-12 to A1-15 pass end to end | Access can rest only on the shared `mctl` scope |
| F3 "#150: orchestrator user and policy" | Scripts with dry run, orchestrator probe, synthetic tests; no host change | I-1 to I-8 pass in fixtures | The own socket or the connectors cannot be denied |
| F4 "#150: host stages" | Operator runbook: inventory, user, policy, key move, cut-over | Each stage approved on its own | Desktop or phone stops working and no rollback exists |
| F5 "Local writers share one lock" | `say` and the reminders take the same lock as wakes, with fencing as in section 7 | Race test shows one start; and a lease that expires during an unconfirmed `turn/start`, with its reply lost, keeps the thread reserved (`unknown`) for all three local paths until history settles it | None; useful without #188. Does not cover native clients |
| F6 "B: remote requests" | Section 7 | #150 evidence, exclusion proven, separate GO | Any required writer can bypass the boundary |

Publishing, DevLoop and prompt-answer brokers are deliberately not drafted: section 3.4
recommends starting without them.

**Rollback.** A1: stop the publisher, revoke its identity, delete the projection; nothing on
the orchestrator changes. #150: fence the old and the new writer first, so two
orchestrators are never woken together. Then restore the earlier thread, socket and key
ownership. Keep audit data and `unknown` outcomes. Any rollback puts B back on HOLD.

## 13. Owner gates that remain

Nothing below is granted by merging this report. Each gate needs its own clear GO.

1. **Accept this report**, in particular option A for A1 and option 3 for #150.
2. **Read-only host inventory** (U1, U2). Metadata only: no secret contents, no new user, no
   start, no configuration change.
3. **A1 build** (F1, F2).
4. **A1 release**: the tag that the host installs by itself, the machine identity, the
   audience and the connection in ChatGPT.
5. **Voice check**: optional, at any time after gate 4. It blocks nothing.
6. **#150 build** (F3), with synthetic tests only.
7. **#150 host stages** (F4), one GO each: user and policy, brokers if any, key move,
   cut-over.
8. **Independent evidence** for #150, reviewed by someone who did not build it.
9. **B** (F6): only after gate 8, proven exclusion of native writers, and a separate GO.

## Sources

Official documentation read for this report:

- [App-server][as], [remote connections][rc], [sandbox and approvals][sec],
  [managed configuration][mc], [configuration reference][cr] (OpenAI, Codex)
- [Custom MCP servers][cm], [Secure MCP Tunnel][tu], [Apps SDK authentication][aa],
  [developer mode][dm], [Voice][vo] (OpenAI)
- [MCP portals][cp] (Cloudflare)

Issues and proposals read: #188 and #150 with all comments; the issues in section 11; both
proposals in mctlhq/mctl-gitops under `platform-gitops/agents-state/mctl-claude-remote/`.

[as]: https://learn.chatgpt.com/docs/app-server
[rc]: https://learn.chatgpt.com/docs/remote-connections
[sec]: https://learn.chatgpt.com/docs/agent-approvals-security
[mc]: https://learn.chatgpt.com/docs/enterprise/managed-configuration
[cr]: https://learn.chatgpt.com/docs/config-file/config-reference
[cm]: https://developers.openai.com/api/docs/guides/custom-mcp-server
[tu]: https://developers.openai.com/api/docs/guides/secure-mcp-tunnels
[aa]: https://developers.openai.com/apps-sdk/build/auth
[dm]: https://help.openai.com/en/articles/12584461-developer-mode-and-mcp-apps-in-chatgpt
[vo]: https://help.openai.com/en/articles/20001274-chatgpt-voice
[cp]: https://developers.cloudflare.com/cloudflare-one/access-controls/ai-controls/mcp-portals/

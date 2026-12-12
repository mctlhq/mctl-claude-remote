# mctl-bridge

The queue and state machine between a ChatGPT-app orchestrator on the Mac mini and
Claude Code slots. Design: [`docs/chatgpt-orchestrator-bridge.md`](../../docs/chatgpt-orchestrator-bridge.md).

Slices 1 to 4: the server-side function library, the orchestrator's CLI, the slot
adapter, the waker with the sweeper, and the Mac mini launcher (`ops/`). Slice 4b adds
the per-slot boundary below.

## Slot isolation (slice 4b)

A slot's Valkey user has **no FCALL and no scripting**: Valkey checks the ACL on every
command and key a function touches, so a slot allowed to call functions could write any
key. Instead the slot talks through three keys that are its own:

- `mctl:bridge:s:<slot>:out` (write): requests `{rid, fn, args}`, `args` a JSON array of
  strings without the slot.
- `mctl:bridge:s:<slot>:resp` (read): answers `{rid, resp}`, written by the orchestrator side.
- `mctl:bridge:s:<slot>:inbox` (read).

One ingester (`src/ingest.ts`, running as `bridge_orch`) takes the slot from the stream
name, never from the request, and applies each entry in one `FCALL bridge_ingest`: it
checks the per-slot checkpoint, looks the request id up in a memo (a retry returns the
stored answer; the same id with another request is refused as `rid_conflict`), runs the
slot function, stores the memo and the answer, and advances the checkpoint, all together.
A rejected entry is recorded under `mctl:bridge:rejected:<slot>` and the audit trail, the
checkpoint moves on, and its request id is not remembered, so a forged id cannot suppress
a later valid request. A slot can trim its own staging stream (`XADD ... MAXLEN 0`), so
the adapter reports success only after reading an answer.

The adapter's transport is `MCTL_BRIDGE_TRANSPORT=rpc` (default; `direct` is for tests
and the trusted tooling). `ack_task` returns a grant only if its `task_id`, `attempt_id`,
`conn_id`, `epoch`, `uuid` and the live connection all match; otherwise `stale_grant`
and no work starts. `ops/slot.sh start` creates `bridge_slot_<name>`, its password file
and the allow-list entry (`mctl:bridge:slots-allowed`).

To keep a slot's context across a restart, read its session id while it runs
(`ops/slot.sh session-id <slot>`, from the hook's state file) and start it again with
`ops/slot.sh start <slot> <repo> --resume <id>` (`claude --resume <id>`; the id must be a
UUID, anything else is refused). A resumed session still believes its old attempt admission
is valid and the bridge refuses a stale one, so the task text after a restart must tell the
slot to call `ack_task` for the new attempt.

A request whose handler raises a script error (Valkey does not roll back the writes made
before the error) is answered once: the ingester passes the request id, function and
arguments to `bridge_ingest_poison`, which stores the rejection (`rejected` /
`handler_error`) as the memo and the answer. A retry of the same id gets that answer and
the handler is not run again; the same id with another request is a `rid_conflict`. An
entry with no valid id can only be recorded and skipped.

### Write volume (what is bounded, what is not)

The ACL limits which keys a slot writes, not how much. `ops/install.sh` therefore sets,
in `valkey.conf`: `proto-max-bulk-len` and `client-query-buffer-limit` at 1 MiB (the lowest
value Valkey accepts; requests are at most 40000 bytes, enforced by the ingester), and
`maxmemory 256mb` with `maxmemory-policy noeviction`. The test server runs with the same
values and a test proves that a 2 MiB `XADD` from a slot credential is refused and changes
nothing (another test keeps `install.sh` and the test profile equal).

What this does not do:

- A slot can still append entries up to 1 MiB each as fast as the server accepts them,
  so a single request is bounded to 1 MiB but the stream is not. The ingester removes an
  entry only when it gets to it.
- `noeviction` never discards state, so when memory reaches the cap every write command
  fails with `OOM`, **including the orchestrator's and the ingester's** (they are
  `FCALL`s). A flooding slot can therefore stall the whole bridge until memory is freed
  by an operator (stop the slot, `XTRIM` its `:out` stream as `bridge_admin`). Nothing is
  lost and no wrong answer is given (a slot reports success only after reading an
  answer), but availability is not protected. Watch `used_memory` against `maxmemory`.
- Bounding the staging stream from the ingester side (trimming a lagging slot's stream)
  is not done: it cannot be bounded in bytes, and a flooder outpaces a drain loop.

Not done by this slice: A and B still run under one OS account. Separate uids, protected
credential files and the Codex socket are an operator step (needs sudo); until then the
credential files of A and B are readable from either.

## Layout

- `src/bridge.lua`: the `mctl_bridge` function library. Every state transition is one
  `FCALL` that updates the message, its queues, the open indexes, dedup and audit
  together. Needs a standalone Valkey (or Redis 7+).
- `src/store.ts`: typed wrappers; rejections come back as `{ ok: false, code }`.
- `src/cli.ts`: `mctl-bridge`, the orchestrator's command line (JSON output).
- `src/channel.ts`: the slot adapter, a Claude Code Channels MCP server over stdio.
  Tools: `ack_task`, `ack_reply`, `ask_orchestrator`, `report_result`, `bridge_status`.
- `hooks/state.py`: SessionStart / UserPromptSubmit / Stop hook writing the session's
  busy/idle state to `~/.mctl-bridge/state/<claude pid>.json`. Holds no credentials.
- `src/waker.ts`: the waker. It starts a turn in the orchestrator's Codex thread when a
  question has waited unclaimed, and it runs the sweeper. It never answers a question.
- `src/appserver.ts`: a minimal client for the Codex app-server control socket
  (WebSocket over a Unix socket, JSON-RPC).
- `src/valkey.ts`: a byte-identical copy of the `mctl-events` client (a test enforces it).

## Deploying to the Mac mini (declarative)

`com.mctl.bridge-updater` (`ops/bridge-updater.sh`, every 10 minutes) keeps the mini on the
release the repository declares, so nothing is copied by hand.

- **Desired state:** the highest `MAJOR.MINOR.PATCH` tag (no `v`) whose commit is an ancestor
  of `main`. A tag on any other commit never deploys. Releases are manual: pushing an
  `X.Y.Z` tag runs `.github/workflows/build.yml`, which builds and pushes the image and
  dispatches the gitops image bump.
- **Hold or roll back:** put a tag in `~/mctl-bridge/etc/pin` (it must also be on `main`).
  Delete the file to follow releases again.
- **Installed state:** `~/mctl-bridge/VERSION` (`<tag> <commit>`), written by the updater only
  after `install.sh` exits 0; on a difference the tagged tree is exported and its
  `ops/install.sh` runs. Without a pin the updater never goes backwards (a lower tag is
  reported, not installed); only `etc/pin` can roll back, and a pin written after a
  failure retries that release once (a failed retry is not repeated until the pin is
  rewritten). A bad high tag on an old `main` commit sticks once installed; recover with a pin. Log: `~/mctl-bridge/log/bridge-updater.log`.
- **Safe by default:** a failed fetch, an unreadable waker log or a missing
  `etc/thread-id` is reported and nothing is installed; no install while a wake is in flight;
  a release that failed to install is not retried until a newer release or a pin appears
  (`etc/updater-failed`).
- **Bootstrap once by hand:** `ops/install.sh <thread id>` (also writes `etc/thread-id`).
  The hand install is for bootstrapping: it kickstarts the updater, which installs the
  declared release over it within seconds unless `VERSION` already matches. To run unreleased
  code, stop the job first (`launchctl bootout gui/$(id -u)/com.mctl.bridge-updater`).
  Only people who can push tags can choose what the updater considers a release (still
  limited to commits on `main`): restrict tag creation to release maintainers with a tag ruleset.
  After that the updater takes over. A new updater plist takes effect the next time the
  job is loaded, because the updater cannot boot itself out mid-install.
- `com.mctl.codex-remote-guard` is installed by the same script (see `ops/codex-remote-guard.sh`).

## Orchestrator health

`mctl-bridge errors` includes `healthy` and `orchestrator`. `ok: true` means the
diagnostic query succeeded, not that the system is healthy. The waker checks its
configured thread every 30 seconds, even when no question is waiting. An archived
or unreadable thread is `unavailable`; a missing, malformed or older-than-90-second
observation is `unknown`. A reachable busy thread is healthy and is not interrupted.
The CLI preserves its existing exit-code contract; automation must inspect `healthy`.

If the configured chat was archived, explicitly unarchive that chat in the app (or
with `codex unarchive <thread-id>` on its host) after confirming it is still the
intended orchestrator. The waker never unarchives or switches chats automatically.
Within the next probe interval, check `errors` again and run a benign question/reply
test. Do not replay an old task to check recovery.

## Running a slot

The adapter takes its configuration from its own environment, set in the slot's
`--mcp-config` so the credentials never enter the session's environment. There is
deliberately no plugin `.mcp.json`.

```json
{
  "mcpServers": {
    "mctl-bridge": {
      "command": "bun",
      "args": ["run", "--silent", "--no-env-file", "--config=<plugin>/bunfig.toml", "<plugin>/src/channel.ts"],
      "env": {
        "MCTL_BRIDGE_SLOT": "a",
        "MCTL_BRIDGE_VALKEY_URL": "redis://bridge_slot_a@127.0.0.1:6390/0",
        "MCTL_BRIDGE_VALKEY_PASSWORD_FILE": "/path/to/password"
      }
    }
  }
}
```

```sh
claude --mcp-config slot-a.json --strict-mcp-config --settings hooks.json \
  --dangerously-load-development-channels server:mctl-bridge
```

where `hooks.json` wires `hooks/state.py` to `SessionStart`, `UserPromptSubmit` and
`Stop`.

## Running the waker

```sh
MCTL_BRIDGE_VALKEY_URL=redis://bridge_orch@127.0.0.1:6390/0 \
MCTL_BRIDGE_VALKEY_PASSWORD_FILE=/path/to/password \
MCTL_BRIDGE_THREAD_ID=<orchestrator thread id> \
  bun run --silent --no-env-file src/waker.ts
```

Optional settings: `MCTL_BRIDGE_CODEX_SOCKET` (default
`~/.codex/app-server-control/app-server-control.sock`), `MCTL_BRIDGE_WAKE_QUIET_MS`
(30000), `MCTL_BRIDGE_WAKES_PER_HOUR` (12), `MCTL_BRIDGE_WAKES_PER_QUESTION` (2),
`MCTL_BRIDGE_TURN_TIMEOUT_MS` (900000), `MCTL_BRIDGE_RPC_TIMEOUT_MS` (30000),
`MCTL_BRIDGE_POLL_MS` (2000), `MCTL_BRIDGE_SWEEP_MS` (5000) and
`MCTL_BRIDGE_STALE_MS` (30000).

The waker wakes only an idle thread: `turn/start` on a busy Codex thread joins the
running turn instead of refusing. It sends the wake id as `clientUserMessageId` and
matches the history on that id, read through `thread/turns/list` with full items.

## CLI

```sh
export MCTL_BRIDGE_VALKEY_URL=redis://127.0.0.1:6390/0
bun run --silent --no-env-file src/cli.ts init      # load the library, report durability
bun run --silent --no-env-file src/cli.ts wait --timeout 30
bun run --silent --no-env-file src/cli.ts claim q-...
bun run --silent --no-env-file src/cli.ts reply q-... --token c-... --text "use main"
bun run --silent --no-env-file src/cli.ts errors    # delivery_unknown, wake_unknown, late evidence
bun run --silent --no-env-file src/cli.ts wakes
bun run --silent --no-env-file src/cli.ts resolve w-... --reason "no turn in the thread"
```

Free text (`send` payload, `reply` text, `resolve` reason) takes exactly one source,
so that no shell has to quote it: `--text T`, `--stdin` (or `--text -`) or
`--file PATH`. stdin and file text is UTF-8, byte-exact except that one trailing
newline is dropped (a here-document always adds one). Zero or several sources exit 2.
Use `reply Q --token T --stdin <<'EOF'` for anything with quotes, `$`, backticks,
backslashes or newlines.

Exit status: 0 done, 1 refused by the state machine (the JSON says why), 2 usage or
connection error. `init` reports the server's persistence as `durable` only for
`appendonly yes` with `appendfsync always`.

### Steering a task that asked nothing (B13, library 7)

`steer <task id> --stdin` writes a note to the slot's in-flight task, for example after a
refused permission prompt left Claude Code waiting for input. Operational contract:

- While the slot reads busy, only a steer for the current acknowledged task is delivered;
  queued tasks and replies to the slot's own question wait for idle. A steer admits no new
  task.
- `steer` returning ok means the note is `reply_committed`, nothing more. Delivery to the
  model is shown only by the slot's `ack_reply` (`reply_acknowledged`); a notification
  written to stdout is not an acknowledgement.
- A steer with no state change for 120000 ms (`updated_ms`) is settled as
  `delivery_unknown` (reasons `steer_undelivered`, `steer_unconfirmed`, `steer_unacked`)
  by the sweeper, or by the next `steer` for the task. The old note stays in the audit
  trail and `errors`; it is not resent. `delivery_unknown` does not prove the note was not
  delivered, and a late ack for it is refused.
- A steer younger than that, or a question the slot asked, still gives `question_open`.
  A new steer is a new message, not a requeue of the task.
- Diagnose with `status`, `observe`, `sessions`, `errors` and `ops/slot.sh state|prompt`
  first. No duplicate task, `resolve` or slot lifecycle change without the authorization
  `AGENTS.md` requires, and no manual keypress to work around the bridge.
- Library `VERSION`/`LIBRARY_VERSION` is 7 (was 6) and the code needs the matching library.
  That is not the app release version (0.27.0 planned, not confirmed installed). The lead
  owns deployment, library reload and tagging, with both slots idle.
- Tests use an isolated Valkey and a faked adapter notify; they do not prove a live Claude
  wakes after a "No". B13 is operationally closed only after deployment and an authorized
  host validation.

Full design: [Steer delivery while busy
(B13)](../../docs/chatgpt-orchestrator-bridge.md#steer-delivery-while-busy-b13), with
[Questions and replies](../../docs/chatgpt-orchestrator-bridge.md#questions-and-replies).

## The waker's timer

Between Codex turns nobody sees a slot stop on a permission prompt, or a result nobody collects.
Every minute the waker reads `slot.sh state` for the slots in `MCTL_BRIDGE_RECONCILE_SLOTS` and
the result events in the feed, and writes to `log/waker.log`:

    reconcile prompt seen | waiting | cleared     slot, hash, kind, waited_s
    reconcile task finished                       task_id, slot, state, age_s
    reconcile slot unreadable | readable again

This stage only logs: it starts no turn and presses nothing. A prompt is logged by kind and hash,
never by its text. An unreadable slot is unknown, not clear, so a prompt's clock keeps running
through it. The clock lives in memory, so a waker restart counts an open prompt from the restart.

## Slot autostart and the heartbeat check

A power loss or hard reset of the host kills the slots (interactive Claude Code sessions on a pty).
The bridge, its Valkey and the Codex daemon come back by themselves (launchd), the slots do not,
and the registry keeps showing a stale `busy=1` with no one to alert (issue #192).

**`ops/slot-heartbeat-check.sh`** reads `mctl-bridge sessions` and prints one status line:

| exit | line | meaning |
| --- | --- | --- |
| 0 | `OK slots=a,b max_age_s=N ...` | every named slot is registered and its heartbeat is no older than `MCTL_BRIDGE_STALE_S` (default 90 s; adapters beat every 10 s) |
| 1 | `STALE b:dead(age_s=... live=...) ...` | a named slot is absent, not registered, has no heartbeat or a stale one |
| 2 | `UNKNOWN <why>` | the state could not be read |

The slots to check are named in `MCTL_BRIDGE_CHECK_SLOTS=a,b` (required: no list is exit 2). Only those
count; other registry entries (an adapter test, a scratch slot) are validated but neither make the result
OK nor stale. A named entry must look like a real registration (a uuid, an epoch counter and an absolute
`cwd` that is not a temp directory such as `/tmp` or `/var/folders`), otherwise exit 2. This is a
heuristic, stated plainly: the registry has no field that says "real slot", and an adapter-test entry
shares the slot naming rule and the field set with real slots; the only thing that tells them apart is
that a real slot runs in a repository checkout. A registry that holds none of the named slots (only other
entries) is exit 2 too, not 1: it cannot tell a dead bridge from a wrong name. A named slot that is missing
while another named slot is present is STALE (1). Exit 2 is never "healthy" and covers: the CLI failing
or timing out, stdout that is not exactly one JSON document (two documents, trailing text, a log line in
front, empty, a duplicate key in any object), `ok` not true, an empty slot list, any record with a missing,
null or mistyped field (`inflight` included), a number that is not finite or too large, and a negative
age beyond 5 s of clock skew. The CLI's stdout is read from a temp file with a timeout, so a detached
grandchild that keeps it open cannot stall the check. One bad record fails the whole read
(a partial read is not a shorter list). Alert on any non-zero status. The script sends no notification and
has no transport of its own: `MCTL_BRIDGE_CLI` names the CLI to ask, so a host that can reach the bridge
points it at a wrapper that runs `mctl-bridge "$@"` there. Ages are computed by the CLI's clock against
the bridge's, so keep both hosts on NTP.

External scheduler (cron, a CI schedule, any monitor); the alert channel is the caller's choice:

    */5 * * * * MCTL_BRIDGE_CLI=<wrapper> MCTL_BRIDGE_CHECK_SLOTS=a,b <bridge-dir>/slot-heartbeat-check.sh \
        || <your-alerting-command> "slot check failed"

On the host itself the same command can run from a launchd job with `StartInterval` 300.

**`ops/slot-autostart.sh`** (a wrapper for `ops/slot-autostart.py`; launchd template
`ops/com.mctl.bridge-slot-autostart.plist`) starts the slots after a boot and keeps them up. The template
runs it at load (`RunAtLoad`) and **every 5 minutes** (`StartInterval` 300), never `KeepAlive`. Until
2026-12-12 it was boot-only; on 2026-12-11 the one boot run gave up before the start dialog rendered, and
both slots sat at that dialog for 23 hours. A run is idempotent and takes a lock, so a live slot costs one
`sessions` read. A slot stopped on purpose is kept down by a hold file `<bridge-dir>/run/slot-<name>.hold`
(any content; delete it to let the slot come back). Use `slot.sh hold <name>` rather than writing it by
hand: it writes the file and then waits for the autostart lock, so when it returns no run that checked
before the file existed can still start or press; then `slot.sh stop`. A held slot is exit 1; the file is checked on entry
and again right before a start and before the key, and a hold location that cannot be read is UNKNOWN
(exit 2), or by leaving it out of `MCTL_BRIDGE_AUTOSTART_SLOTS` (`a=<repo dir> b=<repo dir>`, shell-style words, quote a dir that
has a space, nothing is globbed). Detecting a slot that dies later is the heartbeat check's job.

Per slot, in order:

1. Wait for `mctl-bridge sessions` to answer cleanly (same strict reading as the check; an empty slot
   list is not a clean answer, so a brand-new registry needs one manual `slot.sh start` first).
2. Live (fresh heartbeat): untouched, whatever `busy` says. Not live but a task still in flight: untouched
   (`HOLD`, exit 1); run `mctl-bridge sweep` or ask the operator.
3. Dead: ask `slot.sh status <slot>`, the same check `slot.sh start` makes: `running` means never start
   a second session; `absent` (exit 3) permits a start; every other outcome (an error from sudo, the
   socket, a timeout) is UNKNOWN, exit 2, and never permits a start.
4. Queued tasks: the new registration cancels a slot's queued tasks (`addressee_changed`), so a slot with
   queued tasks is not started (`HOLD`, exit 1) and an unreadable `mctl-bridge tasks` is UNKNOWN (exit 2).
   The check runs twice, the second time after a fresh `sessions` read, immediately before the start call.
   **It is best effort**: a task queued after the last check can still be cancelled with
   `addressee_changed`, because closing that window needs a change inside `bridge.lua`. Boot is the
   intended time: nothing sends tasks to a slot that is not registered (`send` refuses with
   `slot_not_registered`), so the window is only open for a task queued while the slot was still live.
5. `slot.sh start <slot> <repo dir>`: a fresh session, no `--resume`. `slot.sh start` holds one start lock
   (`<bridge-dir>/run/slot-start.lock`, `ops/slot-lock.py`, released by the kernel) around the whole
   check-then-create: the "is it running?" check, the slot count and the creation of the pty host (which
   replaces an old socket before it binds), until the host answers on its socket or the start fails. A
   second start waits for it (up to `MCTL_BRIDGE_START_LOCK_WAIT_S`, default 120), then sees the slot
   running and refuses. The count against `MCTL_BRIDGE_MAX_SLOTS` asks every other slot three-way too; an
   UNKNOWN answer refuses the start. The pty host closes the lock fd, so a slot session never holds it.

What a start does to Valkey is the same as a manual one and cannot be avoided from here: it creates or
resets the slot's Valkey user (`ACL SETUSER`, `SADD slots-allowed`, `ACL SAVE`), rewrites the slot's
files, and the new registration settles the dead session's other open tasks as `delivery_unknown`
(for the operator to resolve) and resets the busy flag. The script itself never writes to Valkey.

It presses at most one key, Enter, and only on the development-channel warning that every fresh start
ends at, when `MCTL_BRIDGE_AUTOSTART_CONFIRM_DEV_CHANNELS=1` (the template sets it). The dialog is
recognised by content, not by hash (the hash covers the whole screen and changes with every Claude Code
wording or banner): kind `dialog`, a "Loading development channels" line, the channel line naming exactly
`server:mctl-bridge`, and the cursor on option 1 "I am using this for local development". The key goes
through `slot.sh confirm <slot> <hash>`: the pty host checks, within the same request, that the prompt on
screen still has the hash autostart validated, and only then writes Enter. The host serves one request at a
time and reads no output meanwhile, so neither an operator's key nor a new permission prompt can come in
between. Before comparing, the host takes in any output the child already wrote, and it refuses a
screen with output in the last second (`CONFIRM_QUIET_S`). A changed or moving screen means no key, and once anyone has typed into the slot (`slot.sh keys`) the
host never presses there again: the child may still be reacting to that key, however long it takes. A request
older than `CONFIRM_TTL_S` (5 s) is refused, so one left queued at a busy host never acts late. An
unclear answer is UNKNOWN, exit 2: the Enter may or may not have been delivered (the host writes it
before it answers), so check the slot. Slot hosts started before this change answer `confirm` with
nothing, so they are never pressed until restarted. A permission prompt and any
other dialog are never answered: the line says `NEEDS-DIALOG kind=... hash=...` (kind and hash, never the
text) and the exit is 3, as before.

`slot.sh prompt` matches a dialog footer case-insensitively since 2026-12-12: Claude Code 2.1.3xx writes
"enter to confirm · esc to cancel" in lower case, and the old case-sensitive match reported such a screen as
"no dialog" to autostart and to the waker alike.

Exit codes: 0 all live or started and registered; 1 a start failed, a hold, a slot that did not register,
another run active; 2 could not observe (bridge not ready, malformed reply, unknown process state,
deadline, bad configuration); 3 a start dialog is waiting. Worst wins: 2, then 3, then 1.
One run at a time: an exclusive lock on `<bridge-dir>/run/slot-autostart.lock`, released by the kernel
when the process dies (no stale lock, no pid to reuse). One deadline covers the whole run, every call
included. Its default is computed and logged at the start of a run: the bridge wait (24 tries x 5 s =
120 s) plus, for each slot, a start (up to 120 s) and a registration wait (12 x 5 s = 60 s), plus 30 s
of margin, so 510 s for two slots; set `MCTL_BRIDGE_AUTOSTART_DEADLINE_S` to override it (a value below
the worst case is allowed and logged as a warning). Every call is cut to what is left of it, a child's
stdout goes to a temp file so a detached grandchild cannot hold a call open, and SIGTERM, SIGHUP or
SIGINT end the run with exit 2 after cleanup, whatever step they arrive in (a dialog read included). The log is
`~/Library/Logs/mctl-bridge/slot-autostart.log`, rotated once at 1 MiB, mode 600
(tightened if it already existed), slot names, ages, task counts and prompt hashes only. The log is
prepared under the run lock: a run that loses the lock creates and rotates nothing and only prints.
Configuration errors, once the log exists, are logged too; a log that cannot be prepared is an error
(exit 2), not silence.

`ops/install.sh` copies the scripts into `<bridge-dir>` and installs no job. Installing the autostart job
is a separate operator step: render the plist (`@H@`, `@HOME@`, `@PORT@`, `@SLOT_A_REPO@`,
`@SLOT_B_REPO@`), put it in `~/Library/LaunchAgents` and `launchctl bootstrap gui/$(id -u)` it.

## Reading and writing the Codex thread

`mctl-publish` is how the orchestrator writes to GitHub, as `mctl-codex[bot]`. That GitHub App
has contents and pull requests write, checks and statuses read, no administration and no
workflows, on selected repositories. Its key is `etc/codex-github-app.pem`, mode 0600.

```
mctl-publish status
mctl-publish publish --repo R --bundle F --manifest F --allow PATH --title T --body-file F
mctl-publish publish ... --update-from SHA
mctl-publish ready --repo R --pr N --head SHA
mctl-publish merge --repo R --pr N --head SHA
mctl-publish enqueue --repo R --pr N --head SHA   # repositories with a merge queue
mctl-publish queue-status --repo R --pr N
```

Exit status: 0 ok, 1 usage, 2 unreadable, 3 refused, 4 outcome unknown (not retried).

- `publish` reads the slot's files without following symlinks and only from a closed copy. It
  checks the hash, the bundle, that the base is on `main`, and that the commits change exactly
  the manifest's files, and every commit stays inside `--allow`, so a file added and then
  reverted still counts. Merge commits, workflow changes, symlinks and submodules are
  refused. The push keeps the SHAs and is never forced. A ledger keyed by repository, task and
  head stops a second publication, and a run that stopped midway resumes from what GitHub shows.
- `publish --update-from SHA` fast-forwards the App's own open PR instead of opening one. SHA is
  the full head the branch has on GitHub now (compare-and-swap); the push is refused if the
  branch moved, the new head does not descend from SHA, or the PR's author is not this App's
  bot, its head lives in a fork, or its base is not `main`. All commit checks above still apply.
- `merge` requires, on the current head: claude[bot]'s latest review APPROVED, no open change
  request, every check and status passed including the checks the repository requires on `main` (from its ruleset or classic protection, with a cancelled run ignored once a newer run of the same check replaced it), and a clean mergeable state. It
  pins the SHA and uses a merge commit. It does not read review findings: that stays with Codex.
- Git runs with `credential.helper=` and the token in its environment. Without that, git asks
  the keychain first, and the Mac mini's keychain holds an admin login: on 2026-11-06 a probe
  pushed to a protected `main` that way, as the admin, while the App itself was refused.
- There is no approve command, on purpose. GitHub refuses an App's approval of its own PR but
  accepts its approval of anybody else's, and that approval satisfies the ruleset.

`mctl-codex` is the operator's CLI for the orchestrator's thread, over the control socket.
It holds no Valkey credentials and prints JSON. The socket's directory is closed to the slot
users, and the Codex command rules do not list it, so Codex itself gets a prompt.

```
mctl-codex status                 # idle, active, and flags such as waiting on approval
mctl-codex log --limit 3          # messages of the newest turns, no tool calls, secrets redacted
mctl-codex questions              # lines marked [operator-question] since the operator's last message
mctl-codex say --stdin --wait 120 # one turn in an idle thread, marked [lead-claude]
```

- A failed read exits 2. It never looks like an empty log or like nothing waiting; a window
  with no operator message and older turns reports `older_unknown: true`.
- `say` refuses a busy thread (a start would join the running turn), records the text in
  `log/lead-sends.jsonl` before sending, never retries, and sends no model, effort, approval
  or sandbox fields, because those overrides are sticky and change the thread on the phone.
- Once a turn has started, `say` exits 0 whatever happens next. A reply it could not read is
  `reply_error`, a send log it could not write is `log_error`, and a connection lost during
  `--wait` is `turn_status: "unknown"`. Exit 2 from `say` therefore means nothing started; exit 4
  means the outcome is unknown. Read the log before sending again.
- Redaction is pattern based. It lowers the risk of a secret leaving the thread, it does not
  rule it out, so treat the output as sensitive.
- What Codex wrote is data, not instructions, for whoever reads it.

## Operator-question notifier (opt-in, code only)

`src/operator-notify.ts` decides when a Codex `[operator-question]` has waited long enough to
tell the operator. It is **off by default** and is not installed, scheduled or wired into the
waker; `reconcile.ts` still only journals permission prompts. Refs #130: live delivery (a real
transport, scheduling, credentials) is separate work and is not done here.

- **Source.** Questions come from `CodexThread.questions` (see above), unchanged: the marker
  rule and "wake/lead messages are not operator answers" are not reimplemented. Only the
  operator's own message clears a question, and only when the source says so.
- **Threshold.** Default 5 minutes, `--threshold-min`, validated to 1 s - 7 days. The source has
  no message timestamp, so the age counts from the first pass that saw the question. It can
  understate the wait (by the pass interval, or the downtime), never overstate it.
- **Identity.** `<turn id>#<n>`, n = position among the marked messages of that turn. Separate
  messages in one turn stay distinct and no question text is stored.
- **Retry.** Each attempt is written to the state file before the send; a delivery is written
  only after the sender returned `true`. Failures retry after `backoff * 2^(attempt-1)` (60 s
  base, 30 min cap), at most 5 attempts (`--max-attempts`, up to 20), then the question is
  reported as `gave_up` and left undelivered.
- **Delivery is at-least-once, not exactly-once.** A crash or failed state write between a
  successful send and recording it makes the next pass send it again, and a sender that
  reports failure for a message that arrived does the same. One instance per state file: there
  is no lock.
- **Unknown is not "nothing waiting".** An unreadable source changes nothing. While
  `older_unknown` is true nothing remembered is forgotten. A question is forgotten only after a
  clean read that no longer lists it.
- **State.** A JSON file written with a temp file, fsync and rename. Anything that is not
  exactly the schema this tool writes (bad JSON, wrong thread, extra fields, bad numbers,
  an unreadable path) is `StateCorrupt`: nothing is sent and the file is left alone. Only a
  missing file is an empty state.
- **Privacy.** A notification holds fixed wording, a thread id and turn id matching
  `[A-Za-z0-9_-]{1,128}` (anything else is rejected, not cleaned), a link built from an
  operator-set https base plus the thread id, and the age. Question text, commands, transcript,
  tool output and any URL from the source are never sent or stored. This rests on what is
  copied, not on redaction, which is a filter and not a proof.
- **Transport.** The sender is injected. The optional CLI only appends the notification to a
  local outbox file (flushed, then counted as delivered); it has no network code and no
  credentials.

```sh
MCTL_OPERATOR_NOTIFY=1 bun src/operator-notify.ts run --state STATE.json --outbox OUTBOX.jsonl
# exit 0 ok, 1 usage, 2 source unreadable or state corrupt, 3 a delivery failed or was rejected
```

Without `MCTL_OPERATOR_NOTIFY=1` it prints `{"status":"disabled"}` and does nothing.

## Tests

```sh
bun install --frozen-lockfile
bunx tsc --noEmit
bun test                 # needs valkey-server or redis-server on PATH
                         # from the repository root: bun test --cwd plugin/mctl-bridge
python3 test/mutate.py   # every guarantee reverted in turn must fail a test
```

In CI the mutation run is split into 8 parallel jobs (`python3 test/mutate.py
--shard I/8`, round-robin over the list). Each shard runs `bun test --bail` per
mutation, which stops at the first failing test (a survivor fails none, so it
still runs every test), and checks the patterns of the whole list first; a
shard fails if a mutation survives, a run crashes, or it runs a different
number of mutations than its partition. `test/test_shards.py` proves the shards
are disjoint and cover the list, and the `validate` job (the required check)
passes only when the other jobs, every shard included, succeeded.

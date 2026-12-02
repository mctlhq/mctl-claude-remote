// Slot autostart (ops/slot-autostart.sh) and the heartbeat check (ops/slot-heartbeat-check.sh),
// both on top of ops/slot-liveness.py. A host reset on 2026-12-02 left both slots dead with a stale
// busy flag for ~20 h: nothing restarted them and nothing alerted. Every test here that expects
// "healthy" has a sibling that expects the failure for the deliberately broken input, and the
// contract that matters most is that an unreadable state is exit 2, never 0.
//
// Stand-ins: the bridge CLI prints a fixture, slot.sh records what it was asked to do. No slot, Valkey
// or launchd is touched; the one real-CLI case uses a throwaway server.

import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { spawn, spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

import { Bridge } from "../src/store.ts";
import { ValkeyServer, requiresValkey } from "./support.ts";

const OPS = path.join(path.dirname(fileURLToPath(import.meta.url)), "..", "ops");
const CHECK = path.join(OPS, "slot-heartbeat-check.sh");
const AUTOSTART = path.join(OPS, "slot-autostart.sh");
const PYTHON_LIVENESS = path.join(OPS, "slot-liveness.py");
const CLI_SRC = path.join(OPS, "..", "src", "cli.ts");

type Slot = Record<string, unknown>;
const sessions = (slots: Slot[]) => JSON.stringify({ ok: true, slots });
const slot = (name: string, o: Slot = {}): Slot => ({ slot: name, conn_id: "c1", epoch: "3", busy: "0", inflight: "", heartbeat: "1", heartbeat_age_ms: 4000, live: true, ...o });
// What the bridge shows after a reset: fenced (no conn_id), stale busy, an old heartbeat.
const dead = (name: string, o: Slot = {}): Slot => slot(name, { conn_id: "", busy: "1", heartbeat_age_ms: 74_400_000, live: false, ...o });

let tmp: string;
beforeAll(() => {
  tmp = fs.mkdtempSync(path.join(os.tmpdir(), "autostart-"));
});
afterAll(() => fs.rmSync(tmp, { recursive: true, force: true }));

interface Box {
  dir: string;
  env: Record<string, string>;
  calls: () => string[];
  log: () => string;
}

// A sandbox with a fake CLI and a fake slot.sh. `files` are the fixtures the fakes read:
//   sessions.json      what `sessions` prints (or the file sessions.fail makes it exit 1)
//   after.json         what it prints once one `slot.sh start` has run; after2.json after two
//   tasks.json         what `tasks` prints (default: nothing open); tasks.fail makes it exit 1
//   running            slots `slot.sh status` reports as running (others: absent, exit 3); status.fail: exit 1
//   prompt.json        what `slot.sh prompt` prints
function box(files: Record<string, string>, startRc = 0): Box {
  const dir = fs.mkdtempSync(path.join(tmp, "b-"));
  for (const [f, body] of Object.entries(files)) fs.writeFileSync(path.join(dir, f), body);
  const sh = (name: string, body: string) => {
    const f = path.join(dir, name);
    fs.writeFileSync(f, `#!/bin/sh\nD=${JSON.stringify(dir)}\n${body}\n`, { mode: 0o755 });
    return f;
  };
  const cli = sh("cli", `echo "cli $*" >> $D/calls
if [ "$1" = tasks ]; then
  [ -e $D/tasks.fail ] && exit 1
  if [ -e $D/tasks.json ]; then cat $D/tasks.json; else echo '{"ok":true,"open":[]}'; fi
  exit 0
fi
[ "$1" = sessions ] || exit 9
[ -e $D/sessions.hang ] && sleep 60
[ -e $D/sessions.fail ] && exit 1
n=$(grep -c '^slot.sh start' $D/calls)
if [ "$n" -ge 2 ] && [ -e $D/after2.json ]; then cat $D/after2.json
elif [ "$n" -ge 1 ] && [ -e $D/after.json ]; then cat $D/after.json
else cat $D/sessions.json; fi`);
  const slotSh = sh("slot.sh", `echo "slot.sh $*" >> $D/calls
case "$1" in
  status)
    [ -e $D/status.fail ] && exit 1
    if grep -qx "$2" $D/running 2>/dev/null; then echo running; exit 0; fi
    echo absent; exit 3 ;;
  start) [ -e $D/start.sleep ] && sleep $(cat $D/start.sleep); [ ${startRc} -eq 0 ] && touch $D/started; exit ${startRc} ;;
  prompt) cat $D/prompt.json 2>/dev/null || exit 1 ;;
  *) exit 0 ;;
esac`);
  return {
    dir,
    env: {
      PATH: process.env.PATH!,
      HOME: dir,
      MCTL_BRIDGE_HOME: path.join(dir, "H"),
      MCTL_BRIDGE_CLI: cli,
      MCTL_BRIDGE_SLOT_SH: slotSh,
      MCTL_BRIDGE_AUTOSTART_SLOTS: "a=/work/a b=/work/b",
      MCTL_BRIDGE_AUTOSTART_TRIES: "3",
      MCTL_BRIDGE_AUTOSTART_REG_TRIES: "2",
      MCTL_BRIDGE_AUTOSTART_INTERVAL_S: "0",
      MCTL_BRIDGE_AUTOSTART_DEADLINE_S: "60",
      MCTL_BRIDGE_AUTOSTART_LOG: path.join(dir, "logs", "autostart.log"),
    },
    calls: () => (fs.existsSync(path.join(dir, "calls")) ? fs.readFileSync(path.join(dir, "calls"), "utf8").split("\n").filter((l) => l.startsWith("slot.sh")) : []),
    log: () => (fs.existsSync(path.join(dir, "logs", "autostart.log")) ? fs.readFileSync(path.join(dir, "logs", "autostart.log"), "utf8") : ""),
  };
}

function run(script: string, env: Record<string, string>, args: string[] = []) {
  const r = spawnSync("/bin/sh", [script, ...args], { env, encoding: "utf8", timeout: 30_000 });
  return { code: r.status ?? -1, out: r.stdout.trim(), err: r.stderr };
}
// The slots to check are named explicitly. By default: the names in the fixture (or "a").
const namesIn = (files: Record<string, string>): string => {
  try {
    const n = JSON.parse(files["sessions.json"]!).slots.map((x: any) => x.slot).filter((x: unknown) => typeof x === "string" && /^[a-z0-9-]+$/.test(x as string));
    return n.length ? n.join(",") : "a";
  } catch {
    return "a";
  }
};
const check = (files: Record<string, string>, extra: Record<string, string> = {}) => {
  const b = box(files);
  return run(CHECK, { ...b.env, MCTL_BRIDGE_CHECK_SLOTS: namesIn(files), ...extra });
};

describe("heartbeat check: exit 0 ok / 1 stale / 2 cannot observe", () => {
  test("fresh heartbeats on every slot: 0 and an OK line", () => {
    const r = check({ "sessions.json": sessions([slot("a"), slot("b", { heartbeat_age_ms: 9000 })]) });
    expect(r.out).toMatch(/^OK slots=a,b /);
    expect(r.code).toBe(0);
  });

  test("a stale heartbeat on one slot: 1 and the slot is named", () => {
    const r = check({ "sessions.json": sessions([slot("a"), slot("b", { heartbeat_age_ms: 74_400_000 })]) });
    expect(r.code).toBe(1);
    expect(r.out).toMatch(/^STALE b:dead\(age_s=74400 live=true\)/);
  });

  test("the reset aftermath (fenced, busy flag stuck, 20 h old) is stale, not ok", () => {
    const r = check({ "sessions.json": sessions([dead("a"), dead("b")]) });
    expect(r.code).toBe(1);
    expect(r.out).toContain("a:dead");
    expect(r.out).toContain("b:dead");
  });

  test("no heartbeat recorded at all is stale", () => {
    const r = check({ "sessions.json": sessions([slot("a", { heartbeat_age_ms: null, live: false })]) });
    expect(r.code).toBe(1);
    expect(r.out).toContain("age_s=none");
  });

  test("a required slot that the registry does not list is stale", () => {
    const r = check({ "sessions.json": sessions([slot("a")]) }, { MCTL_BRIDGE_CHECK_SLOTS: "a,b" });
    expect(r.code).toBe(1);
    expect(r.out).toContain("b:absent");
  });

  test("the age limit is a parameter", () => {
    const f = { "sessions.json": sessions([slot("a", { heartbeat_age_ms: 40_000 })]) };
    expect(check(f, { MCTL_BRIDGE_STALE_S: "30" }).code).toBe(1);
    expect(check(f, { MCTL_BRIDGE_STALE_S: "90" }).code).toBe(0);
  });

  // Everything below could not be observed: exit 2, never 0.
  const unknown: Array<[string, Record<string, string>]> = [
    ["empty slot list", { "sessions.json": sessions([]) }],
    ["empty output", { "sessions.json": "" }],
    ["garbage output", { "sessions.json": "Bun v1 crashed" }],
    ["JSON that is not the reply", { "sessions.json": "[1,2]" }],
    ["ok:false reply", { "sessions.json": JSON.stringify({ ok: false, code: "unauthorized" }) }],
    ["no slots field", { "sessions.json": JSON.stringify({ ok: true }) }],
    ["CLI exits non-zero", { "sessions.json": sessions([slot("a")]), "sessions.fail": "" }],
    ["heartbeat age is a string", { "sessions.json": sessions([slot("a", { heartbeat_age_ms: "4000" })]) }],
    ["heartbeat age field missing", { "sessions.json": sessions([(() => { const s = slot("a"); delete s.heartbeat_age_ms; return s; })()]) }],
    ["live is not a boolean", { "sessions.json": sessions([slot("a", { live: "true" })]) }],
    ["negative age beyond skew tolerance", { "sessions.json": sessions([slot("a", { heartbeat_age_ms: -600_000 })]) }],
    ["a slot name that is not one", { "sessions.json": sessions([slot("A b")]) }],
    // a partial read: the first record is healthy, the second one is broken. Not "a shorter list".
    ["one healthy and one malformed record", { "sessions.json": sessions([slot("a"), { slot: "b" }]) }],
    ["the same slot twice", { "sessions.json": sessions([slot("a"), slot("a")]) }],
    ["two JSON documents on stdout", { "sessions.json": sessions([slot("a")]) + "\n" + sessions([slot("a")]) }],
    ["trailing garbage after the document", { "sessions.json": sessions([slot("a")]) + " trailing" }],
    ["log line before the document", { "sessions.json": "warning: x\n" + sessions([slot("a")]) }],
    ["inflight field missing", { "sessions.json": sessions([(() => { const s = slot("a"); delete s.inflight; return s; })()]) }],
    ["inflight is null", { "sessions.json": sessions([slot("a", { inflight: null })]) }],
    ["inflight is not a string", { "sessions.json": sessions([slot("a", { inflight: 7 })]) }],
    ["age too large for a float (400 digits)", { "sessions.json": sessions([slot("a")]).replace("4000", "1" + "0".repeat(400)) }],
    ["age 1e999 (infinite)", { "sessions.json": sessions([slot("a")]).replace("4000", "1e999") }],
    ["NaN constant", { "sessions.json": sessions([slot("a")]).replace("4000", "NaN") }],
  ];
  for (const [name, files] of unknown) {
    test(`cannot observe -> 2 (${name})`, () => {
      const r = check(files);
      expect(r.code).toBe(2);
      expect(r.out).toMatch(/^UNKNOWN /);
    });
  }

  test("no slots named: 2, never 'nothing to check, fine'", () => {
    const b = box({ "sessions.json": sessions([slot("a")]) });
    const r = run(CHECK, b.env);
    expect(r.code).toBe(2);
    expect(r.out).toContain("no slots to check");
  });

  test("a registry entry that is not a named slot neither makes the result OK nor counts", () => {
    // an adapter test left a live entry in /tmp: with a and b named, both are absent -> stale, not ok
    const f = { "sessions.json": sessions([slot("adva", { cwd: "/tmp" })]) };
    const r = check(f, { MCTL_BRIDGE_CHECK_SLOTS: "a,b" });
    expect(r.code).toBe(1);
    expect(r.out).toContain("a:absent");
    // and an extra stale entry does not turn a healthy named slot stale
    const ok = check({ "sessions.json": sessions([slot("a"), slot("adva", { heartbeat_age_ms: 9e9, live: false })]) }, { MCTL_BRIDGE_CHECK_SLOTS: "a" });
    expect(ok.code).toBe(0);
  });

  test("a stale slot next to an unreadable one is still 2: unknown outranks stale", () => {
    expect(check({ "sessions.json": sessions([dead("a"), { slot: "b" }]) }).code).toBe(2);
  });

  test("a missing CLI binary is 2", () => {
    const b = box({ "sessions.json": sessions([slot("a")]) });
    expect(run(CHECK, { ...b.env, MCTL_BRIDGE_CHECK_SLOTS: "a", MCTL_BRIDGE_CLI: path.join(b.dir, "nope") }).code).toBe(2);
  });

  test("a CLI that hangs is 2 after the timeout", () => {
    const b = box({ "sessions.json": sessions([slot("a")]) });
    const hang = path.join(b.dir, "hang");
    fs.writeFileSync(hang, "#!/bin/sh\nsleep 30\n", { mode: 0o755 });
    const r = run(CHECK, { ...b.env, MCTL_BRIDGE_CHECK_SLOTS: "a", MCTL_BRIDGE_CLI: hang, MCTL_BRIDGE_READING_TIMEOUT: "1" });
    expect(r.code).toBe(2);
    expect(r.out).toContain("no answer");
  });

  test("the status line never carries the raw CLI output", () => {
    const r = check({ "sessions.json": "password=hunter2 not json" });
    expect(r.out).not.toContain("hunter2");
  });
});

describe.skipIf(requiresValkey)("heartbeat check against the real CLI and a real server", () => {
  let server: ValkeyServer;
  beforeAll(async () => {
    server = await ValkeyServer.start();
  });
  afterAll(async () => {
    await server.stop();
  });
  const cliWrapper = () => {
    const f = path.join(tmp, "realcli");
    fs.writeFileSync(f, `#!/bin/sh\nexec ${JSON.stringify(process.execPath)} run --silent --no-env-file ${JSON.stringify(CLI_SRC)} "$@"\n`, { mode: 0o755 });
    return f;
  };
  const env = () => ({ PATH: process.env.PATH!, MCTL_BRIDGE_CLI: cliWrapper(), MCTL_BRIDGE_VALKEY_URL: server.url, MCTL_BRIDGE_CHECK_SLOTS: "a" });

  test("a registered slot with a fresh heartbeat is ok; a stopped server is 2, not ok", async () => {
    const init = spawnSync(process.execPath, ["run", "--silent", "--no-env-file", CLI_SRC, "init"], { env: { ...env() }, encoding: "utf8" });
    expect(init.status).toBe(0);
    const b = new Bridge(server.client());
    const reg = await b.register({ slot: "a", uuid: "u1", conn_id: "conn1", pid: 1, pid_start: "t", cwd: "/x" });
    expect(reg.ok).toBe(true);
    const r = run(CHECK, env(), []);
    expect(r.out).toMatch(/^OK slots=a /);
    expect(r.code).toBe(0);
    await server.stop();
    const down = run(CHECK, env(), []);
    expect(down.code).toBe(2);
    expect(down.out).toMatch(/^UNKNOWN /);
  });
});

describe("autostart", () => {
  const starts = (b: Box) => b.calls().filter((c) => c.startsWith("slot.sh start"));
  const cliCalls = (b: Box, sub: string) => (fs.readFileSync(path.join(b.dir, "calls"), "utf8").match(new RegExp(`^cli ${sub}$`, "gm")) ?? []).length;

  test("a live slot is left alone, busy flag or not; the other dead one is started", () => {
    const before = sessions([slot("a", { busy: "1", inflight: "t-123" }), dead("b")]);
    const after = sessions([slot("a", { busy: "1", inflight: "t-123" }), slot("b")]);
    const b = box({ "sessions.json": before, "after.json": after });
    const r = run(AUTOSTART, b.env);
    expect(r.code).toBe(0);
    expect(starts(b)).toEqual(["slot.sh start b /work/b"]);
    expect(r.out).toContain("slot a live");
    expect(r.out).toContain("slot b started and registered");
  });

  test("a dead slot with a stale busy flag is started once, as a fresh session", () => {
    const b = box({ "sessions.json": sessions([dead("a"), dead("b")]), "after.json": sessions([slot("a"), dead("b")]), "after2.json": sessions([slot("a"), slot("b")]) });
    const r = run(AUTOSTART, b.env);
    expect(r.code).toBe(0);
    expect(starts(b)).toEqual(["slot.sh start a /work/a", "slot.sh start b /work/b"]);
    expect(b.calls().join("\n")).not.toContain("--resume");
  });

  test("a slot the registry has never listed is started", () => {
    const b = box({ "sessions.json": sessions([slot("a")]), "after.json": sessions([slot("a"), slot("b")]) });
    expect(run(AUTOSTART, b.env).code).toBe(0);
    expect(starts(b)).toContain("slot.sh start b /work/b");
  });

  test("every slot live: nothing is started, exit 0 (idempotent)", () => {
    const b = box({ "sessions.json": sessions([slot("a"), slot("b")]) });
    for (let i = 0; i < 2; i++) expect(run(AUTOSTART, b.env).code).toBe(0);
    expect(b.calls()).toEqual([]);
  });

  test("a busy slot with an in-flight task is not touched, even with a stale heartbeat (hold, exit 1)", () => {
    const b = box({ "sessions.json": sessions([slot("a", { busy: "1", inflight: "t-9", heartbeat_age_ms: 600_000 }), slot("b")]) });
    const r = run(AUTOSTART, b.env);
    expect(r.code).toBe(1);
    expect(r.out).toContain("slot a HOLD");
    expect(b.calls()).toEqual([]);
  });

  describe("process state is three-way: running / absent / UNKNOWN", () => {
    test("a running but unregistered session is not started again", () => {
      const b = box({ "sessions.json": sessions([dead("a"), slot("b")]), running: "a\n", "prompt.json": JSON.stringify({ pending: false, prompt: null, hash: null }) });
      const r = run(AUTOSTART, b.env);
      expect(starts(b)).toEqual([]);
      expect(r.code).toBe(1);
    });

    test("an error from slot.sh status is UNKNOWN: exit 2 and NEVER a start", () => {
      const b = box({ "sessions.json": sessions([dead("a"), slot("b")]), "status.fail": "" });
      const r = run(AUTOSTART, b.env);
      expect(r.code).toBe(2);
      expect(r.out).toContain("cannot tell whether its session is running");
      expect(starts(b)).toEqual([]);
    });

    test("a status answer that is neither 'running' with 0 nor 'absent' with 3 is UNKNOWN", () => {
      const b = box({ "sessions.json": sessions([dead("a"), slot("b")]) });
      fs.writeFileSync(path.join(b.dir, "slot.sh"), `#!/bin/sh\necho "slot.sh $*" >> ${JSON.stringify(b.dir)}/calls\n[ "$1" = status ] && { echo absent; exit 0; }\nexit 0\n`, { mode: 0o755 });
      expect(run(AUTOSTART, b.env).code).toBe(2);
      expect(starts(b)).toEqual([]);
    });
  });

  describe("queued tasks are cancelled by a new registration: do not start over them", () => {
    const queued = (slotName: string) => JSON.stringify({ ok: true, open: [{ id: "t-1", kind: "task", state: "queued", slot: slotName }] });

    test("a dead slot with a queued task is held (exit 1), not started", () => {
      const b = box({ "sessions.json": sessions([dead("a"), slot("b")]), "tasks.json": queued("a") });
      const r = run(AUTOSTART, b.env);
      expect(r.code).toBe(1);
      expect(r.out).toContain("queued task(s) would be cancelled");
      expect(starts(b)).toEqual([]);
    });

    test("a queued task for ANOTHER slot does not block this one", () => {
      const b = box({ "sessions.json": sessions([dead("a"), slot("b")]), "after.json": sessions([slot("a"), slot("b")]), "tasks.json": queued("b") });
      expect(run(AUTOSTART, b.env).code).toBe(0);
      expect(starts(b)).toEqual(["slot.sh start a /work/a"]);
    });

    test("an unreadable tasks reply is UNKNOWN: exit 2, no start", () => {
      for (const files of [{ "tasks.fail": "" }, { "tasks.json": "garbage" }, { "tasks.json": JSON.stringify({ ok: true }) }, { "tasks.json": JSON.stringify({ ok: true, open: [{ id: "t", kind: "task" }] }) }] as Array<Record<string, string>>) {
        const b = box({ "sessions.json": sessions([dead("a"), slot("b")]), ...files });
        const r = run(AUTOSTART, b.env);
        expect(r.code).toBe(2);
        expect(starts(b)).toEqual([]);
      }
    });
  });

  test("the start dialog: stops at needs-dialog, exit 3, never presses a key", () => {
    const b = box({
      "sessions.json": sessions([dead("a"), slot("b")]),
      "prompt.json": JSON.stringify({ pending: true, prompt: { kind: "dialog", detail: ["secret-looking text"] }, hash: "0123456789ab" }),
    });
    const r = run(AUTOSTART, b.env);
    expect(r.code).toBe(3);
    expect(r.out).toContain("slot a NEEDS-DIALOG kind=dialog hash=0123456789ab");
    expect(r.out).not.toContain("secret-looking");
    expect(b.calls().some((c) => c.startsWith("slot.sh keys"))).toBe(false);
    expect(fs.readFileSync(path.join(OPS, "slot-autostart.py"), "utf8")).not.toMatch(/"keys"/);
  });

  test("the launchd template is boot-only: RunAtLoad, no StartInterval, no KeepAlive", () => {
    const plist = fs.readFileSync(path.join(OPS, "com.mctl.bridge-slot-autostart.plist"), "utf8");
    expect(plist).toContain("<key>RunAtLoad</key><true/>");
    expect(plist).not.toMatch(/StartInterval|KeepAlive|StartCalendarInterval|WatchPaths/);
  });

  test("a start that fails is exit 1 and says so", () => {
    const b = box({ "sessions.json": sessions([dead("a"), slot("b")]) }, 1);
    const r = run(AUTOSTART, b.env);
    expect(r.code).toBe(1);
    expect(r.out).toContain("start FAILED");
  });

  test("a screen that cannot be read after an unregistered start is exit 2, not 'fine'", () => {
    const b = box({ "sessions.json": sessions([dead("a"), slot("b")]) }); // no prompt.json: slot.sh prompt fails
    expect(run(AUTOSTART, b.env).code).toBe(2);
  });

  test("Valkey never ready: bounded wait, exit 2, no slot touched", () => {
    const b = box({ "sessions.json": sessions([dead("a")]), "sessions.fail": "" });
    const t = Date.now();
    const r = run(AUTOSTART, b.env);
    expect(r.code).toBe(2);
    expect(r.out).toContain("did not answer");
    expect(b.calls()).toEqual([]);
    expect(cliCalls(b, "sessions")).toBe(3); // MCTL_BRIDGE_AUTOSTART_TRIES
    expect(Date.now() - t).toBeLessThan(20_000);
  });

  test("Valkey ready on the third try: starts the slot", () => {
    const b = box({ "sessions.json": sessions([dead("a")]), "after.json": sessions([slot("a")]) });
    const cli = b.env.MCTL_BRIDGE_CLI!;
    fs.writeFileSync(cli, `#!/bin/sh\nD=${JSON.stringify(b.dir)}\necho "cli $*" >> $D/calls\n[ "$1" = tasks ] && { echo '{"ok":true,"open":[]}'; exit 0; }\nn=$(grep -c '^cli sessions' $D/calls)\n[ "$n" -le 2 ] && exit 1\nif [ -e $D/started ]; then cat $D/after.json; else cat $D/sessions.json; fi\n`, { mode: 0o755 });
    const r = run(AUTOSTART, { ...b.env, MCTL_BRIDGE_AUTOSTART_SLOTS: "a=/work/a" });
    expect(r.code).toBe(0);
    expect(starts(b)).toContain("slot.sh start a /work/a");
  });

  test("malformed sessions replies are exit 2 and start nothing", () => {
    for (const body of [sessions([dead("a"), { slot: "b" }]), sessions([]), sessions([dead("a")]) + "\n" + sessions([dead("a")]), sessions([dead("a", { inflight: null })])]) {
      const b = box({ "sessions.json": body });
      expect(run(AUTOSTART, b.env).code).toBe(2);
      expect(starts(b)).toEqual([]);
    }
  });

  test("no slot configured, or a bad entry: exit 2", () => {
    const b = box({ "sessions.json": sessions([slot("a")]) });
    for (const v of ["", "a", "A=/x", "a=", "a=/x a=/y", "a='/unterminated"]) expect(run(AUTOSTART, { ...b.env, MCTL_BRIDGE_AUTOSTART_SLOTS: v }).code).toBe(2);
  });

  test("the slots variable is split like shell words: a quoted dir with a space survives, nothing is globbed", () => {
    const b = box({ "sessions.json": sessions([dead("a")]), "after.json": sessions([slot("a")]) });
    fs.mkdirSync(path.join(b.dir, "w"));
    fs.writeFileSync(path.join(b.dir, "w", "x"), "");
    const r = run(AUTOSTART, { ...b.env, MCTL_BRIDGE_AUTOSTART_SLOTS: `a='/work/my repo*'`, PWD: b.dir });
    expect(r.code).toBe(0);
    expect(starts(b)).toEqual(["slot.sh start a /work/my repo*"]);
  });

  describe("log", () => {
    test("written, rotated at the limit, mode 600 even for an existing file, no secrets", () => {
      const b = box({ "sessions.json": sessions([slot("a"), slot("b")]) });
      const logFile = path.join(b.dir, "logs", "autostart.log");
      fs.mkdirSync(path.dirname(logFile), { recursive: true });
      fs.writeFileSync(logFile, "x".repeat(5000), { mode: 0o644 });
      run(AUTOSTART, { ...b.env, MCTL_BRIDGE_AUTOSTART_LOG_MAX: "1000", MCTL_BRIDGE_VALKEY_PASSWORD_FILE: "/never/printed", MCTL_BRIDGE_VALKEY_URL: "redis://u:pw-in-url@h/0" });
      expect(fs.existsSync(logFile + ".1")).toBe(true);
      expect(fs.statSync(logFile).mode & 0o777).toBe(0o600);
      const log = b.log();
      expect(log.length).toBeLessThan(1000);
      expect(log).toContain("slot a live");
      expect(log).not.toContain("pw-in-url");
      expect(log).not.toContain("/work/a");
    });

    test("an existing world-readable log is tightened to 600", () => {
      const b = box({ "sessions.json": sessions([slot("a"), slot("b")]) });
      const logFile = path.join(b.dir, "logs", "autostart.log");
      fs.mkdirSync(path.dirname(logFile), { recursive: true });
      fs.writeFileSync(logFile, "old\n", { mode: 0o644 });
      run(AUTOSTART, b.env);
      expect(fs.statSync(logFile).mode & 0o777).toBe(0o600);
    });

    test("a log that cannot be prepared is an error (exit 2), not silence", () => {
      const b = box({ "sessions.json": sessions([slot("a"), slot("b")]) });
      const asDir = path.join(b.dir, "logs", "a-directory");
      fs.mkdirSync(asDir, { recursive: true });
      const r = run(AUTOSTART, { ...b.env, MCTL_BRIDGE_AUTOSTART_LOG: asDir });
      expect(r.code).toBe(2);
      expect(r.out).toContain("cannot prepare the log");
    });
  });

  describe("one run at a time, with a lock the kernel drops", () => {
    const holder = (lockPath: string) =>
      spawn("python3", ["-I", "-c", "import fcntl,os,sys,time\nf=os.open(sys.argv[1],os.O_RDWR|os.O_CREAT,0o600)\nfcntl.flock(f,fcntl.LOCK_EX)\nprint('held',flush=True)\ntime.sleep(60)", lockPath], { stdio: ["ignore", "pipe", "ignore"] });
    const waitHeld = (p: ReturnType<typeof holder>) => new Promise<void>((res) => p.stdout!.once("data", () => res()));

    test("a run while another holds the lock does nothing (exit 1)", async () => {
      const b = box({ "sessions.json": sessions([dead("a")]) });
      const lock = path.join(b.env.MCTL_BRIDGE_HOME!, "run", "slot-autostart.lock");
      fs.mkdirSync(path.dirname(lock), { recursive: true });
      const h = holder(lock);
      await waitHeld(h);
      const r = run(AUTOSTART, b.env);
      h.kill("SIGKILL");
      expect(r.code).toBe(1);
      expect(r.out).toContain("another run is active");
      expect(b.calls()).toEqual([]);
    });

    test("a holder that died (even by SIGKILL) leaves no stale lock behind", async () => {
      const b = box({ "sessions.json": sessions([slot("a"), slot("b")]) });
      const lock = path.join(b.env.MCTL_BRIDGE_HOME!, "run", "slot-autostart.lock");
      fs.mkdirSync(path.dirname(lock), { recursive: true });
      fs.writeFileSync(path.join(path.dirname(lock), "slot-autostart.lock"), String(process.pid)); // a stale file with a live pid in it
      const h = holder(lock);
      await waitHeld(h);
      h.kill("SIGKILL");
      await new Promise((res) => h.once("exit", res));
      expect(run(AUTOSTART, b.env).code).toBe(0);
    });

    test("two runs started together: exactly one starts the slot", async () => {
      const b = box({ "sessions.json": sessions([dead("a")]), "after.json": sessions([slot("a")]), "start.sleep": "2" });
      const env = { ...b.env, MCTL_BRIDGE_AUTOSTART_SLOTS: "a=/work/a" };
      const one = () => new Promise<number>((res) => spawn("/bin/sh", [AUTOSTART], { env, stdio: "ignore" }).once("exit", (c) => res(c ?? -1)));
      const codes = await Promise.all([one(), one()]);
      expect(starts(b)).toEqual(["slot.sh start a /work/a"]);
      expect(codes.sort()).toEqual([0, 1]);
    });
  });

  describe("one deadline for the whole run; signals end it after cleanup", () => {
    test("a hanging CLI cannot stretch the run past the stated deadline", () => {
      const b = box({ "sessions.json": sessions([dead("a")]), "sessions.hang": "" });
      const t = Date.now();
      const r = spawnSync("/bin/sh", [AUTOSTART], {
        env: { ...b.env, MCTL_BRIDGE_AUTOSTART_DEADLINE_S: "4", MCTL_BRIDGE_AUTOSTART_TRIES: "60", MCTL_BRIDGE_AUTOSTART_INTERVAL_S: "1" },
        encoding: "utf8",
        timeout: 25_000,
      });
      expect(r.status).toBe(2);
      expect(Date.now() - t).toBeLessThan(12_000);
      expect(r.stdout).toMatch(/deadline|did not answer/);
      expect(starts(b)).toEqual([]);
    });

    test("a hanging slot.sh start is cut by the deadline: exit 2, never reported as started", () => {
      const b = box({ "sessions.json": sessions([dead("a")]), "after.json": sessions([slot("a")]), "start.sleep": "60" });
      const t = Date.now();
      const r = spawnSync("/bin/sh", [AUTOSTART], { env: { ...b.env, MCTL_BRIDGE_AUTOSTART_SLOTS: "a=/work/a", MCTL_BRIDGE_AUTOSTART_DEADLINE_S: "4" }, encoding: "utf8", timeout: 25_000 });
      expect(Date.now() - t).toBeLessThan(15_000);
      expect(r.status).toBe(2);
      expect(r.stdout).not.toContain("started and registered");
    });

    test("SIGTERM ends the run with exit 2 after cleanup: nothing is started afterwards, the lock is free", async () => {
      const b = box({ "sessions.json": sessions([dead("a")]), "sessions.hang": "" });
      const p = spawn("/bin/sh", [AUTOSTART], { env: { ...b.env, MCTL_BRIDGE_AUTOSTART_DEADLINE_S: "50" }, stdio: ["ignore", "pipe", "ignore"] });
      await new Promise((res) => setTimeout(res, 1500));
      p.kill("SIGTERM");
      const code = await new Promise<number | null>((res) => p.once("exit", (c) => res(c)));
      expect(code).toBe(2);
      expect(starts(b)).toEqual([]);
      fs.rmSync(path.join(b.dir, "sessions.hang"));
      const again = run(AUTOSTART, b.env); // the lock was free: this run got in (the dead slot then does not register, so not 0)
      expect(again.out).not.toContain("another run is active");
      expect(again.out).toContain("starting a fresh session");
    });
  });
});

// slot.sh status and the pty host's status: running / absent / UNKNOWN, and a manual start that
// refuses when it cannot tell (the autostart's pre-start check is the same one).
describe("slot.sh status and start's process check", () => {
  const SLOT_SH = path.join(OPS, "slot.sh");
  const PTY = path.join(OPS, "slot-pty.py");
  const usable = spawnSync("sh", ["-c", "command -v zsh"]).status === 0;

  function sandbox(statusRc: number) {
    const dir = fs.mkdtempSync(path.join(tmp, "s-"));
    const py = path.join(dir, "fakepython");
    fs.writeFileSync(py, `#!/bin/sh\n[ "$3" = status ] && exit ${statusRc}\necho "$@" >> ${JSON.stringify(dir)}/other\nexit 1\n`, { mode: 0o755 });
    const repo = path.join(dir, "repo");
    fs.mkdirSync(repo);
    const env = { PATH: process.env.PATH!, HOME: dir, MCTL_BRIDGE_HOME: path.join(dir, "H"), MCTL_BRIDGE_TRUSTED_EXPERIMENT: "1", MCTL_BRIDGE_PYTHON: py };
    return { dir, repo, env };
  }
  const sh = (args: string[], env: Record<string, string>) => spawnSync("zsh", [SLOT_SH, ...args], { env, encoding: "utf8", timeout: 30_000 });

  describe.skipIf(!usable)("slot.sh", () => {
    test("status: 0 -> running/0, 3 -> absent/3, any other exit -> UNKNOWN (never absent)", () => {
      expect(sh(["status", "a"], sandbox(0).env)).toMatchObject({ status: 0, stdout: "running\n" });
      expect(sh(["status", "a"], sandbox(3).env)).toMatchObject({ status: 3, stdout: "absent\n" });
      for (const rc of [1, 2, 126, 127]) {
        const r = sh(["status", "a"], sandbox(rc).env);
        expect(r.status, `rc ${rc}`).toBe(1);
        expect(r.stdout).toBe("");
        expect(r.stderr).toContain("UNKNOWN");
      }
    });

    test("start refuses when it cannot tell whether the slot runs, and when it runs", () => {
      const unknown = sandbox(1);
      const r = sh(["start", "a", unknown.repo], unknown.env);
      expect(r.status).toBe(1);
      expect(r.stderr).toContain("cannot tell whether it is running");
      expect(fs.existsSync(path.join(unknown.env.MCTL_BRIDGE_HOME!, "slots"))).toBe(false); // nothing was written
      const running = sandbox(0);
      const r2 = sh(["start", "a", running.repo], running.env);
      expect(r2.status).toBe(1);
      expect(r2.stderr).toContain("already running");
    });
  });

  describe.skipIf(!fs.existsSync("/usr/bin/python3") && spawnSync("sh", ["-c", "command -v python3"]).status !== 0)("slot-pty.py status", () => {
    const py = spawnSync("sh", ["-c", "command -v python3"], { encoding: "utf8" }).stdout.trim();
    const status = (d: string) => spawnSync(py, ["-I", PTY, "status", d], { encoding: "utf8", timeout: 20_000 }).status;

    test("no socket: absent (3); a socket nobody listens on: absent (3)", () => {
      const d = fs.mkdtempSync(path.join(tmp, "p-"));
      expect(status(d)).toBe(3);
      spawnSync(py, ["-I", "-c", "import socket,sys; s=socket.socket(socket.AF_UNIX); s.bind(sys.argv[1]); s.close()", path.join(d, "ctl.sock")]);
      expect(fs.existsSync(path.join(d, "ctl.sock"))).toBe(true);
      expect(status(d)).toBe(3);
    });

    test("a host that answers alive is 0, dead is 3, anything else is UNKNOWN (neither 0 nor 3)", async () => {
      for (const [answer, want] of [["alive", 0], ["dead", 3], ["huh", "unknown"]] as const) {
        const d = fs.mkdtempSync(path.join(tmp, "p-"));
        const srv = spawn(py, ["-I", "-c", `import os,socket,sys\ns=socket.socket(socket.AF_UNIX); s.bind(sys.argv[1]); s.listen(1); print('up',flush=True)\nc,_=s.accept(); c.recv(10); c.sendall(${JSON.stringify(answer)}.encode()); c.close()`, path.join(d, "ctl.sock")], { stdio: ["ignore", "pipe", "ignore"] });
        await new Promise<void>((res) => srv.stdout!.once("data", () => res()));
        const st = status(d);
        srv.kill("SIGKILL");
        if (want === "unknown") expect([0, 3]).not.toContain(st);
        else expect(st).toBe(want);
      }
    });

    test.skipIf(process.getuid?.() === 0)("a directory that cannot be entered is UNKNOWN, not absent", () => {
      const d = fs.mkdtempSync(path.join(tmp, "p-"));
      fs.chmodSync(d, 0o000);
      const st = status(d);
      fs.chmodSync(d, 0o700);
      expect([0, 3]).not.toContain(st);
    });
  });
});

// Slot autostart (ops/slot-autostart.sh) and the heartbeat check (ops/slot-heartbeat-check.sh),
// both on top of ops/slot-liveness.py. A host reset on 2026-12-02 left both slots dead with a stale
// busy flag for ~20 h: nothing restarted them and nothing alerted. Every test here that expects
// "healthy" has a sibling that expects the failure for the deliberately broken input, and the
// contract that matters most is that an unreadable state is exit 2, never 0.
//
// Stand-ins: the bridge CLI prints a fixture, slot.sh records what it was asked to do. No slot, Valkey
// or launchd is touched; the one real-CLI case uses a throwaway server.

import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

import { Bridge } from "../src/store.ts";
import { ValkeyServer, requiresValkey } from "./support.ts";

const OPS = path.join(path.dirname(fileURLToPath(import.meta.url)), "..", "ops");
const CHECK = path.join(OPS, "slot-heartbeat-check.sh");
const AUTOSTART = path.join(OPS, "slot-autostart.sh");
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
//   running            slots `slot.sh list` reports; prompt.json what `slot.sh prompt` prints
function box(files: Record<string, string>, startRc = 0): Box {
  const dir = fs.mkdtempSync(path.join(tmp, "b-"));
  for (const [f, body] of Object.entries(files)) fs.writeFileSync(path.join(dir, f), body);
  const sh = (name: string, body: string) => {
    const f = path.join(dir, name);
    fs.writeFileSync(f, `#!/bin/sh\nD=${JSON.stringify(dir)}\n${body}\n`, { mode: 0o755 });
    return f;
  };
  const cli = sh("cli", `[ "$1" = sessions ] || exit 9
echo "cli $*" >> $D/calls
[ -e $D/sessions.fail ] && exit 1
n=$(grep -c '^slot.sh start' $D/calls)
if [ "$n" -ge 2 ] && [ -e $D/after2.json ]; then cat $D/after2.json
elif [ "$n" -ge 1 ] && [ -e $D/after.json ]; then cat $D/after.json
else cat $D/sessions.json; fi`);
  const slotSh = sh("slot.sh", `echo "slot.sh $*" >> $D/calls
case "$1" in
  list) cat $D/running 2>/dev/null; exit 0 ;;
  start) [ ${startRc} -eq 0 ] && touch $D/started; exit ${startRc} ;;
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
const check = (files: Record<string, string>, extra: Record<string, string> = {}) => {
  const b = box(files);
  return run(CHECK, { ...b.env, ...extra });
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
  ];
  for (const [name, files] of unknown) {
    test(`cannot observe -> 2 (${name})`, () => {
      const r = check(files);
      expect(r.code).toBe(2);
      expect(r.out).toMatch(/^UNKNOWN /);
    });
  }

  test("a stale slot next to an unreadable one is still 2: unknown outranks stale", () => {
    expect(check({ "sessions.json": sessions([dead("a"), { slot: "b" }]) }).code).toBe(2);
  });

  test("a missing CLI binary is 2", () => {
    const b = box({ "sessions.json": sessions([slot("a")]) });
    expect(run(CHECK, { ...b.env, MCTL_BRIDGE_CLI: path.join(b.dir, "nope") }).code).toBe(2);
  });

  test("a CLI that hangs is 2 after the timeout", () => {
    const b = box({ "sessions.json": sessions([slot("a")]) });
    const hang = path.join(b.dir, "hang");
    fs.writeFileSync(hang, "#!/bin/sh\nsleep 30\n", { mode: 0o755 });
    const r = run(CHECK, { ...b.env, MCTL_BRIDGE_CLI: hang, MCTL_BRIDGE_READING_TIMEOUT: "1" });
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
  const env = () => ({ PATH: process.env.PATH!, MCTL_BRIDGE_CLI: cliWrapper(), MCTL_BRIDGE_VALKEY_URL: server.url });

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
  test("a live slot is left alone, busy flag or not; the other dead one is started", () => {
    const before = sessions([slot("a", { busy: "1", inflight: "t-123" }), dead("b")]);
    const after = sessions([slot("a", { busy: "1", inflight: "t-123" }), slot("b")]);
    const b = box({ "sessions.json": before, "after.json": after });
    const r = run(AUTOSTART, b.env);
    expect(r.code).toBe(0);
    expect(b.calls().filter((c) => c.startsWith("slot.sh start"))).toEqual(["slot.sh start b /work/b"]);
    expect(r.out).toContain("slot a live");
    expect(r.out).toContain("slot b started and registered");
  });

  test("a dead slot with a stale busy flag is started once, as a fresh session", () => {
    const b = box({ "sessions.json": sessions([dead("a"), dead("b")]), "after.json": sessions([slot("a"), dead("b")]), "after2.json": sessions([slot("a"), slot("b")]) });
    const r = run(AUTOSTART, b.env);
    expect(r.code).toBe(0);
    expect(b.calls().filter((c) => c.startsWith("slot.sh start"))).toEqual(["slot.sh start a /work/a", "slot.sh start b /work/b"]);
    expect(b.calls().join("\n")).not.toContain("--resume");
  });

  test("a slot the registry has never seen is started", () => {
    const b = box({ "sessions.json": sessions([slot("a")]), "after.json": sessions([slot("a"), slot("b")]) });
    expect(run(AUTOSTART, b.env).code).toBe(0);
    expect(b.calls()).toContain("slot.sh start b /work/b");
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

  test("a slot whose session is already running but not registered is not started twice", () => {
    const b = box({ "sessions.json": sessions([dead("a"), slot("b")]), running: "a\n", "prompt.json": JSON.stringify({ pending: false, prompt: null, hash: null }) });
    const r = run(AUTOSTART, b.env);
    expect(b.calls().some((c) => c.startsWith("slot.sh start"))).toBe(false);
    expect(r.code).toBe(1);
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
    expect(fs.readFileSync(AUTOSTART, "utf8")).not.toMatch(/slot\.sh"? keys|\$SLOT_SH"? keys/);
  });

  test("a start that fails is exit 1 and says so", () => {
    const b = box({ "sessions.json": sessions([dead("a"), slot("b")]) }, 1);
    const r = run(AUTOSTART, b.env);
    expect(r.code).toBe(1);
    expect(r.out).toContain("start FAILED");
  });

  test("a screen that cannot be read after an unregistered start is exit 2, not 'fine'", () => {
    const b = box({ "sessions.json": sessions([dead("a"), slot("b")]) }); // no prompt.json: slot.sh prompt fails
    const r = run(AUTOSTART, b.env);
    expect(r.code).toBe(2);
  });

  test("Valkey never ready: bounded wait, exit 2, no slot touched", () => {
    const b = box({ "sessions.json": sessions([dead("a")]), "sessions.fail": "" });
    const t = Date.now();
    const r = run(AUTOSTART, b.env);
    expect(r.code).toBe(2);
    expect(r.out).toContain("did not answer");
    expect(b.calls()).toEqual([]);
    expect((fs.readFileSync(path.join(b.dir, "calls"), "utf8").match(/cli sessions/g) ?? []).length).toBe(3); // MCTL_BRIDGE_AUTOSTART_TRIES
    expect(Date.now() - t).toBeLessThan(20_000);
  });

  test("Valkey ready on the third try: starts the slot", () => {
    const b = box({ "sessions.json": sessions([dead("a")]), "after.json": sessions([slot("a")]), "sessions.fail": "" });
    // the fake CLI recovers after two failed reads
    const cli = b.env.MCTL_BRIDGE_CLI!;
    fs.writeFileSync(cli, `#!/bin/sh\nD=${JSON.stringify(b.dir)}\necho "cli $*" >> $D/calls\nn=$(grep -c '^cli' $D/calls)\n[ "$n" -le 2 ] && exit 1\nif [ -e $D/started ]; then cat $D/after.json; else cat $D/sessions.json; fi\n`, { mode: 0o755 });
    const r = run(AUTOSTART, { ...b.env, MCTL_BRIDGE_AUTOSTART_SLOTS: "a=/work/a" });
    expect(r.code).toBe(0);
    expect(b.calls()).toContain("slot.sh start a /work/a");
  });

  test("a malformed sessions reply is exit 2 and starts nothing", () => {
    const b = box({ "sessions.json": sessions([dead("a"), { slot: "b" }]) });
    const r = run(AUTOSTART, b.env);
    expect(r.code).toBe(2);
    expect(b.calls()).toEqual([]);
  });

  test("no slot configured, or a bad entry: exit 2", () => {
    const b = box({ "sessions.json": sessions([slot("a")]) });
    expect(run(AUTOSTART, { ...b.env, MCTL_BRIDGE_AUTOSTART_SLOTS: "" }).code).toBe(2);
    expect(run(AUTOSTART, { ...b.env, MCTL_BRIDGE_AUTOSTART_SLOTS: "a" }).code).toBe(2);
    expect(run(AUTOSTART, { ...b.env, MCTL_BRIDGE_AUTOSTART_SLOTS: "A=/x" }).code).toBe(2);
  });

  test("the log is written, bounded and holds no secrets", () => {
    const b = box({ "sessions.json": sessions([slot("a"), slot("b")]) });
    const logFile = path.join(b.dir, "logs", "autostart.log");
    fs.mkdirSync(path.dirname(logFile), { recursive: true });
    fs.writeFileSync(logFile, "x".repeat(5000));
    run(AUTOSTART, { ...b.env, MCTL_BRIDGE_AUTOSTART_LOG_MAX: "1000", MCTL_BRIDGE_VALKEY_PASSWORD_FILE: "/never/printed", MCTL_BRIDGE_VALKEY_URL: "redis://u:pw-in-url@h/0" });
    expect(fs.existsSync(logFile + ".1")).toBe(true);
    const log = b.log();
    expect(log.length).toBeLessThan(1000);
    expect(log).toContain("slot a live");
    expect(log).not.toContain("pw-in-url");
    expect(log).not.toContain("/work/a");
  });

  test("a second run while one is active does nothing", () => {
    const b = box({ "sessions.json": sessions([dead("a")]) });
    const lock = path.join(b.env.MCTL_BRIDGE_HOME!, "run", "slot-autostart.lock");
    fs.mkdirSync(lock, { recursive: true });
    fs.writeFileSync(path.join(lock, "pid"), String(process.pid)); // this test process is alive
    const r = run(AUTOSTART, b.env);
    expect(r.code).toBe(1);
    expect(r.out).toContain("another run is active");
    expect(b.calls()).toEqual([]);
  });
});

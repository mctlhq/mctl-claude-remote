// Offline reference-model tests for the research spike mctl-claude-remote#194.
// Everything here is a mock: no store, network, client or account.

import { describe, expect, test } from "bun:test";
import fs from "node:fs";
import path from "node:path";

import { DEFAULTS, Ledger, MockDirectory, MockHost, MockProducer, Router, SimulatedCrash, envelopeFor } from "./spike194/model.ts";
import type { HostKind } from "./spike194/model.ts";

// eslint-disable-next-line @typescript-eslint/no-explicit-any
type J = any;

const FIX: J = JSON.parse(fs.readFileSync(path.join(import.meta.dir, "fixtures", "spike194", "scenarios.json"), "utf8"));
const AT = "2026-12-06T00:00:00Z";

function world(consumer = "u1", hostKind: HostKind = "claude_code") {
  const w = structuredClone(FIX.world);
  const dir = new MockDirectory();
  for (const p of w.principals) dir.principals.set(p.id, p);
  for (const i of w.items) dir.items.set(i.id, i);
  dir.bindings.push(...w.bindings);
  const host = new MockHost();
  host.sessions.push(...w.sessions);
  const producer = new MockProducer(dir);
  const ledger = new Ledger();
  const router = () => new Router({ ...DEFAULTS, principal: consumer, hostKind }, dir, host, ledger);
  return { dir, host, producer, ledger, router, consumer, hostKind };
}

function run(s: J) {
  const w = world(s.consumer, s.hostKind);
  let router = w.router();
  let now = 0;
  const deliver = (raw: string) => router.ingest(raw, now);
  const binding = (id: string) => w.dir.bindings.find((b) => b.id === id)!;
  for (const [op, a, b, c, d] of s.steps as J[][]) {
    switch (op) {
      case "accept": w.producer.accept(a, b); break;
      case "publish": deliver(w.producer.publish(a)); break;
      case "change": w.producer.accept(a, b); deliver(w.producer.publish(a)); break;
      case "forge": deliver(envelopeFor(a, b, c, AT)); break;
      case "smuggle": deliver(envelopeFor(a, b, 2, AT, { session_id: "mock-session-one" })); break;
      case "pump": router.pump(now); break;
      case "pumpCrash": expect(() => router.pump(now)).toThrow(SimulatedCrash); break;
      case "restart": router = w.router(); router.recover(now); break;
      case "ack": router.ack(a, b, c, now); break;
      case "advance": now += a; break;
      case "online": w.host.sessions[0]!.online = a; break;
      case "busy": w.host.sessions[0]!.busy = a; break;
      case "rotate": Object.assign(w.host.sessions[0]!, { externalId: a, epoch: 2 }); break;
      case "cloneSession": w.host.sessions.push({ ...w.host.sessions[0]! }); break;
      case "script": w.host.script.push(a); break;
      case "timeouts": w.dir.timeouts = a; break;
      case "revoke": binding(a).revoked = true; break;
      case "expireBinding": binding(a).expiresAt = now; break;
      case "unprefer": binding(a).preferred = false; break;
      case "bind": w.dir.bindings.push({ id: a, workItemId: b, owner: c, hostKind: w.hostKind, externalId: d, preferred: true, expiresAt: 10_000_000, revoked: false }); break;
      case "revokeToken": w.dir.principals.get(a)!.tokenValid = false; break;
      case "expectSends": expect(w.host.sent.length).toBe(a); break;
      default: throw new Error(`unknown step ${op}`);
    }
  }
  return w;
}

describe("spike #194 scenarios", () => {
  for (const s of FIX.scenarios as J[]) {
    test(s.name, () => {
      const w = run(s);
      expect(w.host.sent.length).toBe(s.sends);
      for (const [id, [state, reason]] of Object.entries(s.events) as J[]) {
        const rec = w.ledger.records.get(`${w.consumer}|${w.hostKind}|${id}`)!;
        expect([id, rec.state, rec.reason]).toEqual([id, state, reason]);
      }
      const trail = w.ledger.audit.map((a) => `${a.stage}:${a.reason}`);
      for (const line of s.audit ?? []) expect(trail).toContain(line);
      // At most one write per event, in every scenario.
      const ids = w.host.sent.map((x) => x.eventId);
      expect(new Set(ids).size).toBe(ids.length);
    });
  }

  test("the fixture set is not silently empty or shortened", () => {
    expect(FIX.scenarios.length).toBe(31);
  });
});

describe("spike #194 properties", () => {
  const start = (w: ReturnType<typeof world>) => {
    w.producer.accept("e1", "wi_alpha");
    const raw = w.producer.publish("e1");
    return { raw, key: "u1|claude_code|e1" };
  };

  test("two workers that both planned the same event get one attempt", () => {
    const w = world();
    const one = w.router();
    const two = w.router();
    const { raw, key } = start(w);
    one.ingest(raw, 0);
    two.ingest(raw, 0);
    const a = one.evaluate(key, 0)!;
    const b = two.evaluate(key, 0)!;
    expect([one.commit(a, 0), two.commit(b, 0)]).toEqual([true, false]);
    one.dispatch(a, 0);
    two.dispatch(b, 0);
    expect(w.host.sent.length).toBe(1);
  });

  test("a worker whose commit failed cannot write, even before the winner does", () => {
    const w = world();
    const one = w.router();
    const two = w.router();
    const { raw, key } = start(w);
    one.ingest(raw, 0);
    const a = one.evaluate(key, 0)!;
    const b = two.evaluate(key, 0)!;
    expect([one.commit(a, 0), two.commit(b, 0)]).toEqual([true, false]);
    two.dispatch(b, 0);
    expect(w.host.sent.length).toBe(0);
    one.dispatch(a, 0);
    expect(w.host.sent.length).toBe(1);
  });

  test("a foreign session that appears between reserve and write gets nothing", () => {
    const w = world();
    const r = w.router();
    const { raw, key } = start(w);
    r.ingest(raw, 0);
    const plan = r.evaluate(key, 0)!;
    expect(r.commit(plan, 0)).toBe(true);
    const own = w.host.sessions[0]!;
    own.online = false;
    w.host.sessions.push({ ...own, owner: "u2", online: true });
    r.dispatch(plan, 0);
    expect(w.ledger.records.get(key)!.reason).toBe("foreign_session");
    expect(w.host.sent.length).toBe(0);
  });

  test("a second own session that appears between reserve and write is ambiguous", () => {
    const w = world();
    const r = w.router();
    const { raw, key } = start(w);
    r.ingest(raw, 0);
    const plan = r.evaluate(key, 0)!;
    expect(r.commit(plan, 0)).toBe(true);
    w.host.sessions.push({ ...w.host.sessions[0]! });
    r.dispatch(plan, 0);
    expect(w.ledger.records.get(key)!.reason).toBe("ambiguous_destination");
    expect(w.host.sent.length).toBe(0);
  });

  test("another principal's session with the same id does not share the in-flight slot or the budget", () => {
    const w = world();
    const one = w.router();
    const theirs = new MockHost();
    theirs.sessions.push({ ...w.host.sessions[0]!, owner: "u2" });
    const two = new Router({ ...DEFAULTS, principal: "u2", hostKind: "claude_code" }, w.dir, theirs, w.ledger);
    w.dir.bindings.push({ ...w.dir.bindings[0]!, id: "sb_u2", owner: "u2" });
    const { raw } = start(w);
    one.ingest(raw, 0);
    two.ingest(raw, 0);
    const a = one.evaluate("u1|claude_code|e1", 0)!;
    expect(one.commit(a, 0)).toBe(true);
    const b = two.evaluate("u2|claude_code|e1", 0)!;
    expect(two.commit(b, 0)).toBe(true);
    one.dispatch(a, 0);
    two.dispatch(b, 0);
    expect([w.host.sent.length, theirs.sent.length]).toEqual([1, 1]);
    expect(two.ack("e1", b.externalId, b.epoch, 0)).toBe(true);
    expect(one.ack("e1", a.externalId, a.epoch, 0)).toBe(true);
  });

  test("tick and recover leave records of another principal or host kind alone", () => {
    const w = world();
    const r = w.router();
    const { raw, key } = start(w);
    r.ingest(raw, 0);
    r.pump(0);
    expect(w.ledger.records.get(key)!.state).toBe("delivered");
    const other = { ...w.ledger.records.get(key)!, key: "u2|claude_code|x1", eventId: "x1" };
    const attempting = { ...other, key: "u1|codex_app_server|x2", eventId: "x2", state: "attempting" as const };
    w.ledger.records.set(other.key, other);
    w.ledger.records.set(attempting.key, attempting);
    const before = w.ledger.audit.length;
    r.tick(DEFAULTS.ackTimeoutMs);
    r.recover(DEFAULTS.ackTimeoutMs);
    expect(w.ledger.records.get(key)!.reason).toBe("ack_timeout");
    expect([other.state, attempting.state]).toEqual(["delivered", "attempting"]);
    expect(w.ledger.audit.slice(before).map((a) => a.eventId)).toEqual(["e1"]);
  });

  test("a revoke between planning and reserving stops the attempt", () => {
    const w = world();
    const r = w.router();
    const { raw, key } = start(w);
    r.ingest(raw, 0);
    const plan = r.evaluate(key, 0)!;
    w.dir.bindings[0]!.revoked = true;
    expect(r.commit(plan, 0)).toBe(false);
    expect(w.ledger.records.get(key)!.reason).toBe("binding_revoked");
    expect(w.host.sent.length).toBe(0);
  });

  test("KNOWN LIMIT: a revoke after the reserve does not stop the write", () => {
    const w = world();
    const r = w.router();
    const { raw, key } = start(w);
    r.ingest(raw, 0);
    const plan = r.evaluate(key, 0)!;
    expect(r.commit(plan, 0)).toBe(true);
    w.dir.bindings[0]!.revoked = true;
    r.dispatch(plan, 0);
    expect(w.host.sent.length).toBe(1);
  });

  test("a session that changes epoch between reserve and write gets nothing", () => {
    const w = world();
    const r = w.router();
    const { raw, key } = start(w);
    r.ingest(raw, 0);
    const plan = r.evaluate(key, 0)!;
    r.commit(plan, 0);
    w.host.sessions[0]!.epoch = 2;
    r.dispatch(plan, 0);
    expect(w.ledger.records.get(key)!.reason).toBe("session_gone_before_write");
    expect(w.host.sent.length).toBe(0);
  });

  test("a session that causes a new change on every turn is stopped by the budget", () => {
    const w = world();
    const r = w.router();
    let n = 1;
    const change = () => {
      const id = `loop-${n++}`;
      w.producer.accept(id, "wi_alpha");
      r.ingest(w.producer.publish(id), 0);
    };
    w.host.onWrite = (sent) => {
      r.ack(sent.eventId, sent.externalId, sent.epoch, 0);
      change();
    };
    change();
    for (let i = 0; i < 20; i++) r.pump(0);
    expect(w.host.sent.length).toBe(DEFAULTS.budget);
    expect([...w.ledger.records.values()].filter((x) => x.reason === "loop_budget").length).toBe(1);
    expect([...w.ledger.records.values()].filter((x) => x.state === "waiting").length).toBe(0);
  });

  test("separate stages with one stable correlation id", () => {
    const w = run(FIX.scenarios[0]);
    expect(w.producer.trail.map((t) => t.stage)).toEqual(["accepted", "published"]);
    expect(w.ledger.audit.map((a) => a.stage)).toEqual(["received", "attempting", "delivered", "acknowledged"]);
    expect(new Set(w.ledger.audit.map((a) => a.correlationId))).toEqual(new Set(["corr:wi_alpha:2"]));
  });

  test("no bound session id reaches the audit trail or the delivered text, in any scenario", () => {
    for (const s of FIX.scenarios as J[]) {
      const w = run(s);
      expect(JSON.stringify(w.ledger.audit)).not.toContain("mock-session");
      for (const sent of w.host.sent) expect(sent.text).not.toContain("mock-session");
    }
  });

  test("the model has no I/O: its only import is the existing envelope parser", () => {
    const src = fs.readFileSync(path.join(import.meta.dir, "spike194", "model.ts"), "utf8");
    const imports = [...src.matchAll(/^import .* from "([^"]+)";$/gm)].map((m) => m[1]);
    expect(imports).toEqual(["../../../mctl-events/src/envelope.ts"]);
    for (const banned of [/Date\.now/, /\bfetch\(/, /process\./, /\bBun\./, /setTimeout/, /import\(/]) expect(banned.test(src)).toBe(false);
  });
});

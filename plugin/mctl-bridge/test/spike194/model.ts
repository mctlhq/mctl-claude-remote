// Reference model for the research spike mctl-claude-remote#194: a synthetic
// `workitem.test.updated` event delivered to one explicitly selected MOCK client
// adapter. Design and limits: docs/workitem-conversation-events-194.md.
//
// This is not an implementation. It lives under test/ so ops/install.sh never
// ships it, it does no I/O, has no clock of its own and talks to no client.
// `MockDirectory` stands in for mctl-api and follows the binding contract
// PROPOSED in mctl-api#1234, which is neither accepted nor implemented: every
// behaviour that rests on it is an assumption.

import { InvalidEnvelope, parse } from "../../../mctl-events/src/envelope.ts";

export const EVENT_TYPE = "workitem.test.updated";
export const EVENT_SOURCE = "mctl-api";
export const SUBJECT_KIND = "workitem.test";
const SUBJECT_KEYS = ["kind", "state_version", "work_item_id"];
const WORK_ITEM_ID = /^wi_[A-Za-z0-9-]{1,64}$/;
const STATE_VERSION = /^[1-9]\d{0,14}$/;

export type HostKind = "claude_code" | "claude_ai" | "codex_cli" | "codex_app_server" | "chatgpt_web" | "openai_api";
/** Hosts for which a native wake path has been seen in this repository. Everything else is notify-only. */
export const ADAPTER_HOSTS: ReadonlySet<HostKind> = new Set<HostKind>(["claude_code", "codex_app_server"]);

export type Role = "viewer" | "developer";
export interface Principal { id: string; tenants: Record<string, Role>; tokenValid: boolean }
export interface Item { id: string; tenant: string; owner: string; visibility: "private" | "tenant"; stateVersion: number }
export interface Binding {
  id: string; workItemId: string; owner: string; hostKind: HostKind; externalId: string;
  preferred: boolean; expiresAt: number; revoked: boolean;
}

export type Resolve =
  | { kind: "timeout" } | { kind: "unauthenticated" } | { kind: "not_found" }
  | { kind: "unbound"; reason: "none" | "expired" | "revoked" | "no_preferred" }
  | { kind: "bound"; bindingId: string; externalId: string };

export type StateRead = { kind: "timeout" } | { kind: "unauthenticated" } | { kind: "not_found" } | { kind: "ok"; stateVersion: number };

/** Mock of the mctl-api reads the consumer needs, always as one principal (there is no service-side resolve). */
export class MockDirectory {
  readonly principals = new Map<string, Principal>();
  readonly items = new Map<string, Item>();
  readonly bindings: Binding[] = [];
  /** The next N reads time out. */
  timeouts = 0;

  private see(principalId: string, itemId: string): "unauthenticated" | "not_found" | Item {
    const p = this.principals.get(principalId);
    if (!p || !p.tokenValid) return "unauthenticated";
    const item = this.items.get(itemId);
    if (!item || p.tenants[item.tenant] === undefined) return "not_found";
    if (item.visibility === "private" && item.owner !== principalId) return "not_found";
    return item;
  }

  state(principalId: string, itemId: string): StateRead {
    if (this.timeouts > 0) { this.timeouts--; return { kind: "timeout" }; }
    const item = this.see(principalId, itemId);
    if (typeof item === "string") return { kind: item };
    return { kind: "ok", stateVersion: item.stateVersion };
  }

  resolve(principalId: string, itemId: string, hostKind: HostKind, now: number): Resolve {
    if (this.timeouts > 0) { this.timeouts--; return { kind: "timeout" }; }
    const item = this.see(principalId, itemId);
    if (typeof item === "string") return { kind: item };
    const own = this.bindings.filter((b) => b.workItemId === itemId && b.owner === principalId && b.hostKind === hostKind);
    const live = own.filter((b) => !b.revoked);
    const preferred = live.find((b) => b.preferred);
    if (preferred) {
      // No substitution: an expired preferred binding does not fall back to another one.
      if (preferred.expiresAt <= now) return { kind: "unbound", reason: "expired" };
      return { kind: "bound", bindingId: preferred.id, externalId: preferred.externalId };
    }
    if (live.length > 0) return { kind: "unbound", reason: "no_preferred" };
    return { kind: "unbound", reason: own.length > 0 ? "revoked" : "none" };
  }
}

/** Mock of the source side: `accept` commits a change and its outbox row, `publish` appends it to the stream. */
export class MockProducer {
  private readonly outbox = new Map<string, string>();
  readonly stream: string[] = [];
  readonly trail: { stage: "accepted" | "published"; eventId: string }[] = [];
  private readonly dir: MockDirectory;

  constructor(dir: MockDirectory) {
    this.dir = dir;
  }

  accept(eventId: string, workItemId: string, occurredAt = "2026-12-06T00:00:00Z"): void {
    const item = this.dir.items.get(workItemId);
    if (!item) throw new Error("unknown item");
    item.stateVersion++;
    this.outbox.set(eventId, envelopeFor(eventId, workItemId, item.stateVersion, occurredAt));
    this.trail.push({ stage: "accepted", eventId });
  }

  /** Calling it again for the same id models an outbox retry: a second stream entry. */
  publish(eventId: string): string {
    const raw = this.outbox.get(eventId);
    if (raw === undefined) throw new Error("not accepted");
    this.stream.push(raw);
    this.trail.push({ stage: "published", eventId });
    return raw;
  }
}

export function envelopeFor(eventId: string, workItemId: string, stateVersion: number, occurredAt: string, extra: Record<string, string> = {}): string {
  return JSON.stringify({
    specversion: "mctl.events/v1",
    id: eventId,
    type: EVENT_TYPE,
    source: EVENT_SOURCE,
    occurred_at: occurredAt,
    correlation_id: `corr:${workItemId}:${stateVersion}`,
    subject: { kind: SUBJECT_KIND, work_item_id: workItemId, state_version: String(stateVersion), ...extra },
  });
}

export interface Session { hostKind: HostKind; externalId: string; owner: string; online: boolean; busy: boolean; epoch: number }
export type SendScript = "written" | "not_sent" | "timeout" | "crash_before_write" | "crash_after_write";
export interface Sent { externalId: string; epoch: number; eventId: string; text: string }

export class SimulatedCrash extends Error {}

/** The mock client host: the sessions the owner's own machine can observe, and what was written to them. */
export class MockHost {
  readonly sessions: Session[] = [];
  readonly sent: Sent[] = [];
  readonly script: SendScript[] = [];
  onWrite: (s: Sent) => void = () => undefined;

  find(hostKind: HostKind, externalId: string): Session[] {
    return this.sessions.filter((s) => s.hostKind === hostKind && s.externalId === externalId);
  }

  send(session: Session, eventId: string, text: string): "written" | "not_sent" | "timeout" {
    const how = this.script.shift() ?? "written";
    if (how === "crash_before_write") throw new SimulatedCrash(how);
    if (how === "not_sent") return how;
    // A timeout is ambiguous on purpose: here the write did happen.
    const sent = { externalId: session.externalId, epoch: session.epoch, eventId, text };
    this.sent.push(sent);
    if (how === "crash_after_write") throw new SimulatedCrash(how);
    this.onWrite(sent);
    return how;
  }
}

export type State =
  | "waiting" | "attempting" | "delivered" | "acknowledged"
  | "delivery_unknown" | "refused" | "expired" | "notify_only";

export interface Rec {
  key: string; eventId: string; correlationId: string; workItemId: string; version: number;
  receivedAt: number; state: State; reason: string; lookups: number; nextAt: number;
  sessionKey?: string; epoch?: number; attemptedAt?: number;
}

/** No session id, URL, title or text: identifiers of ours only. */
export interface Audit {
  t: number; stage: string; principal: string; hostKind: HostKind;
  eventId: string; correlationId: string; workItemId: string; bindingId: string; reason: string;
}

/** Stands for durable state: it survives a router restart. A real one needs one atomic reserve (an FCALL). */
export class Ledger {
  readonly records = new Map<string, Rec>();
  readonly watermark = new Map<string, number>();
  readonly inflight = new Map<string, string>();
  readonly attempts = new Map<string, number[]>();
  readonly audit: Audit[] = [];
}

export interface Config {
  principal: string;
  /** Exactly one selected adapter. There is no "any host" and no fallback. */
  hostKind: HostKind;
  pendingTtlMs: number;
  maxLookups: number;
  backoffMs: number;
  ackTimeoutMs: number;
  /** Loop guard: attempts allowed per session inside one window. */
  budget: number;
  budgetWindowMs: number;
}

export const DEFAULTS: Omit<Config, "principal" | "hostKind"> = {
  pendingTtlMs: 600_000, maxLookups: 3, backoffMs: 1000, ackTimeoutMs: 120_000, budget: 4, budgetWindowMs: 3_600_000,
};

export interface Plan { key: string; bindingId: string; externalId: string; epoch: number }

/** The owner-side consumer. It acts only with the owner's own authority and only on sessions its host can see. */
export class Router {
  readonly cfg: Config;
  private readonly dir: MockDirectory;
  private readonly host: MockHost;
  readonly ledger: Ledger;
  /**
   * Reservations this instance made and has not used yet. A plan whose commit
   * failed, or one reserved by another worker on the same ledger, is not here,
   * so dispatch cannot act on it whatever order the calls come in.
   */
  private readonly reserved = new Set<string>();

  constructor(cfg: Config, dir: MockDirectory, host: MockHost, ledger: Ledger) {
    if (!cfg.principal || !cfg.hostKind) throw new Error("one principal and one host kind are required");
    this.cfg = cfg;
    this.dir = dir;
    this.host = host;
    this.ledger = ledger;
  }

  /** The ledger can be shared: only records under this principal and host kind are ours to act on. */
  private mine(rec: Rec): boolean {
    return rec.key.startsWith(`${this.cfg.principal}|${this.cfg.hostKind}|`);
  }

  private sessionKey(externalId: string): string {
    return `${this.cfg.principal}|${this.cfg.hostKind}|${externalId}`;
  }

  private note(rec: Rec, stage: string, now: number, reason = "", bindingId = ""): void {
    this.ledger.audit.push({
      t: now, stage, principal: this.cfg.principal, hostKind: this.cfg.hostKind,
      eventId: rec.eventId, correlationId: rec.correlationId, workItemId: rec.workItemId, bindingId, reason,
    });
  }

  private settle(rec: Rec, state: State, reason: string, now: number): void {
    rec.state = state;
    rec.reason = reason;
    if (rec.sessionKey && this.ledger.inflight.get(rec.sessionKey) === rec.key) this.ledger.inflight.delete(rec.sessionKey);
    this.note(rec, state, now, reason);
  }

  private defer(rec: Rec, reason: string, now: number): null {
    if (rec.reason !== reason) this.note(rec, "waiting", now, reason);
    rec.reason = reason;
    rec.nextAt = now + this.cfg.backoffMs;
    return null;
  }

  /** A read that did not answer: bounded, and never mistaken for a "no". */
  private retryLookup(rec: Rec, reason: string, now: number): null {
    rec.lookups++;
    if (rec.lookups >= this.cfg.maxLookups) {
      this.settle(rec, "expired", `lookup_exhausted:${reason}`, now);
      return null;
    }
    return this.defer(rec, reason, now);
  }

  ingest(raw: string, now: number): Rec | null {
    let env;
    try {
      env = parse(raw);
      if (env.type !== EVENT_TYPE || env.source !== EVENT_SOURCE) throw new InvalidEnvelope("not the synthetic event");
      // Closed subject: a producer cannot name a user, a session, a destination or an action.
      if (Object.keys(env.subject).sort().join() !== SUBJECT_KEYS.join() || env.subject.kind !== SUBJECT_KIND) {
        throw new InvalidEnvelope("subject is not the closed reference set");
      }
      if (!WORK_ITEM_ID.test(env.subject.work_item_id!) || !STATE_VERSION.test(env.subject.state_version!)) {
        throw new InvalidEnvelope("bad reference");
      }
    } catch (err) {
      if (!(err instanceof InvalidEnvelope)) throw err;
      this.note({ eventId: "", correlationId: "", workItemId: "" } as Rec, "rejected", now, "invalid_event");
      return null;
    }
    const key = `${this.cfg.principal}|${this.cfg.hostKind}|${env.id}`;
    const version = Number(env.subject.state_version);
    const existing = this.ledger.records.get(key);
    if (existing) {
      const same = existing.version === version && existing.workItemId === env.subject.work_item_id;
      this.note(existing, "deduped", now, same ? "replayed" : "event_id_conflict");
      return existing;
    }
    const rec: Rec = {
      key, eventId: env.id, correlationId: env.correlation_id, workItemId: env.subject.work_item_id!, version,
      receivedAt: now, state: "waiting", reason: "", lookups: 0, nextAt: now,
    };
    this.ledger.records.set(key, rec);
    this.note(rec, "received", now);
    return rec;
  }

  /** Read-only apart from settling or deferring: everything is rechecked from the sources on every call. */
  evaluate(key: string, now: number): Plan | null {
    const rec = this.ledger.records.get(key);
    if (!rec || rec.state !== "waiting") return null;
    if (now - rec.receivedAt >= this.cfg.pendingTtlMs) {
      this.settle(rec, "expired", `pending_ttl:${rec.reason || "unprocessed"}`, now);
      return null;
    }
    if (now < rec.nextAt) return null;

    const current = this.dir.state(this.cfg.principal, rec.workItemId);
    if (current.kind === "timeout") return this.retryLookup(rec, "state_timeout", now);
    if (current.kind !== "ok") {
      this.settle(rec, "refused", current.kind === "not_found" ? "not_visible" : current.kind, now);
      return null;
    }
    if (rec.version < current.stateVersion) { this.settle(rec, "refused", "stale", now); return null; }
    // The event is ahead of what we can read: a lagging read, or a forged version.
    if (rec.version > current.stateVersion) return this.retryLookup(rec, "state_behind", now);

    if (!ADAPTER_HOSTS.has(this.cfg.hostKind)) { this.settle(rec, "notify_only", "host_without_adapter", now); return null; }

    const r = this.dir.resolve(this.cfg.principal, rec.workItemId, this.cfg.hostKind, now);
    if (r.kind === "timeout") return this.retryLookup(rec, "resolve_timeout", now);
    if (r.kind === "unbound") { this.settle(rec, "refused", `binding_${r.reason}`, now); return null; }
    if (r.kind !== "bound") { this.settle(rec, "refused", r.kind === "not_found" ? "not_visible" : r.kind, now); return null; }

    // The bound id is only a claim (assurance `asserted`). It must name a session this host itself observes.
    const matches = this.host.find(this.cfg.hostKind, r.externalId);
    if (matches.some((s) => s.owner !== this.cfg.principal)) { this.settle(rec, "refused", "foreign_session", now); return null; }
    const live = matches.filter((s) => s.online);
    if (live.length > 1) { this.settle(rec, "refused", "ambiguous_destination", now); return null; }
    const session = live[0];
    if (!session) return this.defer(rec, "offline", now);
    if (session.busy) return this.defer(rec, "busy", now);
    return { key, bindingId: r.bindingId, externalId: r.externalId, epoch: session.epoch };
  }

  /** Recheck, then reserve: the single step that grants the one attempt. */
  commit(plan: Plan, now: number): boolean {
    const rec = this.ledger.records.get(plan.key);
    if (!rec || rec.state !== "waiting") return false;
    rec.nextAt = now;
    const fresh = this.evaluate(plan.key, now);
    if (!fresh) return false;
    if (fresh.bindingId !== plan.bindingId || fresh.externalId !== plan.externalId || fresh.epoch !== plan.epoch) {
      this.defer(rec, "destination_changed", now);
      return false;
    }
    const mark = `${this.cfg.principal}|${this.cfg.hostKind}|${rec.workItemId}`;
    if (rec.version <= (this.ledger.watermark.get(mark) ?? 0)) {
      this.settle(rec, "refused", "version_already_attempted", now);
      return false;
    }
    // Keyed by principal too: the ledger can be shared, and another principal's
    // session may carry the same external id on its own host.
    const sessionKey = this.sessionKey(fresh.externalId);
    if (this.ledger.inflight.has(sessionKey)) { this.defer(rec, "session_inflight", now); return false; }
    const recent = (this.ledger.attempts.get(sessionKey) ?? []).filter((t) => now - t < this.cfg.budgetWindowMs);
    if (recent.length >= this.cfg.budget) { this.settle(rec, "refused", "loop_budget", now); return false; }

    this.ledger.watermark.set(mark, rec.version);
    this.ledger.inflight.set(sessionKey, rec.key);
    this.ledger.attempts.set(sessionKey, [...recent, now]);
    Object.assign(rec, { state: "attempting", reason: "", sessionKey, epoch: fresh.epoch, attemptedAt: now });
    this.reserved.add(rec.key);
    this.note(rec, "attempting", now, "", fresh.bindingId);
    return true;
  }

  /** The one write. Whatever happens here, it is never repeated. */
  dispatch(plan: Plan, now: number): void {
    const rec = this.ledger.records.get(plan.key);
    if (!this.reserved.delete(plan.key)) return;
    if (!rec || rec.state !== "attempting") return;
    // The same checks as evaluate: between the reserve and this write the
    // session can change hands, or a second one can appear under the same id.
    const matches = this.host.find(this.cfg.hostKind, plan.externalId);
    if (matches.some((s) => s.owner !== this.cfg.principal)) { this.settle(rec, "refused", "foreign_session", now); return; }
    const live = matches.filter((s) => s.online);
    if (live.length > 1) { this.settle(rec, "refused", "ambiguous_destination", now); return; }
    const session = live.find((s) => s.epoch === plan.epoch);
    if (!session) { this.settle(rec, "refused", "session_gone_before_write", now); return; }
    // busy is not rechecked here on purpose. It only paces evaluate; the one
    // reserved attempt is never deferred, because a deferred reservation would
    // have to be released, and a released one could be taken twice. A session
    // that turned busy gets the reference and reads it on its next turn.
    const text = [
      `[mock event ${EVENT_TYPE} ${rec.eventId}] work item ${rec.workItemId}, state_version ${rec.version}.`,
      "Reference only: read the current state through your own authorized tools. It approves nothing.",
    ].join("\n");
    const out = this.host.send(session, rec.eventId, text);
    // The session may have acknowledged during the write.
    if ((rec.state as State) !== "attempting") return;
    if (out === "written") {
      rec.state = "delivered";
      this.note(rec, "delivered", now);
    } else if (out === "not_sent") this.settle(rec, "refused", "adapter_refused", now);
    else this.settle(rec, "delivery_unknown", "send_timeout", now);
  }

  pump(now: number): void {
    this.tick(now);
    for (const rec of [...this.ledger.records.values()]) {
      if (!this.mine(rec)) continue;
      const plan = this.evaluate(rec.key, now);
      if (plan && this.commit(plan, now)) this.dispatch(plan, now);
    }
  }

  /** Only the session that got the write, in the same epoch, can acknowledge it. */
  ack(eventId: string, externalId: string, epoch: number, now: number): boolean {
    const rec = this.ledger.records.get(`${this.cfg.principal}|${this.cfg.hostKind}|${eventId}`);
    if (!rec) return false;
    const mine = rec.sessionKey === this.sessionKey(externalId) && rec.epoch === epoch;
    if (!mine || (rec.state !== "delivered" && rec.state !== "attempting")) {
      this.note(rec, "late_ack", now, mine ? `state_${rec.state}` : "not_addressee");
      return false;
    }
    this.settle(rec, "acknowledged", "", now);
    return true;
  }

  tick(now: number): void {
    for (const rec of this.ledger.records.values()) {
      if (this.mine(rec) && rec.state === "delivered" && now - rec.attemptedAt! >= this.cfg.ackTimeoutMs) {
        this.settle(rec, "delivery_unknown", "ack_timeout", now);
      }
    }
  }

  /** After a restart an intent without an outcome is unknown. It is never sent again. */
  recover(now: number): void {
    for (const rec of this.ledger.records.values()) {
      if (this.mine(rec) && rec.state === "attempting") this.settle(rec, "delivery_unknown", "crash_after_intent", now);
    }
  }
}

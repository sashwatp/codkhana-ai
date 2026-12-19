// Ties everything together: applies state transitions, runs phases, opens and answers gates, posts comments.
import { EventEmitter } from "node:events";
import { DEFAULTS } from "./config.ts";
import type { Store, SessionView } from "./db.ts";
import type { GitHub, Issue } from "./github.ts";
import type { Workspace } from "./workspace.ts";
import { transition, RUNNING, type Effect, type MachineEvent, type RunKind } from "./stateMachine.ts";
import { runPhase, type GateAnswer, type QueryFn } from "./runner.ts";
import { buildPrompt, parsePlan, systemPrompt } from "./prompts.ts";
import { buildComment } from "./comments.ts";
import { MARKER } from "./config.ts";
import type { Command } from "./commands.ts";

export type Source = "dashboard" | "github";
export interface HumanResult { ok: boolean; error?: string }

interface Deps { store: Store; gh: GitHub; ws: Workspace; dashboardUrl: string; queryFn?: QueryFn }

export class Orchestrator {
  readonly bus = new EventEmitter();
  private runs = new Map<string, AbortController>();
  private gates = new Map<string, (a: GateAnswer) => void>();
  private active = 0;
  private waiters: (() => void)[] = [];

  constructor(private d: Deps) { this.bus.setMaxListeners(0); }

  // ---- plumbing -----------------------------------------------------------
  private emitSession(id: string) {
    const s = this.d.store.getSession(id);
    this.bus.emit("update", s ? { kind: "session", session: s } : { kind: "deleted", id });
  }
  private log(id: string, type: string, data: unknown) {
    const event = this.d.store.addEvent(id, type, data);
    this.bus.emit("update", { kind: "event", event });
  }
  private async acquire(signal: AbortSignal) {
    const cap = () => Math.max(1, this.d.store.getSetting("concurrency", DEFAULTS.concurrency));
    while (this.active >= cap()) {
      await new Promise<void>((r) => this.waiters.push(r));
      if (signal.aborted) throw new Error("aborted");
    }
    this.active++;
  }
  private release() { this.active--; this.waiters.shift()?.(); }

  // ---- lifecycle ----------------------------------------------------------
  /** On boot: anything that was mid-run when the server stopped can't still be running. */
  recover() {
    for (const s of this.d.store.listSessions()) {
      this.d.store.clearGate(s.id);
      if (RUNNING.includes(s.phase)) {
        this.d.store.updateSession(s.id, { waiting: null });
        this.dispatch(s.id, { type: "interrupt" });
      } else if (s.phase === "queued") {
        this.dispatch(s.id, { type: "start" });
      }
    }
  }

  async createSession(repo: string, issue: Issue): Promise<SessionView> {
    const existing = this.d.store.findSession(repo, issue.number);
    if (existing) return existing;
    // Comments already on the issue are context for the plan, not commands.
    const comments = await this.d.gh.listComments(repo, issue.number).catch(() => []);
    const s = this.d.store.createSession({
      repo, issue_number: issue.number, issue_title: issue.title, issue_url: issue.url, issue_body: issue.body, issue_author: issue.author,
      last_comment_id: comments.reduce((m, c) => Math.max(m, c.id), 0),
    });
    const context = comments.filter((c) => !c.body.startsWith(MARKER)).map((c) => `@${c.author}: ${c.body}`).join("\n\n");
    this.log(s.id, "phase", { phase: "queued", note: `Issue #${issue.number} picked up` });
    this.emitSession(s.id);
    this.dispatch(s.id, { type: "start" }, context);
    return this.d.store.getSession(s.id)!;
  }

  async deleteSession(id: string) {
    const s = this.d.store.getSession(id);
    if (!s) return;
    this.abortRun(id);
    await this.d.ws.remove(s.repo, s.worktree).catch(() => {});
    this.d.store.deleteSession(id);
    this.emitSession(id);
  }

  /** Applies one event to a session. Returns false if the event isn't valid right now. */
  dispatch(id: string, event: MachineEvent, context = ""): boolean {
    const s = this.d.store.getSession(id);
    if (!s) return false;
    const t = transition({ phase: s.phase, prevPhase: s.prev_phase, needsDesign: !!s.needs_design }, event);
    if (!t) return false;
    this.d.store.updateSession(id, {
      phase: t.phase, prev_phase: t.prevPhase, waiting: null,
      ...(event.type === "fail" ? { error: event.error } : t.phase !== "failed" ? { error: null } : {}),
    });
    this.d.store.clearGate(id);
    this.log(id, "phase", { phase: t.phase, from: s.phase, ...(event.type === "fail" ? { error: event.error } : {}) });
    this.emitSession(id);
    for (const e of t.effects) this.effect(id, e, context);
    return true;
  }

  private effect(id: string, e: Effect, context: string) {
    if (e.type === "abort") this.abortRun(id);
    else if (e.type === "comment") void this.comment(id, e.kind);
    else void this.run(id, e.kind, e.text, context);
  }

  private abortRun(id: string) {
    this.runs.get(id)?.abort();
    this.runs.delete(id);
    this.gates.get(id)?.({ allow: false, message: "The session was stopped." });
    this.gates.delete(id);
  }

  private async comment(id: string, kind: Parameters<typeof buildComment>[0], extra: { questions?: any[] } = {}) {
    const s = this.d.store.getSession(id);
    if (!s) return;
    try {
      const body = buildComment(kind, s, this.d.dashboardUrl, { ...extra, cloneDir: this.d.ws.cloneDir(s.repo) });
      await this.d.gh.postComment(s.repo, s.issue_number, body);
      this.log(id, "comment", { kind });
    } catch (err: any) {
      this.log(id, "error", { message: `Could not comment on the issue: ${err.message}` });
    }
  }

  // ---- running a phase ----------------------------------------------------
  private async run(id: string, kind: RunKind, text: string | undefined, context: string) {
    const abort = new AbortController();
    this.runs.get(id)?.abort();
    this.runs.set(id, abort);
    const mine = () => this.runs.get(id) === abort;
    let held = false;
    try {
      if (this.active >= this.d.store.getSetting("concurrency", DEFAULTS.concurrency)) this.log(id, "note", { text: "Waiting for a free slot…" });
      await this.acquire(abort.signal);
      held = true;
      if (abort.signal.aborted) return;

      let s = this.d.store.getSession(id)!;
      if (!s.worktree) {
        this.log(id, "note", { text: `Preparing a worktree for ${s.repo}…` });
        const w = await this.d.ws.prepare(s.repo, s.issue_number, s.issue_title);
        s = this.d.store.updateSession(id, { worktree: w.worktree, branch: w.branch, base_ref: w.baseRef });
        this.emitSession(id);
      }
      const phase = s.phase;
      const { prompt, mode } = buildPrompt(kind, s, text, context);
      const { result, costUsd } = await runPhase({
        mode, cwd: s.worktree!, prompt, systemAppend: systemPrompt(), resume: s.claude_session_id, abort,
        onEvent: (type, data) => { if (mine()) this.log(id, type, data); },
        onSessionId: (sid) => { if (mine() && sid !== this.d.store.getSession(id)?.claude_session_id) this.d.store.updateSession(id, { claude_session_id: sid }); },
        ask: (gateKind, payload) => this.openGate(id, gateKind, payload),
      }, this.d.queryFn);
      if (!mine() || abort.signal.aborted) return;

      const cost = (this.d.store.getSession(id)?.cost_usd ?? 0) + costUsd;
      if (phase === "planning") {
        const p = parsePlan(result);
        this.d.store.updateSession(id, { plan: p.plan, needs_design: p.needsDesign ? 1 : 0, design_reason: p.reason, cost_usd: cost });
      } else if (phase === "designing") {
        this.d.store.updateSession(id, { design: result, cost_usd: cost });
      } else {
        this.d.store.updateSession(id, { summary: result, cost_usd: cost });
      }
      this.runs.delete(id);
      this.dispatch(id, { type: "run_done" });
    } catch (err: any) {
      if (!mine() || abort.signal.aborted) return; // stopped or superseded: the stop already recorded the state
      this.runs.delete(id);
      this.dispatch(id, { type: "fail", error: String(err?.message ?? err) });
    } finally {
      if (held) this.release();
    }
  }

  private openGate(id: string, kind: "question" | "permission", payload: any): Promise<GateAnswer> {
    this.d.store.setGate(id, { kind, payload });
    this.d.store.updateSession(id, { waiting: kind });
    this.log(id, kind, payload);
    this.emitSession(id);
    if (kind === "question") void this.comment(id, "question", { questions: payload.questions });
    return new Promise<GateAnswer>((resolve) => this.gates.set(id, resolve));
  }

  private closeGate(id: string, answer: GateAnswer): boolean {
    const resolve = this.gates.get(id);
    if (!resolve) return false;
    this.gates.delete(id);
    this.d.store.clearGate(id);
    this.d.store.updateSession(id, { waiting: null });
    this.emitSession(id);
    resolve(answer);
    return true;
  }

  // ---- human input (dashboard or GitHub comment) --------------------------
  /** `answers` is the structured form the dashboard sends for a question; GitHub sends plain text. */
  human(id: string, cmd: Command, source: Source, opts: { answers?: Record<string, string>; design?: boolean; author?: string } = {}): HumanResult {
    const s = this.d.store.getSession(id);
    if (!s) return { ok: false, error: "No such session." };
    const record = (action: string, text?: string) => this.log(id, "human", { action, text, source, author: opts.author });
    const bad = (error: string): HumanResult => ({ ok: false, error });

    if (cmd.type === "stop") {
      record("stop");
      return this.dispatch(id, { type: "stop" }) ? { ok: true } : bad("This session is not running.");
    }

    if (s.waiting === "question" && s.gate) {
      let answers = opts.answers;
      if (!answers) {
        if (cmd.type !== "text" || !cmd.text) return bad("The agent is waiting for an answer in plain words.");
        answers = Object.fromEntries((s.gate.payload.questions ?? []).map((q: any) => [q.question, cmd.text]));
      }
      record("answer", Object.values(answers).join(" · "));
      return this.closeGate(id, { answers }) ? { ok: true } : bad("That question is no longer open.");
    }
    if (s.waiting === "permission") {
      const allow = cmd.type === "approve";
      const message = cmd.type === "deny" || cmd.type === "text" ? cmd.text : undefined;
      record(allow ? "allow" : "deny", message);
      return this.closeGate(id, { allow, message }) ? { ok: true } : bad("That request is no longer open.");
    }

    if (s.phase === "plan_review" || s.phase === "design_review") {
      if (cmd.type === "approve" || cmd.type === "design") {
        const design = s.phase === "plan_review" ? (cmd.type === "design" ? true : opts.design) : undefined;
        record(design ? "approve, with tech design" : "approve");
        return this.dispatch(id, { type: "approve", design }) ? { ok: true } : bad("Could not approve.");
      }
      if (cmd.type === "text" && cmd.text) {
        record("revise", cmd.text);
        return this.dispatch(id, { type: "revise", text: cmd.text }) ? { ok: true } : bad("Could not request changes.");
      }
      return bad("Say what to change, or approve.");
    }

    if (s.phase === "complete" && cmd.type === "text" && cmd.text) {
      if (source === "github") return bad("Follow-up messages on a finished session come from the dashboard.");
      record("message", cmd.text);
      return this.dispatch(id, { type: "message", text: cmd.text }) ? { ok: true } : bad("Could not send.");
    }
    return bad("This session isn't waiting for input right now.");
  }

  resume(id: string): HumanResult {
    this.log(id, "human", { action: "resume", source: "dashboard" });
    return this.dispatch(id, { type: "resume" }) ? { ok: true } : { ok: false, error: "Nothing to resume." };
  }
}

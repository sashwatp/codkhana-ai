// Pure session lifecycle: (state, event) -> next state + side effects to perform.

export type Phase =
  | "queued" | "planning" | "plan_review" | "designing" | "design_review"
  | "implementing" | "complete" | "failed" | "stopped" | "interrupted";

export type RunKind = "plan" | "revise_plan" | "design" | "revise_design" | "implement" | "chat" | "resume";
export type CommentKind = "started" | "plan" | "design" | "complete" | "stopped" | "failed";

export type MachineEvent =
  | { type: "start" }
  | { type: "run_done" }
  | { type: "approve"; design?: boolean }
  | { type: "revise"; text: string }
  | { type: "message"; text: string }
  | { type: "stop" }
  | { type: "fail"; error: string }
  | { type: "interrupt" }
  | { type: "resume" }
  /** A human answered a question or permission request whose run is gone (the server restarted meanwhile). */
  | { type: "answer"; text: string };

export type Effect =
  | { type: "run"; kind: RunKind; text?: string }
  | { type: "comment"; kind: CommentKind }
  | { type: "abort" };

export interface MachineState {
  phase: Phase;
  prevPhase: Phase | null;
  needsDesign: boolean;
}

export interface Transition {
  phase: Phase;
  prevPhase: Phase | null;
  effects: Effect[];
}

export const RUNNING: Phase[] = ["planning", "designing", "implementing"];
export const REVIEW: Phase[] = ["plan_review", "design_review"];
const HALTED: Phase[] = ["failed", "stopped", "interrupted"];

const to = (phase: Phase, effects: Effect[] = [], prevPhase: Phase | null = null): Transition => ({ phase, prevPhase, effects });

/** Returns null when the event is not valid in the current phase. */
export function transition(s: MachineState, e: MachineEvent): Transition | null {
  const { phase } = s;

  if (e.type === "stop") {
    if (HALTED.includes(phase) || phase === "complete") return null;
    return to("stopped", [{ type: "abort" }, { type: "comment", kind: "stopped" }], phase);
  }
  if (e.type === "fail") {
    if (!RUNNING.includes(phase) && phase !== "queued") return null;
    return to("failed", [{ type: "comment", kind: "failed" }], phase);
  }
  if (e.type === "interrupt") {
    if (!RUNNING.includes(phase)) return null;
    return to("interrupted", [], phase);
  }
  if (e.type === "resume") {
    if (!HALTED.includes(phase) || !s.prevPhase) return null;
    const back = s.prevPhase;
    if (back === "queued") return to("planning", [{ type: "run", kind: "plan" }]);
    if (RUNNING.includes(back)) return to(back, [{ type: "run", kind: "resume" }]);
    return to(back); // was waiting for review: just go back to waiting
  }

  if (e.type === "answer") {
    if (!RUNNING.includes(phase)) return null;
    return to(phase, [{ type: "run", kind: "resume", text: e.text }]);
  }

  switch (phase) {
    case "queued":
      if (e.type === "start") return to("planning", [{ type: "comment", kind: "started" }, { type: "run", kind: "plan" }]);
      return null;
    case "planning":
      if (e.type === "run_done") return to("plan_review", [{ type: "comment", kind: "plan" }]);
      return null;
    case "plan_review":
      if (e.type === "approve") {
        const design = e.design ?? s.needsDesign;
        return design
          ? to("designing", [{ type: "run", kind: "design" }])
          : to("implementing", [{ type: "run", kind: "implement" }]);
      }
      if (e.type === "revise") return to("planning", [{ type: "run", kind: "revise_plan", text: e.text }]);
      return null;
    case "designing":
      if (e.type === "run_done") return to("design_review", [{ type: "comment", kind: "design" }]);
      return null;
    case "design_review":
      if (e.type === "approve") return to("implementing", [{ type: "run", kind: "implement" }]);
      if (e.type === "revise") return to("designing", [{ type: "run", kind: "revise_design", text: e.text }]);
      return null;
    case "implementing":
      if (e.type === "run_done") return to("complete", [{ type: "comment", kind: "complete" }]);
      return null;
    case "complete":
      if (e.type === "message") return to("implementing", [{ type: "run", kind: "chat", text: e.text }]);
      return null;
    default:
      return null;
  }
}

export type Status = "needs_you" | "working" | "queued" | "complete" | "failed" | "stopped" | "interrupted";

/** What the dashboard shows. `waiting` is set while the agent is blocked on a question or permission. */
export function statusOf(phase: Phase, waiting: string | null): Status {
  if (REVIEW.includes(phase)) return "needs_you";
  if (RUNNING.includes(phase)) return waiting ? "needs_you" : "working";
  return phase as Status;
}

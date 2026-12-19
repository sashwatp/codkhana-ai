import { readFileSync } from "node:fs";
import { join } from "node:path";
import type { Session } from "./db.ts";
import type { Phase, RunKind } from "./stateMachine.ts";
import type { Mode } from "./policy.ts";

const DIR = join(import.meta.dirname, "..", "prompts");
const load = (name: string) => readFileSync(join(DIR, `${name}.md`), "utf8"); // read each time so edits apply without a restart
const fill = (tpl: string, vars: Record<string, string | number>) =>
  tpl.replace(/\{\{(\w+)\}\}/g, (_, k) => String(vars[k] ?? ""));

export const systemPrompt = () => load("system");

const PLAN_TAIL = ", ending with the NEEDS_TECH_DESIGN line";

export function buildPrompt(kind: RunKind, s: Session, text = "", comments = ""): { prompt: string; mode: Mode } {
  switch (kind) {
    case "plan":
      return {
        mode: "readonly",
        prompt: fill(load("plan"), {
          repo: s.repo, number: s.issue_number, title: s.issue_title, author: s.issue_author, url: s.issue_url,
          body: s.issue_body || "(empty)", comments: comments || "(none)",
        }),
      };
    case "revise_plan":
      return { mode: "readonly", prompt: fill(load("revise"), { doc: "plan", feedback: text, tail: PLAN_TAIL }) };
    case "design":
      return { mode: "readonly", prompt: fill(load("design"), { note: text ? `, adding: "${text}"` : "" }) };
    case "revise_design":
      return { mode: "readonly", prompt: fill(load("revise"), { doc: "tech design", feedback: text, tail: "" }) };
    case "implement":
      return { mode: "write", prompt: fill(load("implement"), { approved: s.design ? "the plan and tech design" : "the plan", number: s.issue_number }) };
    case "chat":
      return { mode: "write", prompt: text };
    case "resume": {
      const phase: Phase = s.phase;
      const mode: Mode = phase === "implementing" ? "write" : "readonly";
      if (!s.claude_session_id) {
        // Nothing to resume: the phase never really started, so start it properly.
        return buildPrompt(phase === "planning" ? "plan" : phase === "designing" ? "design" : "implement", s, text, comments);
      }
      return { mode, prompt: fill(load("resume"), { phase: phase === "planning" ? "plan" : phase === "designing" ? "tech design" : "implement" }) };
    }
  }
}

/** Splits the plan document from its trailing NEEDS_TECH_DESIGN verdict. */
export function parsePlan(result: string): { plan: string; needsDesign: boolean; reason: string } {
  const re = /^[`*\s]*NEEDS_TECH_DESIGN:\s*(yes|no)\b[\s—–:-]*(.*?)[`*\s]*$/im;
  const m = re.exec(result);
  if (!m) return { plan: result.trim(), needsDesign: false, reason: "The agent gave no verdict." };
  return { plan: result.replace(m[0], "").trim(), needsDesign: m[1].toLowerCase() === "yes", reason: m[2].trim() };
}

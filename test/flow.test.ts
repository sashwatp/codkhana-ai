// Drives the real orchestrator, store and poller with a fake agent, fake GitHub and fake workspace.
import { beforeEach, describe, expect, it } from "vitest";
import { Store } from "../server/db.ts";
import { Orchestrator } from "../server/orchestrator.ts";
import { Poller } from "../server/poller.ts";
import type { GitHub, IssueComment } from "../server/github.ts";
import type { QueryFn } from "../server/runner.ts";
import { MARKER } from "../server/config.ts";

const until = async (cond: () => boolean, what = "condition") => {
  for (let i = 0; i < 400; i++) { if (cond()) return; await new Promise((r) => setTimeout(r, 5)); }
  throw new Error(`Timed out waiting for ${what}`);
};

function setup(agent?: (prompt: string, options: any) => Promise<string> | string) {
  const store = new Store(":memory:");
  const issues = [{ number: 7, title: "Crash on save", body: "It crashes", url: "https://github.com/o/r/issues/7", author: "me" }];
  const comments: IssueComment[] = [];
  const posted: string[] = [];
  let nextId = 100;
  const gh: GitHub = {
    login: async () => "me",
    listIssues: async () => issues,
    getIssue: async () => issues[0],
    listComments: async () => comments,
    postComment: async (_r, _n, body) => { posted.push(body); comments.push({ id: nextId++, author: "me", body }); return nextId; },
  };
  const say = (author: string, body: string) => comments.push({ id: nextId++, author, body });
  const prompts: { prompt: string; options: any }[] = [];
  const queryFn: QueryFn = async function* ({ prompt, options }) {
    prompts.push({ prompt, options });
    yield { type: "system", subtype: "init", session_id: "claude-1" };
    const result = agent ? await agent(prompt, options)
      : prompt.includes("Phase: Plan") ? "## Summary\nFix it.\n\nNEEDS_TECH_DESIGN: no — small"
      : prompt.includes("Changes requested") ? "## Summary\nFix it better.\n\nNEEDS_TECH_DESIGN: yes — now bigger"
      : prompt.includes("Phase: Tech design") ? "## Overview\nDesign."
      : "## What changed\nDone.";
    if (options.abortController.signal.aborted) throw new Error("aborted");
    yield { type: "assistant", message: { content: [{ type: "text", text: result }] }, session_id: "claude-1" };
    yield { type: "result", subtype: "success", result, total_cost_usd: 0.01, session_id: "claude-1" };
  };
  const ws: any = {
    prepare: async () => ({ worktree: "/tmp/wt", branch: "factory/issue-7-crash-on-save", baseRef: "origin/main" }),
    remove: async () => {}, cloneDir: () => "/tmp/clone",
  };
  const orch = new Orchestrator({ store, gh, ws, dashboardUrl: "http://localhost:4317", queryFn });
  const poller = new Poller(store, gh, orch);
  const session = () => store.listSessions()[0];
  return { store, orch, poller, posted, prompts, say, session, issues };
}

describe("issue to implementation", () => {
  let t: ReturnType<typeof setup>;
  beforeEach(() => { t = setup(); });

  it("creates one session per labelled issue and stops at plan approval", async () => {
    t.store.addRepo("o/r", "factory");
    await t.poller.tick();
    await t.poller.tick(); // a second poll must not create a duplicate
    expect(t.store.listSessions()).toHaveLength(1);
    await until(() => t.session().phase === "plan_review", "plan review");
    const s = t.session();
    expect(s.status).toBe("needs_you");
    expect(s.plan).toBe("## Summary\nFix it.");
    expect(s.needs_design).toBe(0);
    expect(s.claude_session_id).toBe("claude-1");
    expect(t.prompts[0].prompt).toContain("It crashes");
    expect(t.prompts[0].options.permissionMode).toBe("default"); // read-only phase
    expect(t.posted.some((b) => b.includes("Plan ready for review"))).toBe(true);
  });

  it("goes plan, revise from GitHub, design, implement, complete", async () => {
    t.store.addRepo("o/r", "factory");
    await t.poller.tick();
    await until(() => t.session().phase === "plan_review");

    t.say("me", "/revise make it better");
    await t.poller.tick();
    await until(() => t.session().phase === "plan_review" && t.session().plan!.includes("better"), "revised plan");
    expect(t.session().needs_design).toBe(1);
    expect(t.prompts[1].options.resume).toBe("claude-1"); // same conversation

    t.say("me", "/approve");
    await t.poller.tick();
    await until(() => t.session().phase === "design_review", "design review");
    expect(t.session().design).toContain("Design.");

    expect(t.orch.human(t.session().id, { type: "approve" }, "dashboard").ok).toBe(true);
    await until(() => t.session().phase === "complete", "complete");
    const s = t.session();
    expect(s.status).toBe("complete");
    expect(s.summary).toContain("Done.");
    expect(t.prompts.at(-1)!.options.permissionMode).toBe("acceptEdits");
    expect(s.cost_usd).toBeCloseTo(0.04);
    expect(t.posted.at(-1)).toContain("Implementation complete");
    const actions = t.store.listEvents(s.id).filter((e) => e.type === "human").map((e) => `${e.data.source}:${e.data.action}`);
    expect(actions).toEqual(["github:revise", "github:approve", "dashboard:approve"]);
  });

  it("ignores comments from people who are not allowed, and its own comments", async () => {
    t.store.addRepo("o/r", "factory");
    await t.poller.tick();
    await until(() => t.session().phase === "plan_review");
    t.say("stranger", "/approve");
    t.say("me", `${MARKER}\n/approve`);
    await t.poller.tick();
    expect(t.session().phase).toBe("plan_review");
    // …and an ignored comment is not replayed once that person is allowed later
    t.store.setSetting("allowedLogins", ["me", "stranger"]);
    await t.poller.tick();
    expect(t.session().phase).toBe("plan_review");
    t.say("Stranger", "/approve");
    await t.poller.tick();
    await until(() => t.session().phase === "complete");
  });

  it("does not treat comments that predate the session as commands", async () => {
    t.say("me", "/approve");
    t.store.addRepo("o/r", "factory");
    await t.poller.tick();
    await until(() => t.session().phase === "plan_review");
    await t.poller.tick();
    expect(t.session().phase).toBe("plan_review");
    expect(t.prompts[0].prompt).toContain("@me: /approve"); // but the agent sees them as context
  });

  it("accepts follow-up chat after completion, from the dashboard only", async () => {
    await t.orch.createSession("o/r", t.issues[0]);
    await until(() => t.session().phase === "plan_review");
    t.orch.human(t.session().id, { type: "approve" }, "dashboard");
    await until(() => t.session().phase === "complete");
    expect(t.orch.human(t.session().id, { type: "text", text: "rename it" }, "github").ok).toBe(false);
    expect(t.orch.human(t.session().id, { type: "text", text: "rename it" }, "dashboard").ok).toBe(true);
    await until(() => t.session().phase === "complete" && t.prompts.at(-1)!.prompt === "rename it");
  });
});

describe("blocking on the human mid-run", () => {
  it("pauses on a question and continues with the answer", async () => {
    let got: any;
    const t = setup(async (prompt, options) => {
      if (!prompt.includes("Phase: Plan")) return "Done.";
      const r = await options.canUseTool("AskUserQuestion", { questions: [{ question: "Which db?", options: [{ label: "sqlite" }, { label: "postgres" }] }] });
      got = r.updatedInput.answers;
      return "plan\nNEEDS_TECH_DESIGN: no — x";
    });
    await t.orch.createSession("o/r", t.issues[0]);
    await until(() => t.session().waiting === "question", "question gate");
    expect(t.session().status).toBe("needs_you");
    expect(t.session().gate!.payload.questions[0].question).toBe("Which db?");
    await until(() => t.posted.some((b) => b.includes("needs an answer")));

    t.say("me", "sqlite please");
    await t.poller.tick();
    await until(() => t.session().phase === "plan_review");
    expect(got).toEqual({ "Which db?": "sqlite please" });
    expect(t.session().waiting).toBeNull();
  });

  it("asks before a risky command and honours a refusal; blocks pushes outright", async () => {
    const outcomes: any[] = [];
    const t = setup(async (prompt, options) => {
      if (prompt.includes("Phase: Plan")) return "plan\nNEEDS_TECH_DESIGN: no — x";
      outcomes.push(await options.canUseTool("Bash", { command: "git push origin HEAD" }));
      outcomes.push(await options.canUseTool("Bash", { command: "sudo make install" }));
      return "Done.";
    });
    await t.orch.createSession("o/r", t.issues[0]);
    await until(() => t.session().phase === "plan_review");
    t.orch.human(t.session().id, { type: "approve" }, "dashboard");
    await until(() => t.session().waiting === "permission", "permission gate");
    expect(outcomes[0].behavior).toBe("deny"); // the push never reached the human
    expect(t.session().gate!.payload.summary).toBe("sudo make install");
    t.orch.human(t.session().id, { type: "deny", text: "no sudo" }, "dashboard");
    await until(() => t.session().phase === "complete");
    expect(outcomes[1]).toEqual({ behavior: "deny", message: "no sudo" });
  });
});

describe("stopping, failing and restarting", () => {
  it("stops a running session and resumes it in the same phase", async () => {
    let release!: () => void;
    let calls = 0;
    const t = setup(async () => {
      if (++calls === 1) await new Promise<void>((r) => (release = r));
      return "plan\nNEEDS_TECH_DESIGN: no — x";
    });
    await t.orch.createSession("o/r", t.issues[0]);
    await until(() => !!release, "agent started");
    expect(t.orch.human(t.session().id, { type: "stop" }, "dashboard").ok).toBe(true);
    expect(t.session()).toMatchObject({ phase: "stopped", prev_phase: "planning" });
    release(); // the old run finishing late must not change anything
    await new Promise((r) => setTimeout(r, 30));
    expect(t.session().phase).toBe("stopped");

    expect(t.orch.resume(t.session().id).ok).toBe(true);
    await until(() => t.session().phase === "plan_review");
    expect(t.prompts.at(-1)!.prompt).toContain("interrupted");
  });

  it("records a failure with its message and can retry", async () => {
    let fail = true;
    const t = setup(async () => { if (fail) throw new Error("rate limited"); return "plan\nNEEDS_TECH_DESIGN: no — x"; });
    await t.orch.createSession("o/r", t.issues[0]);
    await until(() => t.session().phase === "failed");
    expect(t.session().error).toContain("rate limited");
    fail = false;
    t.orch.resume(t.session().id);
    await until(() => t.session().phase === "plan_review");
    expect(t.session().error).toBeNull();
  });

  it("marks mid-run sessions as interrupted after a restart", async () => {
    const t = setup();
    const s = t.store.createSession({ repo: "o/r", issue_number: 1, issue_title: "x", issue_url: "u", issue_body: "", issue_author: "me" });
    t.store.updateSession(s.id, { phase: "implementing", waiting: "question", claude_session_id: "c", worktree: "/tmp/wt" });
    t.store.setGate(s.id, { kind: "question", payload: {} });
    t.orch.recover();
    expect(t.store.getSession(s.id)).toMatchObject({ phase: "interrupted", prev_phase: "implementing", waiting: null, gate: null, status: "interrupted" });
  });

  it("runs no more sessions at once than the limit", async () => {
    let live = 0, peak = 0;
    const t = setup(async () => { live++; peak = Math.max(peak, live); await new Promise((r) => setTimeout(r, 20)); live--; return "plan\nNEEDS_TECH_DESIGN: no — x"; });
    t.store.setSetting("concurrency", 2);
    for (let n = 1; n <= 5; n++) await t.orch.createSession("o/r", { ...t.issues[0], number: n });
    await until(() => t.store.listSessions().every((s) => s.phase === "plan_review"), "all planned");
    expect(peak).toBe(2);
  });
});

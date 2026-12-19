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

function setup(agent?: (prompt: string, options: any) => Promise<string> | string, store = new Store(":memory:")) {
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
    remove: async () => {}, cloneDir: () => "/tmp/clone", artifactsDir: () => "/tmp/artifacts/issue-7",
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

describe("publishing artifacts", () => {
  const page = "/tmp/artifacts/issue-7/mock.html";
  const tool = "mcp__claude-artifacts__publish_files";
  const publish = { title: "Mock", files: [{ as: "index.html", path: page }] };

  it("is off unless the owner turns it on", async () => {
    let outcome: any;
    const t = setup(async (_p, options) => { outcome = await options.canUseTool(tool, publish); return "plan\nNEEDS_TECH_DESIGN: no — x"; });
    await t.orch.createSession("o/r", t.issues[0]);
    await until(() => t.session().phase === "plan_review");
    const { options } = t.prompts[0];
    expect(outcome.behavior).toBe("deny");
    expect(options.env).toBeUndefined();
    expect(options.disallowedTools).toEqual(["Write", "Edit", "NotebookEdit"]);
    expect(options.systemPrompt.append).not.toContain("/tmp/artifacts");
  });

  it("gives sessions the artifact tool and a mock folder once turned on", async () => {
    const outcomes: any[] = [];
    const t = setup(async (_p, options) => {
      outcomes.push(await options.canUseTool("Write", { file_path: page, content: "<html>" }));
      outcomes.push(await options.canUseTool("Write", { file_path: "/tmp/wt/src/a.ts", content: "x" }));
      outcomes.push(await options.canUseTool(tool, publish));
      return "plan\nNEEDS_TECH_DESIGN: no — x";
    });
    t.store.setSetting("artifacts", true);
    await t.orch.createSession("o/r", t.issues[0]);
    await until(() => t.session().phase === "plan_review");
    const { options } = t.prompts[0];
    expect(outcomes.map((o) => o.behavior)).toEqual(["allow", "deny", "allow"]); // mock file yes, repo file no, publish yes
    expect(options.env.CLAUDE_CODE_ARTIFACT).toBe("1");
    expect(options.additionalDirectories).toEqual(["/tmp/artifacts/issue-7"]);
    expect(options.disallowedTools).toEqual(["NotebookEdit"]);
    expect(options.permissionMode).toBe("default");
    expect(options.systemPrompt.append).toContain("/tmp/artifacts/issue-7");
  });
});

describe("policy applies to every tool call, not only the ones Claude Code asks about", () => {
  const verdicts = async (artifacts: boolean) => {
    const seen: Record<string, string> = {};
    const t = setup(async (_p, options) => {
      const hook = options.hooks.PreToolUse[0].hooks[0];
      const ask = async (name: string, tool_name: string, tool_input: any) => { seen[name] = (await hook({ tool_name, tool_input })).hookSpecificOutput?.permissionDecision ?? "pass"; };
      await ask("read", "Read", { file_path: "/tmp/wt/a.ts" });
      await ask("bash", "Bash", { command: "npm install" });
      await ask("list", "Artifact", { action: "list" });
      await ask("publish", "Artifact", { file_path: "/tmp/artifacts/issue-7/mock.html" });
      await ask("question", "AskUserQuestion", { questions: [] });
      return "plan\nNEEDS_TECH_DESIGN: no — x";
    });
    t.store.setSetting("artifacts", artifacts);
    await t.orch.createSession("o/r", t.issues[0]);
    await until(() => t.session().phase === "plan_review");
    return { seen, denied: t.store.listEvents(t.session().id).filter((e) => e.type === "denied").map((e) => e.data.tool) };
  };

  it("refuses outright what policy forbids, and sends what needs a human to the permission check", async () => {
    const on = await verdicts(true);
    expect(on.seen).toEqual({ read: "pass", bash: "deny", list: "ask", publish: "pass", question: "pass" });
    expect(on.denied).toEqual(["Bash"]); // refusals show in the activity feed
    const off = await verdicts(false);
    expect(off.seen).toMatchObject({ list: "deny", publish: "deny" });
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

  it("resumes mid-run sessions by itself after a restart", async () => {
    const t = setup();
    const s = t.store.createSession({ repo: "o/r", issue_number: 1, issue_title: "x", issue_url: "u", issue_body: "", issue_author: "me" });
    t.store.updateSession(s.id, { phase: "implementing", claude_session_id: "c", worktree: "/tmp/wt" });
    const old = t.store.createSession({ repo: "o/r", issue_number: 2, issue_title: "y", issue_url: "u", issue_body: "", issue_author: "me" });
    t.store.updateSession(old.id, { phase: "interrupted", prev_phase: "planning", claude_session_id: "d", worktree: "/tmp/wt" });
    t.orch.recover();
    await until(() => t.store.getSession(s.id)!.phase === "complete" && t.store.getSession(old.id)!.phase === "plan_review", "both resumed");
    const run = t.prompts.find((p) => p.options.resume === "c")!;
    expect(run.prompt).toContain("interrupted");
    expect(run.options.permissionMode).toBe("acceptEdits");
    const phases = t.store.listEvents(s.id).filter((e) => e.type === "phase").map((e) => e.data.phase);
    expect(phases).toEqual(["interrupted", "implementing", "complete"]); // the restart stays visible in the activity log
  });

  it("leaves stopped and failed sessions alone after a restart", () => {
    const t = setup();
    const s = t.store.createSession({ repo: "o/r", issue_number: 1, issue_title: "x", issue_url: "u", issue_body: "", issue_author: "me" });
    t.store.updateSession(s.id, { phase: "stopped", prev_phase: "implementing" });
    t.orch.recover();
    expect(t.store.getSession(s.id)!.phase).toBe("stopped");
    expect(t.prompts).toHaveLength(0);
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

describe("questions that outlive the server", () => {
  const ask = (q: string) => ({ questions: [{ question: q, options: [{ label: "sqlite" }, { label: "postgres" }] }] });

  it("keeps a pending question across a shutdown and continues with an answer from GitHub", async () => {
    const store = new Store(":memory:");
    let signal: AbortSignal | undefined;
    const before = setup(async (prompt, options) => {
      if (prompt.includes("Phase: Plan")) return "plan\nNEEDS_TECH_DESIGN: no — x";
      signal = options.abortController.signal;
      await options.canUseTool("AskUserQuestion", ask("Which db?"));
      return "Done.";
    }, store);
    await before.orch.createSession("o/r", before.issues[0]);
    await until(() => before.session().phase === "plan_review");
    before.orch.human(before.session().id, { type: "approve" }, "dashboard");
    await until(() => before.session().waiting === "question", "question gate");
    await until(() => before.posted.some((b) => b.includes("needs an answer")));

    await before.orch.shutdown();
    expect(signal!.aborted).toBe(true); // the agent was told to stop
    expect(before.session()).toMatchObject({ phase: "implementing", waiting: "question", status: "needs_you" });
    await new Promise((r) => setTimeout(r, 20));
    expect(before.session().phase).toBe("implementing"); // the dying run changed nothing

    // A new process on the same database.
    const after = setup(undefined, store);
    after.orch.recover();
    const s = after.session();
    expect(s).toMatchObject({ phase: "implementing", waiting: "question", status: "needs_you" });
    expect(s.gate!.payload.questions[0].question).toBe("Which db?");
    expect(after.prompts).toHaveLength(0); // nothing runs until the human answers

    after.say("me", "sqlite please");
    await after.poller.tick();
    await until(() => after.session().phase === "complete", "complete");
    const run = after.prompts[0];
    expect(run.options.resume).toBe("claude-1");
    expect(run.options.permissionMode).toBe("acceptEdits");
    expect(run.prompt).toContain("Which db?");
    expect(run.prompt).toContain("sqlite please");
    expect(after.session()).toMatchObject({ waiting: null, gate: null });
  });

  it("takes the dashboard's structured answers for a question from before a restart", async () => {
    const t = setup();
    const s = t.store.createSession({ repo: "o/r", issue_number: 1, issue_title: "x", issue_url: "u", issue_body: "", issue_author: "me" });
    t.store.updateSession(s.id, { phase: "planning", waiting: "question", claude_session_id: "c", worktree: "/tmp/wt" });
    t.store.setGate(s.id, { kind: "question", payload: ask("Which db?") });
    t.orch.recover();
    expect(t.orch.human(s.id, { type: "text", text: "" }, "dashboard", { answers: { "Which db?": "postgres" } }).ok).toBe(true);
    await until(() => t.session().phase === "plan_review");
    expect(t.prompts[0].prompt).toContain("postgres");
    expect(t.prompts[0].options.permissionMode).toBe("default"); // planning stays read-only
  });

  it("lets through, once, the exact command the human allowed after a restart", async () => {
    const outcomes: any[] = [];
    const t = setup(async (_p, options) => {
      outcomes.push(await options.canUseTool("Bash", { command: "git push origin HEAD" }));
      outcomes.push(await options.canUseTool("Bash", { command: "sudo make install" }));
      outcomes.push(await options.canUseTool("Bash", { command: "sudo make install" })); // a second time: asks again
      return "Done.";
    });
    const s = t.store.createSession({ repo: "o/r", issue_number: 1, issue_title: "x", issue_url: "u", issue_body: "", issue_author: "me" });
    t.store.updateSession(s.id, { phase: "implementing", waiting: "permission", claude_session_id: "c", worktree: "/tmp/wt" });
    t.store.setGate(s.id, { kind: "permission", payload: { tool: "Bash", summary: "sudo make install", reason: "wants to run a command as administrator", input: { command: "sudo make install" } } });
    t.orch.recover();
    expect(t.session().status).toBe("needs_you");

    expect(t.orch.human(s.id, { type: "approve" }, "dashboard").ok).toBe(true);
    await until(() => outcomes.length === 2 && t.session().waiting === "permission", "asked again");
    expect(t.prompts[0].prompt).toContain("sudo make install");
    expect(outcomes[0].behavior).toBe("deny");  // an allowance never unlocks what policy forbids
    expect(outcomes[1].behavior).toBe("allow"); // the allowed command, without asking twice
    t.orch.human(s.id, { type: "deny", text: "" }, "dashboard");
    await until(() => t.session().phase === "complete");
    expect(outcomes[2].behavior).toBe("deny");
  });

  it("tells the agent when the human declined a request from before a restart", async () => {
    const t = setup();
    const s = t.store.createSession({ repo: "o/r", issue_number: 1, issue_title: "x", issue_url: "u", issue_body: "", issue_author: "me" });
    t.store.updateSession(s.id, { phase: "implementing", waiting: "permission", claude_session_id: "c", worktree: "/tmp/wt" });
    t.store.setGate(s.id, { kind: "permission", payload: { tool: "Bash", summary: "sudo make install", reason: "r", input: { command: "sudo make install" } } });
    t.orch.recover();
    t.orch.human(s.id, { type: "deny", text: "no sudo" }, "dashboard");
    await until(() => t.session().phase === "complete");
    expect(t.prompts[0].prompt).toContain("declined");
    expect(t.prompts[0].prompt).toContain("no sudo");
  });

  it("stops running agents on shutdown and picks them up again on the next start", async () => {
    const store = new Store(":memory:");
    let signal: AbortSignal | undefined;
    const before = setup(async (_p, options) => { signal = options.abortController.signal; await new Promise(() => {}); return ""; }, store);
    await before.orch.createSession("o/r", before.issues[0]);
    await until(() => !!signal, "agent started");
    await before.orch.shutdown(20);
    expect(signal!.aborted).toBe(true);
    expect(before.session().phase).toBe("planning");

    const after = setup(undefined, store);
    after.orch.recover();
    await until(() => after.session().phase === "plan_review", "plan review");
  });
});

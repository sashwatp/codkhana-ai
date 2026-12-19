# Testing

How Codkhana Factory is tested, what each layer covers, and what is not covered automatically.

## Quick reference

```sh
npm test            # all automated tests (vitest), under a second
npm run typecheck   # tsc --noEmit over server, web, test, scripts
npm run build       # the dashboard must build if web/ changed
npm run demo        # manual end-to-end with the real agent, no GitHub
```

A change is ready when `npm test` and `npm run typecheck` pass, plus `npm run build` for dashboard changes, plus a demo run for anything touching the runner, prompts, workspace or UI.

## Layers

| Layer | Where | Uses real | Replaces |
|---|---|---|---|
| Pure logic | `test/logic.test.ts` | State machine, command parser, permission policy, plan parser, comment builder | Nothing; these modules do no I/O |
| Flow | `test/flow.test.ts` | Orchestrator, runner, poller, store (in-memory SQLite) | The agent, GitHub and the workspace |
| Demo (manual) | `npm run demo` | Everything, including the Claude agent and git worktrees | GitHub only (a JSON file) |
| Live GitHub (manual) | `npm start` against a real repo | Everything | Nothing |

Automated tests never use the network, the `gh` CLI, git, or a real agent.

## Pure logic tests

`test/logic.test.ts` covers the modules that decide things:

- **State machine** – the short path (plan → approve → implement → complete); inserting a tech design when the plan asks for one or the human forces it; revisions returning to the same phase with the feedback; invalid events being rejected; stop, fail and interrupt remembering the previous phase and resume returning to it; a late answer continuing a running phase; follow-up messages after completion; the status shown on the board.
- **Commands** – each slash command, `/revise` with multi-line feedback, plain text, and near-misses such as `/approved-ish`.
- **Permission policy** – questions always reach the human; plan and design phases are read-only; pushes, pull-request commands and remote changes are always refused; ordinary work inside the worktree is allowed (including a commit message that merely contains the word "push"); sudo, piped downloads, deletes and edits outside the worktree, and MCP tools ask first.
- **Plan parsing** – the `NEEDS_TECH_DESIGN` line in its formatting variants, and the default when it is missing.
- **Comments** – every comment kind starts with the factory marker; the completion comment contains the fetch command.

Change these modules test-first: add the failing case, then the code.

## Flow tests

`test/flow.test.ts` wires the real orchestrator, runner, poller and an in-memory store to three fakes built by `setup()`:

- **Fake agent** – a `QueryFn` that yields an init message, a result chosen by which prompt it received (or by a function you pass to `setup()`), and a cost. A custom agent function receives the real `options`, so a test can call `options.canUseTool(...)` to exercise questions and permissions exactly as the SDK would.
- **Fake GitHub** – in-memory issues and comments. `say(author, body)` adds a comment as if someone posted it; `posted` records what the factory posted.
- **Fake workspace** – returns fixed worktree and branch names.

Because phases run asynchronously, tests wait with `until(() => condition)` rather than sleeping.

What they cover:

- A labelled issue creates exactly one session across repeated polls and stops at plan review, with the plan parsed, the read-only permission mode used, and the plan posted to the issue.
- The whole path with mixed sources: revise from a GitHub comment, approve from GitHub, design review, approve from the dashboard, implement, complete; the same Claude conversation is resumed each phase; cost accumulates.
- Comments from people who are not allowed, and the factory's own comments, are ignored and not replayed later.
- Comments that predate the session are context for the agent, not commands.
- Follow-up chat after completion is accepted from the dashboard and refused from GitHub.
- A question pauses the run, shows as needing you, is posted to the issue, and the answer reaches the agent.
- A push is refused without involving the human; a risky command opens a permission request and a refusal is passed back with its reason.
- Stopping a running session, a late finish of the stopped run changing nothing, and resuming in the same phase.
- A failure is recorded with its message and can be retried.
- After a restart, mid-run and previously interrupted sessions resume by themselves; stopped and failed ones are left alone.
- A pending question survives a shutdown and a new orchestrator on the same database; an answer from a GitHub comment or the dashboard's structured form continues the same conversation with the question and answer in the prompt.
- A permission request allowed after a restart lets that exact command through once, asks again the second time, and never unlocks a command policy refuses; a refusal is passed on with its reason.
- Shutdown aborts running agents without changing stored state, and the next start picks them up.
- No more runs execute at once than the configured limit.
- Publishing artifacts: off by default (tool refused, edit tools removed in read-only phases, no mention in the prompt); once on, the run gets the artifact switch, the mock folder and the prompt section, may write there but not in the repo, and may publish a new page.
- The pre-tool hook applies policy to calls Claude Code would not ask about: refusals are recorded, calls needing a human are sent to the permission check, everything else passes.

### Adding a flow test

```ts
const t = setup(async (prompt, options) => {
  // decide what the "agent" does for this prompt
  return "plan\nNEEDS_TECH_DESIGN: no — small";
});
await t.orch.createSession("o/r", t.issues[0]);
await until(() => t.session().phase === "plan_review");
t.say("me", "/approve");          // a GitHub comment
await t.poller.tick();            // the poller picks it up
```

## Demo mode: manual end-to-end

`npm run demo` runs the real server, the real agent and real git against a small throwaway repo (`demo/calc`, with its own `CLAUDE.md` describing a test and commit convention), with GitHub replaced by `<home>/github.json`. It costs a small amount of agent usage and touches nothing outside the data folder.

```sh
CODKHANA_HOME=/tmp/factory-demo npm run demo    # http://localhost:4319
```

Checklist:

1. The demo issue appears under Working, then moves to Needs you with a plan.
2. Request changes, either in the dashboard or by appending a comment to `github.json` (`{"id": <next>, "issue": 1, "author": "you", "body": "/revise …"}`) and calling `POST /api/poll`. A new plan arrives in the same session.
3. Approve. The session implements and reaches Complete.
4. In the worktree: `git log` shows a commit in the repo's style, `npm test` passes, `git status` is clean.
5. Nothing was pushed: `git remote get-url --push origin` prints `DISABLED_BY_CODKHANA_FACTORY`, and the bare remote has only `main`.
6. Restart recovery: stop the server (Ctrl-C) during a run and start it again; the session resumes by itself and the activity log shows the interruption. To check a pending question, add an issue to `<home>/github.json` whose text asks the agent to ask you something first, restart while it waits, and answer afterwards.
7. Dashboard: the board lanes, plan tabs, activity feed, follow-up form, Stop and Resume behave as expected.

Delete the data folder to reset the demo.

## Checking the dashboard

- Run the server (`npm start` after `npm run build`, or `npm run dev`) and use it in a browser.
- For scripted screenshots, the page keeps a live-update connection open, so anything that waits for the network to go idle will hang. Wait a fixed time after navigation instead.
- Writes to the API need `content-type: application/json` and a JSON body, even `{}`:
  ```sh
  curl -X POST -H 'content-type: application/json' -d '{}' localhost:4317/api/poll
  ```

## What is not covered automatically

- **The `gh` wrapper and git workspace code** (`server/github.ts`, `server/workspace.ts`) have no unit tests. The read calls were checked by hand against a public repo; the workspace is exercised by demo mode. Posting comments and cloning through `gh` are only exercised against a real repository.
- **The HTTP layer** (`server/app.ts`) has no automated tests; host, origin and content-type guards were checked with `curl`.
- **The dashboard** has no component or browser tests; it is checked by hand as above.
- **Agent behaviour** (plan quality, following a repo's process) depends on the model and the prompts and is only observable in demo or live runs.

Testing against a real GitHub repository creates public or shared state (issues, labels, comments), so do it deliberately and with the repository owner's agreement.

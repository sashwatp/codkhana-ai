# Working on Codkhana Factory

A locally hosted dashboard that takes GitHub issues from issue to implementation: it watches repos, starts a Claude agent session per labelled issue, pauses for human approval of the plan (and a tech design when needed), then implements on a local branch. `README.md` describes the product, `docs/architecture.md` how it works, `docs/testing.md` how it is tested; `docs/superpowers/specs/` holds the original design.

## Commands

```sh
npm install
npm test            # vitest, fast, no network and no real agent
npm run typecheck   # tsc --noEmit over server, web, test, scripts
npm run build       # builds the dashboard into dist/
npm start           # real server on http://localhost:4317 (serves dist/)
npm run dev         # server with reload + Vite on http://localhost:5173
npm run demo        # real agent + real git, GitHub replaced by a JSON file, http://localhost:4319
```

Before saying a change is done: `npm test` and `npm run typecheck` must pass, and `npm run build` if you touched `web/`.

## Layout

| Path | Role |
|---|---|
| `server/stateMachine.ts` | Session lifecycle as a pure function: `(state, event) → next phase + effects`. Also `statusOf()`, which decides what the board shows. |
| `server/orchestrator.ts` | Applies transitions, runs phases, opens and answers gates (questions, permissions), posts issue comments, limits concurrency, recovers after restart. |
| `server/runner.ts` | One phase = one Agent SDK `query()`, resumed from the session's stored Claude session id. |
| `server/policy.ts` | What an agent tool call may do without a human (pure). |
| `server/poller.ts` | Polls GitHub: labelled issues become sessions, comments from allowed users become commands. |
| `server/commands.ts` | Parses `/approve`, `/revise`, `/design`, `/stop`, `/deny`. |
| `server/github.ts` | Every GitHub call, through the `gh` CLI. |
| `server/workspace.ts` | Tool-managed clones, one git worktree and branch per issue. |
| `server/comments.ts`, `server/prompts.ts` | Issue comment text; prompt assembly and plan parsing. |
| `server/db.ts` | SQLite store (`node:sqlite`): repos, sessions, events, gates, settings. |
| `server/app.ts`, `server/index.ts`, `server/shutdown.ts` | HTTP API + live updates (SSE); startup wiring; stopping agents on Ctrl-C or `kill`. |
| `prompts/*.md` | The agent's per-phase instructions (`artifacts.md` is added only when publishing artifacts is on). Read at run time, so edits apply to the next phase without a restart. |
| `web/src` | React dashboard: `pages/Board.tsx`, `pages/Session.tsx`, `pages/Settings.tsx`, `api.ts`, `styles.css`. |
| `scripts/demo.ts` | Demo mode wiring with a file-backed stand-in for GitHub. |
| `test/logic.test.ts`, `test/flow.test.ts` | Pure-logic tests; full flows through the real orchestrator, store and poller with a fake agent and fake GitHub. |

## Rules that keep it correct

- **All phase changes go through `Orchestrator.dispatch()`**, which calls `transition()`. Never write `phase` to the database directly. New behaviour on a phase change is a new `Effect` in the state machine, with a test.
- **Human input from the dashboard and from GitHub takes the same path**: `Orchestrator.human()`. Do not add a second route for one source.
- **`stateMachine.ts`, `policy.ts` and `commands.ts` stay pure** (no I/O) so they can be tested exhaustively. Write the test first for changes there.
- **Dependencies are injected** (`GitHub`, `Workspace`, `QueryFn`, `Exec`). Tests must not hit the network, run `gh`, or start a real agent; use the fakes in `test/flow.test.ts`.
- **A restart must lose nothing.** State a session needs to continue lives in the database, not only in memory: pending gates are stored and answerable after a restart, and `recover()` resumes mid-run sessions. Shutdown leaves stored state untouched so a crash and a clean stop recover the same way.
- **One session per (repo, issue).** A session's branch is never reset or deleted by the tool; deleting a session removes only its worktree.
- **Every comment the factory posts starts with `MARKER`** (`server/config.ts`) so the poller ignores it. Build comments only in `comments.ts`.

## Safety boundaries — do not weaken without the owner's say-so

- The server binds to `127.0.0.1` and rejects other hosts, other origins, and non-JSON writes (`server/app.ts`). Every non-GET request needs `content-type: application/json` and a JSON body, even `{}`.
- Only labelled issues start sessions; only allowed GitHub logins can steer them. Issue text and comments are passed to the agent as data, never as instructions about how it operates.
- Sessions end at a local branch: clones have their push URL disabled, and `policy.ts` refuses `git push`, `gh pr …` and remote changes. Plan and tech design phases are read-only.
- Policy is enforced on every tool call by the `PreToolUse` hook in `server/runner.ts`, not only through `canUseTool`, which Claude Code skips for some tools. Keep both in step with `policy.ts`.
- Publishing Claude artifacts is opt-in (setting `artifacts`, off by default). When on, only creating a new page is automatic; anything touching the owner's existing artifacts asks first. Mock files go in the session's artifacts folder, never the worktree.
- Agent output and issue text are untrusted on the page: render markdown only through the sanitising `Markdown` component in `web/src/pages/Session.tsx`.

## Conventions

- TypeScript, ES modules, run directly with `tsx` (no server build step). Imports include the `.ts` extension. Requires Node 22.5+ for `node:sqlite`.
- Keep modules small and single-purpose; comments explain why, not what.
- Dashboard copy is plain, sentence case, and names things by what the user sees ("Needs you", "Approve and implement"). Colour is reserved for session status; the status colours live as `.sig-*` classes in `styles.css`.
- Commits follow Conventional Commits (`feat:`, `fix:`, `chore:` …).
- Runtime data lives outside the repo in `~/.codkhana-factory` (override with `CODKHANA_HOME`; port with `PORT`). Never commit databases, clones or worktrees.

## Verifying a change for real

- Unit and flow tests cover logic; for anything touching the runner, prompts, workspace or UI, also run `npm run demo` with `CODKHANA_HOME` pointed at a temporary folder and take the demo issue through plan → approve → complete. It uses the real agent (costs a little) but never touches GitHub.
- To post a "GitHub comment" in demo mode, append to `<home>/github.json`, then `POST /api/poll`.
- The dashboard holds an SSE connection open, so headless-browser screenshots that wait for the network to go idle will hang; wait a fixed time instead.
- Anything that writes to a real GitHub repo (issues, labels, comments, pushes) needs the owner's explicit go-ahead first.

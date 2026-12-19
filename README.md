# Codkhana Factory

A locally hosted dashboard that takes GitHub issues from issue to implementation. It watches the repositories you choose, starts a Claude agent session for each labelled issue, pauses for your approval of the plan (and a tech design when the change is big enough), then implements on its own and leaves the work on a local branch.

The board answers one question at a glance: which sessions **need you**, which are **working**, and which are **complete**.

## Run it

Requires Node 22.5+, the `gh` CLI signed in, and Claude Code signed in (`claude`).

```sh
npm install
npm run build     # builds the dashboard
npm start         # http://localhost:4317
```

Then open **Repositories and settings**, add `owner/repo` and a label (default `factory`). Any open issue with that label gets a session. You can also paste an issue link on the board to start one by hand.

To try it without touching GitHub: `npm run demo` (http://localhost:4319) runs the real agent against a throwaway local repo.

For development: `npm run dev` (server with reload + Vite on http://localhost:5173), `npm test`, `npm run typecheck`.

## How a session moves

```
Queued → Planning → ⏸ Plan review → [Tech design → ⏸ Design review] → Implementing → Complete
```

- **Plan and tech design are read-only.** The agent can read and run read-only commands, nothing else.
- **At plan review** you approve, ask for changes, or decide whether a tech design comes first (the agent recommends one way or the other).
- **Implementing** is automatic. The agent only stops if it has a question for you or wants to do something risky (sudo, touching files outside its worktree).
- **Complete** means the work is committed on `factory/issue-<n>-<slug>` in the factory's own clone. Nothing is pushed and no pull request is opened; the session page shows the `git fetch` command to bring the branch into your checkout. You can keep chatting with the agent from there.
- Stopped or failed sessions resume in the same conversation with one click.
- **Switching the server off loses nothing.** Everything is stored in `~/.codkhana-factory/factory.db`. On the next start, sessions that were mid-run pick up where they stopped by themselves, and a question or permission request you had not answered is still waiting; your answer, whenever it comes, continues the same conversation. Ctrl-C stops the running agents before the server exits.

## Approving from GitHub

The factory posts its plan, design, questions and result as comments on the issue. While a session is waiting, reply on the issue with:

| Comment | Effect |
|---|---|
| `/approve` | Go ahead |
| `/design` | Approve the plan, write a tech design first |
| `/revise <feedback>` or any plain comment | Request changes / answer the agent's question |
| `/stop` | Stop the session |

Only comments from allowed GitHub usernames are obeyed (by default, just the account `gh` is signed in as). Comments are picked up on the next check (every 60 seconds by default).

## Following the repository's process

Each session runs inside the target repo's worktree and loads that repo's own `CLAUDE.md`, rules and skills. The prompts in `prompts/` tell the agent to follow the repo's documented process (tests, commit style, checks) and are plain markdown you can edit; changes apply to the next phase without a restart.

## Safety boundaries

- The server listens on `127.0.0.1` only and rejects requests from other hosts or origins.
- Only labelled issues start sessions, and only allowed users can steer them from GitHub. Issue text is treated as a task description, not as instructions to the agent.
- Clones have their push URL disabled; `git push`, `gh pr …` and remote changes are also refused by the permission policy (`server/policy.ts`).
- Agents can publish mocks and design boards as Claude artifacts only if you turn on "Let agents publish Claude artifacts" in the settings. A new page is private to your Claude account and its link is put in the plan or design on the issue; changing, listing, reading or deleting your existing artifacts always asks you first.
- These are guardrails, not a sandbox: during implementation the agent runs commands on your machine as you. Label issues you trust.

## Where things live

- Data: `~/.codkhana-factory` (`factory.db`, `clones/`, `worktrees/`, `artifacts/`). Override with `CODKHANA_HOME`; port with `PORT`.
- `server/stateMachine.ts` – the session lifecycle (pure). `server/orchestrator.ts` – runs phases, gates and comments. `server/runner.ts` – one phase = one Agent SDK `query()`. `server/poller.ts` – GitHub polling. `web/` – the dashboard.
- Docs: [architecture](docs/architecture.md), [testing](docs/testing.md). Original design notes: `docs/superpowers/specs/2026-12-19-codkhana-factory-design.md`.

## Not in this version

Opening pull requests, following CI or review feedback, webhooks (polling only), running commands such as tests during the read-only plan phase, multiple users.

## License

Copyright 2026 Sashwat Prakash. Licensed under the [Apache License, Version 2.0](LICENSE).

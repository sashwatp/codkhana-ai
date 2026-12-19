# Architecture

Codkhana Factory is one Node process on your machine. It polls GitHub, drives Claude agent sessions through a fixed lifecycle with human approval gates, and serves a dashboard that shows which sessions need you.

For day-to-day rules when changing the code, see [AGENTS.md](../AGENTS.md). For how it is tested, see [testing.md](testing.md).

## From issue to implementation

The whole journey of one issue, showing where the human is involved:

```mermaid
sequenceDiagram
  autonumber
  actor Human
  participant GitHub
  participant Factory as Factory server
  participant Agent as Claude agent
  participant Git as Worktree and branch

  Human->>GitHub: Add the label to an issue
  Factory->>GitHub: Poll for labelled issues
  Factory->>Git: Create worktree and branch
  Factory->>Agent: Plan phase (read-only)
  Agent-->>Factory: Plan + tech design verdict
  Factory->>GitHub: Post the plan
  Note over Human,Factory: Needs you: plan review
  Human->>Factory: Approve or request changes (dashboard or issue comment)
  opt Tech design needed
    Factory->>Agent: Tech design phase (read-only)
    Agent-->>Factory: Tech design
    Factory->>GitHub: Post the design
    Note over Human,Factory: Needs you: design review
    Human->>Factory: Approve or request changes
  end
  Factory->>Agent: Implement phase
  Agent->>Git: Edit, test, commit
  opt Agent is blocked
    Agent-->>Factory: Question or risky command
    Note over Human,Factory: Needs you: answer or allow
    Human->>Factory: Answer
    Factory-->>Agent: Continue
  end
  Agent-->>Factory: Result summary
  Factory->>GitHub: Post the result and how to fetch the branch
  Note over Human,Factory: Complete: follow-up chat stays open
```

## The pieces

How the parts of the server fit together:

```mermaid
flowchart LR
  subgraph Browser
    UI[Dashboard<br/>web/src]
  end
  subgraph Server["Node process (127.0.0.1:4317)"]
    APP[HTTP API + SSE<br/>app.ts]
    ORCH[Orchestrator<br/>orchestrator.ts]
    SM[State machine<br/>stateMachine.ts]
    RUN[Runner<br/>runner.ts]
    POL[Permission policy<br/>policy.ts]
    POLL[Poller<br/>poller.ts]
    GH[GitHub wrapper<br/>github.ts]
    WS[Workspace<br/>workspace.ts]
    DB[(SQLite<br/>db.ts)]
  end
  UI <-->|REST, live updates| APP
  APP --> ORCH
  POLL -->|new issues, comments| ORCH
  ORCH --> SM
  ORCH --> RUN
  RUN --> POL
  ORCH --> WS
  ORCH --> GH
  POLL --> GH
  ORCH <--> DB
  RUN -->|query| SDK[Claude Agent SDK]
  GH -->|gh CLI| GitHub[(GitHub)]
  WS -->|git| Disk[(clones and worktrees)]
```

| Module | Responsibility |
|---|---|
| `server/stateMachine.ts` | The session lifecycle as a pure function `transition(state, event)` returning the next phase and a list of effects. `statusOf()` maps a phase to what the board shows. |
| `server/orchestrator.ts` | The only place that changes session state. Applies transitions, performs their effects (run a phase, post a comment, abort), opens and closes gates, enforces the concurrency limit, and recovers after a restart. |
| `server/runner.ts` | Runs one phase as one Agent SDK `query()` and turns the message stream into activity events. Routes every tool-permission request through the policy. |
| `server/policy.ts` | Pure decision for each agent tool call: allow, deny, ask the human, or treat as a question. |
| `server/poller.ts` | On a timer: lists labelled issues for each watched repo and creates sessions; reads new issue comments and turns them into commands. |
| `server/commands.ts` | Parses a comment or message into a command (`/approve`, `/design`, `/revise`, `/deny`, `/stop`, or plain text). |
| `server/github.ts` | Every GitHub call, made through the signed-in `gh` CLI. Defines the `GitHub` interface that tests and demo mode replace. |
| `server/workspace.ts` | One clone per repo, one git worktree and branch per issue. Disables pushing on every clone. |
| `server/prompts.ts`, `prompts/*.md` | Builds the prompt for each phase from editable markdown templates; parses the plan's tech-design verdict. |
| `server/comments.ts` | The text of every comment the factory posts on an issue. |
| `server/db.ts` | SQLite store using Node's built-in `node:sqlite`. |
| `server/app.ts`, `server/index.ts` | REST API, server-sent events, static dashboard; startup wiring. |
| `web/src` | React dashboard: board, session page, settings. |

## Session lifecycle

```mermaid
stateDiagram-v2
  [*] --> queued
  queued --> planning: start
  planning --> plan_review: run done
  plan_review --> planning: revise
  plan_review --> designing: approve (design needed or forced)
  plan_review --> implementing: approve
  designing --> design_review: run done
  design_review --> designing: revise
  design_review --> implementing: approve
  implementing --> complete: run done
  complete --> implementing: follow-up message
```

Three more phases can be entered from the ones above and all remember where they came from (`prev_phase`):

- **stopped** – a human stopped it (from any phase except complete).
- **failed** – a run threw an error (from queued or a running phase).
- **interrupted** – the server restarted while a run was in progress. Recovery resumes these on startup, so the phase is normally only visible in the activity log.

`resume` returns a session to `prev_phase`. If that was a running phase, the run restarts in the same Claude conversation; if it was a review phase, the session simply waits again.

### What the board shows

| Status | When |
|---|---|
| Needs you | Phase is `plan_review` or `design_review`, or a running phase is blocked on a gate (`waiting` is `question` or `permission`) |
| Working | `planning`, `designing` or `implementing` with no open gate |
| Queued, Complete, Failed, Stopped, Interrupted | The phase of the same name |

## How a phase runs

1. A transition produces a `run` effect with a kind: `plan`, `revise_plan`, `design`, `revise_design`, `implement`, `chat` or `resume`.
2. The orchestrator waits for a free slot (default 3 runs at once), prepares the worktree if the session has none, and builds the prompt.
3. The runner calls `query()` in the worktree with:
   - `resume` set to the session's stored Claude session id, so every phase continues one conversation;
   - `settingSources: ["project"]`, so the target repo's own `CLAUDE.md`, rules and skills apply and the operator's personal setup does not;
   - the factory's session rules (`prompts/system.md`) appended to the Claude Code system prompt;
   - a permission mode by phase: `default` with file-editing tools disallowed for plan and design, `acceptEdits` for implement.
4. Assistant text and tool calls are stored as events and pushed to the dashboard live.
5. The final result text is the phase's deliverable: the plan (with its `NEEDS_TECH_DESIGN: yes|no` line parsed off), the tech design, or the implementation summary. The orchestrator stores it and dispatches `run_done`.

### Permission policy

`policy.decide()` is applied at two points. A `PreToolUse` hook sees every tool call: it refuses what policy denies, and turns "ask the human" into a permission prompt. `canUseTool` then handles the calls that need a human (those, plus anything Claude Code would itself ask about) by opening a gate. The hook exists because Claude Code consults `canUseTool` only for calls it would ask about, and some tools, such as its Artifact tool, never get there.

| Mode | Tool call | Decision |
|---|---|---|
| any | `AskUserQuestion` | Open a question gate; the human's answer is returned to the agent |
| read-only (plan, design) | Read-style and web tools, subagents | Allow |
| read-only | Anything else that reaches the policy (non-read-only commands, edits) | Deny, with a message explaining the phase is read-only |
| write (implement, chat) | `git push`, `gh pr …`, `gh repo/release/secret/workflow/auth`, changing remotes | Deny |
| write | `sudo`, piping a download into a shell, recursive delete outside the worktree, editing files outside the worktree, MCP tools | Open a permission gate |
| write | Built-in tools that act outside the session (`RemoteTrigger`, `CronCreate`, `PushNotification`, `SavePlugin`, `SendMessage` …) | Open a permission gate |
| write | Everything else | Allow |
| any, artifacts off | Artifact tools | Deny |
| any, artifacts on | Artifact how-to; publishing a new page; writing files in the session's artifacts folder | Allow |
| any, artifacts on | Changing an existing artifact; listing, reading or deleting artifacts | Open a permission gate |

### Publishing artifacts (opt-in)

Off by default; turned on under "How the factory runs" in the dashboard (setting `artifacts`). When on, each run:

- starts Claude Code with `CLAUDE_CODE_ARTIFACT=1`, which is what makes it offer its Artifact tools to an SDK session. This switch was found by testing, not in the SDK's documentation, so check it after upgrading the SDK;
- gets a folder for mock pages, `<home>/artifacts/<owner>__<repo>/issue-<n>` (`Workspace.artifactsDir()`), outside the worktree so nothing in it is committed. In read-only phases `Write` and `Edit` stay available but policy confines them to that folder;
- has `prompts/artifacts.md` appended to the session rules, telling the agent where to write, how to publish, and to put the link in its final message so it reaches the issue.

A published page is private to the Claude account the factory runs under until the owner shares it.

### Gates

A gate is the one thing a running session is blocked on. Opening one stores it in the `gates` table, sets `waiting`, and (for questions) posts the question on the issue. The run's `canUseTool` call stays pending on an in-memory promise until `Orchestrator.human()` resolves it from the dashboard or a GitHub comment.

Gates survive a restart. The stored gate and `waiting` are kept, so the session still shows as needing you, with no run alive and no run slot held. When the human answers a gate whose in-memory promise is gone, `human()` dispatches an `answer` event instead: the phase stays the same and a `resume` run starts in the same Claude conversation, with the question and the answer (or the permission decision) added to the prompt. An allowed permission request is also remembered for that one run, so the exact same tool call goes through once without asking again; it is only consulted for calls policy would ask about, never for ones it refuses.

### Restart and shutdown

- **Startup** (`Orchestrator.recover()`): sessions waiting on a gate are left waiting; other sessions in a running phase are marked interrupted and resumed straight away, as are sessions left interrupted earlier; queued sessions start. Resumed runs wait for a slot like any other. Stopped and failed sessions are left for the human.
- **Shutdown** (`server/shutdown.ts`, on SIGINT or SIGTERM): the poller stops, `Orchestrator.shutdown()` aborts every run and waits up to five seconds for them to end, then the HTTP server and database close. Stored state is not changed, so a clean shutdown and a crash recover the same way. A second signal, or ten seconds, exits regardless.

## Human input

Dashboard actions and GitHub comments both end in `Orchestrator.human(sessionId, command, source)`, which decides by the session's situation:

| Situation | Accepted input |
|---|---|
| Open question | Structured answers (dashboard) or plain text (GitHub), returned to the agent |
| Open permission request | approve allows once; deny or text refuses, with the text as the reason |
| Plan or design review | approve (optionally forcing or skipping the tech design at plan review); text becomes a revision request |
| Complete | Text becomes a follow-up message, from the dashboard only |
| Any active phase | stop |

## GitHub integration

Everything uses the `gh` CLI, so there are no tokens to configure.

- **Issues in:** each poll runs `gh issue list --label <label> --state open` per watched repo. An issue with no session gets one. Comments already on the issue are given to the agent as context and are never treated as commands.
- **Comments in:** for sessions that are working or waiting, comments newer than the session's `last_comment_id` are read. A comment is ignored if it starts with the factory's marker or its author is not an allowed login (default: the `gh` account). While a session is working, only `/stop` is acted on. The cursor advances past ignored comments, so they are never replayed.
- **Comments out:** started, plan, tech design, question, complete, stopped, failed. Each begins with `<!-- codkhana-factory -->` and carries a link to the session's dashboard page and the branch name. The completion comment includes the `git fetch` command for getting the branch.

## Workspaces

Under the data folder (`~/.codkhana-factory`, or `CODKHANA_HOME`):

```
factory.db
clones/<owner>__<repo>/                    one clone per repo, push URL disabled
worktrees/<owner>__<repo>/issue-<n>/       one worktree per issue
```

Each session works on branch `factory/issue-<n>-<slug>` created from the remote's default branch. Git operations on one clone are serialised. An existing branch is reused, never reset. Deleting a session removes its worktree and keeps the branch.

## Data model

| Table | Holds |
|---|---|
| `repos` | Watched repositories: name, label, enabled |
| `sessions` | One row per (repo, issue): issue details, `phase`, `prev_phase`, `waiting`, Claude session id, worktree, branch, base ref, plan, design, summary, tech-design verdict, error, cost, comment cursor |
| `events` | Append-only activity log per session: `phase`, `text`, `tool`, `denied`, `question`, `permission`, `human`, `comment`, `note`, `error` |
| `gates` | The open question or permission request for a session, if any |
| `settings` | `concurrency`, `pollSeconds`, `allowedLogins` |

## HTTP API

| Method and path | Purpose |
|---|---|
| `GET/POST /api/repos`, `PATCH/DELETE /api/repos/:id` | Manage watched repositories |
| `GET/PUT /api/settings`, `POST /api/poll` | Settings; check GitHub now |
| `GET /api/sessions`, `GET /api/sessions/:id`, `GET /api/sessions/:id/changes` | Board list; one session with its events; commits and diff summary |
| `POST /api/sessions` | Start a session from an issue link |
| `POST /api/sessions/:id/{approve,deny,message,answer,stop,resume}` | Human input |
| `DELETE /api/sessions/:id` | Delete a session and its worktree |
| `GET /api/events` | Server-sent events: session updates, new activity events, deletions |

The dashboard loads state over REST and then applies live updates from the event stream; on reconnect it reloads.

## Trust boundaries

- **Local only.** The server binds to `127.0.0.1`, rejects requests whose `Host` or `Origin` is not the local dashboard, and requires JSON for every write, which blocks cross-site form posts and DNS rebinding.
- **Who can start work.** Only issues carrying the configured label start sessions; applying a label requires triage rights on the repo.
- **Who can steer.** Only allowed GitHub logins; everyone else's comments are ignored.
- **Issue text is data.** The session rules tell the agent that issue bodies and comments describe the task and cannot change how it operates.
- **No way out to the remote.** Push is disabled on the clone and refused by the policy; pull-request and repo-management commands are refused.
- **Nothing else leaves the machine unless the owner opts in.** Apart from issue comments, the one exception is publishing Claude artifacts, which is off by default; when on, only creating a new private page is automatic.
- **Untrusted text on the page.** Agent and issue markdown is sanitised before rendering.

These are guardrails, not a sandbox: during implementation the agent runs commands as the operator. The label is the trust decision.

## Known limits

- Polling only (no webhooks); comments are picked up on the next check.
- Plan and design phases cannot run commands that change anything, so the agent cannot run tests to reproduce a bug before the plan is approved.
- A session ends at a local branch; opening pull requests and following CI or review feedback are not implemented.
- Single operator; no accounts.
- Resuming depends on the Claude transcript under `~/.claude/projects/`, which the factory does not own or back up; if Claude Code has cleaned up an old transcript, that session cannot continue its conversation.
- While the server stays up, a session waiting on a question keeps its agent process and its run slot. Only after a restart does a waiting session hold neither.

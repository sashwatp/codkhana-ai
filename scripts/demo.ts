// Demo mode: the real factory (real agent, real git worktrees) against a throwaway local repo,
// with GitHub replaced by a JSON file. Nothing leaves this machine except the agent's own API calls.
//   npm run demo            then open http://localhost:4319
// "Comment on the issue" by appending to <home>/github.json, or just use the dashboard.
import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const home = process.env.CODKHANA_HOME ?? join(tmpdir(), "codkhana-demo");
process.env.CODKHANA_HOME = home;
process.env.PORT ??= "4319";

const { Store } = await import("../server/db.ts");
const { Workspace } = await import("../server/workspace.ts");
const { Orchestrator } = await import("../server/orchestrator.ts");
const { Poller } = await import("../server/poller.ts");
const { buildApp } = await import("../server/app.ts");
const { shutdownOnSignal } = await import("../server/shutdown.ts");
const { DASHBOARD_URL, HOST, PORT } = await import("../server/config.ts");
type GitHub = import("../server/github.ts").GitHub;

const REPO = "demo/calc";
const remote = join(home, "remote.git");
const stateFile = join(home, "github.json");
const sh = (cwd: string, ...args: string[]) => execFileSync(args[0], args.slice(1), { cwd, stdio: "pipe" });

if (!existsSync(remote)) {
  mkdirSync(home, { recursive: true });
  const seed = join(home, "seed");
  mkdirSync(seed, { recursive: true });
  const files: Record<string, string> = {
    "CLAUDE.md": "# Working on calc\n\n- Run tests with `npm test` (node's built-in runner). Every fix needs a test that fails first.\n- Commit messages: `fix(calc): <what> (#<issue>)` or `feat(calc): <what> (#<issue>)`.\n- Keep `CHANGELOG.md` updated under \"Unreleased\".\n",
    "CHANGELOG.md": "# Changelog\n\n## Unreleased\n",
    "package.json": JSON.stringify({ name: "calc", version: "1.0.0", type: "module", scripts: { test: "node --test" } }, null, 2) + "\n",
    "calc.js": "export function average(numbers) {\n  let total = 0;\n  for (const n of numbers) total += n;\n  return total / numbers.length;\n}\n\nexport function percent(part, whole) {\n  return Math.round((part / whole) * 100);\n}\n",
    "calc.test.js": "import test from 'node:test';\nimport assert from 'node:assert/strict';\nimport { average, percent } from './calc.js';\n\ntest('average of numbers', () => assert.equal(average([2, 4, 6]), 4));\ntest('percent', () => assert.equal(percent(1, 4), 25));\n",
  };
  for (const [name, text] of Object.entries(files)) writeFileSync(join(seed, name), text);
  sh(seed, "git", "init", "-q", "-b", "main");
  sh(seed, "git", "add", ".");
  sh(seed, "git", "-c", "user.name=Demo", "-c", "user.email=demo@example.com", "commit", "-qm", "chore: initial calc");
  sh(home, "git", "clone", "-q", "--bare", seed, remote);
  mkdirSync(join(home, "clones"), { recursive: true });
  sh(home, "git", "clone", "-q", remote, join(home, "clones", "demo__calc"));
  writeFileSync(stateFile, JSON.stringify({
    issues: [{ number: 1, title: "average([]) returns NaN", author: "you", url: "https://github.com/demo/calc/issues/1",
      body: "Calling `average([])` returns `NaN`, which then shows up in the UI as \"NaN\".\n\nIt should return 0 for an empty list." }],
    comments: [],
  }, null, 2));
}

const read = () => JSON.parse(readFileSync(stateFile, "utf8"));
const gh: GitHub = {
  login: async () => "you",
  listIssues: async () => read().issues,
  getIssue: async (_r, n) => read().issues.find((i: any) => i.number === n),
  listComments: async (_r, n) => read().comments.filter((c: any) => c.issue === n),
  postComment: async (_r, n, body) => {
    const s = read();
    const id = s.comments.length + 1;
    s.comments.push({ id, issue: n, author: "you", body });
    writeFileSync(stateFile, JSON.stringify(s, null, 2));
    return id;
  },
};

const store = new Store(join(home, "factory.db"));
const ws = new Workspace(home);
const orch = new Orchestrator({ store, gh, ws, dashboardUrl: DASHBOARD_URL });
const poller = new Poller(store, gh, orch);
const app = await buildApp({ store, gh, ws, orch, poller });
store.addRepo(REPO, "factory");
store.setSetting("pollSeconds", 15);
shutdownOnSignal({ app, orch, poller, store });
orch.recover();
await app.listen({ port: PORT, host: HOST });
poller.start();
console.log(`Demo factory at ${DASHBOARD_URL}\nData: ${home}\nStand-in for GitHub: ${stateFile}`);

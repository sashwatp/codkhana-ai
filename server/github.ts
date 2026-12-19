// Everything that talks to GitHub goes through the `gh` CLI the user is already signed in to.
import { spawn } from "node:child_process";

export interface Issue { number: number; title: string; body: string; url: string; author: string }
export interface IssueComment { id: number; author: string; body: string }

export interface GitHub {
  login(): Promise<string>;
  listIssues(repo: string, label: string): Promise<Issue[]>;
  getIssue(repo: string, number: number): Promise<Issue>;
  listComments(repo: string, number: number): Promise<IssueComment[]>;
  postComment(repo: string, number: number, body: string): Promise<number>;
}

export const REPO_RE = /^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/;

export type Exec = (cmd: string, args: string[], opts?: { cwd?: string; input?: string }) => Promise<string>;

export const exec: Exec = (cmd, args, opts = {}) =>
  new Promise((resolve, reject) => {
    const child = spawn(cmd, args, { cwd: opts.cwd, stdio: ["pipe", "pipe", "pipe"] });
    let out = "", err = "";
    child.stdout.on("data", (d) => (out += d));
    child.stderr.on("data", (d) => (err += d));
    child.on("error", reject);
    child.on("close", (code) => (code === 0 ? resolve(out) : reject(new Error(`${cmd} ${args.slice(0, 3).join(" ")} failed (${code}): ${err.trim() || out.trim()}`))));
    child.stdin.end(opts.input ?? "");
  });

const toIssue = (i: any): Issue => ({ number: i.number, title: i.title, body: i.body ?? "", url: i.url, author: i.author?.login ?? "" });

export function ghCli(run: Exec = exec): GitHub {
  let cachedLogin: string | undefined;
  const check = (repo: string) => { if (!REPO_RE.test(repo)) throw new Error(`Invalid repository name: ${repo}`); };
  return {
    async login() {
      cachedLogin ??= (await run("gh", ["api", "user", "--jq", ".login"])).trim();
      return cachedLogin;
    },
    async listIssues(repo, label) {
      check(repo);
      const out = await run("gh", ["issue", "list", "-R", repo, "--label", label, "--state", "open", "--limit", "100", "--json", "number,title,body,url,author"]);
      return (JSON.parse(out) as any[]).map(toIssue);
    },
    async getIssue(repo, number) {
      check(repo);
      const out = await run("gh", ["issue", "view", String(number), "-R", repo, "--json", "number,title,body,url,author"]);
      return toIssue(JSON.parse(out));
    },
    async listComments(repo, number) {
      check(repo);
      const out = await run("gh", ["api", `repos/${repo}/issues/${number}/comments?per_page=100`, "--paginate", "--slurp"]);
      return (JSON.parse(out) as any[][]).flat().map((c) => ({ id: c.id, author: c.user?.login ?? "", body: c.body ?? "" }));
    },
    async postComment(repo, number, body) {
      check(repo);
      const out = await run("gh", ["api", "-X", "POST", `repos/${repo}/issues/${number}/comments`, "--input", "-"], { input: JSON.stringify({ body }) });
      return JSON.parse(out).id;
    },
  };
}

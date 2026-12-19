// Tool-managed clones: one clone per repo, one git worktree + branch per issue.
import { existsSync, mkdirSync } from "node:fs";
import { join } from "node:path";
import { exec, REPO_RE, type Exec } from "./github.ts";

export const slugify = (s: string) =>
  s.toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-+|-+$/g, "").slice(0, 40).replace(/-+$/, "") || "issue";

export class Workspace {
  private locks = new Map<string, Promise<unknown>>();
  constructor(private home: string, private run: Exec = exec) {}

  cloneDir(repo: string) { return join(this.home, "clones", repo.replace("/", "__")); }
  /** Where a session writes mock pages it publishes as artifacts: outside the worktree, so never committed. */
  artifactsDir(repo: string, issueNumber: number) {
    const dir = join(this.home, "artifacts", repo.replace("/", "__"), `issue-${issueNumber}`);
    mkdirSync(dir, { recursive: true });
    return dir;
  }

  /** git commands on one clone must not overlap (worktree add takes a lock). */
  private serial<T>(repo: string, fn: () => Promise<T>): Promise<T> {
    const next = (this.locks.get(repo) ?? Promise.resolve()).then(fn, fn);
    this.locks.set(repo, next.catch(() => {}));
    return next;
  }

  async prepare(repo: string, issueNumber: number, title: string): Promise<{ worktree: string; branch: string; baseRef: string }> {
    if (!REPO_RE.test(repo)) throw new Error(`Invalid repository name: ${repo}`);
    return this.serial(repo, async () => {
      const clone = this.cloneDir(repo);
      if (!existsSync(join(clone, ".git"))) {
        mkdirSync(join(this.home, "clones"), { recursive: true });
        await this.run("gh", ["repo", "clone", repo, clone]);
      } else {
        await this.run("git", ["fetch", "origin", "--prune"], { cwd: clone });
      }
      // Hard stop: sessions end at a local branch, so this clone can never push.
      await this.run("git", ["remote", "set-url", "--push", "origin", "DISABLED_BY_CODKHANA_FACTORY"], { cwd: clone });
      let base = "";
      try {
        base = (await this.run("git", ["symbolic-ref", "--short", "refs/remotes/origin/HEAD"], { cwd: clone })).trim();
      } catch {
        await this.run("git", ["remote", "set-head", "origin", "--auto"], { cwd: clone });
        base = (await this.run("git", ["symbolic-ref", "--short", "refs/remotes/origin/HEAD"], { cwd: clone })).trim();
      }
      const branch = `factory/issue-${issueNumber}-${slugify(title)}`;
      const worktree = join(this.home, "worktrees", repo.replace("/", "__"), `issue-${issueNumber}`);
      if (!existsSync(worktree)) {
        mkdirSync(join(worktree, ".."), { recursive: true });
        await this.run("git", ["worktree", "prune"], { cwd: clone });
        const exists = await this.run("git", ["rev-parse", "--verify", "--quiet", `refs/heads/${branch}`], { cwd: clone }).then(() => true, () => false);
        // An existing branch holds earlier work for this issue: reuse it, never reset it.
        await this.run("git", ["worktree", "add", ...(exists ? [worktree, branch] : ["-b", branch, worktree, base])], { cwd: clone });
      }
      return { worktree, branch, baseRef: base };
    });
  }

  /** Removes the worktree folder. The branch and its commits stay in the clone. */
  async remove(repo: string, worktree: string | null) {
    const clone = this.cloneDir(repo);
    if (!existsSync(clone)) return;
    await this.serial(repo, async () => {
      if (worktree && existsSync(worktree)) await this.run("git", ["worktree", "remove", "--force", worktree], { cwd: clone }).catch(() => {});
    });
  }

  async changes(worktree: string, baseRef: string): Promise<{ commits: string; stat: string; dirty: string }> {
    const git = (args: string[]) => this.run("git", args, { cwd: worktree }).then((s) => s.trim()).catch(() => "");
    const [commits, stat, dirty] = await Promise.all([
      git(["log", "--oneline", `${baseRef}..HEAD`]),
      git(["diff", "--stat", `${baseRef}...HEAD`]),
      git(["status", "--short"]),
    ]);
    return { commits, stat, dirty };
  }
}

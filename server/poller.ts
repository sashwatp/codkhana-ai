// Polls GitHub: labelled issues become sessions; comments from allowed people become commands.
import { DEFAULTS, MARKER } from "./config.ts";
import type { Store } from "./db.ts";
import type { GitHub } from "./github.ts";
import type { Orchestrator } from "./orchestrator.ts";
import { parseCommand } from "./commands.ts";

export class Poller {
  private timer?: NodeJS.Timeout;
  private busy = false;
  lastRun: string | null = null;
  lastError: string | null = null;

  constructor(private store: Store, private gh: GitHub, private orch: Orchestrator) {}

  start() {
    const loop = async () => {
      await this.tick();
      this.timer = setTimeout(loop, Math.max(15, this.store.getSetting("pollSeconds", DEFAULTS.pollSeconds)) * 1000);
    };
    void loop();
  }
  stop() { clearTimeout(this.timer); }

  async allowedLogins(): Promise<string[]> {
    const configured = this.store.getSetting<string[]>("allowedLogins", []);
    const list = configured.length ? configured : [await this.gh.login()];
    return list.map((l) => l.toLowerCase());
  }

  async tick() {
    if (this.busy) return;
    this.busy = true;
    const errors: string[] = [];
    try {
      for (const repo of this.store.listRepos().filter((r) => r.enabled)) {
        try {
          for (const issue of await this.gh.listIssues(repo.full_name, repo.label)) {
            if (!this.store.findSession(repo.full_name, issue.number)) await this.orch.createSession(repo.full_name, issue);
          }
        } catch (err: any) { errors.push(`${repo.full_name}: ${err.message}`); }
      }
      await this.pollComments(errors);
    } finally {
      this.busy = false;
      this.lastRun = new Date().toISOString();
      this.lastError = errors.length ? errors.join("\n") : null;
    }
  }

  private async pollComments(errors: string[]) {
    // Only sessions a comment could affect: waiting on a human, or running (for /stop).
    const sessions = this.store.listSessions().filter((s) => s.status === "needs_you" || s.status === "working");
    if (!sessions.length) return;
    const allowed = await this.allowedLogins();
    for (const s of sessions) {
      try {
        const fresh = (await this.gh.listComments(s.repo, s.issue_number)).filter((c) => c.id > s.last_comment_id);
        if (!fresh.length) continue;
        this.store.updateSession(s.id, { last_comment_id: Math.max(...fresh.map((c) => c.id)) });
        for (const c of fresh) {
          if (c.body.trimStart().startsWith(MARKER)) continue;          // our own comment
          if (!allowed.includes(c.author.toLowerCase())) continue;       // not someone we take instructions from
          const cmd = parseCommand(c.body);
          const current = this.store.getSession(s.id);
          if (!current) break;
          if (current.status !== "needs_you" && cmd.type !== "stop") continue; // only /stop interrupts a working session
          this.orch.human(s.id, cmd, "github", { author: c.author });
        }
      } catch (err: any) { errors.push(`${s.repo}#${s.issue_number}: ${err.message}`); }
    }
  }
}

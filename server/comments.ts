// The text the factory posts on the GitHub issue. Every comment starts with MARKER so the poller ignores it.
import { MARKER } from "./config.ts";
import type { Session } from "./db.ts";
import type { CommentKind } from "./stateMachine.ts";

const MAX_DOC = 55_000; // GitHub rejects comments over 65,536 characters

const clip = (s: string) => (s.length > MAX_DOC ? `${s.slice(0, MAX_DOC)}\n\n_…truncated; the full text is in the dashboard._` : s);
const doc = (title: string, body: string) => `<details open>\n<summary><b>${title}</b></summary>\n\n${clip(body)}\n\n</details>`;

function footer(s: Session, dashboardUrl: string) {
  const parts = [`[Open session](${dashboardUrl}/sessions/${s.id})`];
  if (s.branch) parts.push(`branch \`${s.branch}\``);
  return `\n\n---\n<sub>🏭 Codkhana Factory · ${parts.join(" · ")}</sub>`;
}

export function buildComment(kind: CommentKind | "question", s: Session, dashboardUrl: string, extra: { cloneDir?: string; questions?: any[] } = {}): string {
  let body: string;
  switch (kind) {
    case "started":
      body = "### 🏭 Picked up\nAn agent session has started on this issue and is working on a plan. Nothing will be changed until the plan is approved.";
      break;
    case "plan":
      body = [
        "### 📝 Plan ready for review",
        doc("Plan", s.plan ?? ""),
        `**Tech design first?** ${s.needs_design ? "Recommended" : "Not needed"}${s.design_reason ? ` — ${s.design_reason}` : ""}`,
        "**To continue**, reply with one of:\n- `/approve` — go ahead" + (s.needs_design ? " (tech design comes next)" : " and implement") +
          "\n- `/design` — approve, and write a tech design before implementing\n- `/revise <what to change>` — or just reply with your feedback\n- `/stop` — stop this session",
      ].join("\n\n");
      break;
    case "design":
      body = [
        "### 📐 Tech design ready for review",
        doc("Tech design", s.design ?? ""),
        "**To continue**, reply with `/approve` to implement, `/revise <what to change>` (or just your feedback), or `/stop`.",
      ].join("\n\n");
      break;
    case "complete":
      body = [
        "### ✅ Implementation complete",
        doc("Result", s.summary ?? ""),
        s.branch && extra.cloneDir
          ? `**Get the code** — nothing was pushed. From your own checkout:\n\`\`\`sh\ngit fetch ${extra.cloneDir} ${s.branch}:${s.branch}\ngit switch ${s.branch}\n\`\`\``
          : "",
      ].filter(Boolean).join("\n\n");
      break;
    case "question": {
      const qs = (extra.questions ?? []).map((q: any, i: number) => {
        const opts = (q.options ?? []).map((o: any) => `  - **${o.label}**${o.description ? ` — ${o.description}` : ""}`).join("\n");
        return `${i + 1}. ${q.question}\n${opts}`;
      }).join("\n");
      body = `### ❓ The agent needs an answer\n${qs}\n\nReply to this issue with your answer in plain words to let it continue.`;
      break;
    }
    case "stopped":
      body = "### ⏹ Session stopped\nThe session was stopped. It can be resumed from the dashboard.";
      break;
    case "failed":
      body = `### ⚠️ Session failed\n\`\`\`\n${(s.error ?? "Unknown error").slice(0, 1500)}\n\`\`\`\nIt can be resumed from the dashboard.`;
      break;
  }
  return `${MARKER}\n${body}${footer(s, dashboardUrl)}`;
}

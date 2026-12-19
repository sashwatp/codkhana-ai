// Decides what an agent tool call may do without a human. Pure, so it can be tested.
import { homedir } from "node:os";
import { isAbsolute, relative, resolve } from "node:path";

export type Mode = "readonly" | "write";
export type Decision =
  | { action: "allow" }
  | { action: "deny"; message: string }
  | { action: "question" }
  | { action: "ask"; reason: string };

const READONLY_OK = new Set(["Read", "Glob", "Grep", "WebFetch", "WebSearch", "Agent", "Task", "TodoWrite", "ToolSearch", "Skill"]);
const FILE_TOOLS = new Set(["Write", "Edit", "NotebookEdit", "MultiEdit"]);

const FORBIDDEN: [RegExp, string][] = [
  [/\bgit\s+(?:-\S+\s+(?:[^-\s]\S*\s+)?)*push\b/, "Pushing is not allowed: this session ends at a local branch."],
  [/\bgh\s+pr\s+(create|merge|close|ready)\b/, "Pull requests are not managed by this session."],
  [/\bgh\s+(repo|release|secret|workflow|auth)\b/, "This gh command is outside what a session may do."],
  [/\bgit\s+remote\s+(add|set-url|remove|rename)\b/, "Changing git remotes is not allowed."],
];
const RISKY: [RegExp, string][] = [
  [/\bsudo\b/, "wants to run a command with sudo"],
  [/\b(curl|wget)\b[^|\n]*\|\s*(ba|z)?sh\b/, "wants to pipe a download into a shell"],
];

export function inside(cwd: string, p: string): boolean {
  const rel = relative(resolve(cwd), resolve(cwd, p));
  return rel === "" || (!rel.startsWith("..") && !isAbsolute(rel));
}

export function decide(
  mode: Mode,
  tool: string,
  input: Record<string, unknown>,
  ctx: { cwd: string; blockedPath?: string },
): Decision {
  if (tool === "AskUserQuestion") return { action: "question" };

  if (mode === "readonly") {
    if (READONLY_OK.has(tool)) return { action: "allow" };
    return {
      action: "deny",
      message: "This phase is read-only: investigate with read-only tools and commands. Changes happen after the human approves.",
    };
  }

  if (tool === "Bash") {
    const cmd = String(input.command ?? "");
    for (const [re, message] of FORBIDDEN) if (re.test(cmd)) return { action: "deny", message };
    for (const [re, reason] of RISKY) if (re.test(cmd)) return { action: "ask", reason };
    const rm = /\brm\s+(?:-\S+\s+)*-\S*[rR]\S*\s+([^|;&\n]+)/.exec(cmd);
    for (const arg of rm ? rm[1].split(/\s+/) : []) {
      const p = arg.replace(/^["']|["']$/g, "").replace(/^~/, homedir());
      if (isAbsolute(p) && !inside(ctx.cwd, p)) return { action: "ask", reason: `wants to recursively delete ${arg}, outside the worktree` };
    }
    if (ctx.blockedPath && !inside(ctx.cwd, ctx.blockedPath)) return { action: "ask", reason: `wants to touch ${ctx.blockedPath}, outside the worktree` };
    return { action: "allow" };
  }
  if (FILE_TOOLS.has(tool)) {
    const p = String(input.file_path ?? input.notebook_path ?? ctx.blockedPath ?? "");
    if (p && !inside(ctx.cwd, p)) return { action: "ask", reason: `wants to change ${p}, outside the worktree` };
    return { action: "allow" };
  }
  if (tool.startsWith("mcp__")) return { action: "ask", reason: `wants to use the external tool ${tool}` };
  if (ctx.blockedPath && !inside(ctx.cwd, ctx.blockedPath)) return { action: "allow" }; // reads outside the worktree are fine
  return { action: "allow" };
}

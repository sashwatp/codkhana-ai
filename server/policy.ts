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
// Claude Code's artifact tools: the built-in ones, and the publishing server they hand off to.
const ARTIFACT_BUILTIN = new Set(["Artifact", "ArtifactComments", "ArtifactData"]);
const ARTIFACT_SERVER = "mcp__claude-artifacts__";
const ARTIFACT_HELP = new Set(["guide", "describe_capabilities", "list_types", "describe_type", "quickstart"]);

/** Classifies an artifact tool call: reading the how-to, creating a new page, or (as a reason to ask) anything else. Null for other tools. */
function artifactCall(tool: string, input: Record<string, unknown>): "help" | "create" | string | null {
  if (tool.startsWith(ARTIFACT_SERVER)) {
    const name = tool.slice(ARTIFACT_SERVER.length);
    if (ARTIFACT_HELP.has(name)) return "help";
    // Republishing needs base_version (the server insists), so its absence means a new page.
    if (name === "publish_files" && !input.base_version) return "create";
    if (name === "publish_version" && !input.base_version && !input.slug) return "create";
    return name.startsWith("publish") || name === "edit_version"
      ? `wants to change the existing artifact ${String(input.slug ?? "")}`.trim()
      : `wants to use ${name} on your artifacts`;
  }
  if (!ARTIFACT_BUILTIN.has(tool)) return null;
  const action = String(input.action ?? "publish");
  if (tool === "Artifact" && ARTIFACT_HELP.has(action)) return "help";
  if (tool === "Artifact" && action === "publish" && !input.url) return "create";
  return tool === "Artifact" && action === "publish" ? `wants to change the existing artifact ${String(input.url)}` : `wants to use ${tool}${input.action ? ` (${action})` : ""} on your artifacts`;
}
// Built-in tools that act outside this machine or outlive the session: never without the human.
const OUTWARD = new Set(["RemoteTrigger", "CronCreate", "CronDelete", "PushNotification", "SavePlugin", "SendMessage", "SendUserFile", "SendUserMessage"]);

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
  /** `artifactsDir` is set only when the owner lets sessions publish Claude artifacts; it is this session's folder for mock pages. */
  ctx: { cwd: string; blockedPath?: string; artifactsDir?: string },
): Decision {
  if (tool === "AskUserQuestion") return { action: "question" };

  const artifact = artifactCall(tool, input);
  if (artifact) {
    if (!ctx.artifactsDir) return { action: "deny", message: "Publishing artifacts is turned off in the factory's settings." };
    // Only a brand-new page goes out unasked; it is private to the owner. Changing a page that already exists,
    // or listing, reading and deleting the owner's artifacts, is the human's call.
    if (artifact === "help" || artifact === "create") return { action: "allow" };
    return { action: "ask", reason: artifact };
  }
  if (ctx.artifactsDir && (tool === "Write" || tool === "Edit")) {
    const p = String(input.file_path ?? "");
    if (p && inside(ctx.artifactsDir, p)) return { action: "allow" }; // mock pages, never committed; allowed in every phase
  }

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
  if (OUTWARD.has(tool)) return { action: "ask", reason: `wants to use ${tool}, which acts outside this session` };
  if (ctx.blockedPath && !inside(ctx.cwd, ctx.blockedPath)) return { action: "allow" }; // reads outside the worktree are fine
  return { action: "allow" };
}

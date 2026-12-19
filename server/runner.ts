// One phase of a session = one Agent SDK query(), resumed from the previous phase's conversation.
import { query } from "@anthropic-ai/claude-agent-sdk";
import { decide, type Mode } from "./policy.ts";

export type QueryFn = (args: { prompt: string; options: Record<string, any> }) => AsyncIterable<any>;

export type GateAnswer =
  | { answers: Record<string, string> }           // reply to a question
  | { allow: boolean; message?: string };          // reply to a permission request

export interface RunInput {
  mode: Mode;
  cwd: string;
  prompt: string;
  systemAppend: string;
  resume?: string | null;
  abort: AbortController;
  onEvent: (type: string, data: unknown) => void;
  onSessionId: (id: string) => void;
  /** Blocks until a human answers in the dashboard or on GitHub. */
  ask: (kind: "question" | "permission", payload: any) => Promise<GateAnswer>;
  /** Set when sessions may publish Claude artifacts: this session's folder for mock pages. */
  artifactsDir?: string;
  /** One tool call a human already allowed, before a restart ended the run that asked. Goes through once without asking again. */
  preapproved?: { tool: string; input: unknown };
}

const short = (s: unknown, n = 300) => {
  const t = typeof s === "string" ? s : JSON.stringify(s ?? "");
  return t.length > n ? `${t.slice(0, n)}…` : t;
};

function summarize(name: string, input: any, cwd = ""): string {
  if (!input) return "";
  if (name === "Bash") return short(input.command);
  if (input.file_path) return cwd && String(input.file_path).startsWith(`${cwd}/`) ? String(input.file_path).slice(cwd.length + 1) : String(input.file_path);
  if (input.pattern) return short(`${input.pattern}${input.path ? ` in ${input.path}` : ""}`);
  if (input.description) return short(input.description);
  if (input.url) return String(input.url);
  if (input.query) return short(input.query);
  return short(input, 160);
}

export async function runPhase(input: RunInput, queryFn: QueryFn = query as any): Promise<{ result: string; costUsd: number }> {
  let allowed = input.preapproved;
  const options: Record<string, any> = {
    cwd: input.cwd,
    abortController: input.abort,
    settingSources: ["project"], // the target repo's own CLAUDE.md, rules and skills; not the user's personal setup
    systemPrompt: { type: "preset", preset: "claude_code", append: input.systemAppend },
    permissionMode: input.mode === "write" ? "acceptEdits" : "default",
    // Read-only phases lose the edit tools outright. With artifacts on they keep Write and Edit so a mock page can
    // be written, and policy confines those to the artifacts folder.
    ...(input.mode === "readonly" ? { disallowedTools: input.artifactsDir ? ["NotebookEdit"] : ["Write", "Edit", "NotebookEdit"] } : {}),
    // CLAUDE_CODE_ARTIFACT is what makes Claude Code offer its Artifact tools to an SDK session.
    ...(input.artifactsDir ? { env: { ...process.env, CLAUDE_CODE_ARTIFACT: "1" }, additionalDirectories: [input.artifactsDir] } : {}),
    ...(input.resume ? { resume: input.resume } : {}),
    // Claude Code only consults canUseTool for calls it would itself ask about; some tools (its Artifact tool, for
    // one) never get there. This hook sees every call, so policy's refusals and "ask the human" always apply:
    // a refusal ends here, and "ask" sends the call to canUseTool below, which opens the gate.
    hooks: {
      PreToolUse: [{
        hooks: [async (h: { tool_name?: string; tool_input?: Record<string, unknown> }) => {
          const tool = String(h.tool_name ?? "");
          const d = decide(input.mode, tool, h.tool_input ?? {}, { cwd: input.cwd, artifactsDir: input.artifactsDir });
          if (d.action === "deny") {
            input.onEvent("denied", { tool, summary: summarize(tool, h.tool_input, input.cwd), message: d.message });
            return { hookSpecificOutput: { hookEventName: "PreToolUse", permissionDecision: "deny", permissionDecisionReason: d.message } };
          }
          if (d.action === "ask") return { hookSpecificOutput: { hookEventName: "PreToolUse", permissionDecision: "ask", permissionDecisionReason: d.reason } };
          return {};
        }],
      }],
    },
    canUseTool: async (tool: string, toolInput: Record<string, unknown>, ctx: { blockedPath?: string } = {}) => {
      const d = decide(input.mode, tool, toolInput, { cwd: input.cwd, blockedPath: ctx.blockedPath, artifactsDir: input.artifactsDir });
      if (d.action === "allow") return { behavior: "allow", updatedInput: toolInput };
      if (d.action === "deny") {
        input.onEvent("denied", { tool, summary: summarize(tool, toolInput, input.cwd), message: d.message });
        return { behavior: "deny", message: d.message };
      }
      if (d.action === "question") {
        const questions = (toolInput.questions as any[]) ?? [];
        const a = await input.ask("question", { questions });
        const answers = "answers" in a ? a.answers : {};
        return { behavior: "allow", updatedInput: { ...toolInput, answers } };
      }
      // Only ever reached for calls policy would ask about, so an allowance cannot unlock what policy forbids.
      if (allowed && allowed.tool === tool && JSON.stringify(allowed.input) === JSON.stringify(toolInput)) {
        allowed = undefined;
        return { behavior: "allow", updatedInput: toolInput };
      }
      const a = await input.ask("permission", { tool, summary: summarize(tool, toolInput, input.cwd), reason: d.reason, input: toolInput });
      if ("allow" in a && a.allow) return { behavior: "allow", updatedInput: toolInput };
      return { behavior: "deny", message: ("message" in a && a.message) || "The human declined this action." };
    },
  };

  let result: string | undefined;
  let costUsd = 0;
  let lastText = "";
  for await (const m of queryFn({ prompt: input.prompt, options })) {
    if (m.session_id) input.onSessionId(m.session_id);
    if (m.type === "assistant" && !m.parent_tool_use_id) {
      for (const block of m.message?.content ?? []) {
        if (block.type === "text" && block.text?.trim()) {
          lastText = block.text;
          input.onEvent("text", { text: block.text });
        } else if (block.type === "tool_use") {
          input.onEvent("tool", { name: block.name, summary: summarize(block.name, block.input, input.cwd) });
        }
      }
    } else if (m.type === "result") {
      costUsd = m.total_cost_usd ?? 0;
      if (m.subtype !== "success" || m.is_error) {
        const detail = Array.isArray(m.errors) && m.errors.length ? m.errors.join("; ") : m.result || m.subtype;
        throw new Error(`Agent run ended with an error: ${detail}`);
      }
      result = m.result || lastText;
    }
  }
  if (result === undefined) throw new Error("Agent run ended without a result.");
  return { result, costUsd };
}

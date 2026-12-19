// Turns a human message (GitHub comment or dashboard input) into a command.

export type Command =
  | { type: "approve" }
  | { type: "design" }
  | { type: "deny"; text: string }
  | { type: "stop" }
  | { type: "text"; text: string };

export function parseCommand(body: string): Command {
  const text = body.trim();
  const m = /^\/(approve|design|stop|deny|revise)\b[ \t]*([\s\S]*)$/i.exec(text);
  if (!m) return { type: "text", text };
  const rest = m[2].trim();
  switch (m[1].toLowerCase()) {
    case "approve": return { type: "approve" };
    case "design": return { type: "design" };
    case "stop": return { type: "stop" };
    case "deny": return { type: "deny", text: rest };
    default: return { type: "text", text: rest }; // /revise <feedback>
  }
}

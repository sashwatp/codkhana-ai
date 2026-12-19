import Fastify from "fastify";
import fastifyStatic from "@fastify/static";
import { existsSync } from "node:fs";
import { join } from "node:path";
import { DEFAULTS, HOME, PORT } from "./config.ts";
import type { Store } from "./db.ts";
import { REPO_RE, type GitHub } from "./github.ts";
import type { Workspace } from "./workspace.ts";
import type { Orchestrator } from "./orchestrator.ts";
import type { Poller } from "./poller.ts";
import { parseCommand } from "./commands.ts";


export interface AppDeps { store: Store; gh: GitHub; ws: Workspace; orch: Orchestrator; poller: Poller }

export async function buildApp({ store, gh, ws, orch, poller }: AppDeps) {
  // The dashboard holds a live-updates connection open; without this, close() would wait on it forever.
  const app = Fastify({ logger: { level: "warn" }, forceCloseConnections: true });
  
  // This server can start agents on this machine, so only this machine's own dashboard may talk to it.
  const LOCAL_HOSTS = new Set([`localhost:${PORT}`, `127.0.0.1:${PORT}`, "localhost:5173", "127.0.0.1:5173"]);
  app.addHook("onRequest", async (req, reply) => {
    if (!LOCAL_HOSTS.has(req.headers.host ?? "")) return reply.code(403).send({ error: "Forbidden host" });
    const origin = req.headers.origin;
    if (origin && !LOCAL_HOSTS.has(origin.replace(/^https?:\/\//, ""))) return reply.code(403).send({ error: "Forbidden origin" });
    if (req.method !== "GET" && req.method !== "HEAD" && !(req.headers["content-type"] ?? "").startsWith("application/json")) {
      return reply.code(415).send({ error: "Send JSON" });
    }
  });
  
  const send = (reply: any, r: { ok: boolean; error?: string }) => (r.ok ? reply.send({ ok: true }) : reply.code(409).send(r));
  
  // ---- repos ----------------------------------------------------------------
  app.get("/api/repos", async () => store.listRepos());
  app.post<{ Body: { full_name?: string; label?: string } }>("/api/repos", async (req, reply) => {
    const full = (req.body.full_name ?? "").trim().replace(/^https:\/\/github\.com\//, "").replace(/\.git$|\/$/g, "");
    const label = (req.body.label ?? "").trim();
    if (!REPO_RE.test(full)) return reply.code(400).send({ error: "Use the form owner/repo." });
    if (!label) return reply.code(400).send({ error: "A label is required: only issues with it start a session." });
    const repo = store.addRepo(full, label);
    void poller.tick();
    return repo;
  });
  app.patch<{ Params: { id: string }; Body: { enabled: boolean } }>("/api/repos/:id", async (req) => {
    store.setRepoEnabled(Number(req.params.id), !!req.body.enabled);
    return { ok: true };
  });
  app.delete<{ Params: { id: string } }>("/api/repos/:id", async (req) => { store.removeRepo(Number(req.params.id)); return { ok: true }; });
  
  // ---- settings -------------------------------------------------------------
  const settings = async () => ({
    concurrency: store.getSetting("concurrency", DEFAULTS.concurrency),
    pollSeconds: store.getSetting("pollSeconds", DEFAULTS.pollSeconds),
    allowedLogins: store.getSetting<string[]>("allowedLogins", []),
    artifacts: store.getSetting("artifacts", false),
    ghLogin: await gh.login().catch(() => null),
    home: HOME,
    poller: { lastRun: poller.lastRun, lastError: poller.lastError },
  });
  app.get("/api/settings", settings);
  app.put<{ Body: { concurrency?: number; pollSeconds?: number; allowedLogins?: string[]; artifacts?: boolean } }>("/api/settings", async (req) => {
    const b = req.body;
    if (b.concurrency !== undefined) store.setSetting("concurrency", Math.min(10, Math.max(1, Math.floor(Number(b.concurrency)) || 1)));
    if (b.pollSeconds !== undefined) store.setSetting("pollSeconds", Math.min(3600, Math.max(15, Math.floor(Number(b.pollSeconds)) || 60)));
    if (Array.isArray(b.allowedLogins)) store.setSetting("allowedLogins", b.allowedLogins.map((l) => String(l).trim().replace(/^@/, "")).filter(Boolean));
    if (typeof b.artifacts === "boolean") store.setSetting("artifacts", b.artifacts);
    return settings();
  });
  app.post("/api/poll", async () => { await poller.tick(); return { ok: true, error: poller.lastError }; });
  
  // ---- sessions -------------------------------------------------------------
  app.get("/api/sessions", async () => store.listSessions().map(({ plan, design, summary, issue_body, ...s }) => s));
  app.get<{ Params: { id: string } }>("/api/sessions/:id", async (req, reply) => {
    const s = store.getSession(req.params.id);
    if (!s) return reply.code(404).send({ error: "No such session." });
    return { session: s, events: store.listEvents(s.id), cloneDir: ws.cloneDir(s.repo) };
  });
  app.get<{ Params: { id: string } }>("/api/sessions/:id/changes", async (req, reply) => {
    const s = store.getSession(req.params.id);
    if (!s) return reply.code(404).send({ error: "No such session." });
    if (!s.worktree || !s.base_ref) return { commits: "", stat: "", dirty: "" };
    return ws.changes(s.worktree, s.base_ref);
  });
  app.post<{ Body: { url?: string } }>("/api/sessions", async (req, reply) => {
    const m = /github\.com\/([\w.-]+\/[\w.-]+)\/issues\/(\d+)/.exec(req.body.url ?? "") ?? /^([\w.-]+\/[\w.-]+)#(\d+)$/.exec((req.body.url ?? "").trim());
    if (!m) return reply.code(400).send({ error: "Paste an issue link, or owner/repo#123." });
    try {
      const issue = await gh.getIssue(m[1], Number(m[2]));
      return await orch.createSession(m[1], issue);
    } catch (err: any) {
      return reply.code(400).send({ error: err.message });
    }
  });
  type P = { Params: { id: string } };
  app.post<P & { Body: { design?: boolean } }>("/api/sessions/:id/approve", async (req, reply) =>
    send(reply, orch.human(req.params.id, { type: "approve" }, "dashboard", { design: req.body.design })));
  app.post<P & { Body: { text?: string } }>("/api/sessions/:id/deny", async (req, reply) =>
    send(reply, orch.human(req.params.id, { type: "deny", text: req.body.text ?? "" }, "dashboard")));
  app.post<P & { Body: { text?: string } }>("/api/sessions/:id/message", async (req, reply) => {
    const text = (req.body.text ?? "").trim();
    if (!text) return reply.code(400).send({ error: "Write something first." });
    const cmd = parseCommand(text);
    return send(reply, orch.human(req.params.id, cmd, "dashboard"));
  });
  app.post<P & { Body: { answers?: Record<string, string> } }>("/api/sessions/:id/answer", async (req, reply) =>
    send(reply, orch.human(req.params.id, { type: "text", text: "" }, "dashboard", { answers: req.body.answers ?? {} })));
  app.post<P>("/api/sessions/:id/stop", async (req, reply) => send(reply, orch.human(req.params.id, { type: "stop" }, "dashboard")));
  app.post<P>("/api/sessions/:id/resume", async (req, reply) => send(reply, orch.resume(req.params.id)));
  app.delete<P>("/api/sessions/:id", async (req) => { await orch.deleteSession(req.params.id); return { ok: true }; });
  
  // ---- live updates ---------------------------------------------------------
  app.get("/api/events", (req, reply) => {
    reply.hijack();
    reply.raw.writeHead(200, { "content-type": "text/event-stream", "cache-control": "no-cache", connection: "keep-alive" });
    reply.raw.write(": connected\n\n");
    const onUpdate = (u: unknown) => reply.raw.write(`data: ${JSON.stringify(u)}\n\n`);
    const ping = setInterval(() => reply.raw.write(": ping\n\n"), 25_000);
    orch.bus.on("update", onUpdate);
    req.raw.on("close", () => { clearInterval(ping); orch.bus.off("update", onUpdate); });
  });
  
  // ---- the built dashboard --------------------------------------------------
  const dist = join(import.meta.dirname, "..", "dist");
  if (existsSync(dist)) {
    await app.register(fastifyStatic, { root: dist });
    app.setNotFoundHandler((req, reply) =>
      req.url.startsWith("/api/") ? reply.code(404).send({ error: "Not found" }) : reply.sendFile("index.html"));
  }
  return app;
}

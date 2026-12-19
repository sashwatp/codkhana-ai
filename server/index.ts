import { mkdirSync } from "node:fs";
import { join } from "node:path";
import { DASHBOARD_URL, HOME, HOST, PORT } from "./config.ts";
import { Store } from "./db.ts";
import { ghCli } from "./github.ts";
import { Workspace } from "./workspace.ts";
import { Orchestrator } from "./orchestrator.ts";
import { Poller } from "./poller.ts";
import { buildApp } from "./app.ts";
import { shutdownOnSignal } from "./shutdown.ts";

mkdirSync(HOME, { recursive: true });
const store = new Store(join(HOME, "factory.db"));
const gh = ghCli();
const ws = new Workspace(HOME);
const orch = new Orchestrator({ store, gh, ws, dashboardUrl: DASHBOARD_URL });
const poller = new Poller(store, gh, orch);
const app = await buildApp({ store, gh, ws, orch, poller });

shutdownOnSignal({ app, orch, poller, store });
orch.recover();
await app.listen({ port: PORT, host: HOST });
poller.start();
console.log(`Codkhana Factory is running at ${DASHBOARD_URL}  (data in ${HOME})`);

// Ctrl-C or `kill`: stop the agents before the process goes, so none is left running unsupervised.
import type { Store } from "./db.ts";
import type { Orchestrator } from "./orchestrator.ts";
import type { Poller } from "./poller.ts";

interface Parts { app: { close(): Promise<unknown> }; orch: Orchestrator; poller: Poller; store: Store }

export function shutdownOnSignal({ app, orch, poller, store }: Parts) {
  let closing = false;
  const stop = async (signal: string) => {
    if (closing) process.exit(1); // asked twice: don't wait any longer
    closing = true;
    console.log(`\n${signal}: stopping agents. Sessions pick up where they were on the next start.`);
    setTimeout(() => process.exit(1), 10_000).unref(); // never hang on shutdown
    poller.stop();
    await orch.shutdown();
    await app.close().catch(() => {});
    store.close();
    process.exit(0);
  };
  process.on("SIGINT", () => void stop("SIGINT"));
  process.on("SIGTERM", () => void stop("SIGTERM"));
}

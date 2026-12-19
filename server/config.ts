import { homedir } from "node:os";
import { join } from "node:path";

export const HOME = process.env.CODKHANA_HOME ?? join(homedir(), ".codkhana-factory");
export const PORT = Number(process.env.PORT ?? 4317);
export const HOST = "127.0.0.1";
export const DASHBOARD_URL = `http://localhost:${PORT}`;
export const MARKER = "<!-- codkhana-factory -->";
export const DEFAULTS = { concurrency: 3, pollSeconds: 60 };

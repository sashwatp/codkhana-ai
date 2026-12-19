import { DatabaseSync } from "node:sqlite";
import { randomUUID } from "node:crypto";
import type { Phase } from "./stateMachine.ts";
import { statusOf, type Status } from "./stateMachine.ts";

export interface Repo { id: number; full_name: string; label: string; enabled: number; created_at: string }

export interface Session {
  id: string;
  repo: string;
  issue_number: number;
  issue_title: string;
  issue_url: string;
  issue_body: string;
  issue_author: string;
  phase: Phase;
  prev_phase: Phase | null;
  waiting: "question" | "permission" | null;
  claude_session_id: string | null;
  worktree: string | null;
  branch: string | null;
  base_ref: string | null;
  plan: string | null;
  design: string | null;
  summary: string | null;
  needs_design: number;
  design_reason: string | null;
  error: string | null;
  cost_usd: number;
  last_comment_id: number;
  created_at: string;
  updated_at: string;
}
export type SessionView = Session & { status: Status; gate: Gate | null };

export interface EventRow { id: number; session_id: string; ts: string; type: string; data: any }
export interface Gate { kind: "question" | "permission"; payload: any }

const SCHEMA = `
CREATE TABLE IF NOT EXISTS repos (
  id INTEGER PRIMARY KEY, full_name TEXT UNIQUE NOT NULL, label TEXT NOT NULL,
  enabled INTEGER NOT NULL DEFAULT 1, created_at TEXT NOT NULL);
CREATE TABLE IF NOT EXISTS sessions (
  id TEXT PRIMARY KEY, repo TEXT NOT NULL, issue_number INTEGER NOT NULL,
  issue_title TEXT NOT NULL, issue_url TEXT NOT NULL, issue_body TEXT NOT NULL DEFAULT '', issue_author TEXT NOT NULL DEFAULT '',
  phase TEXT NOT NULL, prev_phase TEXT, waiting TEXT, claude_session_id TEXT,
  worktree TEXT, branch TEXT, base_ref TEXT, plan TEXT, design TEXT, summary TEXT,
  needs_design INTEGER NOT NULL DEFAULT 0, design_reason TEXT, error TEXT,
  cost_usd REAL NOT NULL DEFAULT 0, last_comment_id INTEGER NOT NULL DEFAULT 0,
  created_at TEXT NOT NULL, updated_at TEXT NOT NULL,
  UNIQUE (repo, issue_number));
CREATE TABLE IF NOT EXISTS events (
  id INTEGER PRIMARY KEY, session_id TEXT NOT NULL, ts TEXT NOT NULL, type TEXT NOT NULL, data TEXT NOT NULL);
CREATE INDEX IF NOT EXISTS events_session ON events (session_id, id);
CREATE TABLE IF NOT EXISTS gates (session_id TEXT PRIMARY KEY, kind TEXT NOT NULL, payload TEXT NOT NULL);
CREATE TABLE IF NOT EXISTS settings (key TEXT PRIMARY KEY, value TEXT NOT NULL);
`;

const now = () => new Date().toISOString();
const SESSION_COLS = new Set([
  "phase", "prev_phase", "waiting", "claude_session_id", "worktree", "branch", "base_ref", "plan", "design",
  "summary", "needs_design", "design_reason", "error", "cost_usd", "last_comment_id",
]);

export class Store {
  private db: DatabaseSync;
  constructor(path: string) {
    this.db = new DatabaseSync(path);
    this.db.exec("PRAGMA journal_mode = WAL;");
    this.db.exec(SCHEMA);
  }

  close() { this.db.close(); }

  // repos
  listRepos(): Repo[] { return this.db.prepare("SELECT * FROM repos ORDER BY full_name").all() as any; }
  addRepo(fullName: string, label: string): Repo {
    this.db.prepare("INSERT INTO repos (full_name, label, created_at) VALUES (?, ?, ?) ON CONFLICT (full_name) DO UPDATE SET label = excluded.label, enabled = 1")
      .run(fullName, label, now());
    return this.db.prepare("SELECT * FROM repos WHERE full_name = ?").get(fullName) as any;
  }
  setRepoEnabled(id: number, enabled: boolean) { this.db.prepare("UPDATE repos SET enabled = ? WHERE id = ?").run(enabled ? 1 : 0, id); }
  removeRepo(id: number) { this.db.prepare("DELETE FROM repos WHERE id = ?").run(id); }

  // sessions
  private view(row: any): SessionView | undefined {
    if (!row) return undefined;
    return { ...row, status: statusOf(row.phase, row.waiting), gate: this.getGate(row.id) };
  }
  listSessions(): SessionView[] {
    return (this.db.prepare("SELECT * FROM sessions ORDER BY updated_at DESC").all() as any[]).map((r) => this.view(r)!);
  }
  getSession(id: string): SessionView | undefined {
    return this.view(this.db.prepare("SELECT * FROM sessions WHERE id = ?").get(id));
  }
  findSession(repo: string, issueNumber: number): SessionView | undefined {
    return this.view(this.db.prepare("SELECT * FROM sessions WHERE repo = ? AND issue_number = ?").get(repo, issueNumber));
  }
  createSession(s: { repo: string; issue_number: number; issue_title: string; issue_url: string; issue_body: string; issue_author: string; last_comment_id?: number }): SessionView {
    const id = randomUUID().slice(0, 8);
    const t = now();
    this.db.prepare(`INSERT INTO sessions (id, repo, issue_number, issue_title, issue_url, issue_body, issue_author, phase, last_comment_id, created_at, updated_at)
      VALUES (?, ?, ?, ?, ?, ?, ?, 'queued', ?, ?, ?)`)
      .run(id, s.repo, s.issue_number, s.issue_title, s.issue_url, s.issue_body ?? "", s.issue_author ?? "", s.last_comment_id ?? 0, t, t);
    return this.getSession(id)!;
  }
  updateSession(id: string, patch: Partial<Session>): SessionView {
    const keys = Object.keys(patch).filter((k) => SESSION_COLS.has(k));
    if (keys.length) {
      const sql = `UPDATE sessions SET ${keys.map((k) => `${k} = ?`).join(", ")}, updated_at = ? WHERE id = ?`;
      this.db.prepare(sql).run(...keys.map((k) => (patch as any)[k] ?? null), now(), id);
    }
    return this.getSession(id)!;
  }
  deleteSession(id: string) {
    this.db.prepare("DELETE FROM events WHERE session_id = ?").run(id);
    this.db.prepare("DELETE FROM gates WHERE session_id = ?").run(id);
    this.db.prepare("DELETE FROM sessions WHERE id = ?").run(id);
  }

  // events
  addEvent(sessionId: string, type: string, data: unknown): EventRow {
    const ts = now();
    const r = this.db.prepare("INSERT INTO events (session_id, ts, type, data) VALUES (?, ?, ?, ?)").run(sessionId, ts, type, JSON.stringify(data ?? {}));
    return { id: Number(r.lastInsertRowid), session_id: sessionId, ts, type, data };
  }
  listEvents(sessionId: string, afterId = 0): EventRow[] {
    return (this.db.prepare("SELECT * FROM events WHERE session_id = ? AND id > ? ORDER BY id").all(sessionId, afterId) as any[])
      .map((r) => ({ ...r, data: JSON.parse(r.data) }));
  }

  // gates: the one thing a session is currently blocked on
  setGate(sessionId: string, gate: Gate) {
    this.db.prepare("INSERT OR REPLACE INTO gates (session_id, kind, payload) VALUES (?, ?, ?)").run(sessionId, gate.kind, JSON.stringify(gate.payload));
  }
  getGate(sessionId: string): Gate | null {
    const r = this.db.prepare("SELECT * FROM gates WHERE session_id = ?").get(sessionId) as any;
    return r ? { kind: r.kind, payload: JSON.parse(r.payload) } : null;
  }
  clearGate(sessionId: string) { this.db.prepare("DELETE FROM gates WHERE session_id = ?").run(sessionId); }

  // settings
  getSetting<T>(key: string, fallback: T): T {
    const r = this.db.prepare("SELECT value FROM settings WHERE key = ?").get(key) as any;
    return r ? (JSON.parse(r.value) as T) : fallback;
  }
  setSetting(key: string, value: unknown) {
    this.db.prepare("INSERT OR REPLACE INTO settings (key, value) VALUES (?, ?)").run(key, JSON.stringify(value));
  }
}

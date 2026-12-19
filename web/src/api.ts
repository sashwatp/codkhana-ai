import { useEffect, useRef } from "react";

export type Status = "needs_you" | "working" | "queued" | "complete" | "failed" | "stopped" | "interrupted";
export interface Gate { kind: "question" | "permission"; payload: any }
export interface Session {
  id: string; repo: string; issue_number: number; issue_title: string; issue_url: string; issue_body?: string; issue_author: string;
  phase: string; prev_phase: string | null; waiting: string | null; status: Status; gate: Gate | null;
  branch: string | null; worktree: string | null; plan?: string | null; design?: string | null; summary?: string | null;
  needs_design: number; design_reason: string | null; error: string | null; cost_usd: number; created_at: string; updated_at: string;
}
export interface FactoryEvent { id: number; session_id: string; ts: string; type: string; data: any }
export interface Repo { id: number; full_name: string; label: string; enabled: number }
export interface Settings {
  concurrency: number; pollSeconds: number; allowedLogins: string[]; artifacts: boolean; ghLogin: string | null; home: string;
  poller: { lastRun: string | null; lastError: string | null };
}
export type Update = { kind: "session"; session: Session } | { kind: "event"; event: FactoryEvent } | { kind: "deleted"; id: string };

async function call<T>(method: string, url: string, body?: unknown): Promise<T> {
  const res = await fetch(url, method === "GET" ? undefined : { method, headers: { "content-type": "application/json" }, body: JSON.stringify(body ?? {}) });
  const data = await res.json().catch(() => ({}));
  if (!res.ok) throw new Error(data.error ?? `Request failed (${res.status})`);
  return data as T;
}
export const api = {
  get: <T,>(url: string) => call<T>("GET", url),
  post: <T,>(url: string, body?: unknown) => call<T>("POST", url, body),
  put: <T,>(url: string, body?: unknown) => call<T>("PUT", url, body),
  patch: <T,>(url: string, body?: unknown) => call<T>("PATCH", url, body),
  del: <T,>(url: string) => call<T>("DELETE", url),
};

/** Subscribes to live updates from the server; reconnects on its own. */
export function useLive(onUpdate: (u: Update) => void, onReconnect?: () => void) {
  const cb = useRef(onUpdate); cb.current = onUpdate;
  const re = useRef(onReconnect); re.current = onReconnect;
  useEffect(() => {
    const es = new EventSource("/api/events");
    let opened = false;
    es.onopen = () => { if (opened) re.current?.(); opened = true; };
    es.onmessage = (m) => cb.current(JSON.parse(m.data));
    return () => es.close();
  }, []);
}

export function ago(iso: string): string {
  const s = Math.max(0, (Date.now() - new Date(iso).getTime()) / 1000);
  if (s < 60) return "just now";
  if (s < 3600) return `${Math.floor(s / 60)} min ago`;
  if (s < 86400) return `${Math.floor(s / 3600)} h ago`;
  return `${Math.floor(s / 86400)} d ago`;
}

/** One plain sentence saying what a session is doing or waiting for. */
export function headline(s: Session): string {
  if (s.waiting === "question") return "Asked you a question";
  if (s.waiting === "permission") return "Wants permission for a command";
  switch (s.phase) {
    case "queued": return "Waiting to start";
    case "planning": return "Writing the plan";
    case "plan_review": return "Plan ready for your review";
    case "designing": return "Writing the tech design";
    case "design_review": return "Tech design ready for your review";
    case "implementing": return "Implementing";
    case "complete": return "Done, on a local branch";
    case "failed": return "Failed";
    case "stopped": return "Stopped";
    case "interrupted": return "Interrupted by a restart";
    default: return s.phase;
  }
}
export const STATUS_LABEL: Record<Status, string> = {
  needs_you: "Needs you", working: "Working", queued: "Queued", complete: "Complete", failed: "Failed", stopped: "Stopped", interrupted: "Interrupted",
};

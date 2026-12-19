import { useCallback, useEffect, useState } from "react";
import { Link } from "react-router-dom";
import { ago, api, headline, useLive, type Repo, type Session } from "../api";

function Row({ s }: { s: Session }) {
  return (
    <li>
      <Link to={`/sessions/${s.id}`} className={`row sig-${s.status}`}>
        <span className="row-what">{headline(s)}</span>
        <span className="row-title">{s.issue_title}</span>
        <span className="row-meta">
          {s.repo} #{s.issue_number}
          <span className="row-time">{ago(s.updated_at)}</span>
        </span>
      </Link>
    </li>
  );
}

function Lane({ kind, title, hint, sessions, empty }: { kind: string; title: string; hint: string; sessions: Session[]; empty: string }) {
  return (
    <section className={`lane lane-${kind}`} aria-label={title}>
      <h2><span className="count">{sessions.length}</span>{title}</h2>
      <p className="lane-hint">{hint}</p>
      {sessions.length ? <ul className="rows">{sessions.map((s) => <Row key={s.id} s={s} />)}</ul> : <p className="empty">{empty}</p>}
    </section>
  );
}

export function Board() {
  const [sessions, setSessions] = useState<Session[] | null>(null);
  const [repos, setRepos] = useState<Repo[]>([]);
  const [url, setUrl] = useState("");
  const [error, setError] = useState("");
  const [, tick] = useState(0);

  const load = useCallback(() => {
    api.get<Session[]>("/api/sessions").then(setSessions).catch((e) => setError(e.message));
  }, []);
  useEffect(() => { load(); api.get<Repo[]>("/api/repos").then(setRepos).catch(() => {}); }, [load]);
  useEffect(() => { const t = setInterval(() => tick((n) => n + 1), 30_000); return () => clearInterval(t); }, []);
  useLive((u) => {
    if (u.kind === "session") setSessions((list) => (list ? [u.session, ...list.filter((s) => s.id !== u.session.id)] : list));
    if (u.kind === "deleted") setSessions((list) => list?.filter((s) => s.id !== u.id) ?? list);
  }, load);

  const all = sessions ?? [];
  const needs = all.filter((s) => s.status === "needs_you");
  const stalled = all.filter((s) => ["failed", "stopped", "interrupted"].includes(s.status));
  const working = all.filter((s) => s.status === "working" || s.status === "queued");
  const done = all.filter((s) => s.status === "complete");

  useEffect(() => {
    document.title = needs.length ? `(${needs.length}) Factory needs you` : "Factory";
    return () => { document.title = "Factory"; };
  }, [needs.length]);

  async function startFromUrl(e: React.FormEvent) {
    e.preventDefault();
    setError("");
    try { await api.post("/api/sessions", { url }); setUrl(""); load(); } catch (err: any) { setError(err.message); }
  }

  return (
    <main className="board">
      <form className="start" onSubmit={startFromUrl}>
        <label htmlFor="issue-url">Start a session from an issue</label>
        <input id="issue-url" value={url} onChange={(e) => setUrl(e.target.value)} placeholder="https://github.com/owner/repo/issues/123" />
        <button className="btn" disabled={!url.trim()}>Start session</button>
        {error && <p className="error" role="alert">{error}</p>}
      </form>

      {sessions && !all.length && (
        <p className="welcome">
          {repos.length
            ? <>Watching {repos.map((r) => r.full_name).join(", ")}. A session starts when an open issue gets the label <b>{repos[0].label}</b>.</>
            : <>No repositories are being watched yet. <Link to="/settings">Add a repository</Link> and the factory starts a session for each labelled issue.</>}
        </p>
      )}

      <div className="lanes">
        <div className="lane-stack">
          <Lane kind="needs" title="Needs you" hint="Blocked until you approve or answer." sessions={needs} empty="Nothing is waiting on you." />
          {stalled.length > 0 && <Lane kind="stalled" title="Stopped or failed" hint="Open one to resume it." sessions={stalled} empty="" />}
        </div>
        <Lane kind="working" title="Working" hint="Running on their own." sessions={working} empty="No sessions are running." />
        <Lane kind="done" title="Complete" hint="Finished, waiting for your next command." sessions={done} empty="Finished sessions appear here." />
      </div>
    </main>
  );
}

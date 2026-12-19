import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { Link, useNavigate, useParams } from "react-router-dom";
import { marked } from "marked";
import DOMPurify from "dompurify";
import { ago, api, headline, STATUS_LABEL, useLive, type FactoryEvent, type Session } from "../api";

function Markdown({ text }: { text: string }) {
  // Agent and issue text is untrusted: sanitise before it touches the page.
  const html = useMemo(() => DOMPurify.sanitize(marked.parse(text, { async: false, gfm: true }) as string), [text]);
  return <div className="md" dangerouslySetInnerHTML={{ __html: html }} />;
}

const STEPS = [
  { key: "plan", label: "Plan", phases: ["queued", "planning", "plan_review"] },
  { key: "design", label: "Tech design", phases: ["designing", "design_review"] },
  { key: "implement", label: "Implement", phases: ["implementing"] },
  { key: "done", label: "Complete", phases: ["complete"] },
];
function Steps({ s }: { s: Session }) {
  const phase = ["failed", "stopped", "interrupted"].includes(s.phase) ? s.prev_phase ?? "queued" : s.phase;
  const at = STEPS.findIndex((x) => x.phases.includes(phase));
  const skippedDesign = !s.design && at > 1;
  return (
    <ol className="steps" aria-label="Progress">
      {STEPS.map((x, i) => {
        const state = x.key === "design" && skippedDesign ? "skipped" : i < at || s.phase === "complete" ? "done" : i === at ? "now" : "next";
        return <li key={x.key} className={`step-${state}`} aria-current={state === "now" ? "step" : undefined}>{x.label}{state === "skipped" && " (not needed)"}</li>;
      })}
    </ol>
  );
}

function QuestionForm({ questions, onSubmit, busy }: { questions: any[]; onSubmit: (a: Record<string, string>) => void; busy: boolean }) {
  const [picked, setPicked] = useState<Record<number, string[]>>({});
  const [other, setOther] = useState<Record<number, string>>({});
  const answerFor = (i: number) => [...(picked[i] ?? []), other[i]?.trim()].filter(Boolean).join(", ");
  const complete = questions.every((_, i) => answerFor(i));
  return (
    <form className="question" onSubmit={(e) => { e.preventDefault(); onSubmit(Object.fromEntries(questions.map((q, i) => [q.question, answerFor(i)]))); }}>
      {questions.map((q, i) => (
        <fieldset key={i}>
          <legend>{q.question}</legend>
          {(q.options ?? []).map((o: any) => {
            const on = (picked[i] ?? []).includes(o.label);
            return (
              <label key={o.label} className={`option${on ? " on" : ""}`}>
                <input
                  type={q.multiSelect ? "checkbox" : "radio"} name={`q${i}`} checked={on}
                  onChange={() => setPicked((p) => ({ ...p, [i]: q.multiSelect ? (on ? p[i].filter((l) => l !== o.label) : [...(p[i] ?? []), o.label]) : [o.label] }))}
                />
                <span><b>{o.label}</b>{o.description && <small>{o.description}</small>}</span>
              </label>
            );
          })}
          <input className="other" placeholder="Or answer in your own words" value={other[i] ?? ""} onChange={(e) => setOther((p) => ({ ...p, [i]: e.target.value }))} aria-label={`Your own answer to: ${q.question}`} />
        </fieldset>
      ))}
      <button className="btn primary" disabled={!complete || busy}>Send answer</button>
    </form>
  );
}

function eventLine(e: FactoryEvent): { cls: string; label: string; body?: string; code?: boolean } | null {
  const d = e.data ?? {};
  switch (e.type) {
    case "phase": return { cls: "ev-phase", label: d.note ?? (d.from === d.phase ? "Continued with your answer" : `Moved to ${String(d.phase).replace("_", " ")}`), body: d.error };
    case "text": return { cls: "ev-text", label: "Agent", body: d.text };
    case "tool": return { cls: "ev-tool", label: d.name, body: d.summary, code: true };
    case "denied": return { cls: "ev-denied", label: `Blocked ${d.tool}`, body: `${d.summary}\n${d.message}`, code: true };
    case "question": return { cls: "ev-gate", label: "Asked you a question", body: (d.questions ?? []).map((q: any) => q.question).join("\n") };
    case "permission": return { cls: "ev-gate", label: `Asked permission: ${d.reason}`, body: d.summary, code: true };
    case "human": return { cls: "ev-human", label: `You${d.source === "github" ? ` (GitHub${d.author ? `, @${d.author}` : ""})` : ""}: ${d.action}`, body: d.text };
    case "comment": return { cls: "ev-note", label: `Posted to the issue: ${d.kind}` };
    case "note": return { cls: "ev-note", label: d.text };
    case "error": return { cls: "ev-denied", label: d.message };
    default: return null;
  }
}

function Activity({ events }: { events: FactoryEvent[] }) {
  const box = useRef<HTMLOListElement>(null);
  const stick = useRef(true);
  useEffect(() => { const el = box.current; if (el && stick.current) el.scrollTop = el.scrollHeight; }, [events.length]);
  return (
    <ol className="activity" ref={box} onScroll={(e) => { const el = e.currentTarget; stick.current = el.scrollHeight - el.scrollTop - el.clientHeight < 60; }}>
      {events.map((e) => {
        const l = eventLine(e);
        if (!l) return null;
        return (
          <li key={e.id} className={l.cls}>
            <span className="ev-head"><span>{l.label}</span><time dateTime={e.ts}>{new Date(e.ts).toLocaleTimeString([], { hour: "2-digit", minute: "2-digit" })}</time></span>
            {l.body && (l.code ? <code>{l.body}</code> : <p>{l.body.length > 600 ? `${l.body.slice(0, 600)}…` : l.body}</p>)}
          </li>
        );
      })}
    </ol>
  );
}

type Tab = "plan" | "design" | "result" | "issue";

export function SessionPage() {
  const { id } = useParams();
  const nav = useNavigate();
  const [s, setS] = useState<Session | null>(null);
  const [events, setEvents] = useState<FactoryEvent[]>([]);
  const [cloneDir, setCloneDir] = useState("");
  const [changes, setChanges] = useState<{ commits: string; stat: string; dirty: string } | null>(null);
  const [tab, setTab] = useState<Tab | null>(null);
  const [text, setText] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const [missing, setMissing] = useState(false);

  const load = useCallback(() => {
    api.get<{ session: Session; events: FactoryEvent[]; cloneDir: string }>(`/api/sessions/${id}`)
      .then((r) => { setS(r.session); setEvents(r.events); setCloneDir(r.cloneDir); })
      .catch(() => setMissing(true));
  }, [id]);
  useEffect(load, [load]);
  useLive((u) => {
    if (u.kind === "session" && u.session.id === id) setS(u.session);
    if (u.kind === "event" && u.event.session_id === id) setEvents((list) => (list.some((e) => e.id === u.event.id) ? list : [...list, u.event]));
    if (u.kind === "deleted" && u.id === id) nav("/");
  }, load);

  const phase = s?.phase;
  useEffect(() => { setTab(null); setText(""); setError(""); }, [phase, s?.waiting]);
  useEffect(() => {
    if (phase === "complete" || phase === "implementing") api.get<typeof changes>(`/api/sessions/${id}/changes`).then(setChanges).catch(() => {});
  }, [id, phase]);
  useEffect(() => { if (s) document.title = `${STATUS_LABEL[s.status]}: ${s.issue_title}`; return () => { document.title = "Factory"; }; }, [s?.status, s?.issue_title]);

  if (missing) return <main className="session"><p className="empty">This session no longer exists. <Link to="/">Back to the board</Link></p></main>;
  if (!s) return <main className="session" aria-busy="true" />;

  const act = async (path: string, body?: unknown) => {
    setBusy(true); setError("");
    try { await api.post(`/api/sessions/${s.id}/${path}`, body); setText(""); } catch (e: any) { setError(e.message); } finally { setBusy(false); }
  };
  const remove = async () => {
    if (!confirm("Delete this session and its worktree? Commits stay on the branch; uncommitted changes are lost.")) return;
    await api.del(`/api/sessions/${s.id}`); nav("/");
  };

  const review = s.phase === "plan_review" || s.phase === "design_review";
  const halted = ["failed", "stopped", "interrupted"].includes(s.phase);
  const running = !halted && s.phase !== "complete";
  const auto: Tab = s.phase === "design_review" || (s.phase === "designing" && s.design) ? "design" : s.summary && (s.phase === "complete" || s.phase === "implementing") ? "result" : s.plan ? "plan" : "issue";
  const shown = tab ?? auto;
  const docs: Record<Tab, { label: string; text: string | null | undefined }> = {
    plan: { label: "Plan", text: s.plan }, design: { label: "Tech design", text: s.design }, result: { label: "Result", text: s.summary },
    issue: { label: "Issue", text: s.issue_body || "_This issue has no description._" },
  };

  return (
    <main className="session">
      <header className={`session-head sig-${s.status}`}>
        <div>
          <p className="crumb"><Link to="/">Board</Link> / <a href={s.issue_url} target="_blank" rel="noreferrer">{s.repo} #{s.issue_number}</a></p>
          <h1>{s.issue_title}</h1>
          <p className="state"><span className={`chip sig-${s.status}`}>{STATUS_LABEL[s.status]}</span> {headline(s)}, {ago(s.updated_at)}</p>
        </div>
        <div className="head-actions">
          {running && <button className="btn quiet" disabled={busy} onClick={() => act("stop")}>Stop session</button>}
          {halted && <button className="btn primary" disabled={busy} onClick={() => act("resume")}>Resume session</button>}
          <button className="btn quiet danger" onClick={remove}>Delete session</button>
        </div>
      </header>
      <Steps s={s} />

      <div className="panes">
        <div className="pane-main">
          {error && <p className="error" role="alert">{error}</p>}

          {s.phase === "failed" && <section className="callout sig-failed"><h2>This session failed</h2><pre>{s.error}</pre><p>Resume it to pick up where it stopped.</p></section>}

          {s.waiting === "question" && s.gate && (
            <section className="callout sig-needs_you">
              <h2>The agent needs an answer to continue</h2>
              <QuestionForm questions={s.gate.payload.questions ?? []} busy={busy} onSubmit={(answers) => act("answer", { answers })} />
            </section>
          )}

          {s.waiting === "permission" && s.gate && (
            <section className="callout sig-needs_you">
              <h2>The agent {s.gate.payload.reason}</h2>
              <pre>{s.gate.payload.summary}</pre>
              <label className="field">If you refuse, tell it what to do instead (optional)
                <input value={text} onChange={(e) => setText(e.target.value)} />
              </label>
              <div className="actions">
                <button className="btn primary" disabled={busy} onClick={() => act("approve")}>Allow this once</button>
                <button className="btn" disabled={busy} onClick={() => act("deny", { text })}>Refuse</button>
              </div>
            </section>
          )}

          <div className="tabs" role="tablist">
            {(Object.keys(docs) as Tab[]).filter((k) => docs[k].text).map((k) => (
              <button key={k} role="tab" aria-selected={shown === k} onClick={() => setTab(k)}>{docs[k].label}</button>
            ))}
          </div>
          <article className="doc" role="tabpanel">
            {docs[shown].text ? <Markdown text={docs[shown].text!} /> : <p className="empty">Nothing here yet.</p>}
          </article>

          {(s.phase === "complete" || s.phase === "implementing") && changes && (changes.commits || changes.dirty) && (
            <section className="changes">
              <h2>Changes on <code>{s.branch}</code></h2>
              {changes.commits && <pre>{changes.commits}</pre>}
              {changes.stat && <pre>{changes.stat}</pre>}
              {changes.dirty && <><p className="help">Not committed yet:</p><pre>{changes.dirty}</pre></>}
              {s.phase === "complete" && <>
                <p className="help">Nothing was pushed. To bring the branch into your own checkout:</p>
                <pre>{`git fetch ${cloneDir} ${s.branch}:${s.branch}\ngit switch ${s.branch}`}</pre>
              </>}
            </section>
          )}

          {review && (
            <section className="decide review">
              {s.phase === "plan_review" && (
                <p className="verdict">
                  The agent says a tech design is <b>{s.needs_design ? "worth doing first" : "not needed"}</b>{s.design_reason ? `: ${s.design_reason}` : "."}
                </p>
              )}
              <div className="actions">
                {s.phase === "plan_review" ? <>
                  <button className={`btn ${s.needs_design ? "" : "primary"}`} disabled={busy} onClick={() => act("approve", { design: false })}>Approve and implement</button>
                  <button className={`btn ${s.needs_design ? "primary" : ""}`} disabled={busy} onClick={() => act("approve", { design: true })}>Approve, tech design first</button>
                </> : <button className="btn primary" disabled={busy} onClick={() => act("approve")}>Approve and implement</button>}
              </div>
              <form onSubmit={(e) => { e.preventDefault(); act("message", { text }); }}>
                <label className="field">Or say what to change
                  <textarea rows={3} value={text} onChange={(e) => setText(e.target.value)} placeholder={s.phase === "plan_review" ? "Keep the existing API and add a test for the empty case" : "Use the existing queue instead of a new table"} />
                </label>
                <button className="btn" disabled={busy || !text.trim()}>Request changes</button>
              </form>
            </section>
          )}

          {s.phase === "complete" && (
            <form className="decide" onSubmit={(e) => { e.preventDefault(); act("message", { text }); }}>
              <label className="field">Give the agent a follow-up
                <textarea rows={3} value={text} onChange={(e) => setText(e.target.value)} placeholder="Rename the helper and add a changelog entry" />
              </label>
              <button className="btn primary" disabled={busy || !text.trim()}>Send to agent</button>
            </form>
          )}
        </div>

        <aside className="pane-side" aria-label="Activity">
          <h2>Activity</h2>
          <Activity events={events} />
          <p className="help">{s.branch ? <>Branch <code>{s.branch}</code>. </> : null}Agent cost so far ${s.cost_usd.toFixed(2)}.</p>
        </aside>
      </div>
    </main>
  );
}

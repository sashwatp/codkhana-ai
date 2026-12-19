import { useEffect, useState } from "react";
import { ago, api, type Repo, type Settings } from "../api";

export function SettingsPage() {
  const [repos, setRepos] = useState<Repo[]>([]);
  const [settings, setSettings] = useState<Settings | null>(null);
  const [name, setName] = useState("");
  const [label, setLabel] = useState("factory");
  const [logins, setLogins] = useState("");
  const [error, setError] = useState("");
  const [saved, setSaved] = useState("");

  const load = () => {
    api.get<Repo[]>("/api/repos").then(setRepos);
    api.get<Settings>("/api/settings").then((s) => { setSettings(s); setLogins(s.allowedLogins.join(", ")); });
  };
  useEffect(load, []);
  const guard = async (fn: () => Promise<unknown>) => { setError(""); try { await fn(); load(); } catch (e: any) { setError(e.message); } };

  async function save(e: React.FormEvent<HTMLFormElement>) {
    e.preventDefault();
    const f = new FormData(e.currentTarget);
    await guard(async () => {
      await api.put("/api/settings", {
        concurrency: Number(f.get("concurrency")), pollSeconds: Number(f.get("pollSeconds")),
        allowedLogins: logins.split(/[,\s]+/).filter(Boolean),
        artifacts: f.get("artifacts") === "on",
      });
      setSaved("Settings saved");
      setTimeout(() => setSaved(""), 2500);
    });
  }

  return (
    <main className="settings">
      <h1>Repositories and settings</h1>
      {error && <p className="error" role="alert">{error}</p>}

      <section>
        <h2>Watched repositories</h2>
        <p className="help">An open issue starts a session only when it carries the repository's label. Adding the label is your go signal.</p>
        {repos.length > 0 && (
          <table>
            <thead><tr><th>Repository</th><th>Label</th><th>Watching</th><th /></tr></thead>
            <tbody>
              {repos.map((r) => (
                <tr key={r.id}>
                  <td>{r.full_name}</td>
                  <td><span className="tag">{r.label}</span></td>
                  <td>
                    <label className="switch">
                      <input type="checkbox" checked={!!r.enabled} onChange={(e) => guard(() => api.patch(`/api/repos/${r.id}`, { enabled: e.target.checked }))} />
                      {r.enabled ? "On" : "Paused"}
                    </label>
                  </td>
                  <td><button className="btn quiet" onClick={() => guard(() => api.del(`/api/repos/${r.id}`))}>Remove</button></td>
                </tr>
              ))}
            </tbody>
          </table>
        )}
        <form className="inline" onSubmit={(e) => { e.preventDefault(); guard(async () => { await api.post("/api/repos", { full_name: name, label }); setName(""); }); }}>
          <label>Repository<input value={name} onChange={(e) => setName(e.target.value)} placeholder="owner/repo" required /></label>
          <label>Label<input value={label} onChange={(e) => setLabel(e.target.value)} required /></label>
          <button className="btn">Add repository</button>
        </form>
      </section>

      {settings && (
        <section>
          <h2>How the factory runs</h2>
          <form className="stack" onSubmit={save}>
            <label>
              Who can approve from GitHub comments
              <input value={logins} onChange={(e) => setLogins(e.target.value)} placeholder={settings.ghLogin ?? "github-username"} />
              <span className="help">GitHub usernames, separated by commas. Left empty, only {settings.ghLogin ? <b>{settings.ghLogin}</b> : "the signed-in gh account"} is obeyed. Comments from anyone else are ignored.</span>
            </label>
            <label>
              Sessions running at once
              <input name="concurrency" type="number" min={1} max={10} defaultValue={settings.concurrency} />
            </label>
            <label>
              Seconds between GitHub checks
              <input name="pollSeconds" type="number" min={15} max={3600} defaultValue={settings.pollSeconds} />
            </label>
            <label className="check">
              <span className="switch"><input name="artifacts" type="checkbox" defaultChecked={settings.artifacts} /> Let agents publish Claude artifacts</span>
              <span className="help">For mocks and design boards. A session can publish a new page, private to your Claude account, from its own mock folder without asking; it asks before changing or reading your other artifacts. Off, sessions change nothing outside this computer except the issue comments.</span>
            </label>
            <div className="actions">
              <button className="btn">Save settings</button>
              <button type="button" className="btn quiet" onClick={() => guard(() => api.post("/api/poll"))}>Check GitHub now</button>
              {saved && <span className="ok" role="status">{saved}</span>}
            </div>
          </form>
          <p className="help">
            {settings.poller.lastRun ? `Last checked GitHub ${ago(settings.poller.lastRun)}.` : "GitHub has not been checked yet."} Clones and worktrees live in <code>{settings.home}</code>.
          </p>
          {settings.poller.lastError && <pre className="error">{settings.poller.lastError}</pre>}
        </section>
      )}
    </main>
  );
}

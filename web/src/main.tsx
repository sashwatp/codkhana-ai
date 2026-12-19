import { useEffect, useState } from "react";
import { createRoot } from "react-dom/client";
import { BrowserRouter, NavLink, Route, Routes } from "react-router-dom";
import "./styles.css";
import { Board } from "./pages/Board";
import { SessionPage } from "./pages/Session";
import { SettingsPage } from "./pages/Settings";

type Theme = "light" | "dark";
// Your last choice wins; before you make one, the dashboard follows the system setting.
const savedTheme = (): Theme => {
  const saved = localStorage.getItem("theme");
  if (saved === "light" || saved === "dark") return saved;
  return window.matchMedia("(prefers-color-scheme: dark)").matches ? "dark" : "light";
};
document.documentElement.dataset.theme = savedTheme(); // before the first paint

function App() {
  const [theme, setTheme] = useState<Theme>(savedTheme);
  useEffect(() => { document.documentElement.dataset.theme = theme; }, [theme]);
  const flip = () => { const next: Theme = theme === "dark" ? "light" : "dark"; localStorage.setItem("theme", next); setTheme(next); };
  return (
    <BrowserRouter>
      <header className="top">
        <NavLink to="/" className="brand">
          <span className="lamps" aria-hidden="true"><i className="lamp amber" /><i className="lamp blue" /><i className="lamp green" /></span>
          Codkhana Factory
        </NavLink>
        <div className="top-right">
          <nav>
            <NavLink to="/" end>Board</NavLink>
            <NavLink to="/settings">Repositories and settings</NavLink>
          </nav>
          <button type="button" className="theme" onClick={flip}>{theme === "dark" ? "Light mode" : "Dark mode"}</button>
        </div>
      </header>
      <Routes>
        <Route path="/" element={<Board />} />
        <Route path="/sessions/:id" element={<SessionPage />} />
        <Route path="/settings" element={<SettingsPage />} />
      </Routes>
    </BrowserRouter>
  );
}

createRoot(document.getElementById("root")!).render(<App />);

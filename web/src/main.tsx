import { createRoot } from "react-dom/client";
import { BrowserRouter, NavLink, Route, Routes } from "react-router-dom";
import "./styles.css";
import { Board } from "./pages/Board";
import { SessionPage } from "./pages/Session";
import { SettingsPage } from "./pages/Settings";

function App() {
  return (
    <BrowserRouter>
      <header className="top">
        <NavLink to="/" className="brand">
          <span className="lamps" aria-hidden="true"><i className="lamp amber" /><i className="lamp blue" /><i className="lamp green" /></span>
          Codkhana Factory
        </NavLink>
        <nav>
          <NavLink to="/" end>Board</NavLink>
          <NavLink to="/settings">Repositories and settings</NavLink>
        </nav>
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

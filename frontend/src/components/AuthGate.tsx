import { useState } from "react";
import { CloudOff, Compass } from "lucide-react";
import { api } from "../api";
import { blocker, OfflineError, useConnection, type Blocker } from "../connection";
import type { User } from "../types";
import { Said } from "./OfflineBanner";

/** Why nobody can log in right now (see blocker() in connection.ts). */
const WHY: Record<Blocker, string> = {
  offline: "You're offline. Log in once you have signal; after that, Overview and Plan stay readable without it.",
  down: "The server is down. Log in once it's back.",
  gate: "A sign-in or block page is in the way. Reload to see it.",
  cookies: "The server refuses this site's cookies. Clear this site's data in your browser's settings, then log in.",
};

export default function AuthGate({ onLogin, onSend }: {
  onLogin: (user: User) => void;
  /** The form is on its way (true), or has been answered. */
  onSend: (out: boolean) => void;
}) {
  const [mode, setMode] = useState<"login" | "signup">("login");
  const [email, setEmail] = useState("");
  const [password, setPassword] = useState("");
  const [displayName, setDisplayName] = useState("");
  const [error, setError] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);
  const [offlineNote, setOfflineNote] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const conn = useConnection();
  const why = blocker(conn);

  async function submit(e: React.FormEvent) {
    // The submit event itself is what a password manager watches, so it has to happen — the
    // default navigation is all that's cancelled here.
    e.preventDefault();
    setError(null);
    setNotice(null);
    setOfflineNote(null);
    if (!email || !password) return setError("Email and password are required");
    setBusy(true);
    onSend(true);
    try {
      if (mode === "login") {
        const r = await api.post<{ user: User }>("/auth/login", { email, password });
        onLogin(r.user);
      } else {
        await api.post("/auth/signup", { email, password, display_name: displayName });
        setNotice("Account created — an admin needs to approve it before you can log in.");
        setMode("login");
      }
    } catch (e: any) {
      // No connection, or something other than TripPlanner answered (a proxy's error page): the
      // browser's own "Failed to fetch" / "Load failed" would say nothing useful. A state, said in
      // ink like the note above, not in the red of a wrong password.
      if (e instanceof OfflineError) setOfflineNote(`TripPlanner can't be reached, so you can't ${mode === "login" ? "log in" : "sign up"} yet.`);
      else setError(e.message);
    } finally {
      onSend(false);
      setBusy(false);
    }
  }

  function switchTo(next: "login" | "signup") {
    setMode(next);
    setError(null);
    setNotice(null);
    setOfflineNote(null);
  }

  return (
    <div className="pad auth-screen">
      <div className="auth-brand">
        <Compass size={26} className="brand-mark" aria-hidden="true" />
        <h1>TripPlanner</h1>
        <p className="auth-tagline">The places you chose, day by day — with now marked.</p>
      </div>
      <h2>{mode === "login" ? "Log in" : "Sign up"}</h2>
      {/* A state, not an error: ink, an icon and the word (the session lives on the server). */}
      {conn.offline && (
        <p className="hint icon-line">
          <CloudOff size={14} aria-hidden="true" /> <span>{WHY[why]}</span>
          {why === "gate" && <button type="button" className="inline" onClick={() => window.location.reload()}>Reload</button>}
        </p>
      )}
      {/*
        A real <form> with a submit button and named, autocomplete-tagged fields. iOS Safari
        only offers to save a password — and only fills one back in, including in an installed
        PWA — when it sees a form submitted with a field that says it is the username and one
        that says it is the password. Buttons that aren't the submit say so explicitly:
        inside a form a bare <button> is a submit button.
      */}
      <form onSubmit={submit}>
        {mode === "signup" && (
          <label className="block">Display name
            <input
              name="name" autoComplete="name" dir="auto"
              value={displayName} onChange={(e) => setDisplayName(e.target.value)}
            />
          </label>
        )}
        <label className="block">Email
          <input
            type="email" name="email" autoComplete="username" inputMode="email"
            autoCapitalize="none" autoCorrect="off" spellCheck={false}
            value={email} onChange={(e) => setEmail(e.target.value)}
          />
        </label>
        <label className="block">Password
          <input
            type="password" name="password"
            // Asking for the saved one on the way in, and offering to save a new one on the
            // way up: the same attribute says both, depending on which it is.
            autoComplete={mode === "login" ? "current-password" : "new-password"}
            value={password} onChange={(e) => setPassword(e.target.value)}
          />
        </label>
        {error && <div className="alert">{error}</div>}
        {offlineNote && conn.offline && (
          <p className="hint icon-line">
            <CloudOff size={14} aria-hidden="true" /> <Said>{offlineNote}</Said>
          </p>
        )}
        {notice && <p className="hint">{notice}</p>}
        <button className="primary" type="submit" disabled={busy}>
          {busy ? "…" : mode === "login" ? "Log in" : "Sign up"}
        </button>
      </form>
      <p className="hint">
        {mode === "login" ? (
          <>No account? <button type="button" className="inline" onClick={() => switchTo("signup")}>Sign up</button></>
        ) : (
          <>Already have an account? <button type="button" className="inline" onClick={() => switchTo("login")}>Log in</button></>
        )}
      </p>
    </div>
  );
}

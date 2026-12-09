import { Component, type ErrorInfo, type ReactNode } from "react";
import { RotateCcw, TriangleAlert, WifiOff } from "lucide-react";
import { looksOffline } from "../lazyPage";

type Props = {
  children: ReactNode;
  onReset?: () => void;
  /** Shown instead of the crash card, for a part of a page (the day map). */
  fallback?: (error: Error) => ReactNode;
};
type State = { error: Error | null };

/**
 * One component throwing used to blank the whole app, which on a phone abroad looks exactly like
 * "the server is gone". This keeps a failure inside the page that caused it: the header, the tab
 * bar and every other page keep working, and the message says what is actually true, which is that
 * nothing saved was lost (every save is its own request; a render crash can't undo one).
 */
export default class ErrorBoundary extends Component<Props, State> {
  state: State = { error: null };
  private listening = false;
  private onConnection = () => this.forceUpdate();

  static getDerivedStateFromError(error: Error): State {
    return { error };
  }

  componentDidCatch(error: Error, info: ErrorInfo) {
    console.error("Page crashed:", error, info.componentStack);
  }

  componentDidMount() { this.follow(); }
  componentDidUpdate() { this.follow(); }
  componentWillUnmount() { this.follow(true); }

  /** While a page's code couldn't be fetched, its wording follows the connection as it changes. */
  private follow(stop = false) {
    const want = !stop && this.state.error?.name === "ChunkLoadError";
    if (want === this.listening) return;
    if (want) {
      window.addEventListener("online", this.onConnection);
      window.addEventListener("offline", this.onConnection);
    } else {
      window.removeEventListener("online", this.onConnection);
      window.removeEventListener("offline", this.onConnection);
    }
    this.listening = want;
  }

  render() {
    const { error } = this.state;
    if (!error) return this.props.children;
    if (this.props.fallback) return this.props.fallback(error);
    const back = this.props.onReset && (() => { this.setState({ error: null }); this.props.onReset?.(); });
    return (
      <div className="pad narrow">
        {/* A page whose code couldn't be fetched isn't a crash: say what's true and how to fix it. */}
        {error.name === "ChunkLoadError" ? (
          <PageNotice offline={looksOffline()} onBack={back} />
        ) : (
          <div className="crash-card" role="alert">
            <h2 className="icon-line"><TriangleAlert size={18} /> This page hit a problem</h2>
            <p>Your trip is safe: nothing you saved was lost, and the other pages still work.</p>
            <p className="hint crash-detail">{error.message || String(error)}</p>
            <CardActions onBack={back} />
          </div>
        )}
      </div>
    );
  }
}

/**
 * A page whose code isn't on the phone. It's news, not a fault, so the heading is ink rather
 * than stamp red. Exported for the kitchen sink.
 */
export function PageNotice({ offline, onBack }: { offline: boolean; onBack?: () => void }) {
  return (
    <div className="crash-card notice" role="alert">
      {offline ? (
        <>
          <h2 className="icon-line"><WifiOff size={18} /> Not on this phone yet</h2>
          <p>You're offline, and this page hasn't been downloaded yet. Connect, then tap Reload.</p>
        </>
      ) : (
        <>
          <h2 className="icon-line"><RotateCcw size={18} /> Reload to open this page</h2>
          <p>TripPlanner was updated while the app was open, or the connection dropped. Reload to get this page — nothing you saved is lost.</p>
        </>
      )}
      <CardActions onBack={onBack} />
    </div>
  );
}

function CardActions({ onBack }: { onBack?: () => void }) {
  return (
    <div className="row wrap">
      <button className="primary btn-icon" onClick={() => window.location.reload()}>
        <RotateCcw size={14} /> Reload
      </button>
      {onBack && <button onClick={onBack}>Back to Overview</button>}
    </div>
  );
}

import { Component, type ErrorInfo, type ReactNode } from "react";
import { RotateCcw, TriangleAlert } from "lucide-react";

type Props = { children: ReactNode; onReset?: () => void };
type State = { error: Error | null };

/**
 * One component throwing used to blank the whole app, which on a phone abroad looks exactly like
 * "the server is gone". This keeps a failure inside the page that caused it: the header, the tab
 * bar and every other page keep working, and the message says what is actually true, which is that
 * nothing saved was lost (every save is its own request; a render crash can't undo one).
 */
export default class ErrorBoundary extends Component<Props, State> {
  state: State = { error: null };

  static getDerivedStateFromError(error: Error): State {
    return { error };
  }

  componentDidCatch(error: Error, info: ErrorInfo) {
    console.error("Page crashed:", error, info.componentStack);
  }

  render() {
    const { error } = this.state;
    if (!error) return this.props.children;
    return (
      <div className="pad narrow">
        <div className="crash-card" role="alert">
          <h2 className="icon-line"><TriangleAlert size={18} /> This page hit a problem</h2>
          <p>Your trip is safe: nothing you saved was lost, and the other pages still work.</p>
          <p className="hint crash-detail">{error.message || String(error)}</p>
          <div className="row wrap">
            <button className="primary btn-icon" onClick={() => window.location.reload()}>
              <RotateCcw size={14} /> Reload
            </button>
            {this.props.onReset && (
              <button onClick={() => { this.setState({ error: null }); this.props.onReset?.(); }}>
                Back to Overview
              </button>
            )}
          </div>
        </div>
      </div>
    );
  }
}

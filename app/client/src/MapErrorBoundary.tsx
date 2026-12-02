import { Component, type ReactNode } from "react";

// Error boundary so a render-time bug (bad query response shape, etc.)
// shows a recoverable message instead of blanking the whole tab.
export class MapErrorBoundary extends Component<{ children: ReactNode }, { error: Error | null }> {
  state = { error: null as Error | null };
  static getDerivedStateFromError(error: Error) { return { error }; }
  componentDidCatch(err: Error) { console.error("ExplorerMap render error:", err); }
  render() {
    if (this.state.error) {
      return (
        <div className="card error" style={{ margin: 16 }}>
          Explorer map crashed: {this.state.error.message}.
          <button
            className="theme-toggle"
            style={{ marginLeft: 12 }}
            onClick={() => this.setState({ error: null })}
          >
            Retry
          </button>
        </div>
      );
    }
    return this.props.children;
  }
}

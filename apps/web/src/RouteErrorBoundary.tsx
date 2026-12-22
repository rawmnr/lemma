import { Component, type ReactNode } from "react";

interface Props {
  children: ReactNode;
}

interface State {
  failed: boolean;
}

/** Keeps failed lazy route chunks from taking down the shared app shell. */
export class RouteErrorBoundary extends Component<Props, State> {
  override state: State = { failed: false };

  static getDerivedStateFromError(): State {
    return { failed: true };
  }

  override render() {
    if (this.state.failed) {
      return (
        <div className="editorial-page" role="alert">
          <div className="intro">
            <div className="kicker">Page unavailable</div>
            <h1 className="editorial-title">This page couldn’t load</h1>
            <p className="lede">
              Reload the app to try loading this page again.
            </p>
            <button
              type="button"
              className="secondary"
              onClick={() => window.location.reload()}
            >
              Reload app
            </button>
          </div>
        </div>
      );
    }
    return this.props.children;
  }
}

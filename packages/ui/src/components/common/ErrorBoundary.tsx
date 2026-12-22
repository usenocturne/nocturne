import { Component, Suspense, type ReactNode } from "react";

interface ErrorBoundaryProps {
  children: ReactNode;
  fallback?: ReactNode;
  resetKeys?: readonly unknown[];
}

interface ErrorBoundaryState {
  hasError: boolean;
}

const NO_RESET_KEYS: readonly unknown[] = [];

const haveKeysChanged = (
  previous: readonly unknown[],
  current: readonly unknown[],
) =>
  previous.length !== current.length ||
  previous.some((key, index) => !Object.is(key, current[index]));

export class ErrorBoundary extends Component<
  ErrorBoundaryProps,
  ErrorBoundaryState
> {
  state: ErrorBoundaryState = { hasError: false };

  static getDerivedStateFromError(): ErrorBoundaryState {
    return { hasError: true };
  }

  componentDidUpdate(
    previousProps: ErrorBoundaryProps,
    previousState: ErrorBoundaryState,
  ) {
    if (
      this.state.hasError &&
      previousState.hasError &&
      haveKeysChanged(
        previousProps.resetKeys ?? NO_RESET_KEYS,
        this.props.resetKeys ?? NO_RESET_KEYS,
      )
    ) {
      this.setState({ hasError: false });
    }
  }

  render() {
    return this.state.hasError
      ? (this.props.fallback ?? null)
      : this.props.children;
  }
}

interface LazyBoundaryProps {
  children: ReactNode;
  loadingFallback?: ReactNode;
  errorFallback?: ReactNode;
  resetKeys?: readonly unknown[];
}

export const LazyBoundary = ({
  children,
  loadingFallback = null,
  errorFallback = null,
  resetKeys,
}: LazyBoundaryProps) => (
  <ErrorBoundary fallback={errorFallback} resetKeys={resetKeys}>
    <Suspense fallback={loadingFallback}>{children}</Suspense>
  </ErrorBoundary>
);

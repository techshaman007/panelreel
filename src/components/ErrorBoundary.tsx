/**
 * @fileoverview Top-level React error boundary that records fatal render errors to
 * `logs/panelreel-debug.log` via {@link crashLogger} and provides crash log download,
 * in-place recovery (`Try Recovering`), or full studio reload.
 */
import React from 'react';
import { AlertTriangle, Download, RotateCcw } from 'lucide-react';
import { crashLogger } from '../utils/crashLogger';

interface ErrorBoundaryState {
  hasError: boolean;
  errorMessage: string;
}

export class ErrorBoundary extends React.Component<
  { children: React.ReactNode },
  ErrorBoundaryState
> {
  constructor(props: { children: React.ReactNode }) {
    super(props);
    this.state = { hasError: false, errorMessage: '' };
  }

  static getDerivedStateFromError(error: Error): ErrorBoundaryState {
    return {
      hasError: true,
      errorMessage: error?.message || 'An unexpected rendering error occurred.',
    };
  }

  componentDidCatch(error: Error, info: React.ErrorInfo): void {
    crashLogger.log('fatal', 'react.errorBoundary', error.message || 'React crash', {
      name: error.name,
      stack: error.stack?.slice(0, 900),
      componentStack: info.componentStack?.slice(0, 900),
    });
    crashLogger.flushNow(true);
  }

  render() {
    if (this.state.hasError) {
      return (
        <div className="min-h-screen bg-[#09090B] text-[#F4F4F6] flex items-center justify-center p-6">
          <div className="max-w-lg w-full rounded-xl border border-red-500/30 bg-[#111216] p-6 space-y-4">
            <div className="flex items-start gap-3">
              <div className="flex h-10 w-10 shrink-0 items-center justify-center rounded-lg border border-red-500/30 bg-red-950/40 text-red-400">
                <AlertTriangle className="h-5 w-5" aria-hidden="true" />
              </div>
              <div className="space-y-1 min-w-0">
                <h1 className="font-display text-lg font-semibold text-white">
                  Studio encountered an unexpected error
                </h1>
                <p className="text-xs text-[#959BA9] leading-relaxed">
                  The crash trace has been written to <code className="text-[#F2C77D]">logs/panelreel-debug.log</code>. You can download the full debug log or reload safely.
                </p>
              </div>
            </div>

            <div className="rounded-lg border border-white/[0.08] bg-[#0B0C0F] px-3.5 py-2.5 font-mono text-[11px] text-red-300 break-words">
              {this.state.errorMessage}
            </div>

            <div className="flex flex-wrap items-center gap-2.5 pt-1">
              <button
                type="button"
                onClick={() => void crashLogger.downloadDebugLogFile()}
                className="flex items-center gap-1.5 rounded-lg border border-[#D99B43]/45 bg-[#D99B43]/15 px-3.5 py-2 text-xs font-semibold text-[#F5DFB8] hover:bg-[#D99B43]/25 transition-colors cursor-pointer"
              >
                <Download className="h-3.5 w-3.5" aria-hidden="true" />
                <span>Download Crash Log (.log)</span>
              </button>
              <button
                type="button"
                onClick={() => this.setState({ hasError: false, errorMessage: '' })}
                className="flex items-center gap-1.5 rounded-lg border border-white/[0.14] bg-white/[0.04] px-3.5 py-2 text-xs font-medium text-[#E5E7EB] hover:bg-white/[0.09] transition-colors cursor-pointer"
              >
                <span>Try Recovering</span>
              </button>
              <button
                type="button"
                onClick={() => window.location.reload()}
                className="flex items-center gap-1.5 rounded-lg bg-white px-4 py-2 text-xs font-semibold text-[#09090B] hover:bg-[#E5E7EB] transition-colors cursor-pointer"
              >
                <RotateCcw className="h-3.5 w-3.5" aria-hidden="true" />
                <span>Reload Studio</span>
              </button>
            </div>
          </div>
        </div>
      );
    }

    return this.props.children;
  }
}

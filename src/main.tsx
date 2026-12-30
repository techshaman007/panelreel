/**
 * @fileoverview Application entry point.
 *
 * Installs global window/unhandled-rejection crash logging before mounting the React
 * root inside {@link ErrorBoundary} so startup errors are captured in `logs/panelreel-debug.log`.
 */
import { createRoot } from 'react-dom/client';
import App from './App.tsx';
import { ErrorBoundary } from './components/ErrorBoundary.tsx';
import { crashLogger } from './utils/crashLogger.ts';
import './index.css';

crashLogger.installGlobalHandlers();

createRoot(document.getElementById('root')!).render(
  <ErrorBoundary>
    <App />
  </ErrorBoundary>
);

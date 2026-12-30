/**
 * @fileoverview Global browser crash and diagnostic logger (`crashLogger`).
 *
 * Captures `window.error`, `unhandledrejection`, React ErrorBoundary traces, and structured
 * pipeline events. Debounces `localStorage` writes for `info`/`warn`, flushes synchronously on
 * `error`/`fatal` and `pagehide`, serializes `DOMException`/error-like objects safely, and
 * uploads to `POST /api/debug-log` (`logs/panelreel-debug.log`) in 48KB chunks.
 */
export type CrashLogLevel = 'info' | 'warn' | 'error' | 'fatal';

export interface CrashLogEntry {
  ts: string;
  level: CrashLogLevel;
  scope: string;
  message: string;
  heapMb?: number;
  meta?: Record<string, unknown>;
}

const STORAGE_KEY = 'panelreel_crash_log_v1';
const MAX_LOCAL_ENTRIES = 350;
const FLUSH_DEBOUNCE_MS = 1200;

interface PerformanceMemoryLike {
  usedJSHeapSize?: number;
  totalJSHeapSize?: number;
  jsHeapSizeLimit?: number;
}

function sampleHeapMb(): number | undefined {
  if (typeof performance === 'undefined') return undefined;
  const mem = (performance as Performance & { memory?: PerformanceMemoryLike }).memory;
  if (!mem || typeof mem.usedJSHeapSize !== 'number') return undefined;
  return Math.round((mem.usedJSHeapSize / (1024 * 1024)) * 10) / 10;
}

function safeSerializeMeta(meta?: Record<string, unknown>): Record<string, unknown> | undefined {
  if (!meta) return undefined;
  const out: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(meta)) {
    if (v === undefined) continue;
    if (v instanceof Error || (typeof v === 'object' && v !== null && 'name' in v && 'message' in v)) {
      const errObj = v as { name?: unknown; message?: unknown; stack?: unknown };
      out[k] = {
        name: String(errObj.name ?? 'Error'),
        message: String(errObj.message ?? ''),
        stack: typeof errObj.stack === 'string' ? errObj.stack.slice(0, 600) : undefined,
      };
    } else if (typeof v === 'string') {
      out[k] = v.length > 400 ? `${v.slice(0, 400)}…` : v;
    } else if (typeof v === 'number' || typeof v === 'boolean' || v === null) {
      out[k] = v;
    } else {
      try {
        const s = JSON.stringify(v);
        out[k] = s.length > 400 ? `${s.slice(0, 400)}…` : v;
      } catch {
        out[k] = String(v);
      }
    }
  }
  return out;
}

class PanelReelCrashLogger {
  private entries: CrashLogEntry[] = [];
  private pendingFlush: CrashLogEntry[] = [];
  private flushTimer: number | null = null;
  private persistTimer: number | null = null;
  private installed = false;

  constructor() {
    this.hydrateFromLocalStorage();
  }

  private hydrateFromLocalStorage(): void {
    if (typeof window === 'undefined') return;
    try {
      const raw = window.localStorage.getItem(STORAGE_KEY);
      if (raw) {
        const parsed = JSON.parse(raw);
        if (Array.isArray(parsed)) {
          this.entries = parsed.slice(-MAX_LOCAL_ENTRIES);
        }
      }
    } catch {
      // ignore storage access issues
    }
  }

  private persistToLocalStorage(): void {
    if (typeof window === 'undefined') return;
    try {
      window.localStorage.setItem(STORAGE_KEY, JSON.stringify(this.entries.slice(-MAX_LOCAL_ENTRIES)));
    } catch {
      // Trim aggressively if quota is tight
      try {
        window.localStorage.setItem(STORAGE_KEY, JSON.stringify(this.entries.slice(-80)));
      } catch {
        // ignore
      }
    }
  }

  public installGlobalHandlers(): void {
    if (this.installed || typeof window === 'undefined') return;
    this.installed = true;

    this.log('info', 'session', 'PanelReel studio session booted', {
      ua: navigator.userAgent.slice(0, 120),
      cores: navigator.hardwareConcurrency,
      deviceMemoryGb: (navigator as Navigator & { deviceMemory?: number }).deviceMemory,
      previousLogCount: this.entries.length,
    });

    window.addEventListener('error', (event) => {
      this.log('fatal', 'window.onerror', event.message || 'Uncaught window error', {
        filename: event.filename,
        lineno: event.lineno,
        colno: event.colno,
        stack: event.error instanceof Error ? event.error.stack?.slice(0, 700) : undefined,
      });
      this.flushNow(true);
    });

    window.addEventListener('unhandledrejection', (event) => {
      const reason = event.reason;
      const msg = reason instanceof Error ? reason.message : String(reason || 'Unhandled promise rejection');
      this.log('error', 'unhandledrejection', msg, {
        stack: reason instanceof Error ? reason.stack?.slice(0, 700) : undefined,
      });
      this.flushNow(true);
    });

    window.addEventListener('pagehide', () => {
      this.flushPersistNow();
      this.flushNow(true);
    });
  }

  public log(
    level: CrashLogLevel,
    scope: string,
    message: string,
    meta?: Record<string, unknown>
  ): void {
    const entry: CrashLogEntry = {
      ts: new Date().toISOString(),
      level,
      scope,
      message,
      heapMb: sampleHeapMb(),
      meta: safeSerializeMeta(meta),
    };

    this.entries.push(entry);
    if (this.entries.length > MAX_LOCAL_ENTRIES) {
      this.entries.splice(0, this.entries.length - MAX_LOCAL_ENTRIES);
    }
    this.pendingFlush.push(entry);

    if (level === 'error' || level === 'fatal') {
      this.flushPersistNow();
      this.flushNow(true);
    } else {
      this.schedulePersist();
      this.scheduleFlush();
    }
  }

  public info(scope: string, message: string, meta?: Record<string, unknown>): void {
    this.log('info', scope, message, meta);
  }

  public warn(scope: string, message: string, meta?: Record<string, unknown>): void {
    this.log('warn', scope, message, meta);
  }

  public error(scope: string, message: string, meta?: Record<string, unknown>): void {
    this.log('error', scope, message, meta);
  }

  private schedulePersist(): void {
    if (typeof window === 'undefined' || this.persistTimer !== null) return;
    this.persistTimer = window.setTimeout(() => {
      this.persistTimer = null;
      this.persistToLocalStorage();
    }, 600);
  }

  private flushPersistNow(): void {
    if (this.persistTimer !== null && typeof window !== 'undefined') {
      window.clearTimeout(this.persistTimer);
      this.persistTimer = null;
    }
    this.persistToLocalStorage();
  }

  private scheduleFlush(): void {
    if (typeof window === 'undefined' || this.flushTimer !== null) return;
    this.flushTimer = window.setTimeout(() => {
      this.flushTimer = null;
      this.flushNow(false);
    }, FLUSH_DEBOUNCE_MS);
  }

  private takePayloadChunks(maxBytes = 48_000): string[] {
    if (this.pendingFlush.length === 0) return [];
    const batch = this.pendingFlush.splice(0, this.pendingFlush.length);
    const chunks: string[] = [];
    let current: CrashLogEntry[] = [];
    let approxBytes = 16;

    for (const entry of batch) {
      let entryStr = '';
      try {
        entryStr = JSON.stringify(entry);
      } catch {
        continue;
      }
      const entryBytes = entryStr.length + 1;
      if (current.length > 0 && approxBytes + entryBytes > maxBytes) {
        chunks.push(JSON.stringify({ entries: current }));
        current = [];
        approxBytes = 16;
      }
      current.push(entry);
      approxBytes += entryBytes;
    }

    if (current.length > 0) {
      chunks.push(JSON.stringify({ entries: current }));
    }
    return chunks;
  }

  public flushNow(useBeacon = false): void {
    if (typeof window === 'undefined' || this.pendingFlush.length === 0) return;
    const chunks = this.takePayloadChunks(48_000);

    try {
      for (const body of chunks) {
        if (useBeacon && typeof navigator !== 'undefined' && typeof navigator.sendBeacon === 'function') {
          const blob = new Blob([body], { type: 'application/json' });
          if (navigator.sendBeacon('/api/debug-log', blob)) {
            continue;
          }
        }
        void fetch('/api/debug-log', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body,
          keepalive: body.length <= 56_000,
        }).catch(() => {});
      }
    } catch {
      // Never let logging itself throw
    }
  }

  public async flushAsync(): Promise<void> {
    if (typeof window === 'undefined' || this.pendingFlush.length === 0) return;
    const chunks = this.takePayloadChunks(48_000);
    for (const body of chunks) {
      try {
        await fetch('/api/debug-log', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body,
          keepalive: body.length <= 56_000,
        });
      } catch {
        // Ignore network errors while flushing logs
      }
    }
  }

  public getRecentEntries(): CrashLogEntry[] {
    return [...this.entries];
  }

  public formatEntriesAsText(entries: CrashLogEntry[] = this.entries): string {
    return entries
      .map((e) => {
        const heap = typeof e.heapMb === 'number' ? ` [heap=${e.heapMb}MB]` : '';
        const meta = e.meta && Object.keys(e.meta).length > 0 ? ` ${JSON.stringify(e.meta)}` : '';
        return `${e.ts} [${e.level.toUpperCase()}] [${e.scope}]${heap} ${e.message}${meta}`;
      })
      .join('\n');
  }

  /**
   * Downloads the full combined server (`logs/panelreel-debug.log`) + browser crash trace
   * as a single plain-text `.log` file so crashes can be diagnosed immediately.
   */
  public async downloadDebugLogFile(): Promise<void> {
    await this.flushAsync();
    let serverLog = '';
    try {
      const res = await fetch('/api/debug-log?limit=1200');
      if (res.ok) {
        serverLog = await res.text();
      }
    } catch {
      // Fallback to local buffer if server is unreachable
    }

    const clientLog = this.formatEntriesAsText();
    const sections = [
      `=== PANELREEL FORENSIC DEBUG LOG (${new Date().toISOString()}) ===`,
      '',
      '--- SERVER & PERSISTED LOG (logs/panelreel-debug.log) ---',
      serverLog.trim() || '(no server entries recorded yet)',
      '',
      '--- BROWSER SESSION RING BUFFER (survives tab OOM crash) ---',
      clientLog.trim() || '(no client entries recorded yet)',
      '',
    ];

    const blob = new Blob([sections.join('\n')], { type: 'text/plain;charset=utf-8' });
    const url = URL.createObjectURL(blob);
    const a = document.createElement('a');
    const stamp = new Date().toISOString().replace(/[:.]/g, '-').slice(0, 19);
    a.href = url;
    a.download = `panelreel-debug-${stamp}.log`;
    document.body.appendChild(a);
    a.click();
    document.body.removeChild(a);
    window.setTimeout(() => URL.revokeObjectURL(url), 15_000);
  }
}

export const crashLogger = new PanelReelCrashLogger();

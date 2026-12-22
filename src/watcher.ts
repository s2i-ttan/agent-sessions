import fs from "node:fs";
import path from "node:path";
import { allAdapters } from "./adapters/index.ts";
import { SessionIndexer } from "./indexer.ts";

const LARGE_FILE_BYTES = 8 * 1024 * 1024;
const SMALL_DEBOUNCE_MS = 500;
const LARGE_DEBOUNCE_MS = 5_000;

export class SessionWatcher {
  private readonly indexer: SessionIndexer;
  private readonly watchers: fs.FSWatcher[] = [];
  private readonly timers = new Map<string, ReturnType<typeof setTimeout>>();
  private sweepTimer: ReturnType<typeof setInterval> | null = null;
  private dataVerTimer: ReturnType<typeof setInterval> | null = null;

  constructor(indexer: SessionIndexer) {
    this.indexer = indexer;
  }

  start(): void {
    const dirs = new Set<string>();
    for (const adapter of allAdapters) {
      for (const dir of adapter.watchDirs(this.indexer.homeDir)) {
        dirs.add(dir);
      }
    }

    for (const dir of dirs) {
      if (!fs.existsSync(dir)) continue;
      try {
        const watcher = fs.watch(dir, { recursive: true }, (_event, filename) => {
          if (!filename) return;
          const rel = String(filename);
          if (!rel.endsWith(".jsonl")) return;
          const fullPath = path.join(dir, rel);
          this.scheduleIndex(fullPath);
        });
        watcher.on("error", () => {
          // Ignore transient watcher errors on macOS.
        });
        this.watchers.push(watcher);
      } catch {
        // Fallback 60s sweep handles unwatched directories.
      }
    }

    this.sweepTimer = setInterval(() => {
      void this.indexer.scanAllAsync().catch(() => {
        // Keep background sweep resilient.
      });
    }, 60_000);
    this.sweepTimer.unref();

    // Detect writes committed by external processes (e.g. MCP server).
    this.dataVerTimer = setInterval(() => {
      try {
        if (this.indexer.db.checkExternalUpdate()) {
          this.indexer.emitUpdate();
        }
      } catch {
        // Ignore transient SQLite check errors.
      }
    }, 5_000);
    this.dataVerTimer.unref();
  }

  private scheduleIndex(filePath: string): void {
    const existing = this.timers.get(filePath);
    if (existing) clearTimeout(existing);
    let delay = SMALL_DEBOUNCE_MS;
    try {
      if (fs.statSync(filePath).size > LARGE_FILE_BYTES) {
        delay = LARGE_DEBOUNCE_MS;
      }
    } catch {
      delay = SMALL_DEBOUNCE_MS;
    }
    const timer = setTimeout(() => {
      this.timers.delete(filePath);
      try {
        this.indexer.indexFile(filePath);
      } catch {
        // Ignore transient read errors during active writes.
      }
    }, delay);
    timer.unref();
    this.timers.set(filePath, timer);
  }

  close(): void {
    for (const watcher of this.watchers) {
      try {
        watcher.close();
      } catch {
        // Ignore close errors.
      }
    }
    this.watchers.length = 0;
    for (const timer of this.timers.values()) {
      clearTimeout(timer);
    }
    this.timers.clear();
    if (this.sweepTimer) {
      clearInterval(this.sweepTimer);
      this.sweepTimer = null;
    }
    if (this.dataVerTimer) {
      clearInterval(this.dataVerTimer);
      this.dataVerTimer = null;
    }
  }
}

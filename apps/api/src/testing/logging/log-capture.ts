// Test-only pino destination that keeps every line in memory.

export interface LogEntry {
  level: string;
  msg?: string;
  requestId?: string;
  [key: string]: unknown;
}

export class LogCapture {
  private lines: string[] = [];

  /** pino `DestinationStream`: one call per JSON line. */
  write(line: string): void {
    this.lines.push(line);
  }

  clear(): void {
    this.lines = [];
  }

  /** Every line as written, for "this value never appears" assertions. */
  raw(): string {
    return this.lines.join('');
  }

  entries(): LogEntry[] {
    return this.lines.map((line) => JSON.parse(line) as LogEntry);
  }

  /**
   * Resolves once an entry matches, polling the in-memory lines; rejects after
   * `timeoutMs`. pino-http writes the completion line on the response's
   * `finish` event, which can come after the client has read the response.
   */
  async waitFor(match: (entry: LogEntry) => boolean, timeoutMs = 2_000): Promise<LogEntry> {
    const deadline = Date.now() + timeoutMs;
    for (;;) {
      const found = this.entries().find(match);
      if (found !== undefined) return found;
      if (Date.now() > deadline) {
        throw new Error(`no matching log entry within ${String(timeoutMs)} ms:\n${this.raw()}`);
      }
      await new Promise((resolve) => setImmediate(resolve));
    }
  }
}

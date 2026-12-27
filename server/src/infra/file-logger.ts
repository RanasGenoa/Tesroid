import * as fs from "node:fs";
import path from "node:path";
import type { Clock } from "./clock.js";
import type { ServerLogEvent, ServerLogFields, StructuredLogger } from "./logger.js";

const DEFAULT_RETENTION_DAYS = 14;
const MS_PER_DAY = 86_400_000;
const LOG_FILE_PATTERN = /^tesroid-(\d{4}-\d{2}-\d{2})\.jsonl$/;

export interface FileTeeStructuredLoggerOptions {
  readonly inner: StructuredLogger;
  readonly dir: string;
  readonly clock?: Clock;
  readonly retentionDays?: number;
}

// Spec: docs/specs/08-observability.md#2.3
export class FileTeeStructuredLogger implements StructuredLogger {
  private readonly inner: StructuredLogger;
  private readonly dir: string;
  private readonly nowMs: () => number;
  private readonly retentionDays: number;
  private day: string | null = null;
  private stream: fs.WriteStream | null = null;

  constructor(options: FileTeeStructuredLoggerOptions) {
    this.inner = options.inner;
    this.dir = options.dir;
    this.nowMs = options.clock ? () => options.clock?.nowMs() ?? Date.now() : () => Date.now();
    this.retentionDays = options.retentionDays ?? DEFAULT_RETENTION_DAYS;
  }

  info(event: ServerLogEvent, fields: ServerLogFields): void {
    this.inner.info(event, fields);
    const at = new Date(this.nowMs());
    try {
      this.streamFor(at).write(`${JSON.stringify({ event, at: at.toISOString(), ...fields })}\n`);
    } catch {
      // fail-open: ファイル書込失敗で配信や stdout ログを停止させない。
    }
  }

  close(): Promise<void> {
    const stream = this.stream;
    this.stream = null;
    this.day = null;
    if (stream === null) {
      return Promise.resolve();
    }
    return new Promise((resolve) => {
      stream.end(() => resolve());
    });
  }

  private streamFor(at: Date): fs.WriteStream {
    const day = at.toISOString().slice(0, 10);
    if (this.stream !== null && this.day === day) {
      return this.stream;
    }
    const prev = this.stream;
    this.stream = null;
    this.day = null;
    prev?.end();
    fs.mkdirSync(this.dir, { recursive: true });
    this.day = day;
    const filePath = path.join(this.dir, `tesroid-${day}.jsonl`);
    const nextStream = fs.createWriteStream(filePath, { flags: "a" });
    nextStream.on("error", () => {
      if (this.stream === nextStream) {
        this.stream = null;
        this.day = null;
      }
    });
    this.stream = nextStream;
    try {
      this.pruneOldFiles(at);
    } catch {
      // fail-open: 旧ファイル削除失敗で新規日次ファイルへの追記を失わせない。
    }
    return nextStream;
  }

  private pruneOldFiles(at: Date): void {
    const cutoffDay = new Date(at.getTime() - this.retentionDays * MS_PER_DAY)
      .toISOString()
      .slice(0, 10);
    for (const entry of fs.readdirSync(this.dir)) {
      const match = LOG_FILE_PATTERN.exec(entry);
      const fileDay = match?.[1];
      if (fileDay !== undefined && fileDay < cutoffDay) {
        fs.rmSync(path.join(this.dir, entry), { force: true });
      }
    }
  }
}

import { performance } from "node:perf_hooks";
import path from "node:path";
import { writeFile } from "node:fs/promises";

export type PipelineTimingEvent = {
  name: string;
  at: string;
  elapsedMs: number;
  durationMs?: number;
  status?: "started" | "completed" | "failed" | "milestone";
  detail?: Record<string, string | number | boolean | null>;
};

type TimingSnapshot = {
  version: 1;
  startedAt: string;
  elapsedMs: number;
  events: PipelineTimingEvent[];
};

/**
 * Lightweight, crash-friendly pipeline telemetry.
 *
 * Recording an event never waits on disk. Writes are serialized in the
 * background and `flush()` is awaited at terminal boundaries. This keeps
 * observability out of the generation critical path while leaving a useful
 * timings.json behind when a later stage fails.
 */
export class PipelineTimings {
  private readonly wallStartedAt = Date.now();
  private readonly monotonicStartedAt = performance.now();
  private readonly events: PipelineTimingEvent[] = [];
  private writeChain: Promise<void> = Promise.resolve();

  constructor(private readonly outputDir: string) {}

  mark(
    name: string,
    options: {
      status?: PipelineTimingEvent["status"];
      durationMs?: number;
      detail?: PipelineTimingEvent["detail"];
    } = {},
  ): PipelineTimingEvent {
    const event: PipelineTimingEvent = {
      name,
      at: new Date().toISOString(),
      elapsedMs: rounded(performance.now() - this.monotonicStartedAt),
      ...(options.durationMs === undefined ? {} : { durationMs: rounded(options.durationMs) }),
      ...(options.status ? { status: options.status } : {}),
      ...(options.detail ? { detail: options.detail } : {}),
    };
    this.events.push(event);
    console.log(`[timing] ${JSON.stringify(event)}`);
    this.queuePersist();
    return event;
  }

  async measure<T>(
    name: string,
    task: () => Promise<T>,
    detail?: PipelineTimingEvent["detail"],
  ): Promise<T> {
    const started = performance.now();
    this.mark(name, { status: "started", detail });
    try {
      const value = await task();
      this.mark(name, {
        status: "completed",
        durationMs: performance.now() - started,
        detail,
      });
      return value;
    } catch (error) {
      this.mark(name, {
        status: "failed",
        durationMs: performance.now() - started,
        detail: {
          ...(detail ?? {}),
          error: error instanceof Error ? error.message.slice(0, 500) : String(error).slice(0, 500),
        },
      });
      // Failures are rare and terminal; unlike success-path marks, make the
      // final diagnostic durable before unwinding to the worker. This keeps a
      // complete timing trail even when the process is restarted immediately.
      await this.flush();
      throw error;
    }
  }

  snapshot(): TimingSnapshot {
    return {
      version: 1,
      startedAt: new Date(this.wallStartedAt).toISOString(),
      elapsedMs: rounded(performance.now() - this.monotonicStartedAt),
      events: this.events.map((event) => ({
        ...event,
        detail: event.detail ? { ...event.detail } : undefined,
      })),
    };
  }

  /** Wall-clock seconds since the pipeline started. */
  elapsedSeconds(): number {
    return (performance.now() - this.monotonicStartedAt) / 1000;
  }

  async flush(): Promise<string> {
    this.queuePersist();
    await this.writeChain;
    return path.join(this.outputDir, "timings.json");
  }

  private queuePersist(): void {
    const body = `${JSON.stringify(this.snapshot(), null, 2)}\n`;
    const target = path.join(this.outputDir, "timings.json");
    this.writeChain = this.writeChain
      .catch(() => undefined)
      .then(() => writeFile(target, body, "utf8"));
  }
}

function rounded(value: number): number {
  return Math.round(value * 10) / 10;
}

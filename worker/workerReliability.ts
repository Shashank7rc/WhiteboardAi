export class WorkerApiError extends Error {
  constructor(
    readonly status: number,
    message: string,
  ) {
    super(message);
    this.name = "WorkerApiError";
  }
}

function errorText(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

export function isTransientWorkerError(error: unknown): boolean {
  if (error instanceof WorkerApiError) {
    return (
      error.status === 408 || error.status === 425 || error.status === 429 || error.status >= 500
    );
  }
  const message = errorText(error).toLowerCase();
  return (
    message.includes("try again later") ||
    message.includes("internalservererror") ||
    message.includes("failed to fetch") ||
    message.includes("fetch failed") ||
    message.includes("econnreset") ||
    message.includes("econnrefused") ||
    message.includes("enotfound") ||
    message.includes("etimedout") ||
    message.includes("socket hang up") ||
    message.includes("service unavailable") ||
    message.includes("und_err")
  );
}

export type RetryOptions = {
  attempts?: number;
  baseDelayMs?: number;
  maximumDelayMs?: number;
  sleep?: (milliseconds: number) => Promise<void>;
  onRetry?: (error: unknown, attempt: number, delayMs: number) => void;
};

const defaultSleep = (milliseconds: number) =>
  new Promise<void>((resolve) => setTimeout(resolve, milliseconds));

export async function withTransientRetry<Result>(
  operation: () => Promise<Result>,
  options: RetryOptions = {},
): Promise<Result> {
  const attempts = Math.max(1, Math.floor(options.attempts ?? 3));
  const baseDelayMs = Math.max(0, Math.floor(options.baseDelayMs ?? 350));
  const maximumDelayMs = Math.max(baseDelayMs, Math.floor(options.maximumDelayMs ?? 2_000));
  const sleep = options.sleep ?? defaultSleep;

  for (let attempt = 1; attempt <= attempts; attempt += 1) {
    try {
      return await operation();
    } catch (error) {
      if (!isTransientWorkerError(error) || attempt === attempts) throw error;
      const delayMs = Math.min(maximumDelayMs, baseDelayMs * 2 ** (attempt - 1));
      options.onRetry?.(error, attempt, delayMs);
      await sleep(delayMs);
    }
  }
  throw new Error("Retry loop exhausted unexpectedly.");
}

export async function withTransientRetryForever<Result>(
  operation: () => Promise<Result>,
  options: Omit<RetryOptions, "attempts"> = {},
): Promise<Result> {
  const baseDelayMs = Math.max(0, Math.floor(options.baseDelayMs ?? 1_000));
  const maximumDelayMs = Math.max(baseDelayMs, Math.floor(options.maximumDelayMs ?? 15_000));
  const sleep = options.sleep ?? defaultSleep;

  for (let attempt = 1; ; attempt += 1) {
    try {
      return await operation();
    } catch (error) {
      if (!isTransientWorkerError(error)) throw error;
      const delayMs = Math.min(maximumDelayMs, baseDelayMs * 2 ** Math.min(attempt - 1, 30));
      options.onRetry?.(error, attempt, delayMs);
      await sleep(delayMs);
    }
  }
}

export function requireCompatibleWorkerProtocol(
  value: unknown,
  minimumVersion: number,
  requiredFeatures: readonly string[],
): { protocolVersion: number; features: string[] } {
  const protocol =
    typeof value === "object" && value !== null
      ? (value as { protocolVersion?: unknown; features?: unknown })
      : {};
  const features = Array.isArray(protocol.features)
    ? protocol.features.filter((feature): feature is string => typeof feature === "string")
    : [];
  const missing = requiredFeatures.filter((feature) => !features.includes(feature));
  if (
    typeof protocol.protocolVersion !== "number" ||
    !Number.isInteger(protocol.protocolVersion) ||
    protocol.protocolVersion < minimumVersion ||
    missing.length > 0
  ) {
    throw new Error(
      `Worker/backend protocol mismatch: worker requires v${minimumVersion}+` +
        `${missing.length > 0 ? ` with ${missing.join(", ")}` : ""}. ` +
        "Deploy the current Convex functions before restarting this worker.",
    );
  }
  return { protocolVersion: protocol.protocolVersion, features };
}

export type ReporterProgress = {
  status: string;
  progress: number;
  message: string;
};

type AttemptReporterOptions<Update extends ReporterProgress> = {
  label: string;
  writeProgress: (update: Update) => Promise<void>;
  writeHeartbeat: () => Promise<void>;
  progressIntervalMs: number;
  heartbeatIntervalMs: number;
  startHeartbeat?: boolean;
  now?: () => number;
  warn?: (message: string) => void;
  retry?: RetryOptions;
};

/**
 * Serializes progress and lease writes. Transient control-plane failures are
 * retried and then dropped without cancelling expensive rendering work; a
 * permanent authorization, validation, or stale-attempt rejection is retained
 * and raised at the next pipeline boundary.
 */
export class AttemptReporter<Update extends ReporterProgress> {
  private pending: Update | null = null;
  private lastAcceptedStatus: string | null = null;
  private lastProgressWriteAt = 0;
  private lastLeaseWriteAt: number;
  private progressTimer: ReturnType<typeof setTimeout> | null = null;
  private heartbeatTimer: ReturnType<typeof setInterval> | null = null;
  private writeChain: Promise<void> = Promise.resolve();
  private fatalError: unknown = null;
  private readonly now: () => number;

  constructor(private readonly options: AttemptReporterOptions<Update>) {
    this.now = options.now ?? Date.now;
    this.lastLeaseWriteAt = this.now();
    if (options.startHeartbeat !== false) {
      this.heartbeatTimer = setInterval(() => {
        if (this.fatalError) return;
        void this.heartbeatNow().catch((error) => {
          options.warn?.(
            `Heartbeat permanently rejected for ${options.label}: ${errorText(error)}`,
          );
        });
      }, options.heartbeatIntervalMs);
    }
  }

  async report(update: Update): Promise<void> {
    this.throwFatalError();
    const stageBoundary = this.lastAcceptedStatus !== update.status;
    this.lastAcceptedStatus = update.status;
    this.pending = update;

    if (stageBoundary) {
      this.clearProgressTimer();
      await this.flush(true);
      return;
    }

    const remaining = this.options.progressIntervalMs - (this.now() - this.lastProgressWriteAt);
    if (remaining <= 0) {
      await this.flush(false);
      return;
    }
    if (!this.progressTimer) {
      this.progressTimer = setTimeout(() => {
        this.progressTimer = null;
        void this.flush(false).catch((error) => {
          if (!isTransientWorkerError(error)) this.fatalError ??= error;
        });
      }, remaining);
    }
  }

  async flush(immediate = true): Promise<void> {
    this.throwFatalError();
    this.clearProgressTimer();
    const update = this.pending;
    this.pending = null;
    if (update) {
      const written = await this.enqueue("progress", async () => {
        if (!immediate) {
          const remaining =
            this.options.progressIntervalMs - (this.now() - this.lastProgressWriteAt);
          if (remaining > 0) await defaultSleep(remaining);
        }
        await this.options.writeProgress(update);
      });
      if (written) {
        this.lastProgressWriteAt = this.now();
        this.lastLeaseWriteAt = this.lastProgressWriteAt;
      }
    } else {
      await this.writeChain;
    }
    this.throwFatalError();
  }

  async heartbeatNow(): Promise<void> {
    this.throwFatalError();
    if (this.now() - this.lastLeaseWriteAt < this.options.heartbeatIntervalMs) return;
    const written = await this.enqueue("heartbeat", async () => {
      if (this.now() - this.lastLeaseWriteAt < this.options.heartbeatIntervalMs) return;
      await this.options.writeHeartbeat();
    });
    if (written) this.lastLeaseWriteAt = this.now();
  }

  stop(): void {
    this.clearProgressTimer();
    if (this.heartbeatTimer) clearInterval(this.heartbeatTimer);
    this.heartbeatTimer = null;
  }

  private async enqueue(label: string, write: () => Promise<void>): Promise<boolean> {
    const task = this.writeChain
      .catch(() => {})
      .then(async () => {
        try {
          await withTransientRetry(write, {
            ...this.options.retry,
            onRetry: (error, attempt, delayMs) =>
              (
                this.options.retry?.onRetry ??
                ((retryError: unknown, retryAttempt: number, retryDelayMs: number) =>
                  this.options.warn?.(
                    `${label} retry ${retryAttempt} for ${this.options.label} in ${retryDelayMs}ms: ${errorText(retryError)}`,
                  ))
              )(error, attempt, delayMs),
          });
          return true;
        } catch (error) {
          if (isTransientWorkerError(error)) {
            this.options.warn?.(
              `${label} temporarily unavailable for ${this.options.label}; rendering will continue: ${errorText(error)}`,
            );
            return false;
          }
          throw error;
        }
      });
    this.writeChain = task.then(
      () => undefined,
      (error) => {
        this.fatalError ??= error;
      },
    );
    return await task;
  }

  private clearProgressTimer(): void {
    if (this.progressTimer) clearTimeout(this.progressTimer);
    this.progressTimer = null;
  }

  private throwFatalError(): void {
    if (this.fatalError) throw this.fatalError;
  }
}

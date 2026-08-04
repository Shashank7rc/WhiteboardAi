import assert from "node:assert/strict";
import { test } from "node:test";
import {
  AttemptReporter,
  requireCompatibleWorkerProtocol,
  WorkerApiError,
  withTransientRetry,
  withTransientRetryForever,
} from "../worker/workerReliability";

type Progress = { status: string; progress: number; message: string };

const progress = (status: string, value: number): Progress => ({
  status,
  progress: value,
  message: status,
});

test("transient worker API failures retry with bounded exponential delays", async () => {
  let calls = 0;
  const delays: number[] = [];
  const result = await withTransientRetry(
    async () => {
      calls += 1;
      if (calls < 3) throw new WorkerApiError(429, "quota");
      return "ok";
    },
    {
      attempts: 4,
      baseDelayMs: 10,
      maximumDelayMs: 15,
      sleep: async (delay) => {
        delays.push(delay);
      },
    },
  );

  assert.equal(result, "ok");
  assert.equal(calls, 3);
  assert.deepEqual(delays, [10, 15]);
});

test("permanent worker API failures never retry", async () => {
  let calls = 0;
  await assert.rejects(
    withTransientRetry(
      async () => {
        calls += 1;
        throw new WorkerApiError(409, "stale attempt");
      },
      { attempts: 4, sleep: async () => {} },
    ),
    /stale attempt/,
  );
  assert.equal(calls, 1);
});

test("persistent control-plane retry survives an extended outage but fails fast permanently", async () => {
  let calls = 0;
  const delays: number[] = [];
  const result = await withTransientRetryForever(
    async () => {
      calls += 1;
      if (calls < 6) throw new WorkerApiError(503, "deployment restarting");
      return "connected";
    },
    {
      baseDelayMs: 2,
      maximumDelayMs: 8,
      sleep: async (delay) => {
        delays.push(delay);
      },
    },
  );
  assert.equal(result, "connected");
  assert.equal(calls, 6);
  assert.deepEqual(delays, [2, 4, 8, 8, 8]);

  let permanentCalls = 0;
  await assert.rejects(
    withTransientRetryForever(
      async () => {
        permanentCalls += 1;
        throw new WorkerApiError(401, "bad secret");
      },
      { sleep: async () => {} },
    ),
    /bad secret/,
  );
  assert.equal(permanentCalls, 1);
});

test("an exhausted transient heartbeat does not poison later progress", async () => {
  let now = 0;
  let heartbeatCalls = 0;
  const progressWrites: Progress[] = [];
  const reporter = new AttemptReporter<Progress>({
    label: "job-transient",
    startHeartbeat: false,
    now: () => now,
    progressIntervalMs: 1,
    heartbeatIntervalMs: 10,
    writeProgress: async (update) => {
      progressWrites.push(update);
    },
    writeHeartbeat: async () => {
      heartbeatCalls += 1;
      throw new WorkerApiError(503, "temporary outage");
    },
    retry: { attempts: 2, baseDelayMs: 0, sleep: async () => {} },
  });

  now = 11;
  await reporter.heartbeatNow();
  await reporter.report(progress("planning", 0.1));
  reporter.stop();

  assert.equal(heartbeatCalls, 2);
  assert.deepEqual(progressWrites, [progress("planning", 0.1)]);
});

test("an exhausted transient progress write is dropped without poisoning the next update", async () => {
  let calls = 0;
  const written: Progress[] = [];
  const reporter = new AttemptReporter<Progress>({
    label: "job-progress",
    startHeartbeat: false,
    progressIntervalMs: 1,
    heartbeatIntervalMs: 10,
    writeProgress: async (update) => {
      calls += 1;
      if (calls <= 2) throw new WorkerApiError(502, "temporary gateway failure");
      written.push(update);
    },
    writeHeartbeat: async () => {},
    retry: { attempts: 2, baseDelayMs: 0, sleep: async () => {} },
  });

  await reporter.report(progress("planning", 0.1));
  await reporter.report(progress("rendering", 0.8));
  reporter.stop();

  assert.equal(calls, 3);
  assert.deepEqual(written, [progress("rendering", 0.8)]);
});

test("a permanent heartbeat rejection becomes fatal at the next pipeline boundary", async () => {
  let now = 0;
  const reporter = new AttemptReporter<Progress>({
    label: "job-stale",
    startHeartbeat: false,
    now: () => now,
    progressIntervalMs: 1,
    heartbeatIntervalMs: 10,
    writeProgress: async () => {},
    writeHeartbeat: async () => {
      throw new WorkerApiError(409, "worker attempt is no longer active");
    },
    retry: { attempts: 3, baseDelayMs: 0, sleep: async () => {} },
  });

  now = 11;
  await assert.rejects(reporter.heartbeatNow(), /no longer active/);
  await assert.rejects(reporter.report(progress("planning", 0.2)), /no longer active/);
  reporter.stop();
});

test("progress and heartbeat writes remain serialized", async () => {
  let now = 0;
  let releaseHeartbeat!: () => void;
  const gate = new Promise<void>((resolve) => {
    releaseHeartbeat = resolve;
  });
  const order: string[] = [];
  const reporter = new AttemptReporter<Progress>({
    label: "job-serialized",
    startHeartbeat: false,
    now: () => now,
    progressIntervalMs: 1,
    heartbeatIntervalMs: 10,
    writeProgress: async () => {
      order.push("progress");
    },
    writeHeartbeat: async () => {
      order.push("heartbeat:start");
      await gate;
      order.push("heartbeat:end");
    },
    retry: { attempts: 1 },
  });

  now = 11;
  const heartbeatPromise = reporter.heartbeatNow();
  await Promise.resolve();
  const progressPromise = reporter.report(progress("planning", 0.1));
  await Promise.resolve();
  assert.deepEqual(order, ["heartbeat:start"]);
  releaseHeartbeat();
  await Promise.all([progressPromise, heartbeatPromise]);
  reporter.stop();

  assert.deepEqual(order, ["heartbeat:start", "heartbeat:end", "progress"]);
});

test("worker protocol accepts newer compatible versions and rejects missing features", () => {
  assert.deepEqual(
    requireCompatibleWorkerProtocol(
      { protocolVersion: 3, features: ["heartbeat", "hls_capability"] },
      2,
      ["heartbeat", "hls_capability"],
    ),
    { protocolVersion: 3, features: ["heartbeat", "hls_capability"] },
  );
  assert.throws(
    () =>
      requireCompatibleWorkerProtocol({ protocolVersion: 2, features: ["heartbeat"] }, 2, [
        "heartbeat",
        "hls_capability",
      ]),
    /deploy the current convex functions/i,
  );
  assert.throws(
    () =>
      requireCompatibleWorkerProtocol(
        { protocolVersion: 1, features: ["heartbeat", "hls_capability"] },
        2,
        ["heartbeat", "hls_capability"],
      ),
    /protocol mismatch/i,
  );
});

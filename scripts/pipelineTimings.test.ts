import assert from "node:assert/strict";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { PipelineTimings } from "../worker/pipelineTimings";

test("PipelineTimings persists ordered milestones and measured stages", async () => {
  const dir = await mkdtemp(path.join(os.tmpdir(), "chalk-timings-"));
  try {
    const timings = new PipelineTimings(dir);
    timings.mark("claimed", { status: "milestone", detail: { attempt: 1 } });
    const result = await timings.measure("script", async () => "ready");
    assert.equal(result, "ready");

    const target = await timings.flush();
    const saved = JSON.parse(await readFile(target, "utf8")) as {
      version: number;
      events: Array<{ name: string; status?: string; durationMs?: number }>;
    };
    assert.equal(saved.version, 1);
    assert.deepEqual(
      saved.events.map((event) => event.name),
      ["claimed", "script", "script"],
    );
    assert.deepEqual(
      saved.events.map((event) => event.status),
      ["milestone", "started", "completed"],
    );
    assert.ok((saved.events[2].durationMs ?? -1) >= 0);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("PipelineTimings records failures before rethrowing", async () => {
  const dir = await mkdtemp(path.join(os.tmpdir(), "chalk-timings-failure-"));
  try {
    const timings = new PipelineTimings(dir);
    await assert.rejects(
      timings.measure("assets", async () => {
        throw new Error("provider unavailable");
      }),
      /provider unavailable/,
    );
    const saved = JSON.parse(await readFile(path.join(dir, "timings.json"), "utf8")) as {
      events: Array<{ status?: string; detail?: { error?: string } }>;
    };
    assert.equal(saved.events.at(-1)?.status, "failed");
    assert.match(saved.events.at(-1)?.detail?.error ?? "", /provider unavailable/);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

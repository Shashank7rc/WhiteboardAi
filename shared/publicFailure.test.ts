import assert from "node:assert/strict";
import { test } from "node:test";
import { publicFailureMessage } from "./publicFailure";

test("historical internal quality errors become neutral actionable copy", () => {
  const message = publicFailureMessage(
    "Error: Resolved frame quality gate failed. Only 50.0% meet the Lamina ink floor; median 0.125.\n" +
      "    at runVideoPipeline (F:\\wbev\\worker\\pipeline.ts:719:11)",
  );

  assert.equal(
    message,
    "A scene could not be rendered safely after automatic repair. Resume to retry from the last saved checkpoint.",
  );
  assert.doesNotMatch(message, /lamina|0\.125|F:\\|pipeline\.ts/i);
});

test("quota and narration failures receive useful categories without raw diagnostics", () => {
  const busy = publicFailureMessage(new Error("Vertex 429 RESOURCE_EXHAUSTED"));
  const narration = publicFailureMessage(new Error("Google TTS audio failed"));
  assert.match(busy, /temporarily busy/i);
  assert.match(narration, /narration/i);
  assert.equal(publicFailureMessage(busy), busy);
  assert.equal(publicFailureMessage(narration), narration);
});

test("unknown errors never expose their stack or message", () => {
  const message = publicFailureMessage(
    new Error("secret-token leaked from /home/chalk/chalkai/worker/private.ts"),
  );
  assert.match(message, /couldn't complete this video/i);
  assert.doesNotMatch(message, /secret-token|\/home\/chalk|private\.ts/i);
});

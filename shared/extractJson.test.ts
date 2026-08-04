import assert from "node:assert/strict";
import { test } from "node:test";
import { extractJsonObject } from "./extractJson";

/**
 * On a real generation, two of ~14 model calls died with "Unexpected non-whitespace
 * character after JSON" — the script editor and one scene designer. The old
 * extractor sliced from the first `{` to the LAST `}`, which spans anything the
 * model appended. Both calls degraded gracefully, but a whole polish pass and a
 * whole scene design were thrown away for a trailing character.
 */

test("plain JSON parses", () => {
  assert.deepEqual(extractJsonObject('{"a":1}'), { a: 1 });
});

test("a fenced block parses", () => {
  assert.deepEqual(extractJsonObject('```json\n{"a":1}\n```'), { a: 1 });
  assert.deepEqual(extractJsonObject('```\n{"a":1}\n```'), { a: 1 });
});

test("a SECOND object after the payload is ignored", () => {
  // The observed failure: valid JSON, then more content. first-{ to last-} spanned
  // both objects and produced invalid JSON.
  assert.deepEqual(extractJsonObject('{"scenes":[1]}\n{"note":"extra"}'), { scenes: [1] });
});

test("trailing prose is ignored, even when it contains braces", () => {
  assert.deepEqual(
    extractJsonObject('{"a":1}\n\nI also considered using {b} instead.'),
    { a: 1 },
  );
});

test("leading prose before the object is ignored", () => {
  assert.deepEqual(extractJsonObject('Here is the scene:\n{"a":1}'), { a: 1 });
});

test("braces inside strings are not counted as structure", () => {
  // A caption may legitimately contain a brace. Counting it would end the object
  // early and truncate the payload.
  const payload = '{"caption":"the {thing} that fails","n":2}';
  assert.deepEqual(extractJsonObject(payload), { caption: "the {thing} that fails", n: 2 });

  // Same, with an escaped quote before the brace.
  const escaped = '{"caption":"say \\"the {x}\\" aloud","n":3}';
  assert.deepEqual(extractJsonObject(escaped), { caption: 'say "the {x}" aloud', n: 3 });
});

test("nested objects survive", () => {
  const nested = '{"scene":{"nodes":[{"id":"a"},{"id":"b"}]}} trailing';
  assert.deepEqual(extractJsonObject(nested), { scene: { nodes: [{ id: "a" }, { id: "b" }] } });
});

test("no object at all is an error, and says which agent", () => {
  assert.throws(() => extractJsonObject("I cannot help with that.", "SceneDesigner"), /SceneDesigner/);
  assert.throws(() => extractJsonObject('{"unterminated": true', "SceneDesigner"), /complete JSON object/);
});

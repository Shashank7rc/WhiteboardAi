/**
 * Pull one JSON object out of a model response.
 *
 * Models append things. A trailing sentence, a second object, a stray closing
 * brace inside prose — all common, none of it an error worth failing a whole
 * generation over. The naive approach (first `{` to LAST `}`) spans every one of
 * those and dies with "Unexpected non-whitespace character after JSON", which is
 * exactly what took out the script editor and one scene designer on a real run.
 *
 * So: try the whole thing, then fall back to scanning for the first BALANCED
 * object — tracking string state and escapes, because a brace inside a caption
 * ("the {thing}") must not be counted as structure.
 */
export function extractJsonObject(text: string, label = "Response"): unknown {
  const fenced = text.match(/```(?:json)?\s*([\s\S]*?)```/i);
  const candidate = (fenced?.[1] ?? text).trim();

  try {
    return JSON.parse(candidate);
  } catch {
    // Fall through: the payload is valid JSON with something stuck to it.
  }

  const first = candidate.indexOf("{");
  if (first === -1) throw new Error(`${label} did not contain a JSON object`);

  let depth = 0;
  let inString = false;
  let escape = false;
  for (let i = first; i < candidate.length; i += 1) {
    const ch = candidate[i];
    if (escape) {
      escape = false;
      continue;
    }
    if (ch === "\\") {
      escape = true;
      continue;
    }
    if (ch === '"') {
      inString = !inString;
      continue;
    }
    if (inString) continue;
    if (ch === "{") depth += 1;
    else if (ch === "}") {
      depth -= 1;
      if (depth === 0) return JSON.parse(candidate.slice(first, i + 1));
    }
  }
  throw new Error(`${label} did not contain a complete JSON object`);
}

import sharp from "sharp";
import { assetCatalogPrompt } from "../shared/assetCatalog";
import { compileVideo } from "../shared/layout";
import { layoutRepairFeedback, mergeRepairFeedback } from "../shared/layoutRepair";
import { sanitizeSceneAudit } from "../shared/sceneAudit";
import {
  composeSceneGraphPlan,
  graphSceneQualityIssues,
  sanitizeGraphScene,
  sanitizeSceneGraphPlan,
  stabilizeGraphSceneSemantics,
  type GraphScene,
} from "../shared/sceneGraph";
import { validateStoryboard, type Storyboard } from "../shared/storyboard";
import { estimateTimepoints } from "../shared/ssml";
import { renderFrameSvg } from "../shared/svgFrame";
import {
  defaultVisualBrief,
  sanitizeVisualBrief,
  visualBriefPatterns,
  type SceneVisualBrief,
  type VideoVisualBrief,
} from "../shared/visualBrief";
import { DEFAULT_STYLE_PACK, allStylePacks, stylePackIds } from "../shared/stylePacks";
import { entryPack, iconLibraryEntries } from "../shared/iconLibrary";
import type { VideoVisualBible } from "../shared/visualBrief";
import {
  callGeminiJson,
  callGeminiJsonParts,
  hasGoogleCredentials,
  researchTopic,
  withVertexPriority,
  type GeminiPart,
  type ResearchResult,
} from "./geminiClient";

export { callGeminiJson, researchTopic } from "./geminiClient";

type AgentPlannerSource = "agents";

export type ProgressiveOpeningDesign = {
  storyboard: Storyboard;
  visualBrief: VideoVisualBrief;
  repaired: boolean;
  sceneCount: number;
};

export type StoryboardDesignOptions = {
  /** Number of leading scenes to approve before the progressive callback. */
  prefixSceneCount?: number;
  /**
   * Called as soon as the prioritized opening scenes have passed the same
   * semantic, layout and visual QA loop used by the full storyboard. The
   * callback may resolve assets and publish complete HLS windows while the
   * remaining scenes keep designing.
   */
  /** Return true only after at least one complete opening segment is committed. */
  onOpeningReady?: (opening: ProgressiveOpeningDesign) => boolean | Promise<boolean>;
};

// Stage 1 — the SCRIPTWRITER: plan the whole video as a structure + spoken SCRIPT.
// A dedicated designer turns each scene into visuals later.
function outlinePrompt(prompt: string, researchBrief?: string | null): string {
  const research = researchBrief
    ? `\nCURRENT FACTS FROM THE WEB (researched today — these are up to date; PREFER them over your own
training data for anything time-sensitive, and build the script's numbers and claims on them):
${researchBrief}
\n`
    : "";
  return `You write the SCRIPT for a hand-drawn whiteboard explainer video. The screen shows icons,
captions, arrows and big numbers being drawn IN SYNC with the narration — so the script IS the
storyboard. Every sentence you write is turned into something drawn on screen the moment it is
spoken. You write structure + narration only (a separate designer chooses the visuals).

Return ONLY JSON:
{
  "title": string,              // <= 60 chars, plain + specific (what the video explains)
  "durationSeconds": integer,   // 100-190 — about 15 seconds per scene
  "scenes": [                   // 6 to 10 scenes; ONE idea each
    {
      "title": "SHORT SCENE TITLE",   // <= 36 chars, concrete, printed on the board
      "intent": "one line: what the viewer must UNDERSTAND + the visual treatment to draw",
      "beats": [
        {
          "narration": "One short spoken sentence.",
          "cues": ["exact spoken noun phrase", "next exact phrase"]
        }
      ]   // 3 to 6 beats, in spoken order
    }
  ]
}

NARRATION DNA — these rules are what make the video feel professional. Follow ALL of them:
- SHORT DECLARATIVE SENTENCES. Max ~14 words. One fact per sentence. Calm, confident, plain.
- EVERY SENTENCE IS DRAWABLE. Each sentence names 1-3 concrete nouns (things an icon can show)
  and one relation (becomes, flows into, splits into, blocks, beats, repeats). If a sentence
  cannot be drawn, rewrite it until it can.
- NO RHETORICAL QUESTIONS. State facts. The hook is a surprising concrete fact or a vivid
  everyday moment, stated plainly ("Open your phone. One tap buys a slice of a company.").
- SCENE SHAPE: open with a TOPIC SENTENCE stating the scene's one idea, then ENUMERATE the
  details ("Scores fall into bands." -> "Below 580 is poor." -> "580 to 669 is fair." ...).
- SIGNPOST OUT LOUD: "Step one... Step two...", "Benefit one...", "First... Then... Finally",
  "Now flip it around." The structure must be hearable AND drawable.
- NUMBERS ARE STARS: use real, widely-known figures (ranges, percentages, counts, durations) —
  each becomes a big on-screen number. Round figures are fine ("about 100 points"). NEVER invent
  a precise statistic you are not sure of — use a scale word instead ("most", "a fraction").
- FACT QUOTA: when the topic has real numbers (a range, a %, a count, a duration, a price), at
  LEAST half the scenes must be built around one. A scene with a figure beats a scene with a
  metaphor. Each scene should name 4+ concrete drawable nouns across its beats.
- CONCRETE MICRO-EXAMPLES beat abstractions ("You catch a falling cup with System One.").
- An analogy is welcome ONLY where it is MORE drawable than the literal thing — and name the
  literal thing in the same scene. Never let a metaphor replace the subject for the whole video.
- LAST SCENE = RECAP: re-enumerate the video's spine as 3-5 short actionable/summary lines, then
  one plain closing line. A normal recap becomes a checklist; a genuinely closed recurring process
  (water cycle, feedback loop) remains a complete cycle through every named step.
- ONE idea per scene. No filler, no restating the title, no "in this video".
- CUES are 1-4 short, concrete phrases copied EXACTLY from that beat's narration, in spoken order.
  Each cue marks when a distinct icon, value, label, or relationship should appear. Never paraphrase a cue.

"intent" = what the viewer must understand + the clearest treatment to DRAW, chosen from what the
idea ACTUALLY is: a step-by-step pipeline, a side-by-side contrast, a feature/factor LIST, one hub
with parts, a set/grid of examples, striking numbers (stats), a SPECTRUM of bands/levels, a
repeating loop, a TIMELINE, a composition PIE (parts of a whole with percentages), a CHECKLIST
recap, one annotated hero object (labelled parts), a decision branch, one-to-many fan-out, or
many-to-one convergence. MIX treatments — at most ~2 scenes share one.
${research}
User prompt:
${prompt}`;
}

// Stage 1b — the DRAWABILITY EDITOR: a second pass over the whole draft that
// rewrites every line to be short, concrete and drawable (the opposite of a
// literary polish — the narration must map 1:1 onto things drawn on screen).
function scriptEditorPrompt(draft: Outline, researchBrief?: string | null): string {
  const research = researchBrief
    ? `\nCURRENT WEB-RESEARCH BRIEF (authoritative):\n${researchBrief}\nCorrect every conflicting or stale claim in the draft, preserve the relevant concrete dates and values, and never replace these facts with unsupported model memory.\n`
    : "";
  return `You are the DRAWABILITY EDITOR for a whiteboard explainer script. The narration is drawn
on screen as it is spoken — icons, captions, arrows, big numbers. Rewrite the draft so every line
is short, concrete and drawable:
- SPLIT any sentence over ~14 words into two. One fact per sentence.
- CONVERT every rhetorical question into a plain statement.
- REPLACE undrawable abstractions and metaphor-stacks with the concrete literal thing (or one
  simple drawable image, named explicitly). At most one light analogy, only where it clarifies.
- Each scene OPENS with its topic sentence, then ENUMERATES the details in spoken order.
- INJECT audible signposts where natural ("Step one", "First... Then... Finally", "Benefit two").
- SURFACE NUMBERS: keep every real figure and phrase it so it can be a big on-screen number. Add
  widely-known real figures where they obviously belong; never invent precise statistics.
- FACT CHECK every claim against established knowledge. Remove false precision (for example, do not
  call a continuous spectrum "exactly seven colors"). If a number is uncertain, make it approximate
  or omit it. Never preserve a catchy statement that is materially misleading.
- For every revised beat, rebuild "cues" as 1-4 exact phrases copied from its revised narration,
  ordered by when the corresponding visual should appear.
- ENSURE the final scene is a RECAP re-enumerating the video's key moves as 3-5 short lines.
- Voice: calm, warm, plain; second person is fine. Cut filler and any sentence restating a title.
Keep the same JSON shape; keep or increase the scene count (6-10); 3-6 beats per scene; update
each "intent" to match the revised beats.
${research}

Return ONLY the improved JSON: { "title": string, "durationSeconds": integer, "scenes": [{ "title",
"intent", "beats": [...] }] }.

Draft:
${JSON.stringify({ title: draft.title, durationSeconds: draft.durationSeconds, scenes: draft.scenes })}`;
}

// Shared visual design language used by every per-scene designer.
const DESIGN_LANGUAGE = `You DESIGN the scene's diagram as a GRAPH of nodes + connections — you never
choose pixel coordinates; a deterministic layout engine places nodes, routes connectors, sizes icons
and prevents overlaps. Your job is to choose the RIGHT structure and the RIGHT icons.

Scene JSON shape:
{
  "title": "SHORT SCENE TITLE",            // <= 36 chars
  "beats": [ { "narration": "One spoken sentence." } ],   // keep/refine the given narration; 3-6 beats
  "nodes": [
    {
      "id": "n1",                          // short unique id within THIS scene
      "kind": "icon" | "value" | "note" | "bullets", // icon=symbol, value=big number, note=text, bullets=list
      "concept": "rocket",                 // assetKey-style noun (what to draw) — for icon/value
      "imagery": "concrete drawable object",// OPTIONAL: a literal object to depict an ABSTRACT idea
      "caption": "1-3 WORDS",              // the visible label
      "value": "$10,000",                  // a big number drawn with the node ("35%", "300-850", "10X")
      "count": 4,                          // OPTIONAL 2-9: draw the icon as a grid (quantity)
      "side": "left" | "right",            // comparison zones only
      "badge": "check"|"x"|"star"|"no"|"strike", // OPTIONAL judgment overlay on the icon (see BADGES)
      "tone": "good" | "bad" | "warn" | "neutral", // OPTIONAL semantic colour (see TONE)
      "group": "g1",                       // OPTIONAL id of the container this node sits inside
      "bullets": [ { "text": "MISSING FIELDS", "tone": "bad" } ], // kind:"bullets" only, 2-4 rows
      "annotation": { "text": "SPLITS MID SENTENCE", "tone": "bad" }, // OPTIONAL margin note
      "role": "hero" | "primary" | "normal" | "supporting",
      "beat": 0,                           // which beat (0-based) reveals this node
      "cue": 0                             // OPTIONAL phrase cue within that beat
    }
  ],
  "zones": [ { "arrange": "flow", "nodes": ["n1","n2","n3"] } ],  // 1-3 bands stacked TOP->BOTTOM
  "groups": [ { "id": "g1", "label": "THE DEMO", "tone": "good" } ], // OPTIONAL labelled containers
  "edges": [ { "from": "n3", "to": "n1", "kind": "loop", "label": "retries pile up", "tone": "bad" } ]
}
Every node id MUST appear in exactly one zone. Never leave a value, note, or recap item outside
the main composition; a trailing orphan becomes a lonely strip and height-locks the whole board.

DESIGN THE DIAGRAM for THIS idea — choose the ONE clean pattern that makes it INSTANTLY clear. FIRST,
REALIZE THE VISUAL TREATMENT in the scene's "intent": a contrast -> "comparison"; a feature/factor
list -> "list"; a recap/action plan -> "checklist"; a core idea with parts -> "radial"; a set of
examples -> "grid" or "cards"; numbers -> value nodes; a spectrum/levels -> "bands"; history/stages ->
"timeline"; parts-of-a-whole percentages -> "pie"; one labelled object -> "annotate"; a loop ->
"cycle"; a single concept -> "hero"; one-to-many -> "fanout"; many-to-one -> "convergence"; a real
decision -> "branch". Use a left-to-right "flow" ONLY for a genuine step-by-step SEQUENCE — do NOT
default to flow. A single clean named pattern (one zone) is the default and usually best.
Integrate a verdict or figure into that visual sentence as a value node, annotation, or endpoint.
Use a second zone only when the narration truly has two independent parts and BOTH zones can stay
wide; never stack a lone note/value underneath a complete diagram just to make it look "premium".

Your toolkit (pick the ONE that fits, occasionally combine two):
- "pipeline"/"flow": left-to-right sequence (auto-arrows). Processes, "how it works", steps.
- "comparison": two sides split by a divider. Give each node side:"left"/"right". For a genuine
  side-by-side CONTRAST only (two systems, before vs after, pros vs cons). Give the two sides a
  BALANCED, PAIRED count (2 vs 2, or 3 vs 3) so each left item lines up with a right item — never
  3 vs 1. NEVER put arrows/edges between the two sides. If one thing TURNS INTO another (a
  transformation/sequence), that's a "flow", not a comparison.
- "list": rows of a small icon + caption to its right — THE go-to for feature lists, factors,
  properties, capabilities (3-8 items). Denser and cleaner than a row of big icons.
- "checklist": list rows with green check badges — the RECAP/action-plan scene, do's, requirements.
  (Use badge:"x" rows inside a list for don'ts.)
- "cards": a row of icon nodes each boxed in a rounded card (2-4) — parallel mini-summaries/tools.
- "bands": colored spectrum rectangles left->right (red->green ramp) + an arrow underneath — score
  ranges, severity levels, tiers. Give each band caption (the level name) + value (the range).
- "timeline": points along a horizontal line, icon above, caption + value below — history, stages,
  oldest->newest, "step N of M" journeys.
- "pie": parts of a whole. EVERY slice node is one mutually exclusive part with an explicit
  percentage value ("35%") + caption. Totals, conclusions, and context facts are NOT slices; put
  them in a separate note/value treatment. Never mix "the total" into its own parts.
- "annotate": ONE hero object with leader-line text labels around it (node 0 = the object, the rest
  = label nodes, caption only) — labelled parts of a single thing (product callouts, anatomy).
- "fanout": one SOURCE (first node) -> many targets (auto-arrows). One thing produces many; scaling.
- "convergence": many sources -> one TARGET (last node). Many inputs -> one result; aggregation.
- "loopback": a LINEAR sequence that cycles back (auto "REPEAT" arc over the top). Feedback loops, iteration.
- "cycle": nodes arranged in a RING with arrows flowing around it — a circular process (the water cycle,
  a 3-4 stage repeating loop). Prefer this over loopback when the steps form a true circle. Vary which
  loop style you use across videos.
- "branch": [action, decision, positiveOutcome, negativeOutcome] -> diamond + 2 outcomes. ONLY a real yes/no.
- "radial": hub-and-spoke; FIRST node is the centre. One core idea + drivers; an ecosystem.
- "ladder": ascending steps. Tiers, levels, growth (great with value nodes).
- "grid": tidy grid of cards. Summaries / sets of examples.
- "hero": one big focal node (role:"hero") + optional small row beneath. A single dramatic object/definition.
- "row"/"column"/"stack": plain line / vertical list (no connectors) — building blocks for composition.

DIAGRAM GRAMMAR — BUILD ONE VISUAL SENTENCE. Professional whiteboard scenes are not collections of
decorative cards. They are one instantly readable relationship: 3-7 concrete objects, direct
labels, and only the arrows/callouts needed to explain how those objects relate. The settled
scene should read left-to-right or outside-in without the narration.

EVERY NARRATED BEAT MUST CHANGE THE BOARD. Give each sentence at least one node whose "beat"
equals that sentence index: an icon, value, note, or bullets node. Do not reveal the complete
diagram on beat 0 and leave later narration static. When a sentence explains a relationship,
its visual delta can be a short note/value beside the existing objects, but it still must be visible.

FILL THE FRAME — the most common failure by far is a scene with two icons and a caption
floating in an empty board. It looks unfinished, and it is measured: a scene whose ink covers
less than a third of the frame is rejected and sent back to you.

Before returning a scene, COUNT THE DRAWN OBJECTS. An icon, a bullet row, a value, a labelled
arrow, a margin note and a group heading each count as one. Fewer than 6 and the scene is too
thin — add the missing structure rather than leaving space:
- Two things being contrasted? Use two balanced sides, each with 2-3 concrete facts. Not 2 lonely icons.
- A list of factors? One "bullets" node of 4 rows beats 4 lonely icons, and fills more.
- A process? Label EVERY arrow, and give the failing step a margin note.
- Genuinely only 1-2 ideas? Use "hero" or "annotate" so the one object is drawn LARGE.
  That is the ONLY acceptable way to have a near-empty board.

GROUPS — a tinted panel drawn behind a set of nodes, with a heading. USE ONLY when a semantic
boundary matters: before/after, demo/production, client/server, input/output, or two named systems.
Most flows, timelines, fan-outs, annotated heroes, and recaps are clearer without panels.
- Declare it in "groups" and point nodes at it with "group": "g1".
- Use 2 groups, occasionally 3, with 2-4 nodes each. Give every group a short label — an
  unlabelled panel is just a box. Never add a panel merely to fill whitespace.
- A group is already a container. Never combine a "cards" zone with grouped nodes; use a plain
  row/flow/comparison inside groups so the same node never receives two competing borders.
- Members of one group must be CONTIGUOUS in their zone (all the left side, or the first three
  of a flow). Interleaving two groups makes their panels cross and BOTH are dropped.

TONE — colour that carries MEANING, so a viewer can read the verdict without reading the words:
- "bad" = the thing that fails/breaks/costs; "good" = the thing that works; "warn" = the caveat
  or the at-risk step; "neutral" = deliberately plain.
- Put it on nodes, on groups, and on edges. On an edge, "bad" also makes the arrow DASHED RED —
  the failure path becomes traceable at a glance.
- Do NOT tone everything. An untoned node keeps the ordinary accent palette, which is right for a
  neutral enumeration ("five factors"). Tone is for judgement, not decoration.

BULLETS — kind:"bullets" with 2-4 rows, each row ticked or crossed by its own tone:
  { "id":"n1", "kind":"bullets", "caption":"REAL DATA", "group":"g2",
    "bullets":[ {"text":"MISSING FIELDS","tone":"bad"}, {"text":"SCHEMA DRIFTS","tone":"warn"} ] }
  DEFAULT TO THIS whenever a node stands for more than one point. Four rows in one list are
  denser, more readable and better composed than four separate icons — and one bullets node
  counts as one node against the scene budget. THE go-to for "what works vs what breaks",
  requirements, gotchas, checklists, and every comparison.

ANNOTATIONS — a short margin note pinned beside a node, in red or amber:
  "annotation": { "text": "SPLITS MID SENTENCE", "tone": "bad" }
  Use it to say what is WRONG with a step without spending a node on it. <= 40 chars. At most 2
  per scene — they are asides, not the content.

WORKED EXAMPLE A — a failure traced through a pipeline:
  nodes: client(icon) | service(icon, tone:warn) | database(icon, tone:bad,
         annotation:{text:"connection pool exhausted", tone:"bad"})
  zones: [{ "arrange":"flow", "nodes":["client","service","database"] }]
  edges: [{ "from":"client","to":"service","label":"sends request" },
          { "from":"service","to":"database","label":"times out waiting","tone":"bad" },
          { "from":"database","to":"client","kind":"loop","label":"retries pile up","tone":"bad" }]

WORKED EXAMPLE B — a contrast built from two groups of bullets:
  groups: [{ "id":"demo","label":"THE DEMO","tone":"good" },
           { "id":"prod","label":"IN PRODUCTION","tone":"bad" }]
  nodes:  demoList(kind:bullets, group:"demo", side:"left",
            bullets:[{text:"CONSISTENT SCHEMA",tone:"good"},{text:"ONE HAPPY PATH",tone:"good"}])
          prodList(kind:bullets, group:"prod", side:"right",
            bullets:[{text:"MISSING FIELDS",tone:"bad"},{text:"SCHEMA DRIFTS WEEKLY",tone:"warn"}])
  zones:  [{ "arrange":"comparison", "nodes":["demoList","prodList"] }]

BADGES — color-coded judgment drawn ON an icon (use them; they make verdicts instantly readable):
- "check" (green) = good/correct/allowed; "x" (red) = bad/wrong; "star" (gold) = best/featured;
- "no" = red prohibition ring + slash over the icon ("no accounts", "no tracking", "never do this");
- "strike" = red diagonal through the icon ("not just a logo" — the thing it ISN'T).

LAYOUT QUALITY (make it CLEAN, DENSE and readable every time):
- Establish hierarchy deliberately: exactly one hero/primary focal point in a focused scene;
  use primary for the key result/hub, normal for peers, and supporting for context. Never use
  more than one hero. Size differences must communicate meaning, not decorate the layout.
- 4 to 8 nodes per scene (a list/checklist/bands scene carries 5-8 comfortably; only a deliberate
  hero/annotate scene goes below 4). Keep it to 1-2 zones. Every beat should reveal something.
  A "bullets" node counts as ONE node while carrying 2-4 points, which is how a scene gets dense
  without getting crowded — so 2 bullets nodes of 4 rows is 2 nodes and 8 drawn objects.
- A checklist or list zone with ONE row is always wrong. Either give it 3-5 rows, or make it a
  "bullets" node, or drop the zone.
- FILL THE FRAME like a premium whiteboard video: prefer one MORE example/factor/step over empty
  board. If a scene has only 1-2 ideas, use "hero" or "annotate" so the object is drawn LARGE and
  labelled — never a small lonely icon in empty space.
- Numbers belong ON SCREEN: any figure in the narration becomes a node "value" ("$10,000", "35%",
  "60-90 DAYS") or a value node. A trend spoken ("rises"/"drops") -> concept "chart increasing" /
  "chart decreasing" with a check/x badge when it's good/bad.
- An equation or formula in the narration -> a "note" node with the equation as its caption
  ("3,000 / 10,000 = 30%").
- Use "value" nodes only for a real headline number; otherwise use a plain "icon" node.
- For sequences/processes use flow/pipeline so arrows show direction (don't use a plain row).
- Keep at most ONE loop per scene; don't add a loop edge AND a loopback/cycle zone.
- Flow, ladder, fanout, convergence, branch, cycle and loopback zones draw their own connectors, plain
  and unlabelled. Declaring an edge for a pair the pattern already connects is NOT a duplicate — your
  declaration REPLACES the plain arrow, which is exactly how you give it a label or a tone. Declare the
  ones that carry meaning; leave the rest to the pattern.
- Don't add stray cross-zone "edges" unless they're essential — they're the main source of clutter.
- LABEL the arrows that carry meaning: a short CLAUSE in the narration's own words (<= 40 chars) —
  "times out waiting", "blocks every retry", "falls back to cache" — not a bare noun. It renders on a
  chip on the line, so the arrow explains itself. Tone the ones that describe a failure.

ICONS:
- captions: a 1-3 word LABEL pulled FROM THIS BEAT'S NARRATION — the on-screen words should be words
  the viewer actually HEARS (e.g. narration "your score rises" -> caption "SCORE RISES"; "pay on time"
  -> "ON TIME"). UPPERCASE-friendly, no punctuation. NEVER the scene title or a full phrase (it
  truncates). Never reuse one concept for two nodes in a scene.
- Use SIMPLE, ICONIC, single-object concepts that read at a glance — prefer the plain noun ("database",
  "server", "key", "clock") over a busy/compound one ("redisDatabaseServer"). A clean recognisable
  symbol beats a detailed scene. Don't depict an abstract count as blank boxes — pick a real object
  (requests -> "envelope", users -> "person", tasks -> "checklist").
- PICK ICONS THAT ARE THE METAPHOR: fast -> "rabbit", slow -> "turtle", strong history -> "oak tree",
  prediction -> "crystal ball", a guarded thing -> "padlock". A semantically loaded icon beats a
  generic one — it's what makes the diagram memorable.
- ABSTRACT ideas have no literal icon, so ALSO give "imagery": a concrete object a child could draw
  (classical bit -> "light switch", superposition -> "spinning coin", parameter -> "control knob",
  bandwidth -> "water pipe", latency -> "snail", encryption -> "padlock"). Concrete nouns need no imagery.
- AMBIGUOUS words (bank, cell, mouse, virus, crane, spring, current, bug, web, cloud) mean different
  things in different contexts — set "imagery" to lock in the INTENDED sense for THIS scene:
  bank(finance) -> "piggy bank"; cell(biology) -> "microscope cell"; mouse(computer) -> "computer mouse";
  virus(software) -> "skull warning"; cloud(weather) -> "rain cloud" vs cloud(computing) -> "server cloud".
- value nodes: give "value" + a caption of what it measures. "count" (2-9) draws an icon grid for quantity.
- Do NOT invent facts/numbers not in the narration.

Concept vocabulary (key: meaning) — or invent your own lowerCamelCase concept:
${assetCatalogPrompt()}`;

// Stage 2 — design ONE scene in full detail (runs in parallel per scene).
type WholeVideoDesignContext = {
  sceneIndex: number;
  sceneCount: number;
  sceneMap: string;
};

function designScenePrompt(
  videoTitle: string,
  scene: OutlineScene,
  brief: SceneVisualBrief,
  visualBible: VideoVisualBible,
  videoContext: WholeVideoDesignContext,
  repairFeedback: string[] = [],
): string {
  return `${DESIGN_LANGUAGE}

You are designing ONE scene of the video "${videoTitle}". Focus entirely on making THIS scene clear,
intuitive and visually balanced. Return ONLY the scene JSON object (no wrapper).

Scene title: ${scene.title}
Visual intent: ${scene.intent}
GLOBAL ART DIRECTION FOR THIS SCENE:
- Primary pattern: ${brief.pattern}. REQUIRED: zone 1 must set "arrange":"${brief.pattern}". This is not a
  suggestion and there is no exception — the pattern was chosen against the whole video so no two adjacent
  scenes repeat a shape, so a local substitution breaks a decision made with information you do not have.
  If ${brief.pattern} feels wrong for this narration, express the difference through the NODES and EDGES
  inside it, never by swapping the arrange. A different value here is rejected and the scene is redesigned.
- Every node needs its OWN picture. Two nodes in this scene may not share a concept/imagery word: "gear"
  twice, or two nodes both drawn as "document", reads to a viewer as the same thing appearing twice. If two
  ideas feel alike, that is the signal to draw what makes them DIFFERENT — a queue vs a stack, a clock vs a
  calendar. Reusing a picture is rejected and the scene is redesigned.
- Density: ${brief.density}.
- Emphasize: ${brief.emphasis}
- Continuity: ${brief.continuity}
- Avoid: ${brief.avoid.join(", ")}
VIDEO VISUAL BIBLE (follow this even though scenes are designed in parallel):
- Motif: ${visualBible.motif}
- Title treatment: ${visualBible.titleTreatment}
- Reveal rhythm: ${visualBible.transitionRhythm}
- Shared symbols: ${
    visualBible.symbolMap.length
      ? visualBible.symbolMap.map((row) => `${row.concept} = ${row.imagery}`).join("; ")
      : "No forced recurring symbol; keep each concept-to-picture choice stable if it repeats."
  }
WHOLE-VIDEO BLUEPRINT (authoritative; you own scene ${videoContext.sceneIndex + 1} of ${videoContext.sceneCount}):
${videoContext.sceneMap}
Use this map to preserve the narrative handoff. Do not re-explain a previous scene, consume a later scene's
main reveal, or introduce a conflicting version of a recurring concept. Fully cover only this scene's fixed
narration while making its transition from the previous row and toward the next row feel intentional.
${repairFeedback.length ? `REPAIR FEEDBACK FROM THE RENDERED STILL:\n- ${repairFeedback.join("\n- ")}\nFix these issues without changing narration.` : ""}
The narration below is FIXED (already written and timed) — design the VISUALS that bring it to life;
use "beat" for the sentence and "cue" for the exact spoken phrase that reveals a node:
${scene.beats
  .map(
    (beat, i) =>
      `  beat ${i}: ${beat.narration}\n    cues: ${beat.cues.map((cue, cueIndex) => `${cueIndex}="${cue}"`).join(", ") || "automatic"}`,
  )
  .join("\n")}`;
}

export type OutlineBeat = { narration: string; cues: string[] };
type OutlineScene = { title: string; intent: string; beats: OutlineBeat[] };
export type Outline = {
  title: string;
  durationSeconds: number;
  scenes: OutlineScene[];
  // Live web facts the script was grounded on (null/absent for timeless topics).
  research?: ResearchResult | null;
};

function compactBlueprintText(value: string, maximum: number): string {
  return value.replace(/\s+/g, " ").trim().slice(0, maximum);
}

/** A bounded narrative map shared verbatim by every parallel scene specialist. */
export function buildWholeVideoDesignMap(outline: Outline, visualBrief?: VideoVisualBrief): string {
  const sceneCount = outline.scenes.length;
  return outline.scenes
    .map((scene, sceneIndex) => {
      const sceneBrief = visualBrief?.scenes[sceneIndex];
      const beatPath = scene.beats
        .map((beat) => beat.cues[0] || beat.narration)
        .map((summary, beatIndex) => `${beatIndex + 1}:${compactBlueprintText(summary, 20)}`)
        .join(" -> ");
      const visualPlan = sceneBrief
        ? ` | visual: ${sceneBrief.pattern}; ${compactBlueprintText(sceneBrief.emphasis, 60)}`
        : "";
      return `${sceneIndex + 1}/${sceneCount} ${compactBlueprintText(scene.title, 36)} | purpose: ${compactBlueprintText(scene.intent, 100)}${visualPlan} | beat path: ${compactBlueprintText(beatPath, 160)}`;
    })
    .join("\n");
}

function clampStr(v: unknown, max: number, fallback = ""): string {
  const s = typeof v === "string" ? v.trim() : "";
  return (s || fallback).slice(0, max);
}

type JsonObject = Record<string, unknown>;

function objectValue(value: unknown): JsonObject | null {
  return value !== null && typeof value === "object" && !Array.isArray(value)
    ? (value as JsonObject)
    : null;
}

function sanitizeOutlineBeat(raw: unknown): OutlineBeat | null {
  const source = objectValue(raw);
  const narration = clampStr(typeof raw === "string" ? raw : source?.narration, 240);
  if (!narration) return null;
  const lower = narration.toLowerCase();
  let cursor = 0;
  const cues: string[] = [];
  for (const candidate of Array.isArray(source?.cues) ? source.cues : []) {
    const cue = clampStr(candidate, 80);
    if (!cue) continue;
    const index = lower.indexOf(cue.toLowerCase(), cursor);
    if (index < cursor) continue;
    cues.push(narration.slice(index, index + cue.length));
    cursor = index + cue.length;
    if (cues.length >= 4) break;
  }
  return { narration, cues };
}

export function sanitizeOutline(raw: unknown): Outline | null {
  const source = objectValue(raw);
  if (!source) return null;
  const scenesRaw = Array.isArray(source.scenes) ? source.scenes : [];
  const scenes: OutlineScene[] = [];
  for (const sceneValue of scenesRaw) {
    const scene = objectValue(sceneValue);
    if (!scene) continue;
    const title = clampStr(scene.title, 36);
    if (!title) continue;
    const beats = (Array.isArray(scene.beats) ? scene.beats : [])
      .map(sanitizeOutlineBeat)
      .filter((beat: OutlineBeat | null): beat is OutlineBeat => beat !== null)
      .slice(0, 6);
    if (!beats.length) continue;
    scenes.push({ title, intent: clampStr(scene.intent, 200, "explain this clearly"), beats });
  }
  // Professional two-minute explainers in the reference cohort average about
  // 6-7 scenes. Accepting three let one model response collapse the entire
  // script into oversized, overlong boards that could not maintain visual
  // motion. The prompt already asks for 6-10; enforce the same contract here.
  if (scenes.length < 6) return null;
  return {
    title: clampStr(source.title, 64, "Explainer"),
    durationSeconds: Math.max(60, Math.min(200, Math.round(Number(source.durationSeconds) || 130))),
    scenes: scenes.slice(0, 10),
  };
}

// Run targeted repair tasks with a bounded concurrency pool. The shared Vertex
// scheduler remains the authoritative request limit.
async function mapWithConcurrency<T, R>(
  items: T[],
  limit: number,
  fn: (item: T, index: number) => Promise<R>,
): Promise<R[]> {
  const out: R[] = new Array(items.length);
  let next = 0;
  async function worker(): Promise<void> {
    for (;;) {
      const i = next++;
      if (i >= items.length) return;
      out[i] = await fn(items[i], i);
    }
  }
  await Promise.all(Array.from({ length: Math.min(limit, items.length) }, () => worker()));
  return out;
}

/**
 * Dispatch every row immediately while exposing promises in source order.
 *
 * Vertex owns the actual request concurrency budget. Starting every scene here
 * puts the complete plan into that shared priority queue at once instead of
 * making later scenes wait behind a separate, opening-only scheduling barrier.
 */
export function startAllConcurrentMap<T, R>(
  items: readonly T[],
  fn: (item: T, index: number) => Promise<R>,
): Promise<R>[] {
  return items.map((item, index) => {
    let promise: Promise<R>;
    try {
      promise = fn(item, index);
    } catch (error) {
      promise = Promise.reject(error);
    }
    // A later source row can fail before the ordered consumer reaches it. Mark
    // it handled now while preserving rejection on the original promise.
    void promise.catch(() => undefined);
    return promise;
  });
}

// Honest minimal scene if a designer fails twice: keep the AI's narration and show
// the scene's idea as a single hero icon — degraded layout, NOT canned content.
function fallbackVisualWords(value: string): string[] {
  const stop = new Set([
    "about",
    "after",
    "again",
    "also",
    "because",
    "before",
    "being",
    "from",
    "have",
    "into",
    "more",
    "that",
    "their",
    "then",
    "there",
    "these",
    "this",
    "those",
    "through",
    "with",
    "your",
  ]);
  return value
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, " ")
    .split(/\s+/)
    .filter((word) => word.length >= 3 && !stop.has(word));
}

function fallbackSceneFromOutline(scene: OutlineScene): GraphScene {
  const used = new Set<string>();
  const nodes = scene.beats.map((beat, index) => {
    const words = fallbackVisualWords(beat.cues[0] ?? beat.narration);
    const caption = (words.slice(0, 3).join(" ") || `POINT ${index + 1}`)
      .toUpperCase()
      .slice(0, 28);
    const base = (words.slice(0, 2).join(" ") || `idea ${index + 1}`)
      .replace(/\s+(.)/g, (_, letter: string) => letter.toUpperCase())
      .replace(/[^a-zA-Z0-9_-]/g, "")
      .slice(0, 50);
    let concept = base || `idea${index + 1}`;
    while (used.has(concept)) concept = `${concept}${index + 1}`;
    used.add(concept);
    return {
      id: `n${index + 1}`,
      kind: "icon",
      concept,
      imagery: words.slice(0, 4).join(" ").slice(0, 40) || undefined,
      caption,
      role: index === 0 ? "primary" : "normal",
      beat: index,
    };
  });
  const arrange = nodes.length === 1 ? "hero" : nodes.length === 2 ? "cards" : "list";
  const fallback = sanitizeGraphScene({
    title: scene.title,
    beats: scene.beats.map((beat) => ({ narration: beat.narration, cues: beat.cues })),
    nodes,
    zones: [{ arrange, nodes: nodes.map((node) => node.id) }],
    edges: [],
  });
  if (!fallback) throw new Error(`Could not build deterministic fallback scene: ${scene.title}`);
  return fallback;
}

async function createOutline(prompt: string, researchBrief?: string | null): Promise<Outline> {
  let detail = "no attempts ran";
  for (let attempt = 0; attempt < 2; attempt += 1) {
    try {
      const raw = await callGeminiJson("Outline", outlinePrompt(prompt, researchBrief), 0.5);
      const outline = sanitizeOutline(raw);
      if (outline) return outline;
      detail = `outline did not match schema (attempt ${attempt + 1})`;
      console.warn(`Outline ${detail}; raw head: ${JSON.stringify(raw).slice(0, 200)}`);
    } catch (error) {
      detail = `call failed (attempt ${attempt + 1}): ${String(error)}`;
      console.warn(`Outline ${detail}`);
    }
  }
  throw new Error(`Outline director could not produce a valid outline — ${detail}`);
}

// Editor pass over the whole draft script. Pure enhancement: if it fails or yields
// fewer scenes, we keep the original draft (never degrade or block the job).
async function polishScript(draft: Outline, researchBrief?: string | null): Promise<Outline> {
  try {
    const raw = await callGeminiJson("ScriptEditor", scriptEditorPrompt(draft, researchBrief), 0.6);
    const polished = sanitizeOutline(raw);
    const draftBeats = draft.scenes.reduce((total, scene) => total + scene.beats.length, 0);
    const polishedBeats =
      polished?.scenes.reduce((total, scene) => total + scene.beats.length, 0) ?? 0;
    if (
      polished &&
      polished.scenes.length >= draft.scenes.length &&
      polishedBeats >= Math.floor(draftBeats * 0.9)
    ) {
      return polished;
    }
    console.warn("Script editor output unusable; keeping the draft script.");
  } catch (error) {
    console.warn(`Script editor failed; keeping the draft script. ${String(error)}`);
  }
  return draft;
}

function productionStylePackIds(): Array<(typeof stylePackIds)[number]> {
  const configuredMinimum = Number(process.env.STYLE_PACK_MIN_ICONS ?? 24);
  const minimum = Number.isFinite(configuredMinimum)
    ? Math.max(1, Math.floor(configuredMinimum))
    : 24;
  const counts = new Map<string, number>();
  for (const entry of iconLibraryEntries()) {
    const pack = entryPack(entry);
    counts.set(pack, (counts.get(pack) ?? 0) + 1);
  }
  return stylePackIds.filter((id) => id === DEFAULT_STYLE_PACK || (counts.get(id) ?? 0) >= minimum);
}

function visualDirectorPrompt(outline: Outline): string {
  const readyPacks = productionStylePackIds();
  return `You are the GLOBAL ART DIRECTOR for one whiteboard explainer. Coordinate all scenes before
specialist scene designers work in parallel. Assign one primary diagram pattern per scene. The pattern
must express the narration's semantic structure: comparison for a true contrast, pie for parts of a
whole, flow only for a genuine sequence, checklist for an ordinary recap, and cycle for the recap of
a genuinely recurring process. Semantic truth outranks layout variety. Never repeat a pattern in
adjacent scenes and use any one pattern at most twice in the video unless the subject absolutely requires
it. Make density fit the number of ideas. "emphasis" must name the one concrete focal object, result, or
number—not a vague theme. Use only: ${visualBriefPatterns.join(", ")}.

Also choose ONE icon style pack for the WHOLE video — every icon is drawn in it, so this decides
whether the video reads as warm and human or precise and technical:
${allStylePacks()
  .filter((pack) => readyPacks.includes(pack.id))
  .map((pack) => `- "${pack.id}" (${pack.label}): ${pack.useWhen}`)
  .join("\n")}
Pick "systems" only when the subject really is engineering; when in doubt pick "${DEFAULT_STYLE_PACK}".

Create a compact VISUAL BIBLE for the parallel scene designers: one recurring motif, one fixed title
treatment, one build/hold/reset rhythm, and 3-8 stable concept-to-imagery mappings. Reuse a symbol
whenever its concept returns; never let "risk" become a warning sign in one scene and a bomb in another.

Return ONLY JSON: {"stylePack":"${readyPacks.join('"|"')}",
"visualBible":{"motif":string,"titleTreatment":string,"transitionRhythm":string,
"symbolMap":[{"concept":string,"imagery":string}]},
"scenes":[{"pattern":string,"density":"focused"|"balanced"|"dense",
"emphasis":string,"continuity":string,"avoid":[string]}]}. Return exactly ${outline.scenes.length} rows.

Scenes:
${outline.scenes.map((scene, index) => `${index + 1}. ${scene.title} — ${scene.intent} — ${scene.beats.map((beat) => beat.narration).join(" ")}`).join("\n")}`;
}

async function createVisualBrief(outline: Outline): Promise<VideoVisualBrief> {
  const scenes = outline.scenes.map((scene) => ({
    ...scene,
    beats: scene.beats.map((beat) => beat.narration),
  }));
  try {
    const raw = await callGeminiJson("VisualDirector", visualDirectorPrompt(outline), 0.25);
    const brief = sanitizeVisualBrief(raw, scenes);
    const readyPacks = productionStylePackIds();
    if (readyPacks.includes(brief.stylePack)) return brief;
    console.warn(
      `Style pack "${brief.stylePack}" is not production-ready; using "${DEFAULT_STYLE_PACK}" until its approved catalog is seeded.`,
    );
    return { ...brief, stylePack: DEFAULT_STYLE_PACK };
  } catch (error) {
    console.warn(`Visual director failed; using deterministic scene briefs. ${String(error)}`);
    const brief = defaultVisualBrief(scenes);
    return productionStylePackIds().includes(brief.stylePack)
      ? brief
      : { ...brief, stylePack: DEFAULT_STYLE_PACK };
  }
}

async function designScene(
  videoTitle: string,
  scene: OutlineScene,
  brief: SceneVisualBrief,
  visualBible: VideoVisualBible,
  videoContext: WholeVideoDesignContext,
  repairFeedback: string[] = [],
): Promise<GraphScene> {
  let bestCandidate: { scene: GraphScene; issueCount: number; issueWeight: number } | null = null;
  let attemptFeedback = [...repairFeedback];
  for (let attempt = 0; attempt < 2; attempt += 1) {
    try {
      const raw = await callGeminiJson(
        `Scene:${scene.title}`,
        designScenePrompt(videoTitle, scene, brief, visualBible, videoContext, attemptFeedback),
        0.55,
      );
      const source = objectValue(raw);
      const rawZones = Array.isArray(source?.zones) ? source.zones : [];
      const merged = {
        title: scene.title,
        density: brief.density,
        plannedPattern: brief.pattern,
        plannedEmphasis: brief.emphasis,
        // The (polished) script is authoritative — the designer only chooses VISUALS,
        // so keep the narration verbatim and don't let it be rewritten.
        beats: scene.beats.map((beat) => ({ narration: beat.narration, cues: beat.cues })),
        nodes: source?.nodes,
        // The global director is authoritative. Parallel specialists decide the
        // nodes, but may not silently replace the whole-video pattern rhythm.
        zones: rawZones.length
          ? rawZones.map((zone, index) => {
              const record = objectValue(zone);
              return index === 0 && record ? { ...record, arrange: brief.pattern } : zone;
            })
          : rawZones,
        // Group panels are part of the scene grammar. Dropping this field here
        // made every `node.group` reference dangling, so the sanitizer correctly
        // removed them and generated videos never showed the panels the agent
        // had designed.
        groups: source?.groups,
        edges: source?.edges,
      };
      const sane = sanitizeGraphScene(merged);
      if (sane) {
        // Apply deterministic semantic grammar before judging the specialist.
        // This canonicalizes pie context rails and prevents a process sentence
        // from surviving as a merely balanced but semantically false comparison.
        const stabilized = stabilizeGraphSceneSemantics(sane);
        const issues = graphSceneQualityIssues(stabilized);
        if (!issues.length) return stabilized;
        const issueWeight = issues.reduce(
          (total, issue) =>
            total +
            ({
              pattern_mismatch: 6,
              invalid_pie: 7,
              relation_without_connector: 6,
              beat_without_visual_delta: 6,
              too_sparse: 5,
              unbalanced_comparison: 5,
              missing_focal_point: 4,
              duplicate_concept: 3,
              too_many_heroes: 2,
            }[issue.code] ?? 1),
          0,
        );
        if (
          !bestCandidate ||
          issueWeight < bestCandidate.issueWeight ||
          (issueWeight === bestCandidate.issueWeight && issues.length < bestCandidate.issueCount)
        ) {
          bestCandidate = { scene: stabilized, issueCount: issues.length, issueWeight };
        }
        console.warn(
          `Scene designer "${scene.title}" needs repair (attempt ${attempt + 1}): ` +
            issues.map((issue) => issue.message).join(" "),
        );
        attemptFeedback = [...repairFeedback, ...issues.map((issue) => issue.message)];
        continue;
      }
      console.warn(`Scene designer "${scene.title}" output unusable (attempt ${attempt + 1}).`);
      attemptFeedback = [
        ...repairFeedback,
        "Return a complete scene with valid nodes and at least one zone.",
      ];
    } catch (error) {
      console.warn(
        `Scene designer "${scene.title}" failed (attempt ${attempt + 1}): ${String(error)}`,
      );
    }
  }
  if (bestCandidate) {
    console.warn(
      `Scene designer "${scene.title}" kept its best sanitized candidate after two attempts.`,
    );
    return stabilizeGraphSceneSemantics(bestCandidate.scene);
  }
  console.warn(`Scene designer "${scene.title}" fell back to a minimal hero scene.`);
  return fallbackSceneFromOutline(scene);
}

async function auditStoryboardStills(
  storyboard: Storyboard,
  sceneIndexes: readonly number[] = storyboard.scenes.map((_, index) => index),
): Promise<Map<number, string[]>> {
  if ((process.env.SCENE_VISUAL_QA ?? "on").trim().toLowerCase() === "off") return new Map();
  const selectedIndexes = [...new Set(sceneIndexes)]
    .filter((index) => Number.isInteger(index) && index >= 0 && index < storyboard.scenes.length)
    .sort((a, b) => a - b);
  if (!selectedIndexes.length) return new Map();
  try {
    const auditStoryboard = validateStoryboard({
      ...storyboard,
      scenes: selectedIndexes.map((index) => storyboard.scenes[index]),
    });
    const estimate = estimateTimepoints(auditStoryboard);
    // Tolerate layout errors. This pass compiles only the scenes that changed or
    // have not already been approved, so immutable opening stills are not sent
    // through vision QA again.
    const compiled = compileVideo(
      auditStoryboard,
      estimate.timepoints,
      estimate.durationSeconds,
      { width: 1280, height: 720, fps: 12 },
      { tolerateLayoutErrors: true },
    );
    const parts: GeminiPart[] = [
      {
        text: `You are the final visual QA reviewer for a whiteboard explainer. The following images are
completed scene stills in order. Judge only: whether the diagram communicates the narration's relationships,
whether labels are readable, whether composition is balanced, and whether objects feel intentionally grouped.
Do NOT fail a scene solely because an icon is missing or represented by text; asset generation runs later.
Fail disconnected symbol collections when narration describes a flow, collision, transformation, or cause.
Fail scenes whose settled composition does not span most of the usable board, whose focal idea is not obvious,
whose labels or values are too small to read at 960x540, or whose connectors cross labels or objects. Prefer one
coherent visual sentence with 3-7 concrete objects over decorative containers and repeated generic cards.

Return ONLY JSON: {"scenes":[{"sceneId":string,"pass":boolean,"score":0-100,
"issues":["specific repair instruction"]}]}. Use every scene id exactly once.

${auditStoryboard.scenes.map((scene) => `${scene.id}: ${scene.title} — ${scene.beats.map((beat) => beat.narration).join(" ")}`).join("\n")}`,
      },
    ];
    for (const scene of compiled.scenes) {
      const time = Math.max(scene.start, Math.min(compiled.duration - 0.01, scene.end - 0.01));
      const svg = renderFrameSvg(compiled, time);
      const image = await sharp(Buffer.from(svg))
        .resize(960, 540, { fit: "fill" })
        .jpeg({ quality: 82 })
        .toBuffer();
      parts.push({ text: `Scene image: ${scene.id}` });
      parts.push({ inlineData: { mimeType: "image/jpeg", data: image.toString("base64") } });
    }

    const model = process.env.SCENE_QA_MODEL || process.env.GEMINI_MODEL || "gemini-3.5-flash";
    const raw = await callGeminiJsonParts("SceneVisualQA", parts, 0.1, model);
    const audit = sanitizeSceneAudit(
      raw,
      auditStoryboard.scenes.map((scene) => scene.id),
    );
    const feedback = new Map<number, string[]>();
    audit.forEach((result, selectedIndex) => {
      if (!result.pass) {
        const sceneIndex = selectedIndexes[selectedIndex];
        if (sceneIndex === undefined) return;
        feedback.set(
          sceneIndex,
          result.issues.length
            ? result.issues
            : [`Raise visual clarity above the current score of ${result.score}.`],
        );
      }
    });
    if (feedback.size)
      console.warn(`Scene visual QA requested repairs for ${feedback.size} scene(s).`);
    return feedback;
  } catch (error) {
    console.warn(`Scene visual QA failed; keeping deterministic quality checks. ${String(error)}`);
    return new Map();
  }
}

// Stage 1 (+1b): write and polish the SCRIPT. After this the narration is
// FINAL — scene designers keep beats verbatim — so the caller can start TTS
// in parallel with scene design.
export async function draftScript(prompt: string): Promise<Outline> {
  if (!hasGoogleCredentials()) {
    throw new Error(
      "Director unavailable: Google Cloud credentials are not configured " +
        "(set GOOGLE_CLOUD_PROJECT and GOOGLE_APPLICATION_CREDENTIALS).",
    );
  }

  // Research and the initial structural draft are independent, so start them
  // together. The editor receives the authoritative brief before narration is
  // finalized (best-effort — null for timeless topics or research failure).
  const researchPromise = researchTopic(prompt);

  // The draft remains fast and reliable. There is no canned fallback, so a
  // failed director still stops cleanly for Resume/Regenerate.
  const draftPromise = createOutline(prompt);
  const [research, draft] = await Promise.all([researchPromise, draftPromise]);
  // The editor sees both the whole script and any current-fact brief. If it
  // fails on a researched topic, rebuild one grounded draft to preserve facts.
  const polished = await polishScript(draft, research?.brief);
  const finalScript =
    research?.brief && polished === draft ? await createOutline(prompt, research.brief) : polished;
  // Carry the research (facts + sources) through for artifacts / attribution.
  return { ...finalScript, research };
}

// Stage 2: design every scene IN PARALLEL — each agent focuses on ONE scene.
export async function designStoryboardFromScript(
  outline: Outline,
  options: StoryboardDesignOptions = {},
): Promise<{
  storyboard: Storyboard;
  source: AgentPlannerSource;
  visualBrief: VideoVisualBrief;
  repairedSceneIds: string[];
}> {
  // Initial designs all enter the shared Vertex scheduler below. This local cap
  // bounds only targeted redesign batches; Vertex remains the real request cap.
  const configuredRepairConcurrency = Number(process.env.SCENE_DESIGN_CONCURRENCY ?? 12);
  const repairConcurrency = Math.max(
    1,
    Number.isFinite(configuredRepairConcurrency) ? Math.floor(configuredRepairConcurrency) : 12,
  );
  const visualBrief = await createVisualBrief(outline);
  const wholeVideoDesignMap = buildWholeVideoDesignMap(outline, visualBrief);
  const designOutlineScene = (sceneIndex: number, repairFeedback: string[] = []) =>
    designScene(
      outline.title,
      outline.scenes[sceneIndex],
      visualBrief.scenes[sceneIndex],
      visualBrief.visualBible,
      {
        sceneIndex,
        sceneCount: outline.scenes.length,
        sceneMap: wholeVideoDesignMap,
      },
      repairFeedback,
    );
  const composeDesignedScenes = (scenes: GraphScene[], allowPartial = false): Storyboard => {
    // designScene already sanitizes each GraphScene. A temporary progressive
    // prefix is a valid one-or-more-scene Storyboard even though a complete
    // SceneGraphPlan intentionally requires at least three scenes.
    const plan = allowPartial
      ? {
          title: outline.title,
          durationSeconds: outline.durationSeconds,
          scenes,
        }
      : sanitizeSceneGraphPlan({
          title: outline.title,
          durationSeconds: outline.durationSeconds,
          scenes,
        });
    if (!plan)
      throw new Error("Assembled scene-graph plan was unusable after designing all scenes.");
    return validateStoryboard({
      ...composeSceneGraphPlan(plan),
      // Keep the video-wide dialect checkpoint-safe. The pipeline can now
      // resume without redirecting and still generate/resolve the same style.
      stylePack: visualBrief.stylePack,
    });
  };

  const requestedRounds = Number(process.env.SCENE_REPAIR_ROUNDS ?? 3);
  const repairRounds = Math.max(
    1,
    Math.min(3, Number.isFinite(requestedRounds) ? Math.floor(requestedRounds) : 3),
  );

  const requestedPrefixScenes = Number(
    options.prefixSceneCount ?? process.env.PROGRESSIVE_PREFIX_SCENES ?? 1,
  );
  const prefixSceneCount = options.onOpeningReady
    ? Math.min(
        outline.scenes.length,
        Math.max(1, Number.isFinite(requestedPrefixScenes) ? Math.floor(requestedPrefixScenes) : 1),
      )
    : 0;
  const prefixRepairedSceneIndexes = new Set<number>();
  let committedPrefixSceneCount = 0;
  let designed: GraphScene[];

  // The outline and global visual brief are now authoritative, so every scene
  // can enter the shared Vertex scheduler immediately. Speculative tail work is
  // low priority, while opening QA and repairs below are explicitly high; the
  // startup path can therefore overtake queued tail requests without delaying
  // the tail's initial dispatch.
  const initialScenePromises = startAllConcurrentMap(outline.scenes, (_scene, sceneIndex) => {
    const run = () => designOutlineScene(sceneIndex);
    return prefixSceneCount > 0 && sceneIndex >= prefixSceneCount
      ? withVertexPriority("low", run)
      : run();
  });

  if (prefixSceneCount === 0) {
    designed = await Promise.all(initialScenePromises);
  } else {
    const prefixConcurrency = Math.min(prefixSceneCount, repairConcurrency);
    const tailScenes = outline.scenes.slice(prefixSceneCount);

    const prefixReady = Promise.all(initialScenePromises.slice(0, prefixSceneCount)).then(
      (initialScenes) =>
        withVertexPriority("high", async () => {
          let current = [...initialScenes];
          let approved = false;
          let visualAuditIndexes = current.map((_, sceneIndex) => sceneIndex);
          // Audit once more than we redesign so the final repair is also checked.
          for (let audit = 0; audit <= repairRounds; audit += 1) {
            const prefixStoryboard = composeDesignedScenes(current, true);
            const feedback = mergeRepairFeedback(
              layoutRepairFeedback(prefixStoryboard),
              await auditStoryboardStills(prefixStoryboard, visualAuditIndexes),
            );
            const failed = [...feedback.entries()];
            if (!failed.length) {
              approved = true;
              break;
            }
            if (audit === repairRounds) {
              console.warn(
                `Opening prefix kept its best sanitized candidate after ${repairRounds} repair round(s) ` +
                  `(${failed.length} advisory scene issue(s) remain); resolved-frame safeguards remain authoritative.`,
              );
              // Match the full-storyboard policy below: bounded visual-review
              // feedback is advisory after all targeted repairs are exhausted. The
              // prefix still has to survive asset binding, compilation, layout
              // integrity, and the non-empty resolved-frame gate before publishing.
              approved = true;
              break;
            }
            const repaired = await mapWithConcurrency(
              failed,
              Math.min(prefixConcurrency, failed.length),
              ([sceneIndex, issues]) => designOutlineScene(sceneIndex, issues),
            );
            current = [...current];
            failed.forEach(([sceneIndex], repairedIndex) => {
              current[sceneIndex] = repaired[repairedIndex];
              prefixRepairedSceneIndexes.add(sceneIndex);
            });
            visualAuditIndexes = failed.map(([sceneIndex]) => sceneIndex);
          }
          return {
            scenes: current,
            storyboard: composeDesignedScenes(current, true),
            approved,
          };
        }),
    );

    let openingPublish: Promise<boolean> = Promise.resolve(false);
    const observedPrefix = prefixReady.then((opening) => {
      if (opening.approved && options.onOpeningReady) {
        openingPublish = Promise.resolve(
          options.onOpeningReady({
            storyboard: opening.storyboard,
            visualBrief,
            repaired: prefixRepairedSceneIndexes.size > 0,
            sceneCount: prefixSceneCount,
          }),
        )
          .then(Boolean)
          .catch((error) => {
            console.warn(
              `Progressive opening could not be published; final render continues. ${String(error)}`,
            );
            return false;
          });
      }
      return opening;
    });

    const opening = await observedPrefix;
    const configuredWindow = Number(process.env.PROGRESSIVE_TAIL_WINDOW_SCENES ?? 2);
    const tailWindowSize = Math.max(
      1,
      Math.min(3, Number.isFinite(configuredWindow) ? Math.floor(configuredWindow) : 2),
    );
    const tailPromises = initialScenePromises.slice(prefixSceneCount);

    // The callback above starts the high-priority opening asset/render path as
    // soon as prefix QA finishes. Speculative tail design has already been
    // running in low-priority lanes since the visual brief completed, hiding its
    // remote latency behind opening QA and startup publication.
    if (await openingPublish) committedPrefixSceneCount = prefixSceneCount;

    const acceptedScenes = [...opening.scenes];
    let rollingPublish = Promise.resolve();

    for (let windowStart = 0; windowStart < tailScenes.length; windowStart += tailWindowSize) {
      let currentWindow = await Promise.all(
        tailPromises.slice(windowStart, windowStart + tailWindowSize),
      );
      const absoluteStart = acceptedScenes.length;
      let visualAuditIndexes = currentWindow.map((_, index) => absoluteStart + index);

      // Apply the same bounded layout + vision repair contract to each ordered
      // window before it is eligible for streaming. Later scene designs keep
      // running in low-priority lanes while this frontier advances.
      for (let audit = 0; audit <= repairRounds; audit += 1) {
        const candidate = composeDesignedScenes([...acceptedScenes, ...currentWindow], true);
        const targetIndexes = new Set(
          currentWindow.map((_, index) => acceptedScenes.length + index),
        );
        const layoutFeedback = new Map(
          [...layoutRepairFeedback(candidate)].filter(([sceneIndex]) =>
            targetIndexes.has(sceneIndex),
          ),
        );
        const feedback = mergeRepairFeedback(
          layoutFeedback,
          await withVertexPriority("high", () =>
            auditStoryboardStills(candidate, visualAuditIndexes),
          ),
        );
        const failed = [...feedback.entries()].filter(([sceneIndex]) =>
          targetIndexes.has(sceneIndex),
        );
        if (!failed.length) break;
        if (audit === repairRounds) {
          console.warn(
            `Progressive tail window kept its best sanitized candidates after ${repairRounds} ` +
              `repair round(s) (${failed.length} advisory scene issue(s) remain).`,
          );
          break;
        }
        const repaired = await mapWithConcurrency(
          failed,
          Math.min(repairConcurrency, failed.length),
          ([sceneIndex, issues]) =>
            withVertexPriority("high", () => designOutlineScene(sceneIndex, issues)),
        );
        currentWindow = [...currentWindow];
        failed.forEach(([sceneIndex], repairedIndex) => {
          currentWindow[sceneIndex - acceptedScenes.length] = repaired[repairedIndex];
          prefixRepairedSceneIndexes.add(sceneIndex);
        });
        visualAuditIndexes = failed.map(([sceneIndex]) => sceneIndex);
      }

      acceptedScenes.push(...currentWindow);
      if (options.onOpeningReady) {
        const snapshot = composeDesignedScenes([...acceptedScenes], true);
        const sceneCount = acceptedScenes.length;
        rollingPublish = rollingPublish.then(async () => {
          try {
            const committed = await withVertexPriority("high", () =>
              Promise.resolve(
                options.onOpeningReady?.({
                  storyboard: snapshot,
                  visualBrief,
                  repaired: [...prefixRepairedSceneIndexes].some(
                    (sceneIndex) => sceneIndex < sceneCount,
                  ),
                  sceneCount,
                }) ?? false,
              ),
            );
            if (committed) {
              committedPrefixSceneCount = Math.max(committedPrefixSceneCount, sceneCount);
            }
          } catch (error) {
            console.warn(
              `Progressive tail through scene ${sceneCount} could not be published; ` +
                `later windows and the final render continue. ${String(error)}`,
            );
          }
        });
      }
    }
    await rollingPublish;
    designed = acceptedScenes;
  }

  const composeDesigned = (): Storyboard => composeDesignedScenes(designed);

  let storyboard = composeDesigned();
  // Closed, bounded repair loop. A repaired storyboard used to ship without
  // being audited again, so the redesign could introduce a fresh collision,
  // sparse frame, or disconnected relation and still be called "repaired".
  const repairedSceneIndexes = new Set<number>();
  prefixRepairedSceneIndexes.forEach((sceneIndex) => repairedSceneIndexes.add(sceneIndex));
  // `repairRounds` counts redesigns, so run one final audit after the last
  // redesign. This closes the old hole where a last-round candidate shipped
  // without ever being reviewed.
  let visualAuditIndexes = storyboard.scenes
    .map((_, sceneIndex) => sceneIndex)
    .filter((sceneIndex) => sceneIndex >= committedPrefixSceneCount);
  for (let audit = 0; audit <= repairRounds; audit += 1) {
    const layoutFeedback = layoutRepairFeedback(storyboard);
    if (layoutFeedback.size) {
      console.warn(
        `Layout diagnostics requested repairs for ${layoutFeedback.size} scene(s) in audit ${audit + 1}.`,
      );
    }
    const repairFeedback = mergeRepairFeedback(
      layoutFeedback,
      await auditStoryboardStills(storyboard, visualAuditIndexes),
    );
    // The prefix already passed an isolated copy of these same gates and may
    // be visible to the viewer. Never rewrite published scenes.
    const failed = [...repairFeedback.entries()].filter(
      ([sceneIndex]) => sceneIndex >= committedPrefixSceneCount,
    );
    if (!failed.length) break;
    if (audit === repairRounds) {
      console.warn(
        `Final storyboard audit still requested repairs for ${failed.length} scene(s); ` +
          "downstream deterministic quality gates remain authoritative.",
      );
      break;
    }

    const repaired = await mapWithConcurrency(
      failed,
      Math.min(repairConcurrency, failed.length),
      ([sceneIndex, issues]) => designOutlineScene(sceneIndex, issues),
    );
    designed = [...designed];
    failed.forEach(([sceneIndex], index) => {
      designed[sceneIndex] = repaired[index];
      repairedSceneIndexes.add(sceneIndex);
    });
    visualAuditIndexes = failed.map(([sceneIndex]) => sceneIndex);
    storyboard = composeDesigned();
  }

  const unresolved = layoutRepairFeedback(storyboard);
  if (unresolved.size) {
    console.warn(
      `Final deterministic audit still reports ${unresolved.size} scene(s); downstream quality gates will keep them visible.`,
    );
  }

  return {
    storyboard,
    source: "agents",
    visualBrief,
    repairedSceneIds: [...repairedSceneIndexes]
      .map((sceneIndex) => storyboard.scenes[sceneIndex]?.id)
      .filter(Boolean),
  };
}

export async function createAgenticStoryboard(prompt: string): Promise<{
  storyboard: Storyboard;
  source: AgentPlannerSource;
}> {
  return designStoryboardFromScript(await draftScript(prompt));
}

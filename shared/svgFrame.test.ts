import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { test } from "node:test";
import { compileVideo } from "./layout";
import { validateStoryboard } from "./storyboard";
import { renderFrameSvg } from "./svgFrame";

// worker/render.ts deduplicates frames by hashing every frame once, then
// REGENERATES only the unique ones from the time that produced them (holding
// every frame's SVG in memory is hundreds of MB on a long video). That trade is
// only safe while renderFrameSvg is reproducible: if a second call at the same
// time returned different bytes — a lazily-warmed icon cache changing an
// asset's markup, say — a PNG would be filed under a hash it no longer matches
// and frames would show the wrong moment.
const storyboard = validateStoryboard({
  title: "Frame reproducibility",
  durationSeconds: 24,
  scenes: [
    {
      id: "scene_1",
      title: "TWO IDEAS",
      composition: "flow",
      beats: [
        {
          id: "beat_1",
          narration: "The first idea arrives on the board.",
          visual: { type: "asset", assetKey: "idea", label: "IDEA", shape: "square", position: "left" },
          elements: [
            {
              id: "el_idea",
              type: "asset",
              assetKey: "idea",
              label: "IDEA",
              x: 240,
              y: 300,
              width: 260,
              height: 260,
              revealStep: 0,
            },
            {
              id: "el_caption",
              type: "text",
              text: "FIRST",
              x: 240,
              y: 600,
              fontSize: 56,
              hierarchyTier: "primary",
              revealStep: 1,
            },
          ],
        },
        {
          id: "beat_2",
          narration: "A second idea joins it.",
          visual: { type: "asset", assetKey: "money", label: "VALUE", shape: "square", position: "right" },
          elements: [
            {
              id: "el_money",
              type: "asset",
              assetKey: "money",
              label: "VALUE",
              x: 900,
              y: 300,
              width: 260,
              height: 260,
              revealStep: 0,
            },
            {
              id: "el_arrow",
              type: "arrow",
              x: 420,
              y: 420,
              x2: 860,
              y2: 420,
              revealStep: 1,
            },
          ],
        },
      ],
    },
  ],
});

const compiled = compileVideo(
  storyboard,
  [
    { markName: "beat_1", timeSeconds: 0 },
    { markName: "beat_1__r0", timeSeconds: 0 },
    { markName: "beat_1__r1", timeSeconds: 2 },
    { markName: "beat_2", timeSeconds: 4 },
    { markName: "beat_2__r0", timeSeconds: 4 },
    { markName: "beat_2__r1", timeSeconds: 6 },
  ],
  10,
  { width: 1280, height: 720, fps: 12 },
  { tolerateLayoutErrors: true },
);

const hashOf = (svg: string): string => createHash("sha1").update(svg).digest("hex");

test("frame dedup survives regenerating a unique frame from its time", () => {
  const frameCount = Math.max(1, Math.floor(compiled.duration * compiled.fps));

  // Pass 1 — exactly what worker/render.ts does: hash every frame, remember the
  // time that first produced each distinct one.
  const firstTimeForHash = new Map<string, number>();
  for (let frame = 0; frame < frameCount; frame += 1) {
    const time = frame / compiled.fps;
    const hash = hashOf(renderFrameSvg(compiled, time));
    if (!firstTimeForHash.has(hash)) firstTimeForHash.set(hash, time);
  }
  assert.ok(firstTimeForHash.size > 1, "fixture should produce several distinct frames");
  assert.ok(firstTimeForHash.size < frameCount, "fixture should hold still enough to dedup");

  // Pass 2 — regenerate each unique frame the way the rasteriser pool does, now
  // that every cache the first pass touched is warm.
  for (const [hash, time] of firstTimeForHash) {
    assert.equal(
      hashOf(renderFrameSvg(compiled, time)),
      hash,
      `frame at ${time.toFixed(3)}s did not reproduce byte-for-byte`,
    );
  }
});

test("settled resolved icons receive a soft marker spot", () => {
  const svg = renderFrameSvg(compiled, 9.5);
  const spots = [...svg.matchAll(/data-icon-backplate="([^"]+)"[^>]*opacity="([\d.]+)"/g)];
  assert.ok(spots.length >= 2, "both resolved fixture icons should receive a marker spot");
  for (const [, id, rawOpacity] of spots) {
    const opacity = Number(rawOpacity);
    assert.ok(opacity >= 0.24 && opacity <= 0.27, `${id} has unexpected settled spot opacity ${opacity}`);
  }
});

// A text element's x/y is its ANCHOR — centre-x (text-anchor="middle") and the
// FIRST BASELINE — not a top-left corner. The write-on wipe once built its clip
// rect from elementBox(), which reads x/y as a corner and falls back to a 120px
// square when a text element has no width/height. That sliced the top and the
// left off every large number and note on the board: "700" rendered as a sliver
// of its own descenders. Guard the invariant directly — a reveal clip must
// always contain the glyphs it is revealing.
test("write-on text clips never cut into the glyphs they reveal", () => {
  const textElements = compiled.scenes
    .flatMap((scene) => scene.beats)
    .flatMap((beat) => beat.elements ?? [])
    .filter((element) => element.type === "text");
  assert.ok(textElements.length > 0, "fixture must contain text elements");

  // Sample the whole timeline so both the mid-wipe and settled states are seen.
  const frameCount = Math.max(1, Math.floor(compiled.duration * compiled.fps));
  let clipsChecked = 0;

  for (let frame = 0; frame < frameCount; frame += 1) {
    const svg = renderFrameSvg(compiled, frame / compiled.fps);
    const clips = new Map<string, { x: number; y: number; width: number; height: number }>();
    const clipPattern =
      /<clipPath id="(text_clip_[^"]+)"><rect x="(-?[\d.]+)" y="(-?[\d.]+)" width="([\d.]+)" height="([\d.]+)"\/><\/clipPath>/g;
    for (const match of svg.matchAll(clipPattern)) {
      clips.set(match[1], {
        x: Number(match[2]),
        y: Number(match[3]),
        width: Number(match[4]),
        height: Number(match[5]),
      });
    }

    for (const [id, clip] of clips) {
      // Every tspan drawn under this clip carries the anchor the renderer used.
      const groupStart = svg.indexOf(`url(#${id})`);
      assert.ok(groupStart > -1, `${id} is defined but never referenced`);
      const groupMarkup = svg.slice(groupStart, svg.indexOf("</g>", groupStart));
      for (const span of groupMarkup.matchAll(/<tspan x="(-?[\d.]+)" y="(-?[\d.]+)">([^<]*)<\/tspan>/g)) {
        const baselineY = Number(span[2]);
        const fontSize = Number(/font-size="([\d.]+)"/.exec(groupMarkup)?.[1] ?? 0);
        assert.ok(fontSize > 0, "clipped text must declare a font size");
        // Cap height sits ~0.72em above the baseline; descenders ~0.24em below.
        const inkTop = baselineY - fontSize * 0.72;
        const inkBottom = baselineY + fontSize * 0.24;
        assert.ok(
          clip.y <= inkTop && clip.y + clip.height >= inkBottom,
          `${id}: clip y ${clip.y}..${(clip.y + clip.height).toFixed(1)} cuts glyph ink ` +
            `${inkTop.toFixed(1)}..${inkBottom.toFixed(1)} for "${span[3]}"`,
        );
        // The wipe animates WIDTH, so only the settled state must span the text;
        // but the clip must always start left of the text's centre anchor, or
        // the reveal would eat the left half of the line.
        assert.ok(
          clip.x < Number(span[1]),
          `${id}: clip starts at x ${clip.x}, right of the text anchor ${span[1]}`,
        );
        clipsChecked += 1;
      }
    }
  }

  assert.ok(clipsChecked > 0, "fixture must exercise at least one write-on text clip");
});

test("a negation badge is never drawn over an icon that failed to resolve", () => {
  // A red ring or slash floating on blank canvas reads as a rendering fault, and
  // there is nothing to negate: no icon, no badge.
  const board = validateStoryboard({
    title: "Badge without an icon",
    durationSeconds: 24,
    scenes: [
      {
        id: "scene_1",
        title: "AVOID",
        composition: "flow",
        beats: [
          {
            id: "beat_1",
            narration: "Blind retries never work.",
            visual: { type: "asset", assetKey: "idea", label: "RETRIES", shape: "square", position: "center" },
            elements: [
              {
                id: "el_unresolvable",
                type: "asset",
                assetKey: "qqqq",
                label: "BLIND RETRIES",
                badge: "strike",
                x: 830,
                y: 420,
                width: 260,
                height: 260,
                revealStep: 0,
              },
            ],
          },
        ],
      },
    ],
  });
  const compiled = compileVideo(board, [{ markName: "beat_1", timeSeconds: 0 }], 24, {
    width: 1920,
    height: 1080,
    fps: 12,
  });
  const svg = renderFrameSvg(compiled, 23.5);
  assert.match(svg, /BLIND/, "the caption still renders");
  assert.doesNotMatch(svg, /#d64545/, "no negation stroke without an icon under it");
  assert.doesNotMatch(svg, /data-icon-backplate=/, "no marker spot without an icon under it");
});

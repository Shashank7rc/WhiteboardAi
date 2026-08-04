import assert from "node:assert/strict";
import { test } from "node:test";
import {
  assetLabelFontSize,
  badgeBounds,
  boxesOverlap,
  elementBox,
  sceneFitAnchor,
  sceneFitScale,
  sceneFitTarget,
  sceneFittedBox,
  sceneInkBounds,
  sceneMinTextPx,
  visualElementBounds,
  visualElementGeometry,
} from "./geometry";
import { sceneFitTokens } from "./designTokens";
import { measureTextLine, measureTextLines } from "./textMetrics";
import type { VisualElement } from "./storyboard";
import type { Box } from "./geometry";
import { iconGeometry } from "./openMojiAssets";

test("Patrick Hand measurements reflect glyph widths instead of character counts", () => {
  const wide = measureTextLine("WWW", 32);
  const narrow = measureTextLine("III", 32);
  assert.ok(wide.width > narrow.width * 2);
  assert.ok(wide.y < 0, "bounds should extend above the SVG baseline");
  assert.ok(wide.height > 0);
});

test("multiline measurement follows renderer baseline and line-height rules", () => {
  const one = measureTextLines(["ALPHA"], 300, 200, 30, 32.4);
  const two = measureTextLines(["ALPHA", "BETA"], 300, 200, 30, 32.4);
  assert.ok(two.height > one.height + 25);
  assert.ok(Math.abs((one.x + one.width / 2) - 300) < 4);
  assert.ok(two.y <= one.y);
});

test("canonical geometry covers every rich element type", () => {
  const elements: VisualElement[] = [
    { id: "el_asset", type: "asset", assetKey: "generic", label: "WIDE LABEL", x: 10, y: 20, width: 160, height: 120 },
    { id: "el_text", type: "text", text: "FIRST\nSECOND", x: 260, y: 100, fontSize: 30 },
    { id: "el_logo", type: "logo", label: "BRAND", x: 350, y: 20, width: 140, height: 80 },
    { id: "el_arrow", type: "arrow", x: 20, y: 250, x2: 180, y2: 250, strokeWidth: 8 },
    { id: "el_line", type: "line", x: 220, y: 250, x2: 390, y2: 250 },
    { id: "el_node", type: "node", x: 420, y: 220, width: 60, height: 60 },
    { id: "el_rect", type: "rect", x: 510, y: 220, width: 120, height: 70 },
    { id: "el_pie", type: "pieSlice", x: 660, y: 220, width: 90, height: 90, a1: 0, a2: 120 },
  ];

  for (const element of elements) {
    const bounds = visualElementBounds(element);
    assert.ok(Number.isFinite(bounds.x) && Number.isFinite(bounds.y), `${element.type} has finite origin`);
    assert.ok(bounds.width > 0 && bounds.height > 0, `${element.type} has positive bounds`);
  }

  const arrow = visualElementBounds(elements[3]);
  assert.deepEqual(arrow, { x: 16, y: 233, width: 175, height: 34 });
  const asset = visualElementGeometry(elements[0]);
  assert.ok(asset.labelBounds);
  assert.ok(asset.layoutBounds.height > elementBox(elements[0]).height);
});

test("optical metadata maps normalized ink into the element box", () => {
  const element: VisualElement = {
    id: "el_optical",
    type: "asset",
    assetKey: "generic",
    x: 100,
    y: 200,
    width: 240,
    height: 120,
    resolvedAsset: {
      provider: "local-openmoji",
      iconRef: "fixture",
      svgPath: "fixture.svg",
      opticalBounds: { x: 0.25, y: 0.1, width: 0.5, height: 0.8 },
      opticalCenter: { x: 0.5, y: 0.5 },
    },
  };
  const geometry = visualElementGeometry(element);
  assert.ok(geometry.opticalBounds);
  assert.ok(Math.abs(geometry.opticalBounds.x - 189.25) < 0.001);
  assert.ok(Math.abs(geometry.opticalBounds.y - 210.8) < 0.001);
  assert.ok(Math.abs(geometry.opticalBounds.width - 61.5) < 0.001);
  assert.ok(Math.abs(geometry.opticalBounds.height - 98.4) < 0.001);
  assert.deepEqual(geometry.inkBounds, geometry.opticalBounds);
  assert.ok(boxesOverlap(geometry.layoutBounds, geometry.inkBounds));
});

test("renderer optical normalization gives differently padded SVGs one visible scale", () => {
  const box = { x: 100, y: 200, width: 200, height: 200 };
  const wide = { x: 0.1, y: 0.35, width: 0.8, height: 0.3 };
  const tall = { x: 0.35, y: 0.1, width: 0.3, height: 0.8 };
  const wideGeometry = iconGeometry(box, 7, wide);
  const tallGeometry = iconGeometry(box, 7, tall);
  const wideMaximum = Math.max(wide.width, wide.height) * 100 * wideGeometry.scale;
  const tallMaximum = Math.max(tall.width, tall.height) * 100 * tallGeometry.scale;
  assert.ok(Math.abs(wideMaximum - 164) < 0.001);
  assert.ok(Math.abs(tallMaximum - 164) < 0.001);
  const wideCenterX = wideGeometry.x + (wide.x + wide.width / 2) * 100 * wideGeometry.scale;
  const wideCenterY = wideGeometry.y + (wide.y + wide.height / 2) * 100 * wideGeometry.scale;
  assert.ok(Math.abs(wideCenterX - 200) <= 1.2);
  assert.ok(Math.abs(wideCenterY - 300) <= 1.2);
});

test("asset label sizing is one shared tokenized rule", () => {
  const element: VisualElement = { id: "el_size", type: "asset", x: 0, y: 0 };
  assert.equal(assetLabelFontSize(element, 100), 23);
  assert.equal(assetLabelFontSize(element, 200), 30);
  assert.equal(assetLabelFontSize(element, 400), 33);
  assert.equal(assetLabelFontSize({ ...element, fontSize: 27 }, 400), 27);
});

// The scene fit exists to fill the frame, but a sparse scene used to stop
// zooming the moment its biggest icon hit the icon-size ceiling — leaving
// captions rendering around 14px, unreadable on a 1080p frame. Legibility now
// outranks that ceiling. It must never outrank `fit` itself, though: buying
// readable type by letting content spill off the frame is strictly worse.
test("scene fit zooms past the icon ceiling to keep type legible", () => {
  const target = sceneFitTarget(1920, 1080);

  // A sparse scene: small content, tiny type, plenty of room to zoom.
  const sparse = { x: 0, y: 0, width: 400, height: 240 };
  const smallText = 16;
  const cappedByIcons = sceneFitScale(sparse, target, 1080, 380, 0);
  const withLegibility = sceneFitScale(sparse, target, 1080, 380, smallText);

  assert.ok(
    withLegibility > cappedByIcons,
    `legibility should lift the scale above the icon ceiling (${cappedByIcons} -> ${withLegibility})`,
  );
  assert.ok(
    smallText * withLegibility >= sceneFitTokens.minimumRenderedTextPx - 0.01,
    `text should reach the ${sceneFitTokens.minimumRenderedTextPx}px floor, got ${(smallText * withLegibility).toFixed(1)}px`,
  );

  // A crowded scene can only fit by shrinking; legibility must not force a zoom
  // that pushes content outside the target band.
  const crowded = { x: 0, y: 0, width: 4000, height: 2400 };
  const fit = Math.min(target.width / crowded.width, target.height / crowded.height);
  const crowdedScale = sceneFitScale(crowded, target, 1080, 300, smallText);
  assert.ok(
    crowdedScale <= fit + 1e-9,
    `crowded scene must stay within fit (${fit.toFixed(3)}), got ${crowdedScale.toFixed(3)}`,
  );
});

// Captions are the first thing to become unreadable, so the fit has to see the
// type hanging off an icon — not just standalone text elements.
test("sceneMinTextPx measures icon captions, not only text elements", () => {
  const elements: VisualElement[] = [
    { id: "el_icon", type: "asset", assetKey: "rocket", label: "TINY CAPTION", x: 0, y: 0, width: 90, height: 90 },
    { id: "el_value", type: "text", text: "700", x: 200, y: 200, fontSize: 58 },
  ];
  const measured = sceneMinTextPx(elements);
  const captionSize = assetLabelFontSize(elements[0], 90);
  assert.equal(measured, captionSize, "the icon caption is the smallest type in the scene");
  assert.ok(measured < 58, "and it must win over the large value text");
});

test("negation badges push the caption clear of the ring and the slash", () => {
  const base = { id: "n1", type: "asset" as const, asset: "gear", label: "MANUAL REVIEW", x: 400, y: 300, width: 170, height: 170 };

  for (const badge of ["no", "strike"] as const) {
    const element: VisualElement = { ...base, badge };
    const geometry = visualElementGeometry(element);
    const ring = badgeBounds(element, elementBox(element));
    assert.ok(ring, `${badge} draws outside the icon box`);
    assert.ok(geometry.labelBounds, `${badge} icon keeps its caption`);
    assert.ok(
      !boxesOverlap(ring!, geometry.labelBounds!),
      `${badge} badge overlaps its own caption`,
    );

    // The un-badged baseline is what the caption used to sit at: prove the badge
    // actually forced it down, so this test would fail against the old formula.
    const plain = visualElementGeometry(base);
    assert.ok(
      geometry.labelBounds!.y > plain.labelBounds!.y,
      `${badge} caption did not move below the badge`,
    );
    assert.ok(boxesOverlap(ring!, plain.labelBounds!), `${badge} badge reaches the un-shifted caption`);
  }

  // Corner badges sit at the icon's TOP-right and must not move the caption.
  const corner = visualElementGeometry({ ...base, badge: "check" });
  assert.equal(corner.labelBounds!.y, visualElementGeometry(base).labelBounds!.y);
});

test("corner badges attach outside the icon instead of covering its glyph", () => {
  const element: VisualElement = {
    id: "el_badged",
    type: "asset",
    assetKey: "droplet",
    x: 100,
    y: 100,
    width: 200,
    height: 200,
    badge: "check",
  };
  const icon = elementBox(element);
  const badge = badgeBounds(element, icon)!;
  const horizontalPenetration = icon.x + icon.width - badge.x;
  const verticalPenetration = badge.y + badge.height - icon.y;
  assert.ok(horizontalPenetration <= icon.width * 0.19, "badge covers too much of the icon width");
  assert.ok(verticalPenetration <= icon.height * 0.19, "badge covers too much of the icon height");
});

test("the scene fit centres on ink, not on the box the layout reserved", () => {
  // A tall narrow icon fills the left third of its square box. Centring the raw
  // bbox leaves the drawn content off to one side with a dead half opposite.
  const target = sceneFitTarget(1920, 1080);
  const layout: Box = { x: 0, y: 0, width: 600, height: 400 };
  const ink: Box = { x: 0, y: 0, width: 200, height: 400 };
  const scale = 1;

  const anchor = sceneFitAnchor(layout, ink, target, scale);
  assert.equal(anchor.x, ink.x + ink.width / 2, "the anchor is the ink centre when there is slack");
  assert.notEqual(anchor.x, layout.x + layout.width / 2, "and not the bbox centre");

  // The ink must land on the frame's centre line.
  const inkFitted = sceneFittedBox(ink, target, scale, anchor);
  assert.ok(
    Math.abs(inkFitted.x + inkFitted.width / 2 - (target.x + target.width / 2)) < 0.001,
    "ink is centred in the target",
  );
});

test("optical centering never buys itself clipping", () => {
  // No slack: the layout exactly fills the target, so the anchor may not move at
  // all — a centred-looking scene with a clipped edge is strictly worse.
  const target = sceneFitTarget(1920, 1080);
  const layout: Box = { x: 0, y: 0, width: target.width, height: target.height };
  const ink: Box = { x: 0, y: 0, width: 40, height: 40 };

  const anchor = sceneFitAnchor(layout, ink, target, 1);
  assert.equal(anchor.x, layout.x + layout.width / 2);
  assert.equal(anchor.y, layout.y + layout.height / 2);

  const fitted = sceneFittedBox(layout, target, 1, anchor);
  assert.ok(fitted.x >= target.x - 0.001 && fitted.y >= target.y - 0.001, "nothing leaves the target");
  assert.ok(
    fitted.x + fitted.width <= target.x + target.width + 0.001 &&
      fitted.y + fitted.height <= target.y + target.height + 0.001,
  );
});

test("sceneInkBounds follows an asset's optical bounds, not its box", () => {
  const element: VisualElement = {
    id: "el_tall",
    type: "asset",
    assetKey: "tree",
    x: 100,
    y: 100,
    width: 200,
    height: 200,
    resolvedAsset: {
      provider: "icon-library",
      iconRef: "iclib:tree",
      svgPath: "x.svg",
      // Narrow ink hugging the left of the box.
      opticalBounds: { x: 0, y: 0, width: 0.3, height: 1 },
    },
  };
  const ink = sceneInkBounds([element])!;
  const box = elementBox(element);
  assert.ok(ink.width < box.width, "ink is narrower than the reserved box");
  assert.ok(
    Math.abs(ink.x + ink.width / 2 - (box.x + box.width / 2)) < 0.001,
    "normalizedOpticalBox recentres the ink inside its box",
  );
});

test("the minimum-scale floor never pushes content off the frame", () => {
  // A scene far taller than the board. `Math.max(minimumScale, ...)` used to
  // raise it back to 0.62 even when only 0.3 fits, guaranteeing that the bottom
  // rendered under the frame edge.
  const target = sceneFitTarget(1920, 1080);
  const huge: Box = { x: 0, y: 0, width: 1200, height: 4000 };
  const scale = sceneFitScale(huge, target, 1080, 0, 0);

  const fit = Math.min(target.width / huge.width, target.height / huge.height);
  assert.ok(fit < sceneFitTokens.minimumScale, "the fixture really is below the floor");
  assert.ok(scale <= fit + 0.0001, `scale ${scale} must never exceed fit ${fit}`);

  const fitted = sceneFittedBox(huge, target, scale);
  assert.ok(
    fitted.y + fitted.height <= 1080 + 1,
    `content ends at ${fitted.y + fitted.height}, past the 1080px frame`,
  );
});

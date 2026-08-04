/**
 * Icon style packs.
 *
 * The library used to have exactly one look hard-coded into the generator:
 * "hand-drawn doodle, wobble, playful". That is right for *how photosynthesis
 * works* and wrong for *why AI demos fail in production* — a systems diagram
 * drawn in crayon reads as unserious.
 *
 * A pack is everything that decides how an icon looks: its palette, its outline,
 * the style clause in the generation prompt, and the folder of approved anchor
 * images passed as visual references. Every generated icon records the pack it
 * came from, so a video can prefer one pack and never mix dialects.
 */

export const stylePackIds = ["doodle", "systems"] as const;
export type StylePackId = (typeof stylePackIds)[number];

export const DEFAULT_STYLE_PACK: StylePackId = "doodle";

export type StylePack = {
  id: StylePackId;
  label: string;
  /** Sub-directory under the icon library root holding this pack's anchors. */
  anchorsDir: string;
  /** Flat fills every icon in this pack is snapped to. */
  palette: string[];
  /** The single outline colour. */
  outline: string;
  /** One line telling the visual director when this pack is the right choice. */
  useWhen: string;
  /** The STYLE section of the generation prompt (the rest of the contract is shared). */
  styleClause: string;
};

const doodle: StylePack = {
  id: "doodle",
  label: "Hand-drawn doodle",
  anchorsDir: "anchors",
  palette: [
    "#4da3ff", // blue
    "#ffd43b", // yellow
    "#ff6b6b", // red
    "#51cf66", // green
    "#ffa94d", // orange
    "#9775fa", // purple
    "#66d9e8", // cyan
    "#f783ac", // pink
  ],
  outline: "#1a1a1a",
  useWhen:
    "everyday, human, or natural-world topics — how something works, money, health, learning, " +
    "history. The warm whiteboard look.",
  styleClause: `- One thick, uniform, dark-charcoal (#1a1a1a) outline around every shape, with a slight hand-drawn wobble and rounded line ends. The outline is BOLD — it must stay visible when the icon is shrunk to 100 pixels.
- FLAT saturated fills only, from this exact palette: {{PALETTE}}. Use 1–3 of these colors, picking the most natural color for the subject (not everything blue).
- At most ONE lighter or darker flat accent region as shading. No gradients, no drop shadows, no texture, no 3D, no glossy highlights.
- At most TWO small interior detail shapes. Minimal and playful — clarity beats detail.
- Do NOT put a face, eyes, or a smile on the object.`,
};

const systems: StylePack = {
  id: "systems",
  label: "Flat technical",
  anchorsDir: "anchors-systems",
  // Muted and cool: slate/blue/teal carry the diagram, amber marks the caveat and
  // red is reserved for failure — so a red icon MEANS something in a systems video.
  palette: [
    "#3b6fa8", // slate blue
    "#4f9ec4", // teal
    "#7d93a8", // cool grey
    "#2f4858", // deep slate
    "#c9a227", // amber (caution only)
    "#c0453b", // red (failure only)
  ],
  outline: "#1f2933",
  useWhen:
    "engineering, infrastructure, data, security and systems topics — architectures, pipelines, " +
    "protocols, failure modes. The precise technical look.",
  styleClause: `- One uniform, PRECISE outline in dark slate (#1f2933) around every shape — clean geometric strokes with square-cut ends and NO hand-drawn wobble. The outline is even in weight and stays visible when the icon is shrunk to 100 pixels.
- FLAT fills only, from this exact restrained palette: {{PALETTE}}. Use 1–2 of these colors. Slate blue, teal and cool grey carry the object; AMBER means caution and RED means failure — never use amber or red for a neutral object.
- Built from simple geometric primitives: rectangles, circles, straight lines, right angles. No gradients, no shadows, no texture, no 3D, no perspective, no glossy highlights.
- At most TWO small interior detail shapes, geometric and aligned. Technical and calm — clarity beats detail.
- Do NOT put a face, eyes, or a smile on the object.`,
};

const packs: Record<StylePackId, StylePack> = { doodle, systems };

export function stylePack(id: StylePackId | undefined): StylePack {
  return packs[id ?? DEFAULT_STYLE_PACK] ?? packs[DEFAULT_STYLE_PACK];
}

export function allStylePacks(): StylePack[] {
  return stylePackIds.map((id) => packs[id]);
}

export function isStylePackId(value: unknown): value is StylePackId {
  return typeof value === "string" && (stylePackIds as readonly string[]).includes(value);
}

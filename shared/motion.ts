import type { MotionKind, VisualElement } from "./storyboard";

/**
 * Phase 5 motion direction.
 *
 * Layout decides where an object belongs; this module decides how a group of
 * objects enters without turning every narration cue into one simultaneous pop.
 * The schedule remains deterministic and is resolved after real TTS marks have
 * been applied, so choreography never replaces narration sync.
 */

export const motionTokens = {
  sceneOpeningLead: 0.14,
  focalOffset: 0.02,
  peerOffset: 0.04,
  peerStagger: 0.07,
  supportingOffset: 0.08,
  annotationOffset: 0.11,
  connectorOffset: 0.2,
  connectorEndpointLag: 0.1,
  minimumSettledVisibility: 0.28,
  /** Floor for a trimmed entrance — below this it stops reading as a draw. */
  minimumEntranceDuration: 0.12,
  /**
   * How long a finished scene is held still before the cut. A diagram the viewer
   * never gets to read is the same as one that was never drawn.
   */
  sceneSettleHold: 1.2,
  duration: {
    draw: 0.82,
    fade: 0.26,
    pop: 0.42,
    write: 0.48,
    wipe: 0.5,
    sweep: 0.56,
    "line-draw": 0.48,
  },
} as const;

export function inferredMotionKind(element: VisualElement): MotionKind {
  if (element.motion) return element.motion;
  switch (element.type) {
    case "asset":
      return "draw";
    case "text":
      return (element.fontSize ?? 28) >= 36 ? "write" : "fade";
    case "arrow":
    case "line":
      return "line-draw";
    case "rect":
      return "wipe";
    case "pieSlice":
      return "sweep";
    case "logo":
    case "node":
    default:
      return "pop";
  }
}

export function motionDurationForElement(element: VisualElement): number {
  if (element.motionDuration !== undefined) return element.motionDuration;
  const base = motionTokens.duration[inferredMotionKind(element)];
  if (element.type !== "asset") return base;
  if (element.hierarchyTier === "hero") return 0.98;
  if (element.hierarchyTier === "primary") return 0.9;
  if (element.hierarchyTier === "supporting") return 0.68;
  return base;
}

function entranceClass(element: VisualElement): "foundation" | "focal" | "peer" | "supporting" | "annotation" | "connector" {
  if (element.layoutRole === "connector" || element.type === "arrow" || element.type === "line") return "connector";
  if (element.layoutRole === "container" || element.type === "rect" || element.type === "pieSlice") return "foundation";
  if (element.hierarchyTier === "hero" || element.hierarchyTier === "primary") return "focal";
  if (element.hierarchyTier === "supporting") return "supporting";
  if (element.type === "text") return "annotation";
  return "peer";
}

export type ChoreographyOptions = {
  beatDuration: number;
  isSceneOpening?: boolean;
  /**
   * Beat-local time by which every reveal in this beat must have FINISHED.
   * Set on the beat that closes a scene, so the finished diagram is held still
   * for a moment before the cut instead of being cut away mid-stroke.
   */
  settleDeadline?: number;
};

function assignEntrance(
  element: VisualElement,
  desiredDelay: number,
  beatDuration: number,
): void {
  // Never move an element ahead of the narration cue merely to finish its
  // animation. If the remaining window is tight, shorten the entrance; if the
  // cue itself is impossibly late, retain sync and let the quality audit report it.
  element.delay = desiredDelay;
  const duration = element.motionDuration ?? motionTokens.duration.fade;
  const availableForMotion = beatDuration - desiredDelay - motionTokens.minimumSettledVisibility;
  if (availableForMotion > 0 && duration * 0.55 > availableForMotion) {
    element.motionDuration = Math.max(0.1, Math.min(duration, availableForMotion / 0.55));
  }
}

/** Add small semantic offsets inside each narration-synced reveal group. */
export function choreographBeatElements(
  elements: VisualElement[],
  options: ChoreographyOptions,
): VisualElement[] {
  const prepared = elements.map((element) => ({
    ...element,
    motion: inferredMotionKind(element),
    motionDuration: motionDurationForElement(element),
  }));
  // Each element's narration anchor, before any decorative offset is added.
  // Nothing may be pulled earlier than this: the offsets are polish, the cue is
  // the contract.
  const cueBase = new Array<number>(prepared.length).fill(0);
  const groups = new Map<number, number[]>();
  prepared.forEach((element, index) => {
    const step = element.revealStep ?? 0;
    const indexes = groups.get(step) ?? [];
    indexes.push(index);
    groups.set(step, indexes);
  });

  for (const [step, indexes] of groups) {
    const groupBase = Math.min(...indexes.map((index) => prepared[index].delay ?? 0));
    const openingLead = options.isSceneOpening && step === 0 ? motionTokens.sceneOpeningLead : 0;
    let peerIndex = 0;
    let supportingIndex = 0;
    let annotationIndex = 0;
    let foundationIndex = 0;

    for (const index of indexes) {
      const element = prepared[index];
      const entrance = entranceClass(element);
      let offset = 0;
      if (entrance === "foundation") offset = foundationIndex++ * motionTokens.peerStagger * 0.55;
      if (entrance === "focal") offset = motionTokens.focalOffset;
      if (entrance === "peer") offset = motionTokens.peerOffset + peerIndex++ * motionTokens.peerStagger;
      if (entrance === "supporting") {
        offset = motionTokens.supportingOffset + supportingIndex++ * motionTokens.peerStagger;
      }
      if (entrance === "annotation") {
        offset = motionTokens.annotationOffset + annotationIndex++ * motionTokens.peerStagger * 0.75;
      }
      if (entrance === "connector") offset = motionTokens.connectorOffset;

      const existing = (element.delay ?? 0) + openingLead;
      cueBase[index] = groupBase + openingLead;
      assignEntrance(element, Math.max(existing, groupBase + openingLead + offset), options.beatDuration);
    }

    // Dependency pass: a semantic connector may begin only after the concrete
    // nodes named by connectorFrom/connectorTo have started entering.
    const groupElements = indexes.map((index) => prepared[index]);
    for (const index of indexes) {
      const connector = prepared[index];
      if (entranceClass(connector) !== "connector") continue;
      const endpointIds = new Set([connector.connectorFrom, connector.connectorTo].filter(Boolean));
      const endpoints = groupElements.filter(
        (candidate) => candidate.layoutNodeId && endpointIds.has(candidate.layoutNodeId),
      );
      const content = endpoints.length
        ? endpoints
        : groupElements.filter((candidate) => entranceClass(candidate) !== "connector");
      const latestEndpoint = content.length
        ? Math.max(...content.map((candidate) => candidate.delay ?? 0))
        : groupBase + openingLead;
      assignEntrance(
        connector,
        Math.max(connector.delay ?? 0, latestEndpoint + motionTokens.connectorEndpointLag),
        options.beatDuration,
      );
    }
  }

  if (options.settleDeadline !== undefined) {
    enforceSettleDeadline(prepared, cueBase, options.settleDeadline);
  }
  return prepared;
}

/**
 * Land every reveal in this beat before `deadline`, so a scene's last frames show
 * a finished, still diagram.
 *
 * Measured on real output, five of twelve scenes cut within 1.2s of their final
 * reveal and the worst had 0.50s — the diagram was complete for barely a beat of
 * a second before it was gone. The two things we may compress are the decorative
 * stagger offsets and the motion durations. What we may NOT do is start an
 * element before its narration cue; if even an instant reveal at the cue cannot
 * land in time, the beat is carrying too much and the layout audit says so.
 */
function enforceSettleDeadline(
  elements: VisualElement[],
  cueBase: number[],
  deadline: number,
): void {
  const finishOf = (element: VisualElement) =>
    (element.delay ?? 0) + (element.motionDuration ?? motionTokens.duration.fade);
  if (Math.max(...elements.map(finishOf)) <= deadline) return;

  // 1) Give back the decorative offset, down to the cue anchor.
  elements.forEach((element, index) => {
    const duration = element.motionDuration ?? motionTokens.duration.fade;
    element.delay = Math.max(cueBase[index], Math.min(element.delay ?? 0, deadline - duration));
  });

  // 2) Still over: trim the entrance itself, but never below the point where the
  // motion stops reading as motion.
  for (const element of elements) {
    if (finishOf(element) <= deadline) continue;
    element.motionDuration = Math.max(
      motionTokens.minimumEntranceDuration,
      deadline - (element.delay ?? 0),
    );
  }
}

export type MotionQualityIssue = {
  code: "connector_too_early" | "simultaneous_peer_dump" | "late_unsettled_entry";
  elementId?: string;
  message: string;
};

export function motionQualityIssues(elements: VisualElement[], beatDuration: number): MotionQualityIssue[] {
  const issues: MotionQualityIssue[] = [];
  const peersByStep = new Map<number, VisualElement[]>();
  for (const element of elements) {
    const step = element.revealStep ?? 0;
    if (entranceClass(element) === "peer" || entranceClass(element) === "supporting") {
      const peers = peersByStep.get(step) ?? [];
      peers.push(element);
      peersByStep.set(step, peers);
    }
    const duration = motionDurationForElement(element);
    if ((element.delay ?? 0) + duration * 0.55 > beatDuration - motionTokens.minimumSettledVisibility + 0.001) {
      issues.push({
        code: "late_unsettled_entry",
        elementId: element.id,
        message: `${element.id} enters too late to become readable before the beat ends.`,
      });
    }
  }
  for (const peers of peersByStep.values()) {
    if (peers.length >= 3) {
      const distinctStarts = new Set(peers.map((element) => (element.delay ?? 0).toFixed(3)));
      if (distinctStarts.size === 1) {
        issues.push({
          code: "simultaneous_peer_dump",
          message: `${peers.length} peer elements enter simultaneously instead of reading in order.`,
        });
      }
    }
  }
  for (const connector of elements.filter((element) => entranceClass(element) === "connector")) {
    const connectorStep = connector.revealStep ?? 0;
    const endpointIds = new Set([connector.connectorFrom, connector.connectorTo].filter(Boolean));
    const endpoints = elements.filter(
      (element) => element.layoutNodeId && endpointIds.has(element.layoutNodeId),
    );
    const content = endpoints.length
      ? endpoints
      : elements.filter(
          (element) => entranceClass(element) !== "connector" && (element.revealStep ?? 0) === connectorStep,
        );
    const latestContentStart = content.length ? Math.max(...content.map((element) => element.delay ?? 0)) : 0;
    if ((connector.delay ?? 0) + 0.001 < latestContentStart + motionTokens.connectorEndpointLag) {
      issues.push({
        code: "connector_too_early",
        elementId: connector.id,
        message: `${connector.id} starts before the content it connects has entered.`,
      });
    }
  }
  return issues;
}

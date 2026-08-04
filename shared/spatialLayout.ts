import {
  boxesOverlap,
  expandedBox,
  visualElementBounds,
  type Box,
} from "./geometry";
import type { VisualElement } from "./storyboard";

export type SpatialItem<T = undefined> = {
  element: VisualElement;
  data: T;
};

export type SpatialRepair = {
  kind: "asset-scale" | "text-move" | "connector-route";
  elementId: string;
  before: Box;
  after: Box;
};

export type SpatialIssue = {
  code:
    | "element_overlap"
    | "connector_obstruction"
    | "container_collision"
    | "decoration_overlap";
  elementId: string;
  otherElementId: string;
  bounds: Box;
};

export type SpatialLayoutOptions = {
  minimumGap?: number;
  connectorClearance?: number;
  maximumTextShift?: number;
  safeArea?: Box;
  connectorArea?: Box;
  /** Defer routing until containers/headings have been composed. */
  routeConnectors?: boolean;
};

const isAsset = (element: VisualElement): boolean => element.type === "asset" || element.type === "logo";
const isText = (element: VisualElement): boolean => element.type === "text";
const isConnector = (element: VisualElement): boolean =>
  (element.type === "arrow" || element.type === "line") && element.layoutRole === "connector";
const isContainer = (element: VisualElement): boolean => element.layoutRole === "container";
const isDecorationText = (element: VisualElement): boolean =>
  element.type === "text" && element.layoutRole === "decoration";

function boxContains(outer: Box, inner: Box, inset = 0): boolean {
  return (
    inner.x >= outer.x + inset &&
    inner.y >= outer.y + inset &&
    inner.x + inner.width <= outer.x + outer.width - inset &&
    inner.y + inner.height <= outer.y + outer.height - inset
  );
}

function withinArea(box: Box, area?: Box): boolean {
  if (!area) return true;
  return box.x >= area.x && box.y >= area.y &&
    box.x + box.width <= area.x + area.width &&
    box.y + box.height <= area.y + area.height;
}

function relevantObstacle(element: VisualElement): boolean {
  if (isConnector(element) || element.layoutRole === "container" || element.layoutRole === "decoration") return false;
  return isAsset(element) || isText(element) || element.type === "node" || element.type === "bullets";
}

/**
 * Everything a moving LABEL must not come to rest on.
 *
 * Wider than `relevantObstacle` in one deliberate way: connectors count. They
 * are never moved themselves — routing owns that — but a caption sitting across
 * an arrow is unreadable, and until now the solver could not see the arrow at
 * all, so it would happily place a label straight over one. Bullet lists are
 * included for the same reason: a whole list was invisible to the solver.
 */
function labelObstacle(element: VisualElement): boolean {
  if (element.layoutRole === "container" || element.layoutRole === "decoration") return false;
  return relevantObstacle(element) || isConnector(element);
}

function relevantCollision(a: VisualElement, b: VisualElement): boolean {
  if (isConnector(a) || isConnector(b)) return false;
  if (a.layoutRole === "container" || b.layoutRole === "container") return false;
  if (a.layoutRole === "decoration" || b.layoutRole === "decoration") return false;
  if (a.type === "pieSlice" && b.type === "pieSlice") return false;
  // A bullet list occupies real estate exactly like an icon does.
  const solid = (element: VisualElement) => isAsset(element) || element.type === "bullets";
  return (solid(a) && solid(b)) ||
    (isText(a) && isText(b)) ||
    (isText(a) && solid(b)) ||
    (solid(a) && isText(b));
}

function translated(element: VisualElement, dx: number, dy: number): VisualElement {
  return {
    ...element,
    x: element.x + dx,
    y: element.y + dy,
    x2: element.x2 === undefined ? undefined : element.x2 + dx,
    y2: element.y2 === undefined ? undefined : element.y2 + dy,
  };
}

function shrinkAsset(element: VisualElement, scale: number): VisualElement {
  const width = element.width ?? 120;
  const height = element.height ?? 120;
  const nextWidth = Math.max(48, width * scale);
  const nextHeight = Math.max(48, height * scale);
  return {
    ...element,
    x: element.x + (width - nextWidth) / 2,
    y: element.y + (height - nextHeight) / 2,
    width: nextWidth,
    height: nextHeight,
  };
}

function repairAssetCollisions<T>(items: SpatialItem<T>[], gap: number): SpatialRepair[] {
  const repairs: SpatialRepair[] = [];
  const assetIndexes = items
    .map((item, index) => ({ item, index }))
    .filter(({ item }) => isAsset(item.element));
  if (assetIndexes.length < 2) return repairs;

  const hasCollision = (): boolean => {
    for (let i = 0; i < assetIndexes.length; i += 1) {
      for (let j = i + 1; j < assetIndexes.length; j += 1) {
        const a = visualElementBounds(items[assetIndexes[i].index].element);
        const b = visualElementBounds(items[assetIndexes[j].index].element);
        if (boxesOverlap(expandedBox(a, gap / 2), expandedBox(b, gap / 2))) return true;
      }
    }
    return false;
  };

  // One scale for the whole icon set preserves hierarchy and consistency.
  for (let iteration = 0; iteration < 7 && hasCollision(); iteration += 1) {
    for (const { index } of assetIndexes) {
      const beforeElement = items[index].element;
      const before = visualElementBounds(beforeElement);
      const afterElement = shrinkAsset(beforeElement, 0.94);
      items[index] = { ...items[index], element: afterElement };
      repairs.push({
        kind: "asset-scale",
        elementId: beforeElement.id,
        before,
        after: visualElementBounds(afterElement),
      });
    }
  }
  return repairs;
}

function textOffsets(maximumShift: number, preferUp: boolean): Array<{ dx: number; dy: number }> {
  const offsets: Array<{ dx: number; dy: number }> = [{ dx: 0, dy: 0 }];
  const primary = preferUp ? -1 : 1;
  for (let distance = 12; distance <= maximumShift; distance += 12) {
    offsets.push(
      { dx: 0, dy: primary * distance },
      { dx: 0, dy: -primary * distance },
      { dx: -distance, dy: 0 },
      { dx: distance, dy: 0 },
      { dx: -distance, dy: primary * distance },
      { dx: distance, dy: primary * distance },
    );
  }
  return offsets;
}

function repairTextCollisions<T>(
  items: SpatialItem<T>[],
  gap: number,
  maximumShift: number,
  safeArea?: Box,
): SpatialRepair[] {
  const repairs: SpatialRepair[] = [];
  const fixed = items
    .filter((item) => labelObstacle(item.element) && !isText(item.element))
    .map((item) => expandedBox(visualElementBounds(item.element), gap));
  const placed: Box[] = [...fixed];
  const midY = safeArea ? safeArea.y + safeArea.height / 2 : 400;

  for (let index = 0; index < items.length; index += 1) {
    const original = items[index].element;
    if (!isText(original)) continue;
    // Decoration text was placed against something specific — a connector's
    // chip sits ON its line, a group heading inside its own panel. Sliding it
    // to the nearest free space breaks the very relationship it encodes, so
    // the composer owns its position and the solver leaves it alone.
    if (original.layoutRole === "decoration") continue;
    const before = visualElementBounds(original);
    const preferUp = before.y + before.height / 2 < midY;
    let chosen = original;
    let chosenBounds = before;
    for (const offset of textOffsets(maximumShift, preferUp)) {
      const candidate = translated(original, offset.dx, offset.dy);
      const bounds = visualElementBounds(candidate);
      if (!withinArea(bounds, safeArea)) continue;
      if (placed.some((obstacle) => boxesOverlap(expandedBox(bounds, gap), obstacle))) continue;
      chosen = candidate;
      chosenBounds = bounds;
      break;
    }
    items[index] = { ...items[index], element: chosen };
    placed.push(expandedBox(chosenBounds, gap));
    if (chosen.x !== original.x || chosen.y !== original.y) {
      repairs.push({ kind: "text-move", elementId: original.id, before, after: chosenBounds });
    }
  }
  return repairs;
}

type Point = { x: number; y: number };
type Obstacle = { id: string; box: Box };

function pointInside(point: Point, box: Box): boolean {
  return point.x > box.x && point.x < box.x + box.width &&
    point.y > box.y && point.y < box.y + box.height;
}

function orientation(a: Point, b: Point, c: Point): number {
  return (b.x - a.x) * (c.y - a.y) - (b.y - a.y) * (c.x - a.x);
}

function segmentsIntersect(a: Point, b: Point, c: Point, d: Point): boolean {
  const abC = orientation(a, b, c);
  const abD = orientation(a, b, d);
  const cdA = orientation(c, d, a);
  const cdB = orientation(c, d, b);
  return ((abC > 0 && abD < 0) || (abC < 0 && abD > 0)) &&
    ((cdA > 0 && cdB < 0) || (cdA < 0 && cdB > 0));
}

export function segmentIntersectsBox(a: Point, b: Point, box: Box): boolean {
  if (pointInside(a, box) || pointInside(b, box)) return true;
  const topLeft = { x: box.x, y: box.y };
  const topRight = { x: box.x + box.width, y: box.y };
  const bottomRight = { x: box.x + box.width, y: box.y + box.height };
  const bottomLeft = { x: box.x, y: box.y + box.height };
  return segmentsIntersect(a, b, topLeft, topRight) ||
    segmentsIntersect(a, b, topRight, bottomRight) ||
    segmentsIntersect(a, b, bottomRight, bottomLeft) ||
    segmentsIntersect(a, b, bottomLeft, topLeft);
}

function connectorPoints(element: VisualElement): [Point, Point] {
  return [
    { x: element.x, y: element.y },
    { x: element.x2 ?? element.x + 100, y: element.y2 ?? element.y },
  ];
}

function connectorObstacles<T>(item: SpatialItem<T>, items: SpatialItem<T>[], clearance: number): Obstacle[] {
  return items
    .filter((candidate) => {
      const element = candidate.element;
      if (element.layoutRole === "container") {
        const members = element.layoutMemberIds ?? (element.layoutNodeId ? [element.layoutNodeId] : []);
        // A connector is allowed to cross the boundary of a card/group that
        // owns one of its endpoints. Every unrelated container is a real wall.
        return !members.some(
          (member) =>
            member === item.element.connectorFrom ||
            member === item.element.connectorTo,
        );
      }
      // Group headings are semantic ink attached to their panel, not optional
      // decoration. Route around them. Connector chips are positioned in the
      // following pass, so their temporary coordinates are not obstacles yet.
      if (element.layoutRole === "decoration") {
        return element.type === "text" && !element.pill;
      }
      if (!relevantObstacle(element)) return false;
      if (element.layoutNodeId && (element.layoutNodeId === item.element.connectorFrom || element.layoutNodeId === item.element.connectorTo)) return false;
      return true;
    })
    .map((candidate) => ({
      id: candidate.element.id,
      box: expandedBox(visualElementBounds(candidate.element), clearance),
    }));
}

function pathCollisionCount(points: Point[], obstacles: Box[]): number {
  let count = 0;
  for (let index = 1; index < points.length; index += 1) {
    count += obstacles.filter((box) => segmentIntersectsBox(points[index - 1], points[index], box)).length;
  }
  return count;
}

function pathLength(points: Point[]): number {
  let length = 0;
  for (let index = 1; index < points.length; index += 1) {
    length += Math.hypot(points[index].x - points[index - 1].x, points[index].y - points[index - 1].y);
  }
  return length;
}

function bestConnectorPath(
  start: Point,
  end: Point,
  obstacles: Box[],
  clearance: number,
  safeArea?: Box,
): Point[] {
  const direct = [start, end];
  if (pathCollisionCount(direct, obstacles) === 0) return direct;
  const top = Math.max(
    safeArea?.y ?? -Infinity,
    Math.min(...obstacles.map((box) => box.y)) - clearance,
  );
  const bottom = Math.min(
    safeArea ? safeArea.y + safeArea.height : Infinity,
    Math.max(...obstacles.map((box) => box.y + box.height)) + clearance,
  );
  const left = Math.max(
    safeArea?.x ?? -Infinity,
    Math.min(...obstacles.map((box) => box.x)) - clearance,
  );
  const right = Math.min(
    safeArea ? safeArea.x + safeArea.width : Infinity,
    Math.max(...obstacles.map((box) => box.x + box.width)) + clearance,
  );
  const candidates: Point[][] = [
    [start, { x: start.x, y: top }, { x: end.x, y: top }, end],
    [start, { x: start.x, y: bottom }, { x: end.x, y: bottom }, end],
    [start, { x: left, y: start.y }, { x: left, y: end.y }, end],
    [start, { x: right, y: start.y }, { x: right, y: end.y }, end],
  ];
  return candidates.sort((a, b) => {
    const collisionDelta = pathCollisionCount(a, obstacles) - pathCollisionCount(b, obstacles);
    return collisionDelta || pathLength(a) - pathLength(b);
  })[0];
}

function routeConnectors<T>(items: SpatialItem<T>[], clearance: number, safeArea?: Box): SpatialRepair[] {
  const repairs: SpatialRepair[] = [];
  const output: SpatialItem<T>[] = [];
  for (const item of items) {
    const element = item.element;
    if (!isConnector(element)) {
      output.push(item);
      continue;
    }
    const obstacles = connectorObstacles(item, items, clearance);
    const [start, end] = connectorPoints(element);
    const path = bestConnectorPath(start, end, obstacles.map((obstacle) => obstacle.box), clearance, safeArea);
    if (path.length === 2) {
      output.push(item);
      continue;
    }
    for (let index = 1; index < path.length; index += 1) {
      const a = path[index - 1];
      const b = path[index];
      if (a.x === b.x && a.y === b.y) continue;
      const last = index === path.length - 1;
      output.push({
        data: item.data,
        element: {
          ...element,
          id: `${element.id}_route${index}`,
          type: last ? element.type : "line",
          x: Math.round(a.x),
          y: Math.round(a.y),
          x2: Math.round(b.x),
          y2: Math.round(b.y),
        },
      });
    }
    repairs.push({
      kind: "connector-route",
      elementId: element.id,
      before: visualElementBounds(element),
      after: {
        x: Math.min(...path.map((point) => point.x)),
        y: Math.min(...path.map((point) => point.y)),
        width: Math.max(...path.map((point) => point.x)) - Math.min(...path.map((point) => point.x)),
        height: Math.max(...path.map((point) => point.y)) - Math.min(...path.map((point) => point.y)),
      },
    });
  }
  items.splice(0, items.length, ...output);
  return repairs;
}

export function spatialIssues(elements: VisualElement[], options: SpatialLayoutOptions = {}): SpatialIssue[] {
  const gap = options.minimumGap ?? 8;
  const clearance = options.connectorClearance ?? 14;
  const issues: SpatialIssue[] = [];
  for (let i = 0; i < elements.length; i += 1) {
    for (let j = i + 1; j < elements.length; j += 1) {
      const a = elements[i];
      const b = elements[j];
      if (!relevantCollision(a, b)) continue;
      const aBounds = expandedBox(visualElementBounds(a), gap / 2);
      const bBounds = expandedBox(visualElementBounds(b), gap / 2);
      if (boxesOverlap(aBounds, bBounds)) {
        issues.push({ code: "element_overlap", elementId: a.id, otherElementId: b.id, bounds: aBounds });
      }
    }
  }
  for (const connector of elements.filter(isConnector)) {
    const item: SpatialItem = { element: connector, data: undefined };
    const obstacles = connectorObstacles(item, elements.map((element) => ({ element, data: undefined })), clearance);
    const [start, end] = connectorPoints(connector);
    for (let index = 0; index < obstacles.length; index += 1) {
      if (segmentIntersectsBox(start, end, obstacles[index].box)) {
        issues.push({
          code: "connector_obstruction",
          elementId: connector.id,
          otherElementId: obstacles[index].id,
          bounds: obstacles[index].box,
        });
      }
    }
  }

  const containers = elements.filter(isContainer);
  for (let i = 0; i < containers.length; i += 1) {
    const a = containers[i];
    const aBounds = visualElementBounds(a);
    for (let j = i + 1; j < containers.length; j += 1) {
      const b = containers[j];
      const bBounds = visualElementBounds(b);
      if (!boxesOverlap(aBounds, bBounds)) continue;
      issues.push({
        code: "container_collision",
        elementId: a.id,
        otherElementId: b.id,
        bounds: aBounds,
      });
    }

    for (const element of elements) {
      if (
        element === a ||
        isContainer(element) ||
        isConnector(element) ||
        element.type === "line" ||
        element.type === "arrow" ||
        element.type === "pieSlice"
      ) {
        continue;
      }
      const bounds = visualElementBounds(element);
      if (!boxesOverlap(aBounds, bounds)) continue;
      // Content and headings may sit inside their owner. Crossing the border is
      // never valid, regardless of ownership: it is exactly the "card cuts
      // through label/icon" failure structural QA must catch.
      if (boxContains(aBounds, bounds, 2)) continue;
      issues.push({
        code: "container_collision",
        elementId: a.id,
        otherElementId: element.id,
        bounds: aBounds,
      });
    }
  }

  const decorations = elements.filter(isDecorationText);
  for (let i = 0; i < decorations.length; i += 1) {
    const a = decorations[i];
    const aBounds = visualElementBounds(a);
    for (let j = i + 1; j < decorations.length; j += 1) {
      const b = decorations[j];
      const bBounds = visualElementBounds(b);
      if (!boxesOverlap(aBounds, bBounds, gap / 2)) continue;
      issues.push({
        code: "decoration_overlap",
        elementId: a.id,
        otherElementId: b.id,
        bounds: aBounds,
      });
    }
  }
  return issues;
}

export function resolveSpatialLayout<T>(
  sourceItems: SpatialItem<T>[],
  options: SpatialLayoutOptions = {},
): { items: SpatialItem<T>[]; repairs: SpatialRepair[]; issues: SpatialIssue[] } {
  const items = sourceItems.map((item) => ({ ...item, element: { ...item.element } }));
  const gap = options.minimumGap ?? 8;
  const repairs = [
    ...repairAssetCollisions(items, gap),
    ...repairTextCollisions(items, gap, options.maximumTextShift ?? 144, options.safeArea),
    ...(options.routeConnectors === false
      ? []
      : routeConnectors(items, options.connectorClearance ?? 14, options.connectorArea ?? options.safeArea)),
  ];
  return {
    items,
    repairs,
    issues: spatialIssues(items.map((item) => item.element), options),
  };
}

/**
 * Connector-only final pass used after group panels/headings have been built.
 *
 * Running the complete solver here would move node text after its parent panel
 * was measured. This pass keeps the hierarchy rigid and only reroutes lines.
 */
export function resolveConnectorRoutes<T>(
  sourceItems: SpatialItem<T>[],
  options: SpatialLayoutOptions = {},
): { items: SpatialItem<T>[]; repairs: SpatialRepair[]; issues: SpatialIssue[] } {
  const items = sourceItems.map((item) => ({ ...item, element: { ...item.element } }));
  const repairs = routeConnectors(
    items,
    options.connectorClearance ?? 14,
    options.connectorArea ?? options.safeArea,
  );
  return {
    items,
    repairs,
    issues: spatialIssues(items.map((item) => item.element), options),
  };
}

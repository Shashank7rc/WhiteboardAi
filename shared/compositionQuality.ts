import { unionBoxList, visualElementBounds, type Box } from "./geometry";
import type { HierarchyTier } from "./designTokens";
import type { VisualElement } from "./storyboard";

export type CompositionQualityMetrics = {
  contentBounds: Box | null;
  contentElementCount: number;
  assetNodeCount: number;
  focalCount: number;
  supportingCount: number;
  occupiedAreaRatio: number;
  horizontalUseRatio: number;
  verticalUseRatio: number;
  maximumSameTierSizeRatio: number;
};

function visibleContent(element: VisualElement): boolean {
  if (element.layoutRole === "connector" || element.layoutRole === "decoration" || element.layoutRole === "container") return false;
  return element.type !== "arrow" && element.type !== "line";
}

function area(box: Box): number {
  return Math.max(0, box.width) * Math.max(0, box.height);
}

export function analyzeCompositionQuality(
  elements: VisualElement[],
  referenceArea?: Box,
): CompositionQualityMetrics {
  const content = elements.filter(visibleContent);
  const boxes = content.map(visualElementBounds);
  const contentBounds = unionBoxList(boxes);
  const canvas = referenceArea ?? contentBounds;
  const canvasArea = canvas ? area(canvas) : 0;
  const occupiedAreaRatio = canvasArea > 0
    ? Math.min(1, boxes.reduce((sum, box) => sum + area(box), 0) / canvasArea)
    : 0;

  const assetNodes = new Map<string, { tier: HierarchyTier; size: number }>();
  for (const element of content) {
    if (element.type !== "asset" && element.type !== "logo") continue;
    const key = element.layoutNodeId ?? element.id;
    const size = Math.max(element.width ?? 120, element.height ?? 120);
    const tier = element.hierarchyTier ?? "standard";
    const existing = assetNodes.get(key);
    if (!existing || size > existing.size) assetNodes.set(key, { tier, size });
  }

  const sizesByTier = new Map<HierarchyTier, number[]>();
  for (const value of assetNodes.values()) {
    const sizes = sizesByTier.get(value.tier) ?? [];
    sizes.push(value.size);
    sizesByTier.set(value.tier, sizes);
  }
  let maximumSameTierSizeRatio = 1;
  for (const sizes of sizesByTier.values()) {
    if (sizes.length < 2) continue;
    maximumSameTierSizeRatio = Math.max(
      maximumSameTierSizeRatio,
      Math.max(...sizes) / Math.max(1, Math.min(...sizes)),
    );
  }

  const focalAssetCount = [...assetNodes.values()].filter((value) =>
    value.tier === "hero" || value.tier === "primary").length;
  const headlineTextCount = content.filter((element) =>
    element.type === "text" && (element.fontSize ?? 0) >= 40).length;

  return {
    contentBounds,
    contentElementCount: content.length,
    assetNodeCount: assetNodes.size,
    focalCount: focalAssetCount + headlineTextCount,
    supportingCount: [...assetNodes.values()].filter((value) => value.tier === "supporting").length,
    occupiedAreaRatio,
    horizontalUseRatio: canvas && contentBounds ? Math.min(1, contentBounds.width / Math.max(1, canvas.width)) : 0,
    verticalUseRatio: canvas && contentBounds ? Math.min(1, contentBounds.height / Math.max(1, canvas.height)) : 0,
    maximumSameTierSizeRatio,
  };
}


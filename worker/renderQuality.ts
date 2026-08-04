import sharp from "sharp";
import type { CompiledVideo } from "../shared/layout";
import { analyzeRasterFrame } from "../shared/qualityMetrics";
import {
  buildRenderQualitySamples,
  evaluateRenderQuality,
  type MeasuredRenderQualitySample,
  type RenderQualityReport,
} from "../shared/renderQuality";
import { renderFrameSvg } from "../shared/svgFrame";

const AUDIT_WIDTH = 320;
const AUDIT_HEIGHT = 180;

async function mapPool<T, R>(items: T[], limit: number, fn: (item: T) => Promise<R>): Promise<R[]> {
  const out: R[] = new Array(items.length);
  let next = 0;
  async function worker(): Promise<void> {
    for (;;) {
      const index = next++;
      if (index >= items.length) return;
      out[index] = await fn(items[index]);
    }
  }
  await Promise.all(Array.from({ length: Math.min(limit, Math.max(1, items.length)) }, () => worker()));
  return out;
}

/** Rasterize the exact post-binding SVG frames that the final encoder will use. */
export async function auditCompiledVideoFrames(compiled: CompiledVideo): Promise<RenderQualityReport> {
  const samples = buildRenderQualitySamples(compiled);
  const measured = await mapPool(samples, 4, async (sample): Promise<MeasuredRenderQualitySample> => {
    const svg = renderFrameSvg(compiled, sample.time);
    const { data, info } = await sharp(Buffer.from(svg))
      .resize(AUDIT_WIDTH, AUDIT_HEIGHT, { fit: "fill" })
      .removeAlpha()
      .raw()
      .toBuffer({ resolveWithObject: true });
    return {
      ...sample,
      metrics: analyzeRasterFrame(data, info.width, info.height, {
        // Match the calibrated reference analysis region exactly; otherwise
        // its settled-frame floors are not comparable to this worker report.
        contentTopRatio: 0.14,
        contentBottomRatio: 0.96,
        contentLeftRatio: 0.02,
        contentRightRatio: 0.98,
        includeComponents: true,
        // Same 320px-scale threshold used by that benchmark.
        minComponentPixels: 10,
      }),
    };
  });
  return evaluateRenderQuality(measured);
}

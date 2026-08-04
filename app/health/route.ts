import { NextResponse } from "next/server";

/** Lightweight deployment probe for Vercel/Railway smoke checks. */
export function GET() {
  const convexConfigured = Boolean(
    process.env.NEXT_PUBLIC_CONVEX_URL?.trim() || process.env.VITE_CONVEX_URL?.trim(),
  );
  const generationEnabled = (process.env.NEXT_PUBLIC_DEMO ?? "off").trim().toLowerCase() === "on";
  const healthy = convexConfigured;

  return NextResponse.json(
    {
      status: healthy ? "ok" : "degraded",
      service: "chalk-web",
      mode: generationEnabled ? "interactive" : "generation-paused",
      generationEnabled,
      convexConfigured,
      showcaseAvailable: true,
      studioReady: convexConfigured,
      checkedAt: new Date().toISOString(),
    },
    {
      status: healthy ? 200 : 503,
      headers: { "Cache-Control": "no-store" },
    },
  );
}

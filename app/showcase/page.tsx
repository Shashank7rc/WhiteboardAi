import type { Metadata } from "next";

import { JudgeDemoView } from "@/components/whiteboard/judge-demo-view";

export const metadata: Metadata = {
  title: "Chalk Showcase — generated educational explainer",
  description:
    "Explore a completed Chalk whiteboard lesson, its captions and transcript, and the technical architecture behind it.",
};

export default function ShowcasePage() {
  return <JudgeDemoView />;
}

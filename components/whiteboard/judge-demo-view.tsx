"use client";

import Link from "next/link";
import {
  ArrowDown,
  ArrowRight,
  Captions,
  CheckCircle2,
  Download,
  ExternalLink,
  FileText,
  FlaskConical,
  Github,
  Layers3,
  PauseCircle,
  PlayCircle,
  ShieldCheck,
  Sparkles,
} from "lucide-react";

import { Button } from "@/components/ui/button";
import { BrandMark } from "@/components/whiteboard/brand-mark";
import {
  JUDGE_DEMOS,
  JUDGE_EVIDENCE,
  JUDGE_PIPELINE_STEPS,
  WATER_CYCLE_TRANSCRIPT,
} from "@/components/whiteboard/judge-demo-data";

const featuredDemo = JUDGE_DEMOS.find((demo) => demo.featured) ?? JUDGE_DEMOS[0];

function scrollToSection(id: string) {
  const section = document.getElementById(id);
  if (!section) return;
  section.scrollIntoView({ behavior: "smooth", block: "start" });
  window.setTimeout(() => section.focus({ preventScroll: true }), 350);
}

function SectionEyebrow({ children }: { children: React.ReactNode }) {
  return (
    <p className="text-xs font-semibold uppercase tracking-[0.18em] text-muted-foreground">
      {children}
    </p>
  );
}

export function JudgeDemoView() {
  function openTranscript() {
    const transcript = document.getElementById("lesson-transcript") as HTMLDetailsElement | null;
    if (transcript) transcript.open = true;
    scrollToSection("lesson-transcript");
  }

  return (
    <div className="min-h-dvh overflow-x-clip bg-background text-foreground">
      <a
        href="#showcase-main"
        className="sr-only fixed left-3 top-3 z-[70] rounded-lg bg-primary px-4 py-3 text-sm font-medium text-primary-foreground focus:not-sr-only"
      >
        Skip to Chalk showcase
      </a>

      <div
        aria-hidden="true"
        className="pointer-events-none fixed inset-0 opacity-35"
        style={{
          backgroundImage:
            "linear-gradient(to right, oklch(0.92 0.004 265 / 40%) 1px, transparent 1px), linear-gradient(to bottom, oklch(0.92 0.004 265 / 40%) 1px, transparent 1px)",
          backgroundSize: "44px 44px",
        }}
      />

      <header className="sticky top-0 z-40 border-b border-border bg-background/95 backdrop-blur">
        <div className="relative mx-auto flex min-h-16 max-w-6xl items-center justify-between gap-4 px-5">
          <Link href="/" className="flex min-h-11 items-center gap-2.5 rounded-lg pr-2">
            <BrandMark size={30} />
            <span className="text-lg font-semibold">Chalk</span>
          </Link>
          <nav aria-label="Chalk showcase navigation" className="flex items-center gap-2">
            <a
              href="#showcase-gallery"
              className="hidden min-h-11 items-center rounded-lg px-3 text-sm text-muted-foreground hover:bg-accent hover:text-foreground sm:inline-flex"
            >
              Generated lesson
            </a>
            <a
              href="#architecture"
              className="hidden min-h-11 items-center rounded-lg px-3 text-sm text-muted-foreground hover:bg-accent hover:text-foreground md:inline-flex"
            >
              Architecture
            </a>
            <Button asChild size="lg">
              <Link href="/chalk">Open studio</Link>
            </Button>
          </nav>
        </div>
      </header>

      <main
        id="showcase-main"
        tabIndex={-1}
        className="relative mx-auto max-w-6xl px-5 outline-none"
      >
        <section
          role="status"
          aria-labelledby="showcase-title"
          className="mt-7 flex flex-col gap-4 rounded-2xl border-2 border-amber-300 bg-amber-50 p-5 text-amber-950 shadow-[5px_5px_0_0_rgb(251_191_36/18%)] sm:flex-row sm:items-center sm:justify-between"
        >
          <div className="flex min-w-0 gap-3">
            <PauseCircle className="mt-0.5 size-6 shrink-0" aria-hidden="true" />
            <div>
              <p className="text-xs font-bold uppercase tracking-[0.18em]">Chalk showcase</p>
              <p id="showcase-title" className="mt-1 text-lg font-semibold">
                A complete generated lesson, ready to explore.
              </p>
              <p id="showcase-explanation" className="mt-1 max-w-3xl text-sm leading-relaxed">
                Explore a completed Chalk lesson, its accessibility features, and the system behind
                it. This page clearly presents a saved result rather than a new live render.
              </p>
            </div>
          </div>
          <button
            type="button"
            onClick={() => scrollToSection("showcase-gallery")}
            className="inline-flex min-h-11 shrink-0 items-center justify-center gap-2 rounded-xl border border-amber-900/20 bg-white px-4 py-2 text-sm font-semibold shadow-sm hover:bg-amber-100"
          >
            Watch the lesson <ArrowDown className="size-4" aria-hidden="true" />
          </button>
        </section>

        <section className="grid items-center gap-9 py-16 lg:grid-cols-[1.08fr_0.92fr] lg:py-20">
          <div>
            <SectionEyebrow>Built for learning</SectionEyebrow>
            <h1 className="mt-4 max-w-3xl text-4xl font-bold leading-[1.08] tracking-tight sm:text-5xl lg:text-6xl">
              Explore a complete lesson Chalk already generated.
            </h1>
            <p className="mt-6 max-w-2xl text-lg leading-relaxed text-muted-foreground">
              General-purpose AI video optimizes for spectacle. Educational video must preserve
              sequence, legibility, relationships, and timing.
            </p>
            <p className="mt-3 max-w-2xl text-lg leading-relaxed">
              Chalk turns one question into a narrated, hand-drawn lesson. Agents make the teaching
              decisions; a deterministic compiler enforces the visual rules.
            </p>
            <div className="mt-8 flex flex-wrap gap-3">
              <Button type="button" size="lg" onClick={() => scrollToSection("showcase-gallery")}>
                <PlayCircle aria-hidden="true" /> Watch generated lesson
              </Button>
              <Button
                type="button"
                size="lg"
                variant="outline"
                onClick={() => scrollToSection("architecture")}
              >
                <Layers3 aria-hidden="true" /> See how Chalk works
              </Button>
            </div>
          </div>

          <div
            aria-label="Recommended showcase walkthrough"
            className="rounded-3xl border-2 border-foreground/85 bg-card p-5 shadow-[7px_7px_0_0_theme(colors.foreground/12%)]"
          >
            <div className="flex items-center gap-3 border-b border-border pb-4">
              <div className="flex size-11 items-center justify-center rounded-2xl bg-amber-100 text-amber-900">
                <Sparkles className="size-5" aria-hidden="true" />
              </div>
              <div>
                <p className="font-semibold">Explore Chalk in three minutes</p>
                <p className="text-sm text-muted-foreground">No account required</p>
              </div>
            </div>
            <ol className="mt-2 divide-y divide-border">
              {[
                ["1", "Watch a generated lesson", "showcase-gallery"],
                ["2", "Inspect the Plan → Compile → Deliver architecture", "architecture"],
                ["3", "Review the product and engineering", "product-evidence"],
              ].map(([number, label, target]) => (
                <li key={number}>
                  <button
                    type="button"
                    onClick={() => scrollToSection(target)}
                    className="group flex min-h-14 w-full items-center gap-3 py-3 text-left"
                  >
                    <span className="flex size-7 shrink-0 items-center justify-center rounded-full bg-primary text-xs font-bold text-primary-foreground">
                      {number}
                    </span>
                    <span className="flex-1 text-sm font-medium">{label}</span>
                    <ArrowRight
                      className="size-4 text-muted-foreground transition-transform group-hover:translate-x-1"
                      aria-hidden="true"
                    />
                  </button>
                </li>
              ))}
            </ol>
          </div>
        </section>

        <section
          id="showcase-gallery"
          tabIndex={-1}
          aria-labelledby="generated-lesson-title"
          className="scroll-mt-24 py-16 outline-none"
        >
          <div className="flex flex-col gap-3 sm:flex-row sm:items-end sm:justify-between">
            <div>
              <SectionEyebrow>Public sample gallery</SectionEyebrow>
              <h2 id="generated-lesson-title" className="mt-3 text-3xl font-bold sm:text-4xl">
                Generated lesson
              </h2>
              <p className="mt-3 max-w-2xl text-muted-foreground">
                This water-cycle lesson was generated by Chalk&apos;s production pipeline and is
                available here as a complete, captioned example.
              </p>
            </div>
            <span className="inline-flex w-fit items-center gap-2 rounded-full border border-emerald-200 bg-emerald-50 px-3 py-1.5 text-xs font-semibold text-emerald-800">
              <CheckCircle2 className="size-4" aria-hidden="true" /> Complete example
            </span>
          </div>

          <div className="mt-8 grid gap-6 lg:grid-cols-[0.34fr_0.66fr]">
            <div className="space-y-4">
              <button
                type="button"
                aria-pressed="true"
                aria-label={`Open sample: ${featuredDemo.prompt}`}
                onClick={() => scrollToSection("featured-demo-player")}
                className="w-full rounded-2xl border-2 border-primary bg-card p-5 text-left shadow-[4px_4px_0_0_theme(colors.foreground/12%)]"
              >
                <p className="text-xs font-semibold uppercase tracking-[0.15em] text-muted-foreground">
                  Prompt
                </p>
                <p className="mt-2 text-lg font-semibold">&ldquo;{featuredDemo.prompt}&rdquo;</p>
                <p className="mt-3 text-sm leading-relaxed text-muted-foreground">
                  {featuredDemo.description}
                </p>
                <span className="mt-4 inline-flex items-center gap-2 text-sm font-semibold">
                  Selected <CheckCircle2 className="size-4" aria-hidden="true" />
                </span>
              </button>

              <div className="rounded-2xl border border-border bg-card p-5">
                <p className="text-sm font-semibold">What to look for</p>
                <ul className="mt-3 space-y-2 text-sm text-muted-foreground">
                  <li className="flex gap-2">
                    <CheckCircle2
                      className="mt-0.5 size-4 shrink-0 text-emerald-600"
                      aria-hidden="true"
                    />
                    One visual grammar per teaching idea
                  </li>
                  <li className="flex gap-2">
                    <CheckCircle2
                      className="mt-0.5 size-4 shrink-0 text-emerald-600"
                      aria-hidden="true"
                    />
                    Speech-timed reveals and readable labels
                  </li>
                  <li className="flex gap-2">
                    <CheckCircle2
                      className="mt-0.5 size-4 shrink-0 text-emerald-600"
                      aria-hidden="true"
                    />
                    A consistent illustration system and recap
                  </li>
                </ul>
              </div>
            </div>

            <article
              id="featured-demo-player"
              tabIndex={-1}
              className="scroll-mt-24 overflow-hidden rounded-2xl border-2 border-foreground/85 bg-card shadow-[7px_7px_0_0_theme(colors.foreground/12%)] outline-none"
            >
              <video
                className="aspect-video w-full bg-black"
                poster={featuredDemo.poster}
                controls
                playsInline
                preload="metadata"
                aria-label={featuredDemo.title}
                aria-describedby="featured-demo-description"
              >
                <source src={featuredDemo.source} type="video/mp4" />
                <track
                  kind="captions"
                  src={featuredDemo.captions}
                  srcLang="en"
                  label="English"
                  default
                />
                Your browser does not support video playback. Use the transcript below to read the
                lesson.
              </video>
              <div className="p-5 sm:p-6">
                <div className="flex flex-wrap gap-2">
                  {featuredDemo.badges.map((badge) => (
                    <span
                      key={badge}
                      className="rounded-full border border-border bg-secondary px-3 py-1 text-xs font-medium text-secondary-foreground"
                    >
                      {badge}
                    </span>
                  ))}
                </div>
                <h3 className="mt-4 text-xl font-semibold">{featuredDemo.title}</h3>
                <p id="featured-demo-description" className="mt-2 text-sm text-muted-foreground">
                  {featuredDemo.durationLabel} · {featuredDemo.resolution} · English captions
                </p>
                <div className="mt-5 flex flex-wrap gap-3">
                  <Button asChild size="lg">
                    <a href={featuredDemo.source} download>
                      <Download aria-hidden="true" /> Download MP4
                    </a>
                  </Button>
                  <Button type="button" size="lg" variant="outline" onClick={openTranscript}>
                    <FileText aria-hidden="true" /> Read transcript
                  </Button>
                  <Button asChild size="lg" variant="ghost">
                    <a href={featuredDemo.captions}>
                      <Captions aria-hidden="true" /> WebVTT captions
                    </a>
                  </Button>
                </div>
              </div>
            </article>
          </div>

          <details
            id="lesson-transcript"
            tabIndex={-1}
            className="mt-6 scroll-mt-24 rounded-2xl border border-border bg-card px-5 shadow-sm outline-none"
          >
            <summary className="flex min-h-12 cursor-pointer items-center py-3 font-semibold">
              Read the full water-cycle transcript
            </summary>
            <div className="grid gap-5 border-t border-border py-5 text-sm leading-relaxed text-muted-foreground sm:grid-cols-2">
              {WATER_CYCLE_TRANSCRIPT.map((section) => (
                <section key={section.title}>
                  <h3 className="font-semibold text-foreground">{section.title}</h3>
                  <p className="mt-1">{section.text}</p>
                </section>
              ))}
            </div>
          </details>
        </section>

        <section
          id="architecture"
          tabIndex={-1}
          aria-labelledby="architecture-title"
          className="scroll-mt-24 py-16 outline-none"
        >
          <SectionEyebrow>Technical explanation</SectionEyebrow>
          <h2 id="architecture-title" className="mt-3 max-w-4xl text-3xl font-bold sm:text-4xl">
            How Chalk works
          </h2>
          <p className="mt-4 max-w-3xl text-lg text-muted-foreground">
            Creative where teaching needs judgment. Deterministic where clarity needs rules.
          </p>

          <ol className="mt-9 grid gap-5 lg:grid-cols-3">
            {JUDGE_PIPELINE_STEPS.map((step, index) => (
              <li
                key={step.label}
                className="relative rounded-2xl border-2 border-foreground/85 bg-card p-6 shadow-[5px_5px_0_0_theme(colors.foreground/10%)]"
              >
                <div className="flex items-center justify-between gap-3">
                  <span className="rounded-full bg-primary px-3 py-1 text-xs font-bold uppercase tracking-[0.16em] text-primary-foreground">
                    {step.label}
                  </span>
                  <span className="text-sm font-semibold text-muted-foreground">0{index + 1}</span>
                </div>
                <h3 className="mt-5 text-xl font-semibold">{step.title}</h3>
                <p className="mt-3 text-sm leading-relaxed text-muted-foreground">
                  {step.description}
                </p>
                <p className="mt-5 border-t border-border pt-4 text-xs font-semibold uppercase tracking-wide">
                  {step.detail}
                </p>
              </li>
            ))}
          </ol>

          <div className="mt-7 flex items-start gap-3 rounded-2xl border border-sky-200 bg-sky-50 p-5 text-sky-950">
            <ShieldCheck className="mt-0.5 size-6 shrink-0" aria-hidden="true" />
            <div>
              <p className="font-semibold">The core engineering boundary</p>
              <p className="mt-1 text-sm leading-relaxed">
                A model can propose. Only validated data can render. This keeps the lesson flexible
                without giving an LLM control over final geometry, timing, or encoding.
              </p>
            </div>
          </div>
        </section>

        <section
          id="product-evidence"
          tabIndex={-1}
          aria-labelledby="product-evidence-title"
          className="scroll-mt-24 py-16 outline-none"
        >
          <SectionEyebrow>Inside the build</SectionEyebrow>
          <h2 id="product-evidence-title" className="mt-3 text-3xl font-bold sm:text-4xl">
            What Chalk includes
          </h2>
          <p className="mt-4 max-w-3xl text-muted-foreground">
            Each item below describes implemented behavior or an artifact available in the
            repository. Provider-backed generation is the only feature currently paused.
          </p>
          <div className="mt-9 grid gap-5 md:grid-cols-2 lg:grid-cols-3">
            {JUDGE_EVIDENCE.map((item) => (
              <article
                key={item.label}
                className="rounded-2xl border border-border bg-card p-5 shadow-sm"
              >
                <p className="text-xs font-semibold uppercase tracking-[0.15em] text-muted-foreground">
                  {item.label}
                </p>
                <h3 className="mt-3 text-lg font-semibold">{item.title}</h3>
                <p className="mt-2 text-sm leading-relaxed text-muted-foreground">
                  {item.description}
                </p>
              </article>
            ))}
          </div>
        </section>

        <section className="py-16">
          <div className="grid gap-6 rounded-3xl border-2 border-foreground/85 bg-primary p-7 text-primary-foreground shadow-[7px_7px_0_0_theme(colors.foreground/15%)] lg:grid-cols-[1fr_auto] lg:items-center lg:p-9">
            <div>
              <div className="flex items-center gap-2 text-xs font-bold uppercase tracking-[0.18em] text-primary-foreground/70">
                <FlaskConical className="size-4" aria-hidden="true" /> Continue exploring
              </div>
              <h2 className="mt-3 text-2xl font-semibold sm:text-3xl">
                Explore a real result here, then inspect the implementation in the repository.
              </h2>
              <p className="mt-3 max-w-3xl text-sm leading-relaxed text-primary-foreground/75">
                This showcase stays available without an active backend or cloud worker, and the
                saved lesson is always identified as an existing result.
              </p>
            </div>
            <div className="flex flex-wrap gap-3">
              <Button asChild size="lg" variant="secondary">
                <a href="https://github.com/Avinash1286/chalkai" target="_blank" rel="noreferrer">
                  <Github aria-hidden="true" /> Source code
                  <ExternalLink aria-hidden="true" />
                </a>
              </Button>
              <Button
                asChild
                size="lg"
                variant="outline"
                className="border-white/40 bg-transparent text-white hover:bg-white/10 hover:text-white"
              >
                <Link href="/">Project landing page</Link>
              </Button>
            </div>
          </div>
        </section>
      </main>

      <footer className="relative border-t border-border bg-background">
        <div className="mx-auto flex max-w-6xl flex-col items-center justify-between gap-3 px-5 py-8 text-sm text-muted-foreground sm:flex-row">
          <div className="flex items-center gap-2">
            <BrandMark size={22} />
            <span className="font-semibold text-foreground">Chalk</span>
          </div>
          <p>Useful videos that teach and explain.</p>
        </div>
      </footer>
    </div>
  );
}

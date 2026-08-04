import { mkdir, readFile, writeFile } from "node:fs/promises";
import path from "node:path";
import { setVideoProviderBias, setVideoStylePack } from "../shared/iconResolver";
import { isStylePackId, type StylePackId } from "../shared/stylePacks";
import { simplifyUnrenderableScenes } from "../shared/sceneSimplify";
import { compileVideo } from "../shared/layout";
import { blockingRenderQualityIssues } from "../shared/renderQuality";
import { compiledVideoToWebVtt, compiledVideoTranscript } from "../shared/captions";
import { scriptBeatId, validateStoryboard, type Storyboard } from "../shared/storyboard";
import {
  estimateTimepoints,
  expandBeatTimepoints,
  scaleTimepoints,
  type Timepoint,
} from "../shared/ssml";
import type { ResolvedTimeline } from "../shared/timeline";
import { storyboardToVideoPlan, type VideoPlan } from "../shared/videoPlan";
import { draftScript, designStoryboardFromScript, type Outline } from "./agents";
import { probeDurationSeconds } from "./ffmpeg";
import { admissionPolicy, playbackAdmission } from "../shared/playbackAdmission";
import {
  loadNarrationCheckpoint,
  synthesizeScriptNarration,
  type ScriptAudioResult,
} from "./google";
import type { OrchestrationStage } from "./orchestrator/types";
import { prepareStoryboardAssets, type AssetResolutionRecord } from "./assetResolver";
import { warmIconEmbeddings } from "./iconWarm";
import { rerankIcons } from "./iconRerank";
import { withVertexPriority } from "./geminiClient";
import {
  normalizeHlsSegmentSeconds,
  renderHlsPrefix,
  renderVideo,
  type RenderProgress,
} from "./render";
import { auditCompiledVideoFrames } from "./renderQuality";
import { PipelineTimings } from "./pipelineTimings";
import { parseScenePipelineMode, useRollingPrefixPipeline } from "./pipelineMode";
import {
  mergeApprovedOpening,
  openingStoryboardPrefix,
  planProgressiveOpening,
  selectProgressivePrefixSceneCount,
} from "./progressive";

export type PipelineProgress =
  | {
      stage: Extract<OrchestrationStage, "directing" | "generating_assets" | "assembling">;
      progress: number;
      message: string;
      sceneId?: string;
    }
  | { stage: "rendering_final"; phase: RenderProgress["stage"]; progress: number; message: string }
  | { stage: "completed"; progress: number; message: string };

export type PipelineResult = {
  outputPath: string;
  storyboard: Storyboard;
  videoPlan: VideoPlan;
  timeline: ResolvedTimeline;
  artifactPaths: {
    plan: string;
    assetResolution: string;
    resolvedScenes: string;
    timeline: string;
    layoutDiagnostics: string;
    designReport: string;
    qualityReport: string;
    contactSheet: string;
    captions: string;
    transcript: string;
    timings: string;
  };
  captionsPath: string;
  transcript: string;
  plannerSource: "agents";
  audioSource: "google-tts";
  durationSeconds: number;
  assetResolution: AssetResolutionRecord[];
};

// Combine the early (pre-design) narration with the designed storyboard into
// the per-reveal timepoints compileVideo expects. If the voice reported real
// beat marks AND the designed storyboard still matches the script structurally
// (same scenes/beats — designers keep narration verbatim, but a scene can in
// principle be dropped by sanitization), expand them to sub-beat reveals.
// Otherwise fall back to the word-weighted estimate scaled to the real audio
// length — the exact behaviour the serial pipeline had.
function resolveNarrationTiming(
  script: Outline,
  storyboard: Storyboard,
  audio: ScriptAudioResult,
  options: { allowPrefix?: boolean } = {},
): { audioPath: string; timepoints: Timepoint[]; durationSeconds: number; source: "google-tts" } {
  const sceneCountMatches = options.allowPrefix
    ? storyboard.scenes.length > 0 && storyboard.scenes.length <= script.scenes.length
    : storyboard.scenes.length === script.scenes.length;
  const structureMatches =
    sceneCountMatches &&
    storyboard.scenes.every((scene, sceneIndex) => {
      const scriptScene = script.scenes[sceneIndex];
      return (
        Boolean(scriptScene) &&
        scene.beats.length === scriptScene.beats.length &&
        scene.beats.every(
          (beat, beatIndex) =>
            beat.id === scriptBeatId(sceneIndex, beatIndex) &&
            beat.narration === scriptScene.beats[beatIndex]?.narration,
        )
      );
    });

  const estimate = estimateTimepoints(storyboard);
  const timepoints =
    audio.beatTimepoints.length > 0 && structureMatches
      ? expandBeatTimepoints(storyboard, audio.beatTimepoints, audio.durationSeconds)
      : scaleTimepoints(estimate.timepoints, estimate.durationSeconds, audio.durationSeconds);

  return {
    audioPath: audio.audioPath,
    timepoints,
    durationSeconds: audio.durationSeconds,
    source: audio.source,
  };
}

// Checkpoint reuse (Resume): a failed job's outputDir may already hold a valid
// storyboard.json (written right after design) and narration.wav. Reusing them
// skips scripting, scene design and TTS entirely — a render-stage failure
// resumes in seconds instead of re-billing every model call.
async function loadCheckpointStoryboard(outputDir: string): Promise<Storyboard | null> {
  try {
    const raw = JSON.parse(await readFile(path.join(outputDir, "storyboard.json"), "utf8"));
    return validateStoryboard(raw);
  } catch {
    return null; // missing or unusable -> full fresh run
  }
}

// The script equivalent of a designed storyboard — narration is stored verbatim
// on the beats, so a resumed job can re-synthesize audio (or match timings)
// without re-calling the script agents.
function scriptFromStoryboard(storyboard: Storyboard): Outline {
  return {
    title: storyboard.title,
    durationSeconds: storyboard.durationSeconds,
    scenes: storyboard.scenes.map((scene) => ({
      title: scene.title,
      intent: "",
      beats: scene.beats.map((beat) => ({
        narration: beat.narration,
        cues: beat.revealCues ?? [],
      })),
    })),
  };
}

async function reuseOrSynthesizeNarration(
  script: Outline,
  outputDir: string,
): Promise<ScriptAudioResult> {
  // Reuse the composed narration.wav + its exact per-beat timing sidecar; only
  // synthesize fresh when the checkpoint is missing or unusable.
  const checkpoint = await loadNarrationCheckpoint(outputDir);
  if (checkpoint) return checkpoint;
  return synthesizeScriptNarration(script, outputDir);
}

async function writeJsonArtifact(
  outputDir: string,
  filename: string,
  data: unknown,
): Promise<string> {
  const artifactPath = path.join(outputDir, filename);
  await writeFile(artifactPath, `${JSON.stringify(data, null, 2)}\n`, "utf8");
  return artifactPath;
}

async function writeTextArtifact(
  outputDir: string,
  filename: string,
  data: string,
): Promise<string> {
  const artifactPath = path.join(outputDir, filename);
  await writeFile(artifactPath, data, "utf8");
  return artifactPath;
}

export async function runVideoPipeline(input: {
  prompt: string;
  outputDir: string;
  background?: "plain" | "grid";
  // Reuse this job's saved storyboard/narration checkpoints when present
  // (set for Resume retries; Regenerate starts a new job with a fresh dir).
  resume?: boolean;
  onProgress?: (progress: PipelineProgress) => void | Promise<void>;
  // Live HLS: called once per encoded MPEG-TS segment (in order), then on
  // completion. When omitted (render:local, tests) no segments are encoded.
  onSegment?: (
    segmentPath: string,
    index: number,
    durationSeconds: number,
    signal?: AbortSignal,
  ) => void | Promise<void>;
  onSegmentsComplete?: (signal?: AbortSignal) => void | Promise<void>;
}): Promise<PipelineResult> {
  await mkdir(input.outputDir, { recursive: true });
  const timings = new PipelineTimings(input.outputDir);
  const configuredScenePipelineMode = parseScenePipelineMode(process.env.SCENE_PIPELINE_MODE);
  timings.mark("pipeline_started", {
    status: "milestone",
    detail: {
      resume: input.resume === true,
      configuredScenePipelineMode,
    },
  });
  const publishedSegmentIndexes = new Set<number>();
  const publishSegment = input.onSegment
    ? async (
        segmentPath: string,
        index: number,
        durationSeconds: number,
        signal: AbortSignal,
      ): Promise<void> => {
        timings.mark("hls_segment_encoded", {
          status: "milestone",
          detail: { index, durationSeconds },
        });
        await input.onSegment?.(segmentPath, index, durationSeconds, signal);
        if (!publishedSegmentIndexes.has(index)) {
          publishedSegmentIndexes.add(index);
          timings.mark(index === 0 ? "first_hls_segment_published" : "hls_segment_published", {
            status: "milestone",
            detail: { index, durationSeconds },
          });
        }
      }
    : undefined;

  let script: Outline;
  let storyboard: Storyboard;
  let plannerSource: "agents" = "agents";
  let visualBrief: unknown = null;
  let repairedSceneIds: string[] = [];
  let effectiveScenePipelineMode: "parallel" | "rolling" | "checkpoint-resume" =
    "checkpoint-resume";
  let progressiveOpening: Storyboard | null = null;
  let progressiveOpeningRecords: AssetResolutionRecord[] = [];
  let progressiveSegmentCount = 0;
  // Previous window's position, so the admission gate can measure the MARGINAL
  // cost of a scene window instead of averaging in one-time startup.
  let lastAdmissionElapsedSeconds = 0;
  let lastAdmissionScenesReady = 0;
  const configuredNovelIconBudget = Number(process.env.NOVEL_ICON_BUDGET ?? 4);
  let remainingNovelIconBudget =
    Number.isFinite(configuredNovelIconBudget) && configuredNovelIconBudget >= 0
      ? Math.floor(configuredNovelIconBudget)
      : 4;
  const committedPrefixSceneIds = new Set<string>();
  const renderOptions = {
    width: Number(process.env.VIDEO_WIDTH ?? 1920),
    height: Number(process.env.VIDEO_HEIGHT ?? 1080),
    fps: Number(process.env.VIDEO_FPS ?? 12),
    background: input.background ?? ("plain" as const),
  };
  // Prefix and final renders must use the exact same finite segment geometry;
  // otherwise the tail could start on a different frame boundary.
  const hlsSegmentSeconds = normalizeHlsSegmentSeconds(process.env.HLS_SEGMENT_SECONDS);

  const checkpoint = input.resume ? await loadCheckpointStoryboard(input.outputDir) : null;
  let scriptAudioPromise: Promise<ScriptAudioResult>;
  if (checkpoint) {
    await input.onProgress?.({
      stage: "directing",
      progress: 0.1,
      message: "Resuming from the saved plan",
    });
    storyboard = checkpoint;
    script = scriptFromStoryboard(checkpoint);
    scriptAudioPromise = timings.measure("narration_resume", () =>
      reuseOrSynthesizeNarration(script, input.outputDir),
    );
    // Asset preparation does not depend on audio. Mark the promise handled now
    // so a fast TTS failure cannot become an unhandled rejection while that
    // independent work finishes; the original rejection is awaited below.
    void scriptAudioPromise.catch(() => undefined);
  } else {
    await input.onProgress?.({
      stage: "directing",
      progress: 0.08,
      message: "Writing the script",
    });
    // Stage 1: the script. After this the narration is FINAL (designers keep
    // beats verbatim), so TTS runs in PARALLEL with scene design below.
    script = await timings.measure("script", () => draftScript(input.prompt));

    await input.onProgress?.({
      stage: "directing",
      progress: 0.14,
      message: "Designing scenes + narrating (in parallel)",
    });
    scriptAudioPromise = timings.measure("narration", () =>
      synthesizeScriptNarration(script, input.outputDir),
    );
    void scriptAudioPromise.catch(() => undefined);
    const progressiveEnabled =
      Boolean(publishSegment) &&
      (process.env.PROGRESSIVE_STREAMING ?? "on").trim().toLowerCase() !== "off";
    const rollingPrefixEnabled = useRollingPrefixPipeline(
      progressiveEnabled,
      configuredScenePipelineMode,
    );
    effectiveScenePipelineMode = rollingPrefixEnabled ? "rolling" : "parallel";
    const configuredMinimumPlayableSeconds = Number(
      process.env.PROGRESSIVE_MIN_SECONDS ?? process.env.HLS_MIN_START_SECONDS ?? 12,
    );
    const minimumPlayableSeconds =
      Number.isFinite(configuredMinimumPlayableSeconds) && configuredMinimumPlayableSeconds > 0
        ? Math.max(hlsSegmentSeconds, configuredMinimumPlayableSeconds)
        : 12;
    const prefixSceneCount = rollingPrefixEnabled
      ? selectProgressivePrefixSceneCount({
          script,
          minimumPlayableSeconds,
          maximumScenes: Number(process.env.PROGRESSIVE_PREFIX_SCENES ?? 3),
        })
      : 0;
    if (rollingPrefixEnabled) {
      timings.mark("opening_prefix_selected", {
        status: "milestone",
        detail: { sceneCount: prefixSceneCount, minimumPlayableSeconds },
      });
    } else {
      timings.mark("parallel_scene_fanout_selected", {
        status: "milestone",
        detail: {
          sceneCount: script.scenes.length,
          hlsAfterGlobalQualityGates: Boolean(publishSegment),
        },
      });
    }
    const designPromise = timings.measure("storyboard_design", () =>
      designStoryboardFromScript(
        script,
        rollingPrefixEnabled
          ? {
              prefixSceneCount,
              async onOpeningReady(opening) {
                return withVertexPriority("high", () =>
                  timings.measure(`progressive_prefix_${opening.sceneCount}`, async () => {
                    const previousSegmentCount = progressiveSegmentCount;
                    const isStartup = previousSegmentCount === 0;
                    timings.mark(isStartup ? "opening_scene_approved" : "tail_window_approved", {
                      status: "milestone",
                      detail: {
                        repaired: opening.repaired,
                        sceneCount: opening.sceneCount,
                        previousSegmentCount,
                      },
                    });
                    setVideoStylePack(opening.visualBrief.stylePack);

                    // Carry every immutable binding forward before resolving the
                    // newly approved delta. This makes all cumulative compiles
                    // byte-identical even if caches or provider bias evolve.
                    let assetPrefix = opening.storyboard;
                    if (
                      progressiveOpening &&
                      progressiveOpening.scenes.length <= assetPrefix.scenes.length
                    ) {
                      assetPrefix = mergeApprovedOpening(assetPrefix, progressiveOpening);
                    }
                    const prefixAssetsPromise = (async () => {
                      await timings.measure(`prefix_icon_embeddings_${opening.sceneCount}`, () =>
                        warmIconEmbeddings(assetPrefix),
                      );
                      await timings.measure(`prefix_icon_rerank_${opening.sceneCount}`, () =>
                        rerankIcons(assetPrefix),
                      );
                      return timings.measure(`prefix_asset_resolution_${opening.sceneCount}`, () =>
                        prepareStoryboardAssets(assetPrefix, {
                          stylePack: opening.visualBrief.stylePack,
                          novelIconBudget: remainingNovelIconBudget,
                          onProgress: ({ completed, total, message }) =>
                            input.onProgress?.({
                              stage: "directing",
                              progress: 0.145 + 0.004 * (total > 0 ? completed / total : 1),
                              message,
                            }),
                        }),
                      );
                    })();
                    const [audio, prepared] = await Promise.all([
                      scriptAudioPromise,
                      prefixAssetsPromise,
                    ]);
                    remainingNovelIconBudget = Math.max(
                      0,
                      remainingNovelIconBudget - prepared.generatedAttempts,
                    );
                    const prefixPlan = planProgressiveOpening({
                      script,
                      audio,
                      fps: renderOptions.fps,
                      prefixSceneCount: opening.sceneCount,
                      segmentSeconds: hlsSegmentSeconds,
                      minimumPlayableSeconds,
                    });
                    const startupSegmentTarget = Math.min(
                      prefixPlan.segmentCount,
                      Math.max(1, Math.ceil(minimumPlayableSeconds / prefixPlan.segmentSeconds)),
                    );
                    const targetSegmentCount = isStartup
                      ? startupSegmentTarget
                      : prefixPlan.segmentCount;
                    timings.mark("progressive_prefix_timing_ready", {
                      status: "milestone",
                      detail: {
                        sceneCount: opening.sceneCount,
                        boundarySeconds: prefixPlan.boundarySeconds,
                        targetSegmentCount,
                        previousSegmentCount,
                      },
                    });
                    if (
                      !publishSegment ||
                      (isStartup && !prefixPlan.canPublish) ||
                      targetSegmentCount <= previousSegmentCount
                    ) {
                      timings.mark("progressive_prefix_skipped", {
                        status: "milestone",
                        detail: {
                          sceneCount: opening.sceneCount,
                          reason: !publishSegment
                            ? "streaming_unavailable"
                            : isStartup && !prefixPlan.canPublish
                              ? "opening_shorter_than_startup_buffer"
                              : "no_new_complete_segment",
                        },
                      });
                      return false;
                    }

                    await input.onProgress?.({
                      stage: "directing",
                      progress: 0.145,
                      message: isStartup
                        ? "Finishing the opening preview"
                        : `Extending playback through scene ${opening.sceneCount}`,
                    });
                    let prefix = openingStoryboardPrefix(
                      prepared.storyboard,
                      prefixPlan.boundarySeconds,
                      opening.sceneCount,
                    );
                    setVideoProviderBias(
                      prepared.style.boundCount > 0
                        ? { provider: prepared.style.preferredProvider, bonus: 0.12 }
                        : null,
                    );
                    const prefixAudio = resolveNarrationTiming(
                      script,
                      prefix,
                      { ...audio, durationSeconds: prefixPlan.boundarySeconds },
                      { allowPrefix: true },
                    );
                    const simplifiedPrefix = simplifyUnrenderableScenes(
                      prefix,
                      prefixAudio.timepoints,
                      prefixAudio.durationSeconds,
                      renderOptions,
                      12,
                      committedPrefixSceneIds,
                    );
                    prefix = simplifiedPrefix.storyboard;
                    const compiledPrefix = await timings.measure(
                      `prefix_compile_${opening.sceneCount}`,
                      async () =>
                        compileVideo(
                          prefix,
                          prefixAudio.timepoints,
                          prefixAudio.durationSeconds,
                          renderOptions,
                        ),
                    );
                    const prefixQuality = await timings.measure(
                      `prefix_frame_audit_${opening.sceneCount}`,
                      () => auditCompiledVideoFrames(compiledPrefix),
                    );
                    const prefixBlockers = blockingRenderQualityIssues(prefixQuality);
                    if (prefixBlockers.length > 0) {
                      console.warn(
                        `Progressive prefix through scene ${opening.sceneCount} was skipped because ` +
                          `${prefixBlockers.length} settled scene(s) had no meaningful visual content.`,
                      );
                      return false;
                    }

                    await Promise.all([
                      writeJsonArtifact(input.outputDir, "opening-storyboard.json", prefix),
                      writeJsonArtifact(
                        input.outputDir,
                        "opening-asset-resolution.json",
                        prepared.records,
                      ),
                      writeJsonArtifact(input.outputDir, "opening-quality-report.json", {
                        version: 1,
                        sceneCount: opening.sceneCount,
                        boundarySeconds: prefixPlan.boundarySeconds,
                        segmentCount: targetSegmentCount,
                        simplified: simplifiedPrefix.reductions,
                        renderedFrames: prefixQuality,
                      }),
                    ]);

                    try {
                      const published = await timings.measure(
                        `prefix_hls_render_${opening.sceneCount}`,
                        () =>
                          renderHlsPrefix(
                            compiledPrefix,
                            prefixAudio.audioPath,
                            input.outputDir,
                            {
                              segmentSeconds: prefixPlan.segmentSeconds,
                              startSegment: previousSegmentCount,
                              maxSegments: targetSegmentCount,
                              onSegment: async (segmentPath, index, durationSeconds, signal) => {
                                await publishSegment(segmentPath, index, durationSeconds, signal);
                                progressiveSegmentCount = Math.max(
                                  progressiveSegmentCount,
                                  index + 1,
                                );
                              },
                            },
                            (progress) =>
                              input.onProgress?.({
                                stage: "directing",
                                progress: 0.149,
                                message: `Live playback: ${progress.message}`,
                              }),
                          ),
                      );
                      progressiveSegmentCount = Math.max(progressiveSegmentCount, published);
                    } catch (error) {
                      if (progressiveSegmentCount === previousSegmentCount) throw error;
                      console.warn(
                        `Progressive append stopped at segment ${progressiveSegmentCount}; ` +
                          `the next window will resume there. ${String(error)}`,
                      );
                      timings.mark("progressive_hls_partial", {
                        status: "milestone",
                        detail: { segments: progressiveSegmentCount, error: String(error) },
                      });
                    }

                    if (progressiveSegmentCount > previousSegmentCount) {
                      progressiveOpening = prefix;
                      progressiveOpeningRecords = prepared.records;
                      prefix.scenes.forEach((scene) => committedPrefixSceneIds.add(scene.id));
                      const bufferedSeconds = progressiveSegmentCount * prefixPlan.segmentSeconds;
                      /*
                       * Convex owns the atomic public-runway gate. This separate
                       * estimate is telemetry: it reports whether the measured
                       * production rate is likely to sustain playback beyond the
                       * fixed buffer, without delaying hidden segment uploads.
                       */
                      const admissionElapsed = timings.elapsedSeconds();
                      const admission = playbackAdmission(
                        {
                          bufferedSeconds,
                          elapsedSeconds: admissionElapsed,
                          scenesReady: opening.sceneCount,
                          scenesTotal: script.scenes.length,
                          previousElapsedSeconds: lastAdmissionElapsedSeconds,
                          previousScenesReady: lastAdmissionScenesReady,
                        },
                        admissionPolicy(process.env.STREAM_START_POLICY),
                      );
                      lastAdmissionElapsedSeconds = admissionElapsed;
                      lastAdmissionScenesReady = opening.sceneCount;
                      timings.mark(isStartup ? "opening_buffered" : "tail_window_buffered", {
                        status: "milestone",
                        detail: {
                          sceneCount: opening.sceneCount,
                          segments: progressiveSegmentCount,
                          seconds: bufferedSeconds,
                          continuousPlaybackProjected: admission.safe,
                          holdSeconds: Math.round(admission.holdSeconds),
                          admissionReason: admission.reason,
                        },
                      });
                      return true;
                    }
                    return false;
                  }),
                );
              },
            }
          : undefined,
      ),
    );
    // Scene results unlock embeddings, reranking, and asset preflight. Do not
    // hold those stages behind the independent narration tail.
    const designed = await designPromise;
    storyboard = designed.storyboard;
    if (progressiveOpening && progressiveSegmentCount > 0) {
      storyboard = mergeApprovedOpening(storyboard, progressiveOpening);
    }
    plannerSource = designed.source;
    visualBrief = designed.visualBrief;
    repairedSceneIds = designed.repairedSceneIds;
  }
  // Lock the whole video to the brief's style pack BEFORE any icon resolves, so
  // asset preflight and render-time resolution agree on one visual dialect.
  const selectedStylePack =
    storyboard.stylePack ??
    (visualBrief &&
    typeof visualBrief === "object" &&
    isStylePackId((visualBrief as { stylePack?: unknown }).stylePack)
      ? (visualBrief as { stylePack: StylePackId }).stylePack
      : undefined);
  setVideoStylePack(selectedStylePack ?? null);

  let videoPlan = storyboardToVideoPlan(storyboard);
  const planPath = await writeJsonArtifact(input.outputDir, "plan.json", videoPlan);
  const designReportPath = await writeJsonArtifact(input.outputDir, "design-report.json", {
    version: 1,
    resumedFromCheckpoint: Boolean(checkpoint),
    configuredScenePipelineMode,
    effectiveScenePipelineMode,
    visualBrief,
    repairedSceneIds,
    progressiveStreaming: {
      publishedSegments: progressiveSegmentCount,
      boundOpeningAssets: progressiveOpeningRecords.length,
    },
  });
  // Persist the raw storyboard so an interrupted run can be re-rendered offline
  // (scripts/resume-render.ts) without re-calling the director.
  await writeJsonArtifact(input.outputDir, "storyboard.json", storyboard);

  // If the script was grounded on live web facts, save them (brief + sources)
  // for transparency/attribution.
  if (script.research) {
    await writeJsonArtifact(input.outputDir, "research.json", script.research);
    console.log(`Grounded on ${script.research.sources.length} web source(s).`);
  }

  await input.onProgress?.({
    stage: "generating_assets",
    progress: 0.15,
    message: "Matching icons by meaning (embeddings)",
  });
  await timings.measure("icon_embeddings", () => warmIconEmbeddings(storyboard));

  await input.onProgress?.({
    stage: "generating_assets",
    progress: 0.17,
    message: "Choosing icons in context (rerank)",
  });
  await timings.measure("icon_rerank", () => rerankIcons(storyboard));

  await input.onProgress?.({
    stage: "generating_assets",
    progress: 0.18,
    message: "Resolving library and OpenMoji icons",
  });
  const preparedAssets = await timings.measure("asset_resolution", () =>
    prepareStoryboardAssets(storyboard, {
      stylePack: selectedStylePack,
      // Rolling prefixes share one video-wide generation allowance. Existing
      // bindings are reused, and the final delta may spend only what remains.
      novelIconBudget: remainingNovelIconBudget,
      onProgress: ({ completed, total, message }) =>
        input.onProgress?.({
          stage: "generating_assets",
          progress: 0.18 + 0.1 * (total > 0 ? completed / total : 1),
          message,
        }),
    }),
  );
  storyboard = preparedAssets.storyboard;
  const assetResolution = preparedAssets.records;
  // Upgrade the resume checkpoint with exact asset bindings. Future renders of
  // this job now use the same SVGs even if caches or provider bias change.
  await writeJsonArtifact(input.outputDir, "storyboard.json", storyboard);
  const assetResolutionPath = await writeJsonArtifact(
    input.outputDir,
    "asset-resolution.json",
    assetResolution,
  );

  // Asset preflight has already enforced one visual dialect before persisting
  // bindings. Keep the same preference for any deliberately unbound local-tool
  // or degraded fallback element that reaches render-time resolution.
  const providerCounts = { "local-openmoji": 0, "icon-library": 0 };
  for (const record of assetResolution) {
    if (record.provider === "local-openmoji" || record.provider === "icon-library") {
      providerCounts[record.provider] += 1;
    }
  }
  setVideoProviderBias(
    preparedAssets.style.boundCount > 0
      ? { provider: preparedAssets.style.preferredProvider, bonus: 0.12 }
      : null,
  );

  // Audio is the only remaining dependency for the measured timeline. By this
  // point it has overlapped scene design and the full asset-preparation pass.
  const scriptAudio = await scriptAudioPromise;
  const audio = resolveNarrationTiming(script, storyboard, scriptAudio);

  await input.onProgress?.({
    stage: "generating_assets",
    progress: 0.3,
    message: "Resolving scene work items",
  });
  // The designer already had a repair round. If a scene STILL cannot render,
  // take content off it rather than throwing away the whole video — a script,
  // narration, every scene design and every icon binding are not worth losing to
  // one crowded scene. What was removed is reported, never silent.
  const simplified = simplifyUnrenderableScenes(
    storyboard,
    audio.timepoints,
    audio.durationSeconds,
    renderOptions,
    12,
    committedPrefixSceneIds,
  );
  if (simplified.reductions.length) {
    storyboard = simplified.storyboard;
    for (const reduction of simplified.reductions) {
      if (reduction.fallbackMode === "simple-beat-grid") {
        console.warn(
          `Scene ${reduction.sceneId} could not preserve a readable rich layout ` +
            `(${reduction.codes.join(", ")}); replaced it with synchronized beat cards ` +
            `after removing ${reduction.droppedElementIds.length} rich element(s).`,
        );
      } else {
        console.warn(
          `Scene ${reduction.sceneId} could not render (${reduction.codes.join(", ")}); ` +
            `removed ${reduction.droppedElementIds.length} element(s) to make it fit.`,
        );
      }
    }
    await writeJsonArtifact(input.outputDir, "scene-reductions.json", simplified.reductions);
    await writeJsonArtifact(input.outputDir, "storyboard.json", storyboard);
    // Keep the public plan and the scene work queue aligned with the exact
    // storyboard that will render. Previously this artifact still described
    // elements removed by the last-resort layout reducer.
    videoPlan = storyboardToVideoPlan(storyboard);
    await writeJsonArtifact(input.outputDir, "plan.json", videoPlan);
  }

  // Same options the simplification measured with — measuring against one set of
  // dimensions and rendering at another is how a scene passes the check and then
  // fails the compile.
  const compiled = await timings.measure("compile", async () =>
    compileVideo(storyboard, audio.timepoints, audio.durationSeconds, renderOptions),
  );
  // Captions use the exact beat boundaries that drive visual reveals, keeping
  // accessibility output synchronized with narration without speech-to-text.
  const transcript = compiledVideoTranscript(compiled);
  const captionsPath = await writeTextArtifact(
    input.outputDir,
    "captions.vtt",
    compiledVideoToWebVtt(compiled),
  );
  const transcriptPath = await writeTextArtifact(
    input.outputDir,
    "transcript.txt",
    `${transcript}\n`,
  );
  await input.onProgress?.({
    stage: "generating_assets",
    progress: 0.31,
    message: "Auditing resolved opening, progressive, and settled frames",
  });
  const renderedFrameQuality = await timings.measure("resolved_frame_audit", () =>
    auditCompiledVideoFrames(compiled),
  );
  // Scene resolution is already completed by compileVideo. The former
  // "parallel resolver" only performed N timeline lookups and emitted 2N
  // awaited HTTP progress writes, so use the canonical compiled scenes
  // directly.
  const resolvedScenes = { scenes: compiled.timeline.scenes };

  await input.onProgress?.({
    stage: "assembling",
    progress: 0.64,
    message: "Assembling validated timeline artifacts",
  });
  const resolvedScenesPath = await writeJsonArtifact(
    input.outputDir,
    "resolved-scenes.json",
    resolvedScenes.scenes,
  );
  const timelinePath = await writeJsonArtifact(input.outputDir, "timeline.json", compiled.timeline);
  const layoutDiagnosticsPath = await writeJsonArtifact(
    input.outputDir,
    "layout-diagnostics.json",
    compiled.layoutDiagnostics,
  );
  const qualityReportPath = await writeJsonArtifact(input.outputDir, "quality-report.json", {
    version: 1,
    assets: {
      total: assetResolution.length,
      bound: assetResolution.filter((record) => record.provider !== "unresolved").length,
      unresolved: assetResolution
        .filter((record) => record.provider === "unresolved")
        .map((record) => ({
          assetKey: record.assetKey,
          label: record.label,
          sceneId: record.sceneId,
          reason: record.reason,
        })),
      providers: {
        iconLibrary: assetResolution.filter((record) => record.provider === "icon-library").length,
        openMoji: assetResolution.filter((record) => record.provider === "local-openmoji").length,
      },
      dominantProviderShare: assetResolution.length
        ? Math.max(providerCounts["icon-library"], providerCounts["local-openmoji"]) /
          assetResolution.length
        : 1,
      style: preparedAssets.style,
    },
    layout: {
      errors: compiled.layoutDiagnostics.filter((diagnostic) => diagnostic.severity === "error"),
      warnings: compiled.layoutDiagnostics.filter(
        (diagnostic) => diagnostic.severity === "warning",
      ),
      affectedScenes: [
        ...new Set(compiled.layoutDiagnostics.map((diagnostic) => diagnostic.sceneId)),
      ],
    },
    visualQa: {
      enabled: (process.env.SCENE_VISUAL_QA ?? "on").trim().toLowerCase() !== "off",
      repairedSceneIds,
    },
    renderedFrames: renderedFrameQuality,
  });

  const renderQualityBlockers = blockingRenderQualityIssues(renderedFrameQuality);
  if (renderQualityBlockers.length > 0) {
    const failures = renderQualityBlockers.map((issue) => issue.message).join(" ");
    timings.mark("pipeline_quality_gate", {
      status: "failed",
      detail: { error: failures.slice(0, 500) },
    });
    await timings.flush();
    throw new Error(`Resolved frame quality gate failed. ${failures}`);
  }

  timings.mark("render_started", { status: "milestone" });
  const outputPath = await timings.measure("render", () =>
    renderVideo(
      compiled,
      audio.audioPath,
      input.outputDir,
      async (progress) => {
        await input.onProgress?.({
          stage: "rendering_final",
          phase: progress.stage,
          progress: progress.progress,
          message: progress.message,
        });
      },
      publishSegment
        ? {
            segmentSeconds: hlsSegmentSeconds,
            startSegment: progressiveSegmentCount,
            onSegment: publishSegment,
            onComplete: input.onSegmentsComplete,
          }
        : undefined,
    ),
  );
  const outputDurationSeconds = await probeDurationSeconds(outputPath);

  await input.onProgress?.({
    stage: "completed",
    progress: 1,
    message: "Video completed",
  });

  timings.mark("pipeline_completed", {
    status: "milestone",
    detail: { durationSeconds: outputDurationSeconds },
  });
  const timingsPath = await timings.flush();

  return {
    outputPath: path.resolve(outputPath),
    storyboard,
    videoPlan,
    timeline: compiled.timeline,
    artifactPaths: {
      plan: path.resolve(planPath),
      assetResolution: path.resolve(assetResolutionPath),
      resolvedScenes: path.resolve(resolvedScenesPath),
      timeline: path.resolve(timelinePath),
      layoutDiagnostics: path.resolve(layoutDiagnosticsPath),
      designReport: path.resolve(designReportPath),
      qualityReport: path.resolve(qualityReportPath),
      contactSheet: path.resolve(path.join(input.outputDir, "contact-sheet.jpg")),
      captions: path.resolve(captionsPath),
      transcript: path.resolve(transcriptPath),
      timings: path.resolve(timingsPath),
    },
    captionsPath: path.resolve(captionsPath),
    transcript,
    plannerSource,
    audioSource: audio.source,
    durationSeconds: outputDurationSeconds,
    assetResolution,
  };
}

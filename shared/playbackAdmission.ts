/**
 * When is it safe to let playback START?
 *
 * The old rule was "once 12 seconds are buffered". That answers the wrong
 * question. It asks whether there is something to play, not whether the REST
 * will arrive before the viewer gets to it — so playback began at 12s of buffer
 * and then froze waiting for the next burst. A measured run stalled for 456s
 * after twelve seconds of video, and the deficit grew to 674s by the end.
 *
 * Generation does not produce content smoothly. It arrives in BURSTS, one per
 * scene window: a measured run published segments at +426s, +897s, +1067s and
 * +1205s. Between bursts, nothing. Any rule that assumes a steady trickle will
 * stall on a pipeline that behaves like this.
 *
 * Bursts are not random though — there is one per scene window, at a rate we can
 * measure from the windows already done. So rather than assuming the worst (that
 * everything lands at the very end, which refuses to start even a pipeline
 * comfortably faster than realtime), this projects each remaining window's
 * arrival and checks it against the moment playback will reach it:
 *
 *     arrival(i)  = elapsed + i * secondsPerWindow
 *     deadline(i) = start + buffered + (i - 1) * videoSecondsPerWindow
 *
 * Playback is safe only when EVERY future window clears its own deadline. The
 * binding constraint is usually the first one — the buffer is smallest then —
 * but a slow tail can bind later, so all of them are checked.
 *
 * The uncomfortable consequence is honest arithmetic, not a limitation of the
 * implementation: while generation is slower than realtime, guaranteeing
 * uninterrupted playback means starting LATE. You cannot have both an early
 * start and no stalls until generation outpaces playback. The only real fix for
 * time-to-first-frame is making generation faster; this function's job is to
 * stop lying to the viewer about being ready.
 */

export type AdmissionPolicy = "guaranteed" | "eager";

export type AdmissionInput = {
  /** Seconds of video already encoded and ready to play. */
  bufferedSeconds: number;
  /** Wall-clock seconds generation has taken so far. */
  elapsedSeconds: number;
  /** Scene windows finished so far, and in total. */
  scenesReady: number;
  scenesTotal: number;
  /**
   * Cushion on the estimate. Later scenes are not reliably cheaper than earlier
   * ones and a late stall is far more annoying than a late start, so the
   * estimate is deliberately pessimistic.
   */
  safetyFactor?: number;
  /**
   * State at the previous window, used to measure the MARGINAL cost of a window
   * rather than the average.
   *
   * This matters more than it sounds. The first window carries every one-time
   * startup cost — drafting the script, synthesising narration, warming icon
   * embeddings — none of which repeat. Charging that to each remaining scene put
   * a real run's estimate at 2940s of work left when the true marginal rate was
   * about 100s per scene, which would hold playback essentially forever.
   */
  previousElapsedSeconds?: number;
  previousScenesReady?: number;
};

export type Admission = {
  safe: boolean;
  /** Projected wall-clock seconds until the last segment exists. */
  remainingSeconds: number;
  /** How much longer to hold playback. Zero when `safe`. */
  holdSeconds: number;
  reason: string;
};

export function playbackAdmission(input: AdmissionInput, policy: AdmissionPolicy = "guaranteed"): Admission {
  const buffered = Math.max(0, input.bufferedSeconds);
  const scenesTotal = Math.max(1, input.scenesTotal);
  const scenesReady = Math.max(0, Math.min(scenesTotal, input.scenesReady));

  // Everything is generated: nothing can arrive late, so any buffer will do.
  if (scenesReady >= scenesTotal) {
    return { safe: true, remainingSeconds: 0, holdSeconds: 0, reason: "generation complete" };
  }

  // `eager` is the old behaviour, kept so the trade can be made explicitly
  // rather than by accident. It starts sooner and WILL stall.
  if (policy === "eager") {
    return {
      safe: buffered > 0,
      remainingSeconds: 0,
      holdSeconds: 0,
      reason: "eager policy: starting on first content, stalls are accepted",
    };
  }

  // Nothing finished yet means no rate to extrapolate from; refusing to start is
  // the only defensible answer.
  if (scenesReady === 0) {
    return {
      safe: false,
      remainingSeconds: Number.POSITIVE_INFINITY,
      holdSeconds: Number.POSITIVE_INFINITY,
      reason: "no completed scene window yet, so no production rate to project",
    };
  }

  const safetyFactor = input.safetyFactor ?? 1.15;
  const windowsLeft = scenesTotal - scenesReady;

  // Marginal cost when we have a prior window to difference against; the average
  // only as a first-window fallback, where it is pessimistic and correctly so —
  // with one data point there is no way to separate startup from steady state.
  const priorScenes = input.previousScenesReady ?? 0;
  const priorElapsed = input.previousElapsedSeconds ?? 0;
  const marginalScenes = scenesReady - priorScenes;
  const marginalSeconds = Math.max(0, input.elapsedSeconds) - priorElapsed;
  const rate =
    marginalScenes > 0 && marginalSeconds > 0 && priorScenes > 0
      ? marginalSeconds / marginalScenes
      : Math.max(0, input.elapsedSeconds) / scenesReady;
  const secondsPerWindow = rate * safetyFactor;
  const remainingSeconds = secondsPerWindow * windowsLeft;

  // Video seconds each window contributes. Measured from what is already
  // buffered rather than assumed, so an opening of two scenes is not mistaken
  // for the per-scene average of a seven-scene video.
  const videoSecondsPerWindow = buffered / scenesReady;

  // The largest shortfall across every future window is what must be waited out:
  // clearing only the first deadline would just stall at the second.
  let worstShortfall = 0;
  for (let index = 1; index <= windowsLeft; index += 1) {
    const arrival = secondsPerWindow * index;
    const deadline = buffered + videoSecondsPerWindow * (index - 1);
    worstShortfall = Math.max(worstShortfall, arrival - deadline);
  }
  const holdSeconds = Math.max(0, worstShortfall);

  return {
    safe: holdSeconds <= 0,
    remainingSeconds,
    holdSeconds,
    reason: holdSeconds <= 0
      ? `${windowsLeft} window(s) left, each arriving before playback reaches it`
      : `a window arrives ${Math.round(holdSeconds)}s after playback would need it`,
  };
}

/** Parse the policy from configuration, defaulting to never stalling. */
export function admissionPolicy(raw: string | undefined): AdmissionPolicy {
  return raw?.trim().toLowerCase() === "eager" ? "eager" : "guaranteed";
}

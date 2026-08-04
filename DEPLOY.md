# Deploy Chalk for judging

Chalk has three independently deployed parts. The frontend serves the landing page and studio, Convex coordinates state and stores media, and a persistent worker runs the model and FFmpeg pipeline.

```text
Browser -> Next.js frontend -> Convex deployment <- outbound render worker
                                  |
                                  +-- job state, subscriptions, HLS, MP4 storage
```

The worker does not need an inbound port. It polls Convex, claims one job, renders locally, uploads progress/media, and repeats.

## Deployment record

Complete this block before submitting the project:

| Item                | Submission value                                          |
| ------------------- | --------------------------------------------------------- |
| Public application  | `LIVE_APP_URL_GOES_HERE`                                  |
| Public health check | `LIVE_APP_URL_GOES_HERE/health`                           |
| Studio route        | `/chalk`                                                  |
| Showcase route      | `/showcase`                                               |
| Source repository   | https://github.com/Avinash1286/chalkai                    |
| Release commit/tag  | Record the exact commit or tag used by all three services |
| Last smoke test     | Record UTC date, browser, prompt, duration, and result    |

## 1. Prepare a release commit

Do not publish local comparison videos, generated reports, credentials, or render output. Those paths are excluded by `.gitignore`, but verify the release explicitly instead of staging everything blindly.

```bash
git status --short
git check-ignore -v videos video_analysis
npm ci
npm run check
git diff --check
```

Confirm that the release does include:

- `assets/generated/icon-library/svg/`, its manifest, and embedding index
- `assets/vendor/openmoji/` runtime SVGs and indexes
- `assets/fonts/`
- `public/landing/` and `demo/` showcase media
- `.github/workflows/ci.yml`, `README.md`, `DEPLOY.md`, `NOTICE.md`, and the test suite

Review and stage intended files by path, create a descriptive release commit, and push it. Wait for the GitHub Actions verification and Docker jobs to pass before deploying that same commit everywhere.

## 2. Deploy Convex

Authenticate the Convex CLI and deploy the functions and schema:

```bash
npx convex deploy
```

Record the production deployment URL printed by the command. Convex exposes function traffic at `https://DEPLOYMENT_NAME.convex.cloud` and HTTP media routes at the matching `convex.site` host.

Set production-only Convex environment values from the dashboard or CLI. For example:

```bash
npx convex env set RENDER_WORKER_SECRET "a-random-secret-of-at-least-32-characters" --prod
npx convex env set HLS_MIN_START_SECONDS 48 --prod
npx convex env set JOB_LEASE_MS 900000 --prod
npx convex env set JOB_WATCHDOG_BATCH_SIZE 25 --prod
npx convex env set MAX_ACTIVE_JOBS_PER_USER 2 --prod
npx convex env set SESSION_TTL_MS 604800000 --prod
npx convex env set ALLOWED_WORKER_IDS chalk-worker-production --prod
```

Generate `RENDER_WORKER_SECRET` with a cryptographically secure generator such as `openssl rand -hex 32`, store it as a Convex secret, and set the identical value in the worker host's secret store. It authenticates worker-only claim, progress, media, completion, and failure requests. `JOB_LEASE_MS` controls stale-attempt recovery, `JOB_WATCHDOG_BATCH_SIZE` bounds each watchdog transaction, `MAX_ACTIVE_JOBS_PER_USER` bounds queue abuse, and `SESSION_TTL_MS` limits session lifetime. Use the exact environment variable names supported by the release commit. Do not put service credentials, API keys, or private tokens in frontend variables.

**Deployment order is a correctness requirement:** deploy Convex first, verify its worker protocol, and only then restart an upgraded worker. The worker refuses to claim a job when the backend is missing the heartbeat, structured-cleanup, timings, or protected-HLS contract, preventing mixed-version completion and storage leaks.

```bash
curl -fsS "https://DEPLOYMENT_NAME.convex.site/health"

curl -fsS -X POST "https://DEPLOYMENT_NAME.convex.site/worker/jobs" \
  -H "Authorization: Bearer $RENDER_WORKER_SECRET" \
  -H "Content-Type: application/json" \
  --data '{"operation":"protocol","workerId":"release-check"}'
```

The protocol response must report version `2` or newer and include `heartbeat`, `timings_file`, `structured_upload_cleanup`, `hls_capability`, and `idempotent_claim`. Do not restart the service if this check fails.

## 3. Deploy the Next.js frontend

Import https://github.com/Avinash1286/chalkai into Vercel or another Node-compatible host.

Interactive-mode production variables:

| Variable                 | Value                                     |
| ------------------------ | ----------------------------------------- |
| `NEXT_PUBLIC_CONVEX_URL` | Production `convex.cloud` URL from step 2 |

Video generation is currently disabled by default to conserve unavailable AI credits. Keep `NEXT_PUBLIC_DEMO=off` (or leave it unset) to preserve the normal authenticated studio while redirecting paid generation attempts to the completed gallery. Set it to `on` and redeploy only when Convex, the worker, and paid generation are ready. The separate `/showcase` route is always backend-independent.

Deploy the release commit and verify `/`, `/showcase`, `/chalk`, and `/health`. The health response reports `mode: "generation-paused"` or `mode: "interactive"`, plus `studioReady` and `showcaseAvailable`. It returns HTTP 503 when the Convex-backed studio is not configured even though the static showcase remains available. This is a configuration/readiness signal, not a substitute for the relevant smoke test. The production build command is `npm run build`; no Google credential belongs in the frontend environment.

## 4. Deploy the worker

The worker requires Node.js 20+, FFmpeg, Fontconfig, the checked-in runtime assets, the production Convex URL, and Google Cloud access. Use either the Docker image on a persistent service or a VM. Serverless request handlers are not suitable for multi-minute FFmpeg work. Complete the Convex protocol verification in step 2 before starting this service.

### Required worker configuration

| Variable                | Purpose                                                                       |
| ----------------------- | ----------------------------------------------------------------------------- |
| `CONVEX_URL`            | Production `convex.cloud` URL                                                 |
| `RENDER_WORKER_SECRET`  | Same 32+ character secret configured in the Convex deployment                 |
| `WORKER_ID`             | Stable ID, also listed in `ALLOWED_WORKER_IDS` when that allowlist is enabled |
| `GOOGLE_CLOUD_PROJECT`  | Google Cloud project with Vertex AI and Cloud TTS enabled                     |
| `GOOGLE_USE_ADC=1`      | Use an attached workload/VM identity; preferred on Google Cloud               |
| `GEMINI_MODEL`          | Text model used by planning agents                                            |
| `RERANK_MODEL`          | Model used for contextual icon reranking                                      |
| `ICON_IMAGE_MODEL`      | Image model for novel concept illustrations                                   |
| `EMBED_MODEL`           | Embedding model matching the checked-in indexes                               |
| `VERTEX_LOCATION`       | Vertex text/image model region                                                |
| `VERTEX_EMBED_LOCATION` | Vertex embedding region                                                       |
| `GOOGLE_TTS_VOICE`      | Cloud TTS narration voice                                                     |

See `.env.example` for optional concurrency, retry, timeout, rendering, HLS, and quality-gate controls.

Recommended starting values for the 4-vCPU / 16 GB judging VM preserve the existing models and media quality while enabling progressive delivery:

```dotenv
SCENE_PIPELINE_MODE=parallel
HLS_SEGMENT_SECONDS=6
STREAM_RESERVE_SECONDS=24
HLS_PUBLICATION_TIMEOUT_MS=30000
VERTEX_MAX_CONCURRENCY=18
SCENE_DESIGN_CONCURRENCY=12
TTS_CONCURRENCY=18
EMBED_CONCURRENCY=2
ASSET_SCENE_CONCURRENCY=6
NOVEL_ICON_CONCURRENCY=3
ICONIFY_CONCURRENCY=12
RENDER_CONCURRENCY=3
WORKER_PROGRESS_WRITE_INTERVAL_MS=1000
WORKER_HEARTBEAT_MS=15000
```

`SCENE_PIPELINE_MODE=parallel` is also the code default. After the editor locks one authoritative whole-video blueprint, every scene designer enters the shared Vertex queue immediately while narration runs alongside it. The worker then performs one global consistency/repair pass, one icon-rerank and asset pass, and one deterministic compile. The renderer publishes HLS segments in order before it spends capacity on the downloadable MP4 and contact sheet. Convex's separate `HLS_MIN_START_SECONDS=48` setting atomically exposes the playlist only after eight contiguous six-second segments exist, and `STREAM_RESERVE_SECONDS=24` keeps the next four segments on the renderer's priority path.

The shared Vertex limiter remains authoritative and recovers gradually from text, research, and vision quota pressure using bounded jittered exponential retries. Runtime novel-icon generation is intentionally different: when the configured image model returns 429, it does not sleep or wait for quota reset. The current asset pass stops launching new queued image requests (already in-flight calls may finish) and binds the best checked-in semantic icon from the house library or OpenMoji instead. Set `SCENE_PIPELINE_MODE=rolling` only to restore the older cumulative-prefix scheduler; `PROGRESSIVE_PREFIX_SCENES`, `PROGRESSIVE_MIN_SECONDS`, and `PROGRESSIVE_TAIL_WINDOW_SCENES` apply only in that fallback mode.

If `/etc/chalk-worker.env` contains the older explicit limits, update them to the block above before restarting the service; explicit environment values override the code defaults. Keep `RENDER_CONCURRENCY=3` on the 4-vCPU VM because frame rasterization is CPU-bound rather than API-bound.

### Option A: Docker service

The repository `Dockerfile` installs FFmpeg and Fontconfig, installs the locked npm dependencies, and copies the worker source and runtime assets. `railway.toml` selects that Dockerfile and applies a bounded on-failure restart policy. GitHub Actions builds the image without credentials on every release change.

Deploy it to Railway, Render, Fly.io, Cloud Run with an always-on/minimum instance, or another persistent container host. Configure the environment in the host's encrypted secret store. If the host cannot provide workload identity, place the service-account JSON only in its secret manager through `GOOGLE_APPLICATION_CREDENTIALS_JSON`; never commit it or print it in logs.

Expected startup log:

```text
Render worker chalk-worker-production connected to https://DEPLOYMENT_NAME.convex.site (protocol v2)
```

If startup reports `Worker/backend protocol mismatch`, stop there: deploy the current Convex functions and schema, repeat the protocol request from step 2, then restart the worker. Do not bypass the check or roll only the worker forward.

Do not expose a public domain for this container. It only needs outbound HTTPS.

### Option B: Google Compute Engine VM

Use an attached service account so the metadata server supplies short-lived credentials:

```bash
export GCP_PROJECT_ID="your-project-id"
export GCP_ZONE="us-central1-a"
export WORKER_SERVICE_ACCOUNT="worker-service-account@your-project-id.iam.gserviceaccount.com"

gcloud compute instances create chalk-worker \
  --project="$GCP_PROJECT_ID" \
  --zone="$GCP_ZONE" \
  --machine-type=e2-standard-2 \
  --image-family=ubuntu-2404-lts-amd64 \
  --image-project=ubuntu-os-cloud \
  --boot-disk-size=30GB \
  --service-account="$WORKER_SERVICE_ACCOUNT" \
  --scopes=https://www.googleapis.com/auth/cloud-platform
```

The attached identity needs only the Vertex AI and Text-to-Speech permissions required by the worker. No inbound firewall rule is required.

Install the runtime and clone the real repository:

```bash
sudo apt-get update
sudo apt-get install -y ffmpeg fontconfig git curl
curl -fsSL https://deb.nodesource.com/setup_20.x | sudo -E bash -
sudo apt-get install -y nodejs

git clone https://github.com/Avinash1286/chalkai.git
cd chalkai
npm ci
```

Create a VM-local `.env` owned by the service user. Set `CONVEX_URL`, the same `RENDER_WORKER_SECRET` stored in Convex, `WORKER_ID=chalk-worker-production`, `GOOGLE_CLOUD_PROJECT`, `GOOGLE_USE_ADC=1`, and the model/region values, then run `npm run worker` once interactively. The worker intentionally fails closed when its secret is missing or shorter than 32 characters.

After the smoke generation succeeds, install a service:

```ini
[Unit]
Description=Chalk render worker
After=network-online.target
Wants=network-online.target

[Service]
Type=simple
User=chalk
WorkingDirectory=/home/chalk/chalkai
EnvironmentFile=/home/chalk/chalkai/.env
ExecStart=/usr/bin/npm run worker
Restart=always
RestartSec=5
TimeoutStopSec=30

[Install]
WantedBy=multi-user.target
```

Save this as `/etc/systemd/system/chalk-worker.service`, then:

```bash
sudo systemctl daemon-reload
sudo systemctl enable --now chalk-worker
sudo systemctl status chalk-worker
journalctl -u chalk-worker -f
```

## 5. End-to-end smoke test

Run this test from a private browser window against the public URL, not localhost:

1. Request `LIVE_APP_URL_GOES_HERE/health`; require HTTP 200 and confirm the reported mode matches the deployment.
2. Open the landing page, follow the single **Open showcase** action, and verify `/showcase` opens without an account or backend setup screen.
3. Play the captioned water-cycle lesson, open its transcript, download the MP4, and inspect the architecture and product-evidence sections at desktop and mobile widths.
4. Open `/chalk`, sign in, submit a topic, and verify paused mode shows the no-credit toast and opens the completed gallery without creating a job.

When `NEXT_PUBLIC_DEMO=on`, additionally verify the provider-backed workflow:

1. Open `/chalk`, create a new account, and generate “Explain why seasons change.”
2. Confirm queued, planning, narration, scene, and render progress updates appear without a page refresh.
3. Confirm HLS playback begins before completion. Record job creation, `firstSegmentAt`, `playableAt`, and completion times; successful jobs persist their private `timings.json` artifact in Convex storage for stage-level diagnosis.
4. Play the completed video from start to finish with audio; inspect every scene for clipped text, collisions, and incorrect icons.
5. Download the MP4 and verify it opens outside the browser.
6. Refresh and sign in again; verify the job remains in personal history.
7. Resume/regenerate as the owner and open the custom delete confirmation.
8. Sign in with a second account; verify it cannot regenerate or delete the first account's video.
9. Test the main path at 360px, 768px, and desktop widths, including keyboard-only navigation.

Record the result, UTC timestamp, browser, release SHA, output duration, and any known issue in the deployment record. Keep at least one fully reviewed, captioned production example in the static showcase so judging never depends on an empty queue or temporary model quota problem.

## 6. Capacity and recovery check

Before judging, submit three short videos close together from two accounts and verify:

- each queued job is claimed exactly once;
- one worker processes one video while later requests remain visibly queued;
- a second worker replica increases throughput without duplicate completion;
- stopping a worker eventually produces a recoverable failed job rather than an endless spinner;
- restarting the worker and using Resume reuses the saved checkpoint;
- queue and failure logs contain job IDs but no prompts, credentials, or raw tokens unless intentionally required for debugging.

Chalk currently uses manual worker replica counts. Scale cautiously: model quotas, CPU, memory, temporary disk, and FFmpeg throughput are independent limits. Keep scene and render concurrency bounded per replica instead of multiplying both replica and in-process concurrency without measuring resource use.

## 7. Release, rollback, and judge-day operations

- **Release:** deploy the same tagged commit to Convex, frontend, and worker; then rerun the smoke test.
- **Frontend rollback:** use the host's previous successful deployment.
- **Worker rollback:** check out the previous release tag, run `npm ci`, and restart the service/container.
- **Convex rollback:** avoid destructive schema narrowing during the event. Prefer additive schema changes and deploy the previously tested functions if a rollback is needed.
- **Queue pressure:** add a worker replica only after checking model quota, CPU, memory, and disk.
- **Stalled generation:** inspect the worker log and job status; the watchdog should fail stale work so the owner can resume.
- **Generation control:** generation defaults to off. Set `NEXT_PUBLIC_DEMO=on` and redeploy only when paid generation is ready; use `off` to keep existing videos demonstrable without starting new paid jobs.
- **After judging:** stop or scale down persistent workers and retain only the deployment needed for the published demo.

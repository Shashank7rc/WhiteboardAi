# Video quality benchmark

`golden-set.json` is the versioned input manifest for the Phase 0 visual-quality
baseline. Named rows provide stable topics and same-topic pairs. With
`analysis.discoverUnlisted` enabled, the runner also inventories every additional
MP4 in the configured local candidate and reference source paths, so dropping in a new reference cannot
silently leave it out of the audit.

Rows may set `benchmarkRole: "quarantine"` for provenance anomalies. They are
still analyzed and receive contact sheets, but do not distort provider target
averages.

Run the benchmark with:

```powershell
npm run benchmark:videos
```

Results are written to `video_analysis/golden/` (intentionally ignored by Git):

- `report.json` — per-frame, per-scene, per-provider, and paired metrics.
- `<video-id>/contact-sheet.jpg` — four progressive samples per detected scene.

Scene changes are detected with FFmpeg's scene score. `sceneThreshold` is
configurable per video because Chalk's persistent grid changes the reset score.
For a manually verified benchmark, a manifest entry can instead provide
`sceneCutsSeconds` and bypass automatic detection.

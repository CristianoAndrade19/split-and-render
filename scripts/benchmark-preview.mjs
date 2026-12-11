/**
 * Opt-in CPU microbenchmark: node scripts/benchmark-preview.mjs
 * Uses the real preview/math modules through the existing Vite dependency.
 * Setup/index construction is excluded. Each case receives 100 warmup calls;
 * samples are individual synchronous calls measured with performance.now().
 * This measures helper CPU costs, not playback FPS, GPU time or media decoding.
 * No timing assertion is part of npm test/check: results vary by CPU and load.
 */
import { createServer } from 'vite';
import { performance } from 'node:perf_hooks';
import { cpus } from 'node:os';

const server = await createServer({
  optimizeDeps: { noDiscovery: true, entries: [] },
  server: { middlewareMode: true },
  appType: 'custom',
});

function measure(run, samples) {
  for (let i = 0; i < 100; i++) run(i);
  const times = [];
  for (let i = 0; i < samples; i++) {
    const start = performance.now();
    run(i);
    times.push(performance.now() - start);
  }
  times.sort((a, b) => a - b);
  const percentile = (p) => Number(times[Math.ceil(times.length * p) - 1].toFixed(4));
  return {
    samples, p50Ms: percentile(0.5), p95Ms: percentile(0.95),
    totalMs: Number(times.reduce((a, b) => a + b, 0).toFixed(2)),
  };
}

try {
  const math = await server.ssrLoadModule('/src/engine/math/timelineOps.ts');
  const { createDefaultAdjustments } = await server.ssrLoadModule('/src/constants/adjustments.ts');
  const { PreviewAdjustmentCache, PreparedPreviewTimeline } =
    await server.ssrLoadModule('/src/engine/playback/previewPerformance.ts');
  const grade = () => {
    const adjustments = createDefaultAdjustments();
    adjustments.brightness = 12;
    adjustments.exposure = 8;
    adjustments.curves.master = [{ x: 0, y: 0 }, { x: 0.25, y: 0.2 }, { x: 0.75, y: 0.8 }, { x: 1, y: 1 }];
    return adjustments;
  };
  const clip = {
    id: 'c', timelineStart: 0, trimStart: 0, trimEnd: 120, speed: 1,
    adjustments: grade(), mask: math.createDefaultMask(),
    speedRamp: { enabled: false, points: [] },
  };
  const project = {
    clips: [clip], hasGlobalAdjustmentLayer: true,
    globalAdjustments: grade(), globalMask: math.createDefaultMask(),
    adjustmentClips: Array.from({ length: 6 }, (_, i) => ({
      id: String(i), timelineStart: 0, duration: 120,
      adjustments: grade(), mask: math.createDefaultMask(),
    })),
  };
  const cache = new PreviewAdjustmentCache();
  console.log(JSON.stringify({ environment: { node: process.version, platform: process.platform, cpu: cpus()[0]?.model } }));
  console.log(JSON.stringify({
    benchmark: 'CPU grade: global + 6 overlapping layers with modified master curves',
    uncached: measure((i) => math.getEffectiveAdjustmentsAtTime(clip, project, 1 + i / 100), 1500),
    cached: measure((i) => cache.get(clip, project, 1 + i / 100), 1500),
  }));

  const clips = math.recomputeTimelineStarts(Array.from({ length: 1000 }, (_, i) => ({
    ...clip, id: String(i), trimEnd: 12,
    speedRamp: { enabled: true, points: [{ t: 0, speed: 0.5 }, { t: 0.5, speed: 2 }, { t: 1, speed: 1 }] },
    transitionOut: { type: 'dissolve', duration: 0.6 },
  })));
  const index = new PreparedPreviewTimeline(clips);
  const time = clips[999].timelineStart;
  console.log(JSON.stringify({
    benchmark: 'CPU lookup: 1000 ramp clips near final clip',
    uncached: measure((i) => {
      math.findClipAtTime(clips, time + i / 1000);
      math.findActiveTransitionAtTime(clips, time + i / 1000);
    }, 200),
    indexed: measure((i) => {
      index.findClip(time + i / 1000);
      index.findTransition(time + i / 1000);
    }, 200),
  }));
} finally {
  await server.close();
}

// Fires concurrent HTTP requests at a target and reports live latency/error metrics.
import os from 'os';

export interface LoadConfig {
  url: string;
  paths: string[];
  userCount: number;
  durationMs: number;
  rampUpMs: number;
  respectRateLimits: boolean;
  autoStopErrorThreshold: number;
  timeoutMs?: number;
}

export interface RequestResult {
  path: string;
  statusCode: number;
  responseMs: number;
  success: boolean;
  errorType?: 'timeout' | 'network' | 'http_4xx' | 'http_5xx';
  timestamp: number;
  userId: number;
}

export interface LiveMetrics {
  completed: number;
  failed: number;
  totalRequests: number;
  errorRate: number;
  avgResponseMs: number;
  p50Ms: number;
  p95Ms: number;
  p99Ms: number;
  requestsPerSec: number;
  elapsedMs: number;
  activeUsers: number;
  status: string;
  pageMetrics: Record<string, { count: number; avgMs: number; errors: number }>;
  errorBreakdown: Record<string, number>;
  pageVisits: Record<string, number>;
  errorsByType: Record<string, number>;
  resourceStats: { cpu: number; ram: number; dbConnections: number };
  chartPoint: { time: string; value: number };
  activityBatch: Array<{
    id: number;
    name: string;
    action: string;
    type: 'info' | 'success' | 'error';
    time: string;
  }>;
}

const USER_AGENT = 'TrafficForge-LoadTest/1.0 (Real HTTP Load Tester)';
let globalActivityId = 0;

type PageMetrics = Record<string, { count: number; avgMs: number; errors: number }>;

function percentile(sorted: number[], p: number): number {
  if (sorted.length === 0) return 0;
  const idx = Math.ceil((p / 100) * sorted.length) - 1;
  return sorted[Math.max(0, idx)];
}

const avg = (nums: number[]) =>
  nums.length === 0 ? 0 : Math.round(nums.reduce((s, v) => s + v, 0) / nums.length);

const successTimesOf = (results: RequestResult[]) =>
  results
    .filter((r) => r.success)
    .map((r) => r.responseMs)
    .sort((a, b) => a - b);

function pageMetricsOf(results: RequestResult[]): PageMetrics {
  const metrics: PageMetrics = {};
  for (const r of results) {
    const pm = (metrics[r.path] ??= { count: 0, avgMs: 0, errors: 0 });
    pm.count++;
    if (!r.success) {
      pm.errors++;
    } else {
      const successCount = pm.count - pm.errors;
      pm.avgMs = Math.round((pm.avgMs * (successCount - 1) + r.responseMs) / successCount);
    }
  }
  return metrics;
}

function errorBreakdownOf(results: RequestResult[]): Record<string, number> {
  const breakdown: Record<string, number> = {};
  for (const r of results) {
    if (r.success) continue;
    const key = r.errorType ?? 'unknown';
    breakdown[key] = (breakdown[key] ?? 0) + 1;
  }
  return breakdown;
}

// A delay that resolves early if the run is aborted, so users stop promptly.
function delay(ms: number, signal: AbortSignal): Promise<void> {
  return new Promise((resolve) => {
    const t = setTimeout(resolve, ms);
    signal.addEventListener(
      'abort',
      () => {
        clearTimeout(t);
        resolve();
      },
      { once: true },
    );
  });
}

// loadavg isn't populated on Windows, so this reads as 0 there.
function getCpuPercent(): number {
  const load = os.loadavg()[0];
  const cpus = os.cpus().length;
  return Math.min(100, Math.round((load / cpus) * 100));
}

function getRamMb(): number {
  const used = process.memoryUsage();
  return Math.round((used.heapUsed + used.external) / 1024 / 1024);
}

async function makeRequest(
  baseUrl: string,
  path: string,
  timeoutMs: number,
  userId: number,
): Promise<RequestResult> {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  const t0 = performance.now();
  const timestamp = Date.now();

  const fullUrl = `${baseUrl.replace(/\/$/, '')}${path}`;

  try {
    const res = await fetch(fullUrl, {
      signal: controller.signal,
      headers: {
        'User-Agent': USER_AGENT,
        Accept: 'text/html,application/json,*/*;q=0.8',
        'Accept-Language': 'en-US,en;q=0.9',
        'Cache-Control': 'no-cache',
        'X-Load-Test': 'TrafficForge',
      },
      redirect: 'follow',
    });
    // Read the body so timing reflects full time-to-complete, not just TTFB.
    await res.text().catch(() => {});
    const responseMs = Math.round(performance.now() - t0);

    if (res.status >= 400) {
      return {
        path,
        statusCode: res.status,
        responseMs,
        success: false,
        errorType: res.status >= 500 ? 'http_5xx' : 'http_4xx',
        timestamp,
        userId,
      };
    }
    return { path, statusCode: res.status, responseMs, success: true, timestamp, userId };
  } catch (err: unknown) {
    const responseMs = Math.round(performance.now() - t0);
    const isAborted = err instanceof Error && err.name === 'AbortError';
    return {
      path,
      statusCode: 0,
      responseMs,
      success: false,
      errorType: isAborted ? 'timeout' : 'network',
      timestamp,
      userId,
    };
  } finally {
    clearTimeout(timer);
  }
}

function buildMetrics(
  results: RequestResult[],
  activeUsers: number,
  startTime: number,
  recentBatch: RequestResult[],
  inFlightCount: number,
): LiveMetrics {
  const elapsedMs = Date.now() - startTime;
  const elapsedSec = elapsedMs / 1000;

  const completed = results.filter((r) => r.success).length;
  const failed = results.filter((r) => !r.success).length;
  const total = results.length;
  const errorRate = total === 0 ? 0 : +((failed / total) * 100).toFixed(2);

  const successTimes = successTimesOf(results);
  const avgResponseMs = avg(successTimes);

  const pageMetrics = pageMetricsOf(results);
  const errorBreakdown = errorBreakdownOf(results);

  const pageVisits: Record<string, number> = {};
  for (const [path, pm] of Object.entries(pageMetrics)) {
    pageVisits[path] = pm.count;
  }

  const now = new Date();
  const chartPoint = {
    time: `${now.getMinutes()}:${String(now.getSeconds()).padStart(2, '0')}`,
    value: avgResponseMs || 0,
  };

  const activityBatch = recentBatch.map((r) => {
    const id = ++globalActivityId;
    const statusLabel = r.statusCode > 0 ? `${r.statusCode}` : (r.errorType ?? 'ERR');
    const action = `${r.path} → ${statusLabel} (${r.responseMs}ms)`;
    const type: 'success' | 'error' | 'info' = !r.success
      ? 'error'
      : r.responseMs > 2000
        ? 'info'
        : 'success';
    return {
      id,
      name: `User-${r.userId}`,
      action,
      type,
      time: new Date(r.timestamp).toLocaleTimeString(),
    };
  });

  return {
    completed,
    failed,
    totalRequests: total,
    errorRate,
    avgResponseMs,
    p50Ms: percentile(successTimes, 50),
    p95Ms: percentile(successTimes, 95),
    p99Ms: percentile(successTimes, 99),
    requestsPerSec: elapsedSec > 0 ? +(total / elapsedSec).toFixed(1) : 0,
    elapsedMs,
    activeUsers,
    status: 'running',
    pageMetrics,
    errorBreakdown,
    pageVisits,
    errorsByType: errorBreakdown,
    resourceStats: {
      cpu: getCpuPercent(),
      ram: getRamMb(),
      dbConnections: inFlightCount,
    },
    chartPoint,
    activityBatch,
  };
}

export async function runRealLoadTest(
  _runId: string,
  config: LoadConfig,
  abortController: AbortController,
  onMetrics: (metrics: LiveMetrics) => void,
): Promise<{
  completed: number;
  failed: number;
  totalRequests: number;
  avgResponseMs: number;
  p50Ms: number;
  p95Ms: number;
  p99Ms: number;
  errorRate: number;
  pageMetrics: Record<string, { count: number; avgMs: number; errors: number }>;
  errorBreakdown: Record<string, number>;
}> {
  const {
    url,
    paths,
    userCount,
    durationMs,
    rampUpMs,
    respectRateLimits,
    autoStopErrorThreshold,
    timeoutMs = 15000,
  } = config;

  const safePaths = paths.length > 0 ? paths : ['/'];
  const signal = abortController.signal;
  const startTime = Date.now();

  const allResults: RequestResult[] = [];
  let activeUsers = 0;
  let inFlightCount = 0;
  const recentBatch: RequestResult[] = [];
  let autoStopped = false;

  // Stagger user starts evenly across the ramp-up window.
  const rampInterval = userCount > 1 ? rampUpMs / (userCount - 1) : 0;

  const userPromises: Promise<void>[] = [];

  for (let i = 0; i < userCount; i++) {
    const userId = i + 1;
    const rampDelay = Math.round(i * rampInterval);

    userPromises.push(
      (async () => {
        await delay(rampDelay, signal);
        if (signal.aborted) return;

        activeUsers++;
        let pathIdx = Math.floor(Math.random() * safePaths.length);

        while (!signal.aborted && Date.now() - startTime < durationMs) {
          const path = safePaths[pathIdx % safePaths.length];
          pathIdx++;

          inFlightCount++;
          const result = await makeRequest(url, path, timeoutMs, userId);
          inFlightCount--;

          allResults.push(result);
          recentBatch.push(result);

          if (!autoStopped && allResults.length >= 20) {
            const failCount = allResults.filter((r) => !r.success).length;
            const errPct = (failCount / allResults.length) * 100;
            if (errPct > autoStopErrorThreshold) {
              autoStopped = true;
              abortController.abort();
              break;
            }
          }

          if (signal.aborted) break;

          const thinkTime = respectRateLimits
            ? 800 + Math.random() * 1200
            : 50 + Math.random() * 200;
          await delay(thinkTime, signal);
        }

        activeUsers--;
      })(),
    );
  }

  const metricsLoop = setInterval(() => {
    if (allResults.length === 0 && activeUsers === 0) return;
    const batch = recentBatch.splice(0, recentBatch.length);
    onMetrics(buildMetrics(allResults, activeUsers, startTime, batch, inFlightCount));
  }, 500);

  await Promise.allSettled(userPromises);
  clearInterval(metricsLoop);

  const total = allResults.length;
  const failed = allResults.filter((r) => !r.success).length;
  const successTimes = successTimesOf(allResults);

  return {
    completed: total - failed,
    failed,
    totalRequests: total,
    avgResponseMs: avg(successTimes),
    p50Ms: percentile(successTimes, 50),
    p95Ms: percentile(successTimes, 95),
    p99Ms: percentile(successTimes, 99),
    errorRate: total === 0 ? 0 : +((failed / total) * 100).toFixed(2),
    pageMetrics: pageMetricsOf(allResults),
    errorBreakdown: errorBreakdownOf(allResults),
  };
}

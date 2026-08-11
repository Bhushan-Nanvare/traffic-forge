// Pools Playwright browsers and contexts: isolates each agent in its own
// context, auto-recovers crashed browsers, and drains in-flight work on shutdown.
import { Browser, BrowserContext, chromium, Page } from 'playwright';

export type BrowserPoolErrorCode =
  | 'LAUNCH_FAILED'
  | 'POOL_EXHAUSTED'
  | 'POOL_NOT_LAUNCHED'
  | 'CLEANUP_FAILED';

export class BrowserPoolError extends Error {
  constructor(
    message: string,
    public readonly code: BrowserPoolErrorCode,
  ) {
    super(message);
    this.name = 'BrowserPoolError';
  }
}

export interface BrowserPoolOptions {
  maxBrowsers?: number;
  headless?: boolean;
  contextsPerBrowser?: number;
  /** ms to wait for in-flight pages before force-closing during cleanup. */
  drainTimeoutMs?: number;
  /** When a browser crashes, attempt this many relaunches before giving up. */
  recoveryAttempts?: number;
  /** Base delay (ms) between recovery launch attempts (exponential). */
  recoveryBaseDelayMs?: number;
}

const DEFAULT_OPTIONS: Required<BrowserPoolOptions> = {
  maxBrowsers: 50,
  headless: true,
  contextsPerBrowser: 4,
  drainTimeoutMs: 5_000,
  recoveryAttempts: 2,
  recoveryBaseDelayMs: 500,
};

export interface PoolStats {
  totalBrowsers: number;
  activeContexts: number;
  freeContexts: number;
  totalLaunched: number;
  failedLaunches: number;
  /** Browsers that crashed and were auto-recovered (or attempted). */
  recoveries: number;
  /** Median launch latency observed (ms). */
  avgLaunchLatencyMs: number;
}

interface PooledContext {
  browser: Browser;
  context: BrowserContext;
  inUse: boolean;
  /** Set when the context's underlying browser has been closed/crashed. */
  disposed: boolean;
}

export class BrowserPool {
  private readonly options: Required<BrowserPoolOptions>;
  private browsers: Browser[] = [];
  private contexts: PooledContext[] = [];
  private totalLaunched = 0;
  private failedLaunches = 0;
  private recoveries = 0;
  private launchLatencies: number[] = [];
  private targetCount = 0;
  private shuttingDown = false;

  constructor(opts: BrowserPoolOptions = {}) {
    this.options = { ...DEFAULT_OPTIONS, ...opts };
  }

  async launch(count: number): Promise<void> {
    if (this.shuttingDown) {
      throw new BrowserPoolError('Pool is shutting down', 'POOL_NOT_LAUNCHED');
    }
    const target = Math.min(count, this.options.maxBrowsers);
    this.targetCount = target;

    // Launch serially: chromium is memory-heavy and parallel launches spike OOM
    // on small hosts. A single failed launch is isolated, not fatal to the rest.
    for (let i = 0; i < target; i++) {
      await this.launchOne(i);
    }
  }

  private async launchOne(index: number): Promise<void> {
    const startMs = performance.now();
    try {
      const browser = await this.launchWithRetry(3);
      this.attachCrashHandler(browser);
      this.browsers.push(browser);

      for (let j = 0; j < this.options.contextsPerBrowser; j++) {
        const context = await browser.newContext();
        this.contexts.push({ browser, context, inUse: false, disposed: false });
      }
      this.totalLaunched++;
      this.launchLatencies.push(performance.now() - startMs);
    } catch (err) {
      this.failedLaunches++;
      console.error(`[browser-pool] launch ${index} failed:`, err);
    }
  }

  private async launchWithRetry(attempts: number): Promise<Browser> {
    let lastError: unknown;
    for (let i = 0; i < attempts; i++) {
      try {
        return await chromium.launch({ headless: this.options.headless });
      } catch (err) {
        lastError = err;
        if (i < attempts - 1) {
          await sleep(this.options.recoveryBaseDelayMs * (i + 1));
        }
      }
    }
    throw new BrowserPoolError(
      `Failed to launch browser after ${attempts} attempts: ${lastError instanceof Error ? lastError.message : String(lastError)}`,
      'LAUNCH_FAILED',
    );
  }

  // A browser disconnects on crash, OOM kill, or normal close — replenish the
  // pool when that drops us below target. Test mocks may not expose `.on`.
  private attachCrashHandler(browser: Browser): void {
    if (typeof (browser as { on?: unknown }).on !== 'function') return;

    browser.on('disconnected', () => {
      for (const c of this.contexts) {
        if (c.browser === browser) c.disposed = true;
      }
      this.browsers = this.browsers.filter((b) => b !== browser);

      if (!this.shuttingDown && this.browsers.length < this.targetCount) {
        void this.recoverOne();
      }
    });
  }

  /** Replace one missing browser. Best-effort; logs but doesn't throw. */
  private async recoverOne(): Promise<void> {
    this.recoveries++;
    for (let attempt = 0; attempt < this.options.recoveryAttempts; attempt++) {
      try {
        const startMs = performance.now();
        const browser = await chromium.launch({ headless: this.options.headless });
        this.attachCrashHandler(browser);
        this.browsers.push(browser);
        for (let j = 0; j < this.options.contextsPerBrowser; j++) {
          const context = await browser.newContext();
          this.contexts.push({ browser, context, inUse: false, disposed: false });
        }
        this.launchLatencies.push(performance.now() - startMs);
        return;
      } catch (err) {
        console.warn(`[browser-pool] recovery attempt ${attempt + 1} failed:`, err);
        await sleep(this.options.recoveryBaseDelayMs * Math.pow(2, attempt));
      }
    }
    this.failedLaunches++;
  }

  async getPage(): Promise<Page | null> {
    if (this.shuttingDown) return null;
    const free = this.contexts.find((c) => !c.inUse && !c.disposed);
    if (!free) return null;
    free.inUse = true;
    try {
      return await free.context.newPage();
    } catch (err) {
      // The context can die between the free-check and newPage(); retire it.
      free.inUse = false;
      free.disposed = true;
      console.warn('[browser-pool] newPage failed; marking context disposed:', err);
      return null;
    }
  }

  async release(page: Page): Promise<void> {
    const context = page.context();
    const pooled = this.contexts.find((c) => c.context === context);
    try {
      await page.close();
    } catch {
      // already closed
    }
    if (!pooled) return;

    // Clear cookies between agents so the next user gets a fresh identity.
    // A throw here means the context is dead, so retire it.
    const ctx = pooled.context as { clearCookies?: () => Promise<void> };
    if (typeof ctx.clearCookies === 'function') {
      try {
        await ctx.clearCookies();
      } catch {
        pooled.disposed = true;
      }
    }
    pooled.inUse = false;
  }

  async cleanup(): Promise<void> {
    this.shuttingDown = true;

    const drainStart = Date.now();
    while (Date.now() - drainStart < this.options.drainTimeoutMs) {
      if (!this.contexts.some((c) => c.inUse)) break;
      await sleep(100);
    }

    await Promise.allSettled(this.contexts.map((c) => c.context.close().catch(() => {})));
    await Promise.allSettled(this.browsers.map((b) => b.close().catch(() => {})));

    this.browsers = [];
    this.contexts = [];
    this.shuttingDown = false;
  }

  healthCheck(): PoolStats {
    const live = this.contexts.filter((c) => !c.disposed);
    const avgLatency =
      this.launchLatencies.length === 0
        ? 0
        : this.launchLatencies.reduce((s, v) => s + v, 0) / this.launchLatencies.length;

    return {
      totalBrowsers: this.browsers.length,
      activeContexts: live.filter((c) => c.inUse).length,
      freeContexts: live.filter((c) => !c.inUse).length,
      totalLaunched: this.totalLaunched,
      failedLaunches: this.failedLaunches,
      recoveries: this.recoveries,
      avgLaunchLatencyMs: Math.round(avgLatency),
    };
  }
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

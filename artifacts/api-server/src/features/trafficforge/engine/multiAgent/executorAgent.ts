// Runs a TestPlan against a real Playwright browser — no LLM, no reasoning,
// just "take a typed action, run it, report pass/fail". Prefers semantic
// locators (getByRole) over CSS so tests survive class-name churn. The
// orchestrator layers the Healer on top when a step fails.
import { chromium, type Browser, type BrowserContext, type Page, type Locator } from 'playwright';
import { logger } from '../../../../shared/lib/logger.js';
import type { StepAction, TestPlanStep, StepResult, StepStatus } from './types.js';

export interface ExecutorOptions {
  stepTimeoutMs?: number;        // default 8000
  viewport?: { width: number; height: number };
  headless?: boolean;            // default true
  captureScreenshots?: boolean;  // default true
  /** Path to a saved Playwright storageState.json for pre-authenticated runs. */
  storageStatePath?: string;
}

// Holds browser/page state across steps — one instance per scenario run.
// Always dispose() in a finally block.
export class ExecutorAgent {
  private browser: Browser | null = null;
  private context: BrowserContext | null = null;
  private page: Page | null = null;
  private opts: ExecutorOptions & {
    stepTimeoutMs: number;
    viewport: { width: number; height: number };
    headless: boolean;
    captureScreenshots: boolean;
  };

  // Reset at the start of each runStep.
  private stepConsoleErrors: string[] = [];
  private stepNetworkErrors: { url: string; status: number }[] = [];

  constructor(options: ExecutorOptions = {}) {
    this.opts = {
      stepTimeoutMs: options.stepTimeoutMs ?? 12_000,
      viewport: options.viewport ?? { width: 1280, height: 720 },
      headless: options.headless ?? true,
      captureScreenshots: options.captureScreenshots ?? true,
      storageStatePath: options.storageStatePath,
    };
  }

  // Must be called before runStep.
  async start(): Promise<void> {
    this.browser = await chromium.launch({
      headless: this.opts.headless,
      args: ['--no-sandbox', '--disable-setuid-sandbox', '--disable-dev-shm-usage', '--disable-gpu'],
    });
    this.context = await this.browser.newContext({
      viewport: this.opts.viewport,
      ignoreHTTPSErrors: true,
      ...(this.opts.storageStatePath ? { storageState: this.opts.storageStatePath } : {}),
    });
    this.page = await this.context.newPage();

    this.page.on('console', (msg) => {
      if (msg.type() === 'error') {
        this.stepConsoleErrors.push(msg.text().slice(0, 200));
      }
    });
    this.page.on('response', (response) => {
      const status = response.status();
      if (status >= 400) {
        this.stepNetworkErrors.push({ url: response.url().slice(0, 200), status });
      }
    });
  }

  // The live Page, so the Healer can inspect the DOM. Throws if not started.
  getPage(): Page {
    if (!this.page) throw new Error('Executor not started');
    return this.page;
  }

  // Never throws — failures come back as a failed StepResult. An actionOverride
  // (the Healer's proposed action) runs instead of step.action, but the step's
  // description is preserved.
  async runStep(step: TestPlanStep, actionOverride?: StepAction): Promise<StepResult> {
    if (!this.page) {
      return this.fail(step, Date.now(), 'Executor not started');
    }
    const action = actionOverride ?? step.action;
    const startedAt = Date.now();

    this.stepConsoleErrors = [];
    this.stepNetworkErrors = [];

    try {
      const pageLoadMs = await this.performAction(action);
      const finishedAt = Date.now();
      const screenshot = await this.maybeScreenshot();
      return {
        step,
        status: 'passed' as StepStatus,
        startedAt,
        finishedAt,
        screenshot,
        url: this.page.url(),
        ...(pageLoadMs !== undefined ? { pageLoadMs } : {}),
        ...(this.stepConsoleErrors.length > 0 ? { consoleErrors: [...this.stepConsoleErrors] } : {}),
        ...(this.stepNetworkErrors.length > 0 ? { networkErrors: [...this.stepNetworkErrors] } : {}),
      };
    } catch (err) {
      const finishedAt = Date.now();
      const screenshot = await this.maybeScreenshot();
      const message = err instanceof Error ? err.message : String(err);
      return {
        step,
        status: 'failed' as StepStatus,
        startedAt,
        finishedAt,
        error: message,
        screenshot,
        url: this.page.url(),
        ...(this.stepConsoleErrors.length > 0 ? { consoleErrors: [...this.stepConsoleErrors] } : {}),
        ...(this.stepNetworkErrors.length > 0 ? { networkErrors: [...this.stepNetworkErrors] } : {}),
      };
    }
  }

  async dispose(): Promise<void> {
    await this.page?.close().catch(() => {});
    await this.context?.close().catch(() => {});
    await this.browser?.close().catch(() => {});
    this.page = null;
    this.context = null;
    this.browser = null;
  }

  // Returns pageLoadMs for navigate steps, undefined for everything else.
  private async performAction(action: StepAction): Promise<number | undefined> {
    const page = this.page!;
    const timeout = this.opts.stepTimeoutMs;

    switch (action.type) {
      case 'navigate': {
        const t0 = Date.now();
        await page.goto(action.url, { waitUntil: 'domcontentloaded', timeout });
        return Date.now() - t0;
      }

      case 'click': {
        const loc = await this.resolveLocator(action.role, action.name, action.selector);
        await loc.click({ timeout });
        return undefined;
      }

      case 'fill': {
        const loc = await this.resolveLocator(action.role, action.name, action.selector);
        await loc.fill(action.value, { timeout });
        return undefined;
      }

      case 'expect_text': {
        await page.waitForFunction(
          // eslint-disable-next-line @typescript-eslint/no-explicit-any
          (text: string) => (document as any).body.innerText.includes(text),
          action.text,
          { timeout },
        );
        return undefined;
      }

      case 'expect_url': {
        const re = this.toRegex(action.pattern);
        await page.waitForURL(re, { timeout });
        return undefined;
      }

      case 'wait_for': {
        const loc = await this.resolveLocator(action.role, action.name, action.selector);
        await loc.waitFor({ state: 'visible', timeout });
        return undefined;
      }

      case 'wait_ms':
        await page.waitForTimeout(action.ms);
        return undefined;
    }
  }

  // Tries role+name first, then falls back to the DOM-snapshot CSS selector.
  // The fallback avoids long timeouts when an AI-generated accessible name
  // doesn't match the real DOM.
  private async resolveLocator(role: string, name: string, selector?: string): Promise<Locator> {
    const page = this.page!;
    const byRole = page.getByRole(role as Parameters<Page['getByRole']>[0], { name });

    // count() resolves immediately rather than waiting for elements to appear.
    const count = await byRole.count().catch(() => 0);
    if (count === 1) return byRole;
    if (count > 1) {
      // Ambiguous role match (e.g. an image and a text link with the same name);
      // a unique CSS selector is more precise when we have one.
      if (selector) {
        const bySel = page.locator(selector);
        const selCount = await bySel.count().catch(() => 0);
        if (selCount === 1) {
          logger.debug({ role, name, selector }, 'Using CSS selector (unique) over ambiguous role match');
          return bySel;
        }
        if (selCount > 1) {
          logger.debug({ role, name, selector }, 'CSS selector also ambiguous — using first()');
          return bySel.first();
        }
      }
      return byRole.first();
    }

    if (selector) {
      const bySel = page.locator(selector);
      const selCount = await bySel.count().catch(() => 0);
      if (selCount > 0) {
        logger.debug({ role, name, selector }, 'Using CSS selector fallback');
        return selCount === 1 ? bySel : bySel.first();
      }
    }

    // Nothing matched — return the role locator so the timeout error is clear.
    return byRole;
  }

  private toRegex(pattern: string): RegExp {
    // Slash-delimited input is treated as a real regex; anything else is a
    // literal substring (so metacharacters are escaped).
    const m = pattern.match(/^\/(.+)\/([gimsuy]*)$/);
    if (m) return new RegExp(m[1], m[2]);
    const escaped = pattern.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
    return new RegExp(escaped);
  }

  private async maybeScreenshot(): Promise<string | null> {
    if (!this.opts.captureScreenshots || !this.page) return null;
    try {
      const buf = await this.page.screenshot({ type: 'png', fullPage: false });
      return buf.toString('base64');
    } catch (err) {
      logger.debug({ err }, 'Screenshot failed');
      return null;
    }
  }

  private fail(step: TestPlanStep, startedAt: number, message: string): StepResult {
    return {
      step,
      status: 'failed',
      startedAt,
      finishedAt: Date.now(),
      error: message,
    };
  }
}

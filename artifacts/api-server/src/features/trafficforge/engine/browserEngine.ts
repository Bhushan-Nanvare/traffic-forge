// Browser-based load engine: drives real Chromium users through realistic
// journeys tailored to the app type (social, chat, commerce, SaaS, forum,
// generic). Each virtual user gets its own isolated browser context.
import { chromium, type Browser, type BrowserContext, type Page } from 'playwright';
import { logger } from '../../../shared/lib/logger.js';

export interface BrowserConfig {
  url: string;
  appType: string;
  userCount: number;
  durationMs: number;
  rampUpMs: number;
  loginUsername?: string;
  loginPassword?: string;
  discoveredPaths?: string[];
}

export interface BrowserRequestResult {
  userId: number;
  action: string;
  success: boolean;
  durationMs: number;
  errorType?: string;
  timestamp: number;
}

export interface BrowserLiveMetrics {
  completed: number;
  failed: number;
  avgDurationMs: number;
  activeUsers: number;
  activityBatch: Array<{
    id: number;
    name: string;
    action: string;
    type: 'info' | 'success' | 'error';
    time: string;
  }>;
  pageMetrics: Record<string, { count: number; avgMs: number; errors: number }>;
  errorsByType: Record<string, number>;
}

type PageMetrics = Record<string, { count: number; avgMs: number; errors: number }>;

let browserActivityId = 10000;

function makeActivity(userId: number, action: string, type: 'info' | 'success' | 'error') {
  return {
    id: ++browserActivityId,
    name: `Browser-${userId}`,
    action,
    type,
    time: new Date().toLocaleTimeString(),
  };
}

// A result counts as a failure exactly when it carries an errorType.
function action(
  userId: number,
  label: string,
  durationMs = 0,
  errorType?: string,
): BrowserRequestResult {
  return { userId, action: label, success: !errorType, durationMs, errorType, timestamp: Date.now() };
}

type ActionSink = ((r: BrowserRequestResult) => void) | undefined;

async function tryLogin(
  page: Page,
  baseUrl: string,
  username: string,
  password: string,
): Promise<boolean> {
  try {
    const loginSelectors = [
      'input[type="email"]',
      'input[name="email"]',
      'input[name="username"]',
      'input[placeholder*="email" i]',
      'input[placeholder*="username" i]',
    ];
    const passSelectors = ['input[type="password"]', 'input[name="password"]'];
    const submitSelectors = [
      'button[type="submit"]',
      'input[type="submit"]',
      'button:has-text("Login")',
      'button:has-text("Sign in")',
      'button:has-text("Log in")',
      'button:has-text("Continue")',
    ];

    const firstPresent = async (selectors: string[]) => {
      for (const sel of selectors) {
        const el = page.locator(sel).first();
        if ((await el.count()) > 0) return el;
      }
      return null;
    };

    const userField = await firstPresent(loginSelectors);
    if (!userField) return false;
    const passField = await firstPresent(passSelectors);
    if (!passField) return false;

    await userField.fill(username);
    await passField.fill(password);

    for (const sel of submitSelectors) {
      const btn = page.locator(sel).first();
      if ((await btn.count()) > 0) {
        await btn.click();
        await page.waitForLoadState('networkidle', { timeout: 8000 }).catch(() => {});
        return true;
      }
    }
    return false;
  } catch {
    return false;
  }
}

async function runSocialMediaJourney(
  page: Page,
  baseUrl: string,
  userId: number,
  username: string | undefined,
  password: string | undefined,
  onAction: ActionSink,
): Promise<void> {
  const start = Date.now();

  const navigate = async (path: string, label: string): Promise<number> => {
    const t0 = Date.now();
    try {
      await page.goto(`${baseUrl.replace(/\/$/, '')}${path}`, {
        waitUntil: 'domcontentloaded',
        timeout: 15000,
      });
      const ms = Date.now() - t0;
      onAction?.(action(userId, `${label} (${ms}ms)`, ms));
      return ms;
    } catch {
      const ms = Date.now() - t0;
      onAction?.(action(userId, `${label} — failed`, ms, 'navigation'));
      return ms;
    }
  };

  await navigate('/', 'Opened homepage');

  if (username && password && (await tryLogin(page, baseUrl, username, password))) {
    onAction?.(action(userId, 'Logged in successfully'));
  }

  // @ts-ignore window is a page-context global, not a Node one
  await page.evaluate(() => (window as any).scrollBy(0, 600));
  await page.waitForTimeout(500);
  onAction?.(action(userId, 'Scrolled feed'));

  const postLinks = page
    .locator('a[href*="/post"], a[href*="/p/"], a[href*="/status/"], article a, [data-testid*="post"] a')
    .first();
  if ((await postLinks.count()) > 0) {
    const t0 = Date.now();
    await postLinks.click().catch(() => {});
    await page.waitForLoadState('domcontentloaded', { timeout: 8000 }).catch(() => {});
    const ms = Date.now() - t0;
    onAction?.(action(userId, `Opened post (${ms}ms)`, ms));
  }

  const likeBtn = page
    .locator('[aria-label*="like" i], [data-testid*="like"], button:has-text("Like"), button:has-text("♥")')
    .first();
  if ((await likeBtn.count()) > 0) {
    await likeBtn.click().catch(() => {});
    onAction?.(action(userId, 'Liked a post'));
    await page.waitForTimeout(300);
  }

  const commentBox = page
    .locator('textarea[placeholder*="comment" i], input[placeholder*="comment" i], [contenteditable][data-testid*="comment"]')
    .first();
  if ((await commentBox.count()) > 0 && username) {
    await commentBox.click().catch(() => {});
    await commentBox.type('Great content! 🔥', { delay: 40 });
    onAction?.(action(userId, 'Typed comment'));
    const sendBtn = page.locator('button:has-text("Post"), button[type="submit"]').first();
    if ((await sendBtn.count()) > 0) {
      await sendBtn.click().catch(() => {});
      onAction?.(action(userId, 'Posted comment'));
    }
  }

  await page
    .goBack({ waitUntil: 'domcontentloaded', timeout: 8000 })
    .catch(() => page.goto(baseUrl, { waitUntil: 'domcontentloaded', timeout: 10000 }).catch(() => {}));
  onAction?.(action(userId, `Journey complete (${Date.now() - start}ms total)`, Date.now() - start));
}

async function runChatAppJourney(
  page: Page,
  baseUrl: string,
  userId: number,
  username: string | undefined,
  password: string | undefined,
  onAction: ActionSink,
): Promise<void> {
  const start = Date.now();

  try {
    await page.goto(baseUrl, { waitUntil: 'domcontentloaded', timeout: 15000 });
    onAction?.(action(userId, `Opened chat app (${Date.now() - start}ms)`, Date.now() - start));
  } catch {
    onAction?.(action(userId, 'Failed to load app', 0, 'navigation'));
    return;
  }

  if (username && password && (await tryLogin(page, baseUrl, username, password))) {
    onAction?.(action(userId, 'Logged in'));
  }

  await page.waitForTimeout(1000);

  const chatItems = page
    .locator('[data-testid*="conversation"], [class*="conversation"], [class*="chat-item"], li[class*="contact"]')
    .first();
  if ((await chatItems.count()) > 0) {
    await chatItems.click().catch(() => {});
    onAction?.(action(userId, 'Opened conversation'));
    await page.waitForTimeout(500);
  }

  const messageSelectors = [
    'textarea[placeholder*="message" i]',
    'input[placeholder*="message" i]',
    'div[contenteditable][role="textbox"]',
    '[data-testid*="message-input"]',
    'textarea[placeholder*="type" i]',
    'input[placeholder*="type" i]',
  ];

  for (const sel of messageSelectors) {
    const el = page.locator(sel).first();
    if ((await el.count()) === 0) continue;

    await el.click().catch(() => {});
    const msgs = ['Hey there! 👋', 'How are you doing?', 'Testing the chat feature!'];
    const msg = msgs[userId % msgs.length];
    await el.type(msg, { delay: 50 });
    onAction?.(action(userId, `Typed: "${msg}"`));

    const sendBtn = page
      .locator('button[type="submit"], button[aria-label*="send" i], button:has-text("Send")')
      .first();
    if ((await sendBtn.count()) > 0) {
      const t0 = Date.now();
      await sendBtn.click().catch(() => {});
      await page.waitForTimeout(800);
      onAction?.(action(userId, `Message sent (${Date.now() - t0}ms)`, Date.now() - t0));
    } else {
      await el.press('Enter');
      onAction?.(action(userId, 'Message sent via Enter'));
    }
    break;
  }

  onAction?.(action(userId, `Chat journey complete (${Date.now() - start}ms)`, Date.now() - start));
}

async function runEcommerceJourney(
  page: Page,
  baseUrl: string,
  userId: number,
  _username: string | undefined,
  _password: string | undefined,
  onAction: ActionSink,
): Promise<void> {
  const start = Date.now();

  try {
    await page.goto(baseUrl, { waitUntil: 'domcontentloaded', timeout: 15000 });
    onAction?.(action(userId, `Loaded homepage (${Date.now() - start}ms)`, Date.now() - start));
  } catch {
    onAction?.(action(userId, 'Failed to load store', 0, 'navigation'));
    return;
  }

  // @ts-ignore window is a page-context global, not a Node one
  await page.evaluate(() => (window as any).scrollBy(0, 400));
  onAction?.(action(userId, 'Browsing products'));

  const productLinks = page
    .locator('a[href*="/product"], a[href*="/item"], a[href*="/p/"], [class*="product-card"] a, [class*="product-item"] a')
    .first();
  if ((await productLinks.count()) > 0) {
    const t0 = Date.now();
    await productLinks.click().catch(() => {});
    await page.waitForLoadState('domcontentloaded', { timeout: 10000 }).catch(() => {});
    onAction?.(action(userId, `Opened product page (${Date.now() - t0}ms)`, Date.now() - t0));
  }

  const addToCart = page
    .locator('button:has-text("Add to Cart"), button:has-text("Add to Bag"), button:has-text("Buy Now"), [data-testid*="add-to-cart"]')
    .first();
  if ((await addToCart.count()) > 0) {
    const t0 = Date.now();
    await addToCart.click().catch(() => {});
    await page.waitForTimeout(600);
    onAction?.(action(userId, `Added to cart (${Date.now() - t0}ms)`, Date.now() - t0));
  }

  const cartLink = page
    .locator('a[href*="/cart"], a[href*="/basket"], [aria-label*="cart" i], [data-testid*="cart"]')
    .first();
  if ((await cartLink.count()) > 0) {
    const t0 = Date.now();
    await cartLink.click().catch(() => {});
    await page.waitForLoadState('domcontentloaded', { timeout: 8000 }).catch(() => {});
    onAction?.(action(userId, `Viewed cart (${Date.now() - t0}ms)`, Date.now() - t0));
  }

  onAction?.(action(userId, `Shopping journey done (${Date.now() - start}ms)`, Date.now() - start));
}

async function runSaaSJourney(
  page: Page,
  baseUrl: string,
  userId: number,
  username: string | undefined,
  password: string | undefined,
  onAction: ActionSink,
): Promise<void> {
  const start = Date.now();

  try {
    await page.goto(baseUrl, { waitUntil: 'domcontentloaded', timeout: 15000 });
    onAction?.(action(userId, `Opened app (${Date.now() - start}ms)`, Date.now() - start));
  } catch {
    onAction?.(action(userId, 'Failed to load SaaS app', 0, 'navigation'));
    return;
  }

  if (username && password && (await tryLogin(page, baseUrl, username, password))) {
    onAction?.(action(userId, 'Logged in to dashboard'));
  }

  await page.waitForTimeout(1000);

  const navLinks = (await page.locator('nav a, aside a, [role="navigation"] a').all()).slice(0, 4);
  for (const link of navLinks) {
    try {
      const href = await link.getAttribute('href');
      if (!href || href === '#' || href.startsWith('http')) continue;
      const t0 = Date.now();
      await link.click();
      await page.waitForLoadState('domcontentloaded', { timeout: 8000 }).catch(() => {});
      onAction?.(action(userId, `Navigated to ${href} (${Date.now() - t0}ms)`, Date.now() - t0));
      await page.waitForTimeout(400);
    } catch {
      /* link vanished mid-navigation */
    }
  }

  const buttons = (await page.locator('main button, [role="main"] button').all()).slice(0, 3);
  for (const btn of buttons) {
    try {
      const text = await btn.textContent();
      if (!text) continue;
      await btn.click().catch(() => {});
      onAction?.(action(userId, `Clicked "${text.trim().slice(0, 30)}"`));
      await page.waitForTimeout(300);
    } catch {
      /* button detached */
    }
  }

  onAction?.(action(userId, `SaaS journey done (${Date.now() - start}ms)`, Date.now() - start));
}

async function runForumJourney(
  page: Page,
  baseUrl: string,
  userId: number,
  username: string | undefined,
  password: string | undefined,
  onAction: ActionSink,
): Promise<void> {
  const start = Date.now();

  try {
    await page.goto(baseUrl, { waitUntil: 'domcontentloaded', timeout: 15000 });
    onAction?.(action(userId, `Opened forum (${Date.now() - start}ms)`, Date.now() - start));
  } catch {
    onAction?.(action(userId, 'Failed to load forum', 0, 'navigation'));
    return;
  }

  const threadLinks = page
    .locator('a[href*="/thread"], a[href*="/topic"], a[href*="/t/"], [class*="thread"] a, [class*="topic"] a')
    .first();
  if ((await threadLinks.count()) > 0) {
    const t0 = Date.now();
    await threadLinks.click().catch(() => {});
    await page.waitForLoadState('domcontentloaded', { timeout: 10000 }).catch(() => {});
    onAction?.(action(userId, `Opened thread (${Date.now() - t0}ms)`, Date.now() - t0));
    // @ts-ignore window is a page-context global, not a Node one
    await page.evaluate(() => (window as any).scrollBy(0, (window as any).innerHeight));
  }

  if (username && password) {
    const replyBox = page
      .locator('textarea[name*="reply"], textarea[placeholder*="reply" i], textarea[placeholder*="post" i]')
      .first();
    if ((await replyBox.count()) > 0) {
      await replyBox.fill('Interesting thread! Thanks for sharing.');
      onAction?.(action(userId, 'Drafted reply'));
    }
  }

  onAction?.(action(userId, `Forum journey done (${Date.now() - start}ms)`, Date.now() - start));
}

async function runGenericJourney(
  page: Page,
  baseUrl: string,
  userId: number,
  discoveredPaths: string[],
  onAction: ActionSink,
): Promise<void> {
  const paths = discoveredPaths.length > 0 ? discoveredPaths.slice(0, 5) : ['/'];

  for (const path of paths) {
    const t0 = Date.now();
    try {
      await page.goto(`${baseUrl.replace(/\/$/, '')}${path}`, {
        waitUntil: 'domcontentloaded',
        timeout: 15000,
      });
      onAction?.(action(userId, `${path} → 200 (${Date.now() - t0}ms)`, Date.now() - t0));
    } catch {
      onAction?.(action(userId, `${path} → failed`, Date.now() - t0, 'navigation'));
    }
    await page.waitForTimeout(300);
    // @ts-ignore window is a page-context global, not a Node one
    await page.evaluate(() => (window as any).scrollBy(0, 400));
  }
}

async function runUserJourney(
  browser: Browser,
  config: BrowserConfig,
  userId: number,
  onAction: (r: BrowserRequestResult) => void,
): Promise<void> {
  let context: BrowserContext | null = null;
  let page: Page | null = null;

  try {
    context = await browser.newContext({
      userAgent:
        'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0.0.0 Safari/537.36',
      viewport: { width: 1280, height: 720 },
      ignoreHTTPSErrors: true,
    });
    page = await context.newPage();

    const { url, loginUsername: user, loginPassword: pass } = config;
    const appType = (config.appType ?? '').toLowerCase().replace(/[\s-]/g, '');

    if (appType.includes('social') || appType.includes('media')) {
      await runSocialMediaJourney(page, url, userId, user, pass, onAction);
    } else if (appType.includes('chat')) {
      await runChatAppJourney(page, url, userId, user, pass, onAction);
    } else if (appType.includes('ecommerce') || appType.includes('commerce') || appType.includes('shop')) {
      await runEcommerceJourney(page, url, userId, user, pass, onAction);
    } else if (appType.includes('saas')) {
      await runSaaSJourney(page, url, userId, user, pass, onAction);
    } else if (appType.includes('forum')) {
      await runForumJourney(page, url, userId, user, pass, onAction);
    } else {
      await runGenericJourney(page, url, userId, config.discoveredPaths ?? [], onAction);
    }
  } catch (err) {
    logger.error({ err, userId }, 'Browser user journey error');
    onAction(action(userId, 'Journey failed (browser crash)', 0, 'browser_error'));
  } finally {
    await page?.close().catch(() => {});
    await context?.close().catch(() => {});
  }
}

// Group results by the page/step label embedded in each action string.
function summarize(results: BrowserRequestResult[]) {
  const completed = results.filter((r) => r.success).length;
  const times = results
    .filter((r) => r.success)
    .map((r) => r.durationMs)
    .filter((t) => t > 0);

  const pageMetrics: PageMetrics = {};
  for (const r of results) {
    const key = r.action.split(' → ')[0]?.split(' (')[0] ?? r.action;
    const pm = (pageMetrics[key] ??= { count: 0, avgMs: 0, errors: 0 });
    pm.count++;
    if (!r.success) pm.errors++;
  }

  const errorsByType: Record<string, number> = {};
  for (const r of results) {
    if (r.success) continue;
    const k = r.errorType ?? 'unknown';
    errorsByType[k] = (errorsByType[k] ?? 0) + 1;
  }

  return {
    completed,
    failed: results.length - completed,
    avgDurationMs: times.length === 0 ? 0 : Math.round(times.reduce((a, b) => a + b, 0) / times.length),
    times,
    pageMetrics,
    errorsByType,
  };
}

export async function runBrowserLoadTest(
  runId: string,
  config: BrowserConfig,
  abortController: AbortController,
  onMetrics: (metrics: BrowserLiveMetrics) => void,
): Promise<{
  completed: number;
  failed: number;
  avgDurationMs: number;
  p50Ms: number;
  p95Ms: number;
  p99Ms: number;
  pageMetrics: Record<string, { count: number; avgMs: number; errors: number }>;
  errorsByType: Record<string, number>;
}> {
  const allResults: BrowserRequestResult[] = [];
  const recentBatch: BrowserRequestResult[] = [];
  let activeUsers = 0;

  let browser: Browser | null = null;
  try {
    browser = await chromium.launch({
      headless: true,
      args: ['--no-sandbox', '--disable-setuid-sandbox', '--disable-dev-shm-usage', '--disable-gpu'],
    });
  } catch (err) {
    logger.error({ err }, 'Failed to launch browser');
    throw new Error('Browser launch failed. Chromium may not be available.');
  }

  const startTime = Date.now();
  const rampDelay = config.rampUpMs / Math.max(1, config.userCount);

  const onAction = (r: BrowserRequestResult) => {
    allResults.push(r);
    recentBatch.push(r);
  };

  const metricsLoop = setInterval(() => {
    if (abortController.signal.aborted) return;
    const batch = recentBatch.splice(0);
    const s = summarize(allResults);
    onMetrics({
      completed: s.completed,
      failed: s.failed,
      avgDurationMs: s.avgDurationMs,
      activeUsers,
      activityBatch: batch.map((r) => makeActivity(r.userId, r.action, r.success ? 'success' : 'error')),
      pageMetrics: s.pageMetrics,
      errorsByType: s.errorsByType,
    });
  }, 500);

  const userPromises: Promise<void>[] = [];
  for (let i = 0; i < config.userCount; i++) {
    if (abortController.signal.aborted) break;

    const userId = i + 1;
    activeUsers++;
    userPromises.push(
      (async () => {
        const deadline = startTime + config.durationMs;
        while (Date.now() < deadline && !abortController.signal.aborted) {
          await runUserJourney(browser!, config, userId, onAction);
          if (Date.now() < deadline && !abortController.signal.aborted) {
            await new Promise((r) => setTimeout(r, 1000));
          }
        }
        activeUsers--;
      })(),
    );

    if (i < config.userCount - 1) {
      await new Promise((r) => setTimeout(r, rampDelay));
    }
  }

  await Promise.allSettled(userPromises);
  clearInterval(metricsLoop);
  await browser.close().catch(() => {});

  const s = summarize(allResults);
  const sorted = [...s.times].sort((a, b) => a - b);
  const pick = (q: number) =>
    sorted.length === 0 ? 0 : (sorted[Math.floor(sorted.length * q)] ?? sorted[sorted.length - 1]!);

  return {
    completed: s.completed,
    failed: s.failed,
    avgDurationMs: s.avgDurationMs,
    p50Ms: pick(0.5),
    p95Ms: pick(0.95),
    p99Ms: pick(0.99),
    pageMetrics: s.pageMetrics,
    errorsByType: s.errorsByType,
  };
}

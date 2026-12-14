import fs from "node:fs";
import { createRequire } from "node:module";
import { chromium as vanillaChromium, type BrowserContext, type Page } from "playwright";
import { addExtra } from "playwright-extra";
import StealthPlugin from "puppeteer-extra-plugin-stealth";
import { config } from "./config.js";
import { SerialQueue } from "./queue.js";

const IG_ORIGIN = "https://www.instagram.com";
// Public app id of Instagram's own web client; its private web API refuses requests without it.
const IG_WEB_APP_ID = "936619743392459";
const IG_ASBD_ID = "129477";

// The stealth evasions ship without typings; load the two we configure through require.
const require = createRequire(import.meta.url);
const UserAgentOverride = require("puppeteer-extra-plugin-stealth/evasions/user-agent-override");
const NavigatorLanguages = require("puppeteer-extra-plugin-stealth/evasions/navigator.languages");

// Stealth defaults to en-US for navigator.languages and Accept-Language, which would contradict
// the browser locale/timezone we set (a cheap bot signal): align both with BROWSER_LOCALE.
const languages = [config.locale, config.locale.split("-")[0]].filter((v, i, a) => a.indexOf(v) === i);
const stealth = StealthPlugin();
stealth.enabledEvasions.delete("user-agent-override");
stealth.enabledEvasions.delete("navigator.languages");

const chromium = addExtra(vanillaChromium);
chromium.use(stealth);
chromium.use(UserAgentOverride({ locale: languages.join(",") }));
chromium.use(NavigatorLanguages({ languages }));

export class InstagramError extends Error {
  constructor(
    message: string,
    readonly status?: number,
  ) {
    super(message);
  }
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function parseProxy(raw: string): { server: string; username?: string; password?: string } {
  const url = new URL(raw);
  const server = `${url.protocol}//${url.host}`;
  return {
    server,
    ...(url.username ? { username: decodeURIComponent(url.username) } : {}),
    ...(url.password ? { password: decodeURIComponent(url.password) } : {}),
  };
}

/**
 * Owns the single stealth Chromium instance. Every Instagram call goes through `run`, which
 * serializes them (one page, one session), paces them, bounds the queue and times them out.
 */
class InstagramBrowser {
  private context: BrowserContext | null = null;
  private page: Page | null = null;
  private launching: Promise<BrowserContext> | null = null;
  private lastRequestAt = 0;
  private idleTimer: NodeJS.Timeout | null = null;
  // On timeout the browser is closed: that makes the stuck operation fail fast and frees the queue.
  private readonly queue = new SerialQueue(config.maxQueuedOperations, config.operationTimeoutMs, () => this.close());

  run<T>(label: string, fn: (session: InstagramSession) => Promise<T>, timeoutMs?: number): Promise<T> {
    const job = async () => {
      this.clearIdleTimer();
      try {
        const page = await this.getPage();
        return await fn(new InstagramSession(this, page));
      } finally {
        this.armIdleTimer();
      }
    };
    return this.queue.push(label, job, timeoutMs);
  }

  get queuedOperations(): number {
    return this.queue.size;
  }

  async pace(): Promise<void> {
    const gap = config.requestDelayMs + Math.random() * config.requestJitterMs;
    const wait = this.lastRequestAt + gap - Date.now();
    if (wait > 0) await sleep(wait);
    this.lastRequestAt = Date.now();
  }

  async close(): Promise<void> {
    this.clearIdleTimer();
    const context = this.context;
    this.context = null;
    this.page = null;
    if (context) await context.close().catch(() => undefined);
  }

  private clearIdleTimer(): void {
    if (this.idleTimer) clearTimeout(this.idleTimer);
    this.idleTimer = null;
  }

  private armIdleTimer(): void {
    if (config.browserIdleCloseMs <= 0) return;
    this.clearIdleTimer();
    this.idleTimer = setTimeout(() => {
      console.error("[browser] idle, closing Chromium");
      void this.close();
    }, config.browserIdleCloseMs);
    this.idleTimer.unref();
  }

  private async getContext(): Promise<BrowserContext> {
    if (this.context) return this.context;
    if (!this.launching) {
      this.launching = this.launch().finally(() => {
        this.launching = null;
      });
    }
    return this.launching;
  }

  private async launch(): Promise<BrowserContext> {
    fs.mkdirSync(config.profileDir, { recursive: true });
    // A crashed Chromium leaves its profile lock behind, which makes the next launch fail.
    for (const lock of ["SingletonLock", "SingletonSocket", "SingletonCookie"]) {
      fs.rmSync(`${config.profileDir}/${lock}`, { force: true });
    }
    console.error(`[browser] launching Chromium (headless=${config.headless})`);
    const context = await chromium.launchPersistentContext(config.profileDir, {
      headless: config.headless,
      // The full Chromium build in "new headless" mode is much harder to fingerprint than the
      // stripped headless shell Playwright uses by default.
      channel: config.browserExecutablePath ? undefined : "chromium",
      executablePath: config.browserExecutablePath,
      locale: config.locale,
      timezoneId: config.timezone,
      viewport: { width: 1366, height: 900 },
      proxy: config.browserProxy ? parseProxy(config.browserProxy) : undefined,
      args: [
        "--disable-blink-features=AutomationControlled",
        // Containers get a 64 MB /dev/shm by default, too small for Chromium.
        "--disable-dev-shm-usage",
        "--no-sandbox",
        "--disable-gpu",
      ],
    });
    context.setDefaultTimeout(30_000);
    // We read data through the JSON API, so the page never needs images, video or fonts.
    await context.route("**/*", (route) => {
      const type = route.request().resourceType();
      return type === "image" || type === "media" || type === "font" ? route.abort() : route.continue();
    });
    context.on("close", () => {
      if (this.context === context) {
        this.context = null;
        this.page = null;
      }
    });

    if (config.igSessionId) {
      const cookies = await context.cookies(IG_ORIGIN);
      const current = cookies.find((c) => c.name === "sessionid")?.value;
      if (current !== config.igSessionId) {
        await context.addCookies([
          {
            name: "sessionid",
            value: config.igSessionId,
            domain: ".instagram.com",
            path: "/",
            httpOnly: true,
            secure: true,
            sameSite: "Lax",
            expires: Math.floor(Date.now() / 1000) + 365 * 24 * 3600,
          },
        ]);
      }
    }

    this.context = context;
    return context;
  }

  private async getPage(): Promise<Page> {
    const context = await this.getContext();
    if (!this.page || this.page.isClosed()) {
      // Always a new page: the tab Chromium opens at launch exists before the stealth plugin
      // hooks in, so it keeps the "HeadlessChrome" user agent (confirmed by testing).
      const stale = context.pages();
      this.page = await context.newPage();
      await Promise.all(stale.map((p) => p.close().catch(() => undefined)));
    }
    const page = this.page;
    if (!page.url().startsWith(IG_ORIGIN)) {
      await this.pace();
      await page.goto(`${IG_ORIGIN}/`, { waitUntil: "domcontentloaded" });
      await dismissCookieBanner(page);
    }
    if (!(await this.hasSession()) && config.igUsername && config.igPassword) {
      await this.login(page);
    }
    return page;
  }

  async hasSession(): Promise<boolean> {
    if (!this.context) return false;
    const cookies = await this.context.cookies(IG_ORIGIN);
    return cookies.some((c) => c.name === "sessionid" && c.value);
  }

  get requestContext() {
    if (!this.context) throw new Error("browser is not running");
    return this.context.request;
  }

  private async login(page: Page): Promise<void> {
    console.error("[browser] no Instagram session, logging in with IG_USERNAME/IG_PASSWORD");
    await this.pace();
    await page.goto(`${IG_ORIGIN}/accounts/login/`, { waitUntil: "domcontentloaded" });
    await dismissCookieBanner(page);

    const user = page.locator('input[name="username"], input[name="email"], input[autocomplete="username"]').first();
    const pass = page.locator('input[name="password"], input[name="pass"], input[type="password"]').first();
    await user.waitFor({ state: "visible", timeout: 20_000 });
    await user.click();
    await user.pressSequentially(config.igUsername!, { delay: 60 + Math.random() * 60 });
    await sleep(400 + Math.random() * 600);
    await pass.click();
    await pass.pressSequentially(config.igPassword!, { delay: 60 + Math.random() * 60 });
    await sleep(300 + Math.random() * 500);
    await pass.press("Enter");

    const deadline = Date.now() + 30_000;
    while (Date.now() < deadline) {
      if (await this.hasSession()) {
        console.error("[browser] logged in");
        // "Save your login info?" and similar interstitials: just go back to the home page.
        await page.goto(`${IG_ORIGIN}/`, { waitUntil: "domcontentloaded" }).catch(() => undefined);
        return;
      }
      const url = page.url();
      if (/challenge|two_factor|checkpoint|suspended/.test(url)) {
        throw new InstagramError(
          `Instagram asked for a verification step (${new URL(url).pathname}). Log in once by hand ` +
            "and pass the session cookie in IG_SESSION_ID instead.",
        );
      }
      await sleep(1000);
    }
    throw new InstagramError("Login did not complete within 30 s (wrong credentials or a blocked login).");
  }
}

async function dismissCookieBanner(page: Page): Promise<void> {
  const button = page
    .getByRole("button", {
      name: /^(allow all cookies|accept all|permitir todas las cookies|aceptar todo|permitir cookies esenciales y opcionales|allow essential and optional cookies)$/i,
    })
    .first();
  try {
    await button.click({ timeout: 3000 });
  } catch {
    // no banner
  }
}

export interface ApiResponse {
  status: number;
  body: unknown;
}

/** What a tool handler gets inside `run`: API calls bound to the live page. */
export class InstagramSession {
  constructor(
    private readonly browser: InstagramBrowser,
    readonly page: Page,
  ) {}

  hasSession(): Promise<boolean> {
    return this.browser.hasSession();
  }

  /** Calls Instagram's private web API from inside the page, with the page's own cookies. */
  async api(pathWithQuery: string, init: { method?: "GET" | "POST"; form?: Record<string, string> } = {}): Promise<any> {
    await this.browser.pace();
    const result = await this.page.evaluate(
      async ({ url, method, form, appId, asbdId }) => {
        const csrf = document.cookie.match(/(?:^|;\s*)csrftoken=([^;]+)/)?.[1] ?? "";
        const headers: Record<string, string> = {
          "X-IG-App-ID": appId,
          "X-ASBD-ID": asbdId,
          "X-Requested-With": "XMLHttpRequest",
          "X-CSRFToken": csrf,
          Accept: "*/*",
        };
        const claim = sessionStorage.getItem("www-claim-v2");
        if (claim) headers["X-IG-WWW-Claim"] = claim;
        let body: string | undefined;
        if (form) {
          headers["Content-Type"] = "application/x-www-form-urlencoded";
          body = new URLSearchParams(form).toString();
        }
        const res = await fetch(url, { method, headers, body, credentials: "include" });
        return { status: res.status, text: await res.text(), finalUrl: res.url };
      },
      { url: pathWithQuery, method: init.method ?? "GET", form: init.form, appId: IG_WEB_APP_ID, asbdId: IG_ASBD_ID },
    );

    let body: any;
    try {
      body = JSON.parse(result.text);
    } catch {
      body = undefined;
    }

    if (result.status === 429) {
      throw new InstagramError("Instagram is rate limiting this account/IP (HTTP 429). Wait a while before retrying.", 429);
    }
    if (body?.message === "checkpoint_required" || body?.message === "challenge_required") {
      throw new InstagramError("Instagram wants a security check on this account: open it in a normal browser and confirm it.", result.status);
    }
    if (body?.require_login || result.status === 401 || /accounts\/login/.test(result.finalUrl)) {
      throw new InstagramError(
        "Instagram requires a logged-in session for this. Set IG_SESSION_ID (or IG_USERNAME/IG_PASSWORD).",
        result.status,
      );
    }
    if (result.status === 404) throw new InstagramError("Not found on Instagram (wrong username/post or no access).", 404);
    if (result.status >= 400 || body === undefined) {
      const detail = body?.message ?? result.text.slice(0, 200);
      throw new InstagramError(`Instagram API error ${result.status}: ${detail}`, result.status);
    }
    if (body?.status === "fail") throw new InstagramError(`Instagram API error: ${body.message ?? "unknown"}`, result.status);
    return body;
  }

  /** Downloads a CDN URL with the browser's network stack (same UA, proxy and cookies). */
  async download(url: string): Promise<{ data: Buffer; contentType: string }> {
    await this.browser.pace();
    const res = await this.browser.requestContext.get(url, {
      timeout: 120_000,
      headers: { Referer: `${IG_ORIGIN}/` },
    });
    try {
      if (!res.ok()) throw new InstagramError(`Media download failed: HTTP ${res.status()}`, res.status());
      const length = Number(res.headers()["content-length"] ?? 0);
      if (length > config.maxDownloadBytes) {
        throw new InstagramError(`Media is ${Math.round(length / 1048576)} MB, above MAX_DOWNLOAD_MB.`);
      }
      const data = await res.body();
      if (data.length > config.maxDownloadBytes) throw new InstagramError("Media is above MAX_DOWNLOAD_MB.");
      return { data, contentType: res.headers()["content-type"] ?? "application/octet-stream" };
    } finally {
      await res.dispose();
    }
  }
}

export const instagramBrowser = new InstagramBrowser();

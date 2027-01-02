import { createHash } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { createRequire } from "node:module";
import { chromium as vanillaChromium, type BrowserContext, type Page } from "playwright";
import { addExtra } from "playwright-extra";
import StealthPlugin from "puppeteer-extra-plugin-stealth";
import { config } from "./config.js";
import { SerialQueue } from "./queue.js";
import type { QueryDef } from "./queries.js";

const IG_ORIGIN = "https://www.instagram.com";
// Headers of the web client's GraphQL requests that we replay with our own queries.
const REPLAYED_HEADERS = ["x-asbd-id", "x-bloks-version-id", "x-csrftoken", "x-fb-lsd", "x-ig-app-id"];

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
    // Worth one retry after reloading the page (stale session tokens).
    readonly retryable = false,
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

// Every tool call without a session would type the password again, which gets accounts locked.
export const LOGIN_COOLDOWN_MS = 30 * 60_000;

/** Minutes left before another password login is allowed (0 = allowed now). */
export function loginWaitMinutes(lastAttemptAt: number, now = Date.now()): number {
  return Math.max(0, Math.ceil((lastAttemptAt + LOGIN_COOLDOWN_MS - now) / 60_000));
}

/** One line of page text without the given secrets, safe to log and return. */
export function redact(text: string, secrets: Array<string | undefined>): string {
  let out = text;
  for (const secret of secrets) {
    if (!secret) continue;
    const escaped = secret.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
    out = out.replace(new RegExp(escaped, "gi"), "[redacted]");
  }
  return out.replace(/\s+/g, " ").trim();
}

/** What Instagram is showing after a failed login: path, visible text and a screenshot on disk. */
async function describeLoginFailure(page: Page): Promise<string> {
  const shot = path.join(config.dataDir, "login-failure.png");
  try {
    // Blank the form first so neither the username nor the password length ends up in the image.
    await page.$$eval("input", (inputs) => inputs.forEach((input) => (input.value = "")));
    const text = await page.locator("body").innerText({ timeout: 5000 });
    const saved = await page.screenshot({ path: shot, timeout: 10_000 }).then(
      () => `, screenshot in ${shot}`,
      () => "",
    );
    const shown = redact(text, [config.igUsername, config.igPassword]).slice(0, 600);
    return ` Instagram shows (${new URL(page.url()).pathname}${saved}): ${shown}`;
  } catch {
    return "";
  }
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
  private lastLoginAt = 0;
  // Form fields and headers of the last GraphQL request the page made (session tokens such as
  // fb_dtsg and lsd), and the doc_id/variables it used per query name.
  gqlTemplate: { form: string; headers: Record<string, string> } | null = null;
  readonly learnedQueries = new Map<string, { docId: string; variables: Record<string, unknown> }>();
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

    // IG_SESSION_ID is applied only when its value changed since it was last applied, so a
    // session set later with `ig_set_session` (kept in the profile) survives browser relaunches
    // and restarts until the operator deliberately changes the variable. Only a hash is stored.
    if (config.igSessionId) {
      const marker = path.join(config.dataDir, "applied-session-env.sha256");
      const hash = createHash("sha256").update(config.igSessionId).digest("hex");
      const applied = fs.existsSync(marker) ? fs.readFileSync(marker, "utf8").trim() : "";
      if (applied !== hash) {
        await replaceSessionCookie(context, config.igSessionId);
        fs.writeFileSync(marker, `${hash}\n`, { mode: 0o600 });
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
      this.page.on("request", (req) => this.learnFromRequest(req.method(), req.url(), req.postData(), req.headers()));
      await Promise.all(stale.map((p) => p.close().catch(() => undefined)));
    }
    const page = this.page;
    if (!page.url().startsWith(IG_ORIGIN)) {
      await this.pace();
      this.gqlTemplate = null;
      await page.goto(`${IG_ORIGIN}/`, { waitUntil: "domcontentloaded" });
      await dismissCookieBanner(page);
    }
    if (!(await this.hasSession()) && config.igUsername && config.igPassword) {
      await this.login(page);
    }
    // Our queries reuse the session tokens of the page's own GraphQL traffic.
    const deadline = Date.now() + 20_000;
    while (!this.gqlTemplate && Date.now() < deadline) await sleep(250);
    if (!this.gqlTemplate) {
      throw new InstagramError(
        (await this.hasSession())
          ? "Instagram's page did not load its GraphQL client (blocked or changed page)."
          : "Instagram requires a logged-in session. Set IG_SESSION_ID (or IG_USERNAME/IG_PASSWORD).",
      );
    }
    return page;
  }

  /**
   * Switches the browser to another Instagram account/session: replaces the cookies, reloads
   * instagram.com to get that session's tokens. Runs in the queue like any other operation.
   */
  setSession(sessionId: string): Promise<{ previous: string | undefined }> {
    return this.queue.push("set session", async () => {
      this.clearIdleTimer();
      try {
        // getContext, not getPage: getPage would try a password login on the old state first.
        const context = await this.getContext();
        const previous = (await context.cookies(IG_ORIGIN)).find((c) => c.name === "sessionid")?.value;
        await replaceSessionCookie(context, sessionId);
        if (!this.page || this.page.isClosed()) await this.getPage();
        else await this.refreshTokens();
        return { previous };
      } finally {
        this.armIdleTimer();
      }
    });
  }

  /**
   * Closes the browser inside the queue. Chromium writes cookies to disk lazily; closing flushes
   * them, so a session just set survives an abrupt restart. The next call relaunches it.
   */
  flush(): Promise<void> {
    return this.queue.push("flush", () => this.close());
  }

  /** Reloads instagram.com so the page issues fresh session tokens (fb_dtsg/lsd expire). */
  async refreshTokens(): Promise<void> {
    if (!this.page) return;
    this.gqlTemplate = null;
    await this.pace();
    await this.page.goto(`${IG_ORIGIN}/`, { waitUntil: "domcontentloaded" });
    const deadline = Date.now() + 20_000;
    while (!this.gqlTemplate && Date.now() < deadline) await sleep(250);
  }

  private learnFromRequest(method: string, url: string, body: string | null, headers: Record<string, string>): void {
    if (method !== "POST" || !body || !/^https:\/\/www\.instagram\.com\/(api\/graphql|graphql\/query)/.test(url)) return;
    const form = new URLSearchParams(body);
    if (!form.get("fb_dtsg")) return;
    const replayed: Record<string, string> = {};
    for (const key of REPLAYED_HEADERS) if (headers[key]) replayed[key] = headers[key];
    this.gqlTemplate = { form: body, headers: replayed };
    const name = headers["x-fb-friendly-name"] ?? form.get("fb_api_req_friendly_name");
    const docId = form.get("doc_id");
    if (name && docId) {
      try {
        this.learnedQueries.set(name, { docId, variables: JSON.parse(form.get("variables") ?? "{}") });
      } catch {
        // unparsable variables: keep the fallback
      }
    }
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
    const wait = loginWaitMinutes(this.lastLoginAt);
    if (wait > 0) {
      throw new InstagramError(
        `No Instagram session. The last password login was less than 30 minutes ago: next try in ${wait} min, ` +
          "or pass a session with ig_set_session.",
      );
    }
    this.lastLoginAt = Date.now();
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
        throw await this.loginError(
          page,
          "Instagram asked for a verification step. Log in once by hand and pass the session cookie " +
            "in IG_SESSION_ID instead.",
        );
      }
      await sleep(1000);
    }
    throw await this.loginError(page, "Login did not complete within 30 s (wrong credentials or a blocked login).");
  }

  private async loginError(page: Page, reason: string): Promise<InstagramError> {
    const message = reason + (await describeLoginFailure(page));
    console.error(`[browser] ${message}`);
    return new InstagramError(message);
  }
}

/**
 * Accepts the value of the `sessionid` cookie as copied from a browser, with or without the
 * `sessionid=` prefix and trailing `;`, URL-encoded (as browsers store it) or not.
 */
export function normalizeSessionId(input: string): string {
  let value = input.trim().replace(/;+$/, "").trim();
  value = value.replace(/^sessionid\s*=\s*/i, "");
  if (value.includes(":")) value = encodeURIComponent(value);
  if (!/^\d+%3A[A-Za-z0-9_-]+%3A\d+%3A[A-Za-z0-9_-]+$/.test(value)) {
    throw new InstagramError(
      'That does not look like an Instagram "sessionid" cookie (expected something like 123456%3AAbC...%3A9%3AAY...).',
    );
  }
  return value;
}

/** Drops every Instagram cookie of the old session and installs the new `sessionid`. */
async function replaceSessionCookie(context: BrowserContext, sessionId: string): Promise<void> {
  await context.clearCookies({ domain: /(^|\.)instagram\.com$/ });
  await context.addCookies([
    {
      name: "sessionid",
      value: sessionId,
      domain: ".instagram.com",
      path: "/",
      httpOnly: true,
      secure: true,
      sameSite: "Lax",
      expires: Math.floor(Date.now() / 1000) + 365 * 24 * 3600,
    },
  ]);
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

/** What a tool handler gets inside `run`: GraphQL and downloads bound to the live page. */
export class InstagramSession {
  constructor(
    private readonly browser: InstagramBrowser,
    readonly page: Page,
  ) {}

  hasSession(): Promise<boolean> {
    return this.browser.hasSession();
  }

  async cookie(name: string): Promise<string | undefined> {
    const cookies = await this.page.context().cookies(IG_ORIGIN);
    return cookies.find((c) => c.name === name)?.value;
  }

  /**
   * Runs one of the web client's GraphQL queries from inside the page, with the page's cookies
   * and session tokens. The doc_id and `__relay_internal__pv__*` flags the page itself last used
   * for this query override the fallbacks in queries.ts. Returns `data`.
   */
  async graphql(query: QueryDef, variables: Record<string, unknown>): Promise<any> {
    try {
      return await this.graphqlOnce(query, variables);
    } catch (err) {
      // Expired session tokens look like generic errors: reload once and retry.
      if (err instanceof InstagramError && err.retryable) {
        await this.browser.refreshTokens();
        return this.graphqlOnce(query, variables);
      }
      throw err;
    }
  }

  private async graphqlOnce(query: QueryDef, variables: Record<string, unknown>): Promise<any> {
    const template = this.browser.gqlTemplate;
    if (!template) throw new InstagramError("No Instagram session tokens yet.", undefined, true);
    const learned = this.browser.learnedQueries.get(query.name);
    const providerFlags = Object.fromEntries(
      Object.entries(learned?.variables ?? {}).filter(([key]) => key.startsWith("__relay_internal__pv__")),
    );
    const finalVariables = { ...query.variables, ...providerFlags, ...variables };

    await this.browser.pace();
    const result = await this.page.evaluate(
      async ({ form, headers, name, docId, variables }) => {
        const params = new URLSearchParams(form);
        params.set("fb_api_req_friendly_name", name);
        params.set("fb_api_caller_class", "RelayModern");
        params.set("server_timestamps", "true");
        params.set("variables", variables);
        params.set("doc_id", docId);
        const res = await fetch("/api/graphql", {
          method: "POST",
          headers: { ...headers, "content-type": "application/x-www-form-urlencoded", "x-fb-friendly-name": name },
          body: params.toString(),
          credentials: "include",
        });
        return { status: res.status, text: await res.text(), finalUrl: res.url };
      },
      { ...template, name: query.name, docId: learned?.docId ?? query.docId, variables: JSON.stringify(finalVariables) },
    );

    if (result.status === 429) {
      throw new InstagramError("Instagram is rate limiting this account/IP (HTTP 429). Wait a while before retrying.", 429);
    }
    if (result.status === 401 || /accounts\/login/.test(result.finalUrl)) {
      throw new InstagramError("Instagram requires a logged-in session. Set IG_SESSION_ID (or IG_USERNAME/IG_PASSWORD).", 401);
    }
    // Streamed (@defer) responses are several JSON objects, one per line; the first holds `data`.
    const text = result.text.replace(/^for \(;;\);/, "");
    let payload: any;
    for (const line of text.split("\n")) {
      if (!line.trim().startsWith("{")) continue;
      try {
        payload = JSON.parse(line);
        break;
      } catch {
        // not JSON: keep looking
      }
    }
    if (!payload) {
      throw new InstagramError(`Instagram answered ${query.name} with a non-JSON page (HTTP ${result.status}).`, result.status, true);
    }
    if (payload.data) return payload.data;
    const message: string = payload.errors?.[0]?.message ?? payload.error_description ?? payload.message ?? "unknown error";
    if (/checkpoint|challenge/i.test(message)) {
      throw new InstagramError("Instagram wants a security check on this account: open it in a normal browser and confirm it.");
    }
    // What Instagram answers for a username/post that does not exist (or that the account cannot see).
    if (/field_exception/.test(message)) {
      throw new InstagramError("Not found on Instagram (or not visible to the logged-in account).", 404);
    }
    if (/rate limit|try again later|please wait/i.test(message)) throw new InstagramError(`Instagram is rate limiting: ${message}`, 429);
    throw new InstagramError(`Instagram GraphQL error in ${query.name}: ${message}`, result.status, true);
  }

  /** Downloads a CDN URL with the browser's network stack (same UA, proxy and cookies). */
  async download(url: string): Promise<{ data: Buffer; contentType: string }> {
    await this.browser.pace();
    // Playwright's request client is not covered by the stealth plugin: without these headers it
    // announces itself as "HeadlessChrome". Send what the stealth page itself sends.
    const { userAgent, languages } = await this.page.evaluate(() => ({
      userAgent: navigator.userAgent,
      languages: [...navigator.languages],
    }));
    const res = await this.browser.requestContext.get(url, {
      timeout: 120_000,
      headers: {
        Referer: `${IG_ORIGIN}/`,
        "User-Agent": userAgent,
        "Accept-Language": languages.map((l, i) => (i === 0 ? l : `${l};q=${(1 - i * 0.1).toFixed(1)}`)).join(","),
      },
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

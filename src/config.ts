import path from "node:path";

function intEnv(name: string, fallback: number): number {
  const raw = process.env[name];
  if (raw === undefined || raw.trim() === "") return fallback;
  const value = Number(raw);
  if (!Number.isFinite(value) || value < 0) throw new Error(`${name} must be a non-negative number, got "${raw}"`);
  return value;
}

function optionalEnv(name: string): string | undefined {
  const raw = process.env[name]?.trim();
  return raw ? raw : undefined;
}

const dataDir = path.resolve(process.env.DATA_DIR?.trim() || "./data");

export const config = {
  // PORT and HOST are injected by remote-mcp-manager (its defaults: PORT=8080, HOST=0.0.0.0).
  port: intEnv("PORT", 8080),
  host: process.env.HOST?.trim() || "0.0.0.0",
  httpPath: process.env.MCP_HTTP_PATH?.trim() || "/mcp",

  dataDir,
  profileDir: path.join(dataDir, "browser-profile"),
  downloadsDir: path.join(dataDir, "downloads"),

  igSessionId: optionalEnv("IG_SESSION_ID"),
  igUsername: optionalEnv("IG_USERNAME"),
  igPassword: optionalEnv("IG_PASSWORD"),

  headless: (process.env.HEADLESS ?? "true").toLowerCase() !== "false",
  // Falls back to the standard proxy variables: Chromium would pick those up by itself, but
  // Playwright's own request client (used for media downloads) only uses an explicit proxy.
  browserProxy: optionalEnv("BROWSER_PROXY") ?? optionalEnv("HTTPS_PROXY") ?? optionalEnv("https_proxy"),
  browserExecutablePath: optionalEnv("BROWSER_EXECUTABLE_PATH"),
  locale: process.env.BROWSER_LOCALE?.trim() || "es-ES",
  timezone: process.env.BROWSER_TIMEZONE?.trim() || "Europe/Madrid",

  // Minimum gap between two Instagram requests, plus random jitter, to look less like a bot.
  requestDelayMs: intEnv("REQUEST_DELAY_MS", 1500),
  requestJitterMs: intEnv("REQUEST_JITTER_MS", 1000),
  // Per-operation timeout and bounded queue: nothing may wait or pile up forever.
  operationTimeoutMs: intEnv("OPERATION_TIMEOUT_MS", 120_000),
  maxQueuedOperations: intEnv("MAX_QUEUED_OPERATIONS", 20),
  // The browser is closed after this much idle time to give its memory back (0 = never).
  browserIdleCloseMs: intEnv("BROWSER_IDLE_CLOSE_MS", 600_000),

  // Media larger than this is saved to disk only, not returned inline in the MCP response.
  maxInlineBytes: intEnv("MAX_INLINE_MB", 8) * 1024 * 1024,
  maxDownloadBytes: intEnv("MAX_DOWNLOAD_MB", 200) * 1024 * 1024,
};

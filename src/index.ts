import express from "express";
import { StreamableHTTPServerTransport } from "@modelcontextprotocol/sdk/server/streamableHttp.js";
import { config } from "./config.js";
import { instagramBrowser } from "./browser.js";
import { createMcpServer } from "./tools.js";

const app = express();
app.use(config.httpPath, express.json({ limit: "1mb" }));

app.get("/health", (_req, res) => {
  res.json({ ok: true, queuedOperations: instagramBrowser.queuedOperations });
});

// Stateless Streamable HTTP: a fresh MCP server + transport per request. remote-mcp-manager
// proxies every request on its own, so no session has to be pinned to this process.
app.post(config.httpPath, async (req, res) => {
  const server = createMcpServer();
  const transport = new StreamableHTTPServerTransport({ sessionIdGenerator: undefined, enableJsonResponse: true });
  res.on("close", () => {
    void transport.close();
    void server.close();
  });
  try {
    await server.connect(transport);
    await transport.handleRequest(req, res, req.body);
  } catch (err) {
    console.error("[mcp] request failed:", err);
    if (!res.headersSent) {
      res.status(500).json({ jsonrpc: "2.0", error: { code: -32603, message: "Internal server error" }, id: null });
    }
  }
});

// Stateless mode has no server-initiated stream and no session to delete.
const methodNotAllowed: express.RequestHandler = (_req, res) => {
  res.status(405).set("Allow", "POST").json({ jsonrpc: "2.0", error: { code: -32000, message: "Method not allowed." }, id: null });
};
app.get(config.httpPath, methodNotAllowed);
app.delete(config.httpPath, methodNotAllowed);

const httpServer = app.listen(config.port, config.host, () => {
  console.error(`[mcp] ig-scraper-mcp listening on http://${config.host}:${config.port}${config.httpPath}`);
});

async function shutdown(signal: string): Promise<void> {
  console.error(`[mcp] ${signal}, shutting down`);
  httpServer.close();
  await instagramBrowser.close();
  process.exit(0);
}
process.on("SIGTERM", () => void shutdown("SIGTERM"));
process.on("SIGINT", () => void shutdown("SIGINT"));

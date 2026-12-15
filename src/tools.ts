import fs from "node:fs";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import type { CallToolResult } from "@modelcontextprotocol/sdk/types.js";
import { z } from "zod";
import { config } from "./config.js";
import { instagramBrowser, normalizeSessionId } from "./browser.js";
import {
  downloadMedia,
  downloadPost,
  getComments,
  getLikers,
  getPost,
  getProfile,
  getViewer,
  normalizeUsername,
  listPosts,
  listReels,
  searchProfiles,
  withMediaUrls,
  type DownloadedFile,
} from "./instagram.js";

// package.json is the version source of truth (bumped by .github/workflows/version.yml).
const VERSION: string = JSON.parse(fs.readFileSync(new URL("../package.json", import.meta.url), "utf8")).version;

function json(value: unknown): CallToolResult {
  return { content: [{ type: "text", text: JSON.stringify(value, null, 2) }] };
}

function failure(err: unknown): CallToolResult {
  return { isError: true, content: [{ type: "text", text: `Error: ${(err as Error).message}` }] };
}

async function guarded(fn: () => Promise<CallToolResult>): Promise<CallToolResult> {
  try {
    return await fn();
  } catch (err) {
    console.error(`[tool] ${(err as Error).message}`);
    return failure(err);
  }
}

function fileSummary(file: DownloadedFile) {
  return { shortcode: file.shortcode, index: file.index + 1, type: file.type, path: file.path, bytes: file.bytes, mimeType: file.mimeType };
}

const postRef = z.string().min(1).describe("Post or reel URL (instagram.com/p/... or /reel/...), shortcode or numeric media id");
const username = z.string().min(1).describe("Instagram username (with or without @) or profile URL");
const cursor = z.string().optional().describe("nextCursor returned by a previous call, to get the next page");
const downloadKind = z
  .enum(["all", "images", "videos"])
  .default("all")
  .describe("images: photos and video covers; videos: only video files (reels); all: both");

export function createMcpServer(): McpServer {
  const server = new McpServer({ name: "ig-scraper-mcp", version: VERSION });

  server.registerTool(
    "ig_session_status",
    {
      title: "Instagram session status",
      description: "Checks whether the scraper browser has a logged-in Instagram session. Most tools need one.",
      inputSchema: {},
      annotations: { readOnlyHint: true },
    },
    () =>
      guarded(async () => {
        // Without a session the page cannot even load: report that as a status, not an error.
        const status = await instagramBrowser
          .run("session status", async (ig) => {
            const viewer = (await ig.hasSession()) ? await getViewer(ig).catch(() => null) : null;
            return { loggedIn: Boolean(viewer), viewer };
          })
          .catch((err: Error) => ({ loggedIn: false, viewer: null, problem: err.message }));
        return json({ ...status, queuedOperations: instagramBrowser.queuedOperations, downloadsDir: config.downloadsDir });
      }),
  );

  server.registerTool(
    "ig_set_session",
    {
      title: "Change the Instagram session",
      description:
        'Switches the scraper to another Instagram session: pass the value of the "sessionid" cookie of a ' +
        "logged-in browser. It is checked against Instagram; if it is not accepted, the previous session is " +
        "restored. The new session is kept across restarts until IG_SESSION_ID is changed.",
      inputSchema: {
        session_id: z
          .string()
          .min(10)
          .describe('Value of the "sessionid" cookie (with or without "sessionid=", URL-encoded or not)'),
      },
      annotations: { destructiveHint: false, idempotentHint: true, openWorldHint: true },
    },
    ({ session_id }) =>
      guarded(async () => {
        const sessionId = normalizeSessionId(session_id);
        const viewerOf = () =>
          instagramBrowser.run("session status", async (ig) => ((await ig.hasSession()) ? getViewer(ig).catch(() => null) : null));

        let previous: string | undefined;
        let viewer = null;
        try {
          ({ previous } = await instagramBrowser.setSession(sessionId));
          viewer = await viewerOf();
        } catch (err) {
          console.error(`[session] new session failed: ${(err as Error).message}`);
        }
        if (viewer) {
          await instagramBrowser.flush();
          console.error(`[session] switched to @${viewer.username}`);
          return json({ changed: true, viewer });
        }

        let restored = null;
        if (previous && previous !== sessionId) {
          await instagramBrowser.setSession(previous).catch(() => undefined);
          restored = await viewerOf().catch(() => null);
          await instagramBrowser.flush().catch(() => undefined);
        }
        return failure(
          new Error(
            "Instagram did not accept that session (expired, logged out or mistyped). " +
              (restored ? `Kept the previous session (@${restored.username}).` : "There is no working session now."),
          ),
        );
      }),
  );

  server.registerTool(
    "ig_search_profiles",
    {
      title: "Search Instagram profiles",
      description: "Searches Instagram accounts by name or username.",
      inputSchema: {
        query: z.string().min(1).describe("Text to search for"),
        limit: z.number().int().min(1).max(50).default(10),
      },
      annotations: { readOnlyHint: true, openWorldHint: true },
    },
    ({ query, limit }) => guarded(async () => json(await instagramBrowser.run("search", (ig) => searchProfiles(ig, query, limit)))),
  );

  server.registerTool(
    "ig_get_profile",
    {
      title: "Get Instagram profile",
      description: "Profile details: bio, followers, following, number of posts, privacy and verification.",
      inputSchema: { username },
      annotations: { readOnlyHint: true, openWorldHint: true },
    },
    ({ username }) => guarded(async () => json(await instagramBrowser.run("profile", (ig) => getProfile(ig, username)))),
  );

  server.registerTool(
    "ig_list_posts",
    {
      title: "List posts of a profile",
      description:
        "Lists a profile's posts (newest first) with caption, date, likes, comments, views and media URLs. " +
        "Paginate with nextCursor.",
      inputSchema: { username, limit: z.number().int().min(1).max(100).default(12), cursor },
      annotations: { readOnlyHint: true, openWorldHint: true },
    },
    ({ username, limit, cursor }) =>
      guarded(async () => json(await instagramBrowser.run("list posts", (ig) => listPosts(ig, username, limit, cursor)))),
  );

  server.registerTool(
    "ig_list_reels",
    {
      title: "List reels of a profile",
      description:
        "Lists a profile's reels with plays, likes, comments and cover images (the video file URL is null here: " +
        "use ig_get_post or the download tools for it). Paginate with nextCursor.",
      inputSchema: { username, limit: z.number().int().min(1).max(100).default(12), cursor },
      annotations: { readOnlyHint: true, openWorldHint: true },
    },
    ({ username, limit, cursor }) =>
      guarded(async () => json(await instagramBrowser.run("list reels", (ig) => listReels(ig, username, limit, cursor)))),
  );

  server.registerTool(
    "ig_get_post",
    {
      title: "Get a post or reel",
      description: "Details of one post or reel: caption, date, like/comment/view counts and media URLs.",
      inputSchema: { post: postRef },
      annotations: { readOnlyHint: true, openWorldHint: true },
    },
    ({ post }) => guarded(async () => json(await instagramBrowser.run("get post", (ig) => getPost(ig, post)))),
  );

  server.registerTool(
    "ig_get_comments",
    {
      title: "Get comments of a post",
      description: "Comments of a post or reel (author, text, date, likes, number of replies). Paginate with nextCursor.",
      inputSchema: { post: postRef, limit: z.number().int().min(1).max(500).default(50), cursor },
      annotations: { readOnlyHint: true, openWorldHint: true },
    },
    ({ post, limit, cursor }) =>
      guarded(async () => json(await instagramBrowser.run("comments", (ig) => getComments(ig, post, limit, cursor)))),
  );

  server.registerTool(
    "ig_get_likes",
    {
      title: "Get likes of a post",
      description:
        "Like count of a post or reel and the accounts that liked it. Instagram only exposes a sample of " +
        "likers, and none when the owner hid the like count.",
      inputSchema: { post: postRef, limit: z.number().int().min(1).max(1000).default(100) },
      annotations: { readOnlyHint: true, openWorldHint: true },
    },
    ({ post, limit }) => guarded(async () => json(await instagramBrowser.run("likers", (ig) => getLikers(ig, post, limit)))),
  );

  server.registerTool(
    "ig_download_post_media",
    {
      title: "Download media of a post or reel",
      description:
        "Downloads the images and/or videos of one post, carousel or reel to the server's downloads folder. " +
        `Images (and, if inline_videos, videos) up to ${config.maxInlineBytes / 1048576} MB are also returned inline.`,
      inputSchema: {
        post: postRef,
        kind: downloadKind,
        inline: z.boolean().default(true).describe("Return images inline in the response"),
        inline_videos: z.boolean().default(false).describe("Also return videos inline (as base64 resources)"),
      },
      annotations: { openWorldHint: true },
    },
    ({ post, kind, inline, inline_videos }) =>
      guarded(async () => {
        const { post: media, files } = await instagramBrowser.run(
          "download post",
          (ig) => downloadPost(ig, post, kind, inline || inline_videos),
          config.operationTimeoutMs * 3,
        );
        const content: CallToolResult["content"] = [
          { type: "text", text: JSON.stringify({ post: media, files: files.map(fileSummary) }, null, 2) },
        ];
        for (const file of files) {
          if (!file.data || file.bytes > config.maxInlineBytes) continue;
          if (inline && file.type !== "video") {
            content.push({ type: "image", data: file.data.toString("base64"), mimeType: file.mimeType });
          } else if (inline_videos && file.type === "video") {
            content.push({
              type: "resource",
              resource: { uri: `file://${file.path}`, mimeType: file.mimeType, blob: file.data.toString("base64") },
            });
          }
        }
        return { content };
      }),
  );

  server.registerTool(
    "ig_download_profile_media",
    {
      title: "Bulk-download a profile's media",
      description:
        "Downloads the media of a profile's latest posts or reels to the server's downloads folder " +
        "(DATA_DIR/downloads/<username>/) and returns the list of files. Nothing is returned inline.",
      inputSchema: {
        username,
        source: z.enum(["posts", "reels"]).default("posts"),
        limit: z.number().int().min(1).max(50).default(12).describe("How many posts/reels to download"),
        kind: downloadKind,
      },
      annotations: { openWorldHint: true },
    },
    ({ username, source, limit, kind }) =>
      guarded(async () => {
        const result = await instagramBrowser.run(
          "download profile",
          async (ig) => {
            const page = source === "reels" ? await listReels(ig, username, limit) : await listPosts(ig, username, limit);
            const files: ReturnType<typeof fileSummary>[] = [];
            const errors: Array<{ shortcode: string; error: string }> = [];
            for (const media of page.items) {
              try {
                files.push(...(await downloadMedia(ig, await withMediaUrls(ig, media), kind, false, normalizeUsername(username))).map(fileSummary));
              } catch (err) {
                errors.push({ shortcode: media.shortcode, error: (err as Error).message });
              }
            }
            return { items: page.items.length, files, errors };
          },
          // Each post costs a few paced requests: give the whole batch room, capped at 30 min.
          Math.min(30 * 60_000, config.operationTimeoutMs + limit * 60_000),
        );
        return json(result);
      }),
  );

  return server;
}

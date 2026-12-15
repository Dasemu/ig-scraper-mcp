import { randomUUID } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { config } from "./config.js";
import { InstagramError, type InstagramSession } from "./browser.js";
import { QUERIES } from "./queries.js";

const SHORTCODE_ALPHABET = "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789-_";

/** Instagram shortcodes are the media pk written in base64 (URL alphabet). */
export function shortcodeToPk(shortcode: string): string {
  // Private-post shortcodes carry extra characters after the first 11; only those encode the pk.
  const code = shortcode.length > 11 ? shortcode.slice(0, 11) : shortcode;
  let pk = 0n;
  for (const char of code) {
    const index = SHORTCODE_ALPHABET.indexOf(char);
    if (index < 0) throw new InstagramError(`Invalid shortcode "${shortcode}"`);
    pk = pk * 64n + BigInt(index);
  }
  return pk.toString();
}

export function pkToShortcode(pk: string): string {
  let n = BigInt(pk.split("_")[0]);
  let code = "";
  while (n > 0n) {
    code = SHORTCODE_ALPHABET[Number(n % 64n)] + code;
    n /= 64n;
  }
  return code || "A";
}

/** Accepts a post/reel URL, a shortcode or a numeric media id and returns the media pk. */
export function parsePostRef(ref: string): string {
  const value = ref.trim();
  const urlMatch = value.match(/instagram\.com\/(?:[\w.]+\/)?(?:p|reel|reels|tv)\/([A-Za-z0-9_-]+)/);
  if (urlMatch) return shortcodeToPk(urlMatch[1]);
  if (/^\d+(_\d+)?$/.test(value)) return value.split("_")[0];
  if (/^[A-Za-z0-9_-]{5,}$/.test(value)) return shortcodeToPk(value);
  throw new InstagramError(`Cannot read a post from "${ref}": pass a post/reel URL, a shortcode or a media id.`);
}

export function normalizeUsername(input: string): string {
  const value = input.trim();
  const urlMatch = value.match(/instagram\.com\/([A-Za-z0-9._]+)/);
  const username = (urlMatch ? urlMatch[1] : value).replace(/^@/, "");
  if (!/^[A-Za-z0-9._]{1,30}$/.test(username)) throw new InstagramError(`"${input}" is not a valid Instagram username.`);
  return username.toLowerCase();
}

function isoDate(unixSeconds: unknown): string | null {
  return typeof unixSeconds === "number" ? new Date(unixSeconds * 1000).toISOString() : null;
}

function largestImage(item: any): { url: string; width: number; height: number } | null {
  const candidates: any[] = item?.image_versions2?.candidates ?? [];
  if (candidates.length === 0) return null;
  const best = candidates.reduce((a, b) => ((b.width ?? 0) > (a.width ?? 0) ? b : a));
  return { url: best.url, width: best.width, height: best.height };
}

export interface MediaResource {
  index: number;
  type: "image" | "video";
  url: string | null;
  width?: number;
  height?: number;
  // For videos: the cover image.
  coverUrl?: string;
}

function mediaResources(item: any): MediaResource[] {
  const children: any[] = item.media_type === 8 && Array.isArray(item.carousel_media) ? item.carousel_media : [item];
  return children.map((child, index) => {
    const image = largestImage(child);
    const video = child.video_versions?.[0];
    if (video?.url) {
      return { index, type: "video", url: video.url, width: video.width, height: video.height, coverUrl: image?.url };
    }
    // Grid listings (e.g. the reels tab) carry only the cover of a video: the file URL is null
    // until the post itself is fetched (ig_get_post / downloads do that).
    if (child.media_type === 2 || child.product_type === "clips") {
      return { index, type: "video", url: null, coverUrl: image?.url };
    }
    return { index, type: "image", url: image?.url ?? "", width: image?.width, height: image?.height };
  });
}

export function isReel(item: any): boolean {
  return item.product_type === "clips";
}

export function mediaKind(item: any): "image" | "video" | "carousel" | "reel" {
  if (isReel(item)) return "reel";
  if (item.media_type === 8) return "carousel";
  if (item.media_type === 2) return "video";
  return "image";
}

export function normalizeMedia(item: any) {
  const code = item.code ?? pkToShortcode(String(item.pk));
  return {
    id: String(item.pk ?? item.id).split("_")[0],
    shortcode: code,
    url: `https://www.instagram.com/${isReel(item) ? "reel" : "p"}/${code}/`,
    kind: mediaKind(item),
    owner: item.user?.username ?? item.owner?.username ?? null,
    takenAt: isoDate(item.taken_at),
    caption: item.caption?.text ?? null,
    likeCount: item.like_count ?? null,
    likesHidden: Boolean(item.like_and_view_counts_disabled),
    commentCount: item.comment_count ?? null,
    commentsDisabled: Boolean(item.comments_disabled),
    playCount: item.ig_play_count ?? item.play_count ?? null,
    viewCount: item.view_count ?? null,
    location: item.location?.name ?? null,
    media: mediaResources(item),
  };
}

export type NormalizedMedia = ReturnType<typeof normalizeMedia>;

function normalizeUserSummary(user: any) {
  return {
    id: String(user.pk ?? user.id ?? user.pk_id),
    username: user.username,
    fullName: user.full_name ?? null,
    isVerified: Boolean(user.is_verified),
    isPrivate: user.is_private === undefined ? null : Boolean(user.is_private),
    profilePicUrl: user.profile_pic_url ?? null,
  };
}

export async function searchProfiles(ig: InstagramSession, query: string, limit: number) {
  const data = await ig.graphql(QUERIES.searchUsers, {
    data: {
      context: "blended",
      include_reel: "true",
      query,
      rank_token: "",
      search_session_id: randomUUID(),
      search_surface: "web_top_search",
    },
  });
  const users: any[] = data?.xdt_api__v1__fbsearch__topsearch_connection?.users ?? [];
  return users.slice(0, limit).map((entry) => ({
    ...normalizeUserSummary(entry.user ?? entry),
    // e.g. "104 mill. seguidores": Instagram's own follower hint for search results.
    context: entry.user?.search_social_context ?? null,
  }));
}

// username -> user id. Ids never change, so this only saves requests (bounded, oldest evicted).
const userIdCache = new Map<string, string>();

export async function resolveUserId(ig: InstagramSession, usernameInput: string): Promise<string> {
  const username = normalizeUsername(usernameInput);
  const cached = userIdCache.get(username);
  if (cached) return cached;

  let id: string | undefined;
  const results = await searchProfiles(ig, username, 50);
  id = results.find((u) => u.username?.toLowerCase() === username)?.id;
  if (!id) {
    // Not in the search results (rare): the first page of posts carries the owner's id.
    const data = await ig.graphql(QUERIES.postsFirstPage, { username });
    const node = data?.xdt_api__v1__feed__user_timeline_graphql_connection?.edges?.[0]?.node;
    id = node?.user?.pk ?? node?.owner?.pk;
  }
  if (!id) throw new InstagramError(`Profile "${username}" not found.`, 404);
  if (userIdCache.size >= 500) userIdCache.delete(userIdCache.keys().next().value!);
  userIdCache.set(username, String(id));
  return String(id);
}

async function rawProfileById(ig: InstagramSession, id: string): Promise<any> {
  const data = await ig.graphql(QUERIES.profileById, { id });
  if (!data?.user) throw new InstagramError(`Profile ${id} not found.`, 404);
  return data.user;
}

function normalizeProfile(user: any) {
  return {
    id: String(user.pk ?? user.id),
    username: user.username,
    fullName: user.full_name || null,
    biography: user.biography || null,
    externalUrl: user.external_url || null,
    category: user.category || null,
    isPrivate: Boolean(user.is_private),
    isVerified: Boolean(user.is_verified),
    isBusiness: Boolean(user.is_business),
    followers: user.follower_count ?? null,
    following: user.following_count ?? null,
    postCount: user.media_count ?? null,
    reelCount: user.total_clips_count ?? null,
    profilePicUrl: user.hd_profile_pic_url_info?.url || user.profile_pic_url || null,
    followedByViewer: Boolean(user.friendship_status?.following),
  };
}

export async function getProfile(ig: InstagramSession, username: string) {
  return normalizeProfile(await rawProfileById(ig, await resolveUserId(ig, username)));
}

export async function getViewer(ig: InstagramSession) {
  const id = await ig.cookie("ds_user_id");
  if (!id) return null;
  const user = await rawProfileById(ig, id);
  return { id, username: user.username as string };
}

export interface Page<T> {
  items: T[];
  nextCursor: string | null;
}

interface Connection {
  edges?: Array<{ node: any }>;
  page_info?: { end_cursor?: string | null; has_next_page?: boolean };
}

/**
 * Walks a GraphQL connection: `fetchPage(cursor)` returns one page; stops at `limit` items or
 * when there are no more pages.
 */
async function collect(
  limit: number,
  cursor: string | undefined,
  fetchPage: (cursor: string | undefined) => Promise<Connection | undefined>,
  toItem: (node: any) => NormalizedMedia | null,
): Promise<Page<NormalizedMedia>> {
  const items: NormalizedMedia[] = [];
  let next = cursor;
  let more = true;
  while (items.length < limit && more) {
    const conn = await fetchPage(next);
    for (const edge of conn?.edges ?? []) {
      const item = toItem(edge.node);
      if (item) items.push(item);
    }
    next = conn?.page_info?.end_cursor ?? undefined;
    more = Boolean(conn?.page_info?.has_next_page && next);
  }
  // Items beyond `limit` are dropped, so the cursor only continues at the next page boundary.
  return { items: items.slice(0, limit), nextCursor: more ? (next ?? null) : null };
}

async function assertVisible(ig: InstagramSession, userId: string, empty: boolean): Promise<void> {
  if (!empty) return;
  const profile = normalizeProfile(await rawProfileById(ig, userId));
  if (profile.isPrivate && !profile.followedByViewer) {
    throw new InstagramError(`@${profile.username} is private and the logged-in account does not follow it.`, 403);
  }
}

/** Posts of a profile, newest first (includes reels shared to the grid). */
export async function listPosts(ig: InstagramSession, usernameInput: string, limit: number, cursor?: string): Promise<Page<NormalizedMedia>> {
  const username = normalizeUsername(usernameInput);
  const page = await collect(
    limit,
    cursor,
    async (after) => {
      const data = after
        ? await ig.graphql(QUERIES.postsNextPage, { after, username })
        : await ig.graphql(QUERIES.postsFirstPage, { username });
      return data?.xdt_api__v1__feed__user_timeline_graphql_connection;
    },
    (node) => normalizeMedia(node),
  );
  if (page.items.length === 0 && !cursor) await assertVisible(ig, await resolveUserId(ig, username), true);
  return page;
}

/** Reels of a profile (its reels tab), newest first. */
export async function listReels(ig: InstagramSession, usernameInput: string, limit: number, cursor?: string): Promise<Page<NormalizedMedia>> {
  const username = normalizeUsername(usernameInput);
  const userId = await resolveUserId(ig, username);
  const data = { include_feed_video: true, page_size: 12, target_user_id: userId };
  const page = await collect(
    limit,
    cursor,
    async (after) => {
      const result = after
        ? await ig.graphql(QUERIES.reelsNextPage, { after, data, id: userId })
        : await ig.graphql(QUERIES.reelsFirstPage, { data, user_id: userId });
      return result?.fetch__XDTUserDict?.clips_connection;
    },
    (node) => {
      const media = node?.media ?? node;
      if (!media?.pk) return null;
      // The reels tab omits the owner on each item.
      return normalizeMedia({ ...media, user: media.user ?? { username } });
    },
  );
  if (page.items.length === 0 && !cursor) await assertVisible(ig, userId, true);
  return page;
}

async function rawMedia(ig: InstagramSession, postRef: string): Promise<any> {
  const shortcode = pkToShortcode(parsePostRef(postRef));
  const data = await ig.graphql(QUERIES.post, { shortcode });
  const item = data?.xdt_api__v1__media__shortcode__web_info?.items?.[0];
  if (!item) throw new InstagramError("Post not found (or not visible to the logged-in account).", 404);
  return item;
}

export async function getPost(ig: InstagramSession, postRef: string): Promise<NormalizedMedia> {
  return normalizeMedia(await rawMedia(ig, postRef));
}

/** A listed item with every media URL: fetches the post when the listing lacked video files. */
export async function withMediaUrls(ig: InstagramSession, media: NormalizedMedia): Promise<NormalizedMedia> {
  if (media.media.every((m) => m.url)) return media;
  return getPost(ig, media.shortcode);
}

export async function getComments(ig: InstagramSession, postRef: string, limit: number, cursor?: string) {
  const mediaId = parsePostRef(postRef);
  const comments: any[] = [];
  let next = cursor;
  let more = true;
  while (comments.length < limit && more) {
    const data = next
      ? await ig.graphql(QUERIES.commentsNextPage, { after: next, media_id: mediaId })
      : await ig.graphql(QUERIES.commentsFirstPage, { media_id: mediaId });
    const conn = data?.comments_media?.comments_connection;
    if (!conn) throw new InstagramError("Post not found or its comments are not available.", 404);
    for (const { node: c } of conn.edges ?? []) {
      comments.push({
        id: String(c.pk),
        username: c.user?.username ?? null,
        text: c.text,
        createdAt: isoDate(c.created_at),
        likeCount: c.comment_like_count ?? 0,
        replyCount: c.child_comment_count ?? 0,
        isPinned: Boolean(c.is_pinned),
      });
    }
    next = conn.page_info?.end_cursor ?? undefined;
    more = Boolean(conn.page_info?.has_next_page && next);
  }
  return { items: comments.slice(0, limit), nextCursor: more ? (next ?? null) : null };
}

export async function getLikers(ig: InstagramSession, postRef: string, limit: number) {
  const data = await ig.graphql(QUERIES.likers, { media_id: parsePostRef(postRef) });
  const media = data?.fetch__XDTMediaDict;
  if (!media) throw new InstagramError("Post not found.", 404);
  const users: any[] = (media.likers_connection?.edges ?? []).map((e: any) => e.node);
  return {
    likeCount: media.like_count ?? null,
    likesHidden: Boolean(media.like_and_view_counts_disabled),
    // Instagram only returns a sample of likers (around the latest 100).
    returnedLikers: Math.min(users.length, limit),
    likers: users.slice(0, limit).map(normalizeUserSummary),
  };
}

const EXTENSIONS: Record<string, string> = {
  "image/jpeg": "jpg",
  "image/png": "png",
  "image/webp": "webp",
  "image/heic": "heic",
  "video/mp4": "mp4",
};

export type DownloadKind = "all" | "images" | "videos";

export interface DownloadedFile {
  shortcode: string;
  index: number;
  type: "image" | "video" | "cover";
  path: string;
  bytes: number;
  mimeType: string;
  sourceUrl: string;
  data?: Buffer;
}

function safeName(value: string): string {
  return value.replace(/[^A-Za-z0-9._-]/g, "_");
}

/**
 * Downloads the media of one post/reel to DATA_DIR/downloads/<owner>/. Videos also get their
 * cover image when images are requested. `keepData` keeps the bytes for inline MCP content.
 */
export async function downloadMedia(
  ig: InstagramSession,
  media: NormalizedMedia,
  kind: DownloadKind,
  keepData: boolean,
  // Defaults to the post's owner; bulk downloads pass the profile asked for, so collab posts
  // (owned by the other account) land in the same folder as the rest.
  folder = media.owner ?? "unknown",
): Promise<DownloadedFile[]> {
  const dir = path.join(config.downloadsDir, safeName(folder));
  fs.mkdirSync(dir, { recursive: true });

  const jobs: Array<{ type: DownloadedFile["type"]; index: number; url: string }> = [];
  for (const res of media.media) {
    if (res.type === "video") {
      if (kind !== "images" && res.url) jobs.push({ type: "video", index: res.index, url: res.url });
      if (kind !== "videos" && res.coverUrl) jobs.push({ type: "cover", index: res.index, url: res.coverUrl });
    } else if (kind !== "videos" && res.url) {
      jobs.push({ type: "image", index: res.index, url: res.url });
    }
  }

  const files: DownloadedFile[] = [];
  for (const job of jobs) {
    const { data, contentType } = await ig.download(job.url);
    const mimeType = contentType.split(";")[0].trim();
    const ext = EXTENSIONS[mimeType] ?? (job.type === "video" ? "mp4" : "jpg");
    const suffix = job.type === "cover" ? "_cover" : "";
    const filePath = path.join(dir, `${safeName(media.shortcode)}_${job.index + 1}${suffix}.${ext}`);
    fs.writeFileSync(filePath, data);
    files.push({
      shortcode: media.shortcode,
      index: job.index,
      type: job.type,
      path: filePath,
      bytes: data.length,
      mimeType,
      sourceUrl: job.url,
      ...(keepData ? { data } : {}),
    });
  }
  return files;
}

export async function downloadPost(ig: InstagramSession, postRef: string, kind: DownloadKind, keepData: boolean) {
  const post = normalizeMedia(await rawMedia(ig, postRef));
  return { post, files: await downloadMedia(ig, post, kind, keepData) };
}

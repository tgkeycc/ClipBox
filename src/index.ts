import { Buffer } from "node:buffer";
import { analyzeImageWithAI, analyzeTextOrLinkWithAI } from "./ai";
import {
  detectImageMimeFromBytes,
  detectPlatform,
  expandShortUrl,
  fetchPageMetadata,
  isHeicBytes,
  normalizeClientIp,
  normalizeUrlForDedup,
  parseShareInput,
  safeFetch,
  sanitizeHttpUrl,
  type Platform,
} from "./parser";

const ALLOWED_IMAGE_MIMES = new Set([
  "image/jpeg",
  "image/png",
  "image/gif",
  "image/webp",
  "image/avif",
]);

function resolveSafeImageMime(bytes: Uint8Array): string | null {
  const detected = detectImageMimeFromBytes(bytes);
  return detected && ALLOWED_IMAGE_MIMES.has(detected) ? detected : null;
}

const HEIC_REJECT_MSG =
  "检测到 iPhone HEIC 原图（浏览器无法直接显示），请在快捷指令中先添加「转换图像 → JPEG（质量 60%）」后再上传。";

const MAX_IMAGE_BYTES = 900 * 1024; // 900 KB (safely under D1 1 MB row cap while supporting crisp Retina desktop screenshots)
const MAX_REQUEST_BODY_BYTES = 2_000_000; // 2 MB hard cap on incoming request payloads (fits base64 JSON of 900 KB images)
const MAX_JSON_CONTROL_BYTES = 64 * 1024; // 64 KB cap on JSON control endpoints
const MAX_COVER_BYTES = 10 * 1024 * 1024; // 10 MB cap for proxied cover thumbnails
const MAX_AI_ATTEMPTS = 3;
const CRON_AI_BATCH_LIMIT = 8;
const APP_VERSION = "1.0.0";
const UPSTREAM_REPO = "tgkeycc/ClipBox";
const RELEASES_URL = `https://github.com/${UPSTREAM_REPO}/releases`;

let hashMigratedInIsolate = false;

class PayloadTooLargeError extends Error {
  constructor() {
    super("Payload too large");
  }
}

async function readBodyBytesWithLimit(request: Request, maxBytes: number): Promise<Uint8Array> {
  const declaredLen = Number(request.headers.get("content-length") || 0);
  if (declaredLen > maxBytes) {
    throw new PayloadTooLargeError();
  }
  if (!request.body) {
    return new Uint8Array(0);
  }
  const reader = request.body.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  while (true) {
    const { done, value } = await reader.read();
    if (done) break;
    total += value.byteLength;
    if (total > maxBytes) {
      await reader.cancel();
      throw new PayloadTooLargeError();
    }
    chunks.push(value);
  }
  if (chunks.length === 0) return new Uint8Array(0);
  if (chunks.length === 1) return chunks[0];
  const buf = Buffer.concat(chunks);
  return new Uint8Array(buf.buffer, buf.byteOffset, buf.byteLength);
}

async function readJsonBody(
  request: Request,
  maxBytes = MAX_JSON_CONTROL_BYTES
): Promise<Record<string, unknown>> {
  const bytes = await readBodyBytesWithLimit(request, maxBytes);
  if (bytes.byteLength === 0) return {};
  try {
    const parsed = JSON.parse(new TextDecoder().decode(bytes));
    return parsed && typeof parsed === "object" ? (parsed as Record<string, unknown>) : {};
  } catch {
    return {};
  }
}

function decodeRouteId(raw: string): string {
  try {
    return decodeURIComponent(raw);
  } catch {
    return raw;
  }
}

const SESSION_COOKIE_NAME = "cb_session";
const SESSION_TTL_SECONDS = 30 * 24 * 60 * 60; // 30 days
const PBKDF2_ITERATIONS = 40_000;
const MAX_LOGIN_FAILURES = 5;
const LOGIN_LOCK_MS = 5 * 60 * 1000; // 5 minutes

const ITEM_SELECT_COLUMNS = `id, type, platform, url, title, note, tags, ai_summary, ai_ocr, ai_status, ai_attempts, cover_url, image_mime, has_image, status, created_at, updated_at`;

interface ItemRow {
  id: string;
  type: "link" | "image" | "text";
  platform: Platform;
  url: string | null;
  title: string;
  note: string;
  tags: string;
  ai_summary: string;
  ai_ocr: string;
  ai_status: "pending" | "done" | "failed";
  ai_attempts: number;
  cover_url: string;
  image_mime: string | null;
  has_image: number;
  status: "unread" | "archived";
  created_at: number;
  updated_at: number;
}

interface ImageRow {
  mime: string | null;
  data: ArrayBuffer | number[] | Uint8Array | null;
}

function normalizeTags(raw: string): string {
  const parts = raw
    .slice(0, 500)
    .split(/[,，\n]+/)
    .map((t) => t.replace(/^#+/, "").trim())
    .filter((t) => t.length > 0 && t.length <= 24);
  return Array.from(new Set(parts)).slice(0, 12).join(",");
}

function escapeSqlLike(input: string): string {
  return input.replace(/[\\%_]/g, "\\$&");
}

function toUint8Array(data: ArrayBuffer | number[] | Uint8Array | null): Uint8Array | null {
  if (!data) return null;
  if (data instanceof Uint8Array) return data;
  if (data instanceof ArrayBuffer) return new Uint8Array(data);
  return new Uint8Array(data);
}

function jsonResponse(
  data: unknown,
  status = 200,
  extraHeaders?: Record<string, string>
): Response {
  return Response.json(data, {
    status,
    headers: {
      "Cache-Control": "no-store",
      "X-Content-Type-Options": "nosniff",
      "X-Frame-Options": "DENY",
      ...extraHeaders,
    },
  });
}

function buildSessionCookie(
  token: string,
  requestUrl: URL,
  maxAgeSeconds = SESSION_TTL_SECONDS
): string {
  const parts = [
    `${SESSION_COOKIE_NAME}=${encodeURIComponent(token)}`,
    "Path=/",
    "HttpOnly",
    "SameSite=Lax",
    `Max-Age=${maxAgeSeconds}`,
  ];
  if (requestUrl.protocol === "https:") {
    parts.push("Secure");
  }
  return parts.join("; ");
}

function parseCookie(request: Request, name: string): string {
  const header = request.headers.get("Cookie");
  if (!header) return "";
  for (const part of header.split(";")) {
    const idx = part.indexOf("=");
    if (idx < 0) continue;
    const k = part.slice(0, idx).trim();
    if (k === name) {
      try {
        return decodeURIComponent(part.slice(idx + 1).trim());
      } catch {
        return part.slice(idx + 1).trim();
      }
    }
  }
  return "";
}

async function verifyToken(provided: string, expected: string): Promise<boolean> {
  if (!provided || !expected) return false;
  const encoder = new TextEncoder();
  const [providedHash, expectedHash] = await Promise.all([
    crypto.subtle.digest("SHA-256", encoder.encode(provided)),
    crypto.subtle.digest("SHA-256", encoder.encode(expected)),
  ]);
  return crypto.subtle.timingSafeEqual(providedHash, expectedHash);
}

function bytesToHex(bytes: Uint8Array): string {
  return Array.from(bytes, (b) => b.toString(16).padStart(2, "0")).join("");
}

function hexToBytes(hex: string): Uint8Array {
  const bytes = new Uint8Array(hex.length / 2);
  for (let i = 0; i < bytes.length; i++) {
    bytes[i] = parseInt(hex.slice(i * 2, i * 2 + 2), 16);
  }
  return bytes;
}

async function derivePbkdf2Hex(
  password: string,
  saltHex: string,
  iterations: number
): Promise<string> {
  const baseKey = await crypto.subtle.importKey(
    "raw",
    new TextEncoder().encode(password),
    "PBKDF2",
    false,
    ["deriveBits"]
  );
  const bits = await crypto.subtle.deriveBits(
    {
      name: "PBKDF2",
      salt: hexToBytes(saltHex),
      iterations,
      hash: "SHA-256",
    },
    baseKey,
    256
  );
  return bytesToHex(new Uint8Array(bits));
}

async function hashPassword(password: string): Promise<string> {
  const saltBytes = new Uint8Array(16);
  crypto.getRandomValues(saltBytes);
  const saltHex = bytesToHex(saltBytes);
  const derivedHex = await derivePbkdf2Hex(password, saltHex, PBKDF2_ITERATIONS);
  return `pbkdf2:${PBKDF2_ITERATIONS}:${saltHex}:${derivedHex}`;
}

async function verifyPasswordHash(
  password: string,
  stored: string
): Promise<{ valid: boolean; needsUpgrade: boolean }> {
  if (stored.startsWith("pbkdf2:")) {
    const parts = stored.split(":");
    if (parts.length !== 4) return { valid: false, needsUpgrade: false };
    const iterations = Number(parts[1]);
    const saltHex = parts[2];
    const expectedHex = parts[3];
    if (!Number.isFinite(iterations) || iterations < 10_000 || iterations > 200_000) {
      return { valid: false, needsUpgrade: false };
    }
    const actualHex = await derivePbkdf2Hex(password, saltHex, iterations);
    const valid = await verifyToken(actualHex, expectedHex);
    return { valid, needsUpgrade: valid && iterations > PBKDF2_ITERATIONS };
  }

  // Legacy salted SHA-256 fallback (auto-upgraded to PBKDF2 on successful login)
  const parts = stored.split(":");
  if (parts.length !== 2) return { valid: false, needsUpgrade: false };
  const [salt, expectedHex] = parts;
  const digest = await crypto.subtle.digest(
    "SHA-256",
    new TextEncoder().encode(`${salt}:${password}`)
  );
  const actualHex = bytesToHex(new Uint8Array(digest));
  const valid = await verifyToken(actualHex, expectedHex);
  return { valid, needsUpgrade: valid };
}

async function signSessionToken(secret: string): Promise<string> {
  const exp = Date.now() + SESSION_TTL_SECONDS * 1000;
  const payload = `cb_sess.${exp}`;
  const key = await crypto.subtle.importKey(
    "raw",
    new TextEncoder().encode(secret),
    { name: "HMAC", hash: "SHA-256" },
    false,
    ["sign"]
  );
  const sig = await crypto.subtle.sign("HMAC", key, new TextEncoder().encode(payload));
  return `${payload}.${bytesToHex(new Uint8Array(sig))}`;
}

async function verifySessionToken(token: string, secret: string): Promise<boolean> {
  if (!token.startsWith("cb_sess.")) return false;
  const parts = token.split(".");
  if (parts.length !== 3) return false;
  const exp = Number(parts[1]);
  if (!Number.isFinite(exp) || exp < Date.now()) return false;
  const payload = `${parts[0]}.${parts[1]}`;
  const key = await crypto.subtle.importKey(
    "raw",
    new TextEncoder().encode(secret),
    { name: "HMAC", hash: "SHA-256" },
    false,
    ["sign"]
  );
  const expectedSig = await crypto.subtle.sign("HMAC", key, new TextEncoder().encode(payload));
  return verifyToken(parts[2], bytesToHex(new Uint8Array(expectedSig)));
}

async function getSetting(env: Env, key: string): Promise<string | null> {
  const row = await env.DB.prepare("SELECT value FROM settings WHERE key = ?")
    .bind(key)
    .first<{ value: string }>();
  return row?.value ?? null;
}

async function setSetting(env: Env, key: string, value: string): Promise<void> {
  await env.DB.prepare(
    `INSERT INTO settings (key, value, updated_at) VALUES (?, ?, ?)
     ON CONFLICT(key) DO UPDATE SET value = excluded.value, updated_at = excluded.updated_at`
  )
    .bind(key, value, Date.now())
    .run();
}

async function insertSettingIfAbsent(env: Env, key: string, value: string): Promise<boolean> {
  const res = await env.DB.prepare(
    `INSERT INTO settings (key, value, updated_at) VALUES (?, ?, ?)
     ON CONFLICT(key) DO NOTHING`
  )
    .bind(key, value, Date.now())
    .run();
  return Boolean(res.meta.changes && res.meta.changes > 0);
}

async function getSettingsMap(env: Env, keys: string[]): Promise<Record<string, string>> {
  const placeholders = keys.map(() => "?").join(",");
  const res = await env.DB.prepare(
    `SELECT key, value FROM settings WHERE key IN (${placeholders})`
  )
    .bind(...keys)
    .all<{ key: string; value: string }>();
  const map: Record<string, string> = {};
  for (const row of res.results) {
    map[row.key] = row.value;
  }
  return map;
}

function generateRandomHex(byteLen: number): string {
  const bytes = new Uint8Array(byteLen);
  crypto.getRandomValues(bytes);
  return bytesToHex(bytes);
}

async function getOrCreateSessionSecret(env: Env): Promise<string> {
  const existing = await getSetting(env, "session_secret");
  if (existing) return existing;
  const created = generateRandomHex(32);
  await insertSettingIfAbsent(env, "session_secret", created);
  return (await getSetting(env, "session_secret")) || created;
}

async function rotateSessionSecret(env: Env): Promise<string> {
  const rotated = generateRandomHex(32);
  await setSetting(env, "session_secret", rotated);
  return rotated;
}

async function getOrCreateApiToken(env: Env): Promise<string> {
  const existing = await getSetting(env, "api_token");
  if (existing) return existing;
  const created = generateRandomHex(16);
  await insertSettingIfAbsent(env, "api_token", created);
  return (await getSetting(env, "api_token")) || created;
}

function extractHeaderToken(request: Request): string {
  const auth = request.headers.get("Authorization")?.trim();
  if (auth) {
    if (auth.toLowerCase().startsWith("bearer ")) {
      return auth.slice(7).trim();
    }
    return auth;
  }
  const headerToken = request.headers.get("X-Api-Token");
  return headerToken ? headerToken.trim() : "";
}

function isSameOriginMutation(request: Request, url: URL): boolean {
  if (request.method === "GET" || request.method === "HEAD" || request.method === "OPTIONS") {
    return true;
  }
  if (extractHeaderToken(request)) {
    return true;
  }
  const origin = request.headers.get("Origin");
  if (origin) {
    return origin === url.origin;
  }
  const secFetchSite = request.headers.get("Sec-Fetch-Site");
  if (secFetchSite && secFetchSite !== "same-origin" && secFetchSite !== "none") {
    return false;
  }
  return true;
}

async function isSessionAuthorized(request: Request, url: URL, env: Env): Promise<boolean> {
  if (!isSameOriginMutation(request, url)) return false;
  const secret = await getSetting(env, "session_secret");
  if (!secret) return false;
  const cookieToken = parseCookie(request, SESSION_COOKIE_NAME);
  if (cookieToken && (await verifySessionToken(cookieToken, secret))) {
    return true;
  }
  const headerToken = extractHeaderToken(request);
  if (headerToken && (await verifySessionToken(headerToken, secret))) {
    return true;
  }
  return false;
}

async function isCollectAuthorized(request: Request, url: URL, env: Env): Promise<boolean> {
  const settings = await getSettingsMap(env, ["session_secret", "api_token"]);
  const headerToken = extractHeaderToken(request);
  if (headerToken) {
    if (settings.session_secret && (await verifySessionToken(headerToken, settings.session_secret))) {
      return true;
    }
    if (settings.api_token && (await verifyToken(headerToken, settings.api_token))) {
      return true;
    }
    return false;
  }
  if (!isSameOriginMutation(request, url)) return false;
  const cookieToken = parseCookie(request, SESSION_COOKIE_NAME);
  if (
    cookieToken &&
    settings.session_secret &&
    (await verifySessionToken(cookieToken, settings.session_secret))
  ) {
    return true;
  }
  return false;
}

function decodeBase64(base64: string): { bytes: Uint8Array; mime: string } {
  let mime = "";
  let raw = base64.trim();

  const dataUrlMatch = raw.match(/^data:(image\/[a-zA-Z0-9.+-]+);base64,(.+)$/s);
  if (dataUrlMatch) {
    mime = dataUrlMatch[1];
    raw = dataUrlMatch[2];
  }

  raw = raw.replace(/\s+/g, "");
  if (!/^[A-Za-z0-9+/]*={0,2}$/.test(raw)) {
    throw new Error("Invalid base64");
  }
  const buf = Buffer.from(raw, "base64");
  return { bytes: new Uint8Array(buf.buffer, buf.byteOffset, buf.byteLength), mime };
}

function isAutoGeneratedTitle(title: string, url: string | null): boolean {
  const trimmed = title.trim();
  if (!trimmed || trimmed === "手机截图" || trimmed === "未命名收藏") {
    return true;
  }
  if (/^https?:\/\//i.test(trimmed)) {
    return true;
  }
  if (url) {
    try {
      const host = new URL(url).hostname.replace(/^www\./, "").toLowerCase();
      if (trimmed.toLowerCase() === host) return true;
    } catch {
      // ignore
    }
  }
  return false;
}

const COLLECT_CORS_HEADERS: Record<string, string> = {
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Methods": "GET, POST, OPTIONS",
  "Access-Control-Allow-Headers": "Content-Type, Authorization, X-API-Token",
  "Access-Control-Max-Age": "86400",
};

function withCollectCors(response: Response): Response {
  const headers = new Headers(response.headers);
  for (const [k, v] of Object.entries(COLLECT_CORS_HEADERS)) {
    headers.set(k, v);
  }
  return new Response(response.body, {
    status: response.status,
    statusText: response.statusText,
    headers,
  });
}

async function runItemEnrichment(
  env: Env,
  id: string,
  isManual = false,
  clientExcerpt = ""
): Promise<{ found: boolean; aiSucceeded: boolean; emptyContent: boolean }> {
  const row = await env.DB.prepare(`SELECT ${ITEM_SELECT_COLUMNS} FROM items WHERE id = ?`)
    .bind(id)
    .first<ItemRow>();

  if (!row) return { found: false, aiSucceeded: false, emptyContent: false };

  const baseAttempts = isManual ? 0 : Number(row.ai_attempts || 0);
  const nextAttempts = baseAttempts + 1;

  let nextTitle = row.title;
  let nextSummary = row.ai_summary;
  let nextOcr = row.ai_ocr;
  let nextTags = row.tags;
  let nextCover = row.cover_url || "";
  let aiSucceeded = false;
  let emptyContent = false;

  let imgBytes: Uint8Array | null = null;
  let imgMime = row.image_mime || "image/jpeg";
  if (row.has_image) {
    const imgRow = await env.DB.prepare("SELECT mime, data FROM item_images WHERE item_id = ?")
      .bind(id)
      .first<ImageRow>();
    imgBytes = toUint8Array(imgRow?.data ?? null);
    if (imgRow?.mime) imgMime = imgRow.mime;
  }

  const canReplaceTitle = isAutoGeneratedTitle(row.title, row.url);

  if (imgBytes && imgBytes.byteLength > 0) {
    const ai = await analyzeImageWithAI(env, {
      bytes: imgBytes,
      mime: imgMime,
      title: row.title,
      note: row.note,
    });
    if (ai && (ai.summary || ai.ocr)) {
      aiSucceeded = true;
      if (ai.title && canReplaceTitle) {
        nextTitle = ai.title;
      }
      if (ai.summary) nextSummary = ai.summary;
      if (ai.ocr) nextOcr = ai.ocr;
      if (!nextTags && ai.tags.length > 0) {
        nextTags = normalizeTags(ai.tags.join(","));
      }
    }
  } else {
    let excerpt = clientExcerpt.trim().slice(0, 2400);
    if (row.url && (!excerpt || !nextCover || canReplaceTitle)) {
      const meta = await fetchPageMetadata(row.url);
      if (meta.title && canReplaceTitle) {
        nextTitle = meta.title;
      }
      if (meta.coverUrl && !nextCover) {
        nextCover = meta.coverUrl;
      }
      if (!excerpt && meta.excerpt) {
        excerpt = meta.excerpt;
      }
    }

    const hasMeaningfulText =
      Boolean(excerpt.trim()) ||
      Boolean(row.note.trim()) ||
      !isAutoGeneratedTitle(nextTitle, row.url);

    if (!hasMeaningfulText) {
      emptyContent = true;
    } else {
      const ai = await analyzeTextOrLinkWithAI(env, {
        title: nextTitle,
        url: row.url,
        excerpt,
        note: row.note,
      });
      if (ai && ai.summary) {
        aiSucceeded = true;
        nextSummary = ai.summary;
        if (!nextTags && ai.tags.length > 0) {
          nextTags = normalizeTags(ai.tags.join(","));
        }
      }
    }
  }

  const alreadyHasAiResult = Boolean(nextSummary || nextOcr);
  const nextAiStatus: "done" | "pending" | "failed" =
    aiSucceeded || alreadyHasAiResult
      ? "done"
      : nextAttempts >= MAX_AI_ATTEMPTS
        ? "failed"
        : "pending";

  // Conditional update so concurrent user edits to title/tags are never overwritten by background AI
  await env.DB.prepare(
    `UPDATE items
     SET title = CASE WHEN title = ? THEN ? ELSE title END,
         ai_summary = ?,
         ai_ocr = ?,
         ai_status = ?,
         ai_attempts = ?,
         cover_url = CASE WHEN ? != '' THEN ? ELSE cover_url END,
         tags = CASE WHEN tags = '' THEN ? ELSE tags END,
         updated_at = ?
     WHERE id = ?`
  )
    .bind(
      row.title,
      nextTitle,
      nextSummary,
      nextOcr,
      nextAiStatus,
      nextAttempts,
      nextCover,
      nextCover,
      nextTags,
      Date.now(),
      id
    )
    .run();

  return { found: true, aiSucceeded, emptyContent };
}

async function sha256Hex(data: Uint8Array | string): Promise<string> {
  const bytes = typeof data === "string" ? new TextEncoder().encode(data) : data;
  const digest = await crypto.subtle.digest("SHA-256", bytes);
  return bytesToHex(new Uint8Array(digest));
}

async function computeContentHash(input: {
  url: string | null;
  imageBytes: Uint8Array | null;
  title: string;
  note: string;
}): Promise<string> {
  if (input.url) {
    return `url:${await sha256Hex(normalizeUrlForDedup(input.url))}`;
  }
  if (input.imageBytes && input.imageBytes.byteLength > 0) {
    return `img:${await sha256Hex(input.imageBytes)}`;
  }
  const textPayload = `${input.title.trim()}\n${input.note.trim()}`.trim();
  return `txt:${await sha256Hex(textPayload)}`;
}

async function backfillLegacyUrlHashesOnce(env: Env): Promise<void> {
  if (hashMigratedInIsolate) return;
  const done = await getSetting(env, "hash_v2_migrated");
  if (done) {
    hashMigratedInIsolate = true;
    return;
  }

  let cursorId = "";
  while (true) {
    const rows = await env.DB.prepare(
      `SELECT id, url, content_hash FROM items
       WHERE url IS NOT NULL AND url != '' AND id > ?
       ORDER BY id ASC
       LIMIT 200`
    )
      .bind(cursorId)
      .all<{ id: string; url: string; content_hash: string }>();

    if (rows.results.length === 0) break;
    cursorId = rows.results[rows.results.length - 1].id;

    const updates = [];
    for (const row of rows.results) {
      const freshHash = `url:${await sha256Hex(normalizeUrlForDedup(row.url))}`;
      if (freshHash !== row.content_hash) {
        updates.push(
          env.DB.prepare("UPDATE OR IGNORE items SET content_hash = ? WHERE id = ?").bind(
            freshHash,
            row.id
          )
        );
      }
    }
    if (updates.length > 0) {
      await env.DB.batch(updates);
    }
    if (rows.results.length < 200) break;
  }

  await setSetting(env, "hash_v2_migrated", "1");
  hashMigratedInIsolate = true;
}

function validateUploadedImage(bytes: Uint8Array): { mime: string | null; error: Response | null } {
  if (bytes.byteLength > MAX_IMAGE_BYTES) {
    return {
      mime: null,
      error: jsonResponse(
        {
          error: `图片过大 (${Math.round(bytes.byteLength / 1024)} KB)，上限为 ${Math.round(MAX_IMAGE_BYTES / 1024)} KB。请在快捷指令中将宽度设为 1080 并转换为 JPEG。`,
        },
        413
      ),
    };
  }
  if (isHeicBytes(bytes)) {
    return {
      mime: null,
      error: jsonResponse({ error: HEIC_REJECT_MSG }, 415),
    };
  }
  const safeMime = resolveSafeImageMime(bytes);
  if (!safeMime) {
    return {
      mime: null,
      error: jsonResponse({ error: "不支持的图片格式（仅支持 JPEG/PNG/GIF/WEBP/AVIF）" }, 415),
    };
  }
  return { mime: safeMime, error: null };
}

async function handleCollect(
  request: Request,
  env: Env,
  ctx: ExecutionContext
): Promise<Response> {
  let rawBytes: Uint8Array;
  try {
    rawBytes = await readBodyBytesWithLimit(request, MAX_REQUEST_BODY_BYTES);
  } catch (err) {
    if (err instanceof PayloadTooLargeError) {
      return jsonResponse({ error: "请求内容过大（上限 1.5 MB）" }, 413);
    }
    throw err;
  }

  const rawContentType = request.headers.get("content-type") ?? "";
  const contentType = rawContentType.toLowerCase();

  let rawUrl = "";
  let rawText = "";
  let rawTitle = "";
  let rawNote = "";
  let rawTags = "";
  let rawCoverUrl = "";
  let rawExcerpt = "";
  let imageBytes: Uint8Array | null = null;
  let imageMime: string | null = null;

  if (contentType.includes("multipart/form-data")) {
    let form: FormData;
    try {
      form = await new Response(rawBytes, {
        headers: { "Content-Type": rawContentType },
      }).formData();
    } catch {
      return jsonResponse({ error: "无效的表单数据格式" }, 400);
    }
    rawUrl = String(form.get("url") ?? "").slice(0, 2048);
    rawText = String(form.get("text") ?? form.get("content") ?? "").slice(0, 20_000);
    rawTitle = String(form.get("title") ?? "").slice(0, 300);
    rawNote = String(form.get("note") ?? "").slice(0, 10_000);
    rawTags = String(form.get("tags") ?? "").slice(0, 500);
    rawCoverUrl = String(form.get("cover_url") ?? "").slice(0, 2048);
    rawExcerpt = String(form.get("excerpt") ?? "").slice(0, 4000);

    let fileEntry = form.get("image") ?? form.get("file") ?? form.get("photo");
    if (!fileEntry || typeof fileEntry === "string") {
      for (const [, val] of form.entries()) {
        if (typeof val !== "string") {
          fileEntry = val;
          break;
        }
      }
    }
    if (fileEntry && typeof fileEntry !== "string") {
      if (fileEntry.size > MAX_IMAGE_BYTES) {
        return jsonResponse(
          {
            error: `图片过大 (${Math.round(fileEntry.size / 1024)} KB)，上限为 ${Math.round(MAX_IMAGE_BYTES / 1024)} KB。请在快捷指令中将宽度设为 1080 并转换为 JPEG。`,
          },
          413
        );
      }
      if (fileEntry.size > 0) {
        const bytes = new Uint8Array(await fileEntry.arrayBuffer());
        const check = validateUploadedImage(bytes);
        if (check.error) return check.error;
        imageBytes = bytes;
        imageMime = check.mime;
      }
    }
  } else if (contentType.includes("application/json")) {
    const bodyText = new TextDecoder().decode(rawBytes);
    let body: Record<string, unknown>;
    try {
      body = JSON.parse(bodyText) as Record<string, unknown>;
    } catch {
      return jsonResponse({ error: "无效的 JSON 格式" }, 400);
    }
    rawUrl = typeof body.url === "string" ? body.url.slice(0, 2048) : "";
    rawText =
      typeof body.text === "string"
        ? body.text.slice(0, 20_000)
        : typeof body.content === "string"
          ? body.content.slice(0, 20_000)
          : "";
    rawTitle = typeof body.title === "string" ? body.title.slice(0, 300) : "";
    rawNote = typeof body.note === "string" ? body.note.slice(0, 10_000) : "";
    rawTags = typeof body.tags === "string" ? body.tags.slice(0, 500) : "";
    rawCoverUrl = typeof body.cover_url === "string" ? body.cover_url.slice(0, 2048) : "";
    rawExcerpt = typeof body.excerpt === "string" ? body.excerpt.slice(0, 4000) : "";

    if (typeof body.image_base64 === "string" && body.image_base64.trim()) {
      let decoded: { bytes: Uint8Array; mime: string };
      try {
        decoded = decodeBase64(body.image_base64);
      } catch {
        return jsonResponse({ error: "image_base64 格式无效" }, 400);
      }
      const check = validateUploadedImage(decoded.bytes);
      if (check.error) return check.error;
      imageBytes = decoded.bytes;
      imageMime = check.mime;
    }
  } else if (
    contentType.startsWith("image/") ||
    contentType.includes("application/octet-stream") ||
    !contentType
  ) {
    if (
      contentType.startsWith("image/") ||
      detectImageMimeFromBytes(rawBytes) ||
      isHeicBytes(rawBytes)
    ) {
      if (rawBytes.byteLength > 0) {
        const check = validateUploadedImage(rawBytes);
        if (check.error) return check.error;
        imageBytes = rawBytes;
        imageMime = check.mime;
      }
    } else {
      rawText = new TextDecoder().decode(rawBytes).slice(0, 20_000);
    }
  } else {
    rawText = new TextDecoder().decode(rawBytes).slice(0, 20_000);
  }

  const hasImage = Boolean(imageBytes && imageBytes.byteLength > 0);
  if (!hasImage && !rawUrl.trim() && !rawText.trim() && !rawTitle.trim() && !rawNote.trim()) {
    return jsonResponse({ error: "提交内容不能为空（请传入 url、text 或 image）" }, 400);
  }

  const parsed = parseShareInput({
    url: rawUrl,
    text: rawText,
    title: rawTitle,
    note: rawNote,
    hasImage,
  });

  // Expand known short links (xhslink.com, b23.tv, v.douyin.com, t.co) via fast header-only redirect check
  if (parsed.url) {
    const expanded = await expandShortUrl(parsed.url);
    if (expanded !== parsed.url) {
      const oldHost = (() => {
        try {
          return new URL(parsed.url).hostname.replace(/^www\./, "");
        } catch {
          return "";
        }
      })();
      parsed.url = expanded;
      parsed.platform = detectPlatform(expanded, hasImage);
      if (parsed.title === oldHost) {
        try {
          parsed.title = new URL(expanded).hostname.replace(/^www\./, "");
        } catch {
          // keep
        }
      }
    }
  }

  const itemType: "link" | "image" | "text" = hasImage
    ? "image"
    : parsed.url
      ? "link"
      : "text";

  const contentHash = await computeContentHash({
    url: parsed.url,
    imageBytes,
    title: parsed.title,
    note: parsed.note,
  });

  // Ensure legacy rows have normalized hashes before dedup check (1-time migration cached per isolate)
  await backfillLegacyUrlHashesOnce(env);

  const id = crypto.randomUUID();
  const now = Date.now();
  const normalizedTags = normalizeTags(rawTags);
  const trimmedCover = rawCoverUrl.trim();
  const safeCoverUrl = trimmedCover
    ? (sanitizeHttpUrl(trimmedCover.replace(/^http:\/\//i, "https://")) ??
        sanitizeHttpUrl(trimmedCover) ??
        "")
    : "";
  const clientExcerpt = rawExcerpt.trim().slice(0, 2400);

  // Atomic race-free insert using UNIQUE INDEX on content_hash (INSERT OR IGNORE prevents TOCTOU duplicate writes)
  const insertRes = await env.DB.prepare(
    `INSERT OR IGNORE INTO items (id, type, platform, url, title, note, tags, ai_summary, ai_ocr, ai_status, ai_attempts, cover_url, image_mime, has_image, content_hash, status, created_at, updated_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, '', '', 'pending', 0, ?, ?, ?, ?, 'unread', ?, ?)`
  )
    .bind(
      id,
      itemType,
      parsed.platform,
      parsed.url,
      parsed.title,
      parsed.note,
      normalizedTags,
      safeCoverUrl,
      imageMime,
      hasImage ? 1 : 0,
      contentHash,
      now,
      now
    )
    .run();

  if (!insertRes.meta.changes) {
    let existing = await env.DB.prepare(
      `SELECT ${ITEM_SELECT_COLUMNS} FROM items WHERE content_hash = ? LIMIT 1`
    )
      .bind(contentHash)
      .first<ItemRow>();

    if (existing) {
      const upgradeTitle =
        !isAutoGeneratedTitle(parsed.title, parsed.url) &&
        isAutoGeneratedTitle(existing.title, existing.url)
          ? parsed.title
          : existing.title;
      const upgradeCover = !existing.cover_url && safeCoverUrl ? safeCoverUrl : existing.cover_url;
      const upgradeNote = !existing.note && parsed.note ? parsed.note : existing.note;
      const upgradeTags = !existing.tags && normalizedTags ? normalizedTags : existing.tags;
      const titleUpgraded = upgradeTitle !== existing.title;
      const metadataUpgraded =
        titleUpgraded ||
        upgradeCover !== existing.cover_url ||
        upgradeNote !== existing.note ||
        upgradeTags !== existing.tags;

      if (metadataUpgraded) {
        await env.DB.prepare(
          `UPDATE items SET title = ?, cover_url = ?, note = ?, tags = ?, updated_at = ? WHERE id = ?`
        )
          .bind(upgradeTitle, upgradeCover, upgradeNote, upgradeTags, now, existing.id)
          .run();
        existing = {
          ...existing,
          title: upgradeTitle,
          cover_url: upgradeCover,
          note: upgradeNote,
          tags: upgradeTags,
        };
      }
      if (!existing.ai_summary && (clientExcerpt || titleUpgraded)) {
        ctx.waitUntil(runItemEnrichment(env, existing.id, false, clientExcerpt));
      }
    }

    console.log(
      JSON.stringify({
        message: "item_duplicate_skipped",
        existingId: existing?.id ?? null,
        type: itemType,
      })
    );
    return jsonResponse(
      {
        ok: true,
        duplicate: true,
        message: "该内容已收藏过，未重复保存",
        item: existing ? { ...existing, has_image: Boolean(existing.has_image) } : null,
      },
      200
    );
  }

  if (hasImage && imageBytes) {
    await env.DB.prepare(
      `INSERT INTO item_images (item_id, mime, byte_size, data) VALUES (?, ?, ?, ?)`
    )
      .bind(id, imageMime || "image/jpeg", imageBytes.byteLength, imageBytes)
      .run();
  }

  console.log(
    JSON.stringify({
      message: "item_collected",
      id,
      type: itemType,
      platform: parsed.platform,
      hasImage,
    })
  );

  ctx.waitUntil(runItemEnrichment(env, id, false, clientExcerpt));

  return jsonResponse(
    {
      ok: true,
      item: {
        id,
        type: itemType,
        platform: parsed.platform,
        url: parsed.url,
        title: parsed.title,
        note: parsed.note,
        tags: normalizedTags,
        ai_summary: "",
        ai_ocr: "",
        ai_status: "pending",
        ai_attempts: 0,
        cover_url: safeCoverUrl,
        has_image: hasImage,
        status: "unread",
        created_at: now,
        updated_at: now,
      },
    },
    201
  );
}

async function handleListItems(url: URL, env: Env): Promise<Response> {
  const status = url.searchParams.get("status") ?? "unread";
  const platform = url.searchParams.get("platform") ?? "all";
  const tag = (url.searchParams.get("tag") ?? "").trim();
  const q = (url.searchParams.get("q") ?? "").trim();
  const limit = Math.min(Math.max(Number(url.searchParams.get("limit") ?? 40), 1), 100);
  const offset = Math.max(Number(url.searchParams.get("offset") ?? 0), 0);

  const conditions: string[] = [];
  const params: unknown[] = [];

  if (status === "unread" || status === "archived") {
    conditions.push("status = ?");
    params.push(status);
  }
  if (platform && platform !== "all") {
    conditions.push("platform = ?");
    params.push(platform);
  }
  if (tag) {
    conditions.push("(',' || tags || ',') LIKE ? ESCAPE '\\'");
    params.push(`%,${escapeSqlLike(tag)},%`);
  }
  if (q) {
    const like = `%${escapeSqlLike(q)}%`;
    conditions.push(
      "(title LIKE ? ESCAPE '\\' OR note LIKE ? ESCAPE '\\' OR url LIKE ? ESCAPE '\\' OR tags LIKE ? ESCAPE '\\' OR ai_summary LIKE ? ESCAPE '\\' OR ai_ocr LIKE ? ESCAPE '\\')"
    );
    params.push(like, like, like, like, like, like);
  }

  const whereClause = conditions.length > 0 ? `WHERE ${conditions.join(" AND ")}` : "";

  const listQuery = env.DB.prepare(
    `SELECT ${ITEM_SELECT_COLUMNS}
     FROM items
     ${whereClause}
     ORDER BY created_at DESC
     LIMIT ? OFFSET ?`
  ).bind(...params, limit + 1, offset);

  if (offset > 0) {
    const listRes = await listQuery.all();
    const rawRows = listRes.results as unknown as ItemRow[];
    const hasMore = rawRows.length > limit;
    const rows = rawRows.slice(0, limit).map((row) => ({
      ...row,
      has_image: Boolean(row.has_image),
    }));
    return jsonResponse({
      items: rows,
      has_more: hasMore,
      counts: null,
    });
  }

  const totalQuery = env.DB.prepare(
    `SELECT COUNT(*) AS count FROM items ${whereClause}`
  ).bind(...params);

  const statusCountsQuery = env.DB.prepare(
    `SELECT status, COUNT(*) AS count FROM items GROUP BY status`
  );

  const hasStatusFilter = status === "unread" || status === "archived";

  const platformCountsQuery = hasStatusFilter
    ? env.DB.prepare(
        `SELECT platform, COUNT(*) AS count FROM items WHERE status = ? GROUP BY platform`
      ).bind(status)
    : env.DB.prepare(`SELECT platform, COUNT(*) AS count FROM items GROUP BY platform`);

  const tagsQuery = hasStatusFilter
    ? env.DB.prepare(`SELECT tags FROM items WHERE status = ? AND tags != ''`).bind(status)
    : env.DB.prepare(`SELECT tags FROM items WHERE tags != ''`);

  const [listRes, totalRes, statusRes, platformRes, tagsRes] = await env.DB.batch([
    listQuery,
    totalQuery,
    statusCountsQuery,
    platformCountsQuery,
    tagsQuery,
  ]);

  const rawRows = listRes.results as unknown as ItemRow[];
  const hasMore = rawRows.length > limit;
  const rows = rawRows.slice(0, limit).map((row) => ({
    ...row,
    has_image: Boolean(row.has_image),
  }));

  const total = Number(
    (totalRes.results[0] as { count?: number } | undefined)?.count ?? rows.length
  );

  const statusCounts: Record<string, number> = { unread: 0, archived: 0, all: 0 };
  for (const r of statusRes.results as Array<{ status: string; count: number }>) {
    statusCounts[r.status] = Number(r.count);
    statusCounts.all += Number(r.count);
  }

  const platformCounts: Record<string, number> = {};
  for (const r of platformRes.results as Array<{ platform: string; count: number }>) {
    platformCounts[r.platform] = Number(r.count);
  }

  const tagCounts: Record<string, number> = {};
  for (const r of tagsRes.results as Array<{ tags: string }>) {
    for (const t of r.tags.split(",")) {
      const clean = t.trim();
      if (clean) tagCounts[clean] = (tagCounts[clean] ?? 0) + 1;
    }
  }

  return jsonResponse({
    items: rows,
    total,
    has_more: hasMore,
    counts: {
      status: statusCounts,
      platform: platformCounts,
      tags: tagCounts,
    },
  });
}

async function handleGetImage(id: string, env: Env): Promise<Response> {
  const row = await env.DB.prepare("SELECT mime, data FROM item_images WHERE item_id = ?")
    .bind(id)
    .first<ImageRow>();

  const bytes = toUint8Array(row?.data ?? null);
  if (!row || !bytes) {
    return jsonResponse({ error: "Image not found" }, 404);
  }

  const safeMime = resolveSafeImageMime(bytes) || "application/octet-stream";

  return new Response(bytes, {
    headers: {
      "Content-Type": safeMime,
      "Cache-Control": "private, max-age=86400",
      "X-Content-Type-Options": "nosniff",
    },
  });
}

function parseSemver(ver: string): [number, number, number] {
  const cleaned = ver.trim().replace(/^v/i, "").split("-")[0] ?? "";
  const parts = cleaned.split(".").map((n) => Number.parseInt(n, 10));
  return [
    Number.isFinite(parts[0]) ? parts[0] : 0,
    Number.isFinite(parts[1]) ? parts[1] : 0,
    Number.isFinite(parts[2]) ? parts[2] : 0,
  ];
}

function isNewerVersion(latest: string, current: string): boolean {
  const a = parseSemver(latest);
  const b = parseSemver(current);
  for (let i = 0; i < 3; i += 1) {
    if (a[i] !== b[i]) return a[i] > b[i];
  }
  return false;
}

async function handleCheckVersion(url: URL, ctx: ExecutionContext): Promise<Response> {
  const force = url.searchParams.get("force") === "1";
  const cache = caches.default;
  const cacheKey = new Request(`https://clipbox-version.cache/${UPSTREAM_REPO}/latest`, {
    method: "GET",
  });

  if (!force) {
    const cached = await cache.match(cacheKey);
    if (cached) {
      return cached;
    }
  }

  const controller = new AbortController();
  const timeout = setTimeout(() => controller.abort(), 4500);
  try {
    // Use github.com redirect instead of api.github.com to avoid shared Workers IP 60/hr rate limit
    const res = await fetch(`https://github.com/${UPSTREAM_REPO}/releases/latest`, {
      method: "GET",
      redirect: "manual",
      signal: controller.signal,
      headers: {
        "User-Agent": `ClipBox/${APP_VERSION}`,
      },
    });
    await res.body?.cancel();

    const location = res.headers.get("location") ?? "";
    const tagMatch = location.match(/\/releases\/tag\/([^/?#]+)/i);

    let payload: {
      current_version: string;
      latest_version: string | null;
      has_update: boolean;
      release_url: string;
      status: "ok" | "no_release" | "error";
    };

    if (res.status >= 300 && res.status < 400 && tagMatch?.[1]) {
      const latestTag = decodeURIComponent(tagMatch[1]).trim();
      const latestVersion = latestTag.replace(/^v/i, "") || APP_VERSION;
      const hasUpdate = isNewerVersion(latestVersion, APP_VERSION);
      payload = {
        current_version: APP_VERSION,
        latest_version: latestVersion,
        has_update: hasUpdate,
        release_url: `${RELEASES_URL}/tag/${encodeURIComponent(latestTag)}`,
        status: "ok",
      };
    } else if (
      res.status === 404 ||
      (res.status >= 300 && res.status < 400 && location.includes("/releases")) ||
      res.status === 200
    ) {
      payload = {
        current_version: APP_VERSION,
        latest_version: APP_VERSION,
        has_update: false,
        release_url: RELEASES_URL,
        status: "no_release",
      };
    } else {
      return jsonResponse({
        current_version: APP_VERSION,
        latest_version: null,
        has_update: false,
        release_url: RELEASES_URL,
        status: "error",
      });
    }

    const resp = new Response(JSON.stringify(payload), {
      status: 200,
      headers: {
        "Content-Type": "application/json",
        "Cache-Control": "public, max-age=21600",
        "X-Content-Type-Options": "nosniff",
      },
    });
    ctx.waitUntil(cache.put(cacheKey, resp.clone()));
    return jsonResponse(payload);
  } catch {
    return jsonResponse({
      current_version: APP_VERSION,
      latest_version: null,
      has_update: false,
      release_url: RELEASES_URL,
      status: "error",
    });
  } finally {
    clearTimeout(timeout);
  }
}

async function handleGetCover(id: string, env: Env, ctx: ExecutionContext): Promise<Response> {
  const row = await env.DB.prepare("SELECT cover_url FROM items WHERE id = ?")
    .bind(id)
    .first<{ cover_url: string }>();

  if (!row?.cover_url) {
    return jsonResponse({ error: "Cover not found" }, 404);
  }

  const cache = caches.default;
  const cacheKey = new Request(
    `https://clipbox-cover.cache/${encodeURIComponent(row.cover_url)}`,
    { method: "GET" }
  );

  const cached = await cache.match(cacheKey);
  if (cached) {
    const cachedHeaders = new Headers(cached.headers);
    cachedHeaders.set("Cache-Control", "private, max-age=86400");
    cachedHeaders.set("X-Content-Type-Options", "nosniff");
    return new Response(cached.body, { status: cached.status, headers: cachedHeaders });
  }

  const controller = new AbortController();
  const timeout = setTimeout(() => controller.abort(), 5000);
  try {
    const fetched = await safeFetch(
      row.cover_url,
      {
        method: "GET",
        signal: controller.signal,
        headers: {
          "User-Agent":
            "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36",
          Accept: "image/avif,image/webp,image/apng,image/*,*/*;q=0.8",
        },
      },
      3
    );
    if (!fetched || !fetched.response.ok || !fetched.response.body) {
      await fetched?.response.body?.cancel();
      return jsonResponse({ error: "Cover unavailable" }, 502);
    }
    const res = fetched.response;
    const resBody = res.body;
    if (!resBody) {
      return jsonResponse({ error: "Cover unavailable" }, 502);
    }
    const contentLength = Number(res.headers.get("content-length") || 0);
    if (contentLength > MAX_COVER_BYTES) {
      await resBody.cancel();
      return jsonResponse({ error: "Cover image too large" }, 502);
    }
    const contentType = (res.headers.get("content-type") || "").split(";")[0].trim().toLowerCase();
    if (!contentType.startsWith("image/") || contentType === "image/svg+xml") {
      await resBody.cancel();
      return jsonResponse({ error: "Cover is not a safe image" }, 502);
    }

    const [clientStream, cacheStream] = resBody.tee();
    const cacheResponse = new Response(cacheStream, {
      headers: {
        "Content-Type": contentType,
        "Cache-Control": "public, max-age=86400",
        "X-Content-Type-Options": "nosniff",
      },
    });
    ctx.waitUntil(cache.put(cacheKey, cacheResponse));

    return new Response(clientStream, {
      headers: {
        "Content-Type": contentType,
        "Cache-Control": "private, max-age=86400",
        "X-Content-Type-Options": "nosniff",
      },
    });
  } catch {
    return jsonResponse({ error: "Cover fetch failed" }, 502);
  } finally {
    clearTimeout(timeout);
  }
}

async function handleAnalyzeItem(id: string, env: Env): Promise<Response> {
  const result = await runItemEnrichment(env, id, true);
  if (!result.found) {
    return jsonResponse({ error: "Item not found" }, 404);
  }
  if (result.emptyContent) {
    return jsonResponse(
      {
        error: "该链接受目标平台防爬限制未能读取正文，请先「编辑」补充标题或备注后再点 AI 分析",
      },
      422
    );
  }
  if (!result.aiSucceeded) {
    return jsonResponse(
      {
        error: "AI 分析暂未返回结果（可能今日免费额度已用完，系统将在次日自动补跑）",
      },
      503
    );
  }

  const updated = await env.DB.prepare(`SELECT ${ITEM_SELECT_COLUMNS} FROM items WHERE id = ?`)
    .bind(id)
    .first<ItemRow>();

  if (!updated) {
    return jsonResponse({ error: "Item not found" }, 404);
  }

  return jsonResponse({
    ok: true,
    item: { ...updated, has_image: Boolean(updated.has_image) },
  });
}

async function handleUpdateItem(id: string, request: Request, env: Env): Promise<Response> {
  const body = await readJsonBody(request);
  const updates: string[] = [];
  const params: unknown[] = [];

  if (body.status === "unread" || body.status === "archived") {
    updates.push("status = ?");
    params.push(body.status);
  }
  if (typeof body.title === "string") {
    const trimmedTitle = body.title.trim().slice(0, 300);
    if (!trimmedTitle) {
      return jsonResponse({ error: "标题不能为空" }, 400);
    }
    updates.push("title = ?");
    params.push(trimmedTitle);
  }
  if (typeof body.note === "string") {
    updates.push("note = ?");
    params.push(body.note.trim().slice(0, 10_000));
  }
  if (typeof body.tags === "string") {
    updates.push("tags = ?");
    params.push(normalizeTags(body.tags));
  }

  if (updates.length === 0) {
    return jsonResponse({ error: "No valid fields to update" }, 400);
  }

  updates.push("updated_at = ?");
  params.push(Date.now());
  params.push(id);

  const res = await env.DB.prepare(`UPDATE items SET ${updates.join(", ")} WHERE id = ?`)
    .bind(...params)
    .run();

  if (!res.meta.changes) {
    return jsonResponse({ error: "Item not found" }, 404);
  }

  return jsonResponse({ ok: true });
}

async function handleBatchAction(request: Request, env: Env): Promise<Response> {
  const body = await readJsonBody(request);
  const action = body.action;
  const platform = typeof body.platform === "string" ? body.platform : "all";
  const tag = typeof body.tag === "string" ? body.tag.trim() : "";
  const q = typeof body.q === "string" ? body.q.trim() : "";

  if (action !== "mark_all_read" && action !== "clear_read") {
    return jsonResponse({ error: "Invalid batch action" }, 400);
  }

  const conditions: string[] = [
    action === "mark_all_read" ? "status = 'unread'" : "status = 'archived'",
  ];
  const params: unknown[] = [];

  if (platform && platform !== "all") {
    conditions.push("platform = ?");
    params.push(platform);
  }
  if (tag) {
    conditions.push("(',' || tags || ',') LIKE ? ESCAPE '\\'");
    params.push(`%,${escapeSqlLike(tag)},%`);
  }
  if (q) {
    const like = `%${escapeSqlLike(q)}%`;
    conditions.push(
      "(title LIKE ? ESCAPE '\\' OR note LIKE ? ESCAPE '\\' OR url LIKE ? ESCAPE '\\' OR tags LIKE ? ESCAPE '\\' OR ai_summary LIKE ? ESCAPE '\\' OR ai_ocr LIKE ? ESCAPE '\\')"
    );
    params.push(like, like, like, like, like, like);
  }

  const whereClause = `WHERE ${conditions.join(" AND ")}`;

  if (action === "mark_all_read") {
    const res = await env.DB.prepare(
      `UPDATE items SET status = 'archived', updated_at = ? ${whereClause}`
    )
      .bind(Date.now(), ...params)
      .run();
    return jsonResponse({ ok: true, count: res.meta.changes ?? 0 });
  }

  const deleteImagesStmt = env.DB.prepare(
    `DELETE FROM item_images WHERE item_id IN (SELECT id FROM items ${whereClause})`
  ).bind(...params);
  const deleteItemsStmt = env.DB.prepare(`DELETE FROM items ${whereClause}`).bind(...params);
  const [, itemsRes] = await env.DB.batch([deleteImagesStmt, deleteItemsStmt]);
  return jsonResponse({ ok: true, count: itemsRes.meta.changes ?? 0 });
}

async function handleDeleteItem(id: string, env: Env): Promise<Response> {
  const [, res] = await env.DB.batch([
    env.DB.prepare("DELETE FROM item_images WHERE item_id = ?").bind(id),
    env.DB.prepare("DELETE FROM items WHERE id = ?").bind(id),
  ]);
  if (!res.meta.changes) {
    return jsonResponse({ error: "Item not found" }, 404);
  }
  return jsonResponse({ ok: true });
}

function getClientIp(request: Request): string {
  return normalizeClientIp(request.headers.get("CF-Connecting-IP"));
}

async function getIpLockRemainingSeconds(env: Env, ip: string, now: number): Promise<number> {
  const row = await env.DB.prepare("SELECT locked_until FROM login_attempts WHERE ip = ?")
    .bind(ip)
    .first<{ locked_until: number }>();
  if (!row || row.locked_until <= now) return 0;
  return Math.ceil((row.locked_until - now) / 1000);
}

async function recordIpAuthFailure(
  env: Env,
  ctx: ExecutionContext,
  ip: string,
  now: number
): Promise<{ locked: boolean; remainingAttempts: number }> {
  const row = await env.DB.prepare(
    `INSERT INTO login_attempts (ip, fail_count, locked_until, updated_at)
     VALUES (?1, 1, 0, ?2)
     ON CONFLICT(ip) DO UPDATE SET
       fail_count = CASE
         WHEN login_attempts.locked_until > ?2 THEN login_attempts.fail_count
         WHEN login_attempts.fail_count + 1 >= ?3 THEN 0
         ELSE login_attempts.fail_count + 1
       END,
       locked_until = CASE
         WHEN login_attempts.locked_until > ?2 THEN login_attempts.locked_until
         WHEN login_attempts.fail_count + 1 >= ?3 THEN ?2 + ?4
         ELSE 0
       END,
       updated_at = ?2
     RETURNING fail_count, locked_until`
  )
    .bind(ip, now, MAX_LOGIN_FAILURES, LOGIN_LOCK_MS)
    .first<{ fail_count: number; locked_until: number }>();

  ctx.waitUntil(
    env.DB.prepare("DELETE FROM login_attempts WHERE updated_at < ?")
      .bind(now - 24 * 60 * 60 * 1000)
      .run()
  );

  const locked = Boolean(row && row.locked_until > now);
  const remainingAttempts = locked
    ? 0
    : Math.max(0, MAX_LOGIN_FAILURES - Number(row?.fail_count ?? 1));
  return { locked, remainingAttempts };
}

async function clearIpAuthFailures(env: Env, ip: string): Promise<void> {
  await env.DB.prepare("DELETE FROM login_attempts WHERE ip = ?").bind(ip).run();
}

async function retryPendingAiItems(env: Env): Promise<void> {
  const pending = await env.DB.prepare(
    `SELECT id FROM items
     WHERE ai_status = 'pending' AND ai_attempts < ?
     ORDER BY created_at DESC
     LIMIT ?`
  )
    .bind(MAX_AI_ATTEMPTS, CRON_AI_BATCH_LIMIT)
    .all<{ id: string }>();

  for (const row of pending.results) {
    try {
      await runItemEnrichment(env, row.id, false);
    } catch (err) {
      console.error(
        JSON.stringify({
          message: "cron_ai_retry_error",
          id: row.id,
          error: err instanceof Error ? err.message : String(err),
        })
      );
    }
  }
}

export default {
  async scheduled(_controller: ScheduledController, env: Env, ctx: ExecutionContext): Promise<void> {
    ctx.waitUntil(retryPendingAiItems(env));
  },

  async fetch(request: Request, env: Env, ctx: ExecutionContext): Promise<Response> {
    const url = new URL(request.url);

    if (!url.pathname.startsWith("/api/")) {
      return env.ASSETS.fetch(request);
    }

    try {
      if (url.pathname === "/api/health" && request.method === "GET") {
        return jsonResponse({ ok: true });
      }

      if (url.pathname === "/api/auth/status" && request.method === "GET") {
        const storedHash = await getSetting(env, "login_password_hash");
        return jsonResponse({ initialized: Boolean(storedHash) });
      }

      if (url.pathname === "/api/auth/logout" && request.method === "POST") {
        if (!isSameOriginMutation(request, url)) {
          return jsonResponse({ error: "Forbidden" }, 403);
        }
        return jsonResponse({ ok: true }, 200, {
          "Set-Cookie": buildSessionCookie("", url, 0),
        });
      }

      if (url.pathname === "/api/auth/setup" && request.method === "POST") {
        if (!isSameOriginMutation(request, url)) {
          return jsonResponse({ error: "Forbidden" }, 403);
        }

        const body = await readJsonBody(request);
        const password = typeof body.password === "string" ? body.password.trim() : "";
        if (password.length < 6) {
          return jsonResponse({ error: "登录密码长度至少需要 6 位" }, 400);
        }

        const hash = await hashPassword(password);
        const inserted = await insertSettingIfAbsent(env, "login_password_hash", hash);
        if (!inserted) {
          return jsonResponse({ error: "系统已完成初始化，请直接登录" }, 409);
        }

        const [sessionSecret, apiToken] = await Promise.all([
          getOrCreateSessionSecret(env),
          getOrCreateApiToken(env),
        ]);
        const sessionToken = await signSessionToken(sessionSecret);
        return jsonResponse({ ok: true, api_token: apiToken }, 201, {
          "Set-Cookie": buildSessionCookie(sessionToken, url),
        });
      }

      if (url.pathname === "/api/auth/login" && request.method === "POST") {
        if (!isSameOriginMutation(request, url)) {
          return jsonResponse({ error: "Forbidden" }, 403);
        }
        const storedHash = await getSetting(env, "login_password_hash");
        if (!storedHash) {
          return jsonResponse({ error: "尚未初始化，请先设置登录密码", needs_setup: true }, 400);
        }

        const now = Date.now();
        const clientIp = getClientIp(request);
        const waitSec = await getIpLockRemainingSeconds(env, clientIp, now);
        if (waitSec > 0) {
          return jsonResponse(
            { error: `当前 IP 登录失败次数过多，请 ${waitSec} 秒后再试` },
            429
          );
        }

        const body = await readJsonBody(request);
        const password = typeof body.password === "string" ? body.password.trim() : "";
        if (!password) {
          return jsonResponse({ error: "请输入访问密码" }, 400);
        }

        const check = await verifyPasswordHash(password, storedHash);
        if (!check.valid) {
          const failure = await recordIpAuthFailure(env, ctx, clientIp, now);
          if (failure.locked) {
            return jsonResponse({ error: "连续输错 5 次密码，当前 IP 已锁定 5 分钟" }, 429);
          }
          return jsonResponse(
            { error: `密码不正确（还可尝试 ${failure.remainingAttempts} 次）` },
            401
          );
        }

        ctx.waitUntil(clearIpAuthFailures(env, clientIp));
        if (check.needsUpgrade) {
          ctx.waitUntil(
            hashPassword(password).then((upgraded) =>
              setSetting(env, "login_password_hash", upgraded)
            )
          );
        }

        const sessionSecret = await getOrCreateSessionSecret(env);
        const sessionToken = await signSessionToken(sessionSecret);
        return jsonResponse({ ok: true }, 200, {
          "Set-Cookie": buildSessionCookie(sessionToken, url),
        });
      }

      if (url.pathname === "/api/collect") {
        if (request.method === "OPTIONS") {
          return new Response(null, { status: 204, headers: COLLECT_CORS_HEADERS });
        }
        if (request.method === "GET") {
          const hasHeaderToken = Boolean(extractHeaderToken(request));
          const canCollect = hasHeaderToken && (await isCollectAuthorized(request, url, env));
          if (!canCollect) {
            return withCollectCors(jsonResponse({ error: "API_TOKEN 无效或未授权" }, 401));
          }
          return withCollectCors(jsonResponse({ ok: true, version: APP_VERSION }));
        }
        if (request.method === "POST") {
          const canCollect = await isCollectAuthorized(request, url, env);
          if (!canCollect) {
            return withCollectCors(jsonResponse({ error: "API_TOKEN 无效或未授权" }, 401));
          }
          return withCollectCors(await handleCollect(request, env, ctx));
        }
      }

      const isAuthed = await isSessionAuthorized(request, url, env);
      if (!isAuthed) {
        return jsonResponse({ error: "Unauthorized" }, 401);
      }

      if (url.pathname === "/api/auth/verify" && request.method === "GET") {
        return jsonResponse({ ok: true });
      }

      if (url.pathname === "/api/version" && request.method === "GET") {
        return await handleCheckVersion(url, ctx);
      }

      if (url.pathname === "/api/settings" && request.method === "GET") {
        const [apiToken, itemCountRow, imgStatsRow] = await Promise.all([
          getOrCreateApiToken(env),
          env.DB.prepare("SELECT COUNT(*) AS item_count FROM items").first<{
            item_count: number;
          }>(),
          env.DB.prepare(
            "SELECT COUNT(*) AS image_count, COALESCE(SUM(byte_size), 0) AS image_bytes FROM item_images"
          ).first<{ image_count: number; image_bytes: number }>(),
        ]);
        return jsonResponse({
          app_version: APP_VERSION,
          api_token: apiToken,
          storage: {
            item_count: Number(itemCountRow?.item_count ?? 0),
            image_count: Number(imgStatsRow?.image_count ?? 0),
            image_bytes: Number(imgStatsRow?.image_bytes ?? 0),
            limit_bytes: 500 * 1024 * 1024,
          },
        });
      }

      if (url.pathname === "/api/settings" && request.method === "PATCH") {
        const body = await readJsonBody(request);
        let changed = false;
        let newCookieHeader: string | undefined;

        if (typeof body.new_password === "string") {
          const currentPassword =
            typeof body.current_password === "string" ? body.current_password.trim() : "";
          const nextPassword = body.new_password.trim();

          if (!currentPassword) {
            return jsonResponse({ error: "修改密码前请输入当前登录密码" }, 400);
          }
          if (nextPassword.length < 6) {
            return jsonResponse({ error: "新登录密码长度至少需要 6 位" }, 400);
          }

          const now = Date.now();
          const clientIp = getClientIp(request);
          const waitSec = await getIpLockRemainingSeconds(env, clientIp, now);
          if (waitSec > 0) {
            return jsonResponse({ error: `密码验证失败次数过多，请 ${waitSec} 秒后再试` }, 429);
          }

          const storedHash = await getSetting(env, "login_password_hash");
          if (!storedHash) {
            return jsonResponse({ error: "尚未初始化登录密码" }, 400);
          }
          const check = await verifyPasswordHash(currentPassword, storedHash);
          if (!check.valid) {
            const failure = await recordIpAuthFailure(env, ctx, clientIp, now);
            if (failure.locked) {
              return jsonResponse({ error: "连续输错 5 次当前密码，当前 IP 已锁定 5 分钟" }, 429);
            }
            return jsonResponse(
              { error: `当前密码不正确（还可尝试 ${failure.remainingAttempts} 次）` },
              401
            );
          }

          ctx.waitUntil(clearIpAuthFailures(env, clientIp));
          const hash = await hashPassword(nextPassword);
          await setSetting(env, "login_password_hash", hash);
          const newSecret = await rotateSessionSecret(env);
          const freshSession = await signSessionToken(newSecret);
          newCookieHeader = buildSessionCookie(freshSession, url);
          changed = true;
        }

        if (typeof body.api_token === "string") {
          const nextToken = body.api_token.trim();
          if (nextToken.length < 16) {
            return jsonResponse({ error: "API_TOKEN 长度至少需要 16 位" }, 400);
          }
          await setSetting(env, "api_token", nextToken);
          changed = true;
        }

        if (!changed) {
          return jsonResponse({ error: "没有需要保存的设置" }, 400);
        }

        const apiToken = await getOrCreateApiToken(env);
        return jsonResponse(
          { ok: true, api_token: apiToken },
          200,
          newCookieHeader ? { "Set-Cookie": newCookieHeader } : undefined
        );
      }

      if (url.pathname === "/api/items" && request.method === "GET") {
        return await handleListItems(url, env);
      }

      if (url.pathname === "/api/items/batch" && request.method === "POST") {
        return await handleBatchAction(request, env);
      }

      const imageMatch = url.pathname.match(/^\/api\/items\/([^/]+)\/image$/);
      if (imageMatch && request.method === "GET") {
        return await handleGetImage(decodeRouteId(imageMatch[1]), env);
      }

      const coverMatch = url.pathname.match(/^\/api\/items\/([^/]+)\/cover$/);
      if (coverMatch && request.method === "GET") {
        return await handleGetCover(decodeRouteId(coverMatch[1]), env, ctx);
      }

      const analyzeMatch = url.pathname.match(/^\/api\/items\/([^/]+)\/analyze$/);
      if (analyzeMatch && request.method === "POST") {
        return await handleAnalyzeItem(decodeRouteId(analyzeMatch[1]), env);
      }

      const itemMatch = url.pathname.match(/^\/api\/items\/([^/]+)$/);
      if (itemMatch) {
        const itemId = decodeRouteId(itemMatch[1]);
        if (request.method === "PATCH") {
          return await handleUpdateItem(itemId, request, env);
        }
        if (request.method === "DELETE") {
          return await handleDeleteItem(itemId, env);
        }
      }

      return jsonResponse({ error: "Not found" }, 404);
    } catch (error) {
      if (error instanceof PayloadTooLargeError) {
        return jsonResponse({ error: "请求内容过大" }, 413);
      }
      const message = error instanceof Error ? error.message : String(error);
      console.error(
        JSON.stringify({
          message: "unhandled_api_error",
          path: url.pathname,
          method: request.method,
          error: message,
        })
      );
      return jsonResponse({ error: "Internal server error" }, 500);
    }
  },
} satisfies ExportedHandler<Env>;

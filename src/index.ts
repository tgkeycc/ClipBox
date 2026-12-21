import { Buffer } from "node:buffer";
import { analyzeImageWithAI, analyzeTextOrLinkWithAI } from "./ai";
import {
  detectImageMimeFromBytes,
  fetchPageMetadata,
  normalizeUrlForDedup,
  parseShareInput,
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

const MAX_IMAGE_BYTES = 950 * 1024; // 950 KB (safely under D1's 1 MB row limit)
const MAX_COVER_BYTES = 10 * 1024 * 1024; // 10 MB cap for proxied cover thumbnails
const SESSION_COOKIE_NAME = "cb_session";
const SESSION_TTL_SECONDS = 30 * 24 * 60 * 60; // 30 days
const PBKDF2_ITERATIONS = 40_000;
const MAX_LOGIN_FAILURES = 5;
const LOGIN_LOCK_MS = 5 * 60 * 1000; // 5 minutes

const ITEM_SELECT_COLUMNS = `id, type, platform, url, title, note, tags, ai_summary, ai_ocr, cover_url, image_mime, has_image, status, created_at, updated_at`;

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
    .split(/[,，\n]+/)
    .map((t) => t.replace(/^#+/, "").trim())
    .filter((t) => t.length > 0 && t.length <= 24);
  return Array.from(new Set(parts)).join(",");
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
      ...extraHeaders,
    },
  });
}

function buildSessionCookie(token: string, requestUrl: URL, maxAgeSeconds = SESSION_TTL_SECONDS): string {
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
    if (!Number.isFinite(iterations) || iterations < 10_000) {
      return { valid: false, needsUpgrade: false };
    }
    const actualHex = await derivePbkdf2Hex(password, saltHex, iterations);
    return { valid: await verifyToken(actualHex, expectedHex), needsUpgrade: false };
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
  await setSetting(env, "session_secret", created);
  return created;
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
  await setSetting(env, "api_token", created);
  return created;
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
  // Requests authenticated via explicit Authorization / X-Api-Token header (e.g. iOS Shortcuts) are not vulnerable to browser Cookie CSRF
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

async function runItemEnrichment(env: Env, id: string): Promise<void> {
  const row = await env.DB.prepare(
    `SELECT ${ITEM_SELECT_COLUMNS} FROM items WHERE id = ?`
  )
    .bind(id)
    .first<ItemRow>();

  if (!row) return;

  let nextTitle = row.title;
  let nextSummary = row.ai_summary;
  let nextOcr = row.ai_ocr;
  let nextTags = row.tags;
  let nextCover = row.cover_url || "";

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
    if (ai) {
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
    let excerpt = "";
    if (row.url) {
      const meta = await fetchPageMetadata(row.url);
      if (meta.title && canReplaceTitle) {
        nextTitle = meta.title;
      }
      if (meta.coverUrl) {
        nextCover = meta.coverUrl;
      }
      excerpt = meta.excerpt;
    }

    const ai = await analyzeTextOrLinkWithAI(env, {
      title: nextTitle,
      url: row.url,
      excerpt,
      note: row.note,
    });
    if (ai) {
      if (ai.summary) nextSummary = ai.summary;
      if (!nextTags && ai.tags.length > 0) {
        nextTags = normalizeTags(ai.tags.join(","));
      }
    }
  }

  // Conditional update so concurrent user edits to title/tags are never overwritten by background AI
  await env.DB.prepare(
    `UPDATE items
     SET title = CASE WHEN title = ? THEN ? ELSE title END,
         ai_summary = ?,
         ai_ocr = ?,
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
      nextCover,
      nextCover,
      nextTags,
      Date.now(),
      id
    )
    .run();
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

async function handleCollect(
  request: Request,
  env: Env,
  ctx: ExecutionContext
): Promise<Response> {
  const contentType = (request.headers.get("content-type") ?? "").toLowerCase();

  let rawUrl = "";
  let rawText = "";
  let rawTitle = "";
  let rawNote = "";
  let rawTags = "";
  let imageBytes: Uint8Array | null = null;
  let imageMime: string | null = null;

  if (contentType.includes("multipart/form-data")) {
    const form = await request.formData();
    rawUrl = String(form.get("url") ?? "");
    rawText = String(form.get("text") ?? form.get("content") ?? "");
    rawTitle = String(form.get("title") ?? "");
    rawNote = String(form.get("note") ?? "");
    rawTags = String(form.get("tags") ?? "");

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
            error: `图片过大 (${Math.round(fileEntry.size / 1024)} KB)，上限为 950 KB。请在快捷指令中先调整图像大小并转换为 JPEG（质量 70%）。`,
          },
          413
        );
      }
      if (fileEntry.size > 0) {
        const bytes = new Uint8Array(await fileEntry.arrayBuffer());
        const safeMime = resolveSafeImageMime(bytes);
        if (!safeMime) {
          return jsonResponse({ error: "不支持的图片格式（仅支持 JPEG/PNG/GIF/WEBP/AVIF）" }, 415);
        }
        imageBytes = bytes;
        imageMime = safeMime;
      }
    }
  } else if (contentType.includes("application/json")) {
    const body = (await request.json()) as Record<string, unknown>;
    rawUrl = typeof body.url === "string" ? body.url : "";
    rawText =
      typeof body.text === "string"
        ? body.text
        : typeof body.content === "string"
          ? body.content
          : "";
    rawTitle = typeof body.title === "string" ? body.title : "";
    rawNote = typeof body.note === "string" ? body.note : "";
    rawTags = typeof body.tags === "string" ? body.tags : "";

    if (typeof body.image_base64 === "string" && body.image_base64.trim()) {
      let decoded: { bytes: Uint8Array; mime: string };
      try {
        decoded = decodeBase64(body.image_base64);
      } catch {
        return jsonResponse({ error: "image_base64 格式无效" }, 400);
      }
      if (decoded.bytes.byteLength > MAX_IMAGE_BYTES) {
        return jsonResponse(
          { error: `图片过大 (${Math.round(decoded.bytes.byteLength / 1024)} KB)，上限为 950 KB。` },
          413
        );
      }
      const safeMime = resolveSafeImageMime(decoded.bytes);
      if (!safeMime) {
        return jsonResponse({ error: "不支持的图片格式（仅支持 JPEG/PNG/GIF/WEBP/AVIF）" }, 415);
      }
      imageBytes = decoded.bytes;
      imageMime = safeMime;
    }
  } else if (
    contentType.startsWith("image/") ||
    contentType.includes("application/octet-stream") ||
    !contentType
  ) {
    const buf = await request.arrayBuffer();
    const bytes = new Uint8Array(buf);
    const detectedMime = detectImageMimeFromBytes(bytes);
    if (contentType.startsWith("image/") || detectedMime) {
      if (buf.byteLength > MAX_IMAGE_BYTES) {
        return jsonResponse(
          {
            error: `图片过大 (${Math.round(buf.byteLength / 1024)} KB)，上限为 950 KB。请在「转换为 JPEG」里把质量调到 60%~70%。`,
          },
          413
        );
      }
      if (buf.byteLength > 0) {
        const safeMime = resolveSafeImageMime(bytes);
        if (!safeMime) {
          return jsonResponse({ error: "不支持的图片格式（仅支持 JPEG/PNG/GIF/WEBP/AVIF）" }, 415);
        }
        imageBytes = bytes;
        imageMime = safeMime;
      }
    } else {
      rawText = new TextDecoder().decode(bytes);
    }
  } else {
    rawText = await request.text();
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

  const existing = parsed.url
    ? await env.DB.prepare(
        `SELECT ${ITEM_SELECT_COLUMNS} FROM items WHERE content_hash = ? OR url = ? LIMIT 1`
      )
        .bind(contentHash, parsed.url)
        .first<ItemRow>()
    : await env.DB.prepare(
        `SELECT ${ITEM_SELECT_COLUMNS} FROM items WHERE content_hash = ? LIMIT 1`
      )
        .bind(contentHash)
        .first<ItemRow>();

  if (existing) {
    console.log(
      JSON.stringify({
        message: "item_duplicate_skipped",
        existingId: existing.id,
        type: itemType,
      })
    );
    return jsonResponse(
      {
        ok: true,
        duplicate: true,
        message: "该内容已收藏过，未重复保存",
        item: { ...existing, has_image: Boolean(existing.has_image) },
      },
      200
    );
  }

  const id = crypto.randomUUID();
  const now = Date.now();
  const normalizedTags = normalizeTags(rawTags);

  const insertItemStmt = env.DB.prepare(
    `INSERT INTO items (id, type, platform, url, title, note, tags, ai_summary, ai_ocr, image_mime, has_image, content_hash, status, created_at, updated_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, '', '', ?, ?, ?, 'unread', ?, ?)`
  ).bind(
    id,
    itemType,
    parsed.platform,
    parsed.url,
    parsed.title,
    parsed.note,
    normalizedTags,
    imageMime,
    hasImage ? 1 : 0,
    contentHash,
    now,
    now
  );

  if (hasImage && imageBytes) {
    const insertImgStmt = env.DB.prepare(
      `INSERT INTO item_images (item_id, mime, data) VALUES (?, ?, ?)`
    ).bind(id, imageMime || "image/jpeg", imageBytes);
    await env.DB.batch([insertItemStmt, insertImgStmt]);
  } else {
    await insertItemStmt.run();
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

  ctx.waitUntil(runItemEnrichment(env, id));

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
        cover_url: "",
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

  // Skip full-table counts on pagination loads (offset > 0) to save 80% D1 row reads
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

  const platformCountsQuery = env.DB.prepare(
    `SELECT platform, COUNT(*) AS count FROM items WHERE status = 'unread' GROUP BY platform`
  );

  const tagsQuery = env.DB.prepare(`SELECT tags FROM items WHERE tags != ''`);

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

  const total = Number((totalRes.results[0] as { count?: number } | undefined)?.count ?? rows.length);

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
    const res = await fetch(row.cover_url, {
      signal: controller.signal,
      redirect: "follow",
      headers: {
        "User-Agent":
          "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36",
        Accept: "image/avif,image/webp,image/apng,image/*,*/*;q=0.8",
      },
    });
    if (!res.ok || !res.body) {
      return jsonResponse({ error: "Cover unavailable" }, 502);
    }
    const contentLength = Number(res.headers.get("content-length") || 0);
    if (contentLength > MAX_COVER_BYTES) {
      await res.body.cancel();
      return jsonResponse({ error: "Cover image too large" }, 502);
    }
    const contentType = (res.headers.get("content-type") || "").split(";")[0].trim().toLowerCase();
    if (!contentType.startsWith("image/") || contentType === "image/svg+xml") {
      await res.body.cancel();
      return jsonResponse({ error: "Cover is not a safe image" }, 502);
    }

    const [clientStream, cacheStream] = res.body.tee();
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
  await runItemEnrichment(env, id);
  const updated = await env.DB.prepare(
    `SELECT ${ITEM_SELECT_COLUMNS} FROM items WHERE id = ?`
  )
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
  const body = (await request.json()) as Record<string, unknown>;
  const updates: string[] = [];
  const params: unknown[] = [];

  if (body.status === "unread" || body.status === "archived") {
    updates.push("status = ?");
    params.push(body.status);
  }
  if (typeof body.title === "string") {
    updates.push("title = ?");
    params.push(body.title.trim());
  }
  if (typeof body.note === "string") {
    updates.push("note = ?");
    params.push(body.note.trim());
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
  const body = (await request.json().catch(() => ({}))) as Record<string, unknown>;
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
  return (request.headers.get("CF-Connecting-IP") || "local").trim().slice(0, 64);
}

async function getIpLockRemainingSeconds(env: Env, ip: string, now: number): Promise<number> {
  const row = await env.DB.prepare(
    "SELECT locked_until FROM login_attempts WHERE ip = ?"
  )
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

  // Opportunistically prune stale records older than 24h
  ctx.waitUntil(
    env.DB.prepare("DELETE FROM login_attempts WHERE updated_at < ?")
      .bind(now - 24 * 60 * 60 * 1000)
      .run()
  );

  const locked = Boolean(row && row.locked_until > now);
  const remainingAttempts = locked ? 0 : Math.max(0, MAX_LOGIN_FAILURES - Number(row?.fail_count ?? 1));
  return { locked, remainingAttempts };
}

async function clearIpAuthFailures(env: Env, ip: string): Promise<void> {
  await env.DB.prepare("DELETE FROM login_attempts WHERE ip = ?").bind(ip).run();
}

export default {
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
        const existingHash = await getSetting(env, "login_password_hash");
        if (existingHash) {
          return jsonResponse({ error: "系统已完成初始化，请直接登录" }, 409);
        }

        const body = (await request.json().catch(() => ({}))) as Record<string, unknown>;
        const password = typeof body.password === "string" ? body.password.trim() : "";
        if (password.length < 6) {
          return jsonResponse({ error: "登录密码长度至少需要 6 位" }, 400);
        }

        const hash = await hashPassword(password);
        await setSetting(env, "login_password_hash", hash);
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

        const body = (await request.json().catch(() => ({}))) as Record<string, unknown>;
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

      // POST /api/collect accepts either Web session OR scoped shortcut API_TOKEN
      if (url.pathname === "/api/collect" && request.method === "POST") {
        const canCollect = await isCollectAuthorized(request, url, env);
        if (!canCollect) {
          return jsonResponse({ error: "Unauthorized" }, 401);
        }
        return await handleCollect(request, env, ctx);
      }

      // All other management/read endpoints require an authenticated Web session (API_TOKEN is NOT allowed)
      const isAuthed = await isSessionAuthorized(request, url, env);
      if (!isAuthed) {
        return jsonResponse({ error: "Unauthorized" }, 401);
      }

      if (url.pathname === "/api/auth/verify" && request.method === "GET") {
        return jsonResponse({ ok: true });
      }

      if (url.pathname === "/api/settings" && request.method === "GET") {
        const [apiToken, itemCountRow, imgStatsRow] = await Promise.all([
          getOrCreateApiToken(env),
          env.DB.prepare("SELECT COUNT(*) AS item_count FROM items").first<{
            item_count: number;
          }>(),
          env.DB.prepare(
            "SELECT COUNT(*) AS image_count, COALESCE(SUM(LENGTH(data)), 0) AS image_bytes FROM item_images"
          ).first<{ image_count: number; image_bytes: number }>(),
        ]);
        return jsonResponse({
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
        const body = (await request.json().catch(() => ({}))) as Record<string, unknown>;
        let changed = false;
        let newCookieHeader: string | undefined;

        // Verify new_password first before mutating anything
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
        return await handleGetImage(imageMatch[1], env);
      }

      const coverMatch = url.pathname.match(/^\/api\/items\/([^/]+)\/cover$/);
      if (coverMatch && request.method === "GET") {
        return await handleGetCover(coverMatch[1], env, ctx);
      }

      const analyzeMatch = url.pathname.match(/^\/api\/items\/([^/]+)\/analyze$/);
      if (analyzeMatch && request.method === "POST") {
        return await handleAnalyzeItem(analyzeMatch[1], env);
      }

      const itemMatch = url.pathname.match(/^\/api\/items\/([^/]+)$/);
      if (itemMatch) {
        if (request.method === "PATCH") {
          return await handleUpdateItem(itemMatch[1], request, env);
        }
        if (request.method === "DELETE") {
          return await handleDeleteItem(itemMatch[1], env);
        }
      }

      return jsonResponse({ error: "Not found" }, 404);
    } catch (error) {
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

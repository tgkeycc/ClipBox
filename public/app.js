const LAYOUT_KEY = "clipbox_layout_mode";
const COLOR_SCHEME_KEY = "color-scheme";
const SIDEBAR_COLLAPSE_KEY = "clipbox_sidebar_collapsed";
const PAGE_SIZE = 40;
const MAX_SIDEBAR_TAGS = 10;

const PLATFORM_LABELS = {
  wechat: "公众号",
  xhs: "小红书",
  zhihu: "知乎",
  x: "X 推文",
  douyin: "抖音",
  bilibili: "B 站",
  web: "普通网页",
  image: "纯截图",
  text: "纯文本",
};

const STATUS_TITLES = {
  unread: "未读收藏",
  archived: "已读归档",
  all: "全部收藏",
};

const state = {
  authenticated: false,
  isSetupMode: false,
  layout: localStorage.getItem(LAYOUT_KEY) === "grid" ? "grid" : "masonry",
  status: "unread",
  platform: "all",
  tag: "",
  showAllTags: false,
  lastCounts: null,
  q: "",
  items: [],
  total: 0,
  offset: 0,
  hasMore: false,
  loadingMore: false,
  loadSeq: 0,
  pollTimer: null,
  pollRemaining: 0,
  editSnapshot: null,
  tokenSnapshot: "",
};

const $ = (id) => document.getElementById(id);
let openCardMenuWrap = null;

function isSafeHttpUrl(url) {
  return typeof url === "string" && /^https?:\/\//i.test(url.trim());
}

function closeOpenCardMenu(restoreFocus = false) {
  if (!openCardMenuWrap) return;
  const trigger = openCardMenuWrap.querySelector(".more-btn");
  const dropdown = openCardMenuWrap.querySelector(".more-dropdown");
  if (dropdown) dropdown.hidden = true;
  if (trigger) {
    trigger.setAttribute("aria-expanded", "false");
    if (restoreFocus) trigger.focus({ preventScroll: true });
  }
  openCardMenuWrap = null;
}

function showToast(msg) {
  const el = $("toast");
  clearTimeout(showToast._t);
  clearTimeout(showToast._hideT);
  el.textContent = msg;
  el.hidden = false;
  if (typeof el.showPopover === "function") {
    try {
      el.showPopover();
    } catch {}
  }
  requestAnimationFrame(() => {
    el.classList.add("is-visible");
  });
  showToast._t = setTimeout(() => {
    el.classList.remove("is-visible");
    showToast._hideT = setTimeout(() => {
      if (typeof el.hidePopover === "function") {
        try {
          el.hidePopover();
        } catch {}
      }
      el.hidden = true;
    }, 240);
  }, 2200);
}

function askConfirm({ title, description, confirmText = "确定", danger = false }) {
  const dialog = $("confirmDialog");
  if (!dialog || typeof dialog.showModal !== "function") {
    return Promise.resolve(window.confirm(`${title}\n${description || ""}`));
  }
  $("confirmTitle").textContent = title;
  $("confirmDesc").textContent = description || "";
  const okBtn = $("confirmOkBtn");
  okBtn.textContent = confirmText;
  okBtn.classList.toggle("btn-danger-text", Boolean(danger));
  okBtn.classList.toggle("btn-primary", !danger);

  return new Promise((resolve) => {
    const onClose = () => {
      const confirmed = dialog.returnValue === "confirm";
      dialog.returnValue = "";
      resolve(confirmed);
    };
    dialog.addEventListener("close", onClose, { once: true });
    dialog.showModal();
  });
}

function setupDialogLightDismiss(dialog) {
  if (!dialog) return;
  dialog.querySelectorAll("[data-close-dialog]").forEach((btn) => {
    btn.addEventListener("click", () => dialog.close());
  });
  if (!("closedBy" in HTMLDialogElement.prototype)) {
    const isOutside = (e) => {
      const r = dialog.getBoundingClientRect();
      return e.clientX < r.left || e.clientX > r.right || e.clientY < r.top || e.clientY > r.bottom;
    };
    let downOutside = false;
    dialog.addEventListener("pointerdown", (e) => {
      downOutside = e.target === dialog && isOutside(e);
    });
    dialog.addEventListener("pointerup", (e) => {
      if (downOutside && e.target === dialog && isOutside(e)) dialog.close();
      downOutside = false;
    });
  }
}

async function apiFetch(path, options = {}) {
  const res = await fetch(path, { credentials: "same-origin", ...options });
  if (res.status === 401) {
    state.authenticated = false;
    showAuthMode(false);
    throw new Error("登录状态已失效，请重新登录");
  }
  const data = await res.json().catch(() => ({}));
  if (!res.ok) throw new Error(data.error || `请求失败 (${res.status})`);
  return data;
}

function formatTime(ms) {
  const d = new Date(ms);
  const pad = (n) => String(n).padStart(2, "0");
  return `${d.getMonth() + 1}-${pad(d.getDate())} ${pad(d.getHours())}:${pad(d.getMinutes())}`;
}

function formatBytes(bytes) {
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  return `${(bytes / (1024 * 1024)).toFixed(2)} MB`;
}

function formatCompactUrl(rawUrl) {
  try {
    const u = new URL(rawUrl);
    return `${u.hostname.replace(/^www\./, "")}${u.pathname === "/" ? "" : u.pathname}`;
  } catch {
    return rawUrl;
  }
}

async function copyText(text, successMsg) {
  try {
    await navigator.clipboard.writeText(text);
    showToast(successMsg);
  } catch {
    showToast("复制失败，请手动长按复制");
  }
}

const WEB_SAFE_IMAGE_TYPES = new Set([
  "image/jpeg",
  "image/png",
  "image/gif",
  "image/webp",
  "image/avif",
]);

async function compressImageFile(file) {
  if (file.size <= 180 * 1024 && WEB_SAFE_IMAGE_TYPES.has(file.type)) return file;
  let bitmap;
  try {
    bitmap = await createImageBitmap(file);
  } catch {
    if (/heic|heif/i.test(file.type || file.name || "")) {
      throw new Error("当前浏览器无法直接解码 HEIC 原图，请先转换为 JPEG/PNG");
    }
    return file;
  }
  try {
    const render = async (maxW, q) => {
      const scale = bitmap.width > maxW ? maxW / bitmap.width : 1;
      const canvas = document.createElement("canvas");
      canvas.width = Math.max(1, Math.round(bitmap.width * scale));
      canvas.height = Math.max(1, Math.round(bitmap.height * scale));
      canvas.getContext("2d").drawImage(bitmap, 0, 0, canvas.width, canvas.height);
      return new Promise((r) => canvas.toBlob(r, "image/jpeg", q));
    };
    let blob = await render(1080, 0.6);
    if (blob && blob.size > 480 * 1024) blob = await render(1080, 0.45);
    if (blob && blob.size > 480 * 1024) {
      const ratio = Math.min(0.75, Math.sqrt((450 * 1024) / blob.size));
      blob = await render(Math.max(540, Math.round(1080 * ratio)), 0.45);
    }
    return blob ? new File([blob], "screenshot.jpg", { type: "image/jpeg" }) : file;
  } finally {
    bitmap.close?.();
  }
}

function createSvgIcon(paths) {
  const ns = "http://www.w3.org/2000/svg";
  const svg = document.createElementNS(ns, "svg");
  svg.setAttribute("class", "ui-icon");
  svg.setAttribute("viewBox", "0 0 20 20");
  svg.setAttribute("fill", "none");
  svg.setAttribute("aria-hidden", "true");
  for (const d of paths) {
    const p = document.createElementNS(ns, "path");
    p.setAttribute("d", d);
    p.setAttribute("stroke", "currentColor");
    p.setAttribute("stroke-width", "1.55");
    p.setAttribute("stroke-linecap", "round");
    p.setAttribute("stroke-linejoin", "round");
    svg.append(p);
  }
  return svg;
}

const ICON_EDIT = ["M13.75 3.75l2.5 2.5L6.75 15.75H4.25v-2.5l9.5-9.5z"];
const ICON_SPARKLE = ["M10 3.75l1.65 4.6 4.6 1.65-4.6 1.65L10 16.25l-1.65-4.6-4.6-1.65 4.6-1.65L10 3.75z"];
const ICON_TRASH = ["M4 5.5h12", "M8 3.5h4", "M6 5.5l.6 10a1.5 1.5 0 0 0 1.5 1.4h3.8a1.5 1.5 0 0 0 1.5-1.4l.6-10", "M8.5 9v4.5", "M11.5 9v4.5"];

/* Theme Management */
const darkMedia = window.matchMedia("(prefers-color-scheme: dark)");

function getEffectiveScheme() {
  let stored = null;
  try {
    stored = localStorage.getItem(COLOR_SCHEME_KEY);
  } catch {}
  if (stored === "dark" || stored === "light") return stored;
  return darkMedia.matches ? "dark" : "light";
}

function syncThemeUI() {
  const dark = getEffectiveScheme() === "dark";
  document.documentElement.dataset.theme = dark ? "dark" : "light";
  $("themeToggleBtn").title = dark ? "深色模式（点击切换浅色）" : "浅色模式（点击切换深色）";
}

function toggleColorScheme() {
  const target = getEffectiveScheme() === "dark" ? "light" : "dark";
  const system = darkMedia.matches ? "dark" : "light";
  const meta = document.querySelector('meta[name="color-scheme"]');
  try {
    if (target === system) {
      localStorage.removeItem(COLOR_SCHEME_KEY);
      if (meta) meta.content = "light dark";
    } else {
      localStorage.setItem(COLOR_SCHEME_KEY, target);
      if (meta) meta.content = target;
    }
  } catch {}
  syncThemeUI();
}

/* Sidebar Drawer & Collapse */
function openDrawer() {
  $("sidebar")?.classList.add("open");
  $("drawerBackdrop").hidden = false;
}

function closeDrawer() {
  $("sidebar")?.classList.remove("open");
  $("drawerBackdrop").hidden = true;
}

function selectTag(tagName) {
  state.tag = state.tag === tagName ? "" : tagName;
  closeDrawer();
  loadItems();
}

function renderCounts(counts) {
  if (!counts) return;
  state.lastCounts = counts;
  $("count-unread").textContent = counts.status.unread ?? 0;
  $("count-archived").textContent = counts.status.archived ?? 0;
  $("count-all").textContent = counts.status.all ?? 0;

  for (const key of Object.keys(PLATFORM_LABELS)) {
    const el = $(`pcount-${key}`);
    if (el) el.textContent = counts.platform[key] ?? 0;
  }

  const tagsNav = $("tagsNav");
  const entries = Object.entries(counts.tags || {}).sort((a, b) => b[1] - a[1]);
  tagsNav.innerHTML = "";
  if (!entries.length) {
    const empty = document.createElement("span");
    empty.className = "muted small-text";
    empty.textContent = "暂无标签";
    tagsNav.append(empty);
    return;
  }

  const visible = state.showAllTags ? entries : entries.slice(0, MAX_SIDEBAR_TAGS);
  if (!state.showAllTags && state.tag && !visible.some(([n]) => n === state.tag)) {
    const active = entries.find(([n]) => n === state.tag);
    if (active) visible.push(active);
  }

  for (const [name, cnt] of visible) {
    const btn = document.createElement("button");
    btn.type = "button";
    btn.className = `tag-pill${state.tag === name ? " active" : ""}`;
    btn.textContent = `#${name} (${cnt})`;
    btn.addEventListener("click", () => selectTag(name));
    tagsNav.append(btn);
  }

  const hiddenCount = entries.length - MAX_SIDEBAR_TAGS;
  if (hiddenCount > 0) {
    const toggle = document.createElement("button");
    toggle.type = "button";
    toggle.className = "tag-pill";
    toggle.textContent = state.showAllTags ? "收起" : `+${hiddenCount}`;
    toggle.addEventListener("click", () => {
      state.showAllTags = !state.showAllTags;
      renderCounts(state.lastCounts);
    });
    tagsNav.append(toggle);
  }
}

/* Filters & Toolbar */
function syncSearchWrapState() {
  const input = $("searchInput");
  input?.closest(".search-wrap")?.classList.toggle("has-value", Boolean(input.value.trim()));
}

function clearAllFilters() {
  state.platform = "all";
  state.tag = "";
  state.q = "";
  document.querySelectorAll("[data-platform]").forEach((b) => {
    b.classList.toggle("active", b.dataset.platform === "all");
  });
  const input = $("searchInput");
  if (input) input.value = "";
  syncSearchWrapState();
  loadItems();
}

function renderActiveFilterChips() {
  const wrap = $("activeFilters");
  wrap.innerHTML = "";
  const chips = [];
  if (state.platform !== "all") {
    chips.push({
      label: PLATFORM_LABELS[state.platform] || state.platform,
      clear: () => {
        state.platform = "all";
        document.querySelectorAll("[data-platform]").forEach((b) => {
          b.classList.toggle("active", b.dataset.platform === "all");
        });
        loadItems();
      },
    });
  }
  if (state.tag) {
    chips.push({
      label: `#${state.tag}`,
      clear: () => {
        state.tag = "";
        loadItems();
      },
    });
  }
  if (state.q) {
    chips.push({
      label: `“${state.q}”`,
      clear: () => {
        state.q = "";
        $("searchInput").value = "";
        syncSearchWrapState();
        loadItems();
      },
    });
  }
  wrap.hidden = chips.length === 0;
  for (const c of chips) {
    const btn = document.createElement("button");
    btn.type = "button";
    btn.className = "filter-chip";
    btn.textContent = `${c.label} ✕`;
    btn.addEventListener("click", c.clear);
    wrap.append(btn);
  }
}

function updateHeaderAndBatch() {
  const titleText = STATUS_TITLES[state.status] || "未读收藏";
  $("pageTitle").textContent = titleText;
  $("crumbCurrent").textContent = titleText;

  const totalCount = Math.max(state.total, state.items.length);
  $("listSummary").textContent = `${totalCount} 条`;

  const hasItems = state.items.length > 0;
  $("batchReadBtn").hidden = !(state.status === "unread" && hasItems);
  $("batchClearBtn").hidden = !(state.status === "archived" && hasItems);

  renderActiveFilterChips();

  $("loadMoreWrap").hidden = !state.hasMore;
  $("loadMoreBtn").disabled = state.loadingMore;
  $("loadMoreBtn").textContent = state.loadingMore ? "加载中…" : "加载更多";
}

function isFreshPendingAi(item) {
  return (
    !item.ai_summary &&
    !item.ai_ocr &&
    item.ai_status === "pending" &&
    Number(item.ai_attempts || 0) === 0 &&
    Date.now() - Number(item.created_at || 0) < 90_000
  );
}

/* Dirty-State Save Button Helpers */
function setBtnDirty(btn, isDirty) {
  if (!btn) return;
  btn.disabled = !isDirty;
  btn.classList.toggle("is-muted", !isDirty);
}

function syncAddDirty() {
  const hasAny =
    Boolean($("addText").value.trim()) ||
    Boolean($("addTitle").value.trim()) ||
    Boolean($("addNote").value.trim()) ||
    Boolean($("addImage").files?.[0]);
  setBtnDirty($("addSubmitBtn"), hasAny);
}

function syncEditDirty() {
  if (!state.editSnapshot) return;
  const changed =
    $("editTitle").value !== state.editSnapshot.title ||
    $("editNote").value !== state.editSnapshot.note ||
    $("editTags").value !== state.editSnapshot.tags;
  const valid = Boolean($("editTitle").value.trim());
  setBtnDirty($("editSubmitBtn"), changed && valid);
}

function syncPasswordDirty() {
  const ready =
    Boolean($("settingsCurrentPassword").value.trim()) &&
    $("settingsNewPassword").value.trim().length >= 6 &&
    $("settingsNewPassword").value.trim() === $("settingsConfirmPassword").value.trim();
  setBtnDirty($("savePasswordBtn"), ready);
}

function syncTokenDirty() {
  const val = $("settingsApiToken").value.trim();
  setBtnDirty($("saveApiTokenBtn"), val.length >= 16 && val !== state.tokenSnapshot);
}

function openEditModal(item) {
  $("editId").value = item.id;
  $("editTitle").value = item.title || "";
  $("editNote").value = item.note || "";
  $("editTags").value = item.tags || "";
  state.editSnapshot = {
    title: $("editTitle").value,
    note: $("editNote").value,
    tags: $("editTags").value,
  };
  syncEditDirty();
  $("editDialog").showModal();
}

/* Card Rendering */
function createCardElement(item) {
  const card = document.createElement("article");
  card.className = "card";

  const meta = document.createElement("div");
  meta.className = "card-meta";
  const badge = document.createElement("span");
  badge.className = "badge";
  badge.dataset.platform = item.platform || "web";
  badge.textContent = PLATFORM_LABELS[item.platform] || item.platform;
  const time = document.createElement("time");
  time.className = "ui-tabular";
  time.textContent = formatTime(item.created_at);
  meta.append(badge, time);
  card.append(meta);

  const safeUrl = isSafeHttpUrl(item.url) ? item.url : null;
  const title = document.createElement("h3");
  title.className = "card-title";
  if (safeUrl) {
    const a = document.createElement("a");
    a.href = safeUrl;
    a.target = "_blank";
    a.rel = "noopener noreferrer";
    a.textContent = item.title || safeUrl;
    title.append(a);
  } else {
    title.textContent = item.title || "未命名收藏";
  }
  card.append(title);

  if (safeUrl) {
    const urlEl = document.createElement("div");
    urlEl.className = "card-url";
    urlEl.title = safeUrl;
    urlEl.textContent = formatCompactUrl(safeUrl);
    card.append(urlEl);
  }

  if (item.has_image || item.cover_url) {
    const imgUrl = item.has_image
      ? `/api/items/${encodeURIComponent(item.id)}/image`
      : `/api/items/${encodeURIComponent(item.id)}/cover`;
    const thumbWrap = document.createElement("div");
    thumbWrap.className = `card-thumb-wrap ${item.has_image ? "is-screenshot" : "is-cover"}`;
    const img = document.createElement("img");
    img.className = "card-thumb";
    img.src = imgUrl;
    img.alt = item.title || "封面缩略图";
    img.loading = "lazy";
    img.addEventListener("error", () => thumbWrap.remove());
    img.addEventListener("click", () => {
      const lbImg = $("lightboxImg");
      lbImg.classList.remove("is-zoomed");
      lbImg.removeAttribute("src");
      $("lightboxTitle").textContent = item.title || "图片预览";
      lbImg.src = imgUrl;
      $("lightboxDialog").showModal();
    });
    thumbWrap.append(img);
    card.append(thumbWrap);
  }

  if (item.ai_summary) {
    const aiBox = document.createElement("div");
    aiBox.className = "ai-box";
    const spark = document.createElement("span");
    spark.className = "ai-spark";
    spark.textContent = "✦";
    const aiText = document.createElement("span");
    aiText.className = "ai-text";
    aiText.textContent = item.ai_summary;
    aiBox.append(spark, aiText);
    card.append(aiBox);
  } else if (isFreshPendingAi(item)) {
    const aiBox = document.createElement("div");
    aiBox.className = "ai-box ai-pending";
    const spark = document.createElement("span");
    spark.className = "ai-spark";
    spark.textContent = "✦";
    const aiText = document.createElement("span");
    aiText.className = "ai-text";
    aiText.textContent = item.has_image ? "AI 正在识别截图与摘要…" : "AI 正在提取标题与摘要…";
    aiBox.append(spark, aiText);
    card.append(aiBox);
  }

  if (item.note) {
    const noteEl = document.createElement("p");
    noteEl.className = "card-note";
    noteEl.textContent = item.note;
    card.append(noteEl);
  }

  if (item.ai_ocr) {
    const details = document.createElement("details");
    details.className = "ai-ocr";
    const summary = document.createElement("summary");
    summary.textContent = "识别文字 (OCR)";
    const pre = document.createElement("pre");
    pre.textContent = item.ai_ocr;
    details.append(summary, pre);
    card.append(details);
  }

  const tags = (item.tags || "").split(",").map((t) => t.trim()).filter(Boolean);
  if (tags.length) {
    const tagsWrap = document.createElement("div");
    tagsWrap.className = "card-tags";
    for (const t of tags) {
      const pill = document.createElement("button");
      pill.type = "button";
      pill.className = `tag-pill${state.tag === t ? " active" : ""}`;
      pill.textContent = `#${t}`;
      pill.addEventListener("click", () => selectTag(t));
      tagsWrap.append(pill);
    }
    card.append(tagsWrap);
  }

  const actions = document.createElement("div");
  actions.className = "card-actions";

  const toggleBtn = document.createElement("button");
  toggleBtn.type = "button";
  toggleBtn.className = "btn btn-outline small-btn";
  const nextStatus = item.status === "unread" ? "archived" : "unread";
  toggleBtn.textContent = item.status === "unread" ? "标为已读" : "标为未读";
  toggleBtn.addEventListener("click", async () => {
    toggleBtn.disabled = true;
    try {
      await apiFetch(`/api/items/${encodeURIComponent(item.id)}`, {
        method: "PATCH",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ status: nextStatus }),
      });
      showToast(nextStatus === "archived" ? "已移入已读归档" : "已恢复为未读");
      loadItems();
    } catch (err) {
      toggleBtn.disabled = false;
      showToast(err.message);
    }
  });
  actions.append(toggleBtn);

  if (safeUrl) {
    const copyBtn = document.createElement("button");
    copyBtn.type = "button";
    copyBtn.className = "btn btn-outline small-btn";
    copyBtn.textContent = "复制链接";
    copyBtn.addEventListener("click", () => copyText(safeUrl, "已复制链接"));
    actions.append(copyBtn);
  }

  const moreWrap = document.createElement("div");
  moreWrap.className = "more-menu-wrap";
  const moreBtn = document.createElement("button");
  moreBtn.type = "button";
  moreBtn.className = "btn btn-outline small-btn more-btn";
  moreBtn.setAttribute("aria-haspopup", "menu");
  moreBtn.setAttribute("aria-expanded", "false");
  moreBtn.setAttribute("aria-label", "更多操作");
  moreBtn.textContent = "⋯";

  const dropdown = document.createElement("div");
  dropdown.className = "more-dropdown";
  dropdown.setAttribute("role", "menu");
  dropdown.hidden = true;

  const editItem = document.createElement("button");
  editItem.type = "button";
  editItem.className = "menu-item";
  editItem.setAttribute("role", "menuitem");
  editItem.append(createSvgIcon(ICON_EDIT), document.createTextNode("编辑信息"));
  editItem.addEventListener("click", () => {
    closeOpenCardMenu(false);
    openEditModal(item);
  });

  const getAiLabel = () => {
    if (item.ai_summary || item.ai_ocr) return "AI 重新分析";
    if (item.ai_status === "failed") return "AI 重试";
    if (item.ai_status === "pending" && Number(item.ai_attempts || 0) > 0) return "AI 待重试";
    return "AI 分析";
  };

  const aiItem = document.createElement("button");
  aiItem.type = "button";
  aiItem.className = "menu-item";
  aiItem.setAttribute("role", "menuitem");
  const aiLabel = document.createTextNode(getAiLabel());
  aiItem.append(createSvgIcon(ICON_SPARKLE), aiLabel);
  aiItem.addEventListener("click", async () => {
    closeOpenCardMenu(false);
    moreBtn.disabled = true;
    moreBtn.textContent = "…";
    showToast("正在请求 AI 分析…");
    try {
      await apiFetch(`/api/items/${encodeURIComponent(item.id)}/analyze`, { method: "POST" });
      showToast("AI 分析完成");
      loadItems();
    } catch (err) {
      showToast(err.message);
      moreBtn.disabled = false;
      moreBtn.textContent = "⋯";
      aiLabel.textContent = getAiLabel();
    }
  });

  const sep = document.createElement("hr");
  sep.className = "menu-sep";
  sep.setAttribute("aria-hidden", "true");

  const delItem = document.createElement("button");
  delItem.type = "button";
  delItem.className = "menu-item menu-danger";
  delItem.setAttribute("role", "menuitem");
  delItem.append(createSvgIcon(ICON_TRASH), document.createTextNode("删除"));
  delItem.addEventListener("click", async () => {
    closeOpenCardMenu(false);
    const ok = await askConfirm({
      title: "删除这条收藏？",
      description: item.title ? `「${item.title.slice(0, 60)}」删除后无法恢复。` : "删除后无法恢复。",
      confirmText: "删除",
      danger: true,
    });
    if (!ok) return;
    moreBtn.disabled = true;
    try {
      await apiFetch(`/api/items/${encodeURIComponent(item.id)}`, { method: "DELETE" });
      showToast("已删除");
      loadItems();
    } catch (err) {
      moreBtn.disabled = false;
      showToast(err.message);
    }
  });

  dropdown.append(editItem, aiItem, sep, delItem);

  moreBtn.addEventListener("click", () => {
    if (!dropdown.hidden) {
      closeOpenCardMenu(false);
    } else {
      if (openCardMenuWrap && openCardMenuWrap !== moreWrap) closeOpenCardMenu(false);
      dropdown.hidden = false;
      moreBtn.setAttribute("aria-expanded", "true");
      openCardMenuWrap = moreWrap;
    }
  });

  moreWrap.append(moreBtn, dropdown);
  actions.append(moreWrap);
  card.append(actions);
  return card;
}

function renderItems(append = false, newItems = []) {
  const grid = $("itemsGrid");
  const empty = $("emptyState");
  closeOpenCardMenu(false);
  updateHeaderAndBatch();

  if (!append) grid.innerHTML = "";

  if (!state.items.length) {
    const hasFilter = state.platform !== "all" || Boolean(state.tag) || Boolean(state.q);
    $("emptyTitle").textContent = hasFilter
      ? "没有找到匹配的收藏"
      : state.status === "archived"
        ? "暂无已读归档"
        : "这里还没有收藏";
    $("emptyDesc").textContent = hasFilter
      ? "尝试更换搜索关键词，或清除当前的平台与标签筛选。"
      : "在手机上通过快捷指令分享帖子或截图，或直接在此页面按 Cmd/Ctrl + V 粘贴链接与图片。";
    $("clearFiltersEmptyBtn").hidden = !hasFilter;
    $("emptyAddBtn").hidden = hasFilter;
    empty.hidden = false;
    return;
  }

  empty.hidden = true;
  const list = append ? newItems : state.items;
  const frag = document.createDocumentFragment();
  for (const item of list) frag.append(createCardElement(item));
  grid.append(frag);
}

function schedulePendingAiRefresh(resetBudget = false) {
  clearTimeout(state.pollTimer);
  state.pollTimer = null;
  if (!state.authenticated) return;
  if (!state.items.some(isFreshPendingAi)) {
    state.pollRemaining = 0;
    return;
  }
  if (resetBudget) state.pollRemaining = 3;
  if (state.pollRemaining <= 0) return;

  const delay = state.pollRemaining === 3 ? 3800 : state.pollRemaining === 2 ? 6000 : 9000;
  state.pollTimer = setTimeout(async () => {
    if (document.hidden || openCardMenuWrap || document.querySelector("dialog[open]")) {
      schedulePendingAiRefresh(false);
      return;
    }
    state.pollRemaining -= 1;
    try {
      const fetchCount = Math.min(Math.max(state.items.length, PAGE_SIZE), 100);
      const params = new URLSearchParams({
        status: state.status,
        platform: state.platform,
        limit: String(fetchCount),
        offset: "0",
      });
      if (state.tag) params.set("tag", state.tag);
      if (state.q) params.set("q", state.q);
      const data = await apiFetch(`/api/items?${params.toString()}`);
      const fetched = data.items || [];
      const sig = (arr) =>
        JSON.stringify(arr.map((i) => [i.id, i.title, i.ai_summary, i.ai_ocr, i.ai_status, i.cover_url, i.tags]));
      renderCounts(data.counts);
      if (sig(state.items) !== sig(fetched)) {
        const y = window.scrollY;
        state.items = fetched;
        state.offset = fetched.length;
        renderItems(false);
        window.scrollTo({ top: y, behavior: "instant" });
      }
      schedulePendingAiRefresh(false);
    } catch {}
  }, delay);
}

async function loadItems(append = false) {
  if (append && (state.loadingMore || !state.hasMore)) return;
  const seq = append ? state.loadSeq : ++state.loadSeq;
  if (append) {
    state.loadingMore = true;
    updateHeaderAndBatch();
  } else {
    state.loadingMore = false;
    state.offset = 0;
  }

  try {
    const params = new URLSearchParams({
      status: state.status,
      platform: state.platform,
      limit: String(PAGE_SIZE),
      offset: String(state.offset),
    });
    if (state.tag) params.set("tag", state.tag);
    if (state.q) params.set("q", state.q);

    const data = await apiFetch(`/api/items?${params.toString()}`);
    if (seq !== state.loadSeq) return;
    const fetched = data.items || [];
    if (typeof data.total === "number") state.total = data.total;
    state.hasMore = Boolean(data.has_more);
    state.items = append ? [...state.items, ...fetched] : fetched;
    state.offset = state.items.length;

    renderCounts(data.counts);
    renderItems(append, fetched);
    if (!append && state.items.some(isFreshPendingAi) && state.pollRemaining === 0) {
      schedulePendingAiRefresh(true);
    }
  } catch (err) {
    if (seq === state.loadSeq) showToast(err.message);
  } finally {
    if (seq === state.loadSeq) {
      state.loadingMore = false;
      updateHeaderAndBatch();
    }
  }
}

function applyLayoutMode(mode) {
  state.layout = mode === "grid" ? "grid" : "masonry";
  localStorage.setItem(LAYOUT_KEY, state.layout);
  const grid = $("itemsGrid");
  grid.classList.toggle("layout-masonry", state.layout === "masonry");
  grid.classList.toggle("layout-grid", state.layout === "grid");
  document.querySelectorAll("[data-layout]").forEach((btn) => {
    btn.classList.toggle("active", btn.dataset.layout === state.layout);
  });
}

function syncSearchPlaceholder() {
  $("searchInput").placeholder = window.matchMedia("(max-width: 768px)").matches
    ? "搜索收藏…"
    : "搜索标题、标签或截图文字…";
}

function showApp() {
  state.authenticated = true;
  $("authView").hidden = true;
  $("appView").hidden = false;
  $("localhostWarning").hidden = !(location.hostname === "localhost" || location.hostname === "127.0.0.1");
  syncSearchPlaceholder();
  applyLayoutMode(state.layout);
  loadItems();
  maybeCheckUpdatesSilently("1.0.0");
}

function showAuthMode(isSetup) {
  state.isSetupMode = isSetup;
  $("authSubtitle").textContent = isSetup ? "首次初始化 · 设置你的访问密码" : "输入访问密码以打开收藏夹";
  $("tokenInput").placeholder = isSetup ? "设置登录密码（至少 6 位）…" : "输入访问密码…";
  $("tokenInput").autocomplete = isSetup ? "new-password" : "current-password";
  $("setupConfirmInput").hidden = !isSetup;
  $("setupConfirmInput").required = isSetup;
  $("setupHint").hidden = !isSetup;
  $("authSubmitBtn").textContent = isSetup ? "完成初始化并进入" : "进入收藏夹";
  $("appView").hidden = true;
  $("authView").hidden = false;
}

async function logout() {
  state.authenticated = false;
  clearTimeout(state.pollTimer);
  closeOpenCardMenu(false);
  try {
    await fetch("/api/auth/logout", { method: "POST", credentials: "same-origin" });
  } catch {}
  showAuthMode(false);
}

function renderVersionInfo(info, currentVersion) {
  const ver = info?.current_version || currentVersion || "1.0.0";
  const textEl = $("versionText");
  const linkEl = $("releaseLink");
  const dotEl = $("updateDot");
  const newBadgeEl = $("versionNewBadge");
  if (info?.has_update && info?.latest_version) {
    textEl.textContent = `当前 v${ver} · 发现新版本 v${info.latest_version}`;
    linkEl.href = info.release_url || "https://github.com/tgkeycc/ClipBox/releases";
    linkEl.hidden = false;
    dotEl.hidden = false;
    newBadgeEl.hidden = false;
  } else if (info?.status === "error") {
    textEl.textContent = `当前 v${ver} · 检查更新失败，请稍后重试`;
    linkEl.hidden = true;
    dotEl.hidden = true;
    newBadgeEl.hidden = true;
  } else if (info?.status === "ok" || info?.status === "no_release") {
    textEl.textContent = `当前 v${ver} · 已是最新版本`;
    linkEl.hidden = true;
    dotEl.hidden = true;
    newBadgeEl.hidden = true;
  } else {
    textEl.textContent = `当前 v${ver}`;
    linkEl.hidden = true;
    dotEl.hidden = true;
    newBadgeEl.hidden = true;
  }
}

async function checkForUpdates(force = false, currentVersion = "1.0.0") {
  const btn = $("checkUpdateBtn");
  if (force) {
    btn.disabled = true;
    btn.textContent = "检查中…";
  }
  try {
    const data = await apiFetch(force ? "/api/version?force=1" : "/api/version");
    try {
      localStorage.setItem(
        "clipbox_version_check",
        JSON.stringify({ ts: Date.now(), data })
      );
    } catch {}
    renderVersionInfo(data, currentVersion);
    if (force) {
      if (data.has_update && data.latest_version) {
        showToast(`发现新版本 v${data.latest_version}`);
      } else if (data.status === "error") {
        showToast("暂无法连接 GitHub 检查更新");
      } else {
        showToast("当前已是最新版本");
      }
    }
  } catch {
    renderVersionInfo({ status: "error", current_version: currentVersion }, currentVersion);
  } finally {
    if (force) {
      btn.disabled = false;
      btn.textContent = "检查更新";
    }
  }
}

function maybeCheckUpdatesSilently(currentVersion) {
  try {
    const raw = localStorage.getItem("clipbox_version_check");
    if (raw) {
      const parsed = JSON.parse(raw);
      if (parsed?.data) {
        renderVersionInfo(parsed.data, currentVersion);
      }
      if (parsed?.ts && Date.now() - Number(parsed.ts) < 24 * 60 * 60 * 1000) {
        return;
      }
    }
  } catch {}
  checkForUpdates(false, currentVersion);
}

async function openSettingsModal() {
  try {
    const data = await apiFetch("/api/settings");
    const appVersion = data.app_version || "1.0.0";
    $("settingsApiUrl").value = `${window.location.origin}/api/collect`;
    const tokenInput = $("settingsApiToken");
    tokenInput.type = "password";
    tokenInput.value = data.api_token || "";
    state.tokenSnapshot = tokenInput.value;
    $("toggleApiTokenBtn").textContent = "显示";
    $("settingsCurrentPassword").value = "";
    $("settingsNewPassword").value = "";
    $("settingsConfirmPassword").value = "";
    syncTokenDirty();
    syncPasswordDirty();

    if (data.storage) {
      const used = Number(data.storage.image_bytes || 0);
      const limit = Number(data.storage.limit_bytes || 500 * 1024 * 1024);
      const pct = Math.min(100, Math.max(used > 0 ? 1 : 0, (used / limit) * 100));
      $("storageText").textContent = `${formatBytes(used)} / 500 MB · ${data.storage.item_count} 条（${data.storage.image_count} 张截图）`;
      $("storageBar").setAttribute("width", `${pct.toFixed(1)}%`);
    }
    $("settingsDialog").showModal();
    maybeCheckUpdatesSilently(appVersion);
  } catch (err) {
    showToast(err.message);
  }
}

async function init() {
  ["addDialog", "editDialog", "settingsDialog", "lightboxDialog", "guideDialog", "confirmDialog"].forEach((id) =>
    setupDialogLightDismiss($(id))
  );
  $("lightboxDialog").addEventListener("close", () => {
    $("lightboxImg").classList.remove("is-zoomed");
    $("lightboxImg").removeAttribute("src");
  });
  $("lightboxImg").addEventListener("click", () => {
    $("lightboxImg").classList.toggle("is-zoomed");
  });

  // Sidebar desktop collapse state
  if (localStorage.getItem(SIDEBAR_COLLAPSE_KEY) === "1") {
    $("sidebar").classList.add("collapsed");
  }
  $("collapseSidebarBtn").addEventListener("click", () => {
    const collapsed = $("sidebar").classList.toggle("collapsed");
    localStorage.setItem(SIDEBAR_COLLAPSE_KEY, collapsed ? "1" : "0");
  });

  // Auth form
  $("authForm").addEventListener("submit", async (e) => {
    e.preventDefault();
    const password = $("tokenInput").value.trim();
    const errEl = $("authError");
    errEl.hidden = true;
    try {
      if (state.isSetupMode) {
        if (password.length < 6) throw new Error("登录密码长度至少需要 6 位");
        if (password !== $("setupConfirmInput").value.trim()) throw new Error("两次输入的密码不一致");
        const res = await fetch("/api/auth/setup", {
          method: "POST",
          credentials: "same-origin",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ password }),
        });
        const data = await res.json().catch(() => ({}));
        if (!res.ok) throw new Error(data.error || "初始化失败");
        $("tokenInput").value = "";
        $("setupConfirmInput").value = "";
        showApp();
        showToast("初始化完成，可在左下角「系统设置」查看 API_TOKEN");
        return;
      }
      const res = await fetch("/api/auth/login", {
        method: "POST",
        credentials: "same-origin",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ password }),
      });
      const data = await res.json().catch(() => ({}));
      if (data.needs_setup) {
        showAuthMode(true);
        return;
      }
      if (!res.ok) throw new Error(data.error || "密码不正确");
      $("tokenInput").value = "";
      showApp();
    } catch (err) {
      errEl.textContent = err.message || "验证失败";
      errEl.hidden = false;
    }
  });

  $("openDrawerBtn").addEventListener("click", openDrawer);
  $("closeDrawerBtn").addEventListener("click", closeDrawer);
  $("drawerBackdrop").addEventListener("click", closeDrawer);
  $("logoutBtn").addEventListener("click", () => {
    closeDrawer();
    logout();
  });

  $("themeToggleBtn").addEventListener("click", toggleColorScheme);
  darkMedia.addEventListener("change", syncThemeUI);
  syncThemeUI();

  document.addEventListener("pointerdown", (e) => {
    if (openCardMenuWrap && !openCardMenuWrap.contains(e.target)) closeOpenCardMenu(false);
  });

  window.addEventListener("keydown", (e) => {
    if (e.key === "Escape") {
      if (openCardMenuWrap) {
        closeOpenCardMenu(true);
        return;
      }
      closeDrawer();
      return;
    }
    if (!state.authenticated || document.querySelector("dialog[open]")) return;
    if ((e.metaKey || e.ctrlKey) && e.key.toLowerCase() === "k") {
      e.preventDefault();
      $("searchInput").focus();
      $("searchInput").select();
      return;
    }
    const tag = document.activeElement?.tagName;
    if (tag !== "INPUT" && tag !== "TEXTAREA" && e.key === "/" && !e.metaKey && !e.ctrlKey && !e.altKey) {
      e.preventDefault();
      $("searchInput").focus();
    }
  });

  window.matchMedia("(max-width: 768px)").addEventListener("change", syncSearchPlaceholder);

  $("refreshBtn").addEventListener("click", () => {
    loadItems(false);
    showToast("已刷新");
  });
  $("openAddBtn").addEventListener("click", () => {
    syncAddDirty();
    $("addDialog").showModal();
  });
  $("emptyAddBtn").addEventListener("click", () => {
    syncAddDirty();
    $("addDialog").showModal();
  });
  $("clearFiltersEmptyBtn").addEventListener("click", clearAllFilters);
  $("openSettingsBtn").addEventListener("click", () => {
    closeDrawer();
    openSettingsModal();
  });
  $("openGuideBtn").addEventListener("click", () => {
    closeDrawer();
    $("guideDialog").showModal();
  });

  $("loadMoreBtn").addEventListener("click", () => loadItems(true));
  if ("IntersectionObserver" in window) {
    new IntersectionObserver(
      (entries) => {
        if (entries[0]?.isIntersecting && state.authenticated && state.hasMore && !state.loadingMore) {
          loadItems(true);
        }
      },
      { rootMargin: "200px" }
    ).observe($("loadMoreWrap"));
  }

  // Batch actions
  $("batchReadBtn").addEventListener("click", async () => {
    const ok = await askConfirm({
      title: "全部标为已读？",
      description: "将把当前筛选出的未读内容移入「已读归档」。",
      confirmText: "全部已读",
    });
    if (!ok) return;
    const btn = $("batchReadBtn");
    btn.disabled = true;
    try {
      const res = await apiFetch("/api/items/batch", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ action: "mark_all_read", platform: state.platform, tag: state.tag, q: state.q }),
      });
      showToast(`已将 ${res.count ?? 0} 条移入已读归档`);
      loadItems();
    } catch (err) {
      showToast(err.message);
    } finally {
      btn.disabled = false;
    }
  });

  $("batchClearBtn").addEventListener("click", async () => {
    const ok = await askConfirm({
      title: "永久清空已读归档？",
      description: "将永久删除当前筛选范围内的已读内容与关联截图，释放 D1 存储空间。此操作不可恢复。",
      confirmText: "永久清空",
      danger: true,
    });
    if (!ok) return;
    const btn = $("batchClearBtn");
    btn.disabled = true;
    try {
      const res = await apiFetch("/api/items/batch", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ action: "clear_read", platform: state.platform, tag: state.tag, q: state.q }),
      });
      showToast(`已清空 ${res.count ?? 0} 条已读内容`);
      loadItems();
    } catch (err) {
      showToast(err.message);
    } finally {
      btn.disabled = false;
    }
  });

  // Settings controls
  $("checkUpdateBtn").addEventListener("click", () => {
    checkForUpdates(true);
  });
  $("copyApiUrlBtn").addEventListener("click", () => {
    const val = $("settingsApiUrl").value.trim();
    if (val) copyText(val, "API_URL 已复制");
  });
  $("toggleApiTokenBtn").addEventListener("click", () => {
    const input = $("settingsApiToken");
    const hidden = input.type === "password";
    input.type = hidden ? "text" : "password";
    $("toggleApiTokenBtn").textContent = hidden ? "隐藏" : "显示";
  });
  $("copyApiTokenBtn").addEventListener("click", () => {
    const val = $("settingsApiToken").value.trim();
    if (val) copyText(val, "API_TOKEN 已复制");
  });
  $("genApiTokenBtn").addEventListener("click", async () => {
    if ($("settingsApiToken").value.trim()) {
      const ok = await askConfirm({
        title: "生成新的随机 API_TOKEN？",
        description: "保存后旧令牌将立即失效，手机快捷指令的 Authorization 头部需同步更新。",
        confirmText: "生成新令牌",
      });
      if (!ok) return;
    }
    const bytes = new Uint8Array(16);
    crypto.getRandomValues(bytes);
    const token = Array.from(bytes, (b) => b.toString(16).padStart(2, "0")).join("");
    $("settingsApiToken").value = token;
    $("settingsApiToken").type = "text";
    $("toggleApiTokenBtn").textContent = "隐藏";
    syncTokenDirty();
    showToast("已生成新令牌，点击「保存令牌」生效");
  });

  $("settingsApiToken").addEventListener("input", syncTokenDirty);
  ["settingsCurrentPassword", "settingsNewPassword", "settingsConfirmPassword"].forEach((id) =>
    $(id).addEventListener("input", syncPasswordDirty)
  );

  $("apiTokenForm").addEventListener("submit", async (e) => {
    e.preventDefault();
    const btn = $("saveApiTokenBtn");
    btn.disabled = true;
    try {
      const api_token = $("settingsApiToken").value.trim();
      await apiFetch("/api/settings", {
        method: "PATCH",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ api_token }),
      });
      state.tokenSnapshot = api_token;
      syncTokenDirty();
      showToast("API_TOKEN 已更新");
    } catch (err) {
      showToast(err.message);
      syncTokenDirty();
    }
  });

  $("passwordForm").addEventListener("submit", async (e) => {
    e.preventDefault();
    const btn = $("savePasswordBtn");
    btn.disabled = true;
    try {
      await apiFetch("/api/settings", {
        method: "PATCH",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          current_password: $("settingsCurrentPassword").value.trim(),
          new_password: $("settingsNewPassword").value.trim(),
        }),
      });
      $("settingsCurrentPassword").value = "";
      $("settingsNewPassword").value = "";
      $("settingsConfirmPassword").value = "";
      syncPasswordDirty();
      showToast("登录密码已更新，其他设备会话已自动失效");
    } catch (err) {
      showToast(err.message);
      syncPasswordDirty();
    }
  });

  // Navigation filters
  document.querySelectorAll("[data-layout]").forEach((btn) =>
    btn.addEventListener("click", () => applyLayoutMode(btn.dataset.layout))
  );
  document.querySelectorAll("[data-status]").forEach((btn) =>
    btn.addEventListener("click", () => {
      document.querySelectorAll("[data-status]").forEach((b) => b.classList.remove("active"));
      btn.classList.add("active");
      state.status = btn.dataset.status;
      closeDrawer();
      loadItems();
    })
  );
  document.querySelectorAll("[data-platform]").forEach((btn) =>
    btn.addEventListener("click", () => {
      document.querySelectorAll("[data-platform]").forEach((b) => b.classList.remove("active"));
      btn.classList.add("active");
      state.platform = btn.dataset.platform;
      closeDrawer();
      loadItems();
    })
  );

  // Search
  let searchTimer;
  $("searchInput").addEventListener("input", (e) => {
    syncSearchWrapState();
    clearTimeout(searchTimer);
    searchTimer = setTimeout(() => {
      state.q = e.target.value.trim();
      loadItems();
    }, 220);
  });
  $("searchInput").addEventListener("keydown", (e) => {
    if (e.key === "Escape") {
      if (e.target.value) {
        e.preventDefault();
        e.target.value = "";
        syncSearchWrapState();
        clearTimeout(searchTimer);
        state.q = "";
        loadItems();
      } else {
        e.target.blur();
      }
    }
  });

  // Add & Dropzone
  const updateDropzone = () => {
    const file = $("addImage").files?.[0];
    const dz = $("addImageDropzone");
    if (file) {
      dz.classList.add("has-file");
      $("addImageTitle").textContent = file.name;
      $("addImageName").textContent = `${formatBytes(file.size)} · 上传时将自动压缩至 500 KB 内`;
    } else {
      dz.classList.remove("has-file");
      $("addImageTitle").textContent = "选择图片";
      $("addImageName").textContent = "点击选择，或把图片拖到这里";
    }
    syncAddDirty();
  };

  ["addText", "addTitle", "addNote", "addTags"].forEach((id) => $(id).addEventListener("input", syncAddDirty));
  $("addImage").addEventListener("change", updateDropzone);

  const dz = $("addImageDropzone");
  ["dragenter", "dragover"].forEach((ev) =>
    dz.addEventListener(ev, (e) => {
      e.preventDefault();
      dz.classList.add("is-dragover");
    })
  );
  ["dragleave", "drop"].forEach((ev) =>
    dz.addEventListener(ev, (e) => {
      e.preventDefault();
      dz.classList.remove("is-dragover");
    })
  );
  dz.addEventListener("drop", (e) => {
    const file = e.dataTransfer?.files?.[0];
    if (!file || !file.type.startsWith("image/")) {
      showToast("请拖入图片文件");
      return;
    }
    const dt = new DataTransfer();
    dt.items.add(file);
    $("addImage").files = dt.files;
    updateDropzone();
  });

  $("addForm").addEventListener("submit", async (e) => {
    e.preventDefault();
    setBtnDirty($("addSubmitBtn"), false);
    try {
      const form = new FormData();
      form.set("text", $("addText").value);
      form.set("title", $("addTitle").value);
      form.set("note", $("addNote").value);
      form.set("tags", $("addTags").value);
      const file = $("addImage").files?.[0];
      if (file) form.set("image", await compressImageFile(file));
      const res = await apiFetch("/api/collect", { method: "POST", body: form });
      $("addForm").reset();
      updateDropzone();
      $("addDialog").close();
      showToast(res.duplicate ? "该内容已收藏过，未重复保存" : "已保存，AI 正在后台提取摘要…");
      state.pollRemaining = 3;
      loadItems();
    } catch (err) {
      showToast(err.message);
      syncAddDirty();
    }
  });

  // Edit form
  ["editTitle", "editNote", "editTags"].forEach((id) => $(id).addEventListener("input", syncEditDirty));
  $("editForm").addEventListener("submit", async (e) => {
    e.preventDefault();
    setBtnDirty($("editSubmitBtn"), false);
    try {
      await apiFetch(`/api/items/${encodeURIComponent($("editId").value)}`, {
        method: "PATCH",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          title: $("editTitle").value,
          note: $("editNote").value,
          tags: $("editTags").value,
        }),
      });
      $("editDialog").close();
      showToast("修改已保存");
      loadItems();
    } catch (err) {
      showToast(err.message);
      syncEditDirty();
    }
  });

  // Global paste shortcut
  window.addEventListener("paste", async (e) => {
    if (!state.authenticated) return;
    const tag = document.activeElement?.tagName;
    if (tag === "INPUT" || tag === "TEXTAREA") return;
    for (const item of e.clipboardData?.items || []) {
      if (item.type.startsWith("image/")) {
        const file = item.getAsFile();
        if (!file) continue;
        try {
          const form = new FormData();
          form.set("image", await compressImageFile(file));
          const res = await apiFetch("/api/collect", { method: "POST", body: form });
          showToast(res.duplicate ? "该截图已收藏过，未重复保存" : "粘贴的截图已保存，AI 正在后台识图…");
          state.pollRemaining = 3;
          loadItems();
        } catch (err) {
          showToast(err.message);
        }
        return;
      }
    }
    const text = e.clipboardData?.getData("text")?.trim();
    if (text && /https?:\/\/[^\s<>"{}|\\^`[\]]+/i.test(text)) {
      try {
        const res = await apiFetch("/api/collect", {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ text }),
        });
        showToast(res.duplicate ? "该链接已收藏过，未重复保存" : "粘贴的内容已保存，AI 正在后台提取摘要…");
        state.pollRemaining = 3;
        loadItems();
      } catch (err) {
        showToast(err.message);
      }
    }
  });

  // Init session check
  const statusData = await fetch("/api/auth/status", { credentials: "same-origin" })
    .then((r) => r.json())
    .catch(() => ({ initialized: true }));
  if (!statusData.initialized) {
    showAuthMode(true);
    return;
  }
  try {
    const verifyRes = await fetch("/api/auth/verify", { credentials: "same-origin" });
    if (verifyRes.ok) {
      showApp();
      return;
    }
  } catch {}
  showAuthMode(false);
}

init();

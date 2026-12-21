const LAYOUT_KEY = "clipbox_layout_mode";
const COLOR_SCHEME_KEY = "color-scheme";
const PAGE_SIZE = 40;
const MAX_SIDEBAR_TAGS = 12;

const PLATFORM_LABELS = {
  wechat: "公众号",
  xhs: "小红书",
  zhihu: "知乎",
  x: "X",
  douyin: "抖音",
  bilibili: "B 站",
  web: "网页",
  image: "截图",
  text: "文本",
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
};

const $ = (id) => document.getElementById(id);

function isSafeHttpUrl(url) {
  return typeof url === "string" && /^https?:\/\//i.test(url.trim());
}

function showToast(msg) {
  const el = $("toast");
  el.textContent = msg;
  el.hidden = false;
  if (typeof el.showPopover === "function") {
    try {
      el.showPopover();
    } catch {}
  }
  clearTimeout(showToast._t);
  showToast._t = setTimeout(() => {
    if (typeof el.hidePopover === "function") {
      try {
        el.hidePopover();
      } catch {}
    }
    el.hidden = true;
  }, 2800);
}

// Fallback for browsers without <dialog closedby="any"> support (e.g. Safari)
function setupDialogLightDismiss(dialog) {
  dialog.querySelectorAll("[data-close-dialog]").forEach((btn) => {
    btn.addEventListener("click", () => dialog.close());
  });

  if (!("closedBy" in HTMLDialogElement.prototype)) {
    dialog.addEventListener("click", (event) => {
      if (event.target !== dialog) return;
      const rect = dialog.getBoundingClientRect();
      const inside =
        rect.top <= event.clientY &&
        event.clientY <= rect.top + rect.height &&
        rect.left <= event.clientX &&
        event.clientX <= rect.left + rect.width;
      if (!inside) {
        dialog.close();
      }
    });
  }
}

async function apiFetch(path, options = {}) {
  const res = await fetch(path, {
    credentials: "same-origin",
    ...options,
  });
  if (res.status === 401) {
    state.authenticated = false;
    showAuthMode(false);
    throw new Error("登录状态已失效，请重新登录");
  }
  const data = await res.json().catch(() => ({}));
  if (!res.ok) {
    throw new Error(data.error || `请求失败 (${res.status})`);
  }
  return data;
}

function formatTime(ms) {
  const d = new Date(ms);
  const pad = (n) => String(n).padStart(2, "0");
  return `${d.getMonth() + 1}-${pad(d.getDate())} ${pad(d.getHours())}:${pad(d.getMinutes())}`;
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
  if (file.size <= 180 * 1024 && WEB_SAFE_IMAGE_TYPES.has(file.type)) {
    return file;
  }
  let bitmap;
  try {
    bitmap = await createImageBitmap(file);
  } catch {
    if (/heic|heif/i.test(file.type || file.name || "")) {
      throw new Error("当前浏览器无法直接解码 HEIC 原图，请先转换为 JPEG/PNG 再上传");
    }
    return file;
  }
  try {
    const renderAtWidth = async (maxW, quality) => {
      const scale = bitmap.width > maxW ? maxW / bitmap.width : 1;
      const canvas = document.createElement("canvas");
      canvas.width = Math.max(1, Math.round(bitmap.width * scale));
      canvas.height = Math.max(1, Math.round(bitmap.height * scale));
      const ctx = canvas.getContext("2d");
      ctx.drawImage(bitmap, 0, 0, canvas.width, canvas.height);
      return new Promise((resolve) => canvas.toBlob(resolve, "image/jpeg", quality));
    };

    let blob = await renderAtWidth(1080, 0.6);
    if (blob && blob.size > 480 * 1024) {
      blob = await renderAtWidth(1080, 0.45);
    }
    if (blob && blob.size > 480 * 1024) {
      const ratio = Math.min(0.75, Math.sqrt((450 * 1024) / blob.size));
      const smallerWidth = Math.max(540, Math.round(1080 * ratio));
      blob = await renderAtWidth(smallerWidth, 0.45);
    }
    if (!blob) return file;
    return new File([blob], "screenshot.jpg", { type: "image/jpeg" });
  } finally {
    bitmap.close?.();
  }
}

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
  const tagEntries = Object.entries(counts.tags || {}).sort((a, b) => b[1] - a[1]);
  tagsNav.innerHTML = "";
  if (!tagEntries.length) {
    const empty = document.createElement("span");
    empty.className = "muted small-text";
    empty.textContent = "暂无标签";
    tagsNav.append(empty);
    return;
  }

  const visibleEntries = state.showAllTags
    ? tagEntries
    : tagEntries.slice(0, MAX_SIDEBAR_TAGS);

  if (
    !state.showAllTags &&
    state.tag &&
    !visibleEntries.some(([name]) => name === state.tag)
  ) {
    const activeEntry = tagEntries.find(([name]) => name === state.tag);
    if (activeEntry) visibleEntries.push(activeEntry);
  }

  for (const [name, cnt] of visibleEntries) {
    const btn = document.createElement("button");
    btn.type = "button";
    btn.className = `tag-pill${state.tag === name ? " active" : ""}`;
    btn.textContent = `#${name} (${cnt})`;
    btn.addEventListener("click", () => selectTag(name));
    tagsNav.append(btn);
  }

  const hiddenCount = tagEntries.length - MAX_SIDEBAR_TAGS;
  if (hiddenCount > 0) {
    const toggleBtn = document.createElement("button");
    toggleBtn.type = "button";
    toggleBtn.className = "tag-pill muted";
    toggleBtn.textContent = state.showAllTags ? "收起" : `展开全部 (+${hiddenCount})`;
    toggleBtn.addEventListener("click", () => {
      state.showAllTags = !state.showAllTags;
      renderCounts(state.lastCounts);
    });
    tagsNav.append(toggleBtn);
  }
}

function openEditModal(item) {
  $("editId").value = item.id;
  $("editTitle").value = item.title || "";
  $("editNote").value = item.note || "";
  $("editTags").value = item.tags || "";
  $("editDialog").showModal();
}

function updateBatchButtons() {
  const hasItems = state.items.length > 0;
  $("batchReadBtn").hidden = !(state.status === "unread" && hasItems);
  $("batchClearBtn").hidden = !(state.status === "archived" && hasItems);

  const statusLabels = { unread: "未读", archived: "已读", all: "全部收藏" };
  const parts = [statusLabels[state.status] || "未读"];
  if (state.platform !== "all") {
    parts.push(PLATFORM_LABELS[state.platform] || state.platform);
  }
  if (state.tag) {
    parts.push(`#${state.tag}`);
  }
  const totalCount = Math.max(state.total, state.items.length);
  parts.push(`${totalCount} 条`);
  const summaryEl = $("listSummary");
  if (summaryEl) summaryEl.textContent = parts.join(" · ");

  const loadMoreWrap = $("loadMoreWrap");
  const loadMoreBtn = $("loadMoreBtn");
  if (loadMoreWrap && loadMoreBtn) {
    loadMoreWrap.hidden = !state.hasMore;
    loadMoreBtn.disabled = state.loadingMore;
    loadMoreBtn.textContent = state.loadingMore ? "加载中…" : "加载更多";
  }
}

function createCardElement(item) {
  const card = document.createElement("article");
  card.className = "card";

  const meta = document.createElement("div");
  meta.className = "card-meta";
  const badge = document.createElement("span");
  badge.className = "badge";
  badge.textContent = PLATFORM_LABELS[item.platform] || item.platform;
  const time = document.createElement("time");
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
    urlEl.textContent = safeUrl;
    card.append(urlEl);
  }

  if (item.ai_summary) {
    const aiBox = document.createElement("div");
    aiBox.className = "ai-box";
    const aiText = document.createElement("span");
    aiText.className = "ai-text";
    aiText.textContent = `✨ ${item.ai_summary}`;
    aiBox.append(aiText);
    card.append(aiBox);
  }

  if (item.note) {
    const noteEl = document.createElement("p");
    noteEl.className = "card-note";
    noteEl.textContent = `📝 ${item.note}`;
    card.append(noteEl);
  }

  if (item.has_image || item.cover_url) {
    const imgUrl = item.has_image
      ? `/api/items/${encodeURIComponent(item.id)}/image`
      : `/api/items/${encodeURIComponent(item.id)}/cover`;
    const img = document.createElement("img");
    img.className = "card-thumb";
    img.src = imgUrl;
    img.alt = item.title || "封面缩略图";
    img.loading = "lazy";
    img.addEventListener("error", () => img.remove());
    img.addEventListener("click", () => {
      const lbImg = $("lightboxImg");
      lbImg.removeAttribute("src");
      $("lightboxTitle").textContent = item.title || "图片预览";
      lbImg.src = imgUrl;
      $("lightboxDialog").showModal();
    });
    card.append(img);
  }

  if (item.ai_ocr) {
    const details = document.createElement("details");
    details.className = "ai-ocr";
    const summary = document.createElement("summary");
    summary.textContent = "🔍 识别文字 (OCR)";
    const pre = document.createElement("pre");
    pre.textContent = item.ai_ocr;
    details.append(summary, pre);
    card.append(details);
  }

  const tagList = (item.tags || "")
    .split(",")
    .map((t) => t.trim())
    .filter(Boolean);
  if (tagList.length) {
    const tagsWrap = document.createElement("div");
    tagsWrap.className = "card-tags";
    for (const t of tagList) {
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

  if (safeUrl) {
    const copyBtn = document.createElement("button");
    copyBtn.className = "btn btn-ghost small-btn";
    copyBtn.textContent = "复制链接";
    copyBtn.addEventListener("click", () => copyText(safeUrl, "已复制链接"));
    actions.append(copyBtn);
  }

  const editBtn = document.createElement("button");
  editBtn.className = "btn btn-ghost small-btn";
  editBtn.textContent = "编辑";
  editBtn.addEventListener("click", () => openEditModal(item));
  actions.append(editBtn);

  const getAiBtnLabel = () => {
    if (item.ai_summary || item.ai_ocr) return "✨ AI 重新分析";
    if (item.ai_status === "failed") return "⚠️ AI 重试";
    if (item.ai_status === "pending" && Number(item.ai_attempts || 0) > 0) return "↻ AI 待重试";
    return "✨ AI 分析";
  };

  const aiBtn = document.createElement("button");
  aiBtn.className = "btn btn-ghost small-btn";
  aiBtn.textContent = getAiBtnLabel();
  if (!item.ai_summary && !item.ai_ocr && item.ai_status === "failed") {
    aiBtn.title = "自动 AI 分析多次未完成，点击手动重试";
  } else if (!item.ai_summary && !item.ai_ocr && Number(item.ai_attempts || 0) > 0) {
    aiBtn.title = "将在每日额度重置后自动补跑，也可点击立即重试";
  }
  aiBtn.addEventListener("click", async () => {
    aiBtn.disabled = true;
    aiBtn.textContent = "分析中…";
    try {
      await apiFetch(`/api/items/${encodeURIComponent(item.id)}/analyze`, {
        method: "POST",
      });
      showToast("AI 分析完成");
      loadItems();
    } catch (err) {
      showToast(err.message);
      aiBtn.disabled = false;
      aiBtn.textContent = getAiBtnLabel();
    }
  });
  actions.append(aiBtn);

  const toggleBtn = document.createElement("button");
  toggleBtn.className = "btn btn-ghost small-btn";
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
      showToast(nextStatus === "archived" ? "已标为已读" : "已标为未读");
      loadItems();
    } catch (err) {
      toggleBtn.disabled = false;
      showToast(err.message);
    }
  });
  actions.append(toggleBtn);

  const delBtn = document.createElement("button");
  delBtn.className = "btn btn-ghost small-btn btn-danger";
  delBtn.textContent = "删除";
  delBtn.addEventListener("click", async () => {
    if (!confirm("确定删除这条收藏吗？")) return;
    delBtn.disabled = true;
    try {
      await apiFetch(`/api/items/${encodeURIComponent(item.id)}`, { method: "DELETE" });
      showToast("已删除");
      loadItems();
    } catch (err) {
      delBtn.disabled = false;
      showToast(err.message);
    }
  });
  actions.append(delBtn);

  card.append(actions);
  return card;
}

function renderItems(append = false, newItems = []) {
  const grid = $("itemsGrid");
  const empty = $("emptyState");
  updateBatchButtons();

  if (!append) {
    grid.innerHTML = "";
  }

  if (!state.items.length) {
    empty.hidden = false;
    return;
  }
  empty.hidden = true;

  const listToRender = append ? newItems : state.items;
  const fragment = document.createDocumentFragment();
  for (const item of listToRender) {
    fragment.append(createCardElement(item));
  }
  grid.append(fragment);
}

async function loadItems(append = false) {
  if (append && (state.loadingMore || !state.hasMore)) return;

  const seq = append ? state.loadSeq : ++state.loadSeq;
  if (append) {
    state.loadingMore = true;
    updateBatchButtons();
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
    if (typeof data.total === "number") {
      state.total = data.total;
    }
    state.hasMore = Boolean(data.has_more);
    state.items = append ? [...state.items, ...fetched] : fetched;
    state.offset = state.items.length;

    renderCounts(data.counts);
    renderItems(append, fetched);
  } catch (err) {
    if (seq === state.loadSeq) {
      showToast(err.message);
    }
  } finally {
    if (seq === state.loadSeq) {
      state.loadingMore = false;
      updateBatchButtons();
    }
  }
}

const darkMedia = window.matchMedia("(prefers-color-scheme: dark)");

function getSystemScheme() {
  return darkMedia.matches ? "dark" : "light";
}

function getEffectiveScheme() {
  let stored = null;
  try {
    stored = localStorage.getItem(COLOR_SCHEME_KEY);
  } catch {}
  return stored === "dark" || stored === "light" ? stored : getSystemScheme();
}

function syncThemeUI() {
  const effective = getEffectiveScheme();
  const desktopBtn = $("themeToggleBtn");
  const mobileBtn = $("mobileThemeBtn");
  if (desktopBtn) {
    desktopBtn.textContent = effective === "dark" ? "☀️ 浅色" : "🌙 深色";
    desktopBtn.title = effective === "dark" ? "切换到浅色模式" : "切换到深色模式";
  }
  if (mobileBtn) {
    mobileBtn.textContent = effective === "dark" ? "☀️" : "🌙";
  }
}

function toggleColorScheme() {
  const target = getEffectiveScheme() === "dark" ? "light" : "dark";
  const meta = document.querySelector('meta[name="color-scheme"]');
  try {
    if (target === getSystemScheme()) {
      localStorage.removeItem(COLOR_SCHEME_KEY);
      if (meta) meta.content = "light dark";
    } else {
      localStorage.setItem(COLOR_SCHEME_KEY, target);
      if (meta) meta.content = target;
    }
  } catch {
    if (meta) meta.content = target;
  }
  syncThemeUI();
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

function showApp() {
  state.authenticated = true;
  $("authView").hidden = true;
  $("appView").hidden = false;
  $("apiEndpointCode").textContent = `${location.origin}/api/collect`;
  applyLayoutMode(state.layout);
  loadItems();
}

async function logout() {
  state.authenticated = false;
  try {
    await fetch("/api/auth/logout", { method: "POST", credentials: "same-origin" });
  } catch {}
  showAuthMode(false);
}

function formatBytes(bytes) {
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  return `${(bytes / (1024 * 1024)).toFixed(2)} MB`;
}

async function openSettingsModal() {
  try {
    const data = await apiFetch("/api/settings");
    $("settingsApiToken").value = data.api_token || "";
    $("settingsCurrentPassword").value = "";
    $("settingsNewPassword").value = "";
    $("settingsConfirmPassword").value = "";
    if (data.storage) {
      const used = Number(data.storage.image_bytes || 0);
      const limit = Number(data.storage.limit_bytes || 500 * 1024 * 1024);
      const pct = Math.min(100, Math.max(used > 0 ? 1 : 0, (used / limit) * 100));
      $("storageText").textContent = `${formatBytes(used)} / 500 MB（共 ${data.storage.item_count} 条，含 ${data.storage.image_count} 张截图）`;
      $("storageBar").setAttribute("width", `${pct.toFixed(1)}%`);
    }
    $("settingsDialog").showModal();
  } catch (err) {
    showToast(err.message);
  }
}

function showAuthMode(isSetup) {
  state.isSetupMode = isSetup;
  $("authSubtitle").textContent = isSetup
    ? "首次初始化 · 设置你的访问密码"
    : "输入访问密码以打开收藏夹";
  $("tokenInput").placeholder = isSetup ? "设置登录密码（至少 6 位）..." : "输入访问密码...";
  $("tokenInput").autocomplete = isSetup ? "new-password" : "current-password";
  $("setupConfirmInput").hidden = !isSetup;
  $("setupConfirmInput").required = isSetup;
  $("setupHint").hidden = !isSetup;
  $("authSubmitBtn").textContent = isSetup ? "完成初始化并进入" : "进入收藏夹";
  $("appView").hidden = true;
  $("authView").hidden = false;
}

async function init() {
  // Clean up any legacy localStorage token from earlier versions
  try {
    localStorage.removeItem("clipbox_api_token");
  } catch {}

  ["addDialog", "editDialog", "settingsDialog", "lightboxDialog", "guideDialog"].forEach((id) =>
    setupDialogLightDismiss($(id))
  );
  $("lightboxDialog")?.addEventListener("close", () => {
    $("lightboxImg")?.removeAttribute("src");
  });

  $("authForm").addEventListener("submit", async (e) => {
    e.preventDefault();
    const password = $("tokenInput").value.trim();
    const errEl = $("authError");
    errEl.hidden = true;
    try {
      if (state.isSetupMode) {
        const confirmPwd = $("setupConfirmInput").value.trim();
        if (password.length < 6) {
          throw new Error("登录密码长度至少需要 6 位");
        }
        if (password !== confirmPwd) {
          throw new Error("两次输入的密码不一致");
        }
        const res = await fetch("/api/auth/setup", {
          method: "POST",
          credentials: "same-origin",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ password }),
        });
        const data = await res.json().catch(() => ({}));
        if (!res.ok) {
          throw new Error(data.error || "初始化失败");
        }
        $("tokenInput").value = "";
        $("setupConfirmInput").value = "";
        showApp();
        showToast("初始化完成！可在左下角「设置」中查看自动生成的 API_TOKEN");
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
      if (!res.ok) {
        throw new Error(data.error || "密码不正确");
      }
      $("tokenInput").value = "";
      showApp();
    } catch (err) {
      errEl.textContent = err.message || "验证失败";
      errEl.hidden = false;
    }
  });

  $("openDrawerBtn")?.addEventListener("click", openDrawer);
  $("closeDrawerBtn")?.addEventListener("click", closeDrawer);
  $("drawerBackdrop")?.addEventListener("click", closeDrawer);
  window.addEventListener("keydown", (e) => {
    if (e.key === "Escape") closeDrawer();
  });

  $("logoutBtn").addEventListener("click", () => {
    closeDrawer();
    logout();
  });
  $("themeToggleBtn")?.addEventListener("click", toggleColorScheme);
  $("mobileThemeBtn")?.addEventListener("click", toggleColorScheme);
  darkMedia.addEventListener("change", syncThemeUI);
  window.addEventListener("storage", (e) => {
    if (e.key === COLOR_SCHEME_KEY) {
      const meta = document.querySelector('meta[name="color-scheme"]');
      if (meta) meta.content = e.newValue ?? "light dark";
      syncThemeUI();
    }
  });
  syncThemeUI();

  $("loadMoreBtn")?.addEventListener("click", () => loadItems(true));

  if ("IntersectionObserver" in window && $("loadMoreWrap")) {
    const observer = new IntersectionObserver(
      (entries) => {
        if (entries[0]?.isIntersecting && state.authenticated && state.hasMore && !state.loadingMore) {
          loadItems(true);
        }
      },
      { rootMargin: "200px" }
    );
    observer.observe($("loadMoreWrap"));
  }

  $("batchReadBtn")?.addEventListener("click", async () => {
    if (!confirm("确定将当前筛选出的未读内容全部标为已读吗？")) return;
    const btn = $("batchReadBtn");
    btn.disabled = true;
    try {
      const res = await apiFetch("/api/items/batch", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          action: "mark_all_read",
          platform: state.platform,
          tag: state.tag,
          q: state.q,
        }),
      });
      showToast(`已将 ${res.count ?? 0} 条标为已读`);
      loadItems();
    } catch (err) {
      showToast(err.message);
    } finally {
      btn.disabled = false;
    }
  });

  $("batchClearBtn")?.addEventListener("click", async () => {
    if (!confirm("确定永久清空当前筛选出的已读内容吗？此操作不可恢复。")) return;
    const btn = $("batchClearBtn");
    btn.disabled = true;
    try {
      const res = await apiFetch("/api/items/batch", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          action: "clear_read",
          platform: state.platform,
          tag: state.tag,
          q: state.q,
        }),
      });
      showToast(`已清空 ${res.count ?? 0} 条已读内容`);
      loadItems();
    } catch (err) {
      showToast(err.message);
    } finally {
      btn.disabled = false;
    }
  });

  $("refreshBtn").addEventListener("click", () => loadItems(false));
  $("openAddBtn").addEventListener("click", () => $("addDialog").showModal());
  $("openSettingsBtn").addEventListener("click", () => {
    closeDrawer();
    openSettingsModal();
  });
  $("openGuideBtn").addEventListener("click", () => {
    closeDrawer();
    $("guideDialog").showModal();
  });
  $("copyEndpointBtn").addEventListener("click", () =>
    copyText(`${location.origin}/api/collect`, "接口地址已复制")
  );

  $("copyApiTokenBtn").addEventListener("click", () => {
    const val = $("settingsApiToken").value.trim();
    if (!val) return;
    copyText(val, "API_TOKEN 已复制");
  });

  $("genApiTokenBtn").addEventListener("click", () => {
    const bytes = new Uint8Array(16);
    crypto.getRandomValues(bytes);
    const token = Array.from(bytes, (b) => b.toString(16).padStart(2, "0")).join("");
    $("settingsApiToken").value = token;
  });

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
      showToast("API_TOKEN 已更新");
    } catch (err) {
      showToast(err.message);
    } finally {
      btn.disabled = false;
    }
  });

  $("passwordForm").addEventListener("submit", async (e) => {
    e.preventDefault();
    const currentPwd = $("settingsCurrentPassword").value.trim();
    const pwd = $("settingsNewPassword").value.trim();
    const confirmPwd = $("settingsConfirmPassword").value.trim();
    if (!currentPwd) {
      showToast("请输入当前登录密码");
      return;
    }
    if (pwd.length < 6) {
      showToast("新登录密码长度至少需要 6 位");
      return;
    }
    if (pwd !== confirmPwd) {
      showToast("两次输入的新密码不一致");
      return;
    }
    const btn = $("savePasswordBtn");
    btn.disabled = true;
    try {
      await apiFetch("/api/settings", {
        method: "PATCH",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ current_password: currentPwd, new_password: pwd }),
      });
      $("settingsCurrentPassword").value = "";
      $("settingsNewPassword").value = "";
      $("settingsConfirmPassword").value = "";
      showToast("登录密码已更新，其他设备会话已自动失效");
    } catch (err) {
      showToast(err.message);
    } finally {
      btn.disabled = false;
    }
  });

  document.querySelectorAll("[data-layout]").forEach((btn) => {
    btn.addEventListener("click", () => applyLayoutMode(btn.dataset.layout));
  });

  document.querySelectorAll("[data-status]").forEach((btn) => {
    btn.addEventListener("click", () => {
      document.querySelectorAll("[data-status]").forEach((b) => b.classList.remove("active"));
      btn.classList.add("active");
      state.status = btn.dataset.status;
      closeDrawer();
      loadItems();
    });
  });

  document.querySelectorAll("[data-platform]").forEach((btn) => {
    btn.addEventListener("click", () => {
      document.querySelectorAll("[data-platform]").forEach((b) => b.classList.remove("active"));
      btn.classList.add("active");
      state.platform = btn.dataset.platform;
      closeDrawer();
      loadItems();
    });
  });

  let searchTimer;
  $("searchInput").addEventListener("input", (e) => {
    clearTimeout(searchTimer);
    searchTimer = setTimeout(() => {
      state.q = e.target.value.trim();
      loadItems();
    }, 220);
  });

  $("addForm").addEventListener("submit", async (e) => {
    e.preventDefault();
    const submitBtn = $("addSubmitBtn");
    submitBtn.disabled = true;
    try {
      const form = new FormData();
      form.set("text", $("addText").value);
      form.set("title", $("addTitle").value);
      form.set("note", $("addNote").value);
      form.set("tags", $("addTags").value);
      const file = $("addImage").files?.[0];
      if (file) {
        const compressed = await compressImageFile(file);
        form.set("image", compressed);
      }
      const res = await apiFetch("/api/collect", { method: "POST", body: form });
      $("addForm").reset();
      $("addDialog").close();
      showToast(
        res.duplicate
          ? "该内容已收藏过，未重复保存"
          : "已保存（AI 后台分析中，稍后刷新可见摘要）"
      );
      loadItems();
    } catch (err) {
      showToast(err.message);
    } finally {
      submitBtn.disabled = false;
    }
  });

  $("editForm").addEventListener("submit", async (e) => {
    e.preventDefault();
    const submitBtn = $("editSubmitBtn");
    submitBtn.disabled = true;
    try {
      const id = $("editId").value;
      await apiFetch(`/api/items/${encodeURIComponent(id)}`, {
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
    } finally {
      submitBtn.disabled = false;
    }
  });

  // Global paste shortcut for quick desktop capture (links or screenshots)
  window.addEventListener("paste", async (e) => {
    if (!state.authenticated) return;
    const tag = document.activeElement?.tagName;
    if (tag === "INPUT" || tag === "TEXTAREA") return;

    const items = e.clipboardData?.items || [];
    for (const item of items) {
      if (item.type.startsWith("image/")) {
        const file = item.getAsFile();
        if (!file) continue;
        try {
          const compressed = await compressImageFile(file);
          const form = new FormData();
          form.set("image", compressed);
          const res = await apiFetch("/api/collect", { method: "POST", body: form });
          showToast(
            res.duplicate ? "该截图已收藏过，未重复保存" : "粘贴的截图已保存（AI 后台识图中）"
          );
          loadItems();
        } catch (err) {
          showToast(err.message);
        }
        return;
      }
    }

    const text = e.clipboardData?.getData("text")?.trim();
    if (text && /^https?:\/\//i.test(text)) {
      try {
        const res = await apiFetch("/api/collect", {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ text }),
        });
        showToast(
          res.duplicate ? "该链接已收藏过，未重复保存" : "粘贴的链接已保存（AI 后台摘要中）"
        );
        loadItems();
      } catch (err) {
        showToast(err.message);
      }
    }
  });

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
  } catch {
    // fall through to auth view
  }
  showAuthMode(false);
}

init();

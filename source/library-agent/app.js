(() => {
  function detectPageMode() {
    const raw = (window.location.pathname || "/").replace(/\/+$/, "") || "/";
    const p = raw.replace(/^\/library-agent(?=\/|$)/, "") || "/";
    if (p === "/staff") return "staff";
    if (p === "/reader") return "reader";
    return "all";
  }

  const state = {
    pageMode: detectPageMode(),
    meta: null,
    snap: null,
    playing: false,
    playTimer: null,
    playLoopId: 0,
    reqSeq: 0,
    autoSwitchInFlight: false,
    autoSwitchRetryAfter: 0,
    modalReqSeq: 0,
    modalOpen: false,
    ticketFilter: "PENDING_VERIFY",
    chatHistory: { reader: [], librarian: [] },
    streaming: { reader: false, librarian: false },
    chatAbort: { reader: null, librarian: null },
    chatSeq: { reader: 0, librarian: 0 },
    chatTurn: { reader: null, librarian: null },
    highlightedSeat: null,
    locatedSeat: null,
    locateTimer: null,
    cameraZoom: {
      active: false,
      scale: 1,
      txPct: 0,
      tyPct: 0,
      nx: 0.5,
      ny: 0.5,
      source: null,
      seatId: null,
      pointerType: "mouse",
    },
    cameraZoomFieldCache: { roiRef: null, field: null },
    cameraHoverTimer: null,
    updatingRules: false,
    thresholdDirty: false,
    submittingReview: false,
    submittingFeedback: false,
    fpRejectCtx: null, // { ticket, triggerBtns }
    fpAttachments: [], // [{ filename, data_url }]
    fbCategory: "BUG",
    fbAttachments: [], // [{ filename, data_url }]
    fbDraft: null, // cached in-memory draft { category, reporter_role, roleTouched, contact, title, description, attachments }
    fbRoleTouched: false,
    bookingMapCtx: null, // { targetSeatId, selectedSeatId, suggestedSlot, availableWindow, rec }
    toastTimer: null,
  };

  const $ = (id) => document.getElementById(id);

  const MAX_IMAGE_ATTACHMENTS = 4;
  const MAX_IMAGE_BYTES = 5 * 1024 * 1024;
  const MAX_RAW_UPLOAD_BYTES = 25 * 1024 * 1024;
  const ALLOWED_IMAGE_MIME = new Set(["image/jpeg", "image/png", "image/webp", "image/gif"]);
  const SAFE_IMAGE_DATA_URL_RE = /^data:image\/(jpeg|png|webp|gif);base64,/i;
  const INTERNAL_TOKEN_STORAGE_KEY = "zagent_evo_internal_token";
  const FEEDBACK_DRAFT_STORAGE_KEY = "zagent_feedback_draft_v1";
  const THEME_STORAGE_KEY = "zagent_theme_v1";
  const DEVICE_ID_STORAGE_KEY = "zagent_device_id_v1";
  const DEVICE_ID_RE = /^[A-Za-z0-9_-]{8,64}$/;

  function getOrCreateDeviceId() {
    try {
      const existing = (window.localStorage?.getItem(DEVICE_ID_STORAGE_KEY) || "").trim();
      if (existing && DEVICE_ID_RE.test(existing)) return existing;
    } catch {
      // Ignore storage read errors
    }
    let generated = "";
    try {
      if (typeof window.crypto?.randomUUID === "function") {
        generated = "dev_" + window.crypto.randomUUID().replace(/-/g, "");
      } else if (typeof window.crypto?.getRandomValues === "function") {
        const bytes = new Uint8Array(12);
        window.crypto.getRandomValues(bytes);
        generated = "dev_" + Array.from(bytes, (b) => b.toString(16).padStart(2, "0")).join("");
      }
    } catch {
      // Fallback below
    }
    if (!generated) {
      generated = `dev_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 12)}`;
    }
    try {
      window.localStorage?.setItem(DEVICE_ID_STORAGE_KEY, generated);
    } catch {
      // Ignore storage write errors (private mode)
    }
    return generated;
  }

  const DEVICE_ID = getOrCreateDeviceId();
  const VALID_FB_CATEGORIES = new Set(["BUG", "FEATURE", "UX"]);
  const VALID_FB_ROLES = new Set(["librarian", "reader", "visitor"]);

  function getActiveTheme() {
    return document.documentElement.dataset.theme === "dark" ? "dark" : "light";
  }

  function syncThemeButtons(theme) {
    const isDark = theme === "dark";
    const label = isDark ? "当前为夜间模式，点击切换日间模式" : "当前为日间模式，点击切换夜间模式";
    document.querySelectorAll("[data-theme-toggle]").forEach((btn) => {
      btn.setAttribute("aria-pressed", isDark ? "true" : "false");
      btn.setAttribute("aria-label", label);
      btn.setAttribute("title", label);
      const ico = btn.querySelector(".theme-toggle-ico");
      if (ico) ico.textContent = isDark ? "☀️" : "🌙";
    });
  }

  function applyTheme(theme, persist = true) {
    const normalized = theme === "dark" ? "dark" : "light";
    if (normalized === "dark") {
      document.documentElement.dataset.theme = "dark";
    } else {
      delete document.documentElement.dataset.theme;
    }
    if (persist) {
      try {
        window.localStorage?.setItem(THEME_STORAGE_KEY, normalized);
      } catch {
        // Ignore storage errors
      }
    }
    syncThemeButtons(normalized);
    if (state.bookingMapCtx && !$("bookingMapModal")?.classList.contains("hidden")) {
      renderJwbBookingMapModal();
    }
    return normalized;
  }

  function syncModalScrollLock() {
    const anyOpen = ["seatModal", "bookingMapModal", "fpRejectModal", "userFeedbackModal"].some((id) => {
      const el = $(id);
      return el && !el.classList.contains("hidden");
    });
    document.body.classList.toggle("modal-open", anyOpen);
  }

  function initThemeToggle() {
    let saved = "light";
    try {
      if (window.localStorage?.getItem(THEME_STORAGE_KEY) === "dark") {
        saved = "dark";
      }
    } catch {
      // Ignore storage errors
    }
    applyTheme(saved, false);
    document.querySelectorAll("[data-theme-toggle]").forEach((btn) => {
      if (btn.dataset.themeBound === "1") return;
      btn.dataset.themeBound = "1";
      btn.addEventListener("click", () => {
        const next = getActiveTheme() === "dark" ? "light" : "dark";
        applyTheme(next, true);
        showToast(next === "dark" ? "已切换至夜间模式" : "已切换至日间模式", 1800);
      });
    });
    window.addEventListener("storage", (e) => {
      if (e.key === THEME_STORAGE_KEY || e.key === null) {
        applyTheme(e.newValue === "dark" ? "dark" : "light", false);
      }
    });
  }

  function loadSavedInternalToken() {
    try {
      return (window.localStorage?.getItem(INTERNAL_TOKEN_STORAGE_KEY) || "").trim();
    } catch {
      return "";
    }
  }

  function persistInternalToken(token, remember) {
    try {
      if (remember && token) {
        window.localStorage?.setItem(INTERNAL_TOKEN_STORAGE_KEY, token);
      } else {
        window.localStorage?.removeItem(INTERNAL_TOKEN_STORAGE_KEY);
      }
    } catch {
      // Ignore storage quota / private mode restrictions
    }
  }

  function hydrateInternalTokenBox(inputId, checkId, tagId, boxId) {
    const saved = loadSavedInternalToken();
    const inp = $(inputId);
    const chk = $(checkId);
    const tag = $(tagId);
    const box = $(boxId);
    if (inp) inp.value = saved;
    if (chk) chk.checked = Boolean(saved);
    if (tag) tag.classList.toggle("hidden", !saved);
    if (box) box.open = false;
  }

  function clearInternalTokenDom(inputId, boxId) {
    const inp = $(inputId);
    const box = $(boxId);
    if (inp) inp.value = "";
    if (box) box.open = false;
  }

  function syncSavedTokenTags() {
    const hasSaved = Boolean(loadSavedInternalToken());
    $("fbTokenSavedTag")?.classList.toggle("hidden", !hasSaved);
    $("fpTokenSavedTag")?.classList.toggle("hidden", !hasSaved);
  }

  function showToast(msg, durationMs = 3400) {
    const el = $("toastBanner");
    if (!el) return;
    el.textContent = msg;
    el.classList.remove("hidden");
    if (state.toastTimer) clearTimeout(state.toastTimer);
    state.toastTimer = setTimeout(() => {
      el.classList.add("hidden");
    }, durationMs);
  }

  function snapshotSignature(snap) {
    if (!snap) return "";
    const th = snap.rule_thresholds || {};
    const tSig = (snap.tickets || [])
      .map((t) => `${t.ticket_id}:${t.status}:${t.updated_at}`)
      .join("|");
    const mSig = (snap.messages || [])
      .map((m) => `${m.message_id}:${m.auto_resolved_at || ""}`)
      .join("|");
    const ss = snap.site_settings || {};
    const sSig = `${snap.settings_version ?? ""}:${Object.keys(ss)
      .sort()
      .map((k) => `${k}=${typeof ss[k] === "boolean" ? (ss[k] ? 1 : 0) : String(ss[k] ?? "")}`)
      .join(",")}`;
    return `${snap.pos}|${snap.active_image_source || "clean"}|${snap.active_model}|${th.t1_min}-${th.t2_min}-${th.absence_min}|ss:${sSig}|${tSig}|${mSig}`;
  }

  function getSiteSetting(key, fallback = true) {
    const ss = state.snap?.site_settings || state.meta?.site_settings;
    if (ss && typeof ss[key] === "boolean") return ss[key];
    return fallback;
  }

  // Raw accessor for non-boolean settings (e.g. the onboarding tour step multi-select)
  function getSiteSettingValue(key, fallback = null) {
    const ss = state.snap?.site_settings || state.meta?.site_settings;
    if (ss && Object.prototype.hasOwnProperty.call(ss, key)) return ss[key];
    return fallback;
  }

  function getNumericSiteSetting(key, fallback, minVal, maxVal) {
    const ss = state.snap?.site_settings || state.meta?.site_settings;
    const raw = ss ? Number(ss[key]) : NaN;
    if (!Number.isFinite(raw)) return fallback;
    return Math.max(minVal, Math.min(maxVal, Math.round(raw * 10) / 10));
  }

  function getCameraZoomBounds() {
    const minScale = getNumericSiteSetting("camera_zoom_min", 3.0, 1.5, 6.0);
    const maxScale = getNumericSiteSetting("camera_zoom_max", 8.0, 3.0, 12.0);
    if (minScale > maxScale) {
      return { minScale: maxScale, maxScale: minScale };
    }
    return { minScale, maxScale };
  }

  function extractKpiSnapshot(snap) {
    if (!snap) return null;
    const sum = snap.summary || {};
    const bc = sum.booking_counts || {};
    const checkedIn = Number(bc.CHECKED_IN) || 0;
    const tempLeave = Number(bc.TEMP_LEAVE) || 0;
    const reservedUnchecked = Number(bc.RESERVED_UNCHECKED) || 0;
    const totalSeats = Number(sum.total_seats) || 108;
    const totalBooked = checkedIn + tempLeave + reservedUnchecked;
    const occupancyPct =
      totalSeats > 0 ? (totalBooked / totalSeats) * 100 : (Number(sum.occupancy_rate) || 0) * 100;
    const acc =
      snap.vision_accuracy && typeof snap.vision_accuracy.accuracy === "number"
        ? snap.vision_accuracy.accuracy * 100
        : null;
    const frameAcc =
      snap.current_frame_accuracy && typeof snap.current_frame_accuracy.accuracy === "number"
        ? snap.current_frame_accuracy.accuracy * 100
        : null;
    return {
      pos: Number(snap.pos) || 0,
      totalFrames: Number(snap.total_frames) || 175,
      timeLabel: fmtTime(snap.timestamp).slice(0, 5),
      activeModel: snap.active_model || "",
      activeModelShort: (MODEL_SHORT[snap.active_model] || snap.active_model || "").toUpperCase(),
      occupancyPct: Math.round(occupancyPct * 10) / 10,
      accuracyPct: acc === null ? null : Math.round(acc * 10) / 10,
      frameAccuracyPct: frameAcc === null ? null : Math.round(frameAcc * 10) / 10,
      pendingTickets: Number(sum.pending_verify_tickets) || 0,
      graceTickets: Number(sum.in_grace_tickets) || 0,
      totalTickets: Array.isArray(snap.tickets) ? snap.tickets.length : 0,
      remindersSent: Number(sum.total_reminders_sent) || 0,
      thresholds: snap.rule_thresholds ? { ...snap.rule_thresholds } : null,
    };
  }

  function notifyTour(eventName, detail = {}) {
    try {
      window.ZagentTour?.notifyEvent?.(eventName, detail);
    } catch {
      // Never let tour hooks disrupt main UI logic
    }
  }

  let lastTourSettingsSig = null;

  function computeSettingsSig(ss) {
    if (!ss || typeof ss !== "object") return "";
    return Object.keys(ss)
      .sort()
      .map((k) => `${k}=${JSON.stringify(ss[k])}`)
      .join("|");
  }

  function applySiteSettings() {
    const toggle = (el, visible) => {
      if (!el) return;
      el.classList.toggle("setting-hidden", !visible);
    };
    toggle($("modelBenchStrip"), getSiteSetting("show_model_bench_strip", true));
    toggle($("imageSourceSwitch"), getSiteSetting("show_image_source_switch", true));
    toggle($("thresholdBox"), getSiteSetting("show_threshold_controls", true));
    toggle($("highlightsStrip"), getSiteSetting("show_timeline_highlights", true));
    toggle($("btnOpenFeedback"), getSiteSetting("show_feedback_entry", true));
    toggle($("btnRealEnvAssumption"), getSiteSetting("show_real_env_assumption", true));
    if (!getSiteSetting("show_real_env_assumption", true)) closeRealEnvOverlay();
    const showOur = getSiteSetting("show_our_portal_entry", true);
    document.querySelectorAll(".librarian-internal-foot, .internal-our-hint-link").forEach((el) => {
      el.classList.toggle("setting-hidden", !showOur);
    });
    if (
      state.cameraZoom.active &&
      Number.isFinite(state.cameraZoom.nx) &&
      Number.isFinite(state.cameraZoom.ny)
    ) {
      const nextScale = computeAdaptiveCameraScale(
        state.cameraZoom.nx,
        state.cameraZoom.ny,
        state.cameraZoom.seatId
      );
      if (Math.abs(nextScale - state.cameraZoom.scale) >= 0.05) {
        zoomCameraAtNormalizedPoint(state.cameraZoom.nx, state.cameraZoom.ny, {
          scale: nextScale,
          mode: "center",
          source: state.cameraZoom.source || "manual",
          seatId: state.cameraZoom.seatId,
          pointerType: state.cameraZoom.pointerType || "mouse",
        });
      }
    }
    const curSig = computeSettingsSig(state.snap?.site_settings || state.meta?.site_settings);
    if (curSig !== lastTourSettingsSig) {
      const hadPrev = lastTourSettingsSig !== null;
      lastTourSettingsSig = curSig;
      if (hadPrev) {
        try {
          window.ZagentTour?.onSiteSettingsChanged?.();
        } catch {
          // Ignore tour refresh errors
        }
      }
    }
  }

  // Serialize state-mutating replay requests so server `_lock` always observes exact client order
  let replayMutationChain = Promise.resolve();
  function enqueueReplayMutation(fn) {
    const run = replayMutationChain.then(fn, fn);
    replayMutationChain = run.catch(() => {});
    return run;
  }

  async function apiJson(url, opts = {}) {
    const res = await fetch(url, {
      ...opts,
      headers: {
        "Content-Type": "application/json",
        "X-Device-Id": DEVICE_ID,
        ...(opts.headers || {}),
      },
    });
    if (!res.ok) {
      let detail = "";
      try {
        const body = await res.json();
        if (typeof body?.detail === "string") {
          detail = body.detail;
        } else if (Array.isArray(body?.detail) && body.detail[0]?.msg) {
          detail = body.detail[0].msg;
        }
      } catch {
        // Ignore non-JSON error body
      }
      throw new Error(detail ? `HTTP ${res.status}: ${detail}` : `HTTP ${res.status}`);
    }
    return res.json();
  }

  function fmtTime(iso) {
    if (!iso) return "--:--";
    return iso.slice(11, 19);
  }

  function escapeHtml(s) {
    return String(s ?? "")
      .replace(/&/g, "&amp;")
      .replace(/</g, "&lt;")
      .replace(/>/g, "&gt;")
      .replace(/"/g, "&quot;")
      .replace(/'/g, "&#39;");
  }

  function renderSafeMarkdown(md) {
    const escaped = escapeHtml(md || "");
    const lines = escaped.split(/\r?\n/);
    const out = [];
    let listTag = null; // "ul" | "ol" | null
    const inline = (t) =>
      t
        .replace(/`([^`]+)`/g, "<code>$1</code>")
        .replace(/\*\*([^*]+)\*\*/g, "<strong>$1</strong>");
    const closeList = () => {
      if (listTag) {
        out.push(`</${listTag}>`);
        listTag = null;
      }
    };

    let i = 0;
    while (i < lines.length) {
      const line = lines[i].trim();
      if (!line) {
        closeList();
        i++;
        continue;
      }
      if (/^---+$/.test(line)) {
        closeList();
        out.push("<hr/>");
        i++;
        continue;
      }
      // Markdown pipe table block fallback
      if (
        line.startsWith("|") &&
        line.endsWith("|") &&
        i + 1 < lines.length &&
        /^\|[\s:|-]+\|$/.test(lines[i + 1].trim())
      ) {
        closeList();
        const parseCells = (row) =>
          row
            .slice(1, -1)
            .split("|")
            .map((c) => inline(c.trim()));
        const headers = parseCells(line);
        i += 2;
        const bodyRows = [];
        while (i < lines.length && lines[i].trim().startsWith("|") && lines[i].trim().endsWith("|")) {
          bodyRows.push(parseCells(lines[i].trim()));
          i++;
        }
        out.push(
          `<div class="md-table-wrap"><table><thead><tr>${headers
            .map((h) => `<th>${h}</th>`)
            .join("")}</tr></thead><tbody>${bodyRows
            .map((r) => `<tr>${r.map((c) => `<td>${c}</td>`).join("")}</tr>`)
            .join("")}</tbody></table></div>`
        );
        continue;
      }
      const ulMatch = line.match(/^[-*•]\s+(.*)$/);
      if (ulMatch) {
        if (listTag !== "ul") {
          closeList();
          out.push("<ul>");
          listTag = "ul";
        }
        out.push(`<li>${inline(ulMatch[1])}</li>`);
        i++;
        continue;
      }
      const olMatch = line.match(/^\d+\.\s+(.*)$/);
      if (olMatch) {
        if (listTag !== "ol") {
          closeList();
          out.push("<ol>");
          listTag = "ol";
        }
        out.push(`<li>${inline(olMatch[1])}</li>`);
        i++;
        continue;
      }
      closeList();
      const hMatch = line.match(/^#{1,4}\s+(.*)$/);
      if (hMatch) {
        out.push(`<p><strong>${inline(hMatch[1])}</strong></p>`);
      } else {
        out.push(`<p>${inline(line)}</p>`);
      }
      i++;
    }
    closeList();
    return out.join("");
  }

  const MODEL_ORDER = ["yolo11n", "yolo11s", "yolo11m", "yolo11l", "yolo11x", "yolo11s_ft", "yolo11x_ft"];
  const PREFERRED_MODEL_ORDER = ["yolo11x_ft", "yolo11x", "yolo11s_ft", "yolo11s", "yolo11l", "yolo11m", "yolo11n"];
  const MODEL_SHORT = {
    yolo11n: "n",
    yolo11s: "s",
    yolo11m: "m",
    yolo11l: "l",
    yolo11x: "x",
    yolo11s_ft: "sft",
    yolo11x_ft: "xft",
  };
  const MODEL_DISPLAY = {
    yolo11n: "模型 N",
    yolo11s: "模型 S",
    yolo11m: "模型 M",
    yolo11l: "模型 L",
    yolo11x: "模型 X",
    yolo11s_ft: "模型 SFT",
    yolo11x_ft: "模型 XFT",
  };

  function getVisibleModels(availableModels) {
    const avail = Array.isArray(availableModels) && availableModels.length ? availableModels : [];
    const orderedAvail = MODEL_ORDER.filter((m) => avail.includes(m));
    if (!orderedAvail.length) return [];
    const ss = state.snap?.site_settings || state.meta?.site_settings;
    const configured = ss && Array.isArray(ss.visible_vision_models) ? ss.visible_vision_models : null;
    if (!configured || !configured.length) return orderedAvail;
    const allowed = new Set(configured);
    const filtered = orderedAvail.filter((m) => allowed.has(m));
    return filtered.length ? filtered : orderedAvail;
  }

  function ensureActiveModelVisible(snap) {
    if (!snap || !snap.active_model) return;
    const visible = getVisibleModels(snap.available_models);
    if (!visible.length || visible.includes(snap.active_model)) {
      state.autoSwitchInFlight = false;
      state.autoSwitchRetryAfter = 0;
      return;
    }
    const target = PREFERRED_MODEL_ORDER.find((m) => visible.includes(m)) || visible[0];
    if (!target || target === snap.active_model) return;
    if (state.autoSwitchInFlight || Date.now() < state.autoSwitchRetryAfter) return;
    state.autoSwitchInFlight = true;
    enqueueReplayMutation(async () => {
      try {
        const latestVisible = getVisibleModels(state.snap?.available_models || snap.available_models);
        if (state.snap && latestVisible.includes(state.snap.active_model)) {
          return;
        }
        const nextSnap = await apiJson("/api/replay/model", {
          method: "POST",
          body: JSON.stringify({ model: target }),
        });
        state.reqSeq += 1;
        state.snap = nextSnap;
        state.autoSwitchRetryAfter = 0;
        renderAll();
        if (state.modalOpen && state.highlightedSeat) {
          openSeatModal(state.highlightedSeat);
        }
      } catch (err) {
        console.error("Auto model switch failed:", err);
        state.autoSwitchRetryAfter = Date.now() + 2500;
      } finally {
        state.autoSwitchInFlight = false;
      }
    });
  }

  const IMAGE_SOURCE_ORDER = ["clean", "ai_restore"];
  const IMAGE_SOURCE_LABEL = {
    clean: "原始去水印",
    ai_restore: "AI 修复版",
  };
  const EVIDENCE_REF_RE = /^(?:blob:https?:\/\/[^\s]+|\/(?:api\/evidence|library-agent\/data\/evidence\/(?:clean|ai_restore))\/\d+(?:\/|_)[A-Za-z0-9_-]+\.jpg(?:\?source=(clean|ai_restore))?)$/;

  function renderImageSourceSwitch(availableSources, activeSource, labels) {
    const sw = $("imageSourceSwitch");
    if (!sw) return;
    const avail = Array.isArray(availableSources) && availableSources.length ? availableSources : ["clean"];
    const ordered = IMAGE_SOURCE_ORDER.filter((s) => avail.includes(s));
    if (ordered.length <= 1) {
      sw.classList.add("hidden");
      return;
    }
    sw.classList.remove("hidden");
    const key = ordered.join(",");
    if (sw.dataset.renderedSources !== key) {
      sw.dataset.renderedSources = key;
      sw.innerHTML = ordered
        .map((s) => {
          const text = (labels && labels[s]) || IMAGE_SOURCE_LABEL[s] || s;
          const isAi = s === "ai_restore";
          return `<button type="button" class="seg-btn${isAi ? " is-ai" : ""}" data-source="${escapeHtml(s)}">${escapeHtml(text)}</button>`;
        })
        .join("");
      sw.querySelectorAll(".seg-btn").forEach((btn) => {
        btn.addEventListener("click", () => switchImageSource(btn.dataset.source));
      });
    }
    sw.querySelectorAll(".seg-btn").forEach((btn) => {
      btn.classList.toggle("active", btn.dataset.source === activeSource);
    });
  }

  function renderModelSwitch(availableModels, activeModel) {
    const sw = $("modelSwitch");
    if (!sw) return;
    const ordered = getVisibleModels(availableModels);
    const key = ordered.join(",");
    if (sw.dataset.renderedModels !== key) {
      sw.dataset.renderedModels = key;
      sw.innerHTML = ordered
        .map((m, idx) => {
          const isFt = m.endsWith("_ft");
          const shortLbl = MODEL_SHORT[m] || (isFt ? `ft${idx + 1}` : `v${idx + 1}`);
          return `<button class="seg-btn${isFt ? " is-ft" : ""}" data-model="${escapeHtml(m)}">${escapeHtml(shortLbl)}</button>`;
        })
        .join("");
      sw.querySelectorAll(".seg-btn").forEach((btn) => {
        btn.addEventListener("click", () => switchVisionModel(btn.dataset.model));
      });
    }
    sw.querySelectorAll(".seg-btn").forEach((btn) => {
      btn.classList.toggle("active", btn.dataset.model === activeModel);
    });
  }

  // ==================== Render Header & KPIs ====================
  function renderHeaderAndKpi() {
    const snap = state.snap;
    if (!snap) return;
    $("clockText").textContent = snap.timestamp.replace("T", " ");
    $("frameTag").textContent = `#${String(snap.frame_index).padStart(3, "0")}/${snap.total_frames}`;
    $("welcomeClock").textContent = snap.timestamp.slice(11, 16);
    $("frameSlider").value = String(snap.pos);

    renderModelSwitch(snap.available_models, snap.active_model);
    renderImageSourceSwitch(
      snap.available_image_sources,
      snap.active_image_source,
      snap.image_source_labels
    );
    const activeSourceLabel =
      (snap.image_source_labels && snap.image_source_labels[snap.active_image_source]) ||
      IMAGE_SOURCE_LABEL[snap.active_image_source] ||
      "原始去水印";
    const camMeta = $("cameraMetaText");
    if (camMeta) {
      camMeta.textContent = `${activeSourceLabel} · 实时叠加 ROI 与检测框`;
    }

    document.querySelectorAll("#highlightsStrip .hl-chip").forEach((chip) => {
      chip.classList.toggle("active", Number(chip.dataset.pos) === snap.pos);
    });

    const sum = snap.summary || {};
    const bc = sum.booking_counts || {};
    const vc = sum.vision_counts || {};
    const checkedIn = Number(bc.CHECKED_IN) || 0;
    const tempLeave = Number(bc.TEMP_LEAVE) || 0;
    const reservedUnchecked = Number(bc.RESERVED_UNCHECKED) || 0;
    const freeSeats = Number(bc.FREE) || 0;
    const totalBooked = checkedIn + tempLeave + reservedUnchecked;
    const totalSeats = Number(sum.total_seats) || (totalBooked + freeSeats);
    const bookingRatePct =
      totalSeats > 0 ? (totalBooked / totalSeats) * 100 : (Number(sum.occupancy_rate) || 0) * 100;
    $("kpiOccupancy").textContent = `${bookingRatePct.toFixed(1)}%`;
    $("kpiBookingBreak").textContent =
      `预约 ${totalBooked}（签到 ${checkedIn} · 暂离 ${tempLeave} · 未签 ${reservedUnchecked}）· 空闲 ${freeSeats}`;

    const acc = snap.vision_accuracy;
    const fAcc = snap.current_frame_accuracy;
    if (acc && typeof acc.accuracy === "number") {
      $("kpiAccuracy").textContent = `${(acc.accuracy * 100).toFixed(1)}%`;
      const coreNote = typeof acc.core_accuracy === "number"
        ? `核心区 ${(acc.core_accuracy * 100).toFixed(1)}%`
        : `F1 ${(acc.macro_f1 * 100).toFixed(1)}%`;
      const frameNote =
        fAcc && typeof fAcc.accuracy === "number" && Number(fAcc.total) > 0
          ? ` · 本帧 ${fAcc.matched}/${fAcc.total}(${(fAcc.accuracy * 100).toFixed(0)}%)`
          : "";
      $("kpiVisionBreak").textContent =
        `监控 ${sum.monitored_seats}座 · ${coreNote}${frameNote}`;
    } else {
      $("kpiAccuracy").textContent = `${sum.monitored_seats} 座`;
      $("kpiVisionBreak").textContent = `有人 ${vc["1"] || 0} · 仅物 ${vc["2"] || 0} · 空座 ${vc["0"] || 0}`;
    }

    $("kpiPending").textContent = String(sum.pending_verify_tickets);
    $("kpiGrace").textContent = `宽限观察中 ${sum.in_grace_tickets} · 绝不自动扣分`;
    $("kpiReminders").textContent = String(sum.total_reminders_sent);
    const activeLabel = MODEL_DISPLAY[snap.active_model] || "视觉模型";
    $("kpiModelSpeed").textContent = `单次幂等 · ${activeLabel} · ${activeSourceLabel} (${snap.model_avg_ms || "--"}ms/帧)`;

    $("ticketCountBadge").textContent = String(sum.pending_verify_tickets);
    $("inboxCountBadge").textContent = String(sum.total_reminders_sent);

    renderThresholdControls();

    // Render multi-model accuracy comparison strip (cached signature avoids 4x playback flicker)
    const bench = $("modelBenchStrip");
    if (bench && snap.all_models_accuracy) {
      const visible = getVisibleModels(snap.available_models);
      const benchSig = JSON.stringify([
        snap.active_image_source || "clean",
        visible.map((m) => {
          const info = snap.all_models_accuracy[m] || {};
          return [m, info.accuracy, info.val_accuracy, info.core_accuracy, info.avg_ms_per_frame];
        }),
      ]);
      if (bench.dataset.benchSig !== benchSig) {
        bench.dataset.benchSig = benchSig;
        bench.innerHTML = visible
          .map((m, idx) => {
            const info = snap.all_models_accuracy[m] || {};
            const accText = typeof info.accuracy === "number" ? `${(info.accuracy * 100).toFixed(1)}%` : "--";
            const valText = typeof info.val_accuracy === "number" ? `留出${(info.val_accuracy * 100).toFixed(0)}%` : "";
            const coreText = typeof info.core_accuracy === "number" ? `核心${(info.core_accuracy * 100).toFixed(0)}%` : "";
            const subTag = valText || coreText;
            const msText = typeof info.avg_ms_per_frame === "number" ? `${Math.round(info.avg_ms_per_frame)}ms` : "--";
            const isFt = m.endsWith("_ft");
            const shortUp = (MODEL_SHORT[m] || (isFt ? `ft${idx + 1}` : `v${idx + 1}`)).toUpperCase();
            const dispTitle = MODEL_DISPLAY[m] || `模型 ${shortUp}`;
            return `<button type="button" class="bench-pill${isFt ? " is-ft" : ""}" data-switch-model="${escapeHtml(m)}" title="${escapeHtml(dispTitle)} · 准确率 ${escapeHtml(accText)} · ${escapeHtml(msText)}/帧">
              <div class="bench-pill-head">
                <span class="bench-name-wrap"><b>${escapeHtml(shortUp)}</b>${isFt ? '<em class="bench-ft-tag">微调</em>' : ""}</span>
                <strong>${escapeHtml(accText)}</strong>
              </div>
              <span class="bench-sub">${subTag ? escapeHtml(subTag) + "·" : ""}${escapeHtml(msText)}</span>
            </button>`;
          })
          .join("");
        bench.querySelectorAll("button[data-switch-model]").forEach((btn) => {
          btn.addEventListener("click", () => switchVisionModel(btn.dataset.switchModel));
        });
      }
      bench.querySelectorAll("button[data-switch-model]").forEach((btn) => {
        const isActive = btn.dataset.switchModel === snap.active_model;
        btn.classList.toggle("active", isActive);
        btn.setAttribute("aria-pressed", isActive ? "true" : "false");
      });
    }

    ensureActiveModelVisible(snap);
  }

  // ==================== Custom Rule Threshold Controls ====================
  function getActiveThresholds() {
    return (
      state.snap?.rule_thresholds ||
      state.meta?.rule_thresholds || { t1_min: 10, t2_min: 15, absence_min: 45, t3_min: 45, t4_min: 45 }
    );
  }

  function getDefaultThresholds() {
    return (
      state.snap?.default_rule_thresholds ||
      state.meta?.default_rule_thresholds || { t1_min: 10, t2_min: 15, absence_min: 45, t3_min: 45, t4_min: 45 }
    );
  }

  function setThresholdFeedback(text, kind = "") {
    const el = $("thresholdFeedback");
    if (!el) return;
    el.textContent = text;
    el.className = `threshold-feedback${kind ? " is-" + kind : ""}`;
  }

  function syncThresholdInputs(force = false) {
    const th = getActiveThresholds();
    const inp1 = $("inputT1Min");
    const inp2 = $("inputT2Min");
    const inpAbs = $("inputAbsenceMin");
    if (!inp1 || !inp2 || !inpAbs) return;
    if (!force && state.thresholdDirty) return;
    inp1.value = String(th.t1_min);
    inp2.value = String(th.t2_min);
    inpAbs.value = String(th.absence_min ?? th.t3_min);
    state.thresholdDirty = false;
  }

  function renderThresholdControls() {
    const th = getActiveThresholds();
    const def = getDefaultThresholds();
    const absMin = th.absence_min ?? th.t3_min;
    const defAbs = def.absence_min ?? def.t3_min;
    const isCustom = th.t1_min !== def.t1_min || th.t2_min !== def.t2_min || absMin !== defAbs;

    const summaryEl = $("thresholdSummaryText");
    if (summaryEl) {
      summaryEl.textContent = `人占座 ${th.t1_min}m · 物品占座 ${th.t2_min}m · 未用/久离 ${absMin}m`;
    }
    const customTag = $("thresholdCustomTag");
    if (customTag) {
      customTag.classList.toggle("hidden", !isCustom);
    }
    syncThresholdInputs(false);
  }

  function parseThresholdInt(raw, label, lo, hi) {
    const s = String(raw ?? "").trim();
    if (!/^\d+$/.test(s)) {
      throw new Error(`${label}需填写 ${lo}~${hi} 的整数（分钟）`);
    }
    const n = Number(s);
    if (!Number.isInteger(n) || n < lo || n > hi) {
      throw new Error(`${label}须在 ${lo}~${hi} 分钟之间`);
    }
    return n;
  }

  function setThresholdControlsDisabled(disabled) {
    ["btnApplyThresholds", "btnResetThresholds", "inputT1Min", "inputT2Min", "inputAbsenceMin"].forEach((id) => {
      const el = $(id);
      if (el) el.disabled = disabled;
    });
  }

  function applyRuleThresholds(t1Min, t2Min, absenceMin, isReset = false) {
    if (state.updatingRules) return;
    state.updatingRules = true;
    setThresholdControlsDisabled(true);
    const beforeKpi = extractKpiSnapshot(state.snap);
    const seq = ++state.reqSeq;
    enqueueReplayMutation(async () => {
      try {
        const snap = await apiJson("/api/replay/rules", {
          method: "POST",
          body: JSON.stringify({
            t1_min: t1Min,
            t2_min: t2Min,
            absence_min: absenceMin,
          }),
        });
        if (seq !== state.reqSeq) return;
        state.snap = snap;
        state.thresholdDirty = false;
        renderAll();
        syncThresholdInputs(true);
        if (state.modalOpen && state.highlightedSeat) {
          openSeatModal(state.highlightedSeat);
        }
        setThresholdFeedback(
          isReset
            ? `已恢复默认阈值（${t1Min}/${t2Min}/${absenceMin}分）`
            : `已应用新阈值（${t1Min}/${t2Min}/${absenceMin}分）并重算`,
          "ok"
        );
        notifyTour("thresholds_applied", {
          before: beforeKpi,
          after: extractKpiSnapshot(snap),
          thresholds: { t1_min: t1Min, t2_min: t2Min, absence_min: absenceMin },
          isReset,
        });
      } catch (err) {
        console.error("Rule thresholds update failed:", err);
        if (seq === state.reqSeq) {
          setThresholdFeedback(`更新失败：${err.message}`, "error");
        }
      } finally {
        state.updatingRules = false;
        setThresholdControlsDisabled(false);
      }
    });
  }

  // ==================== Camera Local Zoom & Seat Focus ====================
  function clearCameraHoverHint() {
    if (state.cameraHoverTimer) {
      clearTimeout(state.cameraHoverTimer);
      state.cameraHoverTimer = null;
    }
    const hint = $("cameraZoomHint");
    if (hint) {
      hint.classList.add("hidden");
      hint.textContent = "";
    }
  }

  /**
   * Build a scene-agnostic adaptive zoom field from any zone's ROI geometry:
   *   1) Fits a 1D pinhole-perspective scale law s_prior(ny) = a * ny + b over all seat ROIs.
   *   2) Applies an edge-clipping guard so front-row seats clipped by the frame border
   *      are not misclassified as tiny far-field seats.
   *   3) Anchors inverse-scale quantiles (P4 far -> maxScale, P94 near -> minScale)
   *      for monotonic, smooth magnification across any camera or library zone.
   */
  function getCameraZoomField() {
    const roiCfg = state.meta?.roi_config || null;
    if (state.cameraZoomFieldCache.roiRef === roiCfg && state.cameraZoomFieldCache.field) {
      return state.cameraZoomFieldCache.field;
    }
    const canvas = $("cameraCanvas");
    const cw = Number(roiCfg?.image_width) || canvas?.width || 1280;
    const ch = Number(roiCfg?.image_height) || canvas?.height || 720;
    const seatsMap = roiCfg?.seats || {};
    const items = [];
    const byId = new Map();

    for (const [seatId, spec] of Object.entries(seatsMap)) {
      if (!spec) continue;
      const polys = [];
      if (Array.isArray(spec.desk_polys) && spec.desk_polys.length) polys.push(...spec.desk_polys);
      else if (Array.isArray(spec.desk_poly) && spec.desk_poly.length) polys.push(spec.desk_poly);
      if (Array.isArray(spec.person_polys) && spec.person_polys.length) polys.push(...spec.person_polys);
      else if (Array.isArray(spec.seat_poly) && spec.seat_poly.length) polys.push(spec.seat_poly);

      let minX = Infinity;
      let minY = Infinity;
      let maxX = -Infinity;
      let maxY = -Infinity;
      for (const poly of polys) {
        if (!Array.isArray(poly)) continue;
        for (const pt of poly) {
          if (!Array.isArray(pt) || pt.length < 2) continue;
          const x = Number(pt[0]);
          const y = Number(pt[1]);
          if (!Number.isFinite(x) || !Number.isFinite(y)) continue;
          if (x < minX) minX = x;
          if (y < minY) minY = y;
          if (x > maxX) maxX = x;
          if (y > maxY) maxY = y;
        }
      }
      if (!Number.isFinite(minX) || !Number.isFinite(minY)) continue;

      const nw = Math.max(1e-4, (maxX - minX) / cw);
      const nh = Math.max(1e-4, (maxY - minY) / ch);
      const nx = Math.max(0, Math.min(1, (minX + maxX) / (2 * cw)));
      const ny = Math.max(0, Math.min(1, (minY + maxY) / (2 * ch)));
      const rawSize = Math.sqrt(nw * nh);
      const sideClipped = minX <= 5 || maxX >= cw - 5;
      const bottomClipped = maxY >= ch - 5;
      let robustSize = rawSize;
      if (sideClipped) robustSize = Math.max(robustSize, nh * 0.65);
      if (bottomClipped) robustSize = Math.max(robustSize, nw * 0.65);
      const entry = {
        seatId,
        nx,
        ny,
        minX: minX / cw,
        maxX: maxX / cw,
        minY: minY / ch,
        maxY: maxY / ch,
        robustSize,
        sEff: robustSize,
      };
      items.push(entry);
      byId.set(seatId, entry);
    }

    let slope = 0.25;
    let intercept = 0.02;
    if (items.length >= 2) {
      let sumY = 0;
      let sumS = 0;
      for (const it of items) {
        sumY += it.ny;
        sumS += it.robustSize;
      }
      const meanY = sumY / items.length;
      const meanS = sumS / items.length;
      let cov = 0;
      let varY = 0;
      for (const it of items) {
        const dy = it.ny - meanY;
        cov += dy * (it.robustSize - meanS);
        varY += dy * dy;
      }
      if (varY > 1e-6) {
        const rawSlope = cov / varY;
        if (rawSlope > 0.02) {
          slope = rawSlope;
          intercept = Math.max(0.008, meanS - slope * meanY);
        }
      }
    }

    const priorScale = (ny) => Math.max(0.012, slope * Math.max(0, Math.min(1, ny)) + intercept);
    for (const it of items) {
      it.sEff = 0.72 * it.robustSize + 0.28 * priorScale(it.ny);
    }

    let invFar = 1 / priorScale(0.02);
    let invNear = 1 / priorScale(0.78);
    if (items.length >= 4) {
      const sorted = items.map((it) => it.sEff).sort((a, b) => a - b);
      const sFar = sorted[Math.max(0, Math.floor(sorted.length * 0.04))];
      const sNear = sorted[Math.min(sorted.length - 1, Math.floor(sorted.length * 0.94))];
      if (sNear > sFar + 1e-5) {
        invFar = 1 / sFar;
        invNear = 1 / sNear;
      }
    }

    const field = { items, byId, priorScale, invFar, invNear };
    state.cameraZoomFieldCache = { roiRef: roiCfg, field };
    return field;
  }

  function computeAdaptiveCameraScale(nx, ny, seatId = null) {
    const { minScale, maxScale } = getCameraZoomBounds();
    if (maxScale - minScale < 1e-4) return minScale;
    const cx = Math.max(0, Math.min(1, Number.isFinite(Number(nx)) ? Number(nx) : 0.5));
    const cy = Math.max(0, Math.min(1, Number.isFinite(Number(ny)) ? Number(ny) : 0.5));
    const field = getCameraZoomField();
    const sp = field.priorScale(cy);
    let sEff = sp;

    if (seatId && field.byId.has(seatId)) {
      sEff = field.byId.get(seatId).sEff;
    } else if (field.items.length) {
      // Exact seat ROI hit ensures 0.00x discrepancy between manual click and locate-seat
      let hit = null;
      let bestHitD2 = Infinity;
      for (const it of field.items) {
        if (cx >= it.minX && cx <= it.maxX && cy >= it.minY && cy <= it.maxY) {
          const d2 = (cx - it.nx) * (cx - it.nx) + (cy - it.ny) * (cy - it.ny);
          if (d2 < bestHitD2) {
            bestHitD2 = d2;
            hit = it;
          }
        }
      }
      if (hit) {
        sEff = hit.sEff;
      } else {
        // Gaussian-IDW local ROI scale field smoothly blended with perspective prior
        const invTwoSigma2 = 1 / (2 * 0.055 * 0.055);
        let wSum = 0;
        let wsSum = 0;
        for (const it of field.items) {
          const dx = cx - it.nx;
          const dy = cy - it.ny;
          const d2 = dx * dx + dy * dy;
          if (d2 > 0.05) continue;
          const w = Math.exp(-d2 * invTwoSigma2);
          wSum += w;
          wsSum += w * it.sEff;
        }
        const alpha = wSum / (wSum + 0.25);
        const sLocal = wSum > 1e-6 ? wsSum / wSum : sp;
        sEff = alpha * sLocal + (1 - alpha) * sp;
      }
    }

    const denom = Math.max(1e-6, field.invFar - field.invNear);
    const u = Math.max(0, Math.min(1, (1 / Math.max(0.01, sEff) - field.invNear) / denom));
    return Math.round((minScale + u * (maxScale - minScale)) * 10) / 10;
  }

  function applyCameraZoom({
    active = false,
    scale = 1,
    txPct = 0,
    tyPct = 0,
    nx = 0.5,
    ny = 0.5,
    source = null,
    seatId = null,
    pointerType = "mouse",
  } = {}) {
    state.cameraZoom = { active, scale, txPct, tyPct, nx, ny, source, seatId, pointerType };
    const stage = $("cameraStage");
    const layer = $("cameraZoomLayer");
    const badge = $("cameraZoomBadge");
    if (stage) {
      stage.classList.toggle("is-zoomed", active);
    }
    if (layer) {
      layer.style.transform = active
        ? `translate(${txPct.toFixed(3)}%, ${tyPct.toFixed(3)}%) scale(${scale.toFixed(3)})`
        : "translate(0%, 0%) scale(1)";
    }
    if (active) {
      clearCameraHoverHint();
    }
    if (badge) {
      if (active) {
        const opHint = pointerType === "touch" || pointerType === "pen" ? "双击恢复" : "单击恢复";
        const label =
          source === "locate" && seatId
            ? `📍 定位放大 ${seatId}（${scale.toFixed(1)}× · ${opHint}）`
            : `🔍 自适应放大 ${scale.toFixed(1)}× · ${opHint}`;
        badge.textContent = label;
        badge.classList.remove("hidden");
      } else {
        badge.textContent = "";
        badge.classList.add("hidden");
      }
    }
    if (active && source === "manual") {
      notifyTour("camera_zoom", { nx, ny, seatId, scale });
    } else if (!active) {
      notifyTour("camera_zoom_reset", {});
    }
  }

  function resetCameraZoom() {
    applyCameraZoom({ active: false });
  }

  function zoomCameraAtNormalizedPoint(
    nx,
    ny,
    { scale = null, mode = "center", source = "manual", seatId = null, pointerType = "mouse" } = {}
  ) {
    const rawX = Number(nx);
    const rawY = Number(ny);
    const cx = Math.max(0, Math.min(1, Number.isFinite(rawX) ? rawX : 0.5));
    const cy = Math.max(0, Math.min(1, Number.isFinite(rawY) ? rawY : 0.5));
    const adaptiveScale =
      scale !== null && scale !== undefined && Number.isFinite(Number(scale))
        ? Number(scale)
        : computeAdaptiveCameraScale(cx, cy, seatId);
    const z = Math.max(1.2, Math.min(12.0, adaptiveScale));
    const minT = -(z - 1) * 100;
    let txPct;
    let tyPct;
    if (mode === "anchor") {
      txPct = Math.max(minT, Math.min(0, -(z - 1) * cx * 100));
      tyPct = Math.max(minT, Math.min(0, -(z - 1) * cy * 100));
    } else {
      // Viewport-centered clamped framing: brings target to center (50%, 50%) with zero black borders
      txPct = Math.max(minT, Math.min(0, 50 - z * cx * 100));
      tyPct = Math.max(minT, Math.min(0, 50 - z * cy * 100));
    }
    applyCameraZoom({ active: true, scale: z, txPct, tyPct, nx: cx, ny: cy, source, seatId, pointerType });
  }

  function computeSeatCameraFocus(seatId) {
    const field = getCameraZoomField();
    const entry = field.byId.get(seatId);
    if (!entry) return null;
    return {
      nx: entry.nx,
      ny: entry.ny,
      scale: computeAdaptiveCameraScale(entry.nx, entry.ny, seatId),
    };
  }

  function initCameraZoomControls() {
    const stage = $("cameraStage");
    if (!stage || stage.dataset.zoomBound === "1") return;
    stage.dataset.zoomBound = "1";

    let downInfo = null;
    let lastTouchTap = null;

    stage.addEventListener("pointerenter", (e) => {
      if (e.pointerType !== "mouse" || state.cameraZoom.active) return;
      clearCameraHoverHint();
      state.cameraHoverTimer = setTimeout(() => {
        state.cameraHoverTimer = null;
        if (state.cameraZoom.active) return;
        const hint = $("cameraZoomHint");
        if (hint) {
          hint.textContent = "🔍 单击画面自适应放大核查";
          hint.classList.remove("hidden");
        }
      }, 1000);
    });

    stage.addEventListener("pointerleave", () => {
      clearCameraHoverHint();
      downInfo = null;
    });

    stage.addEventListener("pointerdown", (e) => {
      if (e.pointerType === "mouse" && e.button !== 0) return;
      if (!e.isPrimary) {
        downInfo = null;
        return;
      }
      downInfo = { x: e.clientX, y: e.clientY, pointerType: e.pointerType || "mouse" };
    });

    stage.addEventListener("pointercancel", () => {
      downInfo = null;
    });

    stage.addEventListener("pointerup", (e) => {
      if (!downInfo || !e.isPrimary) return;
      const start = downInfo;
      downInfo = null;
      const dx = e.clientX - start.x;
      const dy = e.clientY - start.y;
      const dist = Math.hypot(dx, dy);
      const pType = e.pointerType || start.pointerType || "mouse";

      // Measure against #cameraStage inner content box (excludes border & immune to CSS zoom transition)
      const sRect = stage.getBoundingClientRect();
      const innerW = stage.clientWidth || sRect.width;
      const innerH = stage.clientHeight || sRect.height;
      if (!innerW || !innerH) return;
      const innerLeft = sRect.left + (stage.clientLeft || 0);
      const innerTop = sRect.top + (stage.clientTop || 0);
      const nx = Math.max(0, Math.min(1, (e.clientX - innerLeft) / innerW));
      const ny = Math.max(0, Math.min(1, (e.clientY - innerTop) / innerH));

      if (pType === "mouse") {
        if (dist > 6) return;
        clearCameraHoverHint();
        if (state.cameraZoom.active) {
          resetCameraZoom();
        } else {
          zoomCameraAtNormalizedPoint(nx, ny, {
            scale: computeAdaptiveCameraScale(nx, ny),
            mode: "center",
            source: "manual",
            pointerType: "mouse",
          });
        }
        return;
      }

      // Touch / pen: double-tap within 320ms & 36px toggles local zoom
      if (dist > 14) {
        lastTouchTap = null;
        return;
      }
      const now = Date.now();
      if (
        lastTouchTap &&
        now - lastTouchTap.time <= 320 &&
        Math.hypot(e.clientX - lastTouchTap.x, e.clientY - lastTouchTap.y) <= 36
      ) {
        lastTouchTap = null;
        if (state.cameraZoom.active) {
          resetCameraZoom();
        } else {
          zoomCameraAtNormalizedPoint(nx, ny, {
            scale: computeAdaptiveCameraScale(nx, ny),
            mode: "center",
            source: "manual",
            pointerType: pType,
          });
        }
      } else {
        lastTouchTap = { x: e.clientX, y: e.clientY, time: now };
      }
    });
  }

  // ==================== Render Camera + Canvas Overlay ====================
  function drawCameraOverlay() {
    const snap = state.snap;
    if (!snap || !state.meta) return;

    const canvas = $("cameraCanvas");
    const targetW = Number(state.meta.roi_config?.image_width) || 1280;
    const targetH = Number(state.meta.roi_config?.image_height) || 720;
    if (canvas.width !== targetW || canvas.height !== targetH) {
      canvas.width = targetW;
      canvas.height = targetH;
    }
    const ctx = canvas.getContext("2d");
    ctx.clearRect(0, 0, canvas.width, canvas.height);

    const showRoi = $("chkRoi").checked;
    const showBbox = $("chkBbox").checked;

    if (showBbox && Array.isArray(snap.detections)) {
      ctx.lineWidth = 1.5;
      for (const det of snap.detections) {
        const [x1, y1, x2, y2] = det.bbox;
        ctx.strokeStyle = det.category === "person" ? "rgba(34,197,94,0.85)" : "rgba(245,158,11,0.9)";
        ctx.strokeRect(x1, y1, x2 - x1, y2 - y1);
      }
    }

    if (showRoi && state.meta.roi_config) {
      const seatById = Object.fromEntries(snap.seats.map((s) => [s.seat_id, s]));
      const drawPoly = (poly) => {
        ctx.beginPath();
        ctx.moveTo(poly[0][0], poly[0][1]);
        for (let i = 1; i < poly.length; i++) ctx.lineTo(poly[i][0], poly[i][1]);
        ctx.closePath();
      };

      // Draw highlighted seat last so its border and label stay on top
      const entries = Object.entries(state.meta.roi_config.seats).sort(([a], [b]) => {
        const ah = a === state.highlightedSeat ? 1 : 0;
        const bh = b === state.highlightedSeat ? 1 : 0;
        return ah - bh;
      });

      for (const [sid, spec] of entries) {
        const st = seatById[sid];
        if (!st) continue;
        const deskPolys = Array.isArray(spec.desk_polys) && spec.desk_polys.length
          ? spec.desk_polys
          : spec.desk_poly ? [spec.desk_poly] : [];
        const personPolys = Array.isArray(spec.person_polys) && spec.person_polys.length
          ? spec.person_polys
          : spec.seat_poly ? [spec.seat_poly] : [];
        const primaryPoly = deskPolys[0] || personPolys[0];
        if (!primaryPoly || primaryPoly.length < 3) continue;

        let stroke = "#94a3b8";
        let fill = "rgba(148,163,184,0.14)";
        if (st.anomaly_code && st.anomaly_code !== 0) {
          stroke = "#ef4444";
          fill = "rgba(239,68,68,0.28)";
        } else if (st.vision_state === 1) {
          stroke = "#10b981";
          fill = "rgba(16,185,129,0.22)";
        } else if (st.vision_state === 2) {
          stroke = "#f59e0b";
          fill = "rgba(245,158,11,0.30)";
        } else if (spec.person_only) {
          stroke = "#fb923c";
          fill = "rgba(251,146,60,0.12)";
        }

        const isHighlighted = state.highlightedSeat === sid;
        // Draw person_polys[0] outline (skip duplicate desk_polys[0] entry in person_polys[1])
        const pList = deskPolys.length ? personPolys.slice(0, 1) : personPolys;
        for (const pp of pList) {
          if (!pp || pp.length < 3) continue;
          drawPoly(pp);
          if (spec.person_only || !deskPolys.length) {
            ctx.fillStyle = fill;
            ctx.fill();
            ctx.setLineDash([4, 3]);
            ctx.lineWidth = isHighlighted ? 3.2 : 1.5;
            ctx.strokeStyle = isHighlighted ? "#9e1b32" : stroke;
            ctx.stroke();
            ctx.setLineDash([]);
          } else if (isHighlighted || (st.anomaly_code && st.anomaly_code !== 0)) {
            ctx.setLineDash([4, 3]);
            ctx.lineWidth = isHighlighted ? 2.6 : 1.4;
            ctx.strokeStyle = isHighlighted ? "#9e1b32" : "rgba(239,68,68,0.85)";
            ctx.stroke();
            ctx.setLineDash([]);
          } else {
            ctx.setLineDash([3, 3]);
            ctx.lineWidth = 0.8;
            ctx.strokeStyle = "rgba(56,189,248,0.38)";
            ctx.stroke();
            ctx.setLineDash([]);
          }
        }

        // Draw desk_polys[0] filled + solid; desk_polys[1] (chair-bag sub-poly) thin dashed outline only
        deskPolys.forEach((dp, idx) => {
          if (!dp || dp.length < 3) return;
          drawPoly(dp);
          if (idx === 0) {
            ctx.fillStyle = fill;
            ctx.fill();
            ctx.lineWidth = isHighlighted ? 3.5 : 1.6;
            ctx.strokeStyle = isHighlighted ? "#9e1b32" : stroke;
            ctx.stroke();
          } else {
            ctx.setLineDash([3, 3]);
            ctx.lineWidth = isHighlighted ? 2.2 : 1.0;
            ctx.strokeStyle = isHighlighted ? "#9e1b32" : "rgba(245,158,11,0.55)";
            ctx.stroke();
            ctx.setLineDash([]);
          }
        });

        // Draw head_poly dashed magenta when highlighted
        if (isHighlighted && Array.isArray(spec.head_poly) && spec.head_poly.length >= 3) {
          drawPoly(spec.head_poly);
          ctx.setLineDash([3, 2]);
          ctx.lineWidth = 2.0;
          ctx.strokeStyle = "#ec4899";
          ctx.stroke();
          ctx.setLineDash([]);
        }

        const cx = primaryPoly.reduce((a, p) => a + p[0], 0) / primaryPoly.length;
        const cy = primaryPoly.reduce((a, p) => a + p[1], 0) / primaryPoly.length;
        const isFar = (spec.depth_rank || 0) <= 44;
        const shortId = sid.split("-").pop() + (!isFar && spec.person_only ? "P" : "");
        ctx.font = isFar ? "bold 8.5px ui-monospace, monospace" : "bold 11px ui-monospace, monospace";
        ctx.textAlign = "center";
        ctx.lineWidth = isFar ? 2.2 : 2.8;
        ctx.strokeStyle = "rgba(15,23,42,0.88)";
        ctx.strokeText(shortId, cx, cy + 3);
        ctx.fillStyle = "#ffffff";
        ctx.fillText(shortId, cx, cy + 3);
      }
    }
  }

  function renderCamera() {
    if (state.pageMode === "reader") return;
    const snap = state.snap;
    if (!snap || !state.meta) return;

    const img = $("cameraImg");
    const targetSrc = snap.image_url;
    if (!img.src.endsWith(targetSrc)) {
      img.onload = () => {
        if (state.snap && state.snap.image_url === targetSrc) {
          drawCameraOverlay();
        }
      };
      img.onerror = () => {
        if (state.snap && state.snap.image_url === targetSrc) {
          drawCameraOverlay();
        }
      };
      img.src = targetSrc;
      if (img.complete && img.naturalWidth > 0) {
        drawCameraOverlay();
      }
    } else {
      drawCameraOverlay();
    }
  }

  const BOOKING_LABEL = {
    FREE: "空闲",
    RESERVED_UNCHECKED: "已约未签",
    CHECKED_IN: "已签到",
    TEMP_LEAVE: "合法暂离",
  };
  const VISION_LABEL = {
    "-1": "不确定",
    "0": "无人",
    "1": "有人",
    "2": "仅物品",
  };
  const ANOMALY_LABEL = {
    0: "正常",
    1: "人占座",
    2: "物品占座",
    3: "预约未使用",
    4: "长时间离座",
    5: "物品遗留",
  };

  function fmtBooking(status) {
    return BOOKING_LABEL[status] || String(status ?? "-");
  }

  function fmtVision(v) {
    if (v === null || v === undefined) return "未入镜";
    return VISION_LABEL[String(v)] || String(v);
  }

  function fmtAnomaly(code) {
    return ANOMALY_LABEL[Number(code)] || String(code ?? "-");
  }

  const COVERAGE_DESC = {
    FULL: "FULL 全可见（人+桌面物品）",
    PARTIAL: "PARTIAL 仅判人（高隔板/远景遮挡桌面）",
    BLIND: "BLIND 视角盲区（立柱/墙体遮挡，仅走预约态）",
    NO_CAMERA: "NO_CAMERA 无监控覆盖（未入镜头，仅走预约态）",
  };

  // ==================== Render 108-Seat Floorplan ====================
  function renderFloorplan() {
    if (state.pageMode === "reader") return;
    const snap = state.snap;
    if (!snap) return;
    const grid = $("floorplanGrid");
    grid.innerHTML = "";

    const aisle = document.createElement("div");
    aisle.className = "fp-aisle-label";
    aisle.textContent = "中央主过道";
    grid.appendChild(aisle);

    const covCounts = { FULL: 0, PARTIAL: 0, BLIND: 0, NO_CAMERA: 0 };
    const showGt = getSiteSetting("show_gt_comparison", true);
    let gtMatchCount = 0;
    let gtMismatchCount = 0;
    for (const s of snap.seats) {
      const pos = s.profile.layout_pos;
      const cell = document.createElement("button");
      const col = pos.x + 1; // 1..6 left, 8..9 right
      const row = pos.y + 1;
      const cov = s.vision_coverage || "NO_CAMERA";
      if (cov in covCounts) covCounts[cov]++;
      const hasAnom = s.anomaly_code !== 0;
      const hasGt =
        showGt &&
        s.ground_truth_state !== null &&
        s.ground_truth_state !== undefined &&
        typeof s.vision_gt_match === "boolean";
      if (hasGt) {
        if (s.vision_gt_match) gtMatchCount++;
        else gtMismatchCount++;
      }

      const isLocated = state.locatedSeat === s.seat_id;
      cell.className = [
        "seat-cell",
        `st-${s.booking_status}`,
        `cov-${cov}`,
        hasAnom ? "has-anomaly" : "",
        hasGt ? (s.vision_gt_match ? "gt-match" : "gt-mismatch") : "",
        state.highlightedSeat === s.seat_id ? "highlight-pulse" : "",
        isLocated ? "locate-target" : "",
      ]
        .filter(Boolean)
        .join(" ");
      cell.dataset.seatId = s.seat_id;
      cell.style.gridColumn = String(col);
      cell.style.gridRow = String(row);
      cell.textContent = s.seat_id.split("-").pop();
      if (isLocated) {
        const pin = document.createElement("span");
        pin.className = row <= 1 ? "seat-locate-pin pin-below" : "seat-locate-pin";
        pin.setAttribute("aria-hidden", "true");
        pin.textContent = "在此";
        cell.appendChild(pin);
      }
      const userTag = s.user_hash ? ` | 预约者:${s.user_hash}` : "";
      const gtTag = hasGt
        ? ` | 真实:${fmtVision(s.ground_truth_state)}(${s.vision_gt_match ? "正确" : "错误"})`
        : "";
      cell.title = `${s.seat_id} | ${fmtBooking(s.booking_status)}${userTag} | 视觉:${fmtVision(s.vision_state)}${gtTag} | 异常:${fmtAnomaly(s.anomaly_code)} | ${COVERAGE_DESC[cov] || cov}`;
      cell.addEventListener("click", () => openSeatModal(s.seat_id));
      grid.appendChild(cell);
    }

    const covLegend = $("coverageLegend");
    if (covLegend) {
      const gtLegendHtml =
        showGt && (gtMatchCount > 0 || gtMismatchCount > 0)
          ? `
            <span class="legend-sep" aria-hidden="true">|</span>
            <span><i class="gt-ico gt-ico-ok"></i> 识别正确(${gtMatchCount})</span>
            <span><i class="gt-ico gt-ico-err"></i> 识别错误(${gtMismatchCount})</span>
          `
          : "";
      covLegend.innerHTML = `
        <span><i class="cov-ico cov-ico-full"></i> FULL 全可见(${covCounts.FULL})</span>
        <span><i class="cov-ico cov-ico-partial"></i> PARTIAL 仅判人(${covCounts.PARTIAL})</span>
        <span><i class="cov-ico cov-ico-blind">×</i> BLIND 盲区(${covCounts.BLIND})</span>
        <span><i class="cov-ico cov-ico-nocam">⊘</i> NO_CAMERA 无监控(${covCounts.NO_CAMERA})</span>
        ${gtLegendHtml}
      `;
    }
  }

  // ==================== Render Librarian Tickets ====================
  function renderTickets() {
    if (state.pageMode === "reader") return;
    const snap = state.snap;
    if (!snap) return;
    const list = $("ticketList");
    const prevScrollTop = list.scrollTop;
    const filter = state.ticketFilter;

    const filtered = snap.tickets.filter((tk) => {
      if (filter === "ALL") return true;
      if (filter === "CLOSED") {
        return ["AUTO_RESOLVED", "CONFIRMED", "IGNORED", "FALSE_POSITIVE"].includes(tk.status);
      }
      return tk.status === filter;
    });

    if (!filtered.length) {
      list.innerHTML = `<div class="empty-state">当前筛选条件下暂无工单（可快进或点击顶部高光节点体验全天预警闭环）</div>`;
      return;
    }

    const statusLabel = {
      PENDING_VERIFY: "待馆员核验",
      IN_GRACE: "宽限观察中",
      AUTO_RESOLVED: "宽限期自动消警",
      CONFIRMED: "馆员已确认处置",
      IGNORED: "馆员已忽略",
      FALSE_POSITIVE: "已标定误报回流",
    };

    list.innerHTML = filtered
      .map((tk) => {
        const isStudentReport = tk.source === "STUDENT_REPORT";
        const hasValidSeat = tk.has_valid_seat !== false;
        const canReview = tk.status === "PENDING_VERIFY" || tk.status === "IN_GRACE";
        const canRevoke = ["CONFIRMED", "IGNORED", "FALSE_POSITIVE"].includes(tk.status);
        const safeRef =
          !isStudentReport && typeof tk.evidence_img_ref === "string" && EVIDENCE_REF_RE.test(tk.evidence_img_ref)
            ? escapeHtml(tk.evidence_img_ref)
            : "";
        const safeSeat = escapeHtml(tk.seat_id);
        const safeTid = escapeHtml(tk.ticket_id);
        const safeEp = escapeHtml(tk.episode_id);
        const safeStatus = escapeHtml(tk.status);
        const safePrio = escapeHtml(tk.priority);
        const srIconMap = {
          FACILITY_FAULT: "⚡",
          ENVIRONMENT_ISSUE: "🌡️",
          ORDER_DISTURBANCE: "📢",
          OTHER_VALID: "📝",
        };
        const evidenceHtml = isStudentReport
          ? `<div class="evidence-thumb student-report-thumb" title="学生问答反馈（经中台大模型审核通过）">
               <span class="sr-thumb-ico" aria-hidden="true">${srIconMap[tk.category] || "📝"}</span>
               <span class="sr-thumb-lbl">${escapeHtml(tk.category_label || "学生反馈")}</span>
             </div>`
          : safeRef
          ? `<img class="evidence-thumb" src="${safeRef}" alt="${safeSeat} 局部原图" data-evidence-url="${safeRef}" />`
          : `<div class="evidence-thumb"></div>`;
        const showLocateBtn = getSiteSetting("show_locate_seat_btn", true) && hasValidSeat;
        const locateBtnHtml = showLocateBtn
          ? `<button class="act-btn locate" data-locate="${safeSeat}" title="跳转至实时态势平面图与实景画面高亮定位该座位">定位座位</button>`
          : "";
        const inspectBtnHtml = hasValidSeat
          ? `<button class="act-btn" data-inspect="${safeSeat}">看轨迹</button>`
          : "";
        const fpBtnHtml = isStudentReport
          ? ""
          : `<button class="act-btn fp" data-tid="${safeTid}" data-ep="${safeEp}" data-dec="FALSE_POSITIVE">误报驳回</button>`;
        const actionsHtml = canReview
          ? `
            <div class="ticket-actions">
              <button class="act-btn confirm" data-tid="${safeTid}" data-ep="${safeEp}" data-dec="CONFIRMED">确认异常并处置</button>
              <button class="act-btn ignore" data-tid="${safeTid}" data-ep="${safeEp}" data-dec="IGNORED">忽略</button>
              ${fpBtnHtml}
              ${locateBtnHtml}
              ${inspectBtnHtml}
            </div>`
          : `
            <div class="ticket-closed-bar">
              <div class="ticket-meta">
                终审/结案说明：${escapeHtml(tk.reviewer_note || tk.reviewer_decision || "已闭环")}（${escapeHtml(fmtTime(tk.closed_at))}）
              </div>
              <div class="ticket-actions" style="border-top:none;padding-top:0">
                ${
                  canRevoke
                    ? `<button class="act-btn revoke" data-revoke-tid="${safeTid}" data-ep="${safeEp}">撤回人工终审</button>`
                    : ""
                }
                ${locateBtnHtml}
                ${inspectBtnHtml}
              </div>
            </div>`;

        const startedStr = fmtTime(tk.anomaly_started_at || tk.created_at);
        const createdStr = fmtTime(tk.created_at);
        const timeRangeMeta =
          startedStr !== createdStr
            ? `始于 ${escapeHtml(startedStr)}（触发 ${escapeHtml(createdStr)}）`
            : `触发 ${escapeHtml(createdStr)}`;
        const userMeta = tk.user_hash ? ` | 预约者 ${escapeHtml(tk.user_hash)}` : "";
        const auditHtml =
          isStudentReport && tk.moderation_reason
            ? `<div class="student-report-audit">🛡️ 中台审核：${escapeHtml(tk.moderation_reason)}</div>`
            : "";
        const metaLineHtml = isStudentReport
          ? `${safeTid} | 提交于 ${escapeHtml(createdStr)} | 来源：学生问答窗口`
          : `${safeTid} | ${timeRangeMeta} | 持续 ${escapeHtml(tk.duration_min)}min | 置信 ${(Number(tk.confidence || 0) * 100).toFixed(0)}%${userMeta}`;

        return `
          <div class="ticket-card prio-${safePrio}${isStudentReport ? " is-student-report" : ""}">
            <div class="ticket-head">
              <span class="ticket-seat mono">${isStudentReport ? '<span class="student-report-tag">学生反馈</span>' : ""}${safeSeat} · ${escapeHtml(tk.anomaly_title)}</span>
              <span class="status-tag status-${safeStatus}">${escapeHtml(statusLabel[tk.status] || tk.status)}</span>
            </div>
            <div class="ticket-body">
              ${evidenceHtml}
              <div>
                <div class="ticket-summary">${escapeHtml(tk.summary)}</div>
                ${auditHtml}
                <div class="ticket-meta mono">
                  ${metaLineHtml}
                </div>
              </div>
            </div>
            ${actionsHtml}
          </div>`;
      })
      .join("");

    list.querySelectorAll("img[data-evidence-url]").forEach((img) => {
      img.addEventListener("click", () => {
        window.open(img.dataset.evidenceUrl, "_blank", "noopener,noreferrer");
      });
    });

    const ticketById = Object.fromEntries(filtered.map((t) => [t.ticket_id, t]));

    list.querySelectorAll("button[data-tid]").forEach((btn) => {
      btn.addEventListener("click", () => {
        if (btn.disabled || state.updatingRules || state.submittingReview) return;
        const tid = btn.dataset.tid;
        const ep = btn.dataset.ep;
        const dec = btn.dataset.dec;
        const tk = ticketById[tid];
        if (dec === "FALSE_POSITIVE") {
          if (tk) openFpRejectModal(tk);
          return;
        }
        const noteMap = {
          CONFIRMED: "馆员人工核验确认异常并跟进现场处置",
          IGNORED: "馆员核验后暂不处置",
        };
        const siblingBtns = btn.closest(".ticket-actions")?.querySelectorAll("button") || [btn];
        submitTicketReview(tid, ep, dec, noteMap[dec], siblingBtns);
      });
    });

    list.querySelectorAll("button[data-revoke-tid]").forEach((btn) => {
      btn.addEventListener("click", () => {
        if (btn.disabled || state.updatingRules || state.submittingReview) return;
        const tid = btn.dataset.revokeTid;
        const ep = btn.dataset.ep;
        const tkBefore = ticketById[tid];
        const siblingBtns = btn.closest(".ticket-actions")?.querySelectorAll("button") || [btn];
        siblingBtns.forEach((b) => (b.disabled = true));
        state.submittingReview = true;
        const seq = ++state.reqSeq;
        enqueueReplayMutation(async () => {
          try {
            const resp = await apiJson(`/api/tickets/${encodeURIComponent(tid)}/revoke`, {
              method: "POST",
              body: JSON.stringify({ episode_id: ep }),
            });
            if (seq === state.reqSeq) {
              state.snap = resp.snapshot;
              renderAll();
              notifyTour("ticket_review_action", { decision: "REVOKE", ticketId: tid });
              const newSt = resp.ticket?.status;
              const delCnt = Number(resp.deleted_false_positive_reports || 0);
              const delHint =
                tkBefore?.status === "FALSE_POSITIVE" && delCnt > 0
                  ? "，已同步删除服务器误报记录"
                  : "";
              if (newSt === "PENDING_VERIFY" || newSt === "IN_GRACE") {
                showToast(`已撤回终审：按当前时刻复核仍存在异常，工单已恢复活跃${delHint}`);
              } else {
                showToast(`已撤回终审：按当前时刻复核状态已恢复正常，工单已自动消警${delHint}`);
              }
            }
          } catch (err) {
            console.error("Ticket revoke failed:", err);
            showToast(`撤回失败：${err.message}`);
            siblingBtns.forEach((b) => (b.disabled = false));
          } finally {
            state.submittingReview = false;
          }
        });
      });
    });

    list.querySelectorAll("button[data-locate]").forEach((btn) => {
      btn.addEventListener("click", () => locateSeatOnFloorplan(btn.dataset.locate));
    });

    list.querySelectorAll("button[data-inspect]").forEach((btn) => {
      btn.addEventListener("click", () => openSeatModal(btn.dataset.inspect));
    });
    list.scrollTop = prevScrollTop;
  }

  function locateSeatOnFloorplan(seatId) {
    if (!seatId || !state.snap) return;
    if (state.locateTimer) {
      clearTimeout(state.locateTimer);
      state.locateTimer = null;
    }

    // Ensure command/floorplan pane is visible (on mobile switch from librarian tab to camera+floorplan tab)
    const ws = document.querySelector(".workspace");
    if (state.pageMode === "reader") {
      navigatePortalMode("staff", { push: true, mobileTab: "camera" });
    } else if (ws && ws.dataset.mobileTab !== "camera" && window.innerWidth < 1024) {
      applyPageMode(state.pageMode, "camera");
    }

    state.highlightedSeat = seatId;
    state.locatedSeat = seatId;
    renderFloorplan();
    drawCameraOverlay();

    const seatObj = (state.snap.seats || []).find((s) => s.seat_id === seatId);
    const shortId = seatId.split("-").pop();
    const roiFocus = computeSeatCameraFocus(seatId);
    const hasCameraRoi = Boolean(roiFocus);

    if (roiFocus) {
      const pType = window.matchMedia?.("(pointer: coarse)").matches ? "touch" : "mouse";
      zoomCameraAtNormalizedPoint(roiFocus.nx, roiFocus.ny, {
        scale: roiFocus.scale,
        mode: "center",
        source: "locate",
        seatId,
        pointerType: pType,
      });
    } else if (state.cameraZoom.active && state.cameraZoom.source === "locate") {
      resetCameraZoom();
    }

    requestAnimationFrame(() => {
      const targetCell = document.querySelector(
        `#floorplanGrid .seat-cell[data-seat-id="${CSS.escape(seatId)}"]`
      );
      if (targetCell) {
        targetCell.scrollIntoView({ behavior: "smooth", block: "nearest", inline: "center" });
        targetCell.focus({ preventScroll: true });
      } else {
        const panel = document.querySelector(".panel-floorplan");
        if (panel) panel.scrollIntoView({ behavior: "smooth", block: "nearest" });
      }
    });

    const covHint = hasCameraRoi
      ? `（平面图已高亮，实景画面同步自适应放大 ${roiFocus.scale.toFixed(1)}×）`
      : "（该座属盲区/无监控，已在平面图高亮）";
    showToast(`📍 已定位 ${seatId}（${shortId} 号座）${covHint}`, 4200);

    state.locateTimer = setTimeout(() => {
      state.locateTimer = null;
      if (state.locatedSeat === seatId) {
        state.locatedSeat = null;
        if (!state.modalOpen && state.highlightedSeat === seatId) {
          state.highlightedSeat = null;
        }
        if (
          state.cameraZoom.active &&
          state.cameraZoom.source === "locate" &&
          state.cameraZoom.seatId === seatId
        ) {
          resetCameraZoom();
        }
        renderFloorplan();
        drawCameraOverlay();
      }
    }, 6000);
  }

  function submitTicketReview(
    tid,
    ep,
    dec,
    note,
    siblingBtns = [],
    attachments = [],
    internalToken = "",
    { silentError = false } = {}
  ) {
    siblingBtns.forEach((b) => (b.disabled = true));
    state.submittingReview = true;
    const seq = ++state.reqSeq;
    return enqueueReplayMutation(async () => {
      try {
        const prevMsgCount = state.snap?.messages?.length || 0;
        const bodyPayload = { decision: dec, note, episode_id: ep };
        if (dec === "FALSE_POSITIVE" && Array.isArray(attachments) && attachments.length > 0) {
          bodyPayload.attachments = attachments.map((a) => ({
            filename: a.filename || "attachment.png",
            data_url: a.data_url,
          }));
        }
        if (dec === "FALSE_POSITIVE" && internalToken) {
          bodyPayload.internal_token = internalToken;
        }
        const resp = await apiJson(`/api/tickets/${encodeURIComponent(tid)}/review`, {
          method: "POST",
          body: JSON.stringify(bodyPayload),
        });
        if (seq === state.reqSeq) {
          state.snap = resp.snapshot;
          renderAll();
          if (dec === "FALSE_POSITIVE") {
            const addedApology = (resp.snapshot?.messages?.length || 0) > prevMsgCount;
            const chTag = resp.trust_level === "INTERNAL" ? "（内部可信通道）" : "";
            showToast(
              addedApology
                ? `已误报驳回并记录至服务器自进化队列${chTag}，同时已向读者补发试运营致歉通知`
                : `已误报驳回，工单详情与驳回原因已记录至服务器自进化队列${chTag}`
            );
          } else if (dec === "CONFIRMED") {
            showToast("已确认异常并记录处置（可在「已处置/消警」中撤回）");
          } else {
            showToast("已忽略该工单（可在「已处置/消警」中撤回）");
          }
          notifyTour("ticket_review_action", { decision: dec, ticketId: tid });
        }
        return resp;
      } catch (err) {
        console.error("Ticket review failed:", err);
        if (!silentError) showToast(`提交审单失败：${err.message}`);
        siblingBtns.forEach((b) => (b.disabled = false));
        throw err;
      } finally {
        state.submittingReview = false;
      }
    });
  }

  // ==================== Image Attachment Helpers (Feedback & FP Reject) ====================
  function estimateDataUrlBytes(dataUrl) {
    const idx = dataUrl.indexOf(",");
    if (idx < 0) return dataUrl.length;
    const b64 = dataUrl.slice(idx + 1).replace(/\s+/g, "");
    const pad = b64.endsWith("==") ? 2 : b64.endsWith("=") ? 1 : 0;
    return Math.max(0, Math.floor((b64.length * 3) / 4) - pad);
  }

  function readFileAsDataUrl(file) {
    return new Promise((resolve, reject) => {
      const reader = new FileReader();
      reader.onload = () => resolve(String(reader.result || ""));
      reader.onerror = () => reject(new Error("读取图片文件失败"));
      reader.readAsDataURL(file);
    });
  }

  function compressImageDataUrl(dataUrl, maxDim = 1920, quality = 0.86) {
    return new Promise((resolve) => {
      const img = new Image();
      img.onload = () => {
        const w = img.naturalWidth || img.width;
        const h = img.naturalHeight || img.height;
        if (!w || !h) {
          resolve(dataUrl);
          return;
        }
        const scale = Math.min(1, maxDim / Math.max(w, h));
        const tw = Math.max(1, Math.round(w * scale));
        const th = Math.max(1, Math.round(h * scale));
        const canvas = document.createElement("canvas");
        canvas.width = tw;
        canvas.height = th;
        const ctx = canvas.getContext("2d");
        if (!ctx) {
          canvas.width = 0;
          canvas.height = 0;
          resolve(dataUrl);
          return;
        }
        ctx.fillStyle = "#ffffff";
        ctx.fillRect(0, 0, tw, th);
        ctx.drawImage(img, 0, 0, tw, th);
        try {
          resolve(canvas.toDataURL("image/jpeg", quality));
        } catch {
          resolve(dataUrl);
        } finally {
          canvas.width = 0;
          canvas.height = 0;
        }
      };
      img.onerror = () => resolve(dataUrl);
      img.src = dataUrl;
    });
  }

  async function normalizeImageFile(file) {
    const mime = (file?.type || "").toLowerCase();
    if (!ALLOWED_IMAGE_MIME.has(mime)) {
      throw new Error("仅支持 JPEG / PNG / WebP / GIF 格式图片");
    }
    if (!file || typeof file.size !== "number" || file.size <= 0) {
      throw new Error("图片文件为空，请选择有效图片");
    }
    if (mime === "image/gif" && file.size > MAX_IMAGE_BYTES) {
      throw new Error("GIF 动图不能超过 5MB，请压缩后再试");
    }
    if (file.size > MAX_RAW_UPLOAD_BYTES) {
      throw new Error("原始图片超过 25MB，请先裁剪或压缩后再上传");
    }
    let dataUrl = await readFileAsDataUrl(file);
    if (!SAFE_IMAGE_DATA_URL_RE.test(dataUrl)) {
      throw new Error("图片格式校验失败，仅支持 JPEG / PNG / WebP / GIF");
    }
    let fname = (file.name || "").trim() || `screenshot_${Date.now()}.${mime.split("/")[1] || "png"}`;

    // Auto-downscale large non-GIF phone photos for fast, reliable upload
    if (mime !== "image/gif" && file.size > 1.8 * 1024 * 1024) {
      const compressed = await compressImageDataUrl(dataUrl, 1920, 0.85);
      if (SAFE_IMAGE_DATA_URL_RE.test(compressed) && estimateDataUrlBytes(compressed) < estimateDataUrlBytes(dataUrl)) {
        dataUrl = compressed;
        fname = fname.replace(/\.[^.]+$/, "") + ".jpg";
      }
    }
    if (estimateDataUrlBytes(dataUrl) > MAX_IMAGE_BYTES) {
      throw new Error("单张图片不能超过 5MB，请裁剪或压缩后再试");
    }
    return { filename: fname.slice(0, 120), data_url: dataUrl };
  }

  function createAttachmentUploader({ listKey, dropzoneId, inputId, previewId, countId, errorId, isBusy, onChange }) {
    let sessionGen = 0;
    let processingCount = 0;

    const showErr = (msg) => {
      const el = $(errorId);
      if (!el) return;
      if (!msg) {
        el.textContent = "";
        el.classList.add("hidden");
      } else {
        el.textContent = msg;
        el.classList.remove("hidden");
      }
    };

    const render = () => {
      const items = state[listKey] || [];
      const countEl = $(countId);
      if (countEl) {
        countEl.textContent =
          processingCount > 0
            ? `处理中... (${items.length} / ${MAX_IMAGE_ATTACHMENTS})`
            : `${items.length} / ${MAX_IMAGE_ATTACHMENTS}`;
      }
      const grid = $(previewId);
      if (!grid) return;
      grid.innerHTML = "";
      if (!items.length) {
        grid.classList.add("hidden");
        return;
      }
      grid.classList.remove("hidden");
      items.forEach((item, idx) => {
        const card = document.createElement("div");
        card.className = "img-preview-item";

        const img = document.createElement("img");
        img.src = item.data_url;
        img.alt = item.filename || `附带图片 ${idx + 1}`;
        card.appendChild(img);

        const nameBar = document.createElement("div");
        nameBar.className = "img-preview-name";
        nameBar.textContent = item.filename || `图片 ${idx + 1}`;
        nameBar.title = item.filename || "";
        card.appendChild(nameBar);

        const rmBtn = document.createElement("button");
        rmBtn.type = "button";
        rmBtn.className = "img-preview-remove";
        rmBtn.setAttribute("aria-label", `移除图片 ${idx + 1}`);
        rmBtn.textContent = "✕";
        rmBtn.addEventListener("click", (e) => {
          e.stopPropagation();
          if (isBusy && isBusy()) return;
          state[listKey].splice(idx, 1);
          showErr("");
          render();
          if (typeof onChange === "function") onChange();
        });
        card.appendChild(rmBtn);
        grid.appendChild(card);
      });
    };

    const addFiles = async (fileList) => {
      if (isBusy && isBusy()) return;
      const files = Array.from(fileList || []);
      if (!files.length) return;
      const gen = sessionGen;
      processingCount += 1;
      showErr("");
      render();
      const errors = [];
      let addedCount = 0;
      try {
        for (const f of files) {
          if (gen !== sessionGen) return;
          if (state[listKey].length >= MAX_IMAGE_ATTACHMENTS) {
            errors.push(`单次最多附带 ${MAX_IMAGE_ATTACHMENTS} 张图片`);
            break;
          }
          try {
            const normalized = await normalizeImageFile(f);
            if (gen !== sessionGen) return;
            if (state[listKey].length >= MAX_IMAGE_ATTACHMENTS) {
              errors.push(`单次最多附带 ${MAX_IMAGE_ATTACHMENTS} 张图片`);
              break;
            }
            state[listKey].push(normalized);
            addedCount += 1;
          } catch (err) {
            if (gen !== sessionGen) return;
            errors.push(err.message || "图片处理失败");
          }
        }
      } finally {
        processingCount = Math.max(0, processingCount - 1);
        if (gen === sessionGen) {
          render();
          if (addedCount > 0 && typeof onChange === "function") onChange();
          if (errors.length) {
            showErr(errors[0]);
          }
        }
      }
    };

    const clear = () => {
      sessionGen += 1;
      processingCount = 0;
      state[listKey] = [];
      const inp = $(inputId);
      if (inp) inp.value = "";
      render();
    };

    const isProcessing = () => processingCount > 0;

    const bind = () => {
      const dz = $(dropzoneId);
      const inp = $(inputId);
      if (!dz || !inp) return;
      dz.addEventListener("click", (e) => {
        if (isBusy && isBusy()) return;
        if (e.target !== inp) inp.click();
      });
      dz.addEventListener("keydown", (e) => {
        if (isBusy && isBusy()) return;
        if (e.key === "Enter" || e.key === " ") {
          e.preventDefault();
          inp.click();
        }
      });
      inp.addEventListener("change", () => {
        if (inp.files && inp.files.length) {
          addFiles(inp.files).finally(() => {
            inp.value = "";
          });
        }
      });
      dz.addEventListener("dragover", (e) => {
        e.preventDefault();
        if (isBusy && isBusy()) return;
        dz.classList.add("is-dragover");
      });
      dz.addEventListener("dragleave", (e) => {
        if (!dz.contains(e.relatedTarget)) {
          dz.classList.remove("is-dragover");
        }
      });
      dz.addEventListener("drop", (e) => {
        e.preventDefault();
        dz.classList.remove("is-dragover");
        if (isBusy && isBusy()) return;
        if (e.dataTransfer?.files?.length) {
          addFiles(e.dataTransfer.files);
        }
      });
    };

    return { render, addFiles, clear, bind, isProcessing };
  }

  const fpUploader = createAttachmentUploader({
    listKey: "fpAttachments",
    dropzoneId: "fpDropzone",
    inputId: "fpFileInput",
    previewId: "fpAttachPreview",
    countId: "fpAttachCount",
    errorId: "fpFormError",
    isBusy: () => state.submittingReview,
  });

  const fbUploader = createAttachmentUploader({
    listKey: "fbAttachments",
    dropzoneId: "fbDropzone",
    inputId: "fbFileInput",
    previewId: "fbAttachPreview",
    countId: "fbAttachCount",
    errorId: "fbFormError",
    isBusy: () => state.submittingFeedback,
    onChange: () => saveFeedbackDraft(),
  });

  function closeFpRejectModal(force = false) {
    if (!force && state.submittingReview) return false;
    state.fpRejectCtx = null;
    fpUploader.clear();
    clearInternalTokenDom("fpInternalTokenInput", "fpInternalTokenBox");
    $("fpRejectModal")?.classList.add("hidden");
    syncModalScrollLock();
    const errEl = $("fpFormError");
    if (errEl) {
      errEl.textContent = "";
      errEl.classList.add("hidden");
    }
    return true;
  }

  function openFpRejectModal(tk) {
    state.fpRejectCtx = {
      ticket: tk,
      image_source: state.snap?.active_image_source || "clean",
      active_model: state.snap?.active_model || "",
    };
    fpUploader.clear();
    const safeRef =
      typeof tk.evidence_img_ref === "string" && EVIDENCE_REF_RE.test(tk.evidence_img_ref)
        ? escapeHtml(tk.evidence_img_ref)
        : "";
    $("fpTicketPreview").innerHTML = `
      ${safeRef ? `<img src="${safeRef}" alt="${escapeHtml(tk.seat_id)} 局部原图" />` : `<div class="evidence-thumb"></div>`}
      <div>
        <div class="mono" style="font-weight:700;font-size:13px">${escapeHtml(tk.seat_id)} · ${escapeHtml(tk.ticket_id)}</div>
        <div style="font-size:12.5px;color:var(--ink)">${escapeHtml(tk.anomaly_title)}</div>
        <div class="ticket-meta mono">持续 ${escapeHtml(tk.duration_min)}min · 置信 ${(Number(tk.confidence || 0) * 100).toFixed(0)}%</div>
      </div>`;

    const hasReminded =
      Boolean(tk.reminder_sent_at) ||
      (state.snap?.messages || []).some(
        (m) => m.episode_id === tk.episode_id && (m.message_kind || "REMINDER") === "REMINDER"
      );
    const alreadyApologized = (state.snap?.messages || []).some(
      (m) => m.episode_id === tk.episode_id && m.message_kind === "APOLOGY"
    );
    const hintEl = $("fpApologyHint");
    if (hintEl) {
      if (hasReminded && alreadyApologized) {
        hintEl.innerHTML =
          "<strong>已发送过致歉通知：</strong>系统此前已向该座位读者发送过试运营致歉通知，本次将幂等去重不重复打扰。";
        hintEl.classList.remove("hidden");
      } else if (hasReminded) {
        hintEl.innerHTML =
          "<strong>将自动发送致歉通知：</strong>系统此前已向该座位读者发送过提醒，提交误报驳回后将自动向读者信息中心补发一条致歉通知（说明系统处于开发与试运营阶段）。";
        hintEl.classList.remove("hidden");
      } else {
        hintEl.classList.add("hidden");
      }
    }

    const inp = $("fpReasonInput");
    if (inp) inp.value = "";
    hydrateInternalTokenBox("fpInternalTokenInput", "fpRememberToken", "fpTokenSavedTag", "fpInternalTokenBox");
    const errEl = $("fpFormError");
    if (errEl) {
      errEl.textContent = "";
      errEl.classList.add("hidden");
    }
    $("fpRejectModal")?.classList.remove("hidden");
    syncModalScrollLock();
    setTimeout(() => inp?.focus(), 40);
  }

  // ==================== User Suggestion / Bug Feedback Modal ====================
  function defaultFeedbackRoleForView() {
    const ws = document.querySelector(".workspace");
    const isReaderView =
      state.pageMode === "reader" ||
      ws?.dataset.activeView === "reader" ||
      (window.innerWidth < 1024 && ["reader", "inbox"].includes(ws?.dataset.mobileTab || ""));
    return isReaderView ? "reader" : "librarian";
  }

  function sanitizeDraftAttachments(rawList) {
    if (!Array.isArray(rawList)) return [];
    const safe = [];
    for (const item of rawList) {
      if (safe.length >= MAX_IMAGE_ATTACHMENTS) break;
      if (!item || typeof item !== "object") continue;
      const dataUrl = typeof item.data_url === "string" ? item.data_url.trim() : "";
      if (!SAFE_IMAGE_DATA_URL_RE.test(dataUrl)) continue;
      if (estimateDataUrlBytes(dataUrl) > MAX_IMAGE_BYTES) continue;
      const fname = typeof item.filename === "string" ? item.filename.slice(0, 120) : "screenshot.png";
      safe.push({ filename: fname, data_url: dataUrl });
    }
    return safe;
  }

  function isMeaningfulFeedbackDraft(draft) {
    if (!draft || typeof draft !== "object") return false;
    return Boolean(
      (draft.contact || "").trim() ||
        (draft.title || "").trim() ||
        (draft.description || "").trim() ||
        (Array.isArray(draft.attachments) && draft.attachments.length > 0) ||
        (draft.category && draft.category !== "BUG") ||
        draft.roleTouched
    );
  }

  function loadFeedbackDraft() {
    if (state.fbDraft) return state.fbDraft;
    try {
      const raw = window.sessionStorage?.getItem(FEEDBACK_DRAFT_STORAGE_KEY);
      if (!raw) return null;
      const parsed = JSON.parse(raw);
      if (!parsed || typeof parsed !== "object") return null;
      const draft = {
        category: VALID_FB_CATEGORIES.has(parsed.category) ? parsed.category : "BUG",
        reporter_role: VALID_FB_ROLES.has(parsed.reporter_role) ? parsed.reporter_role : "",
        roleTouched: Boolean(parsed.roleTouched),
        contact: typeof parsed.contact === "string" ? parsed.contact.slice(0, 120) : "",
        title: typeof parsed.title === "string" ? parsed.title.slice(0, 120) : "",
        description: typeof parsed.description === "string" ? parsed.description.slice(0, 2000) : "",
        attachments: sanitizeDraftAttachments(parsed.attachments),
      };
      if (!isMeaningfulFeedbackDraft(draft)) {
        window.sessionStorage?.removeItem(FEEDBACK_DRAFT_STORAGE_KEY);
        return null;
      }
      state.fbDraft = draft;
      return draft;
    } catch (_) {
      return null;
    }
  }

  function syncFeedbackDraftUi() {
    const hasDraft = isMeaningfulFeedbackDraft(state.fbDraft);
    const ctaBtn = $("btnOpenFeedback");
    if (ctaBtn) {
      ctaBtn.classList.toggle("has-draft", hasDraft);
      ctaBtn.title = hasDraft
        ? "有未提交的建议 / Bug 草稿，点击继续编辑"
        : "提交功能建议或反馈系统 Bug（支持附带截图，纳入系统自进化闭环）";
    }
    const clearBtn = $("btnClearFeedbackDraft");
    if (clearBtn) {
      clearBtn.classList.toggle("hidden", !hasDraft);
    }
  }

  function saveFeedbackDraft() {
    const category = VALID_FB_CATEGORIES.has(state.fbCategory) ? state.fbCategory : "BUG";
    const roleVal = $("fbRoleSelect")?.value || "";
    const reporterRole = VALID_FB_ROLES.has(roleVal) ? roleVal : defaultFeedbackRoleForView();
    const contact = ($("fbContactInput")?.value || "").slice(0, 120);
    const title = ($("fbTitleInput")?.value || "").slice(0, 120);
    const description = ($("fbDescInput")?.value || "").slice(0, 2000);
    const attachments = (state.fbAttachments || []).map((a) => ({
      filename: a.filename || "screenshot.png",
      data_url: a.data_url,
    }));
    const draft = {
      category,
      reporter_role: reporterRole,
      roleTouched: Boolean(state.fbRoleTouched),
      contact,
      title,
      description,
      attachments,
    };
    if (!isMeaningfulFeedbackDraft(draft)) {
      state.fbDraft = null;
      try {
        window.sessionStorage?.removeItem(FEEDBACK_DRAFT_STORAGE_KEY);
      } catch (_) {
        // Ignore storage restrictions
      }
      syncFeedbackDraftUi();
      return;
    }
    state.fbDraft = draft;
    try {
      window.sessionStorage?.setItem(FEEDBACK_DRAFT_STORAGE_KEY, JSON.stringify(draft));
    } catch (_) {
      // Fallback when large base64 attachments exceed sessionStorage quota:
      // keep full attachments in memory and persist text/selection fields to sessionStorage.
      try {
        window.sessionStorage?.setItem(
          FEEDBACK_DRAFT_STORAGE_KEY,
          JSON.stringify({ ...draft, attachments: [] })
        );
      } catch (_) {
        // Ignore storage restrictions
      }
    }
    syncFeedbackDraftUi();
  }

  function clearFeedbackDraft() {
    state.fbDraft = null;
    state.fbRoleTouched = false;
    try {
      window.sessionStorage?.removeItem(FEEDBACK_DRAFT_STORAGE_KEY);
    } catch (_) {
      // Ignore storage restrictions
    }
    fbUploader.clear();
    setFeedbackCategory("BUG", { persist: false });
    const roleEl = $("fbRoleSelect");
    if (roleEl) roleEl.value = defaultFeedbackRoleForView();
    const contactEl = $("fbContactInput");
    const titleEl = $("fbTitleInput");
    const descEl = $("fbDescInput");
    if (contactEl) contactEl.value = "";
    if (titleEl) titleEl.value = "";
    if (descEl) descEl.value = "";
    if ($("fbDescCount")) $("fbDescCount").textContent = "0 / 2000";
    const errEl = $("fbFormError");
    if (errEl) {
      errEl.textContent = "";
      errEl.classList.add("hidden");
    }
    syncFeedbackDraftUi();
  }

  function setFeedbackCategory(cat, { persist = true } = {}) {
    const safeCat = VALID_FB_CATEGORIES.has(cat) ? cat : "BUG";
    state.fbCategory = safeCat;
    document.querySelectorAll("#fbCategoryGroup .fb-cat-btn").forEach((btn) => {
      const active = btn.dataset.cat === safeCat;
      btn.classList.toggle("active", active);
      btn.setAttribute("aria-checked", String(active));
    });
    const descEl = $("fbDescInput");
    if (descEl) {
      const phMap = {
        BUG: "请描述遇到的 Bug 现象与复现步骤（可点击上方区域或直接 Ctrl/Cmd+V 粘贴页面截图）...",
        FEATURE: "请描述希望新增的功能与使用场景（系统将在下次部署前由智能体评估实现或交由人工决策）...",
        UX: "请描述交互布局、文案或响应体验上可以改进的地方（支持附带截图说明）...",
      };
      descEl.placeholder = phMap[safeCat] || phMap.BUG;
    }
    if (persist) saveFeedbackDraft();
  }

  function getActiveFeedbackContext() {
    const ws = document.querySelector(".workspace");
    const isMobile = window.innerWidth < 1024;
    const activeView = isMobile
      ? ws?.dataset.mobileTab || (state.pageMode === "reader" ? "reader" : "camera")
      : ws?.dataset.activeView || (state.pageMode === "reader" ? "reader" : "command");
    const pageRoute = window.location.pathname || "/";
    const viewport = `${window.innerWidth}x${window.innerHeight}`;
    const snap = state.snap;
    const model = snap?.active_model ? (MODEL_DISPLAY[snap.active_model] || "视觉模型") : "-";
    const frameTag = snap ? `#${String(snap.frame_index).padStart(3, "0")} (${fmtTime(snap.timestamp)})` : "-";
    return { pageRoute, activeView, viewport, model, frameTag };
  }

  function openUserFeedbackModal() {
    if (state.submittingFeedback) return;
    const draft = loadFeedbackDraft();
    const roleEl = $("fbRoleSelect");
    const contactEl = $("fbContactInput");
    const titleEl = $("fbTitleInput");
    const descEl = $("fbDescInput");
    const errEl = $("fbFormError");

    if (draft) {
      state.fbRoleTouched = Boolean(draft.roleTouched);
      setFeedbackCategory(draft.category || "BUG", { persist: false });
      if (roleEl) {
        roleEl.value = draft.roleTouched && draft.reporter_role ? draft.reporter_role : defaultFeedbackRoleForView();
      }
      if (contactEl) contactEl.value = draft.contact || "";
      if (titleEl) titleEl.value = draft.title || "";
      if (descEl) descEl.value = draft.description || "";
      if ($("fbDescCount")) $("fbDescCount").textContent = `${(draft.description || "").length} / 2000`;
      if (!state.fbAttachments.length && Array.isArray(draft.attachments) && draft.attachments.length) {
        state.fbAttachments = draft.attachments.map((a) => ({ ...a }));
      }
      fbUploader.render();
    } else {
      state.fbRoleTouched = false;
      fbUploader.clear();
      setFeedbackCategory("BUG", { persist: false });
      if (roleEl) roleEl.value = defaultFeedbackRoleForView();
      if (contactEl) contactEl.value = "";
      if (titleEl) titleEl.value = "";
      if (descEl) descEl.value = "";
      if ($("fbDescCount")) $("fbDescCount").textContent = "0 / 2000";
    }
    hydrateInternalTokenBox("fbInternalTokenInput", "fbRememberToken", "fbTokenSavedTag", "fbInternalTokenBox");
    if (errEl) {
      errEl.textContent = "";
      errEl.classList.add("hidden");
    }
    const ctx = getActiveFeedbackContext();
    const strip = $("fbContextStrip");
    if (strip) {
      strip.textContent = `自动附带上下文：路由 ${ctx.pageRoute} · 视图 ${ctx.activeView} · ${ctx.model} · 帧 ${ctx.frameTag} · 视口 ${ctx.viewport}`;
    }
    const isTourPractice = Boolean(window.ZagentTour?.isOpen?.());
    $("fbTourPracticeBanner")?.classList.toggle("hidden", !isTourPractice);
    const submitBtnEl = $("btnSubmitFeedbackModal");
    if (submitBtnEl) {
      submitBtnEl.textContent = isTourPractice ? "完成引导演练提交" : "提交至自进化队列";
    }
    syncFeedbackDraftUi();
    $("userFeedbackModal")?.classList.remove("hidden");
    syncModalScrollLock();
    setTimeout(() => {
      if (!descEl) return;
      descEl.focus();
      const end = descEl.value.length;
      try {
        descEl.setSelectionRange(end, end);
      } catch (_) {
        // Ignore on unsupported inputs
      }
    }, 40);
  }

  function closeUserFeedbackModal(force = false, { clearDraft = false } = {}) {
    if (!force && state.submittingFeedback) return;
    if (clearDraft) {
      clearFeedbackDraft();
    } else {
      saveFeedbackDraft();
    }
    clearInternalTokenDom("fbInternalTokenInput", "fbInternalTokenBox");
    $("userFeedbackModal")?.classList.add("hidden");
    syncModalScrollLock();
    const errEl = $("fbFormError");
    if (errEl) {
      errEl.textContent = "";
      errEl.classList.add("hidden");
    }
  }

  function bindBackdropClose(modalId, onClose) {
    const el = $(modalId);
    if (!el) return;
    let startedOnBackdrop = false;
    el.addEventListener("mousedown", (e) => {
      startedOnBackdrop = e.target === el;
    });
    el.addEventListener("click", (e) => {
      if (startedOnBackdrop && e.target === el) onClose();
      startedOnBackdrop = false;
    });
  }

  let feedbackUiBound = false;
  function bindFeedbackUiOnce() {
    if (feedbackUiBound) return;
    feedbackUiBound = true;
    initThemeToggle();
    fpUploader.bind();
    fbUploader.bind();

    $("btnOpenFeedback")?.addEventListener("click", openUserFeedbackModal);
    $("btnCloseFeedbackModal")?.addEventListener("click", () => closeUserFeedbackModal());
    $("btnCancelFeedbackModal")?.addEventListener("click", () => closeUserFeedbackModal());
    $("btnClearFeedbackDraft")?.addEventListener("click", () => {
      if (state.submittingFeedback) return;
      clearFeedbackDraft();
      $("fbDescInput")?.focus();
      showToast("已清空当前反馈草稿", 2000);
    });
    bindBackdropClose("userFeedbackModal", () => closeUserFeedbackModal());

    document.querySelectorAll("#fbCategoryGroup .fb-cat-btn").forEach((btn) => {
      btn.addEventListener("click", () => setFeedbackCategory(btn.dataset.cat || "BUG"));
    });
    $("fbRoleSelect")?.addEventListener("change", () => {
      state.fbRoleTouched = true;
      saveFeedbackDraft();
    });
    $("fbContactInput")?.addEventListener("input", () => saveFeedbackDraft());
    $("fbTitleInput")?.addEventListener("input", () => saveFeedbackDraft());
    $("fbDescInput")?.addEventListener("input", (e) => {
      const len = (e.target.value || "").length;
      if ($("fbDescCount")) $("fbDescCount").textContent = `${len} / 2000`;
      $("fbFormError")?.classList.add("hidden");
      saveFeedbackDraft();
    });
    loadFeedbackDraft();
    syncFeedbackDraftUi();
    $("fbRememberToken")?.addEventListener("change", (e) => {
      if (!e.target.checked) {
        persistInternalToken("", false);
        syncSavedTokenTags();
      }
    });
    $("fpRememberToken")?.addEventListener("change", (e) => {
      if (!e.target.checked) {
        persistInternalToken("", false);
        syncSavedTokenTags();
      }
    });

    $("userFeedbackForm")?.addEventListener("submit", async (e) => {
      e.preventDefault();
      if (state.submittingFeedback) return;
      const errEl = $("fbFormError");
      if (fbUploader.isProcessing()) {
        if (errEl) {
          errEl.textContent = "图片正在处理压缩中，请稍候 1 秒后再提交";
          errEl.classList.remove("hidden");
        }
        return;
      }
      const desc = ($("fbDescInput")?.value || "").trim();
      if (!desc) {
        if (errEl) {
          errEl.textContent = "请填写具体建议或 Bug 描述后再提交";
          errEl.classList.remove("hidden");
        }
        $("fbDescInput")?.focus();
        return;
      }
      if (errEl) errEl.classList.add("hidden");
      const isTourPractice = Boolean(window.ZagentTour?.isOpen?.());
      if (isTourPractice) {
        const attCnt = (state.fbAttachments || []).length;
        closeUserFeedbackModal(true, { clearDraft: true });
        notifyTour("feedback_submitted", {
          feedbackId: "TOUR-PRACTICE",
          category: state.fbCategory || "BUG",
          attachmentsCount: attCnt,
          practice: true,
        });
        showToast(
          "✓ 已完成建议 / Bug 提交流程演练！（引导期间提交不会写入服务器自进化队列，正式反馈请在引导结束后使用）",
          4200
        );
        return;
      }
      const submitBtn = $("btnSubmitFeedbackModal");
      const cancelBtn = $("btnCancelFeedbackModal");
      const origLabel = submitBtn?.textContent || "提交至自进化队列";
      const attachmentsCopy = (state.fbAttachments || []).map((a) => ({
        filename: a.filename || "screenshot.png",
        data_url: a.data_url,
      }));
      const internalToken = ($("fbInternalTokenInput")?.value || "").trim();
      const rememberToken = Boolean($("fbRememberToken")?.checked);
      const closeBtn = $("btnCloseFeedbackModal");
      const clearBtn = $("btnClearFeedbackDraft");
      state.submittingFeedback = true;
      if (submitBtn) {
        submitBtn.disabled = true;
        submitBtn.textContent = "提交中...";
      }
      if (cancelBtn) cancelBtn.disabled = true;
      if (closeBtn) closeBtn.disabled = true;
      if (clearBtn) clearBtn.disabled = true;
      try {
        const ctx = getActiveFeedbackContext();
        const resp = await apiJson("/api/evolution/feedback", {
          method: "POST",
          body: JSON.stringify({
            category: state.fbCategory || "BUG",
            title: ($("fbTitleInput")?.value || "").trim(),
            description: desc,
            reporter_role: $("fbRoleSelect")?.value || "visitor",
            contact: ($("fbContactInput")?.value || "").trim(),
            page_route: ctx.pageRoute,
            active_view: ctx.activeView,
            viewport: ctx.viewport,
            attachments: attachmentsCopy,
            internal_token: internalToken,
          }),
        });
        const fid = resp?.feedback?.feedback_id || "";
        const attCnt = resp?.feedback?.attachments?.length || 0;
        const isInternal = resp?.feedback?.trust_level === "INTERNAL";
        persistInternalToken(internalToken, rememberToken && isInternal);
        syncSavedTokenTags();
        const chTag = isInternal ? "（内部可信通道）" : "";
        closeUserFeedbackModal(true, { clearDraft: true });
        notifyTour("feedback_submitted", {
          feedbackId: fid,
          category: state.fbCategory || "BUG",
          attachmentsCount: attCnt,
        });
        showToast(
          attCnt > 0
            ? `已提交至服务器自进化队列${chTag}（附 ${attCnt} 张图片${fid ? ` · ${fid.slice(0, 18)}` : ""}）`
            : `已提交至服务器自进化队列${chTag}${fid ? `（${fid.slice(0, 18)}）` : ""}，下次部署前将自动研判`,
          4200
        );
      } catch (err) {
        console.error("Feedback submit failed:", err);
        if (errEl) {
          errEl.textContent = `提交失败：${err.message}`;
          errEl.classList.remove("hidden");
        }
      } finally {
        state.submittingFeedback = false;
        if (submitBtn) {
          submitBtn.disabled = false;
          submitBtn.textContent = origLabel;
        }
        if (cancelBtn) cancelBtn.disabled = false;
        if (closeBtn) closeBtn.disabled = false;
        if (clearBtn) clearBtn.disabled = false;
      }
    });

    // Global clipboard image paste support while feedback or FP-reject modal is open
    document.addEventListener("paste", (e) => {
      const fbOpen = !$("userFeedbackModal")?.classList.contains("hidden");
      const fpOpen = !$("fpRejectModal")?.classList.contains("hidden");
      if (!fbOpen && !fpOpen) return;
      if ((fbOpen && state.submittingFeedback) || (fpOpen && state.submittingReview)) return;
      const dt = e.clipboardData;
      const items = Array.from(dt?.items || []);
      const imgFiles = items
        .filter((it) => it.kind === "file" && (it.type || "").startsWith("image/"))
        .map((it) => it.getAsFile())
        .filter(Boolean);
      if (!imgFiles.length) return;
      const inTextInput =
        e.target && (e.target.tagName === "TEXTAREA" || e.target.tagName === "INPUT");
      if (inTextInput) {
        const plain = (dt?.getData("text/plain") || "").trim();
        const htmlText = (dt?.getData("text/html") || "").trim();
        if (plain && htmlText) {
          // Preserve rich-text / spreadsheet cell text paste instead of hijacking as image
          return;
        }
      }
      e.preventDefault();
      if (fbOpen) fbUploader.addFiles(imgFiles);
      else if (fpOpen) fpUploader.addFiles(imgFiles);
    });
  }

  // ==================== Render Simulated Reader Info Center ====================
  function renderInbox() {
    if (state.pageMode === "staff") return;
    const snap = state.snap;
    if (!snap) return;
    const box = $("inboxList");
    if (!snap.messages.length) {
      box.innerHTML = `<div class="empty-state">截至当前时刻（${escapeHtml(fmtTime(snap.timestamp))}）尚未触发读者温和提醒；可跳转至 11:27 或 14:45 查看真实提醒记录。</div>`;
      return;
    }
    box.innerHTML = snap.messages
      .map((m) => {
        const isApology = m.message_kind === "APOLOGY";
        const resolved = Boolean(m.auto_resolved_at);
        const roleTag = isApology
          ? "试运营致歉通知"
          : m.recipient_role === "NEW_READER"
          ? "新预约读者提示"
          : "单向温和提醒";
        const kindPill = isApology
          ? `<span class="inbox-kind-pill kind-apology">致歉说明</span>`
          : `<span class="inbox-kind-pill kind-reminder">只读提醒</span>`;
        return `
          <div class="inbox-card ${isApology ? "apology" : resolved ? "resolved" : ""}">
            <div class="inbox-title">${kindPill}${escapeHtml(m.title)}</div>
            <div>${escapeHtml(m.content)}</div>
            <div class="inbox-meta mono">
              <span>${escapeHtml(m.seat_id)} · ${escapeHtml(m.recipient_token)} · ${escapeHtml(roleTag)}</span>
              <span>发送 ${escapeHtml(fmtTime(m.sent_at))}</span>
            </div>
            ${
              !isApology && resolved
                ? `<div class="ticket-meta" style="color:var(--emerald);font-weight:600">✓ ${escapeHtml(m.auto_resolve_reason)}（${escapeHtml(fmtTime(m.auto_resolved_at))}）</div>`
                : !isApology && m.grace_deadline
                ? `<div class="ticket-meta">宽限期至 ${escapeHtml(fmtTime(m.grace_deadline))} · 回座或刷闸机暂离将自动消警</div>`
                : ""
            }
          </div>`;
      })
      .join("");
  }

  function renderAll() {
    applySiteSettings();
    renderHeaderAndKpi();
    updatePlayButtonLabel();
    renderCamera();
    renderFloorplan();
    renderTickets();
    renderInbox();
    if (state.bookingMapCtx) {
      renderJwbBookingMapModal();
    }
    // Close stale FP modal automatically if background sync switched source/model or closed the ticket
    if (state.fpRejectCtx && state.snap) {
      const ctxSwitched =
        (state.fpRejectCtx.image_source &&
          state.fpRejectCtx.image_source !== (state.snap.active_image_source || "clean")) ||
        (state.fpRejectCtx.active_model &&
          state.fpRejectCtx.active_model !== state.snap.active_model);
      const liveTk = (state.snap.tickets || []).find(
        (t) =>
          t.ticket_id === state.fpRejectCtx.ticket.ticket_id &&
          t.episode_id === state.fpRejectCtx.ticket.episode_id
      );
      if (ctxSwitched || !liveTk || !["PENDING_VERIFY", "IN_GRACE"].includes(liveTk.status)) {
        if (closeFpRejectModal()) {
          showToast(
            ctxSwitched
              ? "画面版本或识别模型已切换，已关闭原误报驳回窗口"
              : "该工单状态已变更或已自动消警，已关闭驳回窗口"
          );
        }
      }
    }
  }

  // ==================== Simulated JWB Booking Map Modal ====================
  function parseLocalIsoMs(iso) {
    if (!iso) return NaN;
    return Date.parse(iso);
  }

  function fmtHhmmFromMs(ms) {
    const d = new Date(ms);
    return `${String(d.getHours()).padStart(2, "0")}:${String(d.getMinutes()).padStart(2, "0")}`;
  }

  function computeJwbSeatAvailability(seat, nowIso) {
    const nowStr = String(nowIso || "");
    const nowMs = parseLocalIsoMs(nowStr);
    const dayPrefix = nowStr.slice(0, 10);
    const tzMatch = nowStr.match(/(Z|[+-]\d{2}:\d{2})$/);
    const tzSuffix = tzMatch ? tzMatch[1] : "";
    const closeMs = parseLocalIsoMs(`${dayPrefix}T22:30:00${tzSuffix}`);
    if (!Number.isFinite(nowMs) || !Number.isFinite(closeMs) || closeMs - nowMs < 60000) {
      return {
        status: "full",
        label: "今日临近或已闭馆",
        bookedIntervals: [],
        freeIntervals: [],
      };
    }

    const raw = [];
    for (const sl of seat.booked_slots || []) {
      const s = Math.max(nowMs, parseLocalIsoMs(sl.start));
      const e = Math.min(closeMs, parseLocalIsoMs(sl.end));
      if (Number.isFinite(s) && Number.isFinite(e) && e > s) {
        raw.push([s, e]);
      }
    }
    raw.sort((a, b) => a[0] - b[0]);
    const booked = [];
    for (const [s, e] of raw) {
      if (!booked.length || s > booked[booked.length - 1][1]) {
        booked.push([s, e]);
      } else {
        booked[booked.length - 1][1] = Math.max(booked[booked.length - 1][1], e);
      }
    }

    const free = [];
    let cursor = nowMs;
    for (const [s, e] of booked) {
      if (s - cursor >= 60000) {
        free.push([cursor, s]);
      }
      cursor = Math.max(cursor, e);
    }
    if (closeMs - cursor >= 60000) {
      free.push([cursor, closeMs]);
    }

    if (!booked.length) {
      return {
        status: "free",
        label: "此刻至闭馆全空闲（全绿）",
        bookedIntervals: booked,
        freeIntervals: free,
      };
    }
    const totalFreeMs = free.reduce((acc, [s, e]) => acc + (e - s), 0);
    if (totalFreeMs < 60000) {
      return {
        status: "full",
        label: "此刻至闭馆已全部约满（全黄）",
        bookedIntervals: booked,
        freeIntervals: [],
      };
    }
    return {
      status: "partial",
      label: "此刻起部分时段被约、部分可约（绿黄）",
      bookedIntervals: booked,
      freeIntervals: free,
    };
  }

  function closeRealEnvOverlay() {
    const float = $("realEnvFloat");
    if (!float || float.classList.contains("hidden")) return;
    try {
      $("realEnvVideo")?.pause();
    } catch {}
    float.classList.add("hidden");
    $("btnRealEnvAssumption")?.setAttribute("aria-expanded", "false");
    $("realEnvVideo")?.removeEventListener("loadedmetadata", positionRealEnvFloat);
    document.removeEventListener("pointerdown", onRealEnvOutsidePointer, true);
  }

  // Anchor the floating player beside its trigger, clamped into the viewport and
  // shrinking the clip when the viewport is too short to fit it at natural size.
  function positionRealEnvFloat() {
    const float = $("realEnvFloat");
    const btn = $("btnRealEnvAssumption");
    const video = $("realEnvVideo");
    if (!float || !btn || !video) return;

    const rect = btn.getBoundingClientRect();
    // Trigger hidden (other view / mobile tab): leave it alone, the caller closes it.
    if (!rect.width && !rect.height) return;

    video.style.height = "";
    const margin = 10;
    const gap = 8;
    const navEl = $("mobileBottomNav");
    const navVisible = navEl && getComputedStyle(navEl).display !== "none";
    const bottomInset = margin + (navVisible ? navEl.offsetHeight : 0);
    const viewBottom = window.innerHeight - bottomInset;

    const belowTop = rect.bottom + gap;
    const belowAvail = viewBottom - belowTop;
    const aboveAvail = rect.top - gap - margin;
    const placeAbove = belowAvail < float.offsetHeight && aboveAvail > belowAvail;
    const avail = Math.max(160, placeAbove ? aboveAvail : belowAvail);

    let fh = float.offsetHeight;
    if (fh > avail) {
      const chromeH = fh - video.offsetHeight;
      const nextVideoH = Math.max(120, avail - chromeH);
      video.style.height = `${Math.round(nextVideoH)}px`;
      fh = float.offsetHeight;
    }

    const fw = float.offsetWidth;
    let left = rect.right - fw;
    left = Math.max(margin, Math.min(left, window.innerWidth - fw - margin));
    let top = placeAbove ? rect.top - gap - fh : belowTop;
    top = Math.max(margin, Math.min(top, viewBottom - fh));
    float.style.left = `${Math.round(left)}px`;
    float.style.top = `${Math.round(top)}px`;
  }

  function onRealEnvOutsidePointer(e) {
    if (e.target?.closest?.("#realEnvFloat, #btnRealEnvAssumption")) return;
    closeRealEnvOverlay();
  }

  function openRealEnvOverlay() {
    const float = $("realEnvFloat");
    const video = $("realEnvVideo");
    if (!float || !video) return;
    float.classList.remove("hidden");
    $("btnRealEnvAssumption")?.setAttribute("aria-expanded", "true");
    positionRealEnvFloat();
    document.addEventListener("pointerdown", onRealEnvOutsidePointer, true);
    // Video intrinsic size arrives after metadata loads; re-anchor so it never covers the trigger.
    if (video.readyState < 1) {
      video.addEventListener("loadedmetadata", positionRealEnvFloat, { once: true });
    }
    $("btnCloseRealEnv")?.focus({ preventScroll: true });
    try {
      video.currentTime = 0;
      const played = video.play();
      if (played && typeof played.catch === "function") played.catch(() => {});
    } catch {}
    notifyTour("real_env_open", {});
  }

  function closeBookingMapModal() {
    state.bookingMapCtx = null;
    $("bookingMapModal")?.classList.add("hidden");
    syncModalScrollLock();
  }

  function openBookingMapModal(rec) {
    if (!state.snap || !rec || !rec.seat_id) return;
    state.bookingMapCtx = {
      targetSeatId: rec.seat_id,
      selectedSeatId: rec.seat_id,
      suggestedSlot: rec.suggested_slot || rec.available_window || "",
      availableWindow: rec.available_window || "",
      rec,
    };
    renderJwbBookingMapModal();
    $("bookingMapModal")?.classList.remove("hidden");
    syncModalScrollLock();
    notifyTour("booking_map_open", { seatId: rec.seat_id });
  }

  function renderJwbBookingMapModal() {
    const ctx = state.bookingMapCtx;
    const snap = state.snap;
    if (!ctx || !snap) return;

    const seatById = Object.fromEntries(snap.seats.map((s) => [s.seat_id, s]));
    const targetSeat = seatById[ctx.targetSeatId];
    const targetProf = targetSeat?.profile || {};
    const nowTime = snap.timestamp.slice(11, 16);

    $("jwbModalSub").textContent =
      `基于因果时刻 ${snap.timestamp.replace("T", " ")} 至闭馆（22:30）C200 东区 108 座真实排期渲染 · 仅只读指引不代下单`;

    const slotText = ctx.suggestedSlot || ctx.availableWindow || `${nowTime}-22:30`;
    const availNote =
      ctx.availableWindow && ctx.availableWindow !== slotText
        ? `最长可连坐：${ctx.availableWindow}`
        : `当前时刻：${nowTime} 起可约`;
    $("jwbRecBanner").innerHTML = `
      <div class="jwb-rec-main">
        <div class="jwb-rec-seat mono">推荐座位：${escapeHtml(ctx.targetSeatId)}</div>
        <div class="jwb-rec-meta">
          ${escapeHtml(targetProf.sub_zone || "C200 东区")} · ${escapeHtml(targetProf.desk_type || "")} · ${escapeHtml(targetProf.window_proximity || "")}${targetProf.near_pillar ? " · 近柱" : " · 无柱遮挡"}
        </div>
      </div>
      <div class="jwb-rec-slot-box">
        <span class="jwb-rec-slot-label">建议预约时段</span>
        <strong class="jwb-rec-slot-val mono">${escapeHtml(slotText)}</strong>
        <span class="jwb-rec-slot-label mono">${escapeHtml(availNote)}</span>
      </div>`;

    const availCache = {};
    for (const s of snap.seats) {
      availCache[s.seat_id] = computeJwbSeatAvailability(s, snap.timestamp);
    }

    // Camera-up (North-up) layout matching C200 East Zone real floorplan & camera view:
    // Bottom -> Top = South (camera/entrance) -> North
    // Left = 7 horizontal double-sided 6-seat wooden tables (T1..T7, 025..108)
    // Center = vertical central aisle
    // Right = 6 east-window 2x2 wooden cubicle clusters (C1..C6, 001..024) + vertical east-window wall
    const longTableSpecs = [
      { idx: 0, y: 16 },  // T1: 025..036 (North)
      { idx: 1, y: 100 }, // T2: 037..048
      { idx: 2, y: 177 }, // T3: 049..060
      { idx: 3, y: 270 }, // T4: 061..072
      { idx: 4, y: 350 }, // T5: 073..084
      { idx: 5, y: 442 }, // T6: 085..096
      { idx: 6, y: 523 }, // T7: 097..108 (South / camera near)
    ];
    const cubicleSpecs = [
      { idx: 0, y: 24 },  // C1: 001..004 (North)
      { idx: 1, y: 114 }, // C2: 005..008
      { idx: 2, y: 248 }, // C3: 009..012
      { idx: 3, y: 338 }, // C4: 013..016
      { idx: 4, y: 434 }, // C5: 017..020
      { idx: 5, y: 523 }, // C6: 021..024 (South / camera near)
    ];
    const westPillarYs = [92.5, 344.5, 517];
    const eastPillarYs = [103.5, 327.5, 513];
    const woodToneIds = ["jwbWoodA", "jwbWoodB", "jwbWoodC", "jwbWoodD"];
    const tileW = 36;
    const deskHalfH = 16;
    const deskH = deskHalfH * 2; // 32
    const seatR = 10;
    const longX0 = 28;
    const cubX0 = 308;

    const statusFill = (st) => {
      if (st === "free") return "#43a829";
      if (st === "partial") return "url(#jwbHalfSplit)";
      return "#fac728";
    };

    const deskSvgParts = [];
    const seatNodes = [];

    const addWoodTable = (x0, unitY, cols, seed, isCubicle) => {
      const deskY = unitY + 18.5;
      const totalW = cols * tileW;
      // Subtle ambient grounding shadow under desk block
      deskSvgParts.push(
        `<rect x="${x0 + 1}" y="${deskY + 1.5}" width="${totalW}" height="${deskH}" rx="1.5" fill="rgba(55,38,20,0.12)" />`
      );
      for (let c = 0; c < cols; c++) {
        const tx = x0 + c * tileW;
        const topTone = woodToneIds[(seed * 3 + c) % woodToneIds.length];
        const botTone = woodToneIds[(seed * 5 + c + 1) % woodToneIds.length];
        // North & South oak plank tiles
        deskSvgParts.push(
          `<rect x="${tx}" y="${deskY}" width="${tileW}" height="${deskHalfH}" fill="url(#${topTone})" />`,
          `<rect x="${tx}" y="${deskY + deskHalfH}" width="${tileW}" height="${deskHalfH}" fill="url(#${botTone})" />`,
          `<rect x="${tx}" y="${deskY}" width="${tileW}" height="${deskH}" fill="url(#jwbWoodGrainH)" />`
        );
        if (c > 0) {
          deskSvgParts.push(
            `<line x1="${tx}" y1="${deskY}" x2="${tx}" y2="${deskY + deskH}" stroke="#7b5a39" stroke-width="0.9" stroke-opacity="0.72" />`
          );
        }
      }
      // Center horizontal seam (thicker high partition for east-window cubicles)
      deskSvgParts.push(
        `<line x1="${x0}" y1="${deskY + deskHalfH}" x2="${x0 + totalW}" y2="${deskY + deskHalfH}" stroke="${isCubicle ? "#6e4e2f" : "#876542"}" stroke-width="${isCubicle ? "1.6" : "0.9"}" stroke-opacity="${isCubicle ? "0.78" : "0.58"}" />`,
        `<rect x="${x0}" y="${deskY}" width="${totalW}" height="${deskH}" fill="none" stroke="#8f6c48" stroke-width="0.95" />`
      );
    };

    const collectSeat = (num, cx, cy, side, deskMidY) => {
      const numStr = String(num).padStart(3, "0");
      const sid = `LC2-E-${numStr}`;
      const av = availCache[sid] || { status: "free", label: "" };
      seatNodes.push({ sid, numStr, cx, cy, side, deskMidY, av });
    };

    for (const tb of longTableSpecs) {
      addWoodTable(longX0, tb.y, 6, tb.idx + 1, false);
      const base = 25 + tb.idx * 12;
      const deskY = tb.y + 18.5;
      const deskMidY = deskY + deskHalfH;
      const northCy = deskY - 8.5;          // kisses top desk edge
      const southCy = deskY + deskH + 8.5;  // kisses bottom desk edge
      for (let c = 0; c < 6; c++) {
        const cx = longX0 + c * tileW + tileW / 2;
        collectSeat(base + 5 - c, cx, northCy, "north", deskMidY); // North row: right->left
        collectSeat(base + 6 + c, cx, southCy, "south", deskMidY); // South row: left->right
      }
    }

    for (const cb of cubicleSpecs) {
      addWoodTable(cubX0, cb.y, 2, cb.idx + 11, true);
      const base = cb.idx * 4 + 1;
      const deskY = cb.y + 18.5;
      const deskMidY = deskY + deskHalfH;
      const northCy = deskY - 8.5;
      const southCy = deskY + deskH + 8.5;
      const aisleCx = cubX0 + tileW / 2;
      const winCx = cubX0 + tileW + tileW / 2;
      // Left(even, aisle), Right(odd, east window)
      collectSeat(base + 1, aisleCx, northCy, "north", deskMidY);
      collectSeat(base, winCx, northCy, "north", deskMidY);
      collectSeat(base + 3, aisleCx, southCy, "south", deskMidY);
      collectSeat(base + 2, winCx, southCy, "south", deskMidY);
    }

    const isDarkMap = getActiveTheme() === "dark";
    const hoverRingStroke = isDarkMap ? "#f8fafc" : "#1e293b";
    const renderSeatGroup = (node, isRec, isSel) => {
      const fill = statusFill(node.av.status);
      const tip = `${node.sid} | ${node.av.label}`;
      const extraRings = isRec
        ? `<circle cx="${node.cx}" cy="${node.cy}" r="${seatR + 2.2}" fill="none" stroke="#9e1b32" stroke-width="2.2" class="jwb-svg-pulse" />
           <circle cx="${node.cx}" cy="${node.cy}" r="${seatR + 1.8}" fill="none" stroke="#ffffff" stroke-width="2.8" />
           <circle cx="${node.cx}" cy="${node.cy}" r="${seatR + 3.6}" fill="none" stroke="#9e1b32" stroke-width="2.4" />`
        : isSel
          ? `<circle cx="${node.cx}" cy="${node.cy}" r="${seatR + 1.5}" fill="none" stroke="#ffffff" stroke-width="2.4" />
             <circle cx="${node.cx}" cy="${node.cy}" r="${seatR + 3.1}" fill="none" stroke="#1d4ed8" stroke-width="2" />`
          : "";
      return `
        <g class="jwb-svg-seat${isRec ? " is-recommended" : ""}${isSel ? " is-selected" : ""}" role="button" tabindex="0" data-jwb-seat="${escapeHtml(node.sid)}" aria-label="${escapeHtml(tip)}">
          <title>${escapeHtml(tip)}</title>
          <circle cx="${node.cx}" cy="${node.cy}" r="${seatR + 4}" fill="transparent" />
          ${extraRings}
          <circle class="jwb-seat-disc" cx="${node.cx}" cy="${node.cy}" r="${seatR}" fill="${fill}" />
          <circle class="jwb-seat-hover-ring" cx="${node.cx}" cy="${node.cy}" r="${seatR + 1.4}" fill="none" stroke="${hoverRingStroke}" stroke-width="1.5" />
        </g>`;
    };

    // Anchor callout pills cleanly inside the wooden desk band so zero neighboring seats are obscured
    const pillWidthFor = (labelText) => Math.max(40, labelText.length * 6.8 + 12);
    const renderDeskCallout = (node, labelText, bgColor, pillX) => {
      const pillW = pillWidthFor(labelText);
      const pillH = 18;
      const px = Math.min(Math.max(pillX, 6), 382 - pillW);
      const pointerX = Math.min(Math.max(node.cx, px + 7), px + pillW - 7);
      const py = node.deskMidY - pillH / 2;
      const tri =
        node.side === "north"
          ? `${pointerX - 4},${py} ${pointerX + 4},${py} ${node.cx},${py - 5.5}`
          : `${pointerX - 4},${py + pillH} ${pointerX + 4},${py + pillH} ${node.cx},${py + pillH + 5.5}`;
      return `
        <g pointer-events="none">
          <polygon points="${tri}" fill="${bgColor}" />
          <rect x="${px}" y="${py}" width="${pillW}" height="${pillH}" rx="9" fill="${bgColor}" stroke="#ffffff" stroke-width="1.2" />
          <text x="${px + pillW / 2}" y="${py + 12.2}" text-anchor="middle" fill="#ffffff" font-size="9.5" font-weight="800" font-family="ui-monospace, SFMono-Regular, Menlo, monospace">${escapeHtml(labelText)}</text>
        </g>`;
    };

    const normalSeatHtml = [];
    let recNode = null;
    let selNode = null;
    for (const node of seatNodes) {
      if (node.sid === ctx.targetSeatId) {
        recNode = node;
      } else if (node.sid === ctx.selectedSeatId) {
        selNode = node;
      } else {
        normalSeatHtml.push(renderSeatGroup(node, false, false));
      }
    }

    const pillarSvg = [
      ...westPillarYs.map(
        (py) => `<circle cx="15" cy="${py}" r="6" fill="#4b5058" stroke="#2c3036" stroke-width="1.1" />`
      ),
      ...eastPillarYs.map(
        (py) => `<circle cx="386" cy="${py}" r="6" fill="#4b5058" stroke="#2c3036" stroke-width="1.1" />`
      ),
    ].join("");

    // Render target & selected seats on topmost layer so callouts/rings are never occluded
    const overlayHtml = [];
    if (selNode) {
      overlayHtml.push(renderSeatGroup(selNode, false, true));
    }
    if (recNode) {
      overlayHtml.push(renderSeatGroup(recNode, true, false));
    }
    if (recNode && selNode) {
      const recLabel = `★ ${recNode.numStr}`;
      const selLabel = selNode.numStr;
      const recW = pillWidthFor(recLabel);
      const selW = pillWidthFor(selLabel);
      let recPx = Math.min(Math.max(recNode.cx - recW / 2, 6), 382 - recW);
      let selPx = Math.min(Math.max(selNode.cx - selW / 2, 6), 382 - selW);
      const sameDesk = Math.abs(recNode.deskMidY - selNode.deskMidY) < 4;
      const gap = 4;
      if (sameDesk && selPx < recPx + recW + gap && recPx < selPx + selW + gap) {
        // Displace horizontally along the desk band without overlapping any seat disc
        const selOnLeft = selNode.cx < recNode.cx || (selNode.cx === recNode.cx && recPx > 280);
        if (selOnLeft) {
          const trySel = recPx - selW - gap;
          if (trySel >= 6) {
            selPx = trySel;
          } else {
            selPx = 6;
            recPx = Math.min(382 - recW, selPx + selW + gap);
          }
        } else {
          const trySel = recPx + recW + gap;
          if (trySel + selW <= 382) {
            selPx = trySel;
          } else {
            selPx = 382 - selW;
            recPx = Math.max(6, selPx - recW - gap);
          }
        }
      }
      overlayHtml.push(renderDeskCallout(selNode, selLabel, "#1d4ed8", selPx));
      overlayHtml.push(renderDeskCallout(recNode, recLabel, "#9e1b32", recPx));
    } else if (selNode) {
      const selW = pillWidthFor(selNode.numStr);
      overlayHtml.push(renderDeskCallout(selNode, selNode.numStr, "#1d4ed8", selNode.cx - selW / 2));
    } else if (recNode) {
      const recLabel = `★ ${recNode.numStr}`;
      const recW = pillWidthFor(recLabel);
      overlayHtml.push(renderDeskCallout(recNode, recLabel, "#9e1b32", recNode.cx - recW / 2));
    }

    const renderVerticalChars = (chars, x, startY, stepY, fill, fontSize, fontWeight) =>
      `<text x="${x}" y="${startY}" text-anchor="middle" fill="${fill}" font-size="${fontSize}" font-weight="${fontWeight}" font-family="system-ui, -apple-system, sans-serif">${chars
        .map((ch, i) => `<tspan x="${x}"${i === 0 ? "" : ` dy="${stepY}"`}>${ch}</tspan>`)
        .join("")}</text>`;

    const board = $("jwbMapBoard");
    const floorBg = isDarkMap ? "#111827" : "#eff0f2";
    const floorDotA = isDarkMap ? "#1e293b" : "#d8dbe0";
    const floorDotB = isDarkMap ? "#253247" : "#e1e3e8";
    const floorDotLight = isDarkMap ? "#334155" : "#ffffff";
    const aisleTextCol = isDarkMap ? "#94a3b8" : "#9aa0aa";
    const cueTextCol = isDarkMap ? "#cbd5e1" : "#7c828d";
    const wallFill = isDarkMap ? "#334155" : "#aeb2b8";
    const wallStroke = isDarkMap ? "#64748b" : "#4d5259";
    const wallTextCol = isDarkMap ? "#e2e8f0" : "#2e3238";
    const focusedSid = document.activeElement?.closest?.("#jwbMapBoard [data-jwb-seat]")?.getAttribute("data-jwb-seat");
    board.innerHTML = `
      <svg class="jwb-map-svg" width="422" height="622" viewBox="0 0 422 622" preserveAspectRatio="xMidYMid meet" xmlns="http://www.w3.org/2000/svg" role="group" aria-label="主馆 C200 东区 108 座实时选座平面图">
        <defs>
          <pattern id="jwbFloorGrain" width="24" height="24" patternUnits="userSpaceOnUse">
            <rect width="24" height="24" fill="${floorBg}" />
            <circle cx="3" cy="5" r="0.8" fill="${floorDotA}" />
            <circle cx="15" cy="3" r="0.7" fill="${floorDotB}" />
            <circle cx="9" cy="13" r="0.85" fill="${floorDotA}" />
            <circle cx="21" cy="11" r="0.7" fill="${floorDotB}" />
            <circle cx="4" cy="20" r="0.75" fill="${floorDotA}" />
            <circle cx="17" cy="21" r="0.85" fill="${floorDotB}" />
            <circle cx="12" cy="7" r="0.6" fill="${floorDotLight}" fill-opacity="${isDarkMap ? "0.45" : "0.7"}" />
            <circle cx="20" cy="18" r="0.65" fill="${floorDotLight}" fill-opacity="${isDarkMap ? "0.4" : "0.65"}" />
          </pattern>
          <linearGradient id="jwbWoodA" x1="0" y1="0" x2="0" y2="1">
            <stop offset="0%" stop-color="#c39c72" />
            <stop offset="30%" stop-color="#d2ae87" />
            <stop offset="68%" stop-color="#c9a176" />
            <stop offset="100%" stop-color="#bd9468" />
          </linearGradient>
          <linearGradient id="jwbWoodB" x1="0" y1="0" x2="0" y2="1">
            <stop offset="0%" stop-color="#cba47b" />
            <stop offset="40%" stop-color="#d8b791" />
            <stop offset="78%" stop-color="#cda67c" />
            <stop offset="100%" stop-color="#c1986d" />
          </linearGradient>
          <linearGradient id="jwbWoodC" x1="0" y1="0" x2="0" y2="1">
            <stop offset="0%" stop-color="#be956a" />
            <stop offset="35%" stop-color="#cca57b" />
            <stop offset="72%" stop-color="#c39b70" />
            <stop offset="100%" stop-color="#b78d61" />
          </linearGradient>
          <linearGradient id="jwbWoodD" x1="0" y1="0" x2="0" y2="1">
            <stop offset="0%" stop-color="#d0ab83" />
            <stop offset="45%" stop-color="#dcbe9b" />
            <stop offset="80%" stop-color="#cfb08b" />
            <stop offset="100%" stop-color="#c49d73" />
          </linearGradient>
          <pattern id="jwbWoodGrainH" width="36" height="12" patternUnits="userSpaceOnUse">
            <line x1="0" y1="2" x2="36" y2="2" stroke="#7d562d" stroke-opacity="0.14" stroke-width="0.7" />
            <line x1="0" y1="5" x2="36" y2="5" stroke="#fff6e6" stroke-opacity="0.2" stroke-width="0.6" />
            <line x1="0" y1="7.5" x2="36" y2="7.5" stroke="#6f4a24" stroke-opacity="0.12" stroke-width="0.6" />
            <line x1="0" y1="10.5" x2="36" y2="10.5" stroke="#855d34" stroke-opacity="0.15" stroke-width="0.8" />
          </pattern>
          <linearGradient id="jwbHalfSplit" x1="0" y1="0" x2="1" y2="0">
            <stop offset="50%" stop-color="#43a829" />
            <stop offset="50%" stop-color="#fac728" />
          </linearGradient>
        </defs>

        <!-- Textured Floor (extended horizontally so letterboxed heights remain seamless) -->
        <rect x="-240" y="0" width="902" height="622" fill="url(#jwbFloorGrain)" />

        <!-- Subtle Spatial Orientation Cues -->
        ${renderVerticalChars(["中", "央", "主", "过", "道"], 276, 276, 15, aisleTextCol, 10.5, 600)}
        <text x="276" y="611" text-anchor="middle" fill="${cueTextCol}" font-size="10" font-weight="600" font-family="system-ui, -apple-system, sans-serif">↑ 摄像头视角 · 南入口</text>

        <!-- Right East-Window Architectural Wall Bar -->
        <rect x="386" y="16" width="16" height="578" rx="1.5" fill="${wallFill}" stroke="${wallStroke}" stroke-width="1.35" />
        ${renderVerticalChars(["东", "侧", "落", "地", "窗"], 394, 194, 13, wallTextCol, 9.5, 700)}

        <!-- Structural Pillars -->
        <g aria-hidden="true">${pillarSvg}</g>

        <!-- Wooden Desks -->
        <g aria-hidden="true">${deskSvgParts.join("")}</g>

        <!-- Seat Circles -->
        <g>${normalSeatHtml.join("")}</g>

        <!-- Highlighted Target & Selected Seat Overlay -->
        <g>${overlayHtml.join("")}</g>
      </svg>`;

    if (focusedSid) {
      const escapedSid = typeof CSS !== "undefined" && CSS.escape ? CSS.escape(focusedSid) : focusedSid.replace(/"/g, '\\"');
      board.querySelector(`[data-jwb-seat="${escapedSid}"]`)?.focus({ preventScroll: true });
    }

    // Bottom inspector for selected seat
    const selSid = ctx.selectedSeatId || ctx.targetSeatId;
    const selSeat = seatById[selSid];
    const selAv = availCache[selSid];
    if (selSeat && selAv) {
      const freePills = selAv.freeIntervals.length
        ? selAv.freeIntervals
            .map(([s, e]) => `<span class="jwb-slot-pill is-free">可约 ${fmtHhmmFromMs(s)}~${fmtHhmmFromMs(e)}</span>`)
            .join("")
        : `<span class="jwb-slot-pill is-booked">今日剩余时段已满</span>`;
      const bookedPills = selAv.bookedIntervals
        .map(([s, e]) => `<span class="jwb-slot-pill is-booked">已约 ${fmtHhmmFromMs(s)}~${fmtHhmmFromMs(e)}</span>`)
        .join("");
      const isRecSeat = selSid === ctx.targetSeatId;
      $("jwbSeatInspector").innerHTML = `
        <div class="jwb-inspector-head">
          <strong class="mono">${escapeHtml(selSid)}${isRecSeat ? "（本次推荐目标座）" : ""} · ${escapeHtml(selSeat.profile?.desk_type || "")}</strong>
          <span class="jwb-status-badge state-${escapeHtml(selAv.status)}">${escapeHtml(selAv.label)}</span>
        </div>
        <div class="jwb-slots-pills">${freePills}${bookedPills}</div>`;
    } else {
      $("jwbSeatInspector").innerHTML = "";
    }
  }

  // ==================== Seat Detail Modal ====================
  function closeSeatModal() {
    state.modalOpen = false;
    state.modalReqSeq++;
    $("seatModal").classList.add("hidden");
    syncModalScrollLock();
    if (state.highlightedSeat !== null) {
      state.highlightedSeat = null;
      drawCameraOverlay();
      renderFloorplan();
    }
  }

  async function openSeatModal(seatId) {
    state.highlightedSeat = seatId;
    state.modalOpen = true;
    notifyTour("seat_modal_open", { seatId });
    const reqSeq = ++state.modalReqSeq;
    drawCameraOverlay();
    renderFloorplan();

    try {
      const detail = await apiJson(`/api/seats/${encodeURIComponent(seatId)}?window_min=240`);
      if (reqSeq !== state.modalReqSeq || !state.modalOpen) return;
      if (detail.error || !detail.profile) {
        $("modalSeatTitle").textContent = seatId;
        $("modalSeatSub").textContent = "查询受限";
        $("modalBody").innerHTML = `<div class="panel-meta">${escapeHtml(detail.error || "暂无座位详情")}</div>`;
        $("seatModal").classList.remove("hidden");
        syncModalScrollLock();
        return;
      }
      const p = detail.profile;
      const rt = detail.realtime_state;
      $("modalSeatTitle").textContent = seatId;
      $("modalSeatSub").textContent = `${p.sub_zone} · ${p.desk_type} · ${COVERAGE_DESC[p.vision_coverage] || p.vision_coverage}`;

      const slotsHtml = rt.booked_slots.length
        ? rt.booked_slots
            .map((sl) => {
              const uTag = sl.user_hash ? ` · ${escapeHtml(sl.user_hash)}` : "";
              return `<div class="kv-item"><span class="mono">${escapeHtml(sl.reservation_token)}${uTag}</span><strong class="mono">${escapeHtml(fmtTime(sl.start))} ~ ${escapeHtml(fmtTime(sl.end))}</strong></div>`;
            })
            .join("")
        : `<div class="panel-meta">当前因果时刻下，今日后续暂无已约时段</div>`;

      const allHist = detail.recent_history || [];
      const startIdx = Math.max(0, allHist.length - 8);
      const histRows = [];
      for (let i = allHist.length - 1; i >= startIdx; i--) {
        const h = allHist[i];
        const prev = i > 0 ? allHist[i - 1] : null;
        const currUser = h.user_hash || null;
        const prevUser = prev ? (prev.user_hash || null) : null;

        const userChanged = Boolean(prev && currUser !== prevUser);
        const bookingChanged = Boolean(prev && h.booking_status !== prev.booking_status);
        const currVis = h.vision_state ?? null;
        const prevVis = prev ? (prev.vision_state ?? null) : null;
        const visionChanged = Boolean(prev && currVis !== prevVis);
        const anomCode = Number(h.anomaly_code ?? 0);
        const prevAnom = prev ? Number(prev.anomaly_code ?? 0) : 0;
        const anomalyChanged = Boolean(prev && anomCode !== prevAnom);
        const anyChanged = userChanged || bookingChanged || visionChanged || anomalyChanged;

        let userHtml = "";
        if (userChanged) {
          const fromU = prevUser || "无预约";
          const toU = currUser || "无预约";
          const tokHint = h.reservation_token ? ` (${h.reservation_token})` : "";
          const label = !prevUser
            ? `新约 ${currUser}`
            : !currUser
            ? `释放 ${prevUser}→无`
            : `换人 ${prevUser}→${currUser}`;
          userHtml = `<span class="hist-user is-changed" title="预约者变更：${escapeHtml(fromU)} → ${escapeHtml(toU)}${escapeHtml(tokHint)}">${escapeHtml(label)}</span>`;
        } else if (!prev && currUser) {
          userHtml = `<span class="hist-user" title="初始帧预约者">${escapeHtml(currUser)}</span>`;
        }

        const bkText = bookingChanged
          ? `${fmtBooking(prev.booking_status)}→${fmtBooking(h.booking_status)}`
          : fmtBooking(h.booking_status);
        const bkCls = bookingChanged ? "hist-tag is-changed-booking" : "hist-tag";

        const visText = visionChanged
          ? `视觉:${fmtVision(prev.vision_state)}→${fmtVision(h.vision_state)}`
          : `视觉:${fmtVision(h.vision_state)}`;
        const visCls = visionChanged ? "hist-tag is-changed-vision" : "hist-tag";

        const anomText = anomalyChanged
          ? `${fmtAnomaly(prevAnom)}→${fmtAnomaly(anomCode)}`
          : fmtAnomaly(anomCode);
        const anomCls = anomalyChanged
          ? anomCode === 0
            ? "hist-tag is-changed-anomaly-clear"
            : "hist-tag is-changed-anomaly"
          : anomCode !== 0
          ? "hist-tag is-active-anomaly"
          : "hist-tag";

        histRows.push(
          `<div class="hist-row${anyChanged ? " has-change" : ""} mono">
            <span class="hist-time">#${escapeHtml(String(h.frame_index).padStart(3, "0"))} ${escapeHtml(fmtTime(h.timestamp))}</span>
            ${userHtml}
            <span class="hist-tags">
              <span class="${bkCls}">${escapeHtml(bkText)}</span>
              <span class="${visCls}">${escapeHtml(visText)}</span>
              <span class="${anomCls}">${escapeHtml(anomText)}</span>
            </span>
          </div>`
        );
      }
      const histHtml = histRows.join("");

      const curUserText = rt.user_hash
        ? `${escapeHtml(rt.user_hash)}（${escapeHtml(rt.reservation_token || "-")}）`
        : "当前无预约";
      const sinceText = rt.booking_status_since ? ` · 自 ${escapeHtml(fmtTime(rt.booking_status_since))}` : "";
      const visionText =
        rt.vision_state !== null && rt.vision_state !== undefined
          ? `${escapeHtml(fmtVision(rt.vision_state))} (conf ${(Number(rt.vision_confidence || 0) * 100).toFixed(0)}%)`
          : `未入镜（${escapeHtml(p.vision_coverage)}）`;

      $("modalBody").innerHTML = `
        <div class="detail-kv">
          <div class="kv-item"><span>当前预约态</span><strong class="mono">${escapeHtml(fmtBooking(rt.booking_status))} (${escapeHtml(rt.booking_status)})${sinceText}</strong></div>
          <div class="kv-item"><span>当前预约者（不可逆脱敏）</span><strong class="mono">${curUserText}</strong></div>
          <div class="kv-item"><span>防抖后视觉态 / 异常态</span><strong class="mono">${visionText} · ${escapeHtml(fmtAnomaly(rt.anomaly_code))}</strong></div>
          <div class="kv-item"><span>环境与供电</span><strong>${escapeHtml(p.window_proximity)} · ${p.near_pillar ? "紧邻立柱" : "无柱"} · ${p.is_aisle ? "临过道" : "内侧"} · ${p.has_power ? "有插座" : "无插座"}</strong></div>
        </div>
        <div>
          <strong style="font-size:13px">当日可见预约排期（booked_slots · 严格无未来泄露）</strong>
          <div class="detail-kv" style="margin-top:6px">${slotsHtml}</div>
        </div>
        <div>
          <strong style="font-size:13px">近期状态轨迹（最多最近 8 帧）</strong>
          <div style="margin-top:6px">${histHtml || '<span class="panel-meta">暂无轨迹</span>'}</div>
        </div>
      `;
      $("seatModal").classList.remove("hidden");
      syncModalScrollLock();
    } catch (err) {
      console.error("openSeatModal failed:", err);
      if (reqSeq === state.modalReqSeq) closeSeatModal();
    }
  }

  // ==================== SSE Agent Chat ====================
  function chatFormEls(role) {
    const form = $(role === "reader" ? "readerChatForm" : "librarianChatForm");
    if (!form) return null;
    return {
      form,
      input: form.querySelector('input[type="text"]'),
      btn: form.querySelector('button[type="submit"]'),
    };
  }

  // Embedded-LLM composer: while a reply streams the button is a pause control;
  // typing a new message flips it back to send so it can interrupt and resend.
  function updateChatComposer(role) {
    const els = chatFormEls(role);
    if (!els || !els.btn || !els.input) return;
    const pauseMode = Boolean(state.streaming[role]) && !els.input.value.trim();
    els.btn.textContent = pauseMode ? "⏸ 暂停" : "发送";
    els.btn.setAttribute("aria-label", pauseMode ? "暂停当前回答" : "发送消息");
  }

  async function sendAgentMessage(role, text) {
    if (!text.trim()) return;
    // Interrupt-and-resend keeps one conversation context: the interrupted turn's
    // question and partial answer stay in history before the next request is sent.
    if (state.streaming[role]) {
      const prev = state.chatTurn[role];
      if (prev && prev.text.trim()) {
        state.chatHistory[role].push({ role: "user", content: prev.text });
        if (prev.fullAnswer) {
          state.chatHistory[role].push({ role: "assistant", content: prev.fullAnswer });
        }
        if (prev.traceEl) {
          if (!prev.answerStarted && prev.ansEl) prev.ansEl.textContent = "";
          prev.traceEl.insertAdjacentHTML(
            "beforeend",
            `<div class="trace-step"><span class="trace-badge tb-fb">PAUSED</span><span>已被新消息打断，上下文已保留</span></div>`
          );
        }
      }
      state.chatAbort[role]?.abort();
    }
    const seq = ++state.chatSeq[role];
    const controller = new AbortController();
    state.chatAbort[role] = controller;
    state.chatTurn[role] = { text, fullAnswer: "" };
    state.streaming[role] = true;
    updateChatComposer(role);

    const feed = $(role === "reader" ? "readerChatFeed" : "librarianChatFeed");
    const userEl = document.createElement("div");
    userEl.className = "msg-user";
    userEl.textContent = text;
    feed.appendChild(userEl);

    const agentEl = document.createElement("div");
    agentEl.className = "msg-agent";
    const traceEl = document.createElement("div");
    traceEl.className = "trace-box";
    const cardsEl = document.createElement("div");
    const reportEl = document.createElement("div");
    const ansEl = document.createElement("div");
    ansEl.className = "agent-answer";
    ansEl.textContent = "正在规划并调用工具...";
    agentEl.append(traceEl, cardsEl, reportEl, ansEl);
    feed.appendChild(agentEl);
    feed.scrollTop = feed.scrollHeight;
    const turn = state.chatTurn[role];
    if (turn) {
      turn.traceEl = traceEl;
      turn.ansEl = ansEl;
      turn.answerStarted = false;
    }

    let fullAnswer = "";
    let answerStarted = false;
    let turnFailed = false;
    let turnAborted = false;
    let gotDoneEvt = false;
    let hasCards = false;
    let hasReportTicket = false;
    let dispatchedReport = false;
    notifyTour("agent_chat_start", { role, text });
    try {
      const res = await fetch(`/api/agent/${role}/chat/stream`, {
        method: "POST",
        signal: controller.signal,
        headers: {
          "Content-Type": "application/json",
          "X-Device-Id": DEVICE_ID,
        },
        body: JSON.stringify({
          message: text,
          history: state.chatHistory[role].slice(-6).map((m) => ({
            role: m.role,
            content: String(m.content || "").slice(0, 800),
          })),
        }),
      });
      if (!res.ok || !res.body) {
        let detail = "";
        try {
          const errBody = await res.json();
          if (typeof errBody?.detail === "string") {
            detail = errBody.detail;
          }
        } catch {
          // Ignore non-JSON error body
        }
        throw new Error(detail ? detail : `HTTP ${res.status}`);
      }

      const reader = res.body.getReader();
      const decoder = new TextDecoder("utf-8");
      let buf = "";

      const handleChunk = (chunk) => {
        if (state.chatSeq[role] !== seq) return;
        const dataLines = [];
        for (const rawLine of chunk.split(/\r?\n/)) {
          const trimmed = rawLine.trim();
          if (trimmed.startsWith("data:")) {
            dataLines.push(trimmed.slice(5).trim());
          }
        }
        if (!dataLines.length) return;
        let evt;
        try {
          evt = JSON.parse(dataLines.join("\n"));
        } catch {
          return;
        }
        const nearBottom = feed.scrollHeight - feed.scrollTop - feed.clientHeight <= 56;
        if (evt.type === "intent") {
          const toolsList = (evt.data.allowed_tools || []).join(", ");
          traceEl.insertAdjacentHTML(
            "beforeend",
            `<div class="trace-step"><span class="trace-badge tb-intent">INTENT</span><span>角色白名单 [${escapeHtml(toolsList)}] · 时刻 ${escapeHtml(fmtTime(evt.data.as_of))}</span></div>`
          );
        } else if (evt.type === "tool_call") {
          traceEl.insertAdjacentHTML(
            "beforeend",
            `<div class="trace-step"><span class="trace-badge tb-call">TOOL #${escapeHtml(evt.data.step)}</span><span class="mono">${escapeHtml(evt.data.name)}(${escapeHtml(JSON.stringify(evt.data.arguments))})</span></div>`
          );
        } else if (evt.type === "tool_result") {
          traceEl.insertAdjacentHTML(
            "beforeend",
            `<div class="trace-step"><span class="trace-badge tb-res">RESULT</span><span>${escapeHtml(evt.data.summary)}</span></div>`
          );
        } else if (evt.type === "fallback") {
          traceEl.insertAdjacentHTML(
            "beforeend",
            `<div class="trace-step"><span class="trace-badge tb-fb">FALLBACK</span><span>${escapeHtml(evt.data.reason)}</span></div>`
          );
        } else if (evt.type === "cards" && Array.isArray(evt.data.seats)) {
          const recSeats = evt.data.seats;
          if (recSeats.length > 0) hasCards = true;
          cardsEl.className = "seat-cards-row";
          cardsEl.innerHTML = recSeats
            .map(
              (r, idx) => `
              <div class="rec-card">
                <div class="rec-card-top">
                  <span class="rec-seat-id">${escapeHtml(r.seat_id)}</span>
                  <span class="rec-score">匹配 ${escapeHtml(r.score)}</span>
                </div>
                <div class="rec-slot-row">
                  <span>建议预约</span>
                  <strong>${escapeHtml(r.suggested_slot || r.available_window)}</strong>
                  ${
                    r.available_window && r.suggested_slot && r.available_window !== r.suggested_slot
                      ? `<span style="color:var(--emerald)">（可连坐 ${escapeHtml(r.available_window)}）</span>`
                      : ""
                  }
                </div>
                <div class="rec-tags">
                  ${(r.tags || []).map((t) => `<span class="rec-tag">${escapeHtml(t)}</span>`).join("")}
                </div>
                <div class="rec-foot">
                  <span class="mono">${escapeHtml(r.sub_zone || "C200 东区")}</span>
                  <button type="button" class="link-btn booking-cta" data-book-idx="${idx}">前往预约 · 选座图</button>
                </div>
              </div>`
            )
            .join("");
          cardsEl.querySelectorAll("button[data-book-idx]").forEach((b) => {
            b.addEventListener("click", () => {
              const rec = recSeats[Number(b.dataset.bookIdx)];
              if (rec) openBookingMapModal(rec);
            });
          });
        } else if (evt.type === "report_ticket" && evt.data) {
          const rep = evt.data;
          hasReportTicket = true;
          const dispatched = Boolean(rep.dispatched && rep.ticket);
          if (dispatched) dispatchedReport = true;
          const tk = rep.ticket || {};
          reportEl.className = "report-audit-wrap";
          if (dispatched) {
            const dedupTag = rep.deduplicated ? " · 已合并同类待处理工单" : "";
            reportEl.innerHTML = `
              <div class="report-audit-card is-approved">
                <div class="report-audit-head">
                  <strong>✅ 中台大模型审核通过 · 已派发馆员工单</strong>
                  <span class="mono">${escapeHtml(tk.ticket_id)}</span>
                </div>
                <div class="report-audit-body">
                  <div><b>位置与类型：</b>${escapeHtml(tk.seat_id)} · ${escapeHtml(tk.category_label || "异常反馈")}${escapeHtml(dedupTag)}</div>
                  <div><b>工单摘要：</b>${escapeHtml(tk.summary || "")}</div>
                  <div class="report-audit-reason">审核依据：${escapeHtml(rep.reason || "符合场馆异常处置条件")}</div>
                </div>
              </div>`;
            // Sync local device snapshot safely with reqSeq + playing guard
            const seqBefore = state.reqSeq;
            apiJson("/api/replay/state")
              .then((latest) => {
                if (state.playing || seqBefore !== state.reqSeq) return;
                state.snap = latest;
                renderAll();
              })
              .catch(() => {});
          } else {
            reportEl.innerHTML = `
              <div class="report-audit-card is-rejected">
                <div class="report-audit-head">
                  <strong>🛡️ 中台大模型审核未派发工单</strong>
                  <span class="mono">已拦截</span>
                </div>
                <div class="report-audit-body">
                  <div class="report-audit-reason">审核说明：${escapeHtml(rep.reason || "内容不属于需馆员介入的场馆/座位异常")}</div>
                </div>
              </div>`;
          }
        } else if (evt.type === "delta") {
          if (!answerStarted) {
            ansEl.innerHTML = "";
            answerStarted = true;
            if (turn) turn.answerStarted = true;
          }
          fullAnswer += evt.data.text || "";
          if (state.chatTurn[role]) state.chatTurn[role].fullAnswer = fullAnswer;
          ansEl.innerHTML = renderSafeMarkdown(fullAnswer);
        } else if (evt.type === "done") {
          gotDoneEvt = true;
          traceEl.insertAdjacentHTML(
            "beforeend",
            `<div class="trace-step"><span class="trace-badge tb-res">DONE</span><span>耗时 ${escapeHtml(evt.data.elapsed_ms)} ms · ${escapeHtml(evt.data.model || "")}${evt.data.used_fallback ? " (确定性兜底)" : ""}</span></div>`
          );
        }
        if (nearBottom) {
          feed.scrollTop = feed.scrollHeight;
        }
      };

      while (true) {
        const { done, value } = await reader.read();
        if (done) break;
        buf += decoder.decode(value, { stream: true });
        const parts = buf.split(/\r?\n\r?\n/);
        buf = parts.pop() || "";
        for (const chunk of parts) handleChunk(chunk);
      }
      if (buf.trim()) handleChunk(buf);
    } catch (err) {
      if (err && (err.name === "AbortError" || controller.signal.aborted)) {
        turnAborted = true;
        if (state.chatSeq[role] === seq) {
          if (!answerStarted) ansEl.textContent = "";
          traceEl.insertAdjacentHTML(
            "beforeend",
            `<div class="trace-step"><span class="trace-badge tb-fb">PAUSED</span><span>已暂停本轮生成，可继续输入新需求</span></div>`
          );
        }
      } else {
        turnFailed = true;
        ansEl.textContent = `请求失败：${err.message}`;
      }
    } finally {
      // Only the latest turn owns streaming state and history; an interrupted turn
      // was already committed by the newer sendAgentMessage call.
      if (state.chatSeq[role] === seq) {
        state.streaming[role] = false;
        state.chatAbort[role] = null;
        state.chatTurn[role] = null;
        if (!turnFailed) {
          state.chatHistory[role].push({ role: "user", content: text });
          if (fullAnswer) state.chatHistory[role].push({ role: "assistant", content: fullAnswer });
        }
        updateChatComposer(role);
        notifyTour("agent_chat_done", {
          role,
          text,
          hasCards,
          hasReportTicket,
          dispatchedReport,
          aborted: turnAborted,
          failed: turnFailed,
          gotDoneEvt,
          completed: !turnAborted && !turnFailed && (gotDoneEvt || Boolean(fullAnswer.trim())),
        });
      }
    }
  }

  // ==================== Playback Controls ====================
  function updatePlayButtonLabel() {
    const btn = $("btnPlay");
    if (!btn) return;
    if (state.playing) {
      btn.textContent = "⏸ 暂停";
      btn.title = "暂停播放（再次点击从当前帧继续播放）";
      return;
    }
    btn.textContent = "▶ 播放全天";
    const atEnd = Boolean(state.snap && state.snap.pos >= state.snap.total_frames - 1);
    btn.title = atEnd
      ? "当前已到最后一帧，点击从开头重新播放全天"
      : state.snap && state.snap.pos > 0
      ? "从当前位置继续播放全天"
      : "从开头播放全天实景因果回放";
  }

  function stopPlay() {
    const wasPlaying = state.playing;
    state.playing = false;
    state.playLoopId = (state.playLoopId || 0) + 1;
    if (state.playTimer) {
      clearTimeout(state.playTimer);
      state.playTimer = null;
    }
    updatePlayButtonLabel();
    if (wasPlaying) {
      notifyTour("playback_state", { playing: false, kpi: extractKpiSnapshot(state.snap) });
    }
  }

  function startPlay() {
    if (!state.snap || state.playing) return;
    const wasAtEnd = state.snap.pos >= state.snap.total_frames - 1;
    if (state.playTimer) {
      clearTimeout(state.playTimer);
      state.playTimer = null;
    }
    state.playing = true;
    state.playLoopId = (state.playLoopId || 0) + 1;
    const loopId = state.playLoopId;
    updatePlayButtonLabel();
    notifyTour("playback_state", { playing: true, kpi: extractKpiSnapshot(state.snap) });

    if (wasAtEnd) {
      const beforeKpi = extractKpiSnapshot(state.snap);
      const seq = ++state.reqSeq;
      enqueueReplayMutation(async () => {
        if (!state.playing || loopId !== state.playLoopId) return;
        try {
          const snap = await apiJson("/api/replay/jump", {
            method: "POST",
            body: JSON.stringify({ pos: 0 }),
          });
          if (!state.playing || loopId !== state.playLoopId) return;
          if (seq === state.reqSeq) {
            state.snap = snap;
            renderAll();
            notifyTour("frame_change", { before: beforeKpi, after: extractKpiSnapshot(snap), source: "play" });
            if (state.modalOpen && state.highlightedSeat) {
              openSeatModal(state.highlightedSeat);
            }
          }
          if (state.snap && state.snap.pos >= state.snap.total_frames - 1) {
            stopPlay();
            return;
          }
          const ms = Number($("speedSelect").value) || 600;
          state.playTimer = setTimeout(() => scheduleNextTick(loopId), ms);
        } catch (err) {
          console.error("Playback restart failed:", err);
          if (loopId === state.playLoopId) stopPlay();
        }
      });
      return;
    }

    scheduleNextTick(loopId);
  }

  function scheduleNextTick(loopId) {
    if (!state.playing || !state.snap || loopId !== state.playLoopId) return;
    if (state.playTimer) {
      clearTimeout(state.playTimer);
      state.playTimer = null;
    }
    if (state.snap.pos >= state.snap.total_frames - 1) {
      stopPlay();
      return;
    }
    const beforeKpi = extractKpiSnapshot(state.snap);
    const seq = ++state.reqSeq;
    enqueueReplayMutation(async () => {
      if (!state.playing || loopId !== state.playLoopId) return;
      try {
        const snap = await apiJson("/api/replay/step", {
          method: "POST",
          body: JSON.stringify({ delta: 1 }),
        });
        if (!state.playing || loopId !== state.playLoopId) return;
        if (seq === state.reqSeq) {
          state.snap = snap;
          notifyTour("frame_change", { before: beforeKpi, after: extractKpiSnapshot(snap), source: "play" });
          if (snap.pos >= snap.total_frames - 1) {
            stopPlay();
            renderAll();
            return;
          }
          renderAll();
        } else if (state.snap && state.snap.pos >= state.snap.total_frames - 1) {
          stopPlay();
          return;
        }
        if (state.playTimer) clearTimeout(state.playTimer);
        const ms = Number($("speedSelect").value) || 600;
        state.playTimer = setTimeout(() => scheduleNextTick(loopId), ms);
      } catch (err) {
        console.error("Playback step failed:", err);
        if (state.playing && loopId === state.playLoopId) {
          const ms = Number($("speedSelect").value) || 600;
          state.playTimer = setTimeout(() => scheduleNextTick(loopId), Math.max(ms, 1500));
        }
      }
    });
  }

  function jumpTo(pos, source = "manual") {
    const beforeKpi = extractKpiSnapshot(state.snap);
    const seq = ++state.reqSeq;
    enqueueReplayMutation(async () => {
      if (seq !== state.reqSeq) return;
      try {
        const snap = await apiJson("/api/replay/jump", {
          method: "POST",
          body: JSON.stringify({ pos }),
        });
        if (seq !== state.reqSeq) return;
        state.snap = snap;
        renderAll();
        notifyTour("frame_change", { before: beforeKpi, after: extractKpiSnapshot(snap), source });
        if (state.modalOpen && state.highlightedSeat) {
          openSeatModal(state.highlightedSeat);
        }
      } catch (err) {
        console.error("Jump failed:", err);
      }
    });
  }

  function switchVisionModel(modelName) {
    const beforeKpi = extractKpiSnapshot(state.snap);
    const seq = ++state.reqSeq;
    enqueueReplayMutation(async () => {
      if (seq !== state.reqSeq) return;
      try {
        const snap = await apiJson("/api/replay/model", {
          method: "POST",
          body: JSON.stringify({ model: modelName }),
        });
        if (seq !== state.reqSeq) return;
        state.snap = snap;
        renderAll();
        notifyTour("model_switch", {
          modelName: snap.active_model || modelName,
          before: beforeKpi,
          after: extractKpiSnapshot(snap),
        });
        if (state.modalOpen && state.highlightedSeat) {
          openSeatModal(state.highlightedSeat);
        }
      } catch (err) {
        console.error("Model switch failed:", err);
      }
    });
  }

  function switchImageSource(sourceName) {
    if (!sourceName) return;
    const seq = ++state.reqSeq;
    enqueueReplayMutation(async () => {
      if (seq !== state.reqSeq) return;
      try {
        const snap = await apiJson("/api/replay/image-source", {
          method: "POST",
          body: JSON.stringify({ image_source: sourceName }),
        });
        if (seq !== state.reqSeq) return;
        state.snap = snap;
        renderAll();
        if (state.modalOpen && state.highlightedSeat) {
          openSeatModal(state.highlightedSeat);
        }
        const lbl =
          (snap.image_source_labels && snap.image_source_labels[snap.active_image_source]) ||
          IMAGE_SOURCE_LABEL[snap.active_image_source] ||
          sourceName;
        showToast(`已切换至「${lbl}」画面与识别结果`);
      } catch (err) {
        console.error("Image source switch failed:", err);
        showToast("画面版本切换失败，请稍后重试", 4000);
      }
    });
  }

  // ==================== Bootstrap & Event Wiring ====================
  function applyPageMode(mode = state.pageMode, mobileTabOverride = null) {
    state.pageMode = mode;
    document.body.dataset.pageMode = mode;
    const ws = document.querySelector(".workspace");
    const isReader = mode === "reader";
    const activeView = isReader ? "reader" : "command";
    ws.dataset.activeView = activeView;

    document.querySelectorAll("#desktopViewSwitch .view-btn").forEach((b) => {
      b.classList.toggle("active", b.dataset.view === activeView);
    });

    const targetMobileTab =
      mobileTabOverride ||
      (isReader
        ? ["reader", "inbox"].includes(ws.dataset.mobileTab)
          ? ws.dataset.mobileTab
          : "reader"
        : mode === "staff"
        ? ["camera", "librarian"].includes(ws.dataset.mobileTab)
          ? ws.dataset.mobileTab
          : "camera"
        : ws.dataset.mobileTab || "reader");
    ws.dataset.mobileTab = targetMobileTab;
    document.querySelectorAll("#mobileBottomNav .mnav-btn").forEach((b) => {
      b.classList.toggle("active", b.dataset.mtab === targetMobileTab);
    });

    if (mode === "staff") {
      document.title = "馆员工作台与全景监控 · 主馆 C200 东区";
    } else if (mode === "reader") {
      document.title = "读者智能找座与信息中心 · 主馆 C200 东区";
    } else {
      document.title = "交大主馆 C200 东区 · 自习座位智能感知与协同调度智能体";
    }

    // The demo player is anchored to the reader panel; drop it when that panel hides.
    const btn = $("btnRealEnvAssumption");
    if (!btn || btn.offsetParent === null) closeRealEnvOverlay();
  }

  function navigatePortalMode(mode, { push = true, mobileTab = null } = {}) {
    applyPageMode(mode, mobileTab);
    if (state.snap) {
      renderAll();
    }
    if (push && typeof window.history?.pushState === "function") {
      const targetPath = mode === "reader" ? "/reader" : "/staff";
      const curPath = ((window.location.pathname || "/").replace(/^\/library-agent(?=\/|$)/, "") || "/").replace(/\/+$/, "") || "/";
      if (curPath !== targetPath) {
        window.history.pushState({ pageMode: mode }, "", targetPath);
      }
    }
  }

  function startCrossTabSync() {
    setInterval(async () => {
      if (
        document.visibilityState !== "visible" ||
        state.playing ||
        state.updatingRules ||
        state.submittingReview
      ) {
        return;
      }
      const seqBefore = state.reqSeq;
      try {
        const latest = await apiJson("/api/replay/state");
        if (seqBefore !== state.reqSeq) return;
        if (snapshotSignature(latest) !== snapshotSignature(state.snap)) {
          state.snap = latest;
          renderAll();
        }
      } catch {
        // Ignore transient background poll errors
      }
    }, 2500);
  }

  function initAwards() {
    const dialog = $("awards");
    const trophy = $("trophy");
    const model = trophy.firstElementChild;
    let yaw = 0, pitch = 0, drag, moved;

    // Trace the glass and the deeper crystal base in the 1024 × 1536 photo.
    function extrude(points, depth, glass) {
      const unit = (n) => n / 1024 * 100 + "cqw";
      const outline = points.map(([x, y]) => `${x / 1024 * 100}% ${y / 1536 * 100}%`).join(",");
      for (const sign of [1, -1]) {
        const face = document.createElement("span");
        face.style.clipPath = `polygon(${outline})`;
        face.style.transform = `translateZ(${unit(sign * depth / 2)})`;
        if (sign < 0) {
          face.style.transform += " rotateY(180deg) scaleX(-1)";
          if (glass) face.style.background = "linear-gradient(115deg, #9ebac9, #eef5fb 40%, #b0c8da)";
        }
        model.append(face);
      }
      points.forEach(([x, y], index) => {
        const [u, v] = points[(index + 1) % points.length];
        const edge = document.createElement("i");
        if (!glass) edge.className = Math.min(y, v) >= 1210 ? "ruby" : "amber";
        edge.style.width = unit(Math.hypot(u - x, v - y) + 1);
        edge.style.height = unit(depth);
        edge.style.transform = `translate3d(${unit(x)}, ${unit(y)}, ${unit(depth / 2)}) rotateZ(${Math.atan2(v - y, u - x)}rad) rotateX(-90deg)`;
        model.append(edge);
      });
    }

    function rotate(x, y) {
      yaw += x;
      pitch = Math.max(-45, Math.min(45, pitch + y));
      model.style.transform = `rotateX(${pitch}deg) rotateY(${yaw}deg)`;
    }

    $("btnAwards").addEventListener("click", () => {
      if (!model.childElementCount) {
        extrude([[151,115],[878,84],[685,736],[555,1050],[390,930],[315,706]], 58, true);
        extrude([[315,705],[383,873],[418,844],[396,761],[460,735],[553,803],[562,1001],
          [685,736],[747,752],[717,841],[754,867],[696,988],[720,1106],[629,1227],
          [658,1255],[721,1432],[698,1469],[553,1478],[278,1471],[257,1436],[321,1256],
          [369,1220],[288,1031],[304,1016],[236,825],[281,802],[262,729]], 218, false);
      }
      yaw = pitch = 0;
      rotate(0, 0);
      dialog.showModal();
    });
    dialog.addEventListener("pointerdown", (e) => {
      if (!e.isPrimary || e.button !== 0) return;
      moved = false;
      if (e.target !== trophy) return;
      trophy.setPointerCapture(e.pointerId);
      drag = { id: e.pointerId, x: e.clientX, y: e.clientY };
    });
    trophy.addEventListener("pointermove", (e) => {
      if (drag?.id !== e.pointerId) return;
      const dx = e.clientX - drag.x, dy = e.clientY - drag.y;
      if (!moved && Math.hypot(dx, dy) < 5) return;
      moved = true;
      const speed = 180 / trophy.clientWidth;
      rotate(dx * speed, -dy * speed);
      drag.x = e.clientX;
      drag.y = e.clientY;
    });
    trophy.addEventListener("lostpointercapture", () => { drag = null; });
    dialog.addEventListener("click", (e) => {
      if (!moved || !e.detail) dialog.close();
    });
    dialog.addEventListener("keydown", (e) => {
      e.stopPropagation();
      if (e.key === "ArrowLeft") rotate(-15, 0);
      if (e.key === "ArrowRight") rotate(15, 0);
      if (e.key === "ArrowUp") rotate(0, 10);
      if (e.key === "ArrowDown") rotate(0, -10);
      if (e.key === "Enter" || e.key === " ") dialog.close();
    });
  }

  async function init() {
    applyPageMode();
    initAwards();
    bindFeedbackUiOnce();
    state.meta = await apiJson("/api/meta");
    $("frameSlider").max = String(state.meta.total_frames - 1);

    const hlStrip = $("highlightsStrip");
    hlStrip.innerHTML = state.meta.highlights
      .map(
        (h) =>
          `<button class="hl-chip" data-pos="${h.pos}" title="${escapeHtml(h.desc)}">${escapeHtml(h.label)}</button>`
      )
      .join("");
    hlStrip.querySelectorAll(".hl-chip").forEach((btn) => {
      btn.addEventListener("click", () => jumpTo(Number(btn.dataset.pos), "highlight"));
    });

    // Read current live server replay state for this device session
    state.snap = await apiJson("/api/replay/state");
    initCameraZoomControls();
    renderAll();
    startCrossTabSync();

    // Wire controls
    $("btnPlay").addEventListener("click", () => {
      if (state.playing) {
        stopPlay();
      } else {
        startPlay();
      }
    });
    $("btnPrev").addEventListener("click", () => jumpTo(Math.max(0, state.snap.pos - 1), "step"));
    $("btnNext").addEventListener("click", () => jumpTo(Math.min(state.snap.total_frames - 1, state.snap.pos + 1), "step"));
    $("frameSlider").addEventListener("input", (e) => {
      const pos = Number(e.target.value);
      const total = state.meta?.total_frames || state.snap?.total_frames || 175;
      if ($("frameTag")) {
        $("frameTag").textContent = `#${String(pos + 1).padStart(3, "0")}/${total}`;
      }
      if ($("clockText") && state.snap?.timestamp) {
        if (pos === state.snap.pos) {
          $("clockText").textContent = state.snap.timestamp.replace("T", " ");
        } else {
          const matchedHl = (state.meta?.highlights || []).find((h) => Number(h.pos) === pos);
          const hm = matchedHl?.label?.match(/\d{2}:\d{2}/);
          if (hm) $("clockText").textContent = `${state.snap.timestamp.slice(0, 10)} ${hm[0]}:00`;
          else $("clockText").textContent = state.snap.timestamp.replace("T", " ");
        }
      }
    });
    $("frameSlider").addEventListener("change", (e) => jumpTo(Number(e.target.value), "slider"));

    $("chkRoi").addEventListener("change", renderCamera);
    $("chkBbox").addEventListener("change", renderCamera);

    // Desktop view switch -> syncs URL (/staff <-> /reader) seamlessly
    document.querySelectorAll("#desktopViewSwitch .view-btn").forEach((btn) => {
      btn.addEventListener("click", () => {
        const nextMode = btn.dataset.view === "reader" ? "reader" : "staff";
        navigatePortalMode(nextMode, { push: true });
      });
    });

    // Mobile bottom nav -> switches tab & syncs /staff <-> /reader route
    document.querySelectorAll("#mobileBottomNav .mnav-btn").forEach((btn) => {
      btn.addEventListener("click", () => {
        const mtab = btn.dataset.mtab;
        const nextMode = mtab === "reader" || mtab === "inbox" ? "reader" : "staff";
        navigatePortalMode(nextMode, { push: true, mobileTab: mtab });
      });
    });

    window.addEventListener("popstate", () => {
      applyPageMode(detectPageMode());
      if (state.snap) renderAll();
    });

    // Librarian sub-tabs
    const setLibrarianTab = (tabName) => {
      const target = tabName === "ops" ? "ops" : "tickets";
      document.querySelectorAll("#librarianTabs .mini-tab").forEach((b) => {
        b.classList.toggle("active", b.dataset.ltab === target);
      });
      $("ltabTickets")?.classList.toggle("active", target === "tickets");
      $("ltabOps")?.classList.toggle("active", target === "ops");
    };
    document.querySelectorAll("#librarianTabs .mini-tab").forEach((btn) => {
      btn.addEventListener("click", () => setLibrarianTab(btn.dataset.ltab));
    });

    // Ticket filters
    document.querySelectorAll("#ticketFilterBar .filter-chip").forEach((btn) => {
      btn.addEventListener("click", () => {
        document.querySelectorAll("#ticketFilterBar .filter-chip").forEach((b) => b.classList.remove("active"));
        btn.classList.add("active");
        state.ticketFilter = btn.dataset.filter;
        renderTickets();
      });
    });

    // Custom rule thresholds panel
    const btnToggleTh = $("btnToggleThresholds");
    const thForm = $("thresholdForm");
    if (btnToggleTh && thForm) {
      btnToggleTh.addEventListener("click", () => {
        const willOpen = thForm.classList.contains("hidden");
        thForm.classList.toggle("hidden", !willOpen);
        btnToggleTh.setAttribute("aria-expanded", String(willOpen));
        btnToggleTh.textContent = willOpen ? "收起 ▴" : "自定义 ▾";
        if (willOpen) {
          syncThresholdInputs(false);
        }
      });

      ["inputT1Min", "inputT2Min", "inputAbsenceMin"].forEach((id) => {
        $(id)?.addEventListener("input", () => {
          state.thresholdDirty = true;
          setThresholdFeedback("已修改，点击「应用并重算」生效");
        });
      });

      thForm.addEventListener("submit", (e) => {
        e.preventDefault();
        try {
          const t1 = parseThresholdInt($("inputT1Min")?.value, "人占座", 5, 120);
          const t2 = parseThresholdInt($("inputT2Min")?.value, "物品占座", 5, 120);
          const absMin = parseThresholdInt($("inputAbsenceMin")?.value, "预约未使用/长时间离座", 5, 240);
          applyRuleThresholds(t1, t2, absMin, false);
        } catch (err) {
          setThresholdFeedback(err.message, "error");
        }
      });

      $("btnResetThresholds")?.addEventListener("click", () => {
        const def = getDefaultThresholds();
        const defAbs = def.absence_min ?? def.t3_min;
        applyRuleThresholds(def.t1_min, def.t2_min, defAbs, true);
      });
    }

    // Chat forms & quick prompts
    const submitChat = (role, inputId) => {
      const inp = $(inputId);
      const val = inp.value;
      // Empty submit (e.g. a second Enter after sending) is a no-op; pausing is
      // bound to a deliberate button activation below, never to implicit submit.
      if (!val.trim()) {
        updateChatComposer(role);
        return;
      }
      inp.value = "";
      sendAgentMessage(role, val);
      updateChatComposer(role);
    };
    $("readerChatForm").addEventListener("submit", (e) => {
      e.preventDefault();
      submitChat("reader", "readerInput");
    });
    $("librarianChatForm").addEventListener("submit", (e) => {
      e.preventDefault();
      submitChat("librarian", "librarianInput");
    });
    ["reader", "librarian"].forEach((role) => {
      const els = chatFormEls(role);
      els?.input?.addEventListener("input", () => updateChatComposer(role));
      els?.btn?.addEventListener("click", (e) => {
        if (!state.streaming[role] || els.input.value.trim()) return;
        // A pointer click, or Enter/Space while the button itself is focused, is a
        // deliberate pause. Implicit form submission from the text input may also
        // fire a detail=0 click on the default button: never let that abort a turn.
        const deliberate = e.detail > 0 || document.activeElement === els.btn;
        e.preventDefault();
        if (!deliberate) return;
        state.chatAbort[role]?.abort();
        updateChatComposer(role);
      });
      updateChatComposer(role);
    });
    document.querySelectorAll(".quick-prompts").forEach((grp) => {
      const role = grp.dataset.role;
      grp.querySelectorAll(".prompt-chip").forEach((chip) => {
        chip.addEventListener("click", () => sendAgentMessage(role, chip.dataset.q));
      });
    });

    // Dynamic sticky offset so .panel-librarian never collides with wrapped .topbar
    const topbarEl = document.querySelector(".topbar");
    if (topbarEl) {
      const syncTopbarH = () => {
        document.documentElement.style.setProperty("--topbar-h", `${Math.ceil(topbarEl.getBoundingClientRect().height)}px`);
      };
      syncTopbarH();
      if (typeof ResizeObserver !== "undefined") {
        new ResizeObserver(syncTopbarH).observe(topbarEl);
      }
    }

    // Modal close handlers
    $("btnCloseModal").addEventListener("click", closeSeatModal);
    bindBackdropClose("seatModal", closeSeatModal);

    $("btnCloseJwbModal")?.addEventListener("click", closeBookingMapModal);
    $("btnRealEnvAssumption")?.addEventListener("click", () => {
      const float = $("realEnvFloat");
      if (float && !float.classList.contains("hidden")) closeRealEnvOverlay();
      else openRealEnvOverlay();
    });
    $("btnCloseRealEnv")?.addEventListener("click", closeRealEnvOverlay);
    let realEnvResizeRaf = 0;
    const scheduleRealEnvReposition = () => {
      if ($("realEnvFloat")?.classList.contains("hidden")) return;
      if (realEnvResizeRaf) cancelAnimationFrame(realEnvResizeRaf);
      realEnvResizeRaf = requestAnimationFrame(() => {
        realEnvResizeRaf = 0;
        positionRealEnvFloat();
      });
    };
    window.addEventListener("resize", scheduleRealEnvReposition);
    window.addEventListener("scroll", scheduleRealEnvReposition, { passive: true });
    bindBackdropClose("bookingMapModal", closeBookingMapModal);
    const selectJwbSeatFromEvent = (target) => {
      const seatEl = target?.closest?.("[data-jwb-seat]");
      if (!seatEl || !state.bookingMapCtx) return;
      state.bookingMapCtx.selectedSeatId = seatEl.getAttribute("data-jwb-seat");
      renderJwbBookingMapModal();
      notifyTour("booking_map_seat_select", { seatId: state.bookingMapCtx.selectedSeatId });
    };
    $("jwbMapBoard")?.addEventListener("click", (e) => selectJwbSeatFromEvent(e.target));
    $("jwbMapBoard")?.addEventListener("keydown", (e) => {
      if (e.key === "Enter" || e.key === " ") {
        const seatEl = e.target?.closest?.("[data-jwb-seat]");
        if (!seatEl) return;
        e.preventDefault();
        selectJwbSeatFromEvent(seatEl);
      }
    });

    $("btnCloseFpModal")?.addEventListener("click", () => closeFpRejectModal());
    $("btnCancelFpModal")?.addEventListener("click", () => closeFpRejectModal());
    bindBackdropClose("fpRejectModal", () => closeFpRejectModal());
    $("fpQuickChips")?.querySelectorAll("button[data-fp-reason]").forEach((chip) => {
      chip.addEventListener("click", () => {
        const inp = $("fpReasonInput");
        if (!inp) return;
        inp.value = chip.dataset.fpReason || "";
        $("fpFormError")?.classList.add("hidden");
        inp.focus();
      });
    });
    $("fpRejectForm")?.addEventListener("submit", async (e) => {
      e.preventDefault();
      const ctx = state.fpRejectCtx;
      if (!ctx || state.submittingReview) return;
      const errEl = $("fpFormError");
      if (fpUploader.isProcessing()) {
        if (errEl) {
          errEl.textContent = "补充图片正在处理压缩中，请稍候 1 秒后再提交";
          errEl.classList.remove("hidden");
        }
        return;
      }
      const reason = ($("fpReasonInput")?.value || "").trim();
      if (!reason) {
        if (errEl) {
          errEl.textContent = "请填写误报驳回原因后再提交（该原因将用于系统自进化排查）";
          errEl.classList.remove("hidden");
        }
        $("fpReasonInput")?.focus();
        return;
      }
      if (errEl) errEl.classList.add("hidden");
      const submitBtn = $("btnSubmitFpModal");
      const cancelBtn = $("btnCancelFpModal");
      const closeBtn = $("btnCloseFpModal");
      const origLabel = submitBtn?.textContent || "确认误报驳回并记录";
      const attachmentsCopy = (state.fpAttachments || []).map((a) => ({
        filename: a.filename || "attachment.png",
        data_url: a.data_url,
      }));
      const internalToken = ($("fpInternalTokenInput")?.value || "").trim();
      const rememberToken = Boolean($("fpRememberToken")?.checked);
      if (submitBtn) {
        submitBtn.disabled = true;
        submitBtn.textContent = "提交中...";
      }
      if (cancelBtn) cancelBtn.disabled = true;
      if (closeBtn) closeBtn.disabled = true;
      try {
        const resp = await submitTicketReview(
          ctx.ticket.ticket_id,
          ctx.ticket.episode_id,
          "FALSE_POSITIVE",
          reason,
          [],
          attachmentsCopy,
          internalToken,
          { silentError: true }
        );
        persistInternalToken(internalToken, rememberToken && resp?.trust_level === "INTERNAL");
        syncSavedTokenTags();
        closeFpRejectModal(true);
      } catch (err) {
        if (errEl) {
          errEl.textContent = `提交审单失败：${err?.message || "请稍后重试"}`;
          errEl.classList.remove("hidden");
        }
      } finally {
        if (submitBtn) {
          submitBtn.disabled = false;
          submitBtn.textContent = origLabel;
        }
        if (cancelBtn) cancelBtn.disabled = false;
        if (closeBtn) closeBtn.disabled = false;
      }
    });

    document.addEventListener("keydown", (e) => {
      if (e.key === "Escape") {
        if (e.isComposing || e.keyCode === 229) return;
        if (!$("userFeedbackModal")?.classList.contains("hidden")) closeUserFeedbackModal();
        else if (!$("realEnvFloat")?.classList.contains("hidden")) closeRealEnvOverlay();
        else if (!$("fpRejectModal")?.classList.contains("hidden")) closeFpRejectModal();
        else if (!$("bookingMapModal")?.classList.contains("hidden")) closeBookingMapModal();
        else if (state.modalOpen) closeSeatModal();
        else if (state.cameraZoom.active) resetCameraZoom();
        else if (window.ZagentTour?.isOpen?.()) {
          if (window.ZagentTour?.canClose?.() !== false) {
            window.ZagentTour.close("skipped");
          } else {
            window.ZagentTour.nudge?.();
          }
        }
      }
    });

    const closeTourSubOverlays = () => {
      stopPlay();
      closeRealEnvOverlay();
      if (state.cameraZoom.active) resetCameraZoom();
      if (state.modalOpen) closeSeatModal();
      if (!$("bookingMapModal")?.classList.contains("hidden")) closeBookingMapModal();
      if (!$("fpRejectModal")?.classList.contains("hidden")) closeFpRejectModal();
      if (!$("userFeedbackModal")?.classList.contains("hidden")) closeUserFeedbackModal();
    };

    const isAnyOverlayOpen = () =>
      ["seatModal", "bookingMapModal", "fpRejectModal", "userFeedbackModal", "realEnvFloat"].some((id) => {
        const el = $(id);
        return el && !el.classList.contains("hidden");
      });

    // Interactive hands-on first-visit onboarding tutorial
    window.ZagentTour?.init?.({
      getPageMode: () => state.pageMode,
      getMobileTab: () => document.querySelector(".workspace")?.dataset.mobileTab || "reader",
      getLibrarianTab: () => ($("ltabOps")?.classList.contains("active") ? "ops" : "tickets"),
      getKpiSnapshot: () => extractKpiSnapshot(state.snap),
      isPlaying: () => Boolean(state.playing),
      startPlay: () => startPlay(),
      stopPlay: () => stopPlay(),
      jumpToPos: (pos, source = "tour") => jumpTo(pos, source),
      getSiteSetting: (key, fallback = true) => {
        const raw = getSiteSettingValue(key, undefined);
        if (raw !== undefined) return raw;
        return getSiteSetting(key, fallback);
      },
      isAnyBlockingModalOpen: isAnyOverlayOpen,
      prepareForTour: closeTourSubOverlays,
      cleanupStepOverlays: closeTourSubOverlays,
      switchView: ({ mode, mobileTab, librarianTab } = {}) => {
        if (mode) {
          applyPageMode(mode, mobileTab || null);
          if (state.snap) renderAll();
        }
        if (librarianTab) {
          setLibrarianTab(librarianTab);
        }
      },
      showToast: (msg, ms) => showToast(msg, ms),
    });
  }

  init().catch((err) => console.error("Init failed:", err));
})();

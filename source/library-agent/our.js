(() => {
  const THEME_STORAGE_KEY = "zagent_theme_v1";
  const PREVIEW_READONLY_STORAGE_KEY = "zagent_our_preview_readonly_v1";
  const VALID_TABS = new Set(["fp", "BUG", "FEATURE", "UX"]);
  const VALID_STATUSES = new Set(["ALL", "PENDING", "NEEDS_HUMAN", "RESOLVED", "REJECTED"]);

  const STATUS_META = {
    PENDING: { label: "待处理", cls: "status-PENDING" },
    NEEDS_HUMAN: { label: "待人工决策", cls: "status-NEEDS_HUMAN" },
    RESOLVED: { label: "已解决", cls: "status-RESOLVED" },
    REJECTED: { label: "已驳回", cls: "status-REJECTED" },
  };

  const ROLE_LABEL = {
    librarian: "图书馆管理员",
    reader: "在校读者",
    visitor: "评委 / 体验者",
  };

  const CHANNEL_HINTS = {
    fp: "误报工单通道：展示馆员在工单台点击「误报驳回」后留存的历史记录与单座证据原图。针对未完结条目写下处理建议（如局部 ROI/遮挡策略），部署前自进化 Agent 将优先按建议排查。",
    BUG: "Bug 反馈通道：集中展示所有已提交的故障报告与截图。对未处理或待人工决策条目补充复现结论、定位思路或修复边界，下次部署前自动交给自进化 Agent。",
    FEATURE: "功能建议通道：集中展示新增功能需求。对 Agent 曾退回「待人工决策」的条目，写明产品拍板方案并点击「保存建议并重新投入待处理」即可交由下轮 Agent 自动实现。",
    UX: "体验优化通道：集中展示界面排版、交互流畅度与移动端适配建议。可提前补充设计偏好或优先级约束，避免 Agent 过度改动。",
  };

  const QUICK_GUIDANCE_CHIPS = {
    fp: [
      "确认真实误报：仅调整该座局部 ROI/掩膜，禁止放宽全局阈值",
      "属单目斜拍物理极限：建议降级覆盖分级，避免修 A 坏 B",
      "核验后并非误报：建议直接标为 REJECTED 并说明依据",
      "需结合多帧复核：优先检查邻座跨座串检与残差门限",
    ],
    feedback: [
      "已人工拍板：请按上述建议直接实现并跑通全量回归测试",
      "高优先级修复：严格控制在最小改动范围，不做无关重构",
      "需求合理但暂不纳入本轮：先保持 NEEDS_HUMAN 排期",
      "与产品边界冲突或无效反馈：建议直接标为 REJECTED",
    ],
  };

  const MODEL_DISPLAY_MAP = {
    yolo11n: "模型 N",
    yolo11s: "模型 S",
    yolo11m: "模型 M",
    yolo11l: "模型 L",
    yolo11x: "模型 X",
    yolo11s_ft: "模型 SFT",
    yolo11x_ft: "模型 XFT",
  };

  function readInitialTab() {
    try {
      const p = new URLSearchParams(window.location.search).get("tab") || "";
      if (VALID_TABS.has(p)) return p;
    } catch {
      // Ignore malformed URL
    }
    return "fp";
  }

  function recordKey(channel, id) {
    return `${channel}:${id}`;
  }

  function loadSavedPreviewReadonly() {
    try {
      return window.localStorage?.getItem(PREVIEW_READONLY_STORAGE_KEY) === "1";
    } catch {
      return false;
    }
  }

  function persistPreviewReadonly(enabled) {
    try {
      if (enabled) {
        window.localStorage?.setItem(PREVIEW_READONLY_STORAGE_KEY, "1");
      } else {
        window.localStorage?.removeItem(PREVIEW_READONLY_STORAGE_KEY);
      }
    } catch {
      // Ignore storage errors
    }
  }

  const state = {
    authenticated: false,
    previewReadonly: loadSavedPreviewReadonly(),
    configured: true,
    activeTab: readInitialTab(),
    statusFilter: "ALL",
    trustFilter: "ALL",
    visibilityFilter: "ALL",
    searchQuery: "",
    summary: null,
    fpRecords: [],
    fbRecords: [],
    loadingData: false,
    loadSeq: 0,
    siteSettingsLoaded: false,
    showEvolutionReportsEntry: true,
    siteSettingsPollTimer: null,
    draftGuidance: new Map(), // key: `${channel}:${id}` -> unsaved textarea text
    savingKeys: new Set(), // key: `${channel}:${id}`
    statusModalCtx: null, // { channel, id, targetStatus, triggerEl }
    statusModalSubmitting: false,
    lightboxTriggerEl: null,
    toastTimer: null,
    pulseTimer: null,
  };

  function isEditMode() {
    return Boolean(state.authenticated && !state.previewReadonly);
  }

  function isReadonlyPreviewMode() {
    return Boolean(state.authenticated && state.previewReadonly);
  }

  function getViewQueryParam() {
    return isReadonlyPreviewMode() ? "view=readonly" : "";
  }

  const $ = (id) => document.getElementById(id);

  function escapeHtml(raw) {
    return String(raw ?? "")
      .replace(/&/g, "&amp;")
      .replace(/</g, "&lt;")
      .replace(/>/g, "&gt;")
      .replace(/"/g, "&quot;")
      .replace(/'/g, "&#39;");
  }

  function formatModelName(raw) {
    const k = String(raw || "").trim();
    if (!k) return "";
    return MODEL_DISPLAY_MAP[k] || "视觉模型";
  }

  function formatImageSource(raw) {
    if (raw === "ai_restore") return "AI 修复版";
    if (raw === "clean") return "原始去水印";
    return "";
  }

  function formatTime(iso) {
    if (!iso) return "";
    const s = String(iso);
    const m = s.match(/^(\d{4}-\d{2}-\d{2})[T ](\d{2}:\d{2}:\d{2})/);
    return m ? `${m[1]} ${m[2]}` : s.slice(0, 19);
  }

  function showToast(msg, durationMs = 3200) {
    const el = $("ourToast");
    if (!el) return;
    el.textContent = msg;
    el.classList.remove("hidden");
    if (state.toastTimer) clearTimeout(state.toastTimer);
    state.toastTimer = setTimeout(() => {
      el.classList.add("hidden");
    }, durationMs);
  }

  function extractErrorDetail(data, status) {
    const d = data?.detail;
    if (typeof d === "string" && d.trim()) return d;
    if (Array.isArray(d) && d.length) {
      const msgs = d.map((item) => item?.msg || String(item)).filter(Boolean);
      if (msgs.length) return msgs.join("；");
    }
    return `请求失败（HTTP ${status}）`;
  }

  async function apiJson(url, opts = {}) {
    const headers = { ...(opts.headers || {}) };
    if (opts.body && !headers["Content-Type"]) {
      headers["Content-Type"] = "application/json";
    }
    const resp = await fetch(url, {
      credentials: "same-origin",
      ...opts,
      headers,
    });
    let data = null;
    try {
      data = await resp.json();
    } catch {
      data = null;
    }
    if (!resp.ok) {
      const err = new Error(extractErrorDetail(data, resp.status));
      err.status = resp.status;
      throw err;
    }
    return data;
  }

  function resetTokenInputVisibility() {
    const inp = $("tokenInput");
    const btn = $("btnToggleTokenVis");
    if (inp) inp.type = "password";
    if (btn) {
      btn.textContent = "显示";
      btn.setAttribute("aria-pressed", "false");
    }
  }

  function handleAuthFailure(status) {
    if (status === 401 || status === 503) {
      closeStatusModal(true);
      state.loadSeq += 1;
      state.authenticated = false;
      state.previewReadonly = false;
      persistPreviewReadonly(false);
      if (status === 503) {
        state.configured = false;
        state.draftGuidance.clear();
      }
      syncAuthUi({
        errorMsg: status === 401 ? "操作会话已失效或口令已更新，请重新验证口令" : "",
      });
      renderRecords();
      void loadAllData({ silent: true });
      if (status === 401 && state.configured) {
        focusTokenInput();
      }
      return true;
    }
    return false;
  }

  function syncAuthUi({ errorMsg = "" } = {}) {
    const editMode = isEditMode();
    const previewMode = isReadonlyPreviewMode();
    const authBar = $("ownerAuthBar");
    const authForm = $("authForm");
    const authUnconf = $("authUnconfigured");
    const authErr = $("authError");
    const pill = $("btnAuthStatusPill");
    const pillIcon = $("authStatusIcon");
    const pillLabel = $("authStatusLabel");
    const toggleBtn = $("btnToggleViewMode");
    const logoutBtn = $("btnLogout");
    const settingLink = $("linkGlobalSetting");
    const evoReportsLink = $("linkEvolutionReports");
    const trustFilterEl = $("trustFilter");
    const visFilterEl = $("visibilityFilter");
    const kpiGrid = $("kpiGrid");
    const kpiGuidanceCard = $("kpiGuidanceCard");
    const searchInput = $("searchInput");

    // Authenticated users (even in read-only preview) never need the inline token form
    if (authBar) authBar.classList.toggle("hidden", state.authenticated);
    if (toggleBtn) {
      toggleBtn.classList.toggle("hidden", !state.authenticated);
      toggleBtn.classList.toggle("mode-edit-cta", previewMode);
      toggleBtn.textContent = previewMode ? "✏️ 切回编辑" : "👁 切换只读";
      toggleBtn.title = previewMode
        ? "免重新输入口令，一键切回内部编辑模式"
        : "保持已登录状态，自由切换至只读预览模式（隐藏条目不可见）";
    }
    if (logoutBtn) logoutBtn.classList.toggle("hidden", !editMode);
    if (settingLink) settingLink.classList.toggle("hidden", !editMode);
    if (evoReportsLink) {
      evoReportsLink.classList.toggle("hidden", !state.siteSettingsLoaded || !state.showEvolutionReportsEntry);
      evoReportsLink.setAttribute("href", previewMode ? "/evolution?view=readonly" : "/evolution");
    }
    if (kpiGuidanceCard) kpiGuidanceCard.classList.toggle("hidden", !editMode);
    if (kpiGrid) kpiGrid.classList.toggle("readonly-mode", !editMode);
    if (searchInput) {
      searchInput.placeholder = editMode
        ? "搜索 ID、座位、标题、描述、处理建议..."
        : "搜索 ID、座位、标题、描述...";
    }
    if (trustFilterEl) {
      trustFilterEl.classList.toggle("hidden", !editMode);
      if (!editMode && state.trustFilter !== "ALL") {
        state.trustFilter = "ALL";
        trustFilterEl.value = "ALL";
      }
    }
    if (visFilterEl) {
      visFilterEl.classList.toggle("hidden", !editMode);
      if (!editMode && state.visibilityFilter !== "ALL") {
        state.visibilityFilter = "ALL";
        visFilterEl.value = "ALL";
      }
    }

    if (authUnconf) authUnconf.classList.toggle("hidden", state.authenticated || state.configured);
    if (authForm) authForm.classList.toggle("hidden", state.authenticated || !state.configured);
    if (authErr) {
      authErr.textContent = errorMsg;
      authErr.classList.toggle("hidden", !errorMsg);
    }

    if (pill) {
      pill.classList.toggle("unlocked", editMode);
      pill.classList.toggle("preview-readonly", previewMode);
      pill.classList.toggle("readonly", !state.authenticated);
      pill.title = editMode
        ? "当前为内部编辑模式（已授权，可随时免密切换只读）"
        : previewMode
          ? "当前为只读预览模式，点击可立即免密切回编辑模式"
          : state.configured
            ? "点击定位至操作口令输入框"
            : "服务端尚未配置操作口令，当前仅支持只读浏览";
    }
    if (pillIcon) pillIcon.textContent = editMode ? "🔓" : previewMode ? "👁" : "🔒";
    if (pillLabel) pillLabel.textContent = editMode ? "内部编辑" : previewMode ? "只读预览" : "只读模式";
  }

  function focusTokenInput() {
    if (state.authenticated) return;
    if (!state.configured) {
      showToast("服务端尚未配置操作口令，当前仅支持只读浏览");
      return;
    }
    const bar = $("ownerAuthBar");
    if (bar) {
      bar.scrollIntoView({ behavior: "smooth", block: "center" });
      bar.classList.remove("pulse-focus");
      void bar.offsetWidth;
      bar.classList.add("pulse-focus");
      if (state.pulseTimer) clearTimeout(state.pulseTimer);
      state.pulseTimer = setTimeout(() => bar.classList.remove("pulse-focus"), 950);
    }
    setTimeout(() => $("tokenInput")?.focus(), 140);
  }

  function syncUrlTab(tab) {
    try {
      const url = new URL(window.location.href);
      url.searchParams.set("tab", tab);
      window.history.replaceState({ tab }, "", url.toString());
    } catch {
      // Ignore history API issues
    }
  }

  function getActiveTabAllRecords() {
    const raw =
      state.activeTab === "fp"
        ? state.fpRecords
        : state.fbRecords.filter((item) => item.category === state.activeTab);
    return isEditMode() ? raw : raw.filter((item) => !item.hidden_from_readonly);
  }

  function findRecord(channel, id) {
    if (channel === "fp") {
      return state.fpRecords.find((r) => r.report_id === id) || null;
    }
    return state.fbRecords.find((r) => r.feedback_id === id) || null;
  }

  function recordMatchesCurrentFilters(rec, tab = state.activeTab) {
    const editMode = isEditMode();
    if (tab !== "fp" && rec.category !== tab) return false;
    if (!editMode && rec.hidden_from_readonly) return false;
    if (state.statusFilter !== "ALL" && rec.evolution_status !== state.statusFilter) return false;
    const tr = rec.trust_level === "INTERNAL" ? "INTERNAL" : "EXTERNAL";
    if (editMode && state.trustFilter !== "ALL" && tr !== state.trustFilter) return false;
    if (editMode && state.visibilityFilter !== "ALL") {
      const isHidden = Boolean(rec.hidden_from_readonly);
      if (state.visibilityFilter === "HIDDEN" && !isHidden) return false;
      if (state.visibilityFilter === "VISIBLE" && isHidden) return false;
    }
    if (!state.searchQuery) return true;
    const needle = state.searchQuery.toLowerCase();
    const id = tab === "fp" ? rec.report_id : rec.feedback_id;
    const parts = [
      id,
      rec.evolution_resolution,
      rec.evolution_status,
      ...(editMode ? [rec.internal_guidance, rec.trust_level] : []),
    ];
    if (tab === "fp") {
      const tk = rec.ticket || {};
      parts.push(rec.reject_reason, tk.ticket_id, tk.seat_id, tk.anomaly_label, tk.summary);
    } else {
      const ctx = rec.context || {};
      parts.push(rec.title, rec.description, rec.contact, rec.reporter_role, ctx.page_route, ctx.zone);
    }
    return parts.some((p) => String(p || "").toLowerCase().includes(needle));
  }

  function renderKpisAndBadges() {
    const sum = state.summary;
    if (!sum) return;
    const editMode = isEditMode();
    const fp = sum.false_positives || { pending: 0, total: 0, hidden: 0, by_status: {}, with_guidance: 0 };
    const fb = sum.user_feedback || { pending: 0, total: 0, hidden: 0, by_status: {}, with_guidance: 0, by_category: {} };
    const cats = fb.by_category || {};

    $("kpiPending").textContent = String(sum.total_pending ?? 0);
    $("kpiPendingSub").textContent = `误报 ${fp.pending ?? 0} · 用户反馈 ${fb.pending ?? 0}`;
    $("kpiNeedsHuman").textContent = String(sum.total_needs_human ?? 0);
    $("kpiGuidance").textContent = editMode ? String(sum.total_with_guidance ?? 0) : "0";
    $("kpiResolved").textContent = String(sum.total_resolved ?? 0);
    const totalAll = (fp.total ?? 0) + (fb.total ?? 0);
    const totalHidden = editMode ? Number(sum.total_hidden ?? 0) : 0;
    $("kpiTotalSub").textContent =
      totalHidden > 0
        ? `历史总记录 ${totalAll} 条（含 ${totalHidden} 条对只读隐藏）`
        : `历史总记录 ${totalAll} 条`;

    const badgeFmt = (obj) => `${obj?.pending ?? 0} / ${obj?.total ?? 0}`;
    $("tabBadgeFp").textContent = badgeFmt(fp);
    $("tabBadgeBug").textContent = badgeFmt(cats.BUG);
    $("tabBadgeFeature").textContent = badgeFmt(cats.FEATURE);
    $("tabBadgeUx").textContent = badgeFmt(cats.UX);

    document.querySelectorAll("#channelTabs .channel-tab").forEach((btn) => {
      const active = btn.dataset.tab === state.activeTab;
      btn.classList.toggle("active", active);
      btn.setAttribute("aria-selected", active ? "true" : "false");
    });

    const tabRecords = getActiveTabAllRecords();
    const statusCounts = { ALL: tabRecords.length, PENDING: 0, NEEDS_HUMAN: 0, RESOLVED: 0, REJECTED: 0 };
    tabRecords.forEach((r) => {
      if (r.evolution_status in statusCounts) {
        statusCounts[r.evolution_status] += 1;
      }
    });
    document.querySelectorAll("#statusFilters .filter-chip").forEach((btn) => {
      const st = btn.dataset.status;
      const active = st === state.statusFilter;
      btn.classList.toggle("active", active);
      btn.setAttribute("aria-pressed", active ? "true" : "false");
      const cntEl = btn.querySelector("[data-cnt]");
      if (cntEl && st in statusCounts) {
        cntEl.textContent = String(statusCounts[st]);
      }
    });

    const hintEl = $("channelHint");
    if (hintEl) {
      hintEl.textContent = CHANNEL_HINTS[state.activeTab] || "";
    }
  }

  function renderMediaStrip(rec, isFp) {
    const id = encodeURIComponent(isFp ? rec.report_id : rec.feedback_id);
    const figs = [];
    const buildFig = (src, cap) =>
      `<figure class="media-thumb">` +
        `<button type="button" class="media-thumb-btn" data-lb-src="${src}" data-lb-cap="${escapeHtml(cap)}" aria-label="放大查看：${escapeHtml(cap)}">` +
          `<img src="${src}" alt="${escapeHtml(cap)}" loading="lazy" />` +
        `</button>` +
        `<figcaption title="${escapeHtml(cap)}">${escapeHtml(cap)}</figcaption>` +
      `</figure>`;

    if (isFp) {
      const tk = rec.ticket || {};
      const seatLabel = tk.seat_id || "单座";
      figs.push(buildFig(`/api/evolution/false-positives/${id}/evidence.jpg`, `${seatLabel} 证据原图`));
      (rec.attachments || []).forEach((att) => {
        const idx = Number(att.index);
        if (!Number.isInteger(idx) || idx < 1) return;
        figs.push(
          buildFig(
            `/api/evolution/false-positives/${id}/attachments/${idx}`,
            att.original_name || `馆员补充图 #${idx}`
          )
        );
      });
    } else {
      (rec.attachments || []).forEach((att) => {
        const idx = Number(att.index);
        if (!Number.isInteger(idx) || idx < 1) return;
        figs.push(
          buildFig(
            `/api/evolution/feedback/${id}/attachments/${idx}`,
            att.original_name || `附带截图 #${idx}`
          )
        );
      });
    }
    if (!figs.length) return "";
    return `<div class="media-strip">${figs.join("")}</div>`;
  }

  function renderRecordCard(rec, isFp) {
    const id = isFp ? rec.report_id : rec.feedback_id;
    const channel = isFp ? "fp" : "feedback";
    const key = recordKey(channel, id);
    const status = rec.evolution_status || "PENDING";
    const stMeta = STATUS_META[status] || { label: status, cls: "status-PENDING" };
    const trust = rec.trust_level === "INTERNAL" ? "INTERNAL" : "EXTERNAL";
    const trustLabel = trust === "INTERNAL" ? "内部通道" : "外部访客";
    const editable = status === "PENDING" || status === "NEEDS_HUMAN";
    const savedGuidance = String(rec.internal_guidance || "");
    const draftVal = state.draftGuidance.has(key) ? state.draftGuidance.get(key) : savedGuidance;
    const isDirty = draftVal.trim() !== savedGuidance.trim();
    const hasSavedGuidance = Boolean(savedGuidance.trim());
    const busy = state.savingKeys.has(key);
    const createdTime = formatTime(isFp ? rec.reported_at : rec.submitted_at);

    let titleHtml = "";
    let descText = "";
    const metaPills = [];

    if (isFp) {
      const tk = rec.ticket || {};
      const ctx = rec.context || {};
      const th = ctx.rule_thresholds || {};
      const seatId = tk.seat_id || "未知座位";
      const tkId = tk.ticket_id || "";
      const anom = tk.anomaly_label || "";
      titleHtml = `<span class="mono">${escapeHtml(seatId)}</span>${tkId ? ` · <span class="mono">${escapeHtml(tkId)}</span>` : ""}${anom ? ` · ${escapeHtml(anom)}` : ""}`;
      descText = rec.reject_reason || "";
      if (ctx.frame_index) metaPills.push(`Frame #${String(ctx.frame_index).padStart(3, "0")}`);
      if (ctx.replay_timestamp) metaPills.push(`回放 ${formatTime(ctx.replay_timestamp)}`);
      const mName = formatModelName(ctx.active_model);
      if (mName) metaPills.push(mName);
      const srcLabel = formatImageSource(ctx.image_source);
      if (srcLabel) metaPills.push(srcLabel);
      if (th.t1_min || th.t2_min || th.t3_min) {
        metaPills.push(`阈值 ${th.t1_min ?? "-"}/${th.t2_min ?? "-"}/${th.t3_min ?? "-"}m`);
      }
    } else {
      const ctx = rec.context || {};
      titleHtml = escapeHtml(rec.title || "未命名反馈");
      descText = rec.description || "";
      metaPills.push(`角色：${ROLE_LABEL[rec.reporter_role] || rec.reporter_role || "访客"}`);
      if (rec.contact) metaPills.push(`联系：${rec.contact}`);
      if (ctx.page_route) metaPills.push(`页面 ${ctx.page_route}`);
      if (ctx.viewport) metaPills.push(`视口 ${ctx.viewport}`);
      const mName = formatModelName(ctx.active_model);
      if (mName) metaPills.push(mName);
      const srcLabel = formatImageSource(ctx.active_image_source);
      if (srcLabel) metaPills.push(srcLabel);
      if (ctx.frame_index) metaPills.push(`Frame #${String(ctx.frame_index).padStart(3, "0")}`);
      if (ctx.replay_timestamp) metaPills.push(`回放 ${formatTime(ctx.replay_timestamp)}`);
    }

    const mediaHtml = renderMediaStrip(rec, isFp);

    let resolutionHtml = "";
    if (rec.evolution_resolution || rec.evolution_updated_at || rec.evolution_report_file) {
      const updTime = formatTime(rec.evolution_updated_at);
      const rawRepFile = typeof rec.evolution_report_file === "string" ? rec.evolution_report_file.trim() : "";
      const isSafeRepFile = /^[A-Za-z0-9][A-Za-z0-9._-]{0,120}\.html$/.test(rawRepFile) && !rawRepFile.includes("..");
      let repFile = "";
      if (rawRepFile) {
        if (state.showEvolutionReportsEntry && isSafeRepFile) {
          const roQuery = isReadonlyPreviewMode() ? "?view=readonly" : "";
          repFile =
            `<a class="report-jump-btn" href="/evolution/${encodeURIComponent(rawRepFile)}${roQuery}" ` +
            `target="_blank" rel="noopener noreferrer" title="${escapeHtml(rawRepFile)}">📄 查看自进化报告 →</a>`;
        } else {
          repFile = `<span class="meta-pill mono" title="${escapeHtml(rawRepFile)}">${escapeHtml(rawRepFile)}</span>`;
        }
      }
      resolutionHtml =
        `<div class="resolution-box status-box-${escapeHtml(status)}">` +
          `<div class="resolution-head">` +
            `<span>历史处理记录（${escapeHtml(stMeta.label)}）</span>` +
            `<span class="resolution-head-right">${updTime ? escapeHtml(updTime) : ""} ${repFile}</span>` +
          `</div>` +
          `<div class="resolution-text">${escapeHtml(rec.evolution_resolution || "无附加处理说明")}</div>` +
        `</div>`;
    }

    const editMode = isEditMode();
    const previewMode = isReadonlyPreviewMode();
    const isHiddenReadonly = Boolean(rec.hidden_from_readonly);
    let guidanceHtml = "";
    if (editMode && editable) {
      const chips = (isFp ? QUICK_GUIDANCE_CHIPS.fp : QUICK_GUIDANCE_CHIPS.feedback)
        .map(
          (text) =>
            `<button type="button" class="quick-chip" data-action="fill-chip" data-channel="${channel}" data-id="${escapeHtml(id)}" data-chip="${escapeHtml(text)}">${escapeHtml(text)}</button>`
        )
        .join("");
      const updatedLabel = rec.internal_guidance_updated_at
        ? `上次保存：${formatTime(rec.internal_guidance_updated_at)}`
        : "尚未填写处理建议";
      const reopenBtn =
        status === "NEEDS_HUMAN"
          ? `<button type="button" class="primary-btn compact blue-cta" data-action="reopen-with-guidance" data-channel="${channel}" data-id="${escapeHtml(id)}" ${busy ? "disabled" : ""}>保存建议并重新投入待处理 (PENDING)</button>`
          : "";
      const showClear = hasSavedGuidance || Boolean(draftVal.trim());
      guidanceHtml =
        `<div class="guidance-editor">` +
          `<div class="guidance-head">` +
            `<span class="guidance-title">内部处理建议（下次部署前自进化检查将随本条一并交给 Agent）</span>` +
            `<span class="guidance-meta mono" data-guid-meta="${escapeHtml(key)}">${escapeHtml(updatedLabel)}${isDirty ? " · 有未保存更改" : ""} · ${draftVal.length}/2000</span>` +
          `</div>` +
          `<div class="quick-chips">${chips}</div>` +
          `<textarea class="guidance-textarea" maxlength="2000" data-guid-input="${escapeHtml(key)}" data-channel="${channel}" data-id="${escapeHtml(id)}" placeholder="写下团队对本条的处理方向、约束边界、产品拍板结论，或告知 Agent 跳过/驳回的理由...">${escapeHtml(draftVal)}</textarea>` +
          `<div class="guidance-actions">` +
            `<span class="footer-hint">内部建议经口令鉴权写入，不受外部防注入门控拦截，但仍受全量防回归红线约束。</span>` +
            `<div class="guidance-btn-group">` +
              `<button type="button" class="ghost-btn ${showClear ? "" : "hidden"}" data-action="clear-guidance" data-clear-for="${escapeHtml(key)}" data-channel="${channel}" data-id="${escapeHtml(id)}" ${busy ? "disabled" : ""}>清空</button>` +
              `<button type="button" class="primary-btn compact" data-action="save-guidance" data-save-for="${escapeHtml(key)}" data-channel="${channel}" data-id="${escapeHtml(id)}" ${busy ? "disabled" : ""}>${busy ? "保存中..." : "保存处理建议"}</button>` +
              reopenBtn +
            `</div>` +
          `</div>` +
        `</div>`;
    } else if (editMode && hasSavedGuidance) {
      const roTitle = editable ? "内部处理建议（只读预览）" : "历史内部处理建议（已锁定）";
      guidanceHtml =
        `<div class="guidance-readonly">` +
          `<div class="guidance-head">` +
            `<span class="guidance-ro-title">${roTitle}</span>` +
            `<span class="guidance-meta mono">${escapeHtml(formatTime(rec.internal_guidance_updated_at))}</span>` +
          `</div>` +
          `<div class="resolution-text guidance-ro-body">${escapeHtml(savedGuidance)}</div>` +
        `</div>`;
    }

    let footerActionsHtml = "";
    if (editMode) {
      const visBtn = isHiddenReadonly
        ? `<button type="button" class="ghost-btn vis-show-btn" data-action="toggle-visibility" data-channel="${channel}" data-id="${escapeHtml(id)}" data-next-hidden="0" ${busy ? "disabled" : ""} title="恢复后，只读模式可见并计入统计">👁 恢复只读显示</button>`
        : `<button type="button" class="ghost-btn vis-hide-btn" data-action="toggle-visibility" data-channel="${channel}" data-id="${escapeHtml(id)}" data-next-hidden="1" ${busy ? "disabled" : ""} title="隐藏后，只读模式不可见且不计入只读统计，仅内部编辑可见">🙈 对只读隐藏</button>`;
      let triageButtons = "";
      if (status === "PENDING") {
        triageButtons =
          visBtn +
          `<button type="button" class="ghost-btn warn-ghost" data-action="open-status" data-channel="${channel}" data-id="${escapeHtml(id)}" data-target="NEEDS_HUMAN" ${busy ? "disabled" : ""}>转待人工决策</button>` +
          `<button type="button" class="ghost-btn ok-ghost" data-action="open-status" data-channel="${channel}" data-id="${escapeHtml(id)}" data-target="RESOLVED" ${busy ? "disabled" : ""}>标记已解决</button>` +
          `<button type="button" class="ghost-btn danger-ghost" data-action="open-status" data-channel="${channel}" data-id="${escapeHtml(id)}" data-target="REJECTED" ${busy ? "disabled" : ""}>直接驳回</button>`;
      } else if (status === "NEEDS_HUMAN") {
        triageButtons =
          visBtn +
          `<button type="button" class="ghost-btn ok-ghost" data-action="open-status" data-channel="${channel}" data-id="${escapeHtml(id)}" data-target="RESOLVED" ${busy ? "disabled" : ""}>标记已解决</button>` +
          `<button type="button" class="ghost-btn danger-ghost" data-action="open-status" data-channel="${channel}" data-id="${escapeHtml(id)}" data-target="REJECTED" ${busy ? "disabled" : ""}>直接驳回</button>`;
      } else {
        triageButtons =
          visBtn +
          `<button type="button" class="ghost-btn" data-action="open-status" data-channel="${channel}" data-id="${escapeHtml(id)}" data-target="PENDING" ${busy ? "disabled" : ""}>重新打开为待处理 (PENDING)</button>`;
      }
      footerActionsHtml =
        `<div class="card-footer-actions">` +
          `<span class="footer-hint">${editable ? "只读可见性与人工快捷流转：" : "只读可见性控制与重新打开："}</span>` +
          `<div class="triage-btn-group">${triageButtons}</div>` +
        `</div>`;
    } else if (previewMode) {
      footerActionsHtml =
        `<div class="card-footer-actions readonly-footer">` +
          `<span class="footer-hint">👁 当前处于只读预览模式（已对只读隐藏的条目不展示也不计入数量）</span>` +
          `<button type="button" class="ghost-btn mode-edit-cta" data-action="switch-edit-mode">✏️ 切回编辑</button>` +
        `</div>`;
    } else {
      const unlockBtn = state.configured
        ? `<button type="button" class="ghost-btn unlock-prompt-btn" data-action="focus-token">输入口令解锁</button>`
        : "";
      footerActionsHtml =
        `<div class="card-footer-actions readonly-footer">` +
          `<span class="footer-hint">🔒 验证内部操作口令后可撰写处理建议与流转状态</span>` +
          unlockBtn +
        `</div>`;
    }

    const showGuidanceAccent = editMode && hasSavedGuidance;

    return (
      `<article class="record-card ${showGuidanceAccent ? "has-guidance" : ""} ${editMode && isHiddenReadonly ? "is-hidden-readonly" : ""}" data-record-key="${escapeHtml(key)}">` +
        `<div class="record-head">` +
          `<div class="record-badges">` +
            `<span class="status-badge ${stMeta.cls}">${escapeHtml(stMeta.label)}</span>` +
            (editMode ? `<span class="trust-badge trust-${trust}">${trustLabel}</span>` : "") +
            (editMode && isHiddenReadonly ? `<span class="vis-badge">🙈 只读已隐藏</span>` : "") +
            (showGuidanceAccent ? `<span class="guid-badge">已附处理建议</span>` : "") +
          `</div>` +
          `<div class="record-id-time mono">` +
            `<span>${escapeHtml(id)}</span>` +
            (createdTime ? `<span>${escapeHtml(createdTime)}</span>` : "") +
          `</div>` +
        `</div>` +
        `<div class="record-title">${titleHtml}</div>` +
        `<div class="record-desc">${escapeHtml(descText)}</div>` +
        (metaPills.length
          ? `<div class="context-row">${metaPills.map((p) => `<span class="meta-pill" title="${escapeHtml(p)}">${escapeHtml(p)}</span>`).join("")}</div>`
          : "") +
        mediaHtml +
        resolutionHtml +
        guidanceHtml +
        footerActionsHtml +
      `</article>`
    );
  }

  function renderRecords() {
    const feed = $("recordsFeed");
    if (!feed) return;
    if (state.loadingData && !state.summary) {
      feed.innerHTML = `<div class="empty-state"><strong>正在加载自进化记录...</strong>请稍候</div>`;
      return;
    }

    const isFp = state.activeTab === "fp";
    const allInTab = getActiveTabAllRecords();
    const filtered = allInTab.filter((rec) => recordMatchesCurrentFilters(rec, state.activeTab));

    if (!filtered.length) {
      const msg = allInTab.length
        ? "当前筛选条件下暂无匹配记录，可切换状态或清空搜索关键词。"
        : "该自进化通道目前尚无历史记录。";
      feed.innerHTML = `<div class="empty-state"><strong>暂无记录</strong>${escapeHtml(msg)}</div>`;
      return;
    }

    feed.innerHTML = filtered.map((rec) => renderRecordCard(rec, isFp)).join("");
  }

  function setCardBusyState(channel, id, busy, { mode = "guidance" } = {}) {
    const key = recordKey(channel, id);
    const card = document.querySelector(`.record-card[data-record-key="${CSS.escape(key)}"]`);
    if (!card) return;
    card.querySelectorAll("button[data-action]").forEach((btn) => {
      if (btn.dataset.action === "fill-chip") return;
      btn.disabled = busy;
    });
    if (mode === "guidance") {
      const saveBtn = card.querySelector(`button[data-save-for="${CSS.escape(key)}"]`);
      if (saveBtn) {
        saveBtn.textContent = busy ? "保存中..." : "保存处理建议";
      }
    }
  }

  function patchSingleCard(channel, id) {
    const feed = $("recordsFeed");
    if (!feed) return;
    const key = recordKey(channel, id);
    const card = feed.querySelector(`.record-card[data-record-key="${CSS.escape(key)}"]`);
    const rec = findRecord(channel, id);
    const matches = rec && recordMatchesCurrentFilters(rec, state.activeTab);
    if (!card) {
      renderRecords();
      return;
    }
    if (!matches) {
      card.remove();
      if (!feed.querySelector(".record-card")) {
        renderRecords();
      }
      return;
    }
    const tpl = document.createElement("template");
    tpl.innerHTML = renderRecordCard(rec, channel === "fp").trim();
    const nextEl = tpl.content.firstElementChild;
    if (nextEl) {
      card.replaceWith(nextEl);
    }
  }

  function renderAll() {
    renderKpisAndBadges();
    renderRecords();
  }

  function updateLocalRecord(channel, updatedRec, { clearDraft = false } = {}) {
    const id = channel === "fp" ? updatedRec.report_id : updatedRec.feedback_id;
    const key = recordKey(channel, id);
    if (channel === "fp") {
      const idx = state.fpRecords.findIndex((r) => r.report_id === id);
      if (idx >= 0) state.fpRecords[idx] = updatedRec;
    } else {
      const idx = state.fbRecords.findIndex((r) => r.feedback_id === id);
      if (idx >= 0) state.fbRecords[idx] = updatedRec;
    }
    if (clearDraft) {
      state.draftGuidance.delete(key);
    }
  }

  async function refreshSummaryOnly() {
    try {
      const vq = getViewQueryParam();
      state.summary = await apiJson(`/api/evolution/summary${vq ? `?${vq}` : ""}`);
    } catch {
      // Keep previous summary if transient refresh fails
    }
  }

  async function loadAllData({ silent = false } = {}) {
    const seq = ++state.loadSeq;
    state.loadingData = true;
    if (!silent && !state.summary) renderRecords();
    const vq = getViewQueryParam();
    const vqAmp = vq ? `&${vq}` : "";
    try {
      const [summary, fpResp, fbResp] = await Promise.all([
        apiJson(`/api/evolution/summary${vq ? `?${vq}` : ""}`),
        apiJson(`/api/evolution/false-positives?status=ALL${vqAmp}`),
        apiJson(`/api/evolution/feedback?status=ALL&category=ALL${vqAmp}`),
      ]);
      if (seq !== state.loadSeq) return "stale";
      state.summary = summary;
      state.fpRecords = fpResp.reports || [];
      state.fbRecords = fbResp.items || [];
      state.loadingData = false;
      renderAll();
      return "ok";
    } catch (err) {
      if (seq !== state.loadSeq) return "stale";
      state.loadingData = false;
      showToast(err.message || "加载自进化数据失败");
      if (!state.summary) {
        const feed = $("recordsFeed");
        if (feed) {
          feed.innerHTML = `<div class="empty-state"><strong>加载失败</strong>${escapeHtml(err.message || "请点击右上角刷新重试")}</div>`;
        }
      }
      return "error";
    }
  }

  async function toggleRecordVisibility(channel, id, nextHidden) {
    if (!isEditMode()) {
      focusTokenInput();
      return;
    }
    const key = recordKey(channel, id);
    if (state.savingKeys.has(key)) return;
    state.loadSeq += 1;
    state.savingKeys.add(key);
    setCardBusyState(channel, id, true, { mode: "visibility" });
    const base = channel === "fp" ? "/api/evolution/false-positives" : "/api/evolution/feedback";
    try {
      const data = await apiJson(`${base}/${encodeURIComponent(id)}/visibility`, {
        method: "PUT",
        body: JSON.stringify({ hidden_from_readonly: Boolean(nextHidden) }),
      });
      const updated = channel === "fp" ? data.report : data.feedback;
      updateLocalRecord(channel, updated, { clearDraft: false });
      await refreshSummaryOnly();
      renderKpisAndBadges();
      patchSingleCard(channel, id);
      showToast(
        nextHidden
          ? "已设为对只读隐藏（只读视图不可见且不计入统计，内部编辑仍可见）"
          : "已恢复对只读显示（只读视图将正常展示并计入统计）"
      );
    } catch (err) {
      if (handleAuthFailure(err.status)) return;
      showToast(err.message || "更新只读可见性失败");
      setCardBusyState(channel, id, false, { mode: "visibility" });
    } finally {
      state.savingKeys.delete(key);
      setCardBusyState(channel, id, false, { mode: "visibility" });
    }
  }

  async function setReadonlyPreviewMode(enablePreview) {
    if (!state.authenticated || state.switchingViewMode) return;
    const prev = state.previewReadonly;
    const next = Boolean(enablePreview);
    if (prev === next) return;
    state.switchingViewMode = true;
    const toggleBtn = $("btnToggleViewMode");
    if (toggleBtn) toggleBtn.disabled = true;
    closeStatusModal(true);
    state.previewReadonly = next;
    persistPreviewReadonly(next);
    syncAuthUi();
    // Immediately strip hidden cards & edit controls when entering read-only preview (no flash on slow network)
    if (next && state.summary) {
      renderAll();
    }
    try {
      const status = await loadAllData({ silent: true });
      if (status === "stale") return;
      if (status !== "ok") {
        if (!state.authenticated) return;
        state.previewReadonly = prev;
        persistPreviewReadonly(prev);
        syncAuthUi();
        renderAll();
        showToast("切换视图失败，已恢复先前模式，请稍后重试");
        return;
      }
      showToast(
        next
          ? "已切换至只读预览模式（已保持登录，点击「切回编辑」无需重新输入口令）"
          : "已免密切回内部编辑模式"
      );
    } finally {
      state.switchingViewMode = false;
      if (toggleBtn) toggleBtn.disabled = false;
    }
  }

  async function saveGuidance(channel, id, guidanceText) {
    if (!isEditMode()) {
      focusTokenInput();
      return;
    }
    const key = recordKey(channel, id);
    if (state.savingKeys.has(key)) return;
    const existing = findRecord(channel, id);
    const savedText = String(existing?.internal_guidance || "").trim();
    // Clearing an unsaved local draft when nothing is saved on server needs no API call
    if (!guidanceText.trim() && !savedText) {
      state.draftGuidance.delete(key);
      patchSingleCard(channel, id);
      showToast("已清空本地草稿");
      return;
    }
    state.loadSeq += 1; // Prevent any older in-flight refresh from overwriting this write
    state.savingKeys.add(key);
    setCardBusyState(channel, id, true);
    const base = channel === "fp" ? "/api/evolution/false-positives" : "/api/evolution/feedback";
    try {
      const data = await apiJson(`${base}/${encodeURIComponent(id)}/guidance`, {
        method: "PUT",
        body: JSON.stringify({ guidance: guidanceText }),
      });
      const updated = channel === "fp" ? data.report : data.feedback;
      updateLocalRecord(channel, updated, { clearDraft: true });
      await refreshSummaryOnly();
      renderKpisAndBadges();
      patchSingleCard(channel, id);
      showToast(guidanceText.trim() ? "内部处理建议已保存，将在下次部署前同步给自进化 Agent" : "已清空内部处理建议");
    } catch (err) {
      if (handleAuthFailure(err.status)) return;
      showToast(err.message || "保存处理建议失败");
      setCardBusyState(channel, id, false);
    } finally {
      state.savingKeys.delete(key);
      setCardBusyState(channel, id, false);
    }
  }

  async function reopenWithGuidance(channel, id, guidanceText) {
    if (!isEditMode()) {
      focusTokenInput();
      return;
    }
    const key = recordKey(channel, id);
    if (state.savingKeys.has(key)) return;
    const clean = (guidanceText || "").trim();
    if (!clean) {
      showToast("请先填写人工拍板的处理建议，再重新投入待处理队列");
      const ta = document.querySelector(`textarea[data-guid-input="${CSS.escape(key)}"]`);
      ta?.focus();
      return;
    }
    state.loadSeq += 1;
    state.savingKeys.add(key);
    setCardBusyState(channel, id, true);
    const base = channel === "fp" ? "/api/evolution/false-positives" : "/api/evolution/feedback";
    try {
      const data = await apiJson(`${base}/${encodeURIComponent(id)}/resolve`, {
        method: "POST",
        body: JSON.stringify({
          status: "PENDING",
          resolution: "团队已在 /our 补充处理建议并重新投入待处理队列",
          internal_guidance: clean,
        }),
      });
      const updated = channel === "fp" ? data.report : data.feedback;
      updateLocalRecord(channel, updated, { clearDraft: true });
      await refreshSummaryOnly();
      renderKpisAndBadges();
      patchSingleCard(channel, id);
      showToast("已保存处理建议并重新投入 PENDING，等待下次部署前 Agent 自动执行");
    } catch (err) {
      if (handleAuthFailure(err.status)) return;
      showToast(err.message || "重新投入待处理失败");
      setCardBusyState(channel, id, false);
    } finally {
      state.savingKeys.delete(key);
      setCardBusyState(channel, id, false);
    }
  }

  function openStatusModal(channel, id, targetStatus, triggerEl = null) {
    if (!isEditMode()) {
      focusTokenInput();
      return;
    }
    if (state.statusModalSubmitting) return;
    const labelMap = {
      PENDING: "重新打开为待处理（PENDING）",
      NEEDS_HUMAN: "转为待人工决策（NEEDS_HUMAN）",
      RESOLVED: "标记为已解决（RESOLVED）",
      REJECTED: "标记为已驳回（REJECTED）",
    };
    state.statusModalCtx = { channel, id, targetStatus, triggerEl };
    $("statusModalTitle").textContent = labelMap[targetStatus] || "更新处理状态";
    $("statusModalSub").textContent = `条目 ID：${id}`;
    const inp = $("statusNoteInput");
    if (inp) inp.value = "";
    const errEl = $("statusModalError");
    if (errEl) {
      errEl.textContent = "";
      errEl.classList.add("hidden");
    }
    $("statusModal")?.classList.remove("hidden");
    setTimeout(() => inp?.focus(), 30);
  }

  function closeStatusModal(force = false) {
    if (state.statusModalSubmitting && !force) return;
    const prevTrigger = state.statusModalCtx?.triggerEl;
    state.statusModalCtx = null;
    $("statusModal")?.classList.add("hidden");
    if (prevTrigger && typeof prevTrigger.focus === "function" && prevTrigger.isConnected) {
      prevTrigger.focus();
    }
  }

  async function submitStatusModal(evt) {
    evt.preventDefault();
    const ctx = state.statusModalCtx;
    if (!ctx || state.statusModalSubmitting) return;
    const { channel, id, targetStatus } = ctx;
    const key = recordKey(channel, id);
    if (state.savingKeys.has(key)) return;

    const note = ($("statusNoteInput")?.value || "").trim();
    const btn = $("btnConfirmStatusModal");
    const cancelBtn = $("btnCancelStatusModal");
    const closeBtn = $("btnCloseStatusModal");
    state.statusModalSubmitting = true;
    state.loadSeq += 1;
    state.savingKeys.add(key);
    setCardBusyState(channel, id, true, { mode: "status" });
    if (btn) btn.disabled = true;
    if (cancelBtn) cancelBtn.disabled = true;
    if (closeBtn) closeBtn.disabled = true;

    const base = channel === "fp" ? "/api/evolution/false-positives" : "/api/evolution/feedback";
    try {
      const data = await apiJson(`${base}/${encodeURIComponent(id)}/resolve`, {
        method: "POST",
        body: JSON.stringify({
          status: targetStatus,
          resolution: note || `团队成员在 /our 手动更新状态为 ${targetStatus}`,
        }),
      });
      const updated = channel === "fp" ? data.report : data.feedback;
      // Preserve any unsaved guidance draft when status changes without writing guidance
      updateLocalRecord(channel, updated, { clearDraft: false });
      state.statusModalSubmitting = false;
      closeStatusModal(true);
      await refreshSummaryOnly();
      renderKpisAndBadges();
      patchSingleCard(channel, id);
      showToast(`已更新状态为 ${STATUS_META[targetStatus]?.label || targetStatus}`);
    } catch (err) {
      state.statusModalSubmitting = false;
      if (handleAuthFailure(err.status)) return;
      const errEl = $("statusModalError");
      if (errEl) {
        errEl.textContent = err.message || "更新状态失败";
        errEl.classList.remove("hidden");
      }
    } finally {
      state.statusModalSubmitting = false;
      state.savingKeys.delete(key);
      setCardBusyState(channel, id, false, { mode: "status" });
      if (btn) btn.disabled = false;
      if (cancelBtn) cancelBtn.disabled = false;
      if (closeBtn) closeBtn.disabled = false;
    }
  }

  function openLightbox(src, cap, triggerEl = null) {
    const lb = $("ourLightbox");
    const img = $("lightboxImg");
    const capEl = $("lightboxCap");
    if (!lb || !img || !src) return;
    state.lightboxTriggerEl = triggerEl;
    img.src = src;
    img.alt = cap || "";
    if (capEl) capEl.textContent = cap || "";
    lb.classList.remove("hidden");
    setTimeout(() => $("btnCloseLightbox")?.focus(), 20);
  }

  function closeLightbox() {
    const lb = $("ourLightbox");
    if (!lb || lb.classList.contains("hidden")) return;
    lb.classList.add("hidden");
    const img = $("lightboxImg");
    if (img) img.removeAttribute("src");
    const prev = state.lightboxTriggerEl;
    state.lightboxTriggerEl = null;
    if (prev && typeof prev.focus === "function" && prev.isConnected) {
      prev.focus();
    }
  }

  async function handleLoginSubmit(evt) {
    evt.preventDefault();
    const token = ($("tokenInput")?.value || "").trim();
    const errEl = $("authError");
    if (!token) {
      if (errEl) {
        errEl.textContent = "请输入内部操作口令";
        errEl.classList.remove("hidden");
      }
      $("tokenInput")?.focus();
      return;
    }
    const btn = $("btnLoginSubmit");
    if (btn) {
      btn.disabled = true;
      btn.textContent = "验证中...";
    }
    if (errEl) errEl.classList.add("hidden");
    try {
      await apiJson("/api/our/auth/login", {
        method: "POST",
        body: JSON.stringify({ token }),
      });
      if ($("tokenInput")) $("tokenInput").value = "";
      resetTokenInputVisibility();
      state.authenticated = true;
      state.previewReadonly = false;
      persistPreviewReadonly(false);
      state.configured = true;
      syncAuthUi();
      if (state.summary) renderRecords();
      await loadAllData({ silent: true });
      showToast("口令验证成功，已进入内部编辑模式（可随时免密切换只读）");
    } catch (err) {
      if (err.status === 503) {
        state.configured = false;
        syncAuthUi();
      } else if (errEl) {
        errEl.textContent = err.message || "口令校验失败";
        errEl.classList.remove("hidden");
      }
    } finally {
      if (btn) {
        btn.disabled = false;
        btn.textContent = "验证解锁";
      }
    }
  }

  async function handleLogout() {
    state.loadSeq += 1;
    try {
      await apiJson("/api/our/auth/logout", { method: "POST" });
    } catch {
      // Proceed with local state lock regardless
    }
    closeStatusModal(true);
    if ($("tokenInput")) $("tokenInput").value = "";
    resetTokenInputVisibility();
    state.authenticated = false;
    state.previewReadonly = false;
    persistPreviewReadonly(false);
    state.draftGuidance.clear();
    state.savingKeys.clear();
    syncAuthUi();
    if (state.summary) renderRecords();
    await loadAllData({ silent: true });
    showToast("已退出登录，恢复为访客只读模式");
  }

  function bindEvents() {
    $("authForm")?.addEventListener("submit", handleLoginSubmit);
    $("btnToggleTokenVis")?.addEventListener("click", () => {
      const inp = $("tokenInput");
      const btn = $("btnToggleTokenVis");
      if (!inp || !btn) return;
      const show = inp.type === "password";
      inp.type = show ? "text" : "password";
      btn.textContent = show ? "隐藏" : "显示";
      btn.setAttribute("aria-pressed", show ? "true" : "false");
    });

    $("btnAuthStatusPill")?.addEventListener("click", () => {
      if (!state.authenticated) {
        focusTokenInput();
      } else if (state.previewReadonly) {
        void setReadonlyPreviewMode(false);
      }
    });

    $("btnToggleViewMode")?.addEventListener("click", () => {
      if (!state.authenticated) return;
      void setReadonlyPreviewMode(!state.previewReadonly);
    });

    $("btnRefreshAll")?.addEventListener("click", async () => {
      const btn = $("btnRefreshAll");
      if (btn?.disabled) return;
      if (btn) btn.disabled = true;
      try {
        try {
          const st = await apiJson("/api/our/auth/status");
          state.configured = Boolean(st?.configured);
          state.authenticated = Boolean(st?.authenticated);
          if (!state.authenticated) {
            state.previewReadonly = false;
            persistPreviewReadonly(false);
            state.draftGuidance.clear();
          }
          syncAuthUi();
        } catch {
          // Keep current auth UI if status check fails transiently
        }
        const status = await loadAllData({ silent: true });
        if (status === "ok") {
          showToast("已刷新最新自进化队列数据");
        }
      } finally {
        if (btn) btn.disabled = false;
      }
    });
    $("btnLogout")?.addEventListener("click", handleLogout);

    $("channelTabs")?.addEventListener("click", (evt) => {
      const btn = evt.target.closest(".channel-tab");
      if (!btn) return;
      const tab = btn.dataset.tab;
      if (!VALID_TABS.has(tab) || tab === state.activeTab) return;
      state.activeTab = tab;
      syncUrlTab(tab);
      renderAll();
    });

    $("statusFilters")?.addEventListener("click", (evt) => {
      const btn = evt.target.closest(".filter-chip");
      if (!btn) return;
      const st = btn.dataset.status;
      if (!VALID_STATUSES.has(st) || st === state.statusFilter) return;
      state.statusFilter = st;
      renderAll();
    });

    $("trustFilter")?.addEventListener("change", (evt) => {
      state.trustFilter = evt.target.value || "ALL";
      renderRecords();
    });

    $("visibilityFilter")?.addEventListener("change", (evt) => {
      state.visibilityFilter = evt.target.value || "ALL";
      renderRecords();
    });

    $("searchInput")?.addEventListener("input", (evt) => {
      state.searchQuery = (evt.target.value || "").trim();
      renderRecords();
    });

    const feed = $("recordsFeed");

    // Graceful fallback when an evidence/attachment image fails to load (e.g. 404 in generic mode)
    feed?.addEventListener(
      "error",
      (evt) => {
        const img = evt.target;
        if (!(img instanceof HTMLImageElement)) return;
        const thumbBtn = img.closest(".media-thumb-btn");
        if (!thumbBtn) return;
        const placeholder = document.createElement("div");
        placeholder.className = "media-broken";
        placeholder.textContent = "暂无图片快照";
        thumbBtn.replaceWith(placeholder);
      },
      true
    );

    feed?.addEventListener("input", (evt) => {
      const ta = evt.target.closest("textarea[data-guid-input]");
      if (!ta) return;
      const key = ta.dataset.guidInput || "";
      const channel = ta.dataset.channel || (state.activeTab === "fp" ? "fp" : "feedback");
      const id = ta.dataset.id || "";
      const val = ta.value;
      const rec = findRecord(channel, id);
      const saved = String(rec?.internal_guidance || "");
      const isDirty = val.trim() !== saved.trim();
      if (isDirty) {
        state.draftGuidance.set(key, val);
      } else {
        state.draftGuidance.delete(key);
      }
      const metaEl = feed.querySelector(`[data-guid-meta="${CSS.escape(key)}"]`);
      if (metaEl) {
        const updatedLabel = rec?.internal_guidance_updated_at
          ? `上次保存：${formatTime(rec.internal_guidance_updated_at)}`
          : "尚未填写处理建议";
        metaEl.textContent = `${updatedLabel}${isDirty ? " · 有未保存更改" : ""} · ${val.length}/2000`;
      }
      const clearBtn = feed.querySelector(`button[data-clear-for="${CSS.escape(key)}"]`);
      if (clearBtn) {
        clearBtn.classList.toggle("hidden", !saved.trim() && !val.trim());
      }
    });

    feed?.addEventListener("click", (evt) => {
      const thumbBtn = evt.target.closest("button.media-thumb-btn[data-lb-src]");
      if (thumbBtn) {
        openLightbox(thumbBtn.dataset.lbSrc, thumbBtn.dataset.lbCap || "", thumbBtn);
        return;
      }
      const btn = evt.target.closest("button[data-action]");
      if (!btn) return;
      const action = btn.dataset.action;
      const id = btn.dataset.id || "";
      const channel = btn.dataset.channel || (state.activeTab === "fp" ? "fp" : "feedback");
      const key = recordKey(channel, id);

      if (action === "focus-token") {
        focusTokenInput();
        return;
      }

      if (action === "switch-edit-mode") {
        void setReadonlyPreviewMode(false);
        return;
      }

      if (action === "toggle-visibility") {
        const nextHidden = btn.dataset.nextHidden === "1";
        void toggleRecordVisibility(channel, id, nextHidden);
        return;
      }

      if (action === "fill-chip") {
        const chip = btn.dataset.chip || "";
        const ta = feed.querySelector(`textarea[data-guid-input="${CSS.escape(key)}"]`);
        if (ta) {
          const cur = ta.value.trim();
          const next = cur ? `${cur}\n${chip}` : chip;
          ta.value = next.slice(0, 2000);
          ta.dispatchEvent(new Event("input", { bubbles: true }));
          ta.focus();
        }
        return;
      }

      if (action === "save-guidance") {
        const ta = feed.querySelector(`textarea[data-guid-input="${CSS.escape(key)}"]`);
        saveGuidance(channel, id, ta ? ta.value : "");
        return;
      }

      if (action === "clear-guidance") {
        saveGuidance(channel, id, "");
        return;
      }

      if (action === "reopen-with-guidance") {
        const ta = feed.querySelector(`textarea[data-guid-input="${CSS.escape(key)}"]`);
        reopenWithGuidance(channel, id, ta ? ta.value : "");
        return;
      }

      if (action === "open-status") {
        openStatusModal(channel, id, btn.dataset.target || "PENDING", btn);
      }
    });

    $("statusModalForm")?.addEventListener("submit", submitStatusModal);
    $("btnCloseStatusModal")?.addEventListener("click", () => closeStatusModal());
    $("btnCancelStatusModal")?.addEventListener("click", () => closeStatusModal());
    let statusBackdropDown = false;
    $("statusModal")?.addEventListener("mousedown", (evt) => {
      statusBackdropDown = evt.target === $("statusModal");
    });
    $("statusModal")?.addEventListener("click", (evt) => {
      if (statusBackdropDown && evt.target === $("statusModal")) closeStatusModal();
      statusBackdropDown = false;
    });

    $("btnCloseLightbox")?.addEventListener("click", closeLightbox);
    $("ourLightbox")?.addEventListener("click", (evt) => {
      if (evt.target === $("ourLightbox") || evt.target === $("lightboxImg")) closeLightbox();
    });

    document.addEventListener("keydown", (evt) => {
      if (evt.key === "Escape") {
        if (!$("ourLightbox")?.classList.contains("hidden")) {
          closeLightbox();
        } else if (!$("statusModal")?.classList.contains("hidden")) {
          closeStatusModal();
        }
      }
    });

    window.addEventListener("beforeunload", (evt) => {
      if (state.authenticated && state.draftGuidance.size > 0) {
        evt.preventDefault();
        evt.returnValue = "";
      }
    });
  }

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
    return normalized;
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

  async function syncSiteSettings({ rerenderIfChanged = true } = {}) {
    try {
      const resp = await fetch("/api/settings/public", {
        credentials: "same-origin",
        cache: "no-store",
      });
      if (!resp.ok) return;
      const data = await resp.json();
      const s = data?.settings || {};
      const nextShow = s.show_evolution_reports_entry !== false;
      const changed = nextShow !== state.showEvolutionReportsEntry;
      state.showEvolutionReportsEntry = nextShow;
      state.siteSettingsLoaded = true;
      const evoReportsLink = $("linkEvolutionReports");
      if (evoReportsLink) {
        evoReportsLink.classList.toggle("hidden", !state.showEvolutionReportsEntry);
        evoReportsLink.setAttribute("href", isReadonlyPreviewMode() ? "/evolution?view=readonly" : "/evolution");
      }
      if (changed && rerenderIfChanged) {
        renderRecords();
      }
    } catch {
      state.siteSettingsLoaded = true;
      const evoReportsLink = $("linkEvolutionReports");
      if (evoReportsLink) {
        evoReportsLink.classList.toggle("hidden", !state.showEvolutionReportsEntry);
        evoReportsLink.setAttribute("href", isReadonlyPreviewMode() ? "/evolution?view=readonly" : "/evolution");
      }
    }
  }

  async function bootstrap() {
    initThemeToggle();
    bindEvents();
    syncAuthUi();
    await syncSiteSettings({ rerenderIfChanged: false });
    try {
      const st = await apiJson("/api/our/auth/status");
      state.configured = Boolean(st?.configured);
      state.authenticated = Boolean(st?.authenticated);
      if (!state.authenticated) {
        state.previewReadonly = false;
      }
      syncAuthUi();
    } catch {
      state.authenticated = false;
      state.previewReadonly = false;
      syncAuthUi();
    }
    await loadAllData();
    if (!state.siteSettingsPollTimer) {
      state.siteSettingsPollTimer = window.setInterval(() => {
        if (!document.hidden) {
          void syncSiteSettings({ rerenderIfChanged: true });
        }
      }, 2500);
    }
  }

  bootstrap();
})();

(() => {
  const TOUR_STORAGE_KEY = "zagent_onboarding_tour_v1";
  const TOUR_PROGRESS_KEY = "zagent_onboarding_tour_v1_progress";
  const TOUR_EVER_COMPLETED_KEY = "zagent_onboarding_tour_v1_ever_completed";
  const TOUR_INTERNAL_SESSION_KEY = "zagent_tour_internal_ok_v1";
  const SAVED_INTERNAL_TOKEN_KEY = "zagent_evo_internal_token";
  const REQUIRED_REPORT_FILE = "evolution_report_20261211_180600.html";
  const POPOVER_MARGIN = 12;
  const SPOTLIGHT_PAD = 7;
  const PLAY_MIN_FRAMES = 20;
  const PLAY_MIN_CAMERA_FRAMES = 10;
  const PLAY_MIN_FLOORPLAN_FRAMES = 10;
  const ZOOM_MIN_SPOTS = 3;
  const FLOORPLAN_MIN_SEATS = 2;

  let bridge = null;
  let rootEl = null;
  let scrimFullEl = null;
  let scrimTopEl = null;
  let scrimRightEl = null;
  let scrimBottomEl = null;
  let scrimLeftEl = null;
  let spotlightEl = null;
  let targetTagEl = null;
  let popoverEl = null;

  let active = false;
  let currentIdx = 0;
  let maxUnlockedIdx = 0;
  let committed = false;
  let steps = [];
  let completedStepIds = new Set();
  let stepTaskState = {};
  let savedView = null;
  let repositionRaf = 0;
  let scrollSettleTimer = null;
  let autoAdvanceTimer = null;
  let stepAbortCtrl = null;
  let modalObserver = null;
  let keyListenerBound = false;
  let resizeScrollBound = false;
  let storageListenerBound = false;
  let triggerBtnEl = null;
  let activeSubHighlightEls = [];
  let activeFocusEls = [];
  let activeElevatedEls = [];
  let duckTimer = null;
  let ducked = false;
  let liveWatching = false;
  let duckListenAbort = null;
  let step3BaselineKpi = null;
  let step3LatestKpi = null;
  let step3AutoScrolledFloorplan = false;
  let step2BaselineKpi = null;
  let step2LatestKpi = null;
  let step6ThresholdDiff = null;
  let step6SliceDiff = null;
  let opsAgentPending = false;
  let readerFindPending = false;
  let readerRepairPending = false;
  let internalStaffVerified = false;
  let internalGateOpen = false;
  let internalVerifyInFlight = false;

  function escapeHtml(s) {
    return String(s ?? "")
      .replace(/&/g, "&amp;")
      .replace(/</g, "&lt;")
      .replace(/>/g, "&gt;")
      .replace(/"/g, "&quot;")
      .replace(/'/g, "&#39;");
  }

  function formatRichText(s) {
    return escapeHtml(s).replace(/`([^`]+)`/g, '<mark class="tour-kw">$1</mark>');
  }

  function isMobileViewport() {
    return window.innerWidth < 1024;
  }

  function isNarrowSheetViewport() {
    return window.innerWidth < 768;
  }

  function isTypingTarget(el) {
    if (!el) return false;
    const tag = (el.tagName || "").toUpperCase();
    return tag === "INPUT" || tag === "TEXTAREA" || tag === "SELECT" || el.isContentEditable;
  }

  function getTourMode() {
    const raw = bridge?.getSiteSetting?.("tour_mode", "complex");
    return raw === "easy" ? "easy" : "complex";
  }

  function isComplexMode() {
    return getTourMode() === "complex";
  }

  function readTourStorage() {
    try {
      return window.localStorage?.getItem(TOUR_STORAGE_KEY) || "";
    } catch {
      return "";
    }
  }

  function writeTourStorage(val) {
    try {
      window.localStorage?.setItem(TOUR_STORAGE_KEY, val);
    } catch {
      // Ignore private mode / quota errors
    }
  }

  function clearTourStorage() {
    try {
      window.localStorage?.removeItem(TOUR_STORAGE_KEY);
    } catch {
      // Ignore private mode / quota errors
    }
  }

  function hasEverCompletedTour() {
    try {
      if (window.localStorage?.getItem(TOUR_EVER_COMPLETED_KEY) === "1") return true;
      if (window.localStorage?.getItem(TOUR_STORAGE_KEY) === "completed") {
        window.localStorage?.setItem(TOUR_EVER_COMPLETED_KEY, "1");
        return true;
      }
      return false;
    } catch {
      return false;
    }
  }

  function markEverCompletedTour() {
    try {
      window.localStorage?.setItem(TOUR_EVER_COMPLETED_KEY, "1");
    } catch {
      // Ignore storage errors
    }
  }

  function isInternalStaff() {
    if (internalStaffVerified) return true;
    try {
      if (window.sessionStorage?.getItem(TOUR_INTERNAL_SESSION_KEY) === "1") {
        internalStaffVerified = true;
        return true;
      }
    } catch {
      // Ignore storage errors
    }
    return false;
  }

  function setInternalStaffVerified() {
    internalStaffVerified = true;
    internalGateOpen = false;
    try {
      window.sessionStorage?.setItem(TOUR_INTERNAL_SESSION_KEY, "1");
    } catch {
      // Ignore storage errors
    }
    if (active && steps.length) {
      renderStepContent(steps[currentIdx], currentIdx);
      positionStepVisuals(steps[currentIdx]);
    }
  }

  async function probeInternalStaffStatus() {
    if (isInternalStaff()) return true;
    try {
      const resp = await fetch("/api/our/auth/status", {
        credentials: "same-origin",
        cache: "no-store",
      });
      if (resp.ok) {
        const data = await resp.json();
        if (data?.authenticated) {
          setInternalStaffVerified();
          return true;
        }
      }
    } catch {
      // Ignore network errors
    }
    // If this device already has a saved verified team token, silently confirm it once
    let savedTok = "";
    try {
      savedTok = (window.localStorage?.getItem(SAVED_INTERNAL_TOKEN_KEY) || "").trim();
    } catch {
      savedTok = "";
    }
    if (!savedTok) return false;
    try {
      const resp = await fetch("/api/tour/internal-skip-verify", {
        method: "POST",
        credentials: "same-origin",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ token: savedTok }),
      });
      if (resp.ok) {
        const data = await resp.json();
        if (data?.internal) {
          setInternalStaffVerified();
          return true;
        }
      }
    } catch {
      // Ignore network errors
    }
    return false;
  }

  function isElementMeaningfullyInViewport(el) {
    if (!el || !isElementVisible(el)) return false;
    const rect = el.getBoundingClientRect();
    const { safeTop, safeBottom } = getSafeBounds();
    const overlapTop = Math.max(rect.top, safeTop - 12);
    const overlapBottom = Math.min(rect.bottom, safeBottom + 12);
    const visibleH = Math.max(0, overlapBottom - overlapTop);
    const minNeeded = Math.min(120, Math.max(48, rect.height * 0.35));
    return visibleH >= minNeeded;
  }

  function hasForceQueryParam() {
    try {
      const sp = new URLSearchParams(window.location.search || "");
      return sp.get("tour") === "1";
    } catch {
      return false;
    }
  }

  function ensureTaskBag(stepId) {
    if (!stepTaskState[stepId] || typeof stepTaskState[stepId] !== "object") {
      stepTaskState[stepId] = {};
    }
    return stepTaskState[stepId];
  }

  function isOurStepAllDone(bag) {
    if (!bag || typeof bag !== "object") return false;
    const ourDone = Boolean(
      bag.ourDone || (Number(bag.ourActiveMs || 0) >= 5000 && Number(bag.ourInteractions || 0) >= 1)
    );
    if (!settingOn("show_evolution_reports_entry", true)) {
      return ourDone;
    }
    return Boolean(ourDone && bag.visitedEvolution && bag.readRequiredReport && bag.readOtherReport);
  }

  function mergeOurTaskMonotonic(localOur, remoteOur) {
    if (!remoteOur || typeof remoteOur !== "object") return;
    localOur.enteredOur = Boolean(localOur.enteredOur || remoteOur.enteredOur);
    localOur.ourActiveMs = Math.max(Number(localOur.ourActiveMs) || 0, Number(remoteOur.ourActiveMs) || 0);
    localOur.ourInteractions = Math.max(
      Number(localOur.ourInteractions) || 0,
      Number(remoteOur.ourInteractions) || 0
    );
    localOur.ourDone = Boolean(
      localOur.ourDone ||
        remoteOur.ourDone ||
        (localOur.ourActiveMs >= 5000 && localOur.ourInteractions >= 1)
    );
    localOur.visitedEvolution = Boolean(localOur.visitedEvolution || remoteOur.visitedEvolution);
    localOur.readRequiredReport = Boolean(localOur.readRequiredReport || remoteOur.readRequiredReport);
    localOur.readOtherReport = Boolean(localOur.readOtherReport || remoteOur.readOtherReport);
    if (remoteOur.otherReportName) localOur.otherReportName = remoteOur.otherReportName;
  }

  function saveProgress() {
    if (!active || !steps.length) return;
    try {
      const existing = readProgress();
      if (existing?.stepTasks?.["our-workbench"]) {
        mergeOurTaskMonotonic(ensureTaskBag("our-workbench"), existing.stepTasks["our-workbench"]);
      }
      const curStep = steps[currentIdx];
      window.localStorage?.setItem(
        TOUR_PROGRESS_KEY,
        JSON.stringify({
          mode: getTourMode(),
          committed: Boolean(committed),
          idx: currentIdx,
          activeStepId: curStep?.id || "",
          maxUnlockedIdx: Math.max(currentIdx, maxUnlockedIdx),
          done: Array.from(completedStepIds),
          stepTasks: stepTaskState,
          savedView: savedView || null,
          total: steps.length,
          saved_at: Date.now(),
        })
      );
    } catch {
      // Ignore private mode / quota errors
    }
  }

  function readProgress() {
    try {
      const raw = window.localStorage?.getItem(TOUR_PROGRESS_KEY);
      if (!raw) return null;
      const parsed = JSON.parse(raw);
      if (!parsed || typeof parsed.idx !== "number") return null;
      const ageMs = Date.now() - Number(parsed.saved_at || 0);
      // In Complex Mode, committed progress NEVER expires until the user finishes the whole tour
      const isComplexSnapshot = parsed.mode === "complex" && Boolean(parsed.committed);
      if (!isComplexSnapshot && (!Number.isFinite(ageMs) || ageMs > 12 * 60 * 60 * 1000)) {
        clearProgress();
        return null;
      }
      return {
        mode: parsed.mode === "easy" ? "easy" : "complex",
        committed: Boolean(parsed.committed),
        idx: Math.max(0, Number(parsed.idx) || 0),
        activeStepId: typeof parsed.activeStepId === "string" ? parsed.activeStepId : "",
        maxUnlockedIdx: Math.max(0, Number(parsed.maxUnlockedIdx) || Number(parsed.idx) || 0),
        done: Array.isArray(parsed.done) ? parsed.done.map(String) : [],
        stepTasks:
          parsed.stepTasks && typeof parsed.stepTasks === "object" ? parsed.stepTasks : {},
        savedView:
          parsed.savedView && typeof parsed.savedView === "object" ? parsed.savedView : null,
        ourStepReadyForStep9: Boolean(parsed.ourStepReadyForStep9),
      };
    } catch {
      return null;
    }
  }

  function clearProgress() {
    try {
      window.localStorage?.removeItem(TOUR_PROGRESS_KEY);
    } catch {
      // Ignore storage errors
    }
  }

  function settingOn(key, fallback = true) {
    if (!bridge || typeof bridge.getSiteSetting !== "function") return fallback;
    return Boolean(bridge.getSiteSetting(key, fallback));
  }

  function getEnabledStepIds() {
    const raw = bridge?.getSiteSetting?.("visible_tour_steps", null);
    if (!Array.isArray(raw) || raw.length === 0) return null;
    return new Set(raw.map(String));
  }

  function isElementVisible(el) {
    if (!el) return false;
    if (el.classList.contains("setting-hidden") || el.classList.contains("hidden")) return false;
    const style = window.getComputedStyle(el);
    if (style.display === "none" || style.visibility === "hidden" || style.opacity === "0") return false;
    const rect = el.getBoundingClientRect();
    return rect.width > 4 && rect.height > 4;
  }

  function clearSubHighlights() {
    activeSubHighlightEls.forEach((el) => el.classList.remove("tour-sub-highlight"));
    activeSubHighlightEls = [];
    clearFocusHighlight();
  }

  function clearFocusHighlight() {
    activeFocusEls.forEach((el) => el.classList.remove("tour-sub-focus"));
    activeFocusEls = [];
  }

  function clearElevatedElements() {
    activeElevatedEls.forEach((el) => el.classList.remove("tour-kpi-elevate"));
    activeElevatedEls = [];
    document.body.classList.remove("tour-has-elevated-kpi");
  }

  function applyElevatedElements(step) {
    clearElevatedElements();
    if (!isComplexMode() || !step?.elevateSelectors?.length) return;
    step.elevateSelectors.forEach((sel) => {
      try {
        document.querySelectorAll(sel).forEach((el) => {
          if (isElementVisible(el)) {
            el.classList.add("tour-kpi-elevate");
            activeElevatedEls.push(el);
          }
        });
      } catch {
        // Ignore invalid selector
      }
    });
    if (activeElevatedEls.length > 0) {
      document.body.classList.add("tour-has-elevated-kpi");
    }
  }

  function applySubHighlights(step) {
    clearSubHighlights();
    const selectors = step?.subTargets || [];
    const seen = new Set();
    selectors.forEach((sel) => {
      try {
        document.querySelectorAll(sel).forEach((el) => {
          if (!seen.has(el) && isElementVisible(el)) {
            seen.add(el);
            el.classList.add("tour-sub-highlight");
            activeSubHighlightEls.push(el);
          }
        });
      } catch {
        // Ignore invalid selector
      }
    });
  }

  function highlightFocusSelector(selector, { scroll = false } = {}) {
    clearFocusHighlight();
    if (!selector) return;
    try {
      const els = Array.from(document.querySelectorAll(selector)).filter(isElementVisible);
      els.forEach((el) => {
        el.classList.add("tour-sub-focus");
        activeFocusEls.push(el);
      });
      if (scroll && els[0]) {
        els[0].scrollIntoView({ behavior: "smooth", block: "nearest", inline: "nearest" });
      }
    } catch {
      // Ignore invalid selector
    }
  }

  function countVisibleModels() {
    return document.querySelectorAll("#modelSwitch .seg-btn:not(.setting-hidden)").length;
  }

  function countVisibleBenchPills() {
    return document.querySelectorAll("#modelBenchStrip .bench-pill:not(.setting-hidden)").length;
  }

  function formatDeltaNum(before, after, unit = "", digits = 0) {
    if (before === null || before === undefined || after === null || after === undefined) {
      return { text: "—", cls: "is-flat" };
    }
    const diff = Number((after - before).toFixed(digits));
    if (Math.abs(diff) < 1e-9) {
      return { text: "持平", cls: "is-flat" };
    }
    const sign = diff > 0 ? "+" : "";
    return {
      text: `${sign}${digits > 0 ? diff.toFixed(digits) : diff}${unit}`,
      cls: diff > 0 ? "is-up" : "is-down",
    };
  }

  function renderKpiDiffCardHtml(title, before, after, extraNote = "") {
    if (!before || !after) return "";
    const occD = formatDeltaNum(before.occupancyPct, after.occupancyPct, "%", 1);
    const accD = formatDeltaNum(before.accuracyPct, after.accuracyPct, "pp", 1);
    const tkD = formatDeltaNum(before.totalTickets, after.totalTickets, "", 0);
    const pendD = formatDeltaNum(before.pendingTickets, after.pendingTickets, "", 0);
    const remD = formatDeltaNum(before.remindersSent, after.remindersSent, "", 0);

    const accBeforeStr = before.accuracyPct === null ? "--" : `${before.accuracyPct.toFixed(1)}%`;
    const accAfterStr = after.accuracyPct === null ? "--" : `${after.accuracyPct.toFixed(1)}%`;
    const occChanged = occD.cls !== "is-flat";
    const accChanged = accD.cls !== "is-flat";
    const tkChanged = tkD.cls !== "is-flat" || pendD.cls !== "is-flat";
    const remChanged = remD.cls !== "is-flat";

    return `
      <div class="tour-kpi-diff">
        <div class="tour-kpi-diff-head">
          <strong>${escapeHtml(title)}</strong>
          ${extraNote ? `<span class="mono">${escapeHtml(extraNote)}</span>` : ""}
        </div>
        <div class="tour-kpi-diff-grid">
          <div class="tour-kpi-cell${occChanged ? " is-changed" : ""}">
            <span class="tour-kpi-lbl">系统预约率</span>
            <span class="tour-kpi-vals mono">${before.occupancyPct.toFixed(1)}% → ${after.occupancyPct.toFixed(1)}%</span>
            <span class="tour-kpi-delta ${occD.cls}">${escapeHtml(occD.text)}</span>
          </div>
          <div class="tour-kpi-cell${accChanged ? " is-changed" : ""}">
            <span class="tour-kpi-lbl">视觉感知精度</span>
            <span class="tour-kpi-vals mono">${accBeforeStr} → ${accAfterStr}</span>
            <span class="tour-kpi-delta ${accD.cls}">${escapeHtml(accD.text)}</span>
          </div>
          <div class="tour-kpi-cell${tkChanged ? " is-changed" : ""}">
            <span class="tour-kpi-lbl">工单数（待核验 / 累计）</span>
            <span class="tour-kpi-vals mono">${before.pendingTickets}/${before.totalTickets} → ${after.pendingTickets}/${after.totalTickets}</span>
            <span class="tour-kpi-delta ${tkD.cls}">累计 ${escapeHtml(tkD.text)} · 待核 ${escapeHtml(pendD.text)}</span>
          </div>
          <div class="tour-kpi-cell${remChanged ? " is-changed" : ""}">
            <span class="tour-kpi-lbl">信息中心只读提醒</span>
            <span class="tour-kpi-vals mono">${before.remindersSent} → ${after.remindersSent}</span>
            <span class="tour-kpi-delta ${remD.cls}">${escapeHtml(remD.text)}</span>
          </div>
        </div>
      </div>
    `;
  }

  function getStepTasks(step) {
    if (!step || !isComplexMode() || typeof step.getComplexTasks !== "function") {
      return [];
    }
    return step.getComplexTasks();
  }

  function isStepComplete(step) {
    if (!step) return true;
    if (!isComplexMode()) return true;
    if (step.id === "welcome" || !step.target) return true;
    const tasks = getStepTasks(step);
    if (!tasks.length) return completedStepIds.has(step.id);
    return tasks.every((t) => Boolean(t.done));
  }

  function canClose() {
    if (!active) return true;
    if (!isComplexMode()) return true;
    if (hasEverCompletedTour() || isInternalStaff()) return true;
    return currentIdx === 0 && !committed;
  }

  function syncStepCompletion(step, idx, { customMsg = null, allowAutoAdvance = false } = {}) {
    if (!step) return false;
    const doneNow = isStepComplete(step);
    if (doneNow) {
      completedStepIds.add(step.id);
      if (idx + 1 > maxUnlockedIdx) {
        maxUnlockedIdx = Math.min(steps.length - 1, idx + 1);
      }
    }
    updateStepLiveUi(step, idx, customMsg);
    saveProgress();

    if (
      doneNow &&
      allowAutoAdvance &&
      !isComplexMode() &&
      step.autoAdvanceMs > 0 &&
      idx < steps.length - 1
    ) {
      if (autoAdvanceTimer) clearTimeout(autoAdvanceTimer);
      autoAdvanceTimer = setTimeout(() => {
        if (active && currentIdx === idx) {
          goTo(idx + 1);
        }
      }, step.autoAdvanceMs);
    }
    return doneNow;
  }

  function buildSteps() {
    const complex = isComplexMode();
    const mobile = isMobileViewport();
    const showFeedback = settingOn("show_feedback_entry", true);
    const showHighlights = settingOn("show_timeline_highlights", true);
    const showImgSrc = settingOn("show_image_source_switch", true);
    const showBench = settingOn("show_model_bench_strip", true);
    const showGt = settingOn("show_gt_comparison", true);
    const showThresholds = settingOn("show_threshold_controls", true);
    const showLocate = settingOn("show_locate_seat_btn", true);
    const showRealEnv = settingOn("show_real_env_assumption", true);
    const showEvoReports = settingOn("show_evolution_reports_entry", true);

    const step4Items = [
      {
        label: complex ? "自适应局部放大（3 处）" : "自适应局部放大",
        desc: complex
          ? "在`实景画面`中任意选择 `3 个不同位置`（PC 单击 / 触屏双击）放大细节，再次点击或按 `Esc` 复原。"
          : "点击`实景画面`任意座位（PC 单击 / 触屏双击），系统按景深自动放大细节，再次点击或按 `Esc` 复原。",
        focusSelector: "#cameraStage",
      },
      {
        label: "ROI 与目标检测框开关",
        desc: "勾选/取消右上角 `ROI 区域` 与 `目标检测框`，直观分辨有人 / 仅物品 / 空座 / 异常预警。",
        focusSelector: ".panel-camera .toggle-group",
      },
    ];
    if (showImgSrc || showBench) {
      const parts = [];
      if (showImgSrc) parts.push("切换 `原始去水印 / AI 修复版` 画面源");
      if (showBench) parts.push("点击底部对比条切换并对比各档位`真值评测准确率`与速度");
      step4Items.push({
        label: "多版本与评测辅助",
        desc: `支持${parts.join("，并")}。`,
        focusSelector: showBench ? "#modelBenchStrip" : "#imageSourceSwitch",
      });
    }

    const step5Items = [
      {
        label: "108 座双区实时融合",
        desc: "左侧为`西侧 6 人长桌（025–108）`，右侧为`东侧靠窗卡座（001–024）`，同步展示预约态与覆盖分级。",
        focusSelector: "#floorplanGrid",
      },
      {
        label: complex ? "点开 2 个不同座位查轨迹" : "点击任意座位查轨迹",
        desc: complex
          ? "依次点击高亮区中 `2 个不同座位格子`，弹出当日可见预约排期（`booked_slots`）与近期逐帧变化。"
          : "点击高亮区中任意一个`座位格子`，弹出当日可见预约排期（`booked_slots`）与近期逐帧变化。",
        focusSelector: "#floorplanGrid .seat-cell",
      },
    ];
    if (showGt) {
      step5Items.push({
        label: "真值对错圆点",
        desc: "监控座右下角`绿/红圆点`实时对照当前视觉档位与人工真值是否一致。",
        focusSelector: "#coverageLegend",
      });
    }

    const step6Items = [];
    if (showThresholds) {
      step6Items.push({
        label: "自定义预警阈值 & 观察实时变化",
        desc: "点击 `自定义 ▾` 修改人占座、物品占座或未用/久离分钟数并点 `应用并重算`，直接观察工单数与信息中心提醒数变化。",
        focusSelector: "#thresholdBox",
      });
    }
    step6Items.push(
      {
        label: showLocate ? "证据原图 & 定位座位" : "单座证据原图",
        desc: showLocate
          ? "每张工单附带单座证据原图；点击 `定位座位` 会高亮平面图并自动放大实景画面对应 ROI。"
          : "每张工单附带清晰单座局部证据原图，辅助馆员核验桌面物品与在座状态。",
        focusSelector: "#ticketList .ticket-card:first-child",
      },
      {
        label: "可撤回人机协同终审",
        desc: "支持 `确认异常并处置` / `忽略` / `误报驳回` 且均可撤回；切换筛选标签可查看各状态工单。",
        focusSelector: "#ticketFilterBar",
      }
    );

    const step9Items = [
      {
        label: "自然语言多条件找座",
        desc: "点击上方`找座快捷提问`或输入需求，等待 AI 流式规划并生成推荐座位卡片。",
        focusSelector: ".panel-reader-chat .quick-prompts",
      },
      {
        label: "仿交我办实时选座图",
        desc: "推荐卡片出现后，点 `前往预约 · 选座图` 查看全绿/绿黄/全黄的实时排期平面图（一期只读不代下单）。",
        focusSelector: "#readerChatFeed",
      },
      {
        label: "设施/环境异常报修",
        desc: "点击橙色 `⚡ 报修 019 号座插座故障` 或描述故障，等待中台大模型审核并派发馆员工单。",
        focusSelector: ".prompt-chip-report",
      },
    ];
    if (showRealEnv) {
      step9Items.push({
        label: "真实环境假设演示",
        desc: "点击右上角 `真实环境假设` 按钮，悬浮播放一期真实场景下的 AI 找座流程短片。",
        focusSelector: "#btnRealEnvAssumption",
      });
    }

    const allSteps = [
      {
        id: "welcome",
        stepLabel: "",
        badge: "交互式实操引导",
        title: "欢迎体验 · 跟着高亮控件亲手操作全站功能",
        summary:
          "接下来会依次高亮页面上的真实按钮与面板，你可以直接点击、缩放、提问并查看实时反馈；悬停或点击引导窗内的功能卡片还能精准定位对应控件。",
        target: null,
        subTargets: [],
        view: null,
        prefer: "center",
        actionPrompt: "点击下方「开始动手体验」进入完整实操环节",
        targetTag: "",
        autoAdvanceMs: 0,
        items: [
          {
            label: "馆员全景监控台（/staff）",
            desc: complex
              ? "切换`视觉档位`观察四维 KPI、播放`因果时间轴` ≥20 帧、放大`实景 3 处`、点开 `2 个平面图座位`、调阈值核验`工单`、体验`运维问答`与`/our`自进化报告。"
              : "切换`视觉档位`、操控`因果时间轴`、体验`实景放大`、点击 `108 座平面图`、核验`工单`与`运维问答`。",
          },
          {
            label: "读者找座与信息中心（/reader）",
            desc: complex
              ? "完整体验`智能找座`、`仿交我办选座图`、`设施报修`、`真实环境假设`、`单向温和提醒`与真实提交`建议/Bug`。"
              : "自然语言`智能找座`、展开`仿交我办选座图`、`设施报修`派单与`单向温和提醒`。",
          },
          {
            label: complex ? "引导模式说明" : "随时退出与重看",
            desc: complex
              ? "当前为`完整实操模式`：点击开始后将逐项体验系统全部展示功能，除本步外后续禁止跳过，中途关闭网页再打开会自动续接进度。"
              : "每一步均支持直接实操或点 `下一步 →` 跳过；按 `Esc` 退出，随时点顶栏 `?` 重新打开。",
          },
        ],
      },
      {
        id: "model-switch",
        stepLabel: "视觉档位",
        badge: "实操 1 · 视觉档位",
        title: "切换视觉模型档位并观察四维 KPI 变化",
        summary:
          "顶栏内置多档位实时视觉感知切换器（基础档 + 领域微调档）。请切换不同模型，重点观察顶部「预约率、感知精度、工单数、信息中心只读提醒数」的联动变化。",
        target: "#modelSwitch",
        subTargets: ["#modelSwitch .seg-btn:not(.active)"],
        elevateSelectors: ["#kpiRibbon"],
        view: { mode: "staff", mobileTab: "camera" },
        prefer: "bottom",
        targetTag: "👆 点击切换不同模型档位并观察四维 KPI",
        actionPrompt: "请直接点击上方高亮区内的不同视觉档位，观察预约率、精度、工单数与只读提醒数变化",
        doneText: "已对比不同模型档位下的四维 KPI 变化！点击「下一步 →」继续",
        autoAdvanceMs: 1100,
        items: [
          {
            label: "多档位即时对比",
            desc: "`n / s / m / l / x` 为通用档位，绿色 `sft / xft` 为领域微调档位，点击即可无刷新切换。",
            focusSelector: "#modelSwitch",
          },
          {
            label: "观察四维 KPI 联动变化",
            desc: "切换档位时重点对比顶部`系统预约率`、`视觉感知精度`、`待核验工单数`与`信息中心只读提醒数`变化。",
            focusSelector: "#kpiRibbon",
          },
        ],
        onEnter: () => {
          const bag = ensureTaskBag("model-switch");
          if (!Array.isArray(bag.switchedModels)) bag.switchedModels = [];
          const snap = bridge?.getKpiSnapshot?.();
          if (isComplexMode() && snap && snap.pos < 50 && snap.totalTickets === 0) {
            // Jump to afternoon peak (14:50) so switching models visibly shifts accuracy, tickets & reminders
            bridge?.jumpToPos?.(80);
          } else {
            step2BaselineKpi = snap || null;
            step2LatestKpi = snap || null;
          }
        },
        getComplexTasks: () => {
          const bag = ensureTaskBag("model-switch");
          const switched = Array.isArray(bag.switchedModels) ? bag.switchedModels : [];
          const visibleCnt = countVisibleModels();
          const required = visibleCnt <= 1 ? 0 : visibleCnt === 2 ? 1 : 2;
          return [
            {
              id: "switch_model",
              label:
                required === 0
                  ? "当前仅开放 1 个档位（已自动完成）"
                  : `切换至少 ${required} 个不同视觉档位并观察四维 KPI 变化（${Math.min(
                      switched.length,
                      required
                    )} / ${required}）`,
              done: required === 0 || switched.length >= required,
              focusSelector: "#modelSwitch",
            },
          ];
        },
        renderExtraHtml: () => {
          if (!isComplexMode() || !step2BaselineKpi || !step2LatestKpi) return "";
          if (step2BaselineKpi.activeModel === step2LatestKpi.activeModel) {
            return `<div class="tour-kpi-hint">💡 切换任意其他模型档位后，此处将实时对照 <b>预约率 / 精度 / 工单数 / 只读提醒数</b> 的精确变化。</div>`;
          }
          return renderKpiDiffCardHtml(
            "模型切换 · 四维 KPI 实时对照",
            step2BaselineKpi,
            step2LatestKpi,
            `${step2BaselineKpi.activeModelShort} → ${step2LatestKpi.activeModelShort}`
          );
        },
        bindAction: (signal, onDone) => {
          const el = document.getElementById("modelSwitch");
          if (!el) return;
          el.addEventListener(
            "click",
            (e) => {
              if (e.target?.closest?.(".seg-btn") && !isComplexMode()) {
                onDone("已切换视觉档位！");
              }
            },
            { signal }
          );
        },
      },
      {
        id: "timeline",
        stepLabel: "因果回放",
        badge: "实操 2 · 因果回放",
        title: complex
          ? "操控时间轴、播放全天 ≥20 帧并观察全景与 KPI 变化"
          : "操控全天实景时间轴与高光剧本",
        summary: complex
          ? "基于 2026-10-29 主馆 C200 东区 175 帧全天实景（每 5 分钟一帧）。请完整体验播放全天（至少观看 20 帧实景画面与平面图动态演化）、逐帧/倍速、拖动进度条与高光节点，观察不同时间切片四维 KPI 变化。"
          : "基于 2026-10-29 主馆 C200 东区 175 帧全天实景（每 5 分钟一帧），严格因果推演、零未来数据泄露。",
        target: ".timeline-bar",
        subTargets: showHighlights
          ? ["#btnPlay", "#speedSelect", "#frameSlider", "#highlightsStrip"]
          : ["#btnPlay", "#speedSelect", "#frameSlider"],
        elevateSelectors: ["#kpiRibbon"],
        view: { mode: "staff", mobileTab: "camera" },
        prefer: "bottom",
        targetTag: complex
          ? "👆 播放全天 ≥20 帧并体验倍速 / 滑块 / 高光节点"
          : showHighlights
          ? "👆 点高光节点或播放/拖动进度条"
          : "👆 点播放或拖动时间轴",
        actionPrompt: complex
          ? showHighlights
            ? "请点击「▶ 播放全天」观看至少 20 帧实景与平面图变化（可调 4x 加速），并体验逐帧/倍速、拖动进度条与高光剧本"
            : "请点击「▶ 播放全天」观看至少 20 帧实景与平面图变化（可调 4x 加速），并体验逐帧/倍速与拖动进度条"
          : showHighlights
          ? "请点击右侧任意高光剧本（如「14:45 下午高峰」），或点击「▶ 播放全天」/ 拖动进度条"
          : "请点击「▶ 播放全天」、切帧按钮或拖动时间轴进度条",
        doneText: complex
          ? "已完整体验全天因果回放并观察不同时间切片四维 KPI 变化！点击「下一步 →」继续"
          : "已触发全天因果时间轴！画面与四维 KPI 已同步更新",
        autoAdvanceMs: 1200,
        items: [
          {
            label: complex ? "播放全天 ≥20 帧（实时观摩画面与平面图）" : "播放与倍速控制",
            desc: complex
              ? "点击 `▶ 播放全天` 后遮罩会自动收起，让你清晰观察`实景感知画面`、`108 座平面图`与`四维 KPI`连续演化（可切 `4x` 加速）。"
              : "点击 `▶ 播放全天`、`◀ / ▶` 逐帧切换或调节 `1x / 2x / 4x` 倍速与拖动进度条。",
            focusSelector: "#btnPlay",
          },
          ...(complex
            ? [
                {
                  label: "逐帧微调、倍速与进度条切片",
                  desc: "体验 `◀ / ▶` 或 `1x / 2x / 4x` 倍速，并拖动时间轴滑块对比不同时间切片的`预约率 / 精度 / 工单 / 提醒`变化。",
                  focusSelector: "#frameSlider",
                },
              ]
            : []),
          ...(showHighlights
            ? [
                {
                  label: "典型异常高光直达",
                  desc: "点击 `08:05 清晨开馆`、`11:27 留物`、`14:45 下午高峰` 等胶囊一键跳转关键场景。",
                  focusSelector: "#highlightsStrip",
                },
              ]
            : []),
        ],
        onEnter: () => {
          const snap = bridge?.getKpiSnapshot?.();
          step3BaselineKpi = snap || null;
          step3LatestKpi = snap || null;
          step3AutoScrolledFloorplan = false;
        },
        onExit: () => {
          setLiveWatch(false);
          bridge?.stopPlay?.();
        },
        getComplexTasks: () => {
          const bag = ensureTaskBag("timeline");
          const played = Math.max(0, Number(bag.playedFrames) || 0);
          const camPlayed = Math.max(0, Number(bag.playedCameraFrames) || 0);
          const fpPlayed = Math.max(0, Number(bag.playedFloorplanFrames) || 0);
          const tasks = [
            {
              id: "play_camera_frames",
              label: `播放全天观摩「实景感知画面」演化 ≥ ${PLAY_MIN_CAMERA_FRAMES} 帧（${Math.min(
                camPlayed,
                PLAY_MIN_CAMERA_FRAMES
              )} / ${PLAY_MIN_CAMERA_FRAMES} 帧）`,
              done: camPlayed >= PLAY_MIN_CAMERA_FRAMES,
              focusSelector: "#btnPlay",
            },
            {
              id: "play_floorplan_frames",
              label: `播放全天观摩「108 座实时态势平面图」演化 ≥ ${PLAY_MIN_FLOORPLAN_FRAMES} 帧（${Math.min(
                fpPlayed,
                PLAY_MIN_FLOORPLAN_FRAMES
              )} / ${PLAY_MIN_FLOORPLAN_FRAMES} 帧 · 总播 ${Math.min(played, PLAY_MIN_FRAMES)}/${PLAY_MIN_FRAMES}）`,
              done: fpPlayed >= PLAY_MIN_FLOORPLAN_FRAMES && played >= PLAY_MIN_FRAMES,
              focusSelector: "#floorplanGrid",
            },
            {
              id: "step_or_speed",
              label: "点击 ◀ / ▶ 逐帧切换或调节 1x / 2x / 4x 播放倍速",
              done: Boolean(bag.stepOrSpeed),
              focusSelector: ".playback-group",
            },
            {
              id: "scrub_slider",
              label: "拖动时间轴进度条切换不同时间切片",
              done: Boolean(bag.scrubSlider),
              focusSelector: "#frameSlider",
            },
          ];
          if (showHighlights && document.querySelectorAll("#highlightsStrip .hl-chip").length > 0) {
            tasks.push({
              id: "highlight_chip",
              label: "点击右侧任意高光剧本胶囊（如 14:45 下午高峰）",
              done: Boolean(bag.highlightChip),
              focusSelector: "#highlightsStrip",
            });
          }
          return tasks;
        },
        renderExtraHtml: () => {
          if (!isComplexMode() || !step3BaselineKpi || !step3LatestKpi) return "";
          if (step3BaselineKpi.pos === step3LatestKpi.pos) {
            return `<div class="tour-kpi-hint">💡 播放或切换任意时间切片后，此处将实时展示不同时刻 <b>预约率 / 精度 / 工单数 / 只读提醒数</b> 的真实变化。</div>`;
          }
          return renderKpiDiffCardHtml(
            "不同时间切片 · 四维 KPI 实时对照",
            step3BaselineKpi,
            step3LatestKpi,
            `${step3BaselineKpi.timeLabel} (#${step3BaselineKpi.pos + 1}) → ${step3LatestKpi.timeLabel} (#${step3LatestKpi.pos + 1})`
          );
        },
        bindAction: (signal, onDone) => {
          const bar = document.querySelector(".timeline-bar");
          if (!bar) return;
          bar.addEventListener(
            "click",
            (e) => {
              if (!isComplexMode()) {
                if (e.target?.closest?.(".hl-chip, #btnPlay, #btnPrev, #btnNext")) {
                  onDone("已切换实景时刻！");
                }
                return;
              }
              if (e.target?.closest?.("#btnPrev, #btnNext")) {
                const bag = ensureTaskBag("timeline");
                bag.stepOrSpeed = true;
                syncStepCompletion(steps[currentIdx], currentIdx);
              }
            },
            { signal }
          );
          document.getElementById("speedSelect")?.addEventListener(
            "change",
            () => {
              if (!isComplexMode()) return;
              const bag = ensureTaskBag("timeline");
              bag.stepOrSpeed = true;
              syncStepCompletion(steps[currentIdx], currentIdx);
            },
            { signal }
          );
          document.getElementById("frameSlider")?.addEventListener(
            "change",
            () => {
              if (!isComplexMode()) {
                onDone("已定位至新时刻！");
                return;
              }
              const bag = ensureTaskBag("timeline");
              bag.scrubSlider = true;
              syncStepCompletion(steps[currentIdx], currentIdx);
            },
            { signal }
          );
        },
      },
      {
        id: "camera",
        stepLabel: "实景感知",
        badge: "实操 3 · 实景感知",
        title: complex ? "实景画面自适应放大（3 处）与叠加层全体验" : "实景画面自适应放大与叠加层",
        summary: complex
          ? "实时叠加全区座位 ROI、检测框与异常告警。请在画面中点击放大至少 3 个不同位置（PC 单击 / 触屏双击），并体验 ROI、检测框、画面源与评测对比条。"
          : "实时叠加全区座位 ROI、检测框与异常告警，并支持按景深对远近排座位自适应局部放大核验。",
        target: ".panel-camera",
        subTargets: [
          ...(showImgSrc ? ["#imageSourceSwitch"] : []),
          ".panel-camera .chip-toggle",
          "#cameraStage",
          ...(showBench ? ["#modelBenchStrip"] : []),
        ],
        view: { mode: "staff", mobileTab: "camera" },
        prefer: "right",
        targetTag: complex ? "👆 在实景图放大 3 个不同位置并体验叠加开关" : "👆 点击画面放大，或点右上角开关",
        actionPrompt: complex
          ? "请在实景画面中依次放大 3 个不同位置（PC 单击 / 触屏双击），并体验右上角开关及底部评测对比条"
          : "请直接点击高亮实景画面中的任意座位放大细节，或切换右上角 ROI / 检测框开关",
        doneText: complex
          ? "已完整体验实景画面 3 处自适应放大与全部叠加控制！点击「下一步 →」继续"
          : "很棒！你可以继续缩放观察，看完点击「下一步 →」",
        autoAdvanceMs: 0,
        items: step4Items,
        getComplexTasks: () => {
          const bag = ensureTaskBag("camera");
          const spots = Array.isArray(bag.zoomSpots) ? bag.zoomSpots : [];
          const tasks = [
            {
              id: "zoom_3_spots",
              label: `点击实景画面放大 ${ZOOM_MIN_SPOTS} 个任意不同位置（${Math.min(
                spots.length,
                ZOOM_MIN_SPOTS
              )} / ${ZOOM_MIN_SPOTS}）`,
              done: spots.length >= ZOOM_MIN_SPOTS,
              focusSelector: "#cameraStage",
            },
            {
              id: "toggle_roi",
              label: "勾选 / 取消右上角「ROI 区域」开关",
              done: Boolean(bag.toggleRoi),
              focusSelector: "#chkRoi",
            },
            {
              id: "toggle_bbox",
              label: "勾选 / 取消右上角「目标检测框」开关",
              done: Boolean(bag.toggleBbox),
              focusSelector: "#chkBbox",
            },
          ];
          if (showImgSrc && isElementVisible(document.getElementById("imageSourceSwitch"))) {
            tasks.push({
              id: "switch_img_src",
              label: "切换一次「原始去水印 / AI 修复版」画面源",
              done: Boolean(bag.switchImgSrc),
              focusSelector: "#imageSourceSwitch",
            });
          }
          if (
            showBench &&
            isElementVisible(document.getElementById("modelBenchStrip")) &&
            countVisibleBenchPills() >= 2
          ) {
            tasks.push({
              id: "bench_strip",
              label: "点击底部模型真值评测对比条任意档位卡片",
              done: Boolean(bag.benchStrip),
              focusSelector: "#modelBenchStrip",
            });
          }
          return tasks;
        },
        bindAction: (signal, onDone) => {
          document.getElementById("cameraStage")?.addEventListener(
            "click",
            () => {
              if (!isComplexMode()) onDone("已触发实景自适应局部放大！");
            },
            { signal }
          );
          document.getElementById("chkRoi")?.addEventListener(
            "change",
            () => {
              if (!isComplexMode()) {
                onDone("已切换画面叠加层显示！");
                return;
              }
              ensureTaskBag("camera").toggleRoi = true;
              syncStepCompletion(steps[currentIdx], currentIdx);
            },
            { signal }
          );
          document.getElementById("chkBbox")?.addEventListener(
            "change",
            () => {
              if (!isComplexMode()) {
                onDone("已切换画面叠加层显示！");
                return;
              }
              ensureTaskBag("camera").toggleBbox = true;
              syncStepCompletion(steps[currentIdx], currentIdx);
            },
            { signal }
          );
          document.getElementById("imageSourceSwitch")?.addEventListener(
            "click",
            (e) => {
              const btn = e.target?.closest?.(".seg-btn");
              if (!btn) return;
              if (!isComplexMode()) {
                onDone("已切换画面源版本！");
                return;
              }
              if (btn.classList.contains("active")) return;
              ensureTaskBag("camera").switchImgSrc = true;
              syncStepCompletion(steps[currentIdx], currentIdx);
            },
            { signal, capture: true }
          );
          document.getElementById("modelBenchStrip")?.addEventListener(
            "click",
            (e) => {
              const btn = e.target?.closest?.(".bench-pill");
              if (!btn) return;
              if (!isComplexMode()) return;
              if (btn.classList.contains("active")) return;
              ensureTaskBag("camera").benchStrip = true;
              syncStepCompletion(steps[currentIdx], currentIdx);
            },
            { signal, capture: true }
          );
        },
      },
      {
        id: "floorplan",
        stepLabel: "108 座平面图",
        badge: "实操 4 · 108 座平面图",
        title: complex ? "点击 108 座实时态势平面图点开 2 个不同座位" : "点击 108 座实时态势平面图查轨迹",
        summary: complex
          ? "将实景视觉感知与交我办预约态融合渲染到 108 座平面图，请在平面图中点开 2 个不同座位查看当日预约排期与逐帧状态轨迹。"
          : "将实景视觉感知与交我办预约态融合渲染到 108 座平面图，点任意座位可下钻完整当日排期与逐帧轨迹。",
        target: ".panel-floorplan",
        subTargets: ["#floorplanGrid"],
        view: { mode: "staff", mobileTab: "camera" },
        prefer: "right",
        targetTag: complex ? "👆 依次点开 2 个不同座位格子查看详情" : "👆 点击任意一个座位格子",
        actionPrompt: complex
          ? "请在高亮平面图中依次点击打开 2 个不同座位，浏览当日排期与逐帧轨迹"
          : "请在高亮平面图中任意点击一个座位，查看它的当日排期与状态轨迹",
        doneText: complex
          ? "已点开 2 个不同座位的详情与轨迹！点击「下一步 →」继续"
          : "已打开单座详情弹窗！浏览完可直接点「下一步 →」",
        autoAdvanceMs: 0,
        items: step5Items,
        getComplexTasks: () => {
          const bag = ensureTaskBag("floorplan");
          const seats = Array.isArray(bag.inspectedSeats) ? bag.inspectedSeats : [];
          return [
            {
              id: "inspect_2_seats",
              label: `在 108 座平面图中依次点开 ${FLOORPLAN_MIN_SEATS} 个不同座位（${Math.min(
                seats.length,
                FLOORPLAN_MIN_SEATS
              )} / ${FLOORPLAN_MIN_SEATS}${seats.length ? ` · ${seats.join("、")}` : ""}）`,
              done: seats.length >= FLOORPLAN_MIN_SEATS,
              focusSelector: "#floorplanGrid",
            },
          ];
        },
        bindAction: (signal, onDone) => {
          document.getElementById("floorplanGrid")?.addEventListener(
            "click",
            (e) => {
              if (e.target?.closest?.(".seat-cell, [data-seat-id]") && !isComplexMode()) {
                onDone("已打开单座排期与轨迹弹窗！");
              }
            },
            { signal }
          );
        },
      },
      {
        id: "tickets",
        stepLabel: "馆员工单终审",
        badge: "实操 5 · 馆员工单终审",
        title: complex
          ? "调整预警阈值观察真实变化 & 体验馆员工单全功能"
          : "馆员预警核验工单（人机协同）",
        summary: complex
          ? "智能体只负责感知预警与证据留存，绝不自动扣分或强行释座；请展开自定义预警阈值并修改重算，亲眼观察工单数与信息中心提醒数的实际变化，再体验筛选、定位与可撤回终审。"
          : "智能体只负责感知预警与证据留存，绝不自动扣分或强行释座；最终核验处置权 100% 归管理员。",
        target: ".panel-librarian",
        subTargets: [
          ...(showThresholds ? ["#btnToggleThresholds", "#thresholdBox"] : []),
          "#ticketFilterBar",
          "#ticketList .ticket-card:first-child",
        ],
        elevateSelectors: ["#kpiRibbon"],
        view: { mode: "staff", mobileTab: "librarian", librarianTab: "tickets" },
        prefer: "left",
        targetTag: complex
          ? "👆 调整阈值并重算，体验筛选、定位与可撤回审单"
          : "👆 试试筛工单、调阈值或点「定位座位」",
        actionPrompt: complex
          ? showThresholds
            ? "请展开「自定义 ▾」修改预警阈值并点击「应用并重算」观察工单与提醒数变化，同时体验工单筛选、定位/轨迹与人工终审"
            : "请体验工单筛选标签、工单定位/看轨迹与可撤回人工终审操作"
          : showThresholds
          ? "请点击筛选标签（如「全部」）、展开「自定义」阈值，或点击工单「定位座位 / 看轨迹」"
          : "请点击筛选标签（如「全部」/「宽限观察」），或点击工单上的「定位座位 / 看轨迹」",
        doneText: complex
          ? "已完整体验预警阈值实时重算与馆员核验闭环！点击「下一步 →」继续"
          : "已体验馆员核验工作流！准备好后点击「下一步 →」",
        autoAdvanceMs: 0,
        items: step6Items,
        onEnter: () => {
          const bag = ensureTaskBag("tickets");
          if (bag.lastDiff && !step6ThresholdDiff) {
            step6ThresholdDiff = bag.lastDiff;
          }
          if (bag.lastSliceDiff && !step6SliceDiff) {
            step6SliceDiff = bag.lastSliceDiff;
          }
          const snap = bridge?.getKpiSnapshot?.();
          if (isComplexMode() && snap && (snap.totalTickets === 0 || snap.remindersSent === 0)) {
            // Jump to 14:50 afternoon peak so pending tickets, grace tickets & reminders are all active
            bridge?.jumpToPos?.(80);
          }
        },
        getComplexTasks: () => {
          const bag = ensureTaskBag("tickets");
          const snap = bridge?.getKpiSnapshot?.();
          const hasAnyTickets =
            (snap ? snap.totalTickets > 0 : false) ||
            document.querySelectorAll("#ticketList .ticket-card").length > 0;
          const tasks = [];
          const hasThresholdsUi = showThresholds && isElementVisible(document.getElementById("thresholdBox"));
          if (hasThresholdsUi) {
            tasks.push({
              id: "threshold_adjust",
              label: "展开「自定义 ▾」修改至少一项预警阈值并「应用并重算」（建议改小如 5/5/20 分）",
              done: Boolean(bag.thresholdAdjusted),
              focusSelector: "#thresholdBox",
            });
            tasks.push({
              id: "threshold_observe_slice",
              label: bag.thresholdAdjusted
                ? "重算后任意点击一个时间切片（顶部时间轴/高光节点或下方切片按钮），观察工单与信息中心提醒数变化"
                : "完成阈值重算后，任意点击一个时间切片观察新阈值下的工单与提醒数变化",
              done: Boolean(bag.thresholdSliceObserved),
              focusSelector: bag.thresholdAdjusted ? ".timeline-bar" : "#thresholdBox",
            });
          }
          tasks.push({
            id: "ticket_filter",
            label: "点击其他筛选标签（宽限观察 / 已处置 / 全部）切换查看工单队列",
            done: Boolean(bag.filterSwitched),
            focusSelector: "#ticketFilterBar",
          });
          if (hasAnyTickets || bag.locateOrInspect) {
            tasks.push({
              id: "ticket_locate_inspect",
              label: showLocate
                ? "点击工单上的「定位座位」或「看轨迹」/ 证据原图查看平面图高亮与实景放大"
                : "点击工单上的「看轨迹」或证据原图核验座位状态",
              done: Boolean(bag.locateOrInspect),
              focusSelector: "#ticketList",
            });
          }
          const hasReviewableButtons =
            document.querySelectorAll(
              '#ticketList button[data-dec="CONFIRMED"], #ticketList button[data-dec="IGNORED"], #ticketList button[data-revoke-tid]'
            ).length > 0;
          if (hasReviewableButtons || bag.reviewAction) {
            tasks.push({
              id: "ticket_review",
              label: "体验可撤回终审：点击「确认异常并处置」/「忽略」或「撤回」",
              done: Boolean(bag.reviewAction),
              focusSelector: "#ticketList .ticket-card:first-child",
            });
          }
          return tasks;
        },
        renderExtraHtml: () => {
          if (!isComplexMode()) return "";
          const bag = ensureTaskBag("tickets");
          const diff = step6ThresholdDiff || bag.lastDiff || null;
          if (!diff) {
            return `<div class="tour-kpi-hint">💡 建议把「人占座 / 物品占座 / 未用离座」改小（如 <b>5 / 5 / 20 分</b>）点「应用并重算」，再任意点击一个时间切片即可直观对比工单与信息中心提醒数的真实变化。</div>`;
          }
          const { before, after, thresholds } = diff;
          const thStr = `${thresholds.t1_min}/${thresholds.t2_min}/${thresholds.absence_min}m`;
          const sliceDiff = step6SliceDiff || bag.lastSliceDiff || null;
          const sliceCardHtml = sliceDiff
            ? renderKpiDiffCardHtml(
                `新阈值 (${thStr}) · 时间切片变化实测`,
                sliceDiff.before,
                sliceDiff.after,
                `${sliceDiff.before.timeLabel}(#${sliceDiff.before.pos + 1}) → ${sliceDiff.after.timeLabel}(#${sliceDiff.after.pos + 1})`
              )
            : `<div class="tour-kpi-hint" style="margin-top:6px">👆 <b>下一步观察</b>：请直接点击顶部时间轴 / 高光胶囊，或点下方任意时间切片，观察新阈值（<b>${escapeHtml(
                thStr
              )}</b>）下工单总数与信息中心只读提醒数的实际变化：</div>`;
          return `
            ${renderKpiDiffCardHtml("阈值调整前后 · 当前帧对照", before, after, `新阈值 ${thStr}`)}
            <div style="margin-top:6px">${sliceCardHtml}</div>
            <div class="tour-inline-tools tour-slice-btns${sliceDiff ? "" : " is-prompt"}">
              <button type="button" class="tour-mini-action" data-tour-slice-pos="42">11:27 留物切片</button>
              <button type="button" class="tour-mini-action" data-tour-slice-pos="140">20:00 晚间满座</button>
              <button type="button" class="tour-mini-action" data-tour-slice-pos="174">#175 全天末帧</button>
            </div>
          `;
        },
        bindAction: (signal, onDone) => {
          const panel = document.getElementById("ltabTickets");
          if (!panel) return;
          panel.addEventListener(
            "click",
            (e) => {
              if (e.target?.closest?.("button[data-locate]")) {
                duck({ text: "已为你让开视线，请看平面图高亮与实景自动放大效果", holdMs: 5200 });
                if (!isComplexMode()) {
                  onDone("已定位座位！请注意平面图高亮与实景画面自适应放大");
                } else {
                  ensureTaskBag("tickets").locateOrInspect = true;
                  syncStepCompletion(steps[currentIdx], currentIdx);
                }
                return;
              }
              if (e.target?.closest?.("button[data-inspect], .evidence-thumb, .ticket-thumb")) {
                if (!isComplexMode()) {
                  onDone("已操作馆员核验工作台！");
                } else {
                  ensureTaskBag("tickets").locateOrInspect = true;
                  syncStepCompletion(steps[currentIdx], currentIdx);
                }
                return;
              }
              const filterChip = e.target?.closest?.(".filter-chip");
              if (filterChip) {
                if (!isComplexMode()) {
                  onDone("已操作馆员核验工作台！");
                } else if (!filterChip.classList.contains("active")) {
                  ensureTaskBag("tickets").filterSwitched = true;
                  // Wait one tick so renderTickets() refreshes the DOM before recalculating available review buttons
                  requestAnimationFrame(() => syncStepCompletion(steps[currentIdx], currentIdx));
                }
                return;
              }
              if (e.target?.closest?.("#btnToggleThresholds, .ticket-card button")) {
                if (!isComplexMode()) {
                  onDone("已操作馆员核验工作台！");
                }
              }
            },
            { signal, capture: true }
          );
        },
      },
      {
        id: "ops-qa",
        stepLabel: "馆员运维助手",
        badge: "实操 6 · 馆员运维助手",
        title: "馆员智能运维问答（等待智能体回复完成）",
        summary:
          "已为你切换至「智能运维问答」页签。馆员专属智能体仅挂载只读运维工具，请提问并等待智能体完成全部工具调用与流式回答。",
        target: ".panel-librarian",
        subTargets: ["#ltabOps .quick-prompts", "#librarianChatForm"],
        view: { mode: "staff", mobileTab: "librarian", librarianTab: "ops" },
        prefer: "left",
        targetTag: "👆 点快捷提问并等待馆员智能体完整回复",
        actionPrompt: "请点击上方任意快捷提问（或自行输入运维问题），等待馆员智能体回复完成后再进入下一步",
        doneText: "馆员智能体已完成完整回复！浏览完即可点击「下一步 →」",
        autoAdvanceMs: 0,
        items: [
          {
            label: "一键盘点空间运维",
            desc: "点击 `当前态势与待核验汇总`、`今日占座热点统计` 或 `查 LC2-E-097 轨迹` 立即体验。",
            focusSelector: "#ltabOps .quick-prompts",
          },
          {
            label: "等待完整轨迹与回复",
            desc: "观察每一步 `INTENT / TOOL / RESULT / DONE`，等待本轮流式回复完全结束后解锁下一步。",
            focusSelector: "#librarianChatFeed",
          },
        ],
        getComplexTasks: () => {
          const bag = ensureTaskBag("ops-qa");
          return [
            {
              id: "ops_agent_reply",
              label: bag.replyCompleted
                ? "向馆员运维智能体提问并等待回复完成"
                : opsAgentPending
                ? "⏳ 馆员智能体正在调用工具并生成回答，请等待回复完成..."
                : "发送至少 1 个运维问题并等待智能体回复完成",
              done: Boolean(bag.replyCompleted),
              focusSelector: "#ltabOps .quick-prompts",
            },
          ];
        },
        bindAction: (signal, onDone) => {
          const ops = document.getElementById("ltabOps");
          if (!ops) return;
          ops.addEventListener(
            "click",
            (e) => {
              if (e.target?.closest?.(".prompt-chip") && !isComplexMode()) {
                onDone("已向馆员智能体提问！");
              }
            },
            { signal }
          );
          document.getElementById("librarianChatForm")?.addEventListener(
            "submit",
            () => {
              if (!isComplexMode()) onDone("已发送自然语言运维问题！");
            },
            { signal }
          );
        },
      },
      {
        id: "our-workbench",
        stepLabel: "内部自进化工作台",
        badge: "实操 7 · 自进化闭环",
        title: complex
          ? "真实进入 /our 工作台与阅读自进化专题报告"
          : "内部自进化工作台（/our）与双通道反馈闭环",
        summary: complex
          ? showEvoReports
            ? "馆员「误报驳回」与全站「提建议 / 报 Bug」都会汇总到 /our 工作台并沉淀为图文自进化报告。请真实进入 /our 操作满 5 秒，进入自进化报告页面并划底看完专题报告与任意另一份报告后返回本页。"
            : "馆员「误报驳回」与全站「提建议 / 报 Bug」都会汇总到 /our 工作台。请真实进入 /our 浏览操作满 5 秒后返回本页。"
          : "馆员对工单的「误报驳回」与全站「提建议 / 报 Bug」都会持久化留存，汇总到内部自进化工作台供团队复盘与版本演进。",
        target: ".librarian-internal-foot",
        subTargets: ["#btnOpenOurPortal"],
        view: { mode: "staff", mobileTab: "librarian", librarianTab: "tickets" },
        prefer: "top",
        targetTag: complex ? "👆 点击真实进入 /our 自进化工作台" : "👆 这里是自进化闭环入口",
        actionPrompt: complex
          ? showEvoReports
            ? "请点击下方高亮链接「内部自进化工作台 (/our) ↗」真实进入，按右下角跨页引导完成 5 秒操作与两份报告划底阅读后返回本页，将自动进入下一步"
            : "请点击下方高亮链接「内部自进化工作台 (/our) ↗」真实进入，操作满 5 秒后返回本页将自动进入下一步"
          : "馆员工作台底栏提供「内部自进化工作台 (/our)」低调入口，普通读者端不展示；引导期间点击会在新标签页打开，不影响当前进度",
        doneText: "已完成自进化闭环体验！点击「下一步 →」继续",
        autoAdvanceMs: 0,
        items: complex
          ? [
              {
                label: "真实进入 /our 并操作 5 秒以上",
                desc: "进入 `/our` 后浏览误报工单、Bug、功能与体验四大频道并操作满 `5 秒`。",
                focusSelector: "#btnOpenOurPortal",
              },
              ...(showEvoReports
                ? [
                    {
                      label: "阅读必看专题报告（划到底部）",
                      desc: "进入 `/evolution`，打开并划底观看《`C200 东区视觉 ROI 从未调优（v4）到极致优化（v9）全链路演进专题报告`》。",
                    },
                    {
                      label: "再划底观看任意 1 份报告并返回 /staff",
                      desc: "再任意选择另 `1 份`自进化报告划到底部，随后点击引导按钮返回 `/staff` 自动进入下一步。",
                    },
                  ]
                : []),
            ]
          : [
              {
                label: "双通道反馈持久化",
                desc: "馆员 `误报驳回`（含证据原图快照与补充截图）与全站 `提建议 / 报 Bug` 分别写入 `false_positive_reports/` 与 `user_feedback/`。",
                focusSelector: "#btnOpenOurPortal",
              },
              {
                label: "只读直入 + 口令解锁写操作",
                desc: "`/our` 免登录可浏览四大板块历史与证据灯箱；撰写处理建议与流转状态需验证内部操作口令。",
              },
            ],
        getComplexTasks: () => {
          const bag = ensureTaskBag("our-workbench");
          const ourSec = Math.min(5, (Number(bag.ourActiveMs) || 0) / 1000);
          const ourDone = Boolean(
            bag.ourDone || (Number(bag.ourActiveMs || 0) >= 5000 && Number(bag.ourInteractions || 0) >= 1)
          );
          const tasks = [
            {
              id: "our_ops_5s",
              label: `真实进入 /our 并操作满 5 秒以上（${ourDone ? "已完成" : `${ourSec.toFixed(1)}s / 5.0s`}）`,
              done: ourDone,
              focusSelector: "#btnOpenOurPortal",
            },
          ];
          if (showEvoReports) {
            tasks.push(
              {
                id: "visit_evolution",
                label: "进入自进化报告索引页面 (/evolution)",
                done: Boolean(bag.visitedEvolution),
                focusSelector: "#btnOpenOurPortal",
              },
              {
                id: "read_required_report",
                label: `划底观看专题报告（${REQUIRED_REPORT_FILE}）`,
                done: Boolean(bag.readRequiredReport),
                focusSelector: "#btnOpenOurPortal",
              },
              {
                id: "read_other_report",
                label: "划底观看任意另一份自进化报告",
                done: Boolean(bag.readOtherReport),
                focusSelector: "#btnOpenOurPortal",
              }
            );
          }
          return tasks;
        },
        bindAction: (signal, onDone) => {
          const foot = document.querySelector(".librarian-internal-foot");
          if (!foot) return;
          foot.addEventListener(
            "click",
            (e) => {
              const link = e.target?.closest?.("#btnOpenOurPortal");
              if (!link) return;
              const href = link.getAttribute("href") || "/our";
              if (!isComplexMode()) {
                e.preventDefault();
                window.open(href, "_blank", "noopener");
                onDone("已在「新标签页」打开内部自进化工作台，本页引导进度保持不变！");
                return;
              }
              // In Complex Mode, persist state and navigate in the same tab so companion HUD guides the full roundtrip
              e.preventDefault();
              saveProgress();
              window.location.href = href;
            },
            { signal }
          );
        },
      },
      {
        id: "reader-chat",
        stepLabel: "读者智能找座",
        badge: "实操 8 · 读者智能找座",
        title: complex
          ? "读者端全功能完整体验（找座 · 选座图 · 报修 · 演示）"
          : "读者自然语言找座、选座图与报修",
        summary: complex
          ? "已为你切至读者视角（/reader）。请完整体验智能找座、展开仿交我办选座平面图、提交一次设施报修，以及观看「真实环境假设」流程短片。"
          : "已为你切至读者视角（/reader）。支持多条件找座推荐、展开仿交我办实时选座平面图及设施故障报修。",
        target: ".panel-reader-chat",
        subTargets: [
          ".panel-reader-chat .quick-prompts",
          ...(showRealEnv ? ["#btnRealEnvAssumption"] : []),
          "#readerChatForm",
        ],
        view: { mode: "reader", mobileTab: "reader" },
        prefer: "right",
        targetTag: complex
          ? "👆 依次体验找座、选座图、报修与真实环境假设"
          : "👆 点任意找座/报修标签体验 AI 推荐",
        actionPrompt: complex
          ? showRealEnv
            ? "请完整体验：1) 找座提问等回复 -> 2) 点「前往预约·选座图」 -> 3) 点橙色报修等回复 -> 4) 点右上角「真实环境假设」"
            : "请完整体验：1) 找座提问等回复 -> 2) 点「前往预约·选座图」 -> 3) 点橙色设施报修等回复"
          : "请点击高亮区上方任意快捷提问（找座或报修），推荐卡片出现后还可点「前往预约 · 选座图」查看实时平面图",
        doneText: complex
          ? "读者端全部核心功能均已完整体验！点击「下一步 →」继续"
          : "已触发读者助手！可以点推荐卡片「前往预约 · 选座图」，体验完点「下一步 →」",
        autoAdvanceMs: 0,
        items: step9Items,
        onEnter: () => {
          // Guard against closing-time deadlock (e.g. user jumped to #175 22:46 in Step 6 where all seats are closed)
          const snap = bridge?.getKpiSnapshot?.();
          if (isComplexMode() && snap && snap.pos >= 150) {
            bridge?.jumpToPos?.(80);
          }
        },
        getComplexTasks: () => {
          const bag = ensureTaskBag("reader-chat");
          const tasks = [
            {
              id: "reader_find_seat",
              label: bag.findSeatDone
                ? "自然语言智能找座并等待推荐卡片回复完成"
                : readerFindPending
                ? "⏳ 读者找座助手正在检索 108 座排期并生成推荐，请等待回复完成..."
                : "点击任意找座快捷提问（或输入找座需求）并等待回复完成",
              done: Boolean(bag.findSeatDone),
              focusSelector: ".panel-reader-chat .quick-prompts",
            },
            {
              id: "reader_booking_map",
              label: "点击推荐卡片「前往预约 · 选座图」展开仿交我办实时平面图",
              done: Boolean(bag.bookingMapDone),
              focusSelector: "#readerChatFeed",
            },
            {
              id: "reader_repair_report",
              label: bag.repairDone
                ? "设施/环境异常报修并等待中台大模型审核回复完成"
                : readerRepairPending
                ? "⏳ 中台大模型正在审核设施报修并生成回复，请等待完成..."
                : "点击橙色「⚡ 报修 019 号座插座故障」并等待审核回复完成",
              done: Boolean(bag.repairDone),
              focusSelector: ".prompt-chip-report",
            },
          ];
          if (showRealEnv && isElementVisible(document.getElementById("btnRealEnvAssumption"))) {
            tasks.push({
              id: "reader_real_env",
              label: "点击右上角「真实环境假设」查看一期真实找座流程演示",
              done: Boolean(bag.realEnvDone),
              focusSelector: "#btnRealEnvAssumption",
            });
          }
          return tasks;
        },
        bindAction: (signal, onDone) => {
          const panel = document.querySelector(".panel-reader-chat");
          if (!panel) return;
          panel.addEventListener(
            "click",
            (e) => {
              if (isComplexMode()) return;
              if (e.target?.closest?.(".booking-cta")) {
                onDone("已展开仿交我办实时选座平面图！");
              } else if (e.target?.closest?.(".prompt-chip")) {
                onDone("读者助手已开始规划！卡片出现后可点「前往预约 · 选座图」");
              } else if (e.target?.closest?.("#btnRealEnvAssumption")) {
                onDone("已打开「真实环境假设」流程演示视频！");
              }
            },
            { signal }
          );
          document.getElementById("readerChatForm")?.addEventListener(
            "submit",
            () => {
              if (!isComplexMode()) onDone("已发送读者找座/报修需求！");
            },
            { signal }
          );
        },
      },
      {
        id: "inbox",
        stepLabel: "信息中心",
        badge: "实操 9 · 信息中心",
        title: "模拟「交我办·信息中心」单向提醒",
        summary:
          "向读者推送温和、单向只读的异常提醒，杜绝远程“续命”漏洞，同时兼顾误报自动致歉的人文体验。",
        target: ".panel-inbox",
        subTargets: ["#inboxList", ".inbox-notice"],
        view: { mode: "reader", mobileTab: "inbox" },
        prefer: "left",
        targetTag: "👆 滑动或点击浏览单向提醒记录",
        actionPrompt: "请在右侧点击或滑动浏览温和提醒与自动消警状态记录",
        doneText: "已浏览信息中心通知机制！点击「下一步 →」看最后一站",
        autoAdvanceMs: 0,
        items: [
          {
            label: "单次幂等 · 自动消警",
            desc: "同一异常仅发 `1 次`温和提醒；读者宽限期内回座或刷闸机暂离/签退自动消警，超时才转馆员核验。",
            focusSelector: "#inboxList",
          },
          {
            label: "试运营误报致歉闭环",
            desc: "若工单经馆员判定为 `误报驳回`，系统会自动补发一条`试运营温和致歉通知`。",
            focusSelector: ".inbox-notice",
          },
        ],
        onEnter: () => {
          const snap = bridge?.getKpiSnapshot?.();
          if (isComplexMode() && snap && snap.remindersSent === 0) {
            bridge?.jumpToPos?.(80);
          }
        },
        getComplexTasks: () => {
          const bag = ensureTaskBag("inbox");
          return [
            {
              id: "inbox_inspect",
              label: "点击或滚动浏览「交我办·信息中心」单向温和提醒列表",
              done: Boolean(bag.inspected),
              focusSelector: "#inboxList",
            },
          ];
        },
        bindAction: (signal, onDone) => {
          const inbox = document.getElementById("inboxList");
          const panel = document.querySelector(".panel-inbox");
          if (!inbox && !panel) return;
          const markInbox = () => {
            if (!isComplexMode()) {
              onDone("已浏览信息中心通知！");
              return;
            }
            ensureTaskBag("inbox").inspected = true;
            syncStepCompletion(steps[currentIdx], currentIdx);
          };
          inbox?.addEventListener("scroll", markInbox, { signal, passive: true });
          inbox?.addEventListener("click", markInbox, { signal });
          panel?.querySelector(".inbox-notice")?.addEventListener("click", markInbox, { signal });
        },
      },
      {
        id: "utilities",
        stepLabel: "个性化与反馈",
        badge: "实操 10 · 个性化与反馈",
        title: showFeedback
          ? complex
            ? "日夜间模式切换 & 真实提交一条建议 / Bug"
            : "日夜间模式切换 & 自进化反馈入口"
          : "日夜间模式 & 随时重看引导",
        summary: mobile
          ? "顶栏工具区可随时切换日夜间视觉主题" +
            (showFeedback
              ? complex
                ? "，并请真实提交一条系统建议或 Bug 反馈体验完整自进化闭环。"
                : "，或附带截图提交建议与 Bug 推动系统自进化。"
              : "。")
          : "顶栏右侧汇总了日夜间模式、引导重看入口「?」" +
            (showFeedback
              ? complex
                ? "以及「提建议 / 报 Bug」通道，请切换主题并真实提交一条建议或 Bug 完成全部引导。"
                : "以及「提建议 / 报 Bug」全站自进化反馈通道。"
              : "。"),
        target: "#topUtilityGroup",
        subTargets: [
          "#btnThemeToggle",
          ...(showFeedback ? ["#btnOpenFeedback"] : []),
        ],
        view: { mode: "staff", mobileTab: "camera" },
        prefer: "bottom",
        targetTag: showFeedback
          ? complex
            ? "👆 切换日夜间主题，并真实提交一条建议/Bug"
            : "👆 点击月亮/太阳试试切换日夜间主题"
          : "👆 点击切换日夜间主题",
        actionPrompt: showFeedback
          ? complex
            ? "请先点击 🌙/☀️ 切换一次日夜间模式，再点击「提建议 / 报 Bug」填写并提交一次演练反馈（不会写入真实自进化队列）"
            : "请点击高亮区里的日/夜间图标体验主题切换（也可以了解「提建议 / 报 Bug」入口）"
          : "请点击高亮区里的 🌙/☀️ 图标体验主题切换，然后点击「完成引导 ✓」",
        doneText: "🎉 全站所有功能已完整体验完毕！点击「完成引导 ✓」自由探索系统吧",
        autoAdvanceMs: 0,
        items: [
          {
            label: "日间 / 夜间模式",
            desc: "点击 `🌙 / ☀️` 同步切换全站面板、平面图与弹窗主题。",
            focusSelector: "#btnThemeToggle",
          },
          ...(showFeedback
            ? [
                {
                  label: complex ? "体验提交一条建议 / Bug（引导演练不入库）" : "「提建议 / 报 Bug」自进化通道",
                  desc: complex
                    ? "点击 `提建议 / 报 Bug`，填写任意内容并点击提交体验完整流程（引导期间提交`不会写入服务器自进化队列`）。"
                    : "点击 `提建议 / 报 Bug` 支持粘贴或上传截图反馈建议，纳入系统版本自进化闭环。",
                  focusSelector: "#btnOpenFeedback",
                },
              ]
            : []),
          {
            label: "「?」随时重看本教程",
            desc: "完成引导后，随时点击顶栏 `?` 按钮即可再次打开。",
            focusSelector: "#btnStartTour",
          },
        ],
        getComplexTasks: () => {
          const bag = ensureTaskBag("utilities");
          const tasks = [
            {
              id: "toggle_theme",
              label: "点击顶栏 🌙 / ☀️ 体验一次日间 / 夜间模式切换",
              done: Boolean(bag.themeToggled),
              focusSelector: "#btnThemeToggle",
            },
          ];
          if (showFeedback && isElementVisible(document.getElementById("btnOpenFeedback"))) {
            tasks.push({
              id: "submit_feedback",
              label: "打开「提建议 / 报 Bug」填写并完成一次提交演练（不写入自进化队列）",
              done: Boolean(bag.feedbackSubmitted),
              focusSelector: "#btnOpenFeedback",
            });
          }
          return tasks;
        },
        bindAction: (signal, onDone) => {
          document.getElementById("btnThemeToggle")?.addEventListener(
            "click",
            () => {
              if (!isComplexMode()) {
                onDone("已切换日/夜间模式！");
                return;
              }
              ensureTaskBag("utilities").themeToggled = true;
              const doneNow = syncStepCompletion(steps[currentIdx], currentIdx);
              const isDark = document.documentElement.dataset.theme === "dark";
              duck({
                text: `已切换至${isDark ? "夜间" : "日间"}模式，请预览全站主题视觉效果`,
                holdMs: 2600,
                ready: doneNow,
              });
            },
            { signal }
          );
          document.getElementById("btnOpenFeedback")?.addEventListener(
            "click",
            () => {
              if (!isComplexMode()) onDone("已打开系统自进化反馈窗口！");
            },
            { signal }
          );
        },
      },
    ];

    // Respect /setting "新手引导教程" multi-select: keep only enabled steps and renumber hands-on badges
    const enabledIds = getEnabledStepIds();
    const showOurEntry = settingOn("show_our_portal_entry", true);
    const kept = allSteps.filter((s) => {
      if (s.id === "our-workbench" && !showOurEntry) return false;
      return enabledIds ? enabledIds.has(s.id) : true;
    });
    const finalSteps = kept.length ? kept : allSteps.slice(0, 1);
    let handsOnNo = 0;
    finalSteps.forEach((s) => {
      if (s.stepLabel) {
        handsOnNo += 1;
        s.badge = `实操 ${handsOnNo} · ${s.stepLabel}`;
      }
    });
    return finalSteps;
  }

  function ensureDom() {
    if (rootEl) return;
    rootEl = document.createElement("div");
    rootEl.id = "zagentTourRoot";
    rootEl.className = "tour-root hidden";
    rootEl.innerHTML = `
      <div class="tour-scrim-full hidden" id="tourScrimFull" aria-hidden="true"></div>
      <div class="tour-scrim tour-scrim-top hidden" id="tourScrimTop" aria-hidden="true"></div>
      <div class="tour-scrim tour-scrim-right hidden" id="tourScrimRight" aria-hidden="true"></div>
      <div class="tour-scrim tour-scrim-bottom hidden" id="tourScrimBottom" aria-hidden="true"></div>
      <div class="tour-scrim tour-scrim-left hidden" id="tourScrimLeft" aria-hidden="true"></div>
      <div class="tour-spotlight hidden" id="tourSpotlight" aria-hidden="true">
        <span class="tour-target-tag hidden" id="tourTargetTag"></span>
      </div>
      <section class="tour-popover" id="tourPopover" role="dialog" aria-modal="false" aria-labelledby="tourStepTitle" tabindex="-1">
        <div class="tour-duck-hint" id="tourDuckHint">
          <span class="tour-duck-ico" aria-hidden="true">👀</span>
          <span class="tour-duck-text" id="tourDuckText">已为你让开视线，请查看定位效果</span>
          <button type="button" class="tour-duck-btn" id="tourBtnUnduck">继续引导 →</button>
        </div>
        <div class="tour-live-watch-bar" id="tourLiveWatchBar">
          <div class="tour-lw-head">
            <span class="tour-lw-badge" id="tourLwBadge">▶ 正在播放全天 · 实景 0/10 · 平面图 0/10</span>
            <div class="tour-lw-actions">
              <button type="button" class="tour-duck-btn is-alt" id="tourBtnLwJumpView">↓ 看平面图</button>
              <button type="button" class="tour-duck-btn" id="tourBtnExitLiveWatch">暂停并返回引导</button>
            </div>
          </div>
          <div class="tour-lw-sub" id="tourLwSub">请先观摩实景感知画面演化 10 帧，再滚动观摩 108 座实时态势平面图演化 10 帧（共 ≥20 帧，可切 4x 加速）</div>
          <div class="tour-lw-track"><div class="tour-lw-fill" id="tourLwFill"></div></div>
        </div>
        <div class="tour-pop-head">
          <div class="tour-pop-meta">
            <span class="tour-step-badge" id="tourStepBadge">交互式实操引导</span>
            <span class="tour-step-counter mono" id="tourStepCounter">1 / 11</span>
          </div>
          <div class="tour-head-actions">
            <button type="button" class="tour-min-btn hidden" id="tourBtnMinimize" title="缩小至角落小窗，无遮挡观察页面变化">👁 缩小观察</button>
            <button type="button" class="tour-close-btn" id="tourBtnClose" aria-label="关闭新手引导" title="关闭引导 (Esc)">✕</button>
          </div>
        </div>
        <div class="tour-action-banner" id="tourActionBanner">
          <span class="tour-action-ico" id="tourActionIco" aria-hidden="true">👆</span>
          <span class="tour-action-text" id="tourActionText"></span>
        </div>
        <div class="tour-pop-body" id="tourPopBody">
          <h3 class="tour-pop-title" id="tourStepTitle"></h3>
          <p class="tour-pop-summary" id="tourStepSummary"></p>
          <div class="tour-welcome-warning hidden" id="tourWelcomeWarning"></div>
          <div class="tour-task-section hidden" id="tourTaskSection">
            <div class="tour-task-head">
              <span>本步必做功能清单</span>
              <span class="mono" id="tourTaskCounter">0 / 0</span>
            </div>
            <ul class="tour-task-list" id="tourTaskList"></ul>
          </div>
          <div class="tour-extra-slot hidden" id="tourExtraSlot"></div>
          <ul class="tour-feature-list" id="tourFeatureList"></ul>
        </div>
        <div class="tour-pop-bottom">
          <div class="tour-dots" id="tourDots" role="tablist" aria-label="引导步骤快捷导航"></div>
          <form class="tour-internal-gate hidden" id="tourInternalGate" novalidate>
            <div class="tour-internal-gate-row">
              <input
                type="password"
                id="tourInternalTokenInput"
                class="tour-internal-input"
                maxlength="256"
                autocomplete="new-password"
                spellcheck="false"
                placeholder="输入内部口令验证跳过全程"
                aria-label="内部跳过口令"
              />
              <button type="submit" class="tour-internal-submit" id="tourBtnInternalVerify">验证跳过</button>
            </div>
            <div class="tour-internal-err hidden" id="tourInternalErr" role="alert"></div>
          </form>
          <div class="tour-pop-foot">
            <div class="tour-foot-left">
              <button type="button" class="tour-skip-btn" id="tourBtnSkip">跳过引导</button>
              <button type="button" class="tour-internal-trigger hidden" id="tourBtnInternalToggle" title="内部人员输入口令可随时跳过全程引导">🔑 内部跳过</button>
            </div>
            <div class="tour-nav-group">
              <button type="button" class="tour-btn-secondary" id="tourBtnPrev">上一步</button>
              <span class="tour-lock-pill hidden" id="tourLockPill">还需体验全部功能</span>
              <button type="button" class="tour-btn-primary" id="tourBtnNext">开始动手体验 →</button>
            </div>
          </div>
        </div>
      </section>
    `;
    document.body.appendChild(rootEl);

    scrimFullEl = rootEl.querySelector("#tourScrimFull");
    scrimTopEl = rootEl.querySelector("#tourScrimTop");
    scrimRightEl = rootEl.querySelector("#tourScrimRight");
    scrimBottomEl = rootEl.querySelector("#tourScrimBottom");
    scrimLeftEl = rootEl.querySelector("#tourScrimLeft");
    spotlightEl = rootEl.querySelector("#tourSpotlight");
    targetTagEl = rootEl.querySelector("#tourTargetTag");
    popoverEl = rootEl.querySelector("#tourPopover");

    [scrimTopEl, scrimRightEl, scrimBottomEl, scrimLeftEl].forEach((el) => {
      el.addEventListener("click", nudge);
    });

    // Hovering or clicking a feature or task item highlights that exact control on the page
    const bindFocusContainer = (container) => {
      if (!container) return;
      container.addEventListener(
        "pointerenter",
        (e) => {
          const li = e.target?.closest?.("li[data-focus-sel]");
          if (!li) return;
          container.querySelectorAll("li.is-focused").forEach((el) => el.classList.remove("is-focused"));
          li.classList.add("is-focused");
          highlightFocusSelector(li.dataset.focusSel, { scroll: false });
        },
        true
      );
      container.addEventListener("pointerleave", () => {
        container.querySelectorAll("li.is-focused").forEach((el) => el.classList.remove("is-focused"));
        clearFocusHighlight();
      });
      container.addEventListener("click", (e) => {
        const li = e.target?.closest?.("li[data-focus-sel]");
        if (!li) return;
        container.querySelectorAll("li.is-focused").forEach((el) => el.classList.remove("is-focused"));
        li.classList.add("is-focused");
        highlightFocusSelector(li.dataset.focusSel, { scroll: true });
      });
    };
    bindFocusContainer(rootEl.querySelector("#tourFeatureList"));
    bindFocusContainer(rootEl.querySelector("#tourTaskList"));

    // Delegate clicks inside extra slot (e.g. jump to time slices in Step 6)
    rootEl.querySelector("#tourExtraSlot")?.addEventListener("click", (e) => {
      const sliceBtn = e.target?.closest?.("button[data-tour-slice-pos]");
      if (sliceBtn) {
        const snap = bridge?.getKpiSnapshot?.();
        const maxPos = Math.max(0, (snap?.totalFrames || 175) - 1);
        const pos = Math.max(0, Math.min(maxPos, Number(sliceBtn.dataset.tourSlicePos) || 0));
        bridge?.jumpToPos?.(pos, "step6_slice");
        return;
      }
    });

    rootEl.querySelector("#tourBtnLwJumpView")?.addEventListener("click", () => {
      const fpEl = document.getElementById("floorplanGrid");
      const camEl = document.getElementById("cameraStage");
      const fpVis = isElementMeaningfullyInViewport(fpEl);
      const target = fpVis ? camEl : fpEl;
      if (target) {
        target.scrollIntoView({ behavior: "smooth", block: "center" });
      }
    });

    rootEl.querySelector("#tourBtnClose").addEventListener("click", () => {
      if (canClose()) close("skipped");
      else nudge();
    });
    rootEl.querySelector("#tourBtnMinimize")?.addEventListener("click", () => {
      duck({
        text: "已缩小至角落小窗，方便无遮挡观察页面变化 · 观察完点击右侧返回引导",
        holdMs: 0,
      });
    });
    rootEl.querySelector("#tourBtnSkip").addEventListener("click", () => {
      if (canClose()) close("skipped");
      else nudge();
    });
    rootEl.querySelector("#tourBtnInternalToggle")?.addEventListener("click", () => {
      internalGateOpen = !internalGateOpen;
      const gate = rootEl.querySelector("#tourInternalGate");
      const errEl = rootEl.querySelector("#tourInternalErr");
      if (gate) gate.classList.toggle("hidden", !internalGateOpen);
      if (errEl) errEl.classList.add("hidden");
      if (internalGateOpen) {
        rootEl.querySelector("#tourInternalTokenInput")?.focus?.();
      }
      scheduleReposition();
    });
    rootEl.querySelector("#tourInternalGate")?.addEventListener("submit", async (e) => {
      e.preventDefault();
      if (internalVerifyInFlight) return;
      const inp = rootEl.querySelector("#tourInternalTokenInput");
      const errEl = rootEl.querySelector("#tourInternalErr");
      const btn = rootEl.querySelector("#tourBtnInternalVerify");
      const tok = (inp?.value || "").trim();
      if (!tok) {
        if (errEl) {
          errEl.textContent = "请输入内部口令";
          errEl.classList.remove("hidden");
        }
        inp?.focus?.();
        return;
      }
      if (errEl) errEl.classList.add("hidden");
      internalVerifyInFlight = true;
      if (btn) {
        btn.disabled = true;
        btn.textContent = "验证中...";
      }
      try {
        const resp = await fetch("/api/tour/internal-skip-verify", {
          method: "POST",
          credentials: "same-origin",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ token: tok }),
        });
        const data = await resp.json().catch(() => ({}));
        if (!resp.ok || !data?.internal) {
          throw new Error(data?.detail || "内部口令不正确");
        }
        if (inp) inp.value = "";
        setInternalStaffVerified();
        close("skipped");
        bridge?.showToast?.("已通过内部身份验证，已跳过引导（随时可点顶栏「?」重看）", 3000);
      } catch (err) {
        if (errEl) {
          errEl.textContent = err?.message || "内部口令不正确";
          errEl.classList.remove("hidden");
        }
        inp?.focus?.();
        inp?.select?.();
      } finally {
        internalVerifyInFlight = false;
        if (btn) {
          btn.disabled = false;
          btn.textContent = "验证跳过";
        }
      }
    });
    rootEl.querySelector("#tourBtnUnduck")?.addEventListener("click", () => unduck());
    rootEl.querySelector("#tourBtnExitLiveWatch")?.addEventListener("click", () => {
      bridge?.stopPlay?.();
      setLiveWatch(false);
    });
    rootEl.querySelector("#tourBtnPrev").addEventListener("click", () => goTo(currentIdx - 1));
    rootEl.querySelector("#tourBtnNext").addEventListener("click", () => {
      const curStep = steps[currentIdx];
      if (isComplexMode() && !isStepComplete(curStep)) {
        nudge();
        return;
      }
      if (currentIdx === 0) {
        committed = true;
        if (isComplexMode()) clearTourStorage();
      }
      if (currentIdx >= steps.length - 1) {
        close("completed");
      } else {
        goTo(currentIdx + 1);
      }
    });

    rootEl.querySelector("#tourDots").addEventListener("click", (e) => {
      const btn = e.target?.closest?.("button[data-tour-idx]");
      if (!btn || btn.disabled) return;
      const idx = Number(btn.dataset.tourIdx);
      if (!Number.isInteger(idx) || idx < 0 || idx >= steps.length) return;
      if (isComplexMode()) {
        if (idx > maxUnlockedIdx) {
          nudge();
          return;
        }
        if (idx > 0) {
          committed = true;
          clearTourStorage();
        }
      }
      goTo(idx);
    });
  }

  function nudge() {
    if (!active) return;
    if (spotlightEl && !spotlightEl.classList.contains("hidden")) {
      spotlightEl.classList.remove("is-nudge");
      void spotlightEl.offsetWidth;
      spotlightEl.classList.add("is-nudge");
    }
    const banner = rootEl?.querySelector("#tourActionBanner");
    if (banner && !banner.classList.contains("hidden")) {
      banner.classList.remove("is-nudge");
      void banner.offsetWidth;
      banner.classList.add("is-nudge");
    }
    const lockPill = rootEl?.querySelector("#tourLockPill");
    if (lockPill && !lockPill.classList.contains("hidden")) {
      lockPill.classList.remove("is-nudge");
      void lockPill.offsetWidth;
      lockPill.classList.add("is-nudge");
    }
  }

  function clearStepActionBinding() {
    if (stepAbortCtrl) {
      stepAbortCtrl.abort();
      stepAbortCtrl = null;
    }
    if (autoAdvanceTimer) {
      clearTimeout(autoAdvanceTimer);
      autoAdvanceTimer = null;
    }
    const prevStep = steps[currentIdx];
    if (prevStep && typeof prevStep.onExit === "function") {
      try {
        prevStep.onExit();
      } catch {
        // Ignore cleanup errors
      }
    }
    unduck({ silent: true });
    setLiveWatch(false, { silent: true });
  }

  function clearLiveWatchPanelGlow() {
    document.querySelector(".panel-camera")?.classList.remove("tour-watch-glow");
    document.querySelector(".panel-floorplan")?.classList.remove("tour-watch-glow");
  }

  function setLiveWatch(on, { silent = false } = {}) {
    if (!popoverEl) {
      liveWatching = false;
      clearLiveWatchPanelGlow();
      return;
    }
    if (liveWatching === Boolean(on)) {
      if (liveWatching) updateLiveWatchBar();
      return;
    }
    liveWatching = Boolean(on);
    popoverEl.classList.toggle("is-live-watch", liveWatching);
    if (liveWatching) {
      popoverEl.style.left = "";
      popoverEl.style.top = "";
      popoverEl.style.right = "";
      popoverEl.style.bottom = "";
      popoverEl.style.maxHeight = "";
      scrimFullEl?.classList.add("hidden");
      hideFourPanelScrims();
      spotlightEl?.classList.add("hidden");
      targetTagEl?.classList.add("hidden");
      clearSubHighlights();
      updateLiveWatchBar();
    } else {
      clearLiveWatchPanelGlow();
      if (!silent && active) {
        applySubHighlights(steps[currentIdx]);
        applyElevatedElements(steps[currentIdx]);
        positionStepVisuals(steps[currentIdx]);
      }
    }
  }

  function updateLiveWatchBar() {
    if (!rootEl || !liveWatching) return;
    const bag = ensureTaskBag("timeline");
    const played = Math.max(0, Number(bag.playedFrames) || 0);
    const camPlayed = Math.max(0, Number(bag.playedCameraFrames) || 0);
    const fpPlayed = Math.max(0, Number(bag.playedFloorplanFrames) || 0);
    const bothDone =
      played >= PLAY_MIN_FRAMES &&
      camPlayed >= PLAY_MIN_CAMERA_FRAMES &&
      fpPlayed >= PLAY_MIN_FLOORPLAN_FRAMES;
    const totalTarget = PLAY_MIN_CAMERA_FRAMES + PLAY_MIN_FLOORPLAN_FRAMES;
    const progressNum =
      Math.min(camPlayed, PLAY_MIN_CAMERA_FRAMES) + Math.min(fpPlayed, PLAY_MIN_FLOORPLAN_FRAMES);
    const pct = Math.min(100, Math.round((progressNum / totalTarget) * 100));

    const badge = rootEl.querySelector("#tourLwBadge");
    const sub = rootEl.querySelector("#tourLwSub");
    const fill = rootEl.querySelector("#tourLwFill");
    const btn = rootEl.querySelector("#tourBtnExitLiveWatch");
    const jumpBtn = rootEl.querySelector("#tourBtnLwJumpView");
    const fpVisible = isElementMeaningfullyInViewport(document.getElementById("floorplanGrid"));
    const camPanel = document.querySelector(".panel-camera");
    const fpPanel = document.querySelector(".panel-floorplan");
    if (camPanel) {
      camPanel.classList.toggle("tour-watch-glow", !bothDone && camPlayed < PLAY_MIN_CAMERA_FRAMES);
    }
    if (fpPanel) {
      fpPanel.classList.toggle(
        "tour-watch-glow",
        !bothDone && camPlayed >= PLAY_MIN_CAMERA_FRAMES && fpPlayed < PLAY_MIN_FLOORPLAN_FRAMES
      );
    }

    if (badge) {
      badge.textContent = bothDone
        ? `✓ 实景(${camPlayed}帧) & 平面图(${fpPlayed}帧) 均已达标！`
        : `▶ 播放中 · 实景 ${Math.min(camPlayed, PLAY_MIN_CAMERA_FRAMES)}/${PLAY_MIN_CAMERA_FRAMES} 帧 · 平面图 ${Math.min(
            fpPlayed,
            PLAY_MIN_FLOORPLAN_FRAMES
          )}/${PLAY_MIN_FLOORPLAN_FRAMES} 帧`;
      badge.classList.toggle("is-done", bothDone);
    }
    if (fill) {
      fill.style.width = `${pct}%`;
      fill.classList.toggle("is-done", bothDone);
    }
    if (jumpBtn) {
      jumpBtn.textContent = fpVisible ? "↑ 看实景图" : "↓ 看平面图";
    }
    if (sub) {
      const k = step3LatestKpi;
      const kpiText = k
        ? `当前 ${k.timeLabel}(#${k.pos + 1}) · 预约 ${k.occupancyPct.toFixed(1)}% · 工单 ${k.pendingTickets}/${k.totalTickets} · 提醒 ${k.remindersSent}`
        : "";
      if (bothDone) {
        sub.textContent = `${kpiText} · 实景画面与 108 座平面图均已观摩达标，可点击右侧按钮返回引导`;
      } else if (camPlayed >= PLAY_MIN_CAMERA_FRAMES && fpPlayed < PLAY_MIN_FLOORPLAN_FRAMES && !fpVisible) {
        sub.textContent = `👇 实景图已达标！请向下滚动查看「108 座实时态势平面图」演化（或点「↓ 看平面图」）`;
      } else if (fpPlayed >= PLAY_MIN_FLOORPLAN_FRAMES && camPlayed < PLAY_MIN_CAMERA_FRAMES) {
        sub.textContent = `👆 平面图已达标！请向上滚动查看「实景感知画面」演化（或点「↑ 看实景图」）`;
      } else {
        sub.textContent = kpiText
          ? `${kpiText} · ${fpVisible ? "正在统计 108 座平面图观摩帧数" : "正在统计实景感知画面观摩帧数"}`
          : "请观察实景感知画面、108 座平面图与顶部四维 KPI 的实时变化";
      }
    }
    if (btn) {
      btn.textContent = bothDone ? "完成观摩 · 返回引导 →" : "暂停并返回引导";
    }
  }

  function duck({ text = "", holdMs = 0, ready = false } = {}) {
    if (!active || !popoverEl) return;
    if (duckTimer) {
      clearTimeout(duckTimer);
      duckTimer = null;
    }
    ducked = true;
    popoverEl.classList.add("is-ducked");
    popoverEl.classList.toggle("is-duck-ready", Boolean(ready));
    popoverEl.style.left = "";
    popoverEl.style.top = "";
    popoverEl.style.right = "";
    popoverEl.style.bottom = "";
    popoverEl.style.maxHeight = "";
    scrimFullEl?.classList.add("hidden");
    hideFourPanelScrims();
    spotlightEl?.classList.add("hidden");
    targetTagEl?.classList.add("hidden");
    clearSubHighlights();
    const textEl = rootEl?.querySelector("#tourDuckText");
    if (textEl && text) textEl.textContent = text;
    const btnEl = rootEl?.querySelector("#tourBtnUnduck");
    if (btnEl) {
      btnEl.textContent = ready ? "观察完成 · 返回引导 →" : "返回引导 →";
    }
    if (holdMs > 0) {
      duckTimer = setTimeout(() => unduck(), holdMs);
    }
  }

  function unduck({ silent = false } = {}) {
    if (duckTimer) {
      clearTimeout(duckTimer);
      duckTimer = null;
    }
    if (!ducked) return;
    ducked = false;
    popoverEl?.classList.remove("is-ducked", "is-duck-ready");
    if (!silent && active) {
      applySubHighlights(steps[currentIdx]);
      applyElevatedElements(steps[currentIdx]);
      positionStepVisuals(steps[currentIdx]);
    }
  }

  function isDucked() {
    return ducked || liveWatching;
  }

  function syncModalCompactMode() {
    if (!active || !popoverEl || liveWatching) return;
    const subOverlayOpen = Boolean(bridge?.isAnyBlockingModalOpen?.());
    popoverEl.classList.toggle("is-modal-compact", subOverlayOpen);
    if (!subOverlayOpen) {
      scheduleReposition();
    } else {
      // Ultra-slim top bar sitting cleanly in the top margin so NEITHER modal top-right '✕' NOR bottom Submit buttons are ever blocked
      popoverEl.classList.remove("is-centered", "is-sheet");
      popoverEl.style.bottom = "auto";
      popoverEl.style.top = "6px";
      popoverEl.style.maxHeight = "";
      if (isNarrowSheetViewport()) {
        popoverEl.style.left = "8px";
        popoverEl.style.right = "8px";
      } else {
        popoverEl.style.left = "";
        popoverEl.style.right = "14px";
      }
    }
  }

  function startModalObserver() {
    if (modalObserver) return;
    const ids = ["seatModal", "bookingMapModal", "fpRejectModal", "userFeedbackModal", "realEnvFloat"];
    modalObserver = new MutationObserver(() => {
      if (active) syncModalCompactMode();
    });
    ids.forEach((id) => {
      const el = document.getElementById(id);
      if (el) modalObserver.observe(el, { attributes: true, attributeFilter: ["class"] });
    });
  }

  function stopModalObserver() {
    if (modalObserver) {
      modalObserver.disconnect();
      modalObserver = null;
    }
  }

  function getSafeBounds() {
    const topbar = document.querySelector(".topbar");
    const topbarPos = topbar ? window.getComputedStyle(topbar).position : "static";
    const safeTop =
      topbar && topbarPos === "sticky"
        ? Math.ceil(topbar.getBoundingClientRect().bottom) + 8
        : 10;

    const nav = document.getElementById("mobileBottomNav");
    const navVisible = nav && window.getComputedStyle(nav).display !== "none";
    const safeBottom = window.innerHeight - (navVisible ? nav.offsetHeight + 10 : 12);
    return { safeTop, safeBottom };
  }

  function scrollTargetIntoSafeView(target) {
    if (!target) {
      window.scrollTo({ top: 0, behavior: "smooth" });
      return;
    }
    if (target.closest(".topbar")) {
      window.scrollTo({ top: 0, behavior: "smooth" });
      return;
    }
    const { safeTop, safeBottom } = getSafeBounds();
    const rect = target.getBoundingClientRect();
    const visibleHeight = Math.max(120, safeBottom - safeTop);
    const needsScroll =
      rect.top < safeTop - 4 ||
      rect.bottom > safeBottom + 4 ||
      rect.height > visibleHeight * 0.85;
    if (!needsScroll) return;

    const targetAbsTop = window.scrollY + rect.top;
    const desiredTop = Math.max(0, Math.round(targetAbsTop - safeTop - 10));
    if (Math.abs(desiredTop - window.scrollY) > 6) {
      window.scrollTo({ top: desiredTop, behavior: "smooth" });
    }
  }

  function setFourPanelScrims(left, top, width, height) {
    const vw = window.innerWidth;
    const vh = window.innerHeight;
    const right = Math.min(vw, left + width);
    const bottom = Math.min(vh, top + height);

    scrimFullEl.classList.add("hidden");
    [scrimTopEl, scrimRightEl, scrimBottomEl, scrimLeftEl].forEach((el) => el.classList.remove("hidden"));

    scrimTopEl.style.top = "0px";
    scrimTopEl.style.left = "0px";
    scrimTopEl.style.width = `${vw}px`;
    scrimTopEl.style.height = `${Math.max(0, Math.round(top))}px`;

    scrimBottomEl.style.top = `${Math.max(0, Math.round(bottom))}px`;
    scrimBottomEl.style.left = "0px";
    scrimBottomEl.style.width = `${vw}px`;
    scrimBottomEl.style.height = `${Math.max(0, Math.round(vh - bottom))}px`;

    scrimLeftEl.style.top = `${Math.max(0, Math.round(top))}px`;
    scrimLeftEl.style.left = "0px";
    scrimLeftEl.style.width = `${Math.max(0, Math.round(left))}px`;
    scrimLeftEl.style.height = `${Math.max(0, Math.round(bottom - top))}px`;

    scrimRightEl.style.top = `${Math.max(0, Math.round(top))}px`;
    scrimRightEl.style.left = `${Math.max(0, Math.round(right))}px`;
    scrimRightEl.style.width = `${Math.max(0, Math.round(vw - right))}px`;
    scrimRightEl.style.height = `${Math.max(0, Math.round(bottom - top))}px`;
  }

  function hideFourPanelScrims() {
    [scrimTopEl, scrimRightEl, scrimBottomEl, scrimLeftEl].forEach((el) => el.classList.add("hidden"));
  }

  function positionStepVisuals(step) {
    if (!active || !popoverEl || !spotlightEl) return;
    if (ducked || liveWatching) return;

    if (bridge?.isAnyBlockingModalOpen?.()) {
      syncModalCompactMode();
      return;
    }

    const target = step?.target ? document.querySelector(step.target) : null;
    const hasVisibleTarget = Boolean(target && isElementVisible(target));
    const vw = window.innerWidth;
    const vh = window.innerHeight;
    const { safeTop } = getSafeBounds();

    popoverEl.classList.remove("is-centered", "is-sheet", "is-modal-compact");
    popoverEl.style.left = "";
    popoverEl.style.top = "";
    popoverEl.style.right = "";
    popoverEl.style.bottom = "";
    popoverEl.style.maxHeight = "";

    if (!hasVisibleTarget) {
      hideFourPanelScrims();
      scrimFullEl.classList.remove("hidden");
      spotlightEl.classList.add("hidden");
      popoverEl.classList.add("is-centered");
      const maxH = Math.max(240, vh - POPOVER_MARGIN * 2);
      popoverEl.style.maxHeight = `${maxH}px`;
      return;
    }

    const raw = target.getBoundingClientRect();
    const isTopbarTarget = Boolean(target.closest(".topbar"));
    const clampTop = isTopbarTarget ? 4 : Math.max(4, safeTop - 6);
    const clampBottom = vh - 6;

    const visTop = Math.max(clampTop, raw.top - SPOTLIGHT_PAD);
    const visBottom = Math.min(clampBottom, raw.bottom + SPOTLIGHT_PAD);
    const visLeft = Math.max(4, raw.left - SPOTLIGHT_PAD);
    const visRight = Math.min(vw - 4, raw.right + SPOTLIGHT_PAD);

    const spotW = Math.max(28, visRight - visLeft);
    const spotH = Math.max(28, visBottom - visTop);

    setFourPanelScrims(visLeft, visTop, spotW, spotH);

    spotlightEl.classList.remove("hidden");
    spotlightEl.style.left = `${Math.round(visLeft)}px`;
    spotlightEl.style.top = `${Math.round(visTop)}px`;
    spotlightEl.style.width = `${Math.round(spotW)}px`;
    spotlightEl.style.height = `${Math.round(spotH)}px`;

    const isDone = isComplexMode() ? isStepComplete(step) : completedStepIds.has(step.id);
    if (step.targetTag) {
      targetTagEl.classList.remove("hidden");
      targetTagEl.textContent = isDone ? "✓ 本步功能已全部体验" : step.targetTag;
      targetTagEl.classList.toggle("is-done", isDone);
      targetTagEl.classList.toggle("is-below", visTop < 36);
    } else {
      targetTagEl.classList.add("hidden");
    }

    if (isNarrowSheetViewport()) {
      popoverEl.classList.add("is-sheet");
      const nav = document.getElementById("mobileBottomNav");
      const navVisible = nav && window.getComputedStyle(nav).display !== "none";
      const bottomOffset = navVisible ? nav.offsetHeight + 10 : POPOVER_MARGIN;
      const sheetMaxH = Math.max(220, Math.min(Math.round(vh * 0.52), vh - bottomOffset - 56));
      popoverEl.style.left = `${POPOVER_MARGIN}px`;
      popoverEl.style.right = `${POPOVER_MARGIN}px`;
      popoverEl.style.bottom = `${bottomOffset}px`;
      popoverEl.style.maxHeight = `${sheetMaxH}px`;
      return;
    }

    const gap = 16;
    const popMaxH = Math.max(260, vh - POPOVER_MARGIN * 2);
    popoverEl.style.maxHeight = `${popMaxH}px`;

    const popRect = popoverEl.getBoundingClientRect();
    const pw = Math.min(popRect.width || 420, vw - POPOVER_MARGIN * 2);
    const ph = Math.min(popRect.height || 380, popMaxH);

    // Avoid covering elevated #kpiRibbon on Step 2 / Step 3 so all 4 KPI cards remain 100% visible
    const kpiEl = isComplexMode() && step.elevateSelectors?.includes("#kpiRibbon")
      ? document.getElementById("kpiRibbon")
      : null;
    const kpiBottom =
      kpiEl && isElementVisible(kpiEl) && isTopbarTarget
        ? Math.ceil(kpiEl.getBoundingClientRect().bottom) + 10
        : 0;
    if (kpiBottom > 0) {
      const belowKpiMaxH = Math.max(240, vh - kpiBottom - POPOVER_MARGIN);
      popoverEl.style.maxHeight = `${belowKpiMaxH}px`;
      const adjPop = popoverEl.getBoundingClientRect();
      const adjPw = Math.min(adjPop.width || 420, vw - POPOVER_MARGIN * 2);
      const adjLeft = Math.max(
        POPOVER_MARGIN,
        Math.min(visLeft + spotW / 2 - adjPw / 2, vw - adjPw - POPOVER_MARGIN)
      );
      popoverEl.style.left = `${Math.round(adjLeft)}px`;
      popoverEl.style.top = `${Math.round(kpiBottom)}px`;
      return;
    }

    const effectiveBottomStart = visBottom + gap + (visTop < 36 ? 22 : 0);
    const spaceBottom = vh - POPOVER_MARGIN - effectiveBottomStart;
    const spaceTop = visTop - gap - POPOVER_MARGIN;
    const spaceRight = vw - POPOVER_MARGIN - (visRight + gap);
    const spaceLeft = visLeft - gap - POPOVER_MARGIN;

    const orderMap = {
      bottom: ["bottom", "top", "right", "left"],
      top: ["top", "bottom", "right", "left"],
      right: ["right", "left", "bottom", "top"],
      left: ["left", "right", "bottom", "top"],
    };
    const candidates = orderMap[step.prefer || "bottom"] || ["bottom", "right", "left", "top"];

    const fits = {
      bottom: spaceBottom >= ph,
      top: spaceTop >= ph,
      right: spaceRight >= pw,
      left: spaceLeft >= pw,
    };

    let chosen = candidates.find((side) => fits[side]) || null;
    if (!chosen) {
      const scored = [
        { side: "right", ratio: spaceRight / Math.max(1, pw) },
        { side: "left", ratio: spaceLeft / Math.max(1, pw) },
        { side: "bottom", ratio: spaceBottom / Math.max(1, ph) },
        { side: "top", ratio: spaceTop / Math.max(1, ph) },
      ].sort((a, b) => b.ratio - a.ratio);
      chosen = scored[0].ratio >= 0.72 ? scored[0].side : "corner";
    }

    let left = 0;
    let top = 0;
    const spotCenterX = visLeft + spotW / 2;
    const spotCenterY = visTop + spotH / 2;

    if (chosen === "bottom") {
      top = effectiveBottomStart;
      left = spotCenterX - pw / 2;
    } else if (chosen === "top") {
      top = visTop - gap - ph;
      left = spotCenterX - pw / 2;
    } else if (chosen === "right") {
      left = visRight + gap;
      top = Math.max(safeTop, Math.min(spotCenterY - ph / 2, vh - POPOVER_MARGIN - ph));
    } else if (chosen === "left") {
      left = visLeft - gap - pw;
      top = Math.max(safeTop, Math.min(spotCenterY - ph / 2, vh - POPOVER_MARGIN - ph));
    } else {
      left = vw - pw - POPOVER_MARGIN - 6;
      top = vh - ph - POPOVER_MARGIN - 6;
    }

    left = Math.max(POPOVER_MARGIN, Math.min(left, vw - pw - POPOVER_MARGIN));
    top = Math.max(POPOVER_MARGIN, Math.min(top, vh - ph - POPOVER_MARGIN));

    popoverEl.style.left = `${Math.round(left)}px`;
    popoverEl.style.top = `${Math.round(top)}px`;
  }

  function renderTasksAndExtra(step) {
    const taskSection = rootEl.querySelector("#tourTaskSection");
    const taskList = rootEl.querySelector("#tourTaskList");
    const taskCounter = rootEl.querySelector("#tourTaskCounter");
    const extraSlot = rootEl.querySelector("#tourExtraSlot");
    const tasks = getStepTasks(step);

    if (taskSection && taskList) {
      if (isComplexMode() && tasks.length > 0) {
        const doneCnt = tasks.filter((t) => t.done).length;
        taskSection.classList.remove("hidden");
        if (taskCounter) taskCounter.textContent = `${doneCnt} / ${tasks.length}`;
        taskList.innerHTML = tasks
          .map((t) => {
            const focusAttr = t.focusSelector
              ? ` data-focus-sel="${escapeHtml(t.focusSelector)}" title="点击定位对应控件"`
              : "";
            return `<li class="tour-task-item${t.done ? " is-done" : ""}${
              t.focusSelector ? " has-focus" : ""
            }"${focusAttr}>
              <span class="tour-task-check" aria-hidden="true">${t.done ? "✓" : "○"}</span>
              <span class="tour-task-label">${escapeHtml(t.label)}</span>
            </li>`;
          })
          .join("");
      } else {
        taskSection.classList.add("hidden");
        taskList.innerHTML = "";
      }
    }

    if (extraSlot) {
      const html = typeof step.renderExtraHtml === "function" ? step.renderExtraHtml() : "";
      if (html) {
        extraSlot.innerHTML = html;
        extraSlot.classList.remove("hidden");
      } else {
        extraSlot.innerHTML = "";
        extraSlot.classList.add("hidden");
      }
    }
  }

  function updateStepLiveUi(step, idx, customDoneMsg = null) {
    if (!rootEl || !step) return;
    renderTasksAndExtra(step);

    const banner = rootEl.querySelector("#tourActionBanner");
    const ico = rootEl.querySelector("#tourActionIco");
    const txt = rootEl.querySelector("#tourActionText");
    const nextBtn = rootEl.querySelector("#tourBtnNext");
    const lockPill = rootEl.querySelector("#tourLockPill");
    const skipBtn = rootEl.querySelector("#tourBtnSkip");
    const closeBtn = rootEl.querySelector("#tourBtnClose");

    const isWelcome = !step.target;
    const complex = isComplexMode();
    const tasks = getStepTasks(step);
    const doneCount = tasks.filter((t) => t.done).length;
    const isDone = complex ? isStepComplete(step) : completedStepIds.has(step.id);

    if (banner && ico && txt) {
      banner.classList.toggle("hidden", isWelcome);
      banner.classList.toggle("is-done", isDone);
      if (!isWelcome) {
        ico.textContent = isDone ? "✓" : "👆";
        if (isDone) {
          txt.textContent = customDoneMsg || step.doneText || "已完成本步全部实操！";
        } else if (complex && tasks.length > 0) {
          const remaining = tasks.length - doneCount;
          txt.textContent =
            customDoneMsg ||
            `已完成 ${doneCount} / ${tasks.length} 项，还需完成 ${remaining} 项功能体验后解锁下一步`;
        } else {
          txt.textContent = customDoneMsg || step.actionPrompt || "";
        }
      }
    }

    if (spotlightEl) {
      spotlightEl.classList.toggle("is-done", isDone);
    }
    if (targetTagEl && step.targetTag) {
      targetTagEl.textContent = isDone ? "✓ 本步功能已全部体验" : step.targetTag;
      targetTagEl.classList.toggle("is-done", isDone);
    }

    // Strict footer gating in Complex Mode:
    // - First-time external users: only Step 1 (before committing) has skip & close buttons; Steps 2..11 offer discreet internal token skip
    // - Internal staff (verified cookie/token) OR returning users who already completed once: can skip/close at ANY step!
    // - Steps 2..11 hide Next button until ALL sub-tasks are completed
    const allowCloseNow = canClose();
    const isLast = idx === steps.length - 1;
    const freeSkipAll = hasEverCompletedTour() || isInternalStaff();
    const minBtn = rootEl.querySelector("#tourBtnMinimize");
    if (minBtn) minBtn.classList.toggle("hidden", isWelcome);
    if (closeBtn) closeBtn.classList.toggle("hidden", !allowCloseNow);
    if (skipBtn) {
      skipBtn.classList.toggle("hidden", !allowCloseNow || (isLast && !freeSkipAll));
      skipBtn.textContent = "跳过引导";
    }
    const internalToggle = rootEl.querySelector("#tourBtnInternalToggle");
    const internalGate = rootEl.querySelector("#tourInternalGate");
    if (internalToggle) {
      internalToggle.classList.toggle("hidden", allowCloseNow || !complex);
    }
    if (internalGate && (allowCloseNow || !complex)) {
      internalGateOpen = false;
      internalGate.classList.add("hidden");
    }

    if (nextBtn && lockPill) {
      const mustLockNext = complex && !isWelcome && !isDone;
      nextBtn.classList.toggle("hidden", mustLockNext);
      lockPill.classList.toggle("hidden", !mustLockNext);
      if (mustLockNext) {
        lockPill.textContent = `待完成 ${doneCount} / ${Math.max(1, tasks.length)} 项实操`;
      }
      nextBtn.classList.toggle("is-ready-pulse", isDone && !isWelcome);
    }

    // Update progress dots locked/done states
    const dotsEl = rootEl.querySelector("#tourDots");
    if (dotsEl) {
      dotsEl.querySelectorAll("button[data-tour-idx]").forEach((dot) => {
        const i = Number(dot.dataset.tourIdx);
        const s = steps[i];
        if (!s) return;
        const sDone = completedStepIds.has(s.id) || (complex && i > 0 && isStepComplete(s));
        dot.classList.toggle("is-done", sDone);
        const locked = complex && i > maxUnlockedIdx;
        dot.disabled = locked;
        dot.classList.toggle("is-locked", locked);
      });
    }

    if (liveWatching) {
      updateLiveWatchBar();
    } else {
      requestAnimationFrame(() => syncModalCompactMode());
    }
  }

  function renderStepContent(step, idx) {
    const complex = isComplexMode();
    rootEl.querySelector("#tourStepBadge").textContent = step.badge || "交互引导";
    rootEl.querySelector("#tourStepCounter").textContent = `${idx + 1} / ${steps.length}`;
    rootEl.querySelector("#tourStepTitle").textContent = step.title || "";
    rootEl.querySelector("#tourStepSummary").textContent = step.summary || "";

    const isWelcomeStep = step.id === "welcome";
    const isLast = idx === steps.length - 1;

    const warnEl = rootEl.querySelector("#tourWelcomeWarning");
    if (warnEl) {
      if (isWelcomeStep && complex && isInternalStaff()) {
        warnEl.innerHTML =
          "<strong>🔓 已识别内部人员身份：</strong>无论是否体验过一遍，你在整个引导的<strong>任意步骤</strong>均可随时点击「跳过引导」、右上角「✕」或按 `Esc` 退出。";
        warnEl.classList.remove("hidden");
      } else if (isWelcomeStep && complex && hasEverCompletedTour()) {
        warnEl.innerHTML =
          "<strong>✨ 已完成过完整体验：</strong>你之前已完整体验过一遍系统功能，本次重新体验可在<strong>任意步骤</strong>随时点击「跳过引导」、右上角「✕」或按 `Esc` 退出。";
        warnEl.classList.remove("hidden");
      } else if (isWelcomeStep && complex && !committed) {
        warnEl.innerHTML =
          "<strong>⚠️ 完整功能实操提示：</strong>点击下方「开始完整实操体验」后，你将<strong>完整体验系统的所有展示功能</strong>（每步体验完全部功能后才会出现「下一步」，且除本步外后续禁止跳过；中途关闭网页再次打开也会自动续接当前进度）。如仅需跳过，请现在点击左下角「跳过引导」。";
        warnEl.classList.remove("hidden");
      } else if (isWelcomeStep && complex && committed) {
        warnEl.innerHTML =
          "<strong>ℹ️ 已处于完整实操模式：</strong>你已开始全站完整体验，点击下方按钮继续未完成的实操步骤。";
        warnEl.classList.remove("hidden");
      } else {
        warnEl.classList.add("hidden");
        warnEl.innerHTML = "";
      }
    }

    const listEl = rootEl.querySelector("#tourFeatureList");
    listEl.innerHTML = (step.items || [])
      .map((it) => {
        const focusAttr = it.focusSelector
          ? ` data-focus-sel="${escapeHtml(it.focusSelector)}" title="悬停或点击高亮页面中对应的真实控件"`
          : "";
        const focusBadge = it.focusSelector
          ? '<span class="tour-item-locate" aria-hidden="true">定位高亮</span>'
          : "";
        return `<li class="tour-feature-item${it.focusSelector ? " has-focus" : ""}"${focusAttr}>
          <div class="tour-item-head">
            <strong class="tour-item-pill">${escapeHtml(it.label)}</strong>
            ${focusBadge}
          </div>
          <span class="tour-item-desc">${formatRichText(it.desc)}</span>
        </li>`;
      })
      .join("");

    const dotsEl = rootEl.querySelector("#tourDots");
    dotsEl.innerHTML = steps
      .map((s, i) => {
        const locked = complex && i > maxUnlockedIdx;
        return `<button type="button" class="tour-dot${i === idx ? " active" : ""}${
          completedStepIds.has(s.id) ? " is-done" : ""
        }${locked ? " is-locked" : ""}" data-tour-idx="${i}" role="tab" aria-selected="${
          i === idx ? "true" : "false"
        }" ${locked ? "disabled" : ""} aria-label="第 ${i + 1} 步：${escapeHtml(s.title)}" title="${
          locked ? `请先完成前置步骤解锁：${escapeHtml(s.title)}` : `${i + 1}. ${escapeHtml(s.title)}`
        }"></button>`;
      })
      .join("");

    const prevBtn = rootEl.querySelector("#tourBtnPrev");
    const nextBtn = rootEl.querySelector("#tourBtnNext");

    prevBtn.disabled = idx === 0;
    prevBtn.classList.toggle("is-disabled", idx === 0);

    nextBtn.textContent = isWelcomeStep
      ? complex
        ? committed
          ? "继续完整实操体验 →"
          : "开始完整实操体验 →"
        : "开始动手体验 →"
      : isLast
      ? "完成引导 ✓"
      : "下一步 →";

    if (isWelcomeStep) {
      const handsOnCount = steps.filter((s) => s.stepLabel).length;
      const summaryEl = rootEl.querySelector("#tourStepSummary");
      if (summaryEl) {
        summaryEl.textContent = complex
          ? `接下来 ${handsOnCount} 个实操环节将带你亲手操作全站全部展示功能（除内部设置/答辩录屏外），实时观察模型、时间轴、阈值、智能体与自进化闭环的真实联动。`
          : `接下来 ${handsOnCount} 个实操环节会依次高亮页面上的真实按钮与面板，你可以直接点击、缩放、提问并查看实时反馈；悬停或点击引导窗内的功能卡片还能精准定位对应控件。`;
      }
    }

    updateStepLiveUi(step, idx);
  }

  function bindCurrentStepAction(step, idx) {
    clearStepActionBinding();
    if (typeof step.bindAction !== "function") return;

    stepAbortCtrl = new AbortController();
    const { signal } = stepAbortCtrl;

    step.bindAction(signal, (customMsg) => {
      if (!active || currentIdx !== idx) return;
      if (!isComplexMode()) {
        const firstTimeForStep = !completedStepIds.has(step.id);
        completedStepIds.add(step.id);
        syncStepCompletion(step, idx, { customMsg, allowAutoAdvance: firstTimeForStep });
      }
    });
  }

  function scheduleReposition() {
    if (!active) return;
    if (repositionRaf) cancelAnimationFrame(repositionRaf);
    repositionRaf = requestAnimationFrame(() => {
      repositionRaf = 0;
      if (!active) return;
      positionStepVisuals(steps[currentIdx]);
    });
  }

  function goTo(idx) {
    if (!active || !steps.length) return;
    const clamped = Math.max(0, Math.min(steps.length - 1, idx));
    const prevIdx = currentIdx;
    currentIdx = clamped;
    if (currentIdx > maxUnlockedIdx) {
      maxUnlockedIdx = currentIdx;
    }
    if (currentIdx > 0) {
      committed = true;
      if (isComplexMode()) clearTourStorage();
    }
    const step = steps[currentIdx];

    clearStepActionBinding();
    clearSubHighlights();
    clearElevatedElements();

    if (clamped !== prevIdx && typeof bridge?.cleanupStepOverlays === "function") {
      bridge.cleanupStepOverlays();
    }

    if (step.view && typeof bridge?.switchView === "function") {
      bridge.switchView(step.view);
    }

    if (typeof step.onEnter === "function") {
      try {
        step.onEnter();
      } catch {
        // Ignore onEnter errors
      }
    }

    renderStepContent(step, currentIdx);
    const bodyEl = rootEl.querySelector("#tourPopBody");
    if (bodyEl) bodyEl.scrollTop = 0;

    if (scrollSettleTimer) {
      clearTimeout(scrollSettleTimer);
      scrollSettleTimer = null;
    }

    bindCurrentStepAction(step, currentIdx);
    syncStepCompletion(step, currentIdx);

    requestAnimationFrame(() => {
      if (!active) return;
      applySubHighlights(step);
      applyElevatedElements(step);
      const target = step.target ? document.querySelector(step.target) : null;
      if (target && isElementVisible(target)) {
        scrollTargetIntoSafeView(target);
      } else if (!step.target) {
        window.scrollTo({ top: 0, behavior: "auto" });
      }
      positionStepVisuals(step);
      scrollSettleTimer = setTimeout(() => {
        if (!active) return;
        applySubHighlights(steps[currentIdx]);
        applyElevatedElements(steps[currentIdx]);
        positionStepVisuals(steps[currentIdx]);
      }, 340);
    });
  }

  function handleCrossPageSync() {
    if (!active || !isComplexMode()) return;
    const snap = readProgress();
    if (!snap || !snap.stepTasks) return;
    const remoteOur = snap.stepTasks["our-workbench"];
    if (remoteOur && typeof remoteOur === "object") {
      const localOur = ensureTaskBag("our-workbench");
      localOur.enteredOur = Boolean(localOur.enteredOur || remoteOur.enteredOur);
      localOur.ourActiveMs = Math.max(Number(localOur.ourActiveMs) || 0, Number(remoteOur.ourActiveMs) || 0);
      localOur.ourInteractions = Math.max(
        Number(localOur.ourInteractions) || 0,
        Number(remoteOur.ourInteractions) || 0
      );
      localOur.ourDone = Boolean(
        localOur.ourDone ||
          remoteOur.ourDone ||
          (localOur.ourActiveMs >= 5000 && localOur.ourInteractions >= 1)
      );
      localOur.visitedEvolution = Boolean(localOur.visitedEvolution || remoteOur.visitedEvolution);
      localOur.readRequiredReport = Boolean(localOur.readRequiredReport || remoteOur.readRequiredReport);
      localOur.readOtherReport = Boolean(localOur.readOtherReport || remoteOur.readOtherReport);
      if (remoteOur.otherReportName) localOur.otherReportName = remoteOur.otherReportName;
    }

    const curStep = steps[currentIdx];
    if (curStep && curStep.id === "our-workbench") {
      const doneNow = syncStepCompletion(curStep, currentIdx);
      if (doneNow && currentIdx < steps.length - 1) {
        const nextIdx = currentIdx + 1;
        const nextTitle = steps[nextIdx]?.stepLabel || steps[nextIdx]?.title || "下一步";
        bridge?.showToast?.(
          `🎉 欢迎回到馆员工作台！已完成自进化闭环与报告阅读，自动进入第 ${nextIdx + 1} 步：${nextTitle}`,
          3800
        );
        goTo(nextIdx);
      }
    }
  }

  function notifyEvent(eventName, detail = {}) {
    if (!active || !steps.length) return;
    const step = steps[currentIdx];
    if (!step) return;
    const complex = isComplexMode();

    if (eventName === "model_switch") {
      if (step.id === "model-switch") {
        if (!step2BaselineKpi && detail.before) step2BaselineKpi = detail.before;
        if (detail.after) step2LatestKpi = detail.after;
        if (complex && detail.modelName) {
          const bag = ensureTaskBag("model-switch");
          if (!Array.isArray(bag.switchedModels)) bag.switchedModels = [];
          const baseModel = step2BaselineKpi?.activeModel || "";
          if (detail.modelName !== baseModel && !bag.switchedModels.includes(detail.modelName)) {
            bag.switchedModels.push(detail.modelName);
          }
          const doneNow = syncStepCompletion(step, currentIdx);
          // Auto-duck briefly to corner mini-window so user clearly observes top 4 KPIs & live camera bbox changes
          if (detail.after) {
            const a = detail.after;
            const accStr = a.accuracyPct === null ? "--" : `${a.accuracyPct.toFixed(1)}%`;
            duck({
              text: `已切换至模型 ${a.activeModelShort}（精度 ${accStr} · 工单 ${a.pendingTickets}/${a.totalTickets} · 提醒 ${a.remindersSent}），请观察画面检测框与顶部 KPI`,
              holdMs: 3200,
              ready: doneNow,
            });
          }
        }
      }
      return;
    }

    if (eventName === "playback_state") {
      if (step.id === "timeline" && complex) {
        if (detail.playing) {
          setLiveWatch(true);
        } else {
          const bag = ensureTaskBag("timeline");
          const played = Number(bag.playedFrames) || 0;
          const camPlayed = Number(bag.playedCameraFrames) || 0;
          const fpPlayed = Number(bag.playedFloorplanFrames) || 0;
          const needMore =
            played < PLAY_MIN_FRAMES ||
            camPlayed < PLAY_MIN_CAMERA_FRAMES ||
            fpPlayed < PLAY_MIN_FLOORPLAN_FRAMES;
          const atEnd = Boolean(detail.kpi && detail.kpi.pos >= detail.kpi.totalFrames - 1);
          // If playback started near closing time and hit the last frame before reaching target frames, auto-wrap to frame 0
          if (atEnd && liveWatching && played > 0 && needMore) {
            setTimeout(() => {
              if (active && steps[currentIdx]?.id === "timeline" && liveWatching) {
                bridge?.startPlay?.();
              }
            }, 160);
            return;
          }
          setLiveWatch(false);
          syncStepCompletion(step, currentIdx);
        }
      }
      return;
    }

    if (eventName === "frame_change") {
      if (step.id === "model-switch" && detail.source === "tour" && detail.after) {
        step2BaselineKpi = detail.after;
        step2LatestKpi = detail.after;
        updateStepLiveUi(step, currentIdx);
        return;
      }
      if (step.id === "tickets" && complex) {
        const bag = ensureTaskBag("tickets");
        const isUserSliceJump =
          detail.source === "highlight" ||
          detail.source === "slider" ||
          detail.source === "step" ||
          detail.source === "step6_slice";
        if (bag.thresholdAdjusted && isUserSliceJump && detail.before && detail.after) {
          if (detail.before.pos !== detail.after.pos) {
            bag.thresholdSliceObserved = true;
            step6SliceDiff = { before: detail.before, after: detail.after };
            bag.lastSliceDiff = step6SliceDiff;
          } else if (!bag.thresholdSliceObserved) {
            bridge?.showToast?.("当前已在该时间切片，请点击另一个不同的时间切片观察变化", 2600);
          }
        }
        requestAnimationFrame(() => {
          if (!active || steps[currentIdx]?.id !== "tickets") return;
          applySubHighlights(steps[currentIdx]);
          const doneNow = syncStepCompletion(
            steps[currentIdx],
            currentIdx,
            bag.thresholdSliceObserved && isUserSliceJump
              ? {
                  customMsg: `✓ 已切换至 ${detail.after?.timeLabel || ""} (#${(detail.after?.pos || 0) + 1})！请对比新阈值下工单总数与信息中心只读提醒数的真实变化`,
                }
              : {}
          );
          if (bag.thresholdSliceObserved && isUserSliceJump && detail.before && detail.after) {
            const b = detail.before;
            const a = detail.after;
            duck({
              text: `新阈值下已切至 ${a.timeLabel}(#${a.pos + 1})：工单 ${b.totalTickets}→${a.totalTickets} · 信息中心提醒 ${b.remindersSent}→${a.remindersSent}，请观察变化`,
              holdMs: 3800,
              ready: doneNow,
            });
          }
        });
        return;
      }
      if (step.id === "timeline") {
        if (!step3BaselineKpi && detail.before) step3BaselineKpi = detail.before;
        if (detail.after) step3LatestKpi = detail.after;
        if (complex) {
          const bag = ensureTaskBag("timeline");
          if (detail.source === "play") {
            if (bridge?.getPageMode?.() === "staff") {
              const camEl = document.getElementById("cameraStage");
              const fpEl = document.getElementById("floorplanGrid");
              const camVis = isElementMeaningfullyInViewport(camEl);
              const fpVis = isElementMeaningfullyInViewport(fpEl);
              if (camVis || fpVis) {
                bag.playedFrames = (Number(bag.playedFrames) || 0) + 1;
              }
              if (camVis) {
                bag.playedCameraFrames = (Number(bag.playedCameraFrames) || 0) + 1;
              }
              if (fpVis) {
                bag.playedFloorplanFrames = (Number(bag.playedFloorplanFrames) || 0) + 1;
              }
              // Once camera has been watched for >= 10 frames and floorplan is still below the fold, smoothly scroll to floorplan!
              if (
                !step3AutoScrolledFloorplan &&
                (bag.playedCameraFrames || 0) >= PLAY_MIN_CAMERA_FRAMES &&
                (bag.playedFloorplanFrames || 0) < PLAY_MIN_FLOORPLAN_FRAMES &&
                !fpVis &&
                fpEl
              ) {
                step3AutoScrolledFloorplan = true;
                fpEl.scrollIntoView({ behavior: "smooth", block: "center" });
                bridge?.showToast?.(
                  `✓ 实景画面已观摩满 ${PLAY_MIN_CAMERA_FRAMES} 帧！已自动滚动至「108 座实时态势平面图」，请继续观摩平面图变化 ${PLAY_MIN_FLOORPLAN_FRAMES} 帧`,
                  4000
                );
              }
              const allPlayDone =
                (bag.playedFrames || 0) >= PLAY_MIN_FRAMES &&
                (bag.playedCameraFrames || 0) >= PLAY_MIN_CAMERA_FRAMES &&
                (bag.playedFloorplanFrames || 0) >= PLAY_MIN_FLOORPLAN_FRAMES;
              if (allPlayDone && !bag.playDoneNotified) {
                bag.playDoneNotified = true;
                bridge?.showToast?.(
                  `🎉 实景画面与 108 座平面图均已观摩达标（共 ${bag.playedFrames} 帧）！可随时暂停返回引导`,
                  3800
                );
              }
            }
          } else if (detail.source === "step") {
            bag.stepOrSpeed = true;
          } else if (detail.source === "slider") {
            bag.scrubSlider = true;
          } else if (detail.source === "highlight") {
            bag.highlightChip = true;
          }
          const doneNow = syncStepCompletion(step, currentIdx);
          if (
            (detail.source === "highlight" || detail.source === "slider") &&
            detail.after &&
            !liveWatching
          ) {
            const a = detail.after;
            duck({
              text: `已切至 ${a.timeLabel}(#${a.pos + 1})：预约 ${a.occupancyPct.toFixed(1)}% · 工单 ${a.pendingTickets}/${a.totalTickets} · 提醒 ${a.remindersSent}，请观察画面与 KPI`,
              holdMs: 3000,
              ready: doneNow,
            });
          }
        }
      }
      return;
    }

    if (eventName === "camera_zoom") {
      if (step.id === "camera" && complex) {
        const bag = ensureTaskBag("camera");
        if (!Array.isArray(bag.zoomSpots)) bag.zoomSpots = [];
        const nx = Number(detail.nx);
        const ny = Number(detail.ny);
        const isDistinct = bag.zoomSpots.every(
          (p) => Math.hypot(nx - Number(p.nx), ny - Number(p.ny)) >= 0.04
        );
        if (isDistinct) {
          bag.zoomSpots.push({ nx: Math.round(nx * 1000) / 1000, ny: Math.round(ny * 1000) / 1000 });
          const cnt = bag.zoomSpots.length;
          const hint =
            cnt < ZOOM_MIN_SPOTS
              ? `已放大第 ${cnt} / ${ZOOM_MIN_SPOTS} 处！再次点击画面复原后，请再点击另 ${ZOOM_MIN_SPOTS - cnt} 个不同位置`
              : `✓ 已完成 ${ZOOM_MIN_SPOTS} 处实景画面自适应放大！`;
          const doneNow = syncStepCompletion(step, currentIdx, { customMsg: hint });
          if (isMobileViewport()) {
            duck({
              text: `🔍 已放大第 ${Math.min(cnt, ZOOM_MIN_SPOTS)}/${ZOOM_MIN_SPOTS} 处，观察完细节后双击画面复原`,
              holdMs: 0,
              ready: doneNow,
            });
          }
        } else if (bag.zoomSpots.length < ZOOM_MIN_SPOTS) {
          bridge?.showToast?.("请点击实景画面中另一个不同的位置进行放大（需放大 3 个不同位置）", 2600);
        }
      }
      return;
    }

    if (eventName === "camera_zoom_reset") {
      if (step.id === "camera" && ducked) {
        unduck();
      }
      return;
    }

    if (eventName === "seat_modal_open") {
      if (step.id === "floorplan" && complex && detail.seatId) {
        const bag = ensureTaskBag("floorplan");
        if (!Array.isArray(bag.inspectedSeats)) bag.inspectedSeats = [];
        if (!bag.inspectedSeats.includes(detail.seatId)) {
          bag.inspectedSeats.push(detail.seatId);
          const cnt = bag.inspectedSeats.length;
          const hint =
            cnt < FLOORPLAN_MIN_SEATS
              ? `已查看 ${cnt} / ${FLOORPLAN_MIN_SEATS} 个座位（${detail.seatId}），关闭弹窗后再点开 1 个不同座位`
              : `✓ 已点开 ${FLOORPLAN_MIN_SEATS} 个不同座位（${bag.inspectedSeats.join("、")}）！关闭弹窗后点击「下一步 →」`;
          syncStepCompletion(step, currentIdx, { customMsg: hint });
        } else if (bag.inspectedSeats.length < FLOORPLAN_MIN_SEATS) {
          bridge?.showToast?.(`已查看过 ${detail.seatId}，请关闭弹窗后点开另一个不同的座位`, 2600);
        }
      } else if (step.id === "tickets" && complex && detail.seatId) {
        ensureTaskBag("tickets").locateOrInspect = true;
        syncStepCompletion(step, currentIdx);
      }
      return;
    }

    if (eventName === "thresholds_applied") {
      if (step.id === "tickets" && complex) {
        const b = detail.before?.thresholds;
        const a = detail.thresholds;
        const actuallyChanged =
          !b ||
          !a ||
          Number(b.t1_min) !== Number(a.t1_min) ||
          Number(b.t2_min) !== Number(a.t2_min) ||
          Number(b.absence_min ?? b.t3_min) !== Number(a.absence_min);
        if (!actuallyChanged) {
          bridge?.showToast?.("请至少修改一项阈值分钟数后再点击「应用并重算」，以观察工单与提醒变化", 3200);
          return;
        }
        step6ThresholdDiff = {
          before: detail.before,
          after: detail.after,
          thresholds: detail.thresholds,
        };
        const bag = ensureTaskBag("tickets");
        bag.thresholdAdjusted = true;
        bag.lastDiff = step6ThresholdDiff;
        // Highlight timeline bar so user can also click any top timeline highlight/slider directly
        const tlBar = document.querySelector(".timeline-bar");
        if (tlBar && !activeSubHighlightEls.includes(tlBar)) {
          tlBar.classList.add("tour-sub-highlight");
          activeSubHighlightEls.push(tlBar);
        }
        syncStepCompletion(step, currentIdx, {
          customMsg:
            "✓ 阈值已重算！接下来请点击任意时间切片（顶部时间轴/高光节点或下方切片按钮），观察工单与信息中心提醒数变化",
        });
      }
      return;
    }

    if (eventName === "ticket_review_action") {
      if (step.id === "tickets" && complex) {
        ensureTaskBag("tickets").reviewAction = true;
        syncStepCompletion(step, currentIdx);
      }
      return;
    }

    if (eventName === "agent_chat_start") {
      if (step.id === "ops-qa" && detail.role === "librarian" && complex) {
        opsAgentPending = true;
        updateStepLiveUi(step, currentIdx, "⏳ 馆员运维智能体正在调用工具分析，请等待完整回复结束后再继续...");
        if (isMobileViewport()) {
          duck({ text: "⏳ 馆员智能体正在流式回复，已缩至小窗方便阅读轨迹与回答", holdMs: 0 });
        }
      } else if (step.id === "reader-chat" && detail.role === "reader" && complex) {
        const txt = String(detail.text || "");
        const looksRepair = /报修|故障|坏了|松动|不亮|维修|漏水|反馈给管理员/.test(txt);
        if (looksRepair) readerRepairPending = true;
        else readerFindPending = true;
        updateStepLiveUi(
          step,
          currentIdx,
          looksRepair
            ? "⏳ 正在提交设施报修并等待中台大模型审核回复..."
            : "⏳ 读者智能找座助手正在规划并生成推荐卡片，请等待回复完成..."
        );
        if (isMobileViewport()) {
          duck({
            text: looksRepair
              ? "⏳ 中台大模型正在审核报修，已缩至小窗方便查看结果"
              : "⏳ 读者智能找座助手正在推荐座位，已缩至小窗方便查看卡片",
            holdMs: 0,
          });
        }
      }
      return;
    }

    if (eventName === "agent_chat_done") {
      if (step.id === "ops-qa" && detail.role === "librarian" && complex) {
        opsAgentPending = false;
        if (detail.completed) {
          ensureTaskBag("ops-qa").replyCompleted = true;
          const doneNow = syncStepCompletion(step, currentIdx, {
            customMsg: "✓ 馆员智能体已完成回复！浏览完流式回答后即可点击「下一步 →」",
          });
          if (ducked) {
            duck({
              text: "✓ 馆员智能体已回复完毕！阅读后点击右侧返回引导进入下一步",
              holdMs: 0,
              ready: doneNow,
            });
          }
        } else {
          if (ducked) unduck();
          updateStepLiveUi(
            step,
            currentIdx,
            detail.aborted
              ? "本轮回复已暂停，请重新提问并等待智能体完整回复结束"
              : "请求未成功完成，请重试提问并等待智能体回复完成"
          );
        }
      } else if (step.id === "reader-chat" && detail.role === "reader" && complex) {
        const bag = ensureTaskBag("reader-chat");
        const txt = String(detail.text || "");
        const isRepair = Boolean(
          detail.hasReportTicket || /报修|故障|坏了|松动|不亮|维修|漏水|反馈给管理员/.test(txt)
        );
        readerRepairPending = false;
        readerFindPending = false;

        if (detail.completed) {
          if (isRepair) {
            bag.repairDone = true;
            const doneNow = syncStepCompletion(step, currentIdx, {
              customMsg: "✓ 设施异常报修审核回复已完成！",
            });
            if (ducked) {
              duck({
                text: "✓ 设施报修审核回复已完成！查看后点击右侧返回引导",
                holdMs: 0,
                ready: doneNow,
              });
            }
          } else {
            bag.findSeatDone = true;
            const msg = detail.hasCards
              ? "✓ 找座推荐已生成！请点击卡片上的「前往预约 · 选座图」体验实时选座平面图"
              : "✓ 找座回复已完成！若未出推荐卡片，请再点上方快捷找座按钮以体验选座平面图";
            const doneNow = syncStepCompletion(step, currentIdx, { customMsg: msg });
            if (ducked) {
              duck({
                text: detail.hasCards
                  ? "✓ 推荐座位卡片已生成！可点「前往预约 · 选座图」或返回引导"
                  : "✓ 找座回复已完成！点击右侧返回引导继续",
                holdMs: 0,
                ready: doneNow,
              });
            }
          }
        } else {
          if (ducked) unduck();
          updateStepLiveUi(step, currentIdx, "请等待读者智能体完整回复结束后继续本步体验");
        }
      }
      return;
    }

    if (eventName === "booking_map_open") {
      if (step.id === "reader-chat" && complex) {
        ensureTaskBag("reader-chat").bookingMapDone = true;
        syncStepCompletion(step, currentIdx, {
          customMsg: "✓ 已展开仿交我办实时选座平面图！",
        });
      }
      return;
    }

    if (eventName === "real_env_open") {
      if (step.id === "reader-chat" && complex) {
        ensureTaskBag("reader-chat").realEnvDone = true;
        syncStepCompletion(step, currentIdx, {
          customMsg: "✓ 已体验「真实环境假设」一期 AI 找座流程短片！",
        });
      }
      return;
    }

    if (eventName === "feedback_submitted") {
      if (step.id === "utilities" && complex) {
        ensureTaskBag("utilities").feedbackSubmitted = true;
        syncStepCompletion(step, currentIdx, {
          customMsg: detail.practice
            ? "✓ 已完成建议 / Bug 提交流程演练（引导期间不写入自进化队列）！"
            : "✓ 已提交反馈至系统自进化队列！",
        });
      }
      return;
    }
  }

  function onTourKeydown(e) {
    if (!active) return;
    if (e.isComposing || e.keyCode === 229) return;
    if (isTypingTarget(document.activeElement)) return;

    if (e.key === "ArrowRight") {
      e.preventDefault();
      const curStep = steps[currentIdx];
      if (isComplexMode() && !isStepComplete(curStep)) {
        nudge();
        return;
      }
      if (currentIdx === 0) {
        committed = true;
        if (isComplexMode()) clearTourStorage();
      }
      if (currentIdx >= steps.length - 1) close("completed");
      else goTo(currentIdx + 1);
    } else if (e.key === "ArrowLeft") {
      e.preventDefault();
      if (currentIdx > 0) goTo(currentIdx - 1);
    }
  }

  function bindGlobalListeners() {
    if (!keyListenerBound) {
      document.addEventListener("keydown", onTourKeydown);
      keyListenerBound = true;
    }
    if (!resizeScrollBound) {
      window.addEventListener("resize", scheduleReposition);
      window.addEventListener("scroll", scheduleReposition, { passive: true });
      window.addEventListener("pagehide", saveProgress);
      document.addEventListener("visibilitychange", () => {
        if (document.visibilityState === "hidden") saveProgress();
        else handleCrossPageSync();
      });
      window.addEventListener("focus", handleCrossPageSync);
      resizeScrollBound = true;
    }
    if (!storageListenerBound) {
      window.addEventListener("storage", (e) => {
        if (e.key === TOUR_PROGRESS_KEY || e.key === null) {
          handleCrossPageSync();
        }
      });
      storageListenerBound = true;
    }
    if (!duckListenAbort) {
      duckListenAbort = new AbortController();
      document.addEventListener(
        "click",
        (e) => {
          if (!active) return;
          if (e.target?.closest?.("button[data-locate]")) {
            duck({
              text: "已为你让开视线，请看平面图高亮与实景自动放大效果",
              holdMs: 5200,
            });
          }
        },
        { signal: duckListenAbort.signal, capture: true }
      );
      document.addEventListener(
        "click",
        (e) => {
          if (!active) return;
          if (e.target?.closest?.("button[data-inspect]")) {
            duck({ text: "已为你让开视线，请查看单座详情与状态轨迹", holdMs: 6500 });
          }
        },
        { signal: duckListenAbort.signal, capture: true }
      );
    }
  }

  function start({ force = false, resetExisting = false } = {}) {
    if (!bridge) return false;
    if (active) return true;
    if (!force && readTourStorage()) return false;
    if (!force && bridge.isAnyBlockingModalOpen?.()) return false;

    ensureDom();
    bindGlobalListeners();
    startModalObserver();

    savedView = {
      mode: bridge.getPageMode?.() || "staff",
      mobileTab: bridge.getMobileTab?.() || "reader",
      librarianTab: bridge.getLibrarianTab?.() || "tickets",
      scrollY: window.scrollY || 0,
    };

    bridge.prepareForTour?.();
    steps = buildSteps();
    completedStepIds = new Set();
    stepTaskState = {};
    committed = false;
    maxUnlockedIdx = 0;
    step2BaselineKpi = null;
    step2LatestKpi = null;
    step3BaselineKpi = null;
    step3LatestKpi = null;
    step3AutoScrolledFloorplan = false;
    step6ThresholdDiff = null;
    step6SliceDiff = null;
    opsAgentPending = false;
    readerFindPending = false;
    readerRepairPending = false;
    if (!steps.length) return false;

    const resume = resetExisting ? null : readProgress();
    if (resume?.savedView) {
      savedView = resume.savedView;
    }
    let startIdx = 0;
    let advancedFromOur = false;
    if (resume) {
      committed = Boolean(resume.committed || resume.idx > 0);
      stepTaskState = resume.stepTasks && typeof resume.stepTasks === "object" ? resume.stepTasks : {};
      resume.done.forEach((id) => {
        if (steps.some((s) => s.id === id)) completedStepIds.add(id);
      });
      if (resume.activeStepId) {
        const foundIdx = steps.findIndex((s) => s.id === resume.activeStepId);
        startIdx = foundIdx >= 0 ? foundIdx : Math.min(resume.idx, steps.length - 1);
      } else {
        startIdx = Math.min(resume.idx, steps.length - 1);
      }
      maxUnlockedIdx = Math.max(startIdx, Math.min(resume.maxUnlockedIdx || startIdx, steps.length - 1));

      // Returning from /our + /evolution after completing Step 8: auto-advance directly to the next step!
      const curStep = steps[startIdx];
      if (
        isComplexMode() &&
        curStep &&
        curStep.id === "our-workbench" &&
        isOurStepAllDone(stepTaskState["our-workbench"])
      ) {
        completedStepIds.add("our-workbench");
        if (startIdx < steps.length - 1) {
          startIdx += 1;
          maxUnlockedIdx = Math.max(maxUnlockedIdx, startIdx);
          advancedFromOur = true;
        }
      }
    }

    active = true;
    currentIdx = startIdx;
    rootEl.classList.remove("hidden");
    if (triggerBtnEl) triggerBtnEl.setAttribute("aria-expanded", "true");

    goTo(startIdx);
    saveProgress();
    if (advancedFromOur && typeof bridge?.showToast === "function") {
      const nextTitle = steps[startIdx]?.stepLabel || steps[startIdx]?.title || "下一步";
      bridge.showToast(
        `🎉 欢迎回到馆员工作台！已完成自进化闭环与报告阅读，已自动引导至第 ${startIdx + 1} 步：${nextTitle}`,
        4000
      );
    } else if (startIdx > 0 && typeof bridge?.showToast === "function") {
      bridge.showToast(`已为你续接上次进度，继续第 ${startIdx + 1} 步完整体验`, 3200);
    }
    popoverEl?.focus?.({ preventScroll: true });
    return true;
  }

  function close(reason = "skipped") {
    if (!active) return;
    if (reason !== "completed" && !canClose()) {
      nudge();
      return;
    }
    active = false;
    committed = false;
    clearStepActionBinding();
    clearSubHighlights();
    clearElevatedElements();
    stopModalObserver();
    if (duckListenAbort) {
      duckListenAbort.abort();
      duckListenAbort = null;
    }
    if (scrollSettleTimer) {
      clearTimeout(scrollSettleTimer);
      scrollSettleTimer = null;
    }
    if (repositionRaf) {
      cancelAnimationFrame(repositionRaf);
      repositionRaf = 0;
    }

    bridge?.cleanupStepOverlays?.();
    if (reason === "completed") {
      markEverCompletedTour();
      writeTourStorage("completed");
    } else {
      // Preserve "completed" marker if user already finished once and skipped during a replay
      writeTourStorage(hasEverCompletedTour() ? "completed" : "skipped");
    }
    clearProgress();
    rootEl?.classList.add("hidden");
    spotlightEl?.classList.add("hidden");
    scrimFullEl?.classList.add("hidden");
    hideFourPanelScrims();
    if (triggerBtnEl) triggerBtnEl.setAttribute("aria-expanded", "false");

    if (savedView && typeof bridge?.switchView === "function") {
      bridge.switchView({
        mode: savedView.mode,
        mobileTab: savedView.mobileTab,
        librarianTab: savedView.librarianTab,
      });
      const restoreY = savedView.scrollY || 0;
      requestAnimationFrame(() => {
        window.scrollTo({ top: restoreY, behavior: "auto" });
      });
    }
    savedView = null;

    if (typeof bridge?.showToast === "function") {
      bridge.showToast(
        reason === "completed"
          ? "🎉 全站完整实操引导已完成！随时可点击顶栏「?」重新体验"
          : "已跳过引导，随时可点击顶栏「?」重新打开",
        3000
      );
    }
    triggerBtnEl?.focus?.({ preventScroll: true });
  }

  function onSiteSettingsChanged() {
    if (!active || !steps.length) return;
    if (!isComplexMode() && liveWatching) {
      setLiveWatch(false);
    }
    const prevId = steps[currentIdx]?.id;
    steps = buildSteps();
    const newIdx = prevId ? steps.findIndex((s) => s.id === prevId) : currentIdx;
    if (newIdx < 0) {
      goTo(Math.min(currentIdx, steps.length - 1));
      return;
    }
    currentIdx = newIdx;
    const step = steps[currentIdx];
    renderStepContent(step, currentIdx);
    applySubHighlights(step);
    applyElevatedElements(step);
    positionStepVisuals(step);
    saveProgress();
  }

  function init(controller) {
    bridge = controller;
    triggerBtnEl = document.getElementById("btnStartTour");
    if (triggerBtnEl && triggerBtnEl.dataset.tourBound !== "1") {
      triggerBtnEl.dataset.tourBound = "1";
      triggerBtnEl.addEventListener("click", () => {
        if (active) {
          if (canClose()) close("skipped");
          else nudge();
        } else {
          // Manual restart from "?" starts fresh from Step 1 unless an unfinished Complex tour is already in progress
          const prog = readProgress();
          const hasUnfinishedComplex =
            isComplexMode() && Boolean(prog?.committed) && !readTourStorage();
          if (!hasUnfinishedComplex) {
            clearTourStorage();
            clearProgress();
          }
          start({ force: true, resetExisting: !hasUnfinishedComplex });
        }
      });
    }

    const forceByUrl = hasForceQueryParam();
    void probeInternalStaffStatus();
    const pendingProg = readProgress();
    const hasCommittedComplex =
      isComplexMode() && Boolean(pendingProg?.committed) && readTourStorage() !== "completed";

    if (hasCommittedComplex) {
      // Resume immediately with force:true so a fast modal click during startup cannot bypass Complex Mode
      clearTourStorage();
      start({ force: true });
      return;
    }

    const shouldAutoStart = forceByUrl || !readTourStorage();
    if (shouldAutoStart) {
      setTimeout(() => {
        if (!active) {
          start({ force: forceByUrl });
        }
      }, 420);
    }
  }

  window.ZagentTour = {
    init,
    start,
    close,
    goTo,
    duck,
    unduck,
    nudge,
    canClose,
    notifyEvent,
    onSiteSettingsChanged,
    isDucked,
    isOpen: () => active,
    resetAndStart: () => {
      try {
        window.localStorage?.removeItem(TOUR_STORAGE_KEY);
        window.localStorage?.removeItem(TOUR_EVER_COMPLETED_KEY);
      } catch {
        // Ignore
      }
      clearProgress();
      start({ force: true, resetExisting: true });
    },
  };
})();

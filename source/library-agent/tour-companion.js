(() => {
  const TOUR_STORAGE_KEY = "zagent_onboarding_tour_v1";
  const TOUR_PROGRESS_KEY = "zagent_onboarding_tour_v1_progress";
  const TOUR_EVER_COMPLETED_KEY = "zagent_onboarding_tour_v1_ever_completed";
  const TOUR_INTERNAL_SESSION_KEY = "zagent_tour_internal_ok_v1";
  const REQUIRED_REPORT_FILE = "evolution_report_20261211_180600.html";
  const REQUIRED_REPORT_TITLE = "C200 东区视觉 ROI 从未调优（v4）到极致优化（v9）全链路演进专题报告";
  const OUR_MIN_ACTIVE_MS = 5000;
  const OUR_MIN_INTERACTIONS = 1;

  function escapeHtml(s) {
    return String(s ?? "")
      .replaceAll("&", "&amp;")
      .replaceAll("<", "&lt;")
      .replaceAll(">", "&gt;")
      .replaceAll('"', "&quot;")
      .replaceAll("'", "&#39;");
  }

  function readTourDoneStatus() {
    try {
      return window.localStorage?.getItem(TOUR_STORAGE_KEY) || "";
    } catch {
      return "";
    }
  }

  function readProgress() {
    try {
      const raw = window.localStorage?.getItem(TOUR_PROGRESS_KEY);
      if (!raw) return null;
      const parsed = JSON.parse(raw);
      if (!parsed || typeof parsed !== "object") return null;
      return parsed;
    } catch {
      return null;
    }
  }

  function writeProgress(prog) {
    if (!prog || typeof prog !== "object") return;
    try {
      prog.saved_at = Date.now();
      window.localStorage?.setItem(TOUR_PROGRESS_KEY, JSON.stringify(prog));
    } catch {
      // Ignore storage quota/private errors
    }
  }

  function ensureStep8State(prog) {
    if (!prog.stepTasks || typeof prog.stepTasks !== "object") {
      prog.stepTasks = {};
    }
    const raw = prog.stepTasks["our-workbench"];
    const st = raw && typeof raw === "object" ? raw : {};
    st.enteredOur = Boolean(st.enteredOur);
    st.ourActiveMs = Math.max(0, Number(st.ourActiveMs) || 0);
    st.ourInteractions = Math.max(0, Number(st.ourInteractions) || 0);
    st.ourDone = Boolean(
      st.ourDone || (st.ourActiveMs >= OUR_MIN_ACTIVE_MS && st.ourInteractions >= OUR_MIN_INTERACTIONS)
    );
    st.visitedEvolution = Boolean(st.visitedEvolution);
    st.readRequiredReport = Boolean(st.readRequiredReport);
    st.readOtherReport = Boolean(st.readOtherReport);
    st.otherReportName = typeof st.otherReportName === "string" ? st.otherReportName : "";
    st.otherReportTitle = typeof st.otherReportTitle === "string" ? st.otherReportTitle : "";
    prog.stepTasks["our-workbench"] = st;
    return st;
  }

  function isStep8AllComplete(st) {
    return Boolean(st.ourDone && st.visitedEvolution && st.readRequiredReport && st.readOtherReport);
  }

  function shouldRunCompanion(prog) {
    if (!prog) return false;
    if (prog.mode !== "complex" || !prog.committed) return false;
    if (prog.activeStepId !== "our-workbench") return false;
    const status = readTourDoneStatus();
    if (status === "completed" || status === "skipped") return false;
    return true;
  }

  function detectPageKind() {
    const path = window.location.pathname || "/";
    if (path === "/our" || path === "/our/") {
      return { kind: "our", filename: "" };
    }
    if (path === "/evolution" || path === "/evolution/") {
      return { kind: "evolution_index", filename: "" };
    }
    if (path.startsWith("/evolution/")) {
      const seg = path.slice("/evolution/".length).split("/")[0] || "";
      let decoded = seg;
      try {
        decoded = decodeURIComponent(seg);
      } catch {
        // keep raw segment
      }
      if (decoded.endsWith(".html")) {
        return { kind: "evolution_report", filename: decoded };
      }
    }
    return { kind: "other", filename: "" };
  }

  const page = detectPageKind();
  if (page.kind === "other") return;

  let progress = readProgress();
  if (!shouldRunCompanion(progress)) return;

  let collapsed = false;
  let hudEl = null;
  let ourTimerId = null;
  let scrollCheckTimer = null;
  let evoObserver = null;
  let reportScrollPct = 0;
  let destroyed = false;

  let evoReportsEntryEnabled = true;
  let serverReportsMeta = null; // null = not yet fetched; array = real unfiltered list from /api/evolution/reports
  let internalStaffVerified = false;

  try {
    if (window.sessionStorage?.getItem(TOUR_INTERNAL_SESSION_KEY) === "1") {
      internalStaffVerified = true;
    }
  } catch {
    // Ignore storage errors
  }

  // Check if caller is authenticated internal staff (/our owner cookie) -> allow skipping at any time
  fetch("/api/our/auth/status", { credentials: "same-origin", cache: "no-store" })
    .then((r) => (r.ok ? r.json() : null))
    .then((data) => {
      if (!destroyed && data?.authenticated) {
        internalStaffVerified = true;
        try {
          window.sessionStorage?.setItem(TOUR_INTERNAL_SESSION_KEY, "1");
        } catch {}
        renderHud();
      }
    })
    .catch(() => {});

  // Verify live server setting in background: if admin switched to Easy Mode, hide companion;
  // if show_evolution_reports_entry is disabled, exempt /evolution sub-tasks to avoid deadlocks.
  fetch("/api/settings/public", { credentials: "same-origin", cache: "no-store" })
    .then((r) => (r.ok ? r.json() : null))
    .then((data) => {
      const s = data?.settings || {};
      if (s.tour_mode === "easy") {
        teardown();
        return;
      }
      if (s.show_evolution_reports_entry === false) {
        evoReportsEntryEnabled = false;
        commitProgress((st) => {
          st.visitedEvolution = true;
          st.readRequiredReport = true;
          st.readOtherReport = true;
        });
        renderHud();
      }
    })
    .catch(() => {});

  function syncFromStorage() {
    const latest = readProgress();
    if (!shouldRunCompanion(latest)) {
      teardown();
      return null;
    }
    // Merge monotonic Step 8 sub-task flags so cross-tab progress never regresses
    if (progress) {
      const cur = ensureStep8State(progress);
      const nxt = ensureStep8State(latest);
      nxt.enteredOur = cur.enteredOur || nxt.enteredOur;
      nxt.ourActiveMs = Math.max(cur.ourActiveMs, nxt.ourActiveMs);
      nxt.ourInteractions = Math.max(cur.ourInteractions, nxt.ourInteractions);
      nxt.ourDone =
        cur.ourDone ||
        nxt.ourDone ||
        (nxt.ourActiveMs >= OUR_MIN_ACTIVE_MS && nxt.ourInteractions >= OUR_MIN_INTERACTIONS);
      nxt.visitedEvolution = cur.visitedEvolution || nxt.visitedEvolution;
      nxt.readRequiredReport = cur.readRequiredReport || nxt.readRequiredReport;
      nxt.readOtherReport = cur.readOtherReport || nxt.readOtherReport;
      if (!nxt.otherReportName && cur.otherReportName) nxt.otherReportName = cur.otherReportName;
      if (!nxt.otherReportTitle && cur.otherReportTitle) nxt.otherReportTitle = cur.otherReportTitle;
    }
    progress = latest;
    return ensureStep8State(progress);
  }

  function commitProgress(mutateFn) {
    if (destroyed) return null;
    const latest = syncFromStorage();
    if (!latest || !progress) return null;
    if (typeof mutateFn === "function") mutateFn(latest);
    if (latest.ourActiveMs >= OUR_MIN_ACTIVE_MS && latest.ourInteractions >= OUR_MIN_INTERACTIONS) {
      latest.ourDone = true;
    }
    if (isStep8AllComplete(latest)) {
      if (!Array.isArray(progress.done)) progress.done = [];
      if (!progress.done.includes("our-workbench")) {
        progress.done.push("our-workbench");
      }
      progress.ourStepReadyForStep9 = true;
    }
    writeProgress(progress);
    return latest;
  }

  function clearPageGlows() {
    document.querySelectorAll(".ztc-target-glow, .ztc-target-glow-ok").forEach((el) => {
      el.classList.remove("ztc-target-glow", "ztc-target-glow-ok");
    });
  }

  function applyUnfilteredArchiveFallbacks(reports) {
    if (!Array.isArray(reports)) return;
    serverReportsMeta = reports;
    const filenames = reports.map((r) => String(r?.filename || "")).filter(Boolean);
    const hasRequired = filenames.includes(REQUIRED_REPORT_FILE);
    const otherCount = filenames.filter((f) => f !== REQUIRED_REPORT_FILE).length;
    let mutated = false;
    commitProgress((st) => {
      if (!hasRequired && !st.readRequiredReport) {
        st.readRequiredReport = true;
        mutated = true;
      }
      if (otherCount === 0 && !st.readOtherReport) {
        st.readOtherReport = true;
        st.otherReportName = "(无其他报告自动免除)";
        mutated = true;
      }
    });
    if (mutated) renderHud();
  }

  let isDecoratingEvo = false;

  function decorateEvolutionList(st) {
    if (isDecoratingEvo) return;
    const listEl = document.getElementById("reportList");
    if (!listEl) return;
    const cards = listEl.querySelectorAll("article.report-card");
    if (!cards.length) return;

    isDecoratingEvo = true;
    try {
      cards.forEach((card) => {
        const link = card.querySelector('a[href*="/evolution/"]');
        const href = link?.getAttribute("href") || "";
        const m = href.match(/\/evolution\/([^?#]+)/);
        const fname = m ? decodeURIComponent(m[1]) : "";
        const isReq = fname === REQUIRED_REPORT_FILE;

        card.classList.remove("ztc-target-glow", "ztc-target-glow-ok");
        const titleEl = card.querySelector(".report-title");
        if (!titleEl) return;
        let pill = titleEl.querySelector(".ztc-report-pill");
        let nextCls = "";
        let nextText = "";

        if (isReq) {
          if (st.readRequiredReport) {
            nextCls = "ztc-report-pill is-done";
            nextText = "✓ 必看专题已划底阅读";
          } else {
            nextCls = "ztc-report-pill is-required";
            nextText = "★ 引导必看专题（需划到底部）";
            card.classList.add("ztc-target-glow");
          }
        } else if (st.readOtherReport && st.otherReportName === fname) {
          nextCls = "ztc-report-pill is-done";
          nextText = "✓ 已选看并划到底部";
        } else if (!st.readOtherReport) {
          nextCls = "ztc-report-pill is-any";
          nextText = "📖 任意选看 1 份（需划到底部）";
          if (st.readRequiredReport) {
            card.classList.add("ztc-target-glow");
          }
        }

        if (nextText) {
          if (!pill) {
            pill = document.createElement("span");
            titleEl.appendChild(pill);
          }
          if (pill.className !== nextCls) pill.className = nextCls;
          if (pill.textContent !== nextText) pill.textContent = nextText;
        } else if (pill) {
          pill.remove();
        }
      });
    } finally {
      if (evoObserver) evoObserver.takeRecords();
      isDecoratingEvo = false;
    }
  }

  function applyPageHighlights(st) {
    clearPageGlows();
    const allDone = isStep8AllComplete(st);

    if (allDone) {
      document.querySelectorAll('a[href="/staff"]').forEach((a) => {
        a.classList.add("ztc-target-glow-ok");
      });
      return;
    }

    if (page.kind === "our") {
      if (!st.ourDone) {
        document.getElementById("channelTabs")?.classList.add("ztc-target-glow");
      } else if (!st.visitedEvolution || !st.readRequiredReport || !st.readOtherReport) {
        const evoBtn = document.getElementById("linkEvolutionReports");
        if (evoBtn && !evoBtn.classList.contains("hidden")) {
          evoBtn.classList.add("ztc-target-glow");
        }
      }
    } else if (page.kind === "evolution_index") {
      decorateEvolutionList(st);
    } else if (page.kind === "evolution_report") {
      const isReq = page.filename === REQUIRED_REPORT_FILE;
      const curReadDone = isReq ? st.readRequiredReport : st.readOtherReport;
      if (curReadDone) {
        document.querySelectorAll('.evo-online-nav a[href^="/evolution"]').forEach((a) => {
          a.classList.add("ztc-target-glow");
        });
      }
    }
  }

  function hasEverCompletedTour() {
    try {
      return window.localStorage?.getItem(TOUR_EVER_COMPLETED_KEY) === "1";
    } catch {
      return false;
    }
  }

  function canSkipCompanion() {
    return Boolean(hasEverCompletedTour() || internalStaffVerified);
  }

  function skipReplayTour() {
    try {
      window.localStorage?.setItem(TOUR_STORAGE_KEY, hasEverCompletedTour() ? "completed" : "skipped");
      window.localStorage?.removeItem(TOUR_PROGRESS_KEY);
    } catch {
      // Ignore storage errors
    }
    teardown();
  }

  function ensureHud() {
    if (hudEl) return hudEl;
    hudEl = document.createElement("aside");
    hudEl.id = "zagentTourCompanion";
    hudEl.className = "ztc-hud";
    hudEl.setAttribute("role", "region");
    hudEl.setAttribute("aria-label", "新手引导第 8 步跨页进度");
    document.body.appendChild(hudEl);
    hudEl.addEventListener("click", (e) => {
      if (e.target?.closest?.("#ztcSkipBtn")) {
        skipReplayTour();
        return;
      }
      if (e.target?.closest?.("#ztcToggleBtn")) {
        collapsed = !collapsed;
        renderHud();
      }
    });
    return hudEl;
  }

  function renderHud() {
    if (destroyed || !progress) return;
    const st = ensureStep8State(progress);
    const el = ensureHud();
    const allDone = isStep8AllComplete(st);

    el.classList.toggle("is-all-done", allDone);
    el.classList.toggle("is-collapsed", collapsed);

    const secDone = Math.min(OUR_MIN_ACTIVE_MS / 1000, st.ourActiveMs / 1000);
    const ourSub = st.ourDone
      ? `已完成（活跃 ${secDone.toFixed(1)}s · 操作 ${st.ourInteractions} 次）`
      : st.ourInteractions < OUR_MIN_INTERACTIONS && secDone >= OUR_MIN_ACTIVE_MS / 1000
      ? `已浏览满 5 秒，请再点击切换任意频道/筛选或查看记录`
      : `请切换频道、筛选或浏览记录满 5 秒（当前 ${secDone.toFixed(1)}s / 5.0s · 操作 ${st.ourInteractions} 次）`;

    const isCurrentReq = page.kind === "evolution_report" && page.filename === REQUIRED_REPORT_FILE;
    const isCurrentOther = page.kind === "evolution_report" && page.filename !== REQUIRED_REPORT_FILE;

    let statusText = "";
    let showProgressBar = false;
    let progressLabelLeft = "";
    let progressLabelRight = "";
    let progressPct = 0;
    let progressDone = false;

    if (allDone) {
      statusText = "🎉 自进化闭环已全部体验完成！请返回馆员工作台 (/staff) 自动进入下一步引导。";
    } else if (page.kind === "our") {
      if (!st.ourDone) {
        statusText = "请先在 /our 页面浏览并点击操作（切换频道/筛选/搜索/查看图片）满 5 秒。";
        showProgressBar = true;
        progressLabelLeft = "当前 /our 操作计时";
        progressLabelRight = `${secDone.toFixed(1)}s / 5.0s`;
        progressPct = Math.min(100, Math.round((st.ourActiveMs / OUR_MIN_ACTIVE_MS) * 100));
        progressDone = st.ourDone;
      } else {
        statusText = "✓ /our 操作已达标！请进入「自进化报告 (/evolution)」阅读必看专题与任意 1 份报告。";
      }
    } else if (page.kind === "evolution_index") {
      if (!st.readRequiredReport) {
        statusText = `请先打开必看专题报告《${REQUIRED_REPORT_TITLE}》并划到页面底部。`;
      } else if (!st.readOtherReport) {
        statusText = "✓ 必看专题已读完！请再任意打开列表中的另一份自进化报告并划到底部。";
      } else if (!st.ourDone) {
        statusText = "两份报告已读完！请返回 /our 页面补足 5 秒操作即可完成本步。";
      }
    } else if (page.kind === "evolution_report") {
      const thisDone = isCurrentReq ? st.readRequiredReport : st.readOtherReport;
      if (!thisDone) {
        statusText = isCurrentReq
          ? "正在阅读必看专题报告（v4→v9），请向下滑动至页面底部即完成本项！"
          : "正在阅读自进化报告，请向下滑动至页面底部即完成任意报告阅读！";
        showProgressBar = true;
        progressLabelLeft = "本报告阅读进度（划到底部即完成）";
        progressLabelRight = `${reportScrollPct}%`;
        progressPct = reportScrollPct;
        progressDone = false;
      } else {
        statusText = !st.readRequiredReport
          ? "✓ 本份报告已划到底部！接下来请阅读必看专题报告（v4→v9）。"
          : !st.readOtherReport
          ? "✓ 必看专题已划到底部！请返回报告索引再任意选看 1 份报告。"
          : "✓ 报告已划到底部！请返回 /our 补足 5 秒操作。";
      }
    }

    const doneCount =
      (st.ourDone ? 1 : 0) +
      (st.visitedEvolution ? 1 : 0) +
      (st.readRequiredReport ? 1 : 0) +
      (st.readOtherReport ? 1 : 0);

    const reqHref = `/evolution/${encodeURIComponent(REQUIRED_REPORT_FILE)}`;
    let actionsHtml = "";
    if (allDone) {
      actionsHtml = `<a href="/staff" class="ztc-cta is-success">🎉 返回馆员工作台 (/staff) 继续下一步引导 →</a>`;
    } else if (page.kind === "our") {
      if (st.ourDone && evoReportsEntryEnabled) {
        actionsHtml = `<a href="/evolution" class="ztc-cta">前往自进化报告 (/evolution) →</a>`;
      }
    } else if (page.kind === "evolution_index") {
      if (!st.readRequiredReport) {
        actionsHtml = `<a href="${reqHref}" class="ztc-cta">★ 打开必看专题报告 (v4→v9) →</a>`;
      } else if (!st.ourDone) {
        actionsHtml = `<a href="/our" class="ztc-cta">返回 /our 补足 5 秒操作 →</a>`;
      }
    } else if (page.kind === "evolution_report") {
      const thisDone = isCurrentReq ? st.readRequiredReport : st.readOtherReport;
      if (thisDone) {
        if (!st.readRequiredReport) {
          actionsHtml = `<a href="${reqHref}" class="ztc-cta">★ 前往必看专题报告 (v4→v9) →</a>`;
        } else if (!st.readOtherReport) {
          actionsHtml = `<a href="/evolution" class="ztc-cta">← 返回报告列表选看任意 1 份</a>`;
        } else if (!st.ourDone) {
          actionsHtml = `<a href="/our" class="ztc-cta">返回 /our 补足 5 秒操作 →</a>`;
        }
      } else {
        actionsHtml = `<a href="/evolution" class="ztc-cta-secondary">← 返回报告列表</a>`;
      }
    }

    const items = [
      {
        done: st.ourDone,
        active: page.kind === "our" && !st.ourDone,
        title: "1. 在 /our 页面浏览并操作 5 秒以上",
        sub: ourSub,
      },
      ...(evoReportsEntryEnabled
        ? [
            {
              done: st.visitedEvolution,
              active: page.kind === "our" && st.ourDone && !st.visitedEvolution,
              title: "2. 进入自进化报告索引页面 (/evolution)",
              sub: st.visitedEvolution ? "已进入自进化报告索引" : "点击顶栏「自进化报告 (/evolution)」进入",
            },
            {
              done: st.readRequiredReport,
              active: (page.kind === "evolution_index" || isCurrentReq) && !st.readRequiredReport,
              title: "3. 划底观看《ROI v4→v9 全链路演进专题报告》",
              sub: st.readRequiredReport
                ? "已阅读至页面底部"
                : `必看文件：${REQUIRED_REPORT_FILE}`,
            },
            {
              done: st.readOtherReport,
              active:
                (page.kind === "evolution_index" && st.readRequiredReport && !st.readOtherReport) ||
                (isCurrentOther && !st.readOtherReport),
              title: "4. 划底观看任意另一份自进化报告",
              sub: st.readOtherReport
                ? `已划底阅读：${st.otherReportName || "另一份报告"}`
                : "在 /evolution 中任意点击其他报告并划到底部",
            },
          ]
        : []),
    ];

    const totalItems = items.length;
    const completedItems = items.filter((it) => it.done).length;

    el.innerHTML = `
      <div class="ztc-head">
        <div class="ztc-head-left">
          <span class="ztc-badge">跨页实操 · ${completedItems}/${totalItems}</span>
          <span class="ztc-head-title">${allDone ? "可返回 /staff 继续" : "自进化闭环实操"}</span>
        </div>
        <div style="display:flex;align-items:center;gap:5px;flex-shrink:0">
          ${canSkipCompanion() ? '<button type="button" class="ztc-toggle-btn" id="ztcSkipBtn">跳过引导</button>' : ""}
          <button type="button" class="ztc-toggle-btn" id="ztcToggleBtn">${collapsed ? "展开进度" : "收起"}</button>
        </div>
      </div>
      <div class="ztc-body">
        <div class="ztc-status-bar">${escapeHtml(statusText)}</div>
        ${
          showProgressBar
            ? `<div class="ztc-progress-wrap">
                <div class="ztc-progress-meta">
                  <span>${escapeHtml(progressLabelLeft)}</span>
                  <span>${escapeHtml(progressLabelRight)}</span>
                </div>
                <div class="ztc-progress-track">
                  <div class="ztc-progress-fill${progressDone ? " is-done" : ""}" style="width:${progressPct}%"></div>
                </div>
              </div>`
            : ""
        }
        <ul class="ztc-list">
          ${items
            .map(
              (it) => `
            <li class="ztc-item${it.done ? " is-done" : it.active ? " is-active" : ""}">
              <span class="ztc-ico" aria-hidden="true">${it.done ? "✓" : "○"}</span>
              <span class="ztc-item-text">
                <strong>${escapeHtml(it.title)}</strong>
                <span class="ztc-item-sub">${escapeHtml(it.sub)}</span>
              </span>
            </li>`
            )
            .join("")}
        </ul>
        ${actionsHtml ? `<div class="ztc-actions">${actionsHtml}</div>` : ""}
      </div>
    `;

    applyPageHighlights(st);
  }

  function setupOurTracking() {
    commitProgress((st) => {
      st.enteredOur = true;
    });
    renderHud();

    let lastSaveAt = Date.now();
    const onUserOp = (e) => {
      if (destroyed) return;
      if (hudEl && e.target && hudEl.contains(e.target)) return;
      commitProgress((st) => {
        st.ourInteractions += 1;
      });
      renderHud();
    };

    document.addEventListener("click", onUserOp, true);
    document.addEventListener("input", onUserOp, true);
    let scrollThrottle = 0;
    window.addEventListener(
      "scroll",
      () => {
        if (destroyed) return;
        const now = Date.now();
        if (now - scrollThrottle < 1200) return;
        scrollThrottle = now;
        commitProgress((st) => {
          st.ourInteractions += 1;
        });
        renderHud();
      },
      { passive: true }
    );

    ourTimerId = window.setInterval(() => {
      if (destroyed || document.visibilityState !== "visible") return;
      const st = ensureStep8State(progress);
      if (st.ourDone) {
        if (ourTimerId) {
          clearInterval(ourTimerId);
          ourTimerId = null;
        }
        return;
      }
      st.ourActiveMs = Math.min(OUR_MIN_ACTIVE_MS + 500, st.ourActiveMs + 250);
      if (st.ourActiveMs >= OUR_MIN_ACTIVE_MS && st.ourInteractions >= OUR_MIN_INTERACTIONS) {
        commitProgress((s) => {
          s.ourActiveMs = Math.max(s.ourActiveMs, st.ourActiveMs);
          s.ourDone = true;
        });
      } else if (Date.now() - lastSaveAt >= 1000) {
        lastSaveAt = Date.now();
        commitProgress((s) => {
          s.ourActiveMs = Math.max(s.ourActiveMs, st.ourActiveMs);
        });
      }
      renderHud();
    }, 250);

    window.addEventListener("pagehide", () => {
      if (destroyed || !progress) return;
      const st = ensureStep8State(progress);
      commitProgress((s) => {
        s.ourActiveMs = Math.max(s.ourActiveMs, st.ourActiveMs);
      });
    });
  }

  function setupEvolutionIndexTracking() {
    commitProgress((st) => {
      st.visitedEvolution = true;
    });
    renderHud();

    // Fetch unfiltered archive list from server for zero-deadlock check (immune to search box filtering)
    fetch("/api/evolution/reports", { credentials: "same-origin", cache: "no-store" })
      .then((r) => (r.ok ? r.json() : null))
      .then((data) => {
        if (!destroyed && Array.isArray(data?.reports)) {
          applyUnfilteredArchiveFallbacks(data.reports);
        }
      })
      .catch(() => {});

    const listEl = document.getElementById("reportList");
    if (listEl) {
      evoObserver = new MutationObserver(() => {
        if (destroyed || !progress || isDecoratingEvo) return;
        decorateEvolutionList(ensureStep8State(progress));
      });
      evoObserver.observe(listEl, { childList: true });
    }
  }

  function setupEvolutionReportTracking() {
    const isReq = page.filename === REQUIRED_REPORT_FILE;
    commitProgress((st) => {
      st.visitedEvolution = true;
    });

    const markReportRead = () => {
      let changed = false;
      commitProgress((st) => {
        if (isReq) {
          if (!st.readRequiredReport) {
            st.readRequiredReport = true;
            changed = true;
          }
        } else if (!st.readOtherReport) {
          st.readOtherReport = true;
          st.otherReportName = page.filename;
          st.otherReportTitle = document.title || page.filename;
          changed = true;
        }
      });
      if (changed) {
        reportScrollPct = 100;
        // Auto-expand if user had collapsed the HUD while reading, so they immediately see the next-step CTA
        collapsed = false;
        renderHud();
      }
    };

    const checkScrollBottom = () => {
      if (destroyed) return;
      const docEl = document.documentElement;
      const bodyEl = document.body;
      const scrollHeight = Math.max(docEl.scrollHeight, bodyEl ? bodyEl.scrollHeight : 0);
      const viewportH = window.innerHeight || docEl.clientHeight || 0;
      const maxScroll = Math.max(0, scrollHeight - viewportH);
      const curY = window.scrollY || docEl.scrollTop || 0;

      if (maxScroll <= 24) {
        reportScrollPct = 100;
        renderHud();
        return;
      }

      const nextPct = Math.min(100, Math.round((curY / maxScroll) * 100));
      const reachedBottom = curY + viewportH >= scrollHeight - 72 || nextPct >= 98;
      if (reachedBottom) {
        reportScrollPct = 100;
        markReportRead();
        return;
      }
      if (Math.abs(nextPct - reportScrollPct) >= 2) {
        reportScrollPct = nextPct;
        renderHud();
      }
    };

    window.addEventListener("scroll", checkScrollBottom, { passive: true });
    window.addEventListener("resize", checkScrollBottom);
    renderHud();

    // If a very short report fits inside one viewport without scrolling, allow auto-mark after 1.5s
    scrollCheckTimer = window.setTimeout(() => {
      const docEl = document.documentElement;
      const maxScroll = Math.max(0, docEl.scrollHeight - window.innerHeight);
      if (maxScroll <= 24) {
        markReportRead();
      } else {
        checkScrollBottom();
      }
    }, 1500);
  }

  function teardown() {
    if (destroyed) return;
    destroyed = true;
    if (ourTimerId) {
      clearInterval(ourTimerId);
      ourTimerId = null;
    }
    if (scrollCheckTimer) {
      clearTimeout(scrollCheckTimer);
      scrollCheckTimer = null;
    }
    if (evoObserver) {
      evoObserver.disconnect();
      evoObserver = null;
    }
    clearPageGlows();
    hudEl?.remove();
    hudEl = null;
  }

  window.addEventListener("storage", (e) => {
    if (e.key === TOUR_PROGRESS_KEY || e.key === TOUR_STORAGE_KEY || e.key === null) {
      const st = syncFromStorage();
      if (st) renderHud();
    }
  });

  if (page.kind === "our") {
    setupOurTracking();
  } else if (page.kind === "evolution_index") {
    setupEvolutionIndexTracking();
  } else if (page.kind === "evolution_report") {
    setupEvolutionReportTracking();
  }
})();

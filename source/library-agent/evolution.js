(() => {
  const $ = (id) => document.getElementById(id);
  const THEME_STORAGE_KEY = "zagent_theme_v1";

  const isReadonlyView = (() => {
    try {
      return new URLSearchParams(window.location.search).get("view") === "readonly";
    } catch {
      return false;
    }
  })();

  const state = {
    reports: [],
    query: "",
    loading: false,
  };

  function escapeHtml(s) {
    return String(s ?? "")
      .replaceAll("&", "&amp;")
      .replaceAll("<", "&lt;")
      .replaceAll(">", "&gt;")
      .replaceAll('"', "&quot;")
      .replaceAll("'", "&#39;");
  }

  function formatBytes(bytes) {
    const n = Number(bytes || 0);
    if (n >= 1024 * 1024) return `${(n / (1024 * 1024)).toFixed(2)} MB`;
    if (n >= 1024) return `${(n / 1024).toFixed(1)} KB`;
    return `${n} B`;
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

  function initThemeToggle() {
    syncThemeButtons(getActiveTheme());
    document.querySelectorAll("[data-theme-toggle]").forEach((btn) => {
      btn.addEventListener("click", () => {
        const next = getActiveTheme() === "dark" ? "light" : "dark";
        if (next === "dark") {
          document.documentElement.dataset.theme = "dark";
        } else {
          delete document.documentElement.dataset.theme;
        }
        try {
          localStorage.setItem(THEME_STORAGE_KEY, next);
        } catch {}
        syncThemeButtons(next);
      });
    });
    window.addEventListener("storage", (e) => {
      if (e.key === THEME_STORAGE_KEY || e.key === null) {
        const next = e.newValue === "dark" ? "dark" : "light";
        if (next === "dark") document.documentElement.dataset.theme = "dark";
        else delete document.documentElement.dataset.theme;
        syncThemeButtons(next);
      }
    });
  }

  function renderKpis() {
    const total = state.reports.length;
    const linked = state.reports.reduce((acc, r) => acc + Number(r.linked_count || 0), 0);
    const totalSize = state.reports.reduce((acc, r) => acc + Number(r.size_bytes || 0), 0);
    const latest = state.reports[0]?.generated_at || "—";

    const elTot = $("kpiReportTotal");
    const elLnk = $("kpiLinkedTotal");
    const elLat = $("kpiLatestTime");
    const elSz = $("kpiTotalSize");
    if (elTot) elTot.textContent = String(total);
    if (elLnk) elLnk.textContent = String(linked);
    if (elLat) elLat.textContent = latest;
    if (elSz) elSz.textContent = `总归档体积 ${formatBytes(totalSize)}`;
  }

  function renderList() {
    const listEl = $("reportList");
    const countEl = $("resultCountLabel");
    if (!listEl) return;

    const q = state.query.trim().toLowerCase();
    const filtered = q
      ? state.reports.filter((r) => {
          const hay = [
            r.filename,
            r.title,
            r.generated_at,
            ...(r.kpis || []).map((k) => `${k.label} ${k.value}`),
          ]
            .join(" ")
            .toLowerCase();
          return hay.includes(q);
        })
      : state.reports;

    if (countEl) {
      countEl.textContent = q
        ? `匹配 ${filtered.length} / ${state.reports.length} 份报告`
        : `共 ${state.reports.length} 份报告`;
    }

    if (!filtered.length) {
      listEl.innerHTML = `<div class="empty-state">${
        state.reports.length
          ? "未找到匹配的自进化报告，请调整搜索关键词。"
          : "当前服务端尚未归档自进化报告。"
      }</div>`;
      return;
    }

    listEl.innerHTML = filtered
      .map((r) => {
        const roQuery = isReadonlyView ? "?view=readonly" : "";
        const href = `/library-agent/evolution/${encodeURIComponent(r.filename)}${roQuery}`;
        const linkedCount = Number(r.linked_count || 0);
        const linkedPill =
          linkedCount > 0
            ? `<span class="meta-pill linked">关联 ${linkedCount} 条结案记录</span>`
            : "";
        const kpisHtml = (r.kpis || []).length
          ? `<div class="report-kpis">${(r.kpis || [])
              .map(
                (k) =>
                  `<div class="report-kpi-chip">` +
                  `<span class="report-kpi-lbl">${escapeHtml(k.label)}</span>` +
                  `<span class="report-kpi-val">${escapeHtml(k.value)}</span>` +
                  `</div>`
              )
              .join("")}</div>`
          : "";

        return (
          `<article class="report-card">` +
            `<div class="report-head">` +
              `<div class="report-title-col">` +
                `<h2 class="report-title"><a href="${href}">${escapeHtml(r.title || r.filename)}</a></h2>` +
                `<div class="report-meta">` +
                  `<span class="meta-pill mono">${escapeHtml(r.filename)}</span>` +
                  `<span class="meta-pill mono">🕒 ${escapeHtml(r.generated_at || "—")}</span>` +
                  `<span class="meta-pill mono">📦 ${formatBytes(r.size_bytes)}</span>` +
                  linkedPill +
                `</div>` +
              `</div>` +
              `<a href="${href}" class="open-report-btn">📄 打开完整报告 →</a>` +
            `</div>` +
            kpisHtml +
          `</article>`
        );
      })
      .join("");
  }

  async function loadReports() {
    if (state.loading) return;
    state.loading = true;
    try {
      const apiUrl = isReadonlyView ? "/api/evolution/reports?view=readonly" : "/api/evolution/reports";
      const resp = await fetch(apiUrl, {
        credentials: "same-origin",
        cache: "no-store",
      });
      if (!resp.ok) throw new Error(`HTTP ${resp.status}`);
      const data = await resp.json();
      state.reports = Array.isArray(data?.reports) ? data.reports : [];
      renderKpis();
      renderList();
    } catch (err) {
      const listEl = $("reportList");
      if (listEl) {
        listEl.innerHTML = `<div class="empty-state">加载自进化报告索引失败：${escapeHtml(
          err?.message || "网络异常"
        )}</div>`;
      }
    } finally {
      state.loading = false;
    }
  }

  initThemeToggle();
  $("reportSearchInput")?.addEventListener("input", (e) => {
    state.query = e.target.value || "";
    renderList();
  });
  $("btnRefreshReports")?.addEventListener("click", async () => {
    const btn = $("btnRefreshReports");
    if (btn?.disabled || state.loading) return;
    if (btn) btn.disabled = true;
    try {
      await loadReports();
    } finally {
      if (btn) btn.disabled = false;
    }
  });
  void loadReports();
})();

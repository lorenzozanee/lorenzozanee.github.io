(() => {
  const $ = (id) => document.getElementById(id);
  const THEME_STORAGE_KEY = "zagent_theme_v1";

  const state = {
    configured: false,
    authenticated: false,
    payload: null,
    savingKeys: new Set(),
    toastTimer: null,
    loadSeq: 0,
  };

  function escapeHtml(s) {
    return String(s ?? "")
      .replaceAll("&", "&amp;")
      .replaceAll("<", "&lt;")
      .replaceAll(">", "&gt;")
      .replaceAll('"', "&quot;")
      .replaceAll("'", "&#39;");
  }

  function showToast(msg, durationMs = 3200) {
    const el = $("settingToast");
    if (!el) return;
    el.textContent = msg;
    el.classList.remove("hidden");
    if (state.toastTimer) clearTimeout(state.toastTimer);
    state.toastTimer = setTimeout(() => {
      el.classList.add("hidden");
    }, durationMs);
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

  async function apiJson(url, opts = {}) {
    const res = await fetch(url, {
      credentials: "same-origin",
      headers: { "Content-Type": "application/json", ...(opts.headers || {}) },
      ...opts,
    });
    const text = await res.text();
    let data = null;
    try {
      data = text ? JSON.parse(text) : null;
    } catch {
      data = null;
    }
    if (!res.ok) {
      const msg = (data && data.detail) || `HTTP ${res.status}`;
      const err = new Error(String(msg));
      err.status = res.status;
      throw err;
    }
    return data;
  }

  function renderAuthView() {
    $("loadingGate")?.classList.add("hidden");
    $("authGate")?.classList.toggle("hidden", state.authenticated);
    $("settingsPanel")?.classList.toggle("hidden", !state.authenticated);
    $("btnLogout")?.classList.toggle("hidden", !state.authenticated);
    $("linkOurPortal")?.classList.toggle("hidden", !state.authenticated);

    if (!state.authenticated) {
      $("gateUnconfigured")?.classList.toggle("hidden", state.configured);
      $("authForm")?.classList.toggle("hidden", !state.configured);
    }
  }

  function renderSettings() {
    const payload = state.payload;
    if (!payload) return;
    const metaEl = $("settingsMetaText");
    if (metaEl) {
      const ts = payload.updated_at ? payload.updated_at.replace("T", " ").slice(0, 19) : "默认配置";
      metaEl.textContent = `配置版本 v${payload.version || 1} · 最近更新：${ts}`;
    }

    const groupsContainer = $("settingsGroups");
    if (!groupsContainer) return;

    const groupMap = new Map();
    for (const item of payload.items || []) {
      const gk = item.group || "general";
      if (!groupMap.has(gk)) {
        groupMap.set(gk, { label: item.group_label || gk, items: [] });
      }
      groupMap.get(gk).items.push(item);
    }

    const htmlParts = [];
    const availSet = new Set(Array.isArray(payload.available_models) ? payload.available_models : []);
    for (const [gk, grp] of groupMap) {
      const hasNumbers = grp.items.some((i) => i.type === "number");
      const hasMultiSelect = grp.items.some((i) => i.type === "multi_select");
      const hasSingleSelect = grp.items.some((i) => i.type === "single_select");
      const boolItems = grp.items.filter(
        (i) => i.type !== "number" && i.type !== "multi_select" && i.type !== "single_select"
      );
      const enabledCount = boolItems.filter((i) => i.value).length;
      const headBadge = hasNumbers
        ? (() => {
            const zMin = Number(payload.settings?.camera_zoom_min ?? 3.0);
            const zMax = Number(payload.settings?.camera_zoom_max ?? 8.0);
            return `当前范围 ${zMin.toFixed(1)}× ~ ${zMax.toFixed(1)}×`;
          })()
        : hasSingleSelect && hasMultiSelect
        ? (() => {
            const ssItem = grp.items.find((i) => i.type === "single_select");
            const ssOpt = (ssItem?.options || []).find((o) => o.value === ssItem?.value);
            const ssLabel = ssOpt?.short_label || ssItem?.value || "";
            const msItem = grp.items.find((i) => i.type === "multi_select");
            const selLen = Array.isArray(msItem?.value) ? msItem.value.length : 0;
            const totLen = Array.isArray(msItem?.options) ? msItem.options.length : 0;
            return `${ssLabel} · 已选 ${selLen} / ${totLen} 步`;
          })()
        : hasSingleSelect
        ? (() => {
            const ssItem = grp.items.find((i) => i.type === "single_select");
            const ssOpt = (ssItem?.options || []).find((o) => o.value === ssItem?.value);
            return ssOpt?.short_label || String(ssItem?.value || "");
          })()
        : hasMultiSelect
        ? (() => {
            const msItem = grp.items.find((i) => i.type === "multi_select");
            const selLen = Array.isArray(msItem?.value) ? msItem.value.length : 0;
            const totLen = Array.isArray(msItem?.options) ? msItem.options.length : 0;
            return `已选 ${selLen} / ${totLen} 个`;
          })()
        : `${enabledCount} / ${boolItems.length} 开启`;

      const rowsHtml = grp.items
        .map((item) => {
          const disabled = state.savingKeys.has(item.key) || state.savingKeys.has(`group:${gk}`);
          const safeKey = escapeHtml(item.key);
          if (item.type === "single_select") {
            const curVal = String(item.value ?? item.default ?? "");
            const opts = Array.isArray(item.options) ? item.options : [];
            const cardsHtml = opts
              .map((opt) => {
                const val = String(opt.value || "");
                const isSel = val === curVal;
                const isComplex = val === "complex";
                const shortText = escapeHtml(opt.short_label || val);
                const subText = escapeHtml(opt.label || "");
                return `
                  <button
                    type="button"
                    role="radio"
                    class="ss-card${isSel ? " is-selected" : ""}${isComplex ? " is-complex" : ""}"
                    data-ss-key="${safeKey}"
                    data-ss-val="${escapeHtml(val)}"
                    aria-checked="${isSel ? "true" : "false"}"
                    ${disabled ? "disabled" : ""}
                  >
                    <span class="ss-radio" aria-hidden="true">${isSel ? "●" : ""}</span>
                    <span class="ss-body">
                      <span class="ss-top">
                        <span class="ss-short mono">${shortText}</span>
                        ${isComplex ? '<span class="ms-chip-tag is-ft-tag">推荐 · 全功能实操</span>' : '<span class="ms-chip-tag">原版轻松模式</span>'}
                      </span>
                      <span class="ss-sub">${subText}</span>
                    </span>
                  </button>
                `;
              })
              .join("");
            return `
              <div class="setting-row setting-row-block" data-setting-row="${safeKey}">
                <div class="setting-info">
                  <div class="setting-title-line">
                    <span class="setting-title">${escapeHtml(item.label)}</span>
                    <span class="setting-key-pill mono">${safeKey}</span>
                  </div>
                  <p class="setting-desc">${escapeHtml(item.description)}</p>
                </div>
                <div class="ss-grid" role="radiogroup" aria-label="${escapeHtml(item.label)}">
                  ${cardsHtml}
                </div>
              </div>
            `;
          }
          if (item.type === "multi_select") {
            const selected = new Set(Array.isArray(item.value) ? item.value : []);
            const opts = Array.isArray(item.options) ? item.options : [];
            // "未加载 / 微调" annotations are specific to the vision-model selector
            const isModelSelector = item.key === "visible_vision_models";
            const chipsHtml = opts
              .map((opt) => {
                const val = String(opt.value || "");
                const isSel = selected.has(val);
                const isFt = isModelSelector && Boolean(opt.is_ft);
                const isLoaded = !isModelSelector || availSet.size === 0 || availSet.has(val);
                const shortText = escapeHtml(opt.short_label || opt.label || val);
                const subText = escapeHtml(opt.label || "");
                return `
                  <button
                    type="button"
                    class="ms-chip${isSel ? " is-selected" : ""}${isFt ? " is-ft" : ""}${!isLoaded ? " is-unloaded" : ""}"
                    data-ms-key="${safeKey}"
                    data-ms-val="${escapeHtml(val)}"
                    aria-pressed="${isSel ? "true" : "false"}"
                    ${disabled ? "disabled" : ""}
                  >
                    <span class="ms-chip-check" aria-hidden="true">${isSel ? "✓" : ""}</span>
                    <span class="ms-chip-body">
                      <span class="ms-chip-top">
                        <span class="ms-chip-short mono">${shortText}</span>
                        ${isFt && isLoaded ? `<span class="ms-chip-tag is-ft-tag">微调</span>` : ""}
                        ${!isLoaded ? `<span class="ms-chip-tag">未加载</span>` : ""}
                      </span>
                      <span class="ms-chip-sub" title="${subText}">${subText}</span>
                    </span>
                  </button>
                `;
              })
              .join("");
            const allSelected = opts.length > 0 && opts.every((o) => selected.has(o.value));
            const selectedKey = opts.map((o) => o.value).filter((v) => selected.has(v)).join(",");
            const compareFtKey = opts
              .map((o) => o.value)
              .filter((v) => ["yolo11s", "yolo11x", "yolo11s_ft", "yolo11x_ft"].includes(v))
              .join(",");
            const ftOnlyKey = opts
              .map((o) => o.value)
              .filter((v) => ["yolo11s_ft", "yolo11x_ft"].includes(v))
              .join(",");
            // Model-tier presets only make sense for the vision model selector;
            // the onboarding tour selector offers "全部 / 仅对外展示" instead.
            const isTourSetting = item.key === "visible_tour_steps";
            const publicOnlyKey = opts
              .map((o) => o.value)
              .filter((v) => v !== "our-workbench")
              .join(",");
            const presetsHtml = isTourSetting
              ? `
                    <button type="button" class="ghost-btn" data-ms-preset="${safeKey}" data-preset="all" ${disabled || allSelected ? "disabled" : ""}>全选 (${opts.length})</button>
                    <button type="button" class="ghost-btn" data-ms-preset="${safeKey}" data-preset="public_only" ${disabled || selectedKey === publicOnlyKey ? "disabled" : ""}>仅对外展示（不含 /our 步骤）</button>
                  `
              : `
                    <button type="button" class="ghost-btn" data-ms-preset="${safeKey}" data-preset="all" ${disabled || allSelected ? "disabled" : ""}>全选 (${opts.length})</button>
                    <button type="button" class="ghost-btn" data-ms-preset="${safeKey}" data-preset="compare_ft" ${disabled || selectedKey === compareFtKey ? "disabled" : ""}>基础 + 微调 (s/x/sft/xft)</button>
                    <button type="button" class="ghost-btn" data-ms-preset="${safeKey}" data-preset="ft_only" ${disabled || selectedKey === ftOnlyKey ? "disabled" : ""}>仅微调 (sft/xft)</button>
                  `;
            return `
              <div class="setting-row setting-row-block" data-setting-row="${safeKey}">
                <div class="setting-info">
                  <div class="setting-title-line">
                    <span class="setting-title">${escapeHtml(item.label)}</span>
                    <span class="setting-key-pill mono">${safeKey}</span>
                  </div>
                  <p class="setting-desc">${escapeHtml(item.description)}</p>
                </div>
                <div class="ms-grid" role="group" aria-label="${escapeHtml(item.label)}">
                  ${chipsHtml}
                </div>
                <div class="ms-presets">
                  <span class="group-foot-hint">点击任意${isTourSetting ? "步骤" : "档位"}即刻生效（至少保留 ${Number(item.min_selected || 1)} 个）</span>
                  <div class="group-foot-actions">
                    ${presetsHtml}
                  </div>
                </div>
              </div>
            `;
          }
          if (item.type === "number") {
            const val = Number(item.value ?? item.default ?? 3.0);
            const minV = Number(item.min ?? 1.0);
            const maxV = Number(item.max ?? 12.0);
            const stepV = Number(item.step ?? 0.1);
            const unit = escapeHtml(item.unit || "");
            return `
              <div class="setting-row" data-setting-row="${safeKey}">
                <div class="setting-info">
                  <div class="setting-title-line">
                    <span class="setting-title">${escapeHtml(item.label)}</span>
                    <span class="setting-key-pill mono">${safeKey}</span>
                  </div>
                  <p class="setting-desc">${escapeHtml(item.description)}</p>
                </div>
                <div class="setting-ctrl-number">
                  <input
                    type="range"
                    class="num-range-input"
                    data-num-range="${safeKey}"
                    data-group="${escapeHtml(gk)}"
                    min="${minV}"
                    max="${maxV}"
                    step="${stepV}"
                    value="${val.toFixed(1)}"
                    aria-label="${escapeHtml(item.label)}滑块"
                    ${disabled ? "disabled" : ""}
                  />
                  <div class="num-box-wrap">
                    <input
                      type="number"
                      class="num-input"
                      data-num-input="${safeKey}"
                      data-group="${escapeHtml(gk)}"
                      min="${minV}"
                      max="${maxV}"
                      step="${stepV}"
                      value="${val.toFixed(1)}"
                      aria-label="${escapeHtml(item.label)}"
                      ${disabled ? "disabled" : ""}
                    />
                    <span class="num-unit">${unit}</span>
                  </div>
                </div>
              </div>
            `;
          }
          const checked = Boolean(item.value);
          return `
            <div class="setting-row" data-setting-row="${safeKey}">
              <div class="setting-info">
                <div class="setting-title-line">
                  <span class="setting-title">${escapeHtml(item.label)}</span>
                  <span class="setting-key-pill mono">${safeKey}</span>
                </div>
                <p class="setting-desc">${escapeHtml(item.description)}</p>
              </div>
              <div class="setting-ctrl">
                <span class="switch-state-label ${checked ? "is-on" : "is-off"}">${checked ? "已开启" : "已关闭"}</span>
                <label class="toggle-switch" aria-label="${escapeHtml(item.label)}">
                  <input
                    type="checkbox"
                    data-setting-key="${safeKey}"
                    ${checked ? "checked" : ""}
                    ${disabled ? "disabled" : ""}
                  />
                  <span class="toggle-slider"></span>
                </label>
              </div>
            </div>
          `;
        })
        .join("");

      const groupFootHtml = hasNumbers
        ? (() => {
            const defMin = Number(payload.defaults?.camera_zoom_min ?? 3.0).toFixed(1);
            const defMax = Number(payload.defaults?.camera_zoom_max ?? 8.0).toFixed(1);
            const busy = state.savingKeys.has(`group:${gk}`);
            return `
              <div class="setting-group-foot" data-num-group-foot="${escapeHtml(gk)}">
                <span class="group-foot-hint" data-num-group-hint="${escapeHtml(gk)}">
                  混合透视+局部ROI自适应算法：近端贴近下限、远端贴近上限；修改后点击保存立即全局生效
                </span>
                <div class="group-foot-actions">
                  <button type="button" class="ghost-btn" data-reset-num-group="${escapeHtml(gk)}" ${busy ? "disabled" : ""}>恢复默认 (${defMin}× ~ ${defMax}×)</button>
                  <button type="button" class="primary-btn compact" data-save-num-group="${escapeHtml(gk)}" ${busy ? "disabled" : ""}>${busy ? "保存中..." : "保存上下限"}</button>
                </div>
              </div>
            `;
          })()
        : "";

      htmlParts.push(`
        <article class="setting-group" data-setting-group="${escapeHtml(gk)}">
          <div class="setting-group-head">
            <h2>${escapeHtml(grp.label)}</h2>
            <span class="setting-group-cnt mono" data-group-badge="${escapeHtml(gk)}">${escapeHtml(headBadge)}</span>
          </div>
          ${rowsHtml}
          ${groupFootHtml}
        </article>
      `);
    }

    groupsContainer.innerHTML = htmlParts.join("");
    groupsContainer.querySelectorAll("input[data-setting-key]").forEach((inp) => {
      inp.addEventListener("change", () => {
        const key = inp.dataset.settingKey;
        const nextVal = Boolean(inp.checked);
        handleToggleSetting(key, nextVal, inp);
      });
    });

    const syncNumericGroupHint = (gk) => {
      const grpEl = groupsContainer.querySelector(`article[data-setting-group="${CSS.escape(gk)}"]`);
      if (!grpEl) return;
      const minInp = grpEl.querySelector(`input[data-num-input="camera_zoom_min"]`);
      const maxInp = grpEl.querySelector(`input[data-num-input="camera_zoom_max"]`);
      const hintEl = grpEl.querySelector(`[data-num-group-hint="${CSS.escape(gk)}"]`);
      const badgeEl = grpEl.querySelector(`[data-group-badge="${CSS.escape(gk)}"]`);
      const rawMin = (minInp?.value || "").trim();
      const rawMax = (maxInp?.value || "").trim();
      const vMin = rawMin === "" ? NaN : Number(rawMin);
      const vMax = rawMax === "" ? NaN : Number(rawMax);
      const minLo = Number(minInp?.min ?? 1.5);
      const minHi = Number(minInp?.max ?? 6.0);
      const maxLo = Number(maxInp?.min ?? 3.0);
      const maxHi = Number(maxInp?.max ?? 12.0);
      const saveBtn = groupsContainer.querySelector(`button[data-save-num-group="${CSS.escape(gk)}"]`);
      const lockKey = `group:${gk}`;
      let invalidMsg = "";
      if (!Number.isFinite(vMin) || !Number.isFinite(vMax)) {
        invalidMsg = "请输入有效的放大倍数数值";
      } else if (vMin < minLo || vMin > minHi) {
        invalidMsg = `近端最小放大倍数下限必须在 ${minLo}× ~ ${minHi}× 之间`;
      } else if (vMax < maxLo || vMax > maxHi) {
        invalidMsg = `远端最大放大倍数上限必须在 ${maxLo}× ~ ${maxHi}× 之间`;
      } else if (vMin > vMax) {
        invalidMsg = "近端最小放大倍数下限不能大于远端最大放大倍数上限";
      }
      if (!invalidMsg && badgeEl) {
        badgeEl.textContent = `预览范围 ${vMin.toFixed(1)}× ~ ${vMax.toFixed(1)}×`;
      }
      if (hintEl) {
        if (invalidMsg) {
          hintEl.textContent = invalidMsg;
          hintEl.classList.add("is-err");
        } else {
          hintEl.textContent = "混合透视+局部ROI自适应算法：近端贴近下限、远端贴近上限；修改后点击保存立即全局生效";
          hintEl.classList.remove("is-err");
        }
      }
      if (saveBtn) {
        saveBtn.disabled = Boolean(invalidMsg) || state.savingKeys.has(lockKey);
      }
    };

    groupsContainer.querySelectorAll("input[data-num-range]").forEach((rng) => {
      rng.addEventListener("input", () => {
        const key = rng.dataset.numRange;
        const gk = rng.dataset.group;
        const numInp = groupsContainer.querySelector(`input[data-num-input="${CSS.escape(key)}"]`);
        if (numInp) numInp.value = Number(rng.value).toFixed(1);
        syncNumericGroupHint(gk);
      });
    });

    groupsContainer.querySelectorAll("input[data-num-input]").forEach((numInp) => {
      numInp.addEventListener("input", () => {
        const key = numInp.dataset.numInput;
        const gk = numInp.dataset.group;
        const rng = groupsContainer.querySelector(`input[data-num-range="${CSS.escape(key)}"]`);
        const v = Number(numInp.value);
        if (rng && Number.isFinite(v)) {
          rng.value = String(Math.max(Number(rng.min), Math.min(Number(rng.max), v)));
        }
        syncNumericGroupHint(gk);
      });
      numInp.addEventListener("keydown", (e) => {
        if (e.key === "Enter") {
          e.preventDefault();
          handleSaveNumericGroup(numInp.dataset.group);
        }
      });
    });

    groupsContainer.querySelectorAll("button[data-save-num-group]").forEach((btn) => {
      btn.addEventListener("click", () => handleSaveNumericGroup(btn.dataset.saveNumGroup));
    });

    groupsContainer.querySelectorAll("button[data-reset-num-group]").forEach((btn) => {
      btn.addEventListener("click", () => handleResetNumericGroup(btn.dataset.resetNumGroup));
    });

    groupsContainer.querySelectorAll("button[data-ms-key]").forEach((btn) => {
      btn.addEventListener("click", () => {
        handleToggleMultiSelectOption(btn.dataset.msKey, btn.dataset.msVal);
      });
    });

    groupsContainer.querySelectorAll("button[data-ms-preset]").forEach((btn) => {
      btn.addEventListener("click", () => {
        handleApplyMultiSelectPreset(btn.dataset.msPreset, btn.dataset.preset);
      });
    });

    groupsContainer.querySelectorAll("button[data-ss-key]").forEach((btn) => {
      btn.addEventListener("click", () => {
        handleSelectSingleOption(btn.dataset.ssKey, btn.dataset.ssVal);
      });
    });
  }

  function findSettingItem(key) {
    return (state.payload?.items || []).find((i) => i.key === key) || null;
  }

  async function handleSelectSingleOption(key, val) {
    const item = findSettingItem(key);
    if (!item || !val || state.savingKeys.has(key)) return;
    if (String(item.value ?? "") === String(val)) return;
    const opts = Array.isArray(item.options) ? item.options : [];
    const optMeta = opts.find((o) => String(o.value) === String(val));
    state.savingKeys.add(key);
    renderSettings();
    try {
      const updated = await apiJson("/api/settings/admin", {
        method: "PUT",
        body: JSON.stringify({ settings: { [key]: val } }),
      });
      state.payload = updated;
      showToast(`引导等级已切换为「${optMeta?.short_label || val}」，全站在线页面即将同步生效`);
    } catch (err) {
      if (err.status === 401 || err.status === 503) {
        state.authenticated = false;
        state.payload = null;
        renderAuthView();
        showToast("授权已失效，请重新验证口令");
        return;
      }
      showToast(`保存失败：${err.message}`);
    } finally {
      state.savingKeys.delete(key);
      if (state.authenticated) renderSettings();
    }
  }

  async function saveMultiSelectSetting(key, nextValues, toastText) {
    if (!key || state.savingKeys.has(key)) return;
    state.savingKeys.add(key);
    renderSettings();
    try {
      const updated = await apiJson("/api/settings/admin", {
        method: "PUT",
        body: JSON.stringify({ settings: { [key]: nextValues } }),
      });
      state.payload = updated;
      const avail = Array.isArray(updated.available_models) ? updated.available_models : [];
      const hasLoadedOverlap = avail.length === 0 || nextValues.some((v) => avail.includes(v));
      // Only the vision-model selector can reference "unloaded" tiers
      if (key === "visible_vision_models" && !hasLoadedOverlap) {
        showToast("已保存配置，但所选档位均未加载，前端将自动回退展示已加载模型");
      } else {
        showToast(toastText || `已更新配置（共 ${nextValues.length} 项），全站在线页面即将同步`);
      }
    } catch (err) {
      if (err.status === 401 || err.status === 503) {
        state.authenticated = false;
        state.payload = null;
        renderAuthView();
        showToast("授权已失效，请重新验证口令");
        return;
      }
      showToast(`保存失败：${err.message}`);
    } finally {
      state.savingKeys.delete(key);
      if (state.authenticated) renderSettings();
    }
  }

  function handleToggleMultiSelectOption(key, val) {
    const item = findSettingItem(key);
    if (!item || !val) return;
    const opts = Array.isArray(item.options) ? item.options : [];
    const current = new Set(Array.isArray(item.value) ? item.value : []);
    const minSel = Number(item.min_selected || 1);
    const turningOn = !current.has(val);
    if (!turningOn && current.size <= minSel) {
      showToast(`至少保留 ${minSel} 个展示模型档位`);
      return;
    }
    if (turningOn) current.add(val);
    else current.delete(val);
    const ordered = opts.map((o) => o.value).filter((v) => current.has(v));
    const optMeta = opts.find((o) => o.value === val);
    const shortName = optMeta?.short_label || optMeta?.label || val;
    const isTourSetting = key === "visible_tour_steps";
    saveMultiSelectSetting(
      key,
      ordered,
      isTourSetting
        ? `引导步骤「${optMeta?.label || val}」已${turningOn ? "加入" : "移出"}（当前共 ${ordered.length} 步）`
        : `模型「${shortName}」已${turningOn ? "开启展示" : "隐藏"}（当前共展示 ${ordered.length} 个）`
    );
  }

  function handleApplyMultiSelectPreset(key, preset) {
    const item = findSettingItem(key);
    if (!item) return;
    const opts = Array.isArray(item.options) ? item.options : [];
    const allVals = opts.map((o) => o.value);
    const isTourSetting = key === "visible_tour_steps";
    let nextVals = allVals;
    let label = isTourSetting ? `全部 ${allVals.length} 个步骤` : "全部 7 档模型";
    if (preset === "public_only") {
      nextVals = allVals.filter((v) => v !== "our-workbench");
      label = "仅对外展示步骤（不含 /our 步骤）";
    } else if (preset === "compare_ft") {
      const target = new Set(["yolo11s", "yolo11x", "yolo11s_ft", "yolo11x_ft"]);
      nextVals = allVals.filter((v) => target.has(v));
      label = "s / x / sft / xft 对比组合";
    } else if (preset === "ft_only") {
      const target = new Set(["yolo11s_ft", "yolo11x_ft"]);
      nextVals = allVals.filter((v) => target.has(v));
      label = "仅微调模型 (sft / xft)";
    }
    if (!nextVals.length) return;
    saveMultiSelectSetting(
      key,
      nextVals,
      isTourSetting ? `引导步骤已切换为：${label}` : `已切换展示为：${label}`
    );
  }

  async function handleSaveNumericGroup(gk) {
    const lockKey = `group:${gk}`;
    if (!gk || state.savingKeys.has(lockKey)) return;
    const grpEl = $("settingsGroups")?.querySelector(`article[data-setting-group="${CSS.escape(gk)}"]`);
    if (!grpEl) return;
    const patch = {};
    let invalidMsg = "";
    grpEl.querySelectorAll("input[data-num-input]").forEach((inp) => {
      const key = inp.dataset.numInput;
      const v = Math.round(Number(inp.value) * 10) / 10;
      const lo = Number(inp.min);
      const hi = Number(inp.max);
      if (!Number.isFinite(v) || v < lo || v > hi) {
        invalidMsg = `配置项 ${key} 必须在 ${lo} ~ ${hi} 之间`;
        return;
      }
      patch[key] = v;
    });
    if (!invalidMsg && "camera_zoom_min" in patch && "camera_zoom_max" in patch) {
      if (patch.camera_zoom_min > patch.camera_zoom_max) {
        invalidMsg = "近端最小放大倍数下限不能大于远端最大放大倍数上限";
      }
    }
    if (invalidMsg) {
      showToast(invalidMsg);
      return;
    }
    state.savingKeys.add(lockKey);
    grpEl.querySelectorAll("input, button").forEach((el) => {
      el.disabled = true;
    });
    const saveBtn = grpEl.querySelector(`button[data-save-num-group="${CSS.escape(gk)}"]`);
    if (saveBtn) saveBtn.textContent = "保存中...";
    try {
      const updated = await apiJson("/api/settings/admin", {
        method: "PUT",
        body: JSON.stringify({ settings: patch }),
      });
      state.payload = updated;
      showToast(
        `自适应放大上下限已更新为 ${Number(updated.settings.camera_zoom_min).toFixed(1)}× ~ ${Number(updated.settings.camera_zoom_max).toFixed(1)}×`
      );
    } catch (err) {
      if (err.status === 401 || err.status === 503) {
        state.authenticated = false;
        state.payload = null;
        renderAuthView();
        showToast("授权已失效，请重新验证口令");
        return;
      }
      showToast(`保存失败：${err.message}`);
    } finally {
      state.savingKeys.delete(lockKey);
      if (state.authenticated) renderSettings();
    }
  }

  async function handleResetNumericGroup(gk) {
    const lockKey = `group:${gk}`;
    if (!gk || state.savingKeys.has(lockKey) || !state.payload) return;
    const patch = {};
    for (const item of state.payload.items || []) {
      if (item.group === gk && item.type === "number") {
        patch[item.key] = Number(item.default);
      }
    }
    if (!Object.keys(patch).length) return;
    state.savingKeys.add(lockKey);
    renderSettings();
    try {
      const updated = await apiJson("/api/settings/admin", {
        method: "PUT",
        body: JSON.stringify({ settings: patch }),
      });
      state.payload = updated;
      showToast(
        `已恢复默认自适应放大范围（${Number(updated.settings.camera_zoom_min).toFixed(1)}× ~ ${Number(updated.settings.camera_zoom_max).toFixed(1)}×）`
      );
    } catch (err) {
      if (err.status === 401 || err.status === 503) {
        state.authenticated = false;
        state.payload = null;
        renderAuthView();
        showToast("授权已失效，请重新验证口令");
        return;
      }
      showToast(`恢复默认失败：${err.message}`);
    } finally {
      state.savingKeys.delete(lockKey);
      if (state.authenticated) renderSettings();
    }
  }

  async function loadAdminSettings() {
    const seq = ++state.loadSeq;
    const refreshBtn = $("btnRefreshSettings");
    if (refreshBtn) refreshBtn.disabled = true;
    try {
      const data = await apiJson("/api/settings/admin");
      if (seq !== state.loadSeq || !state.authenticated) return;
      state.payload = data;
      renderSettings();
    } catch (err) {
      if (seq !== state.loadSeq) return;
      if (err.status === 401 || err.status === 503) {
        state.authenticated = false;
        state.payload = null;
        renderAuthView();
        showToast("授权会话已失效，请重新验证内部操作口令");
        return;
      }
      showToast(`加载全局设置失败：${err.message}`);
    } finally {
      if (seq === state.loadSeq && refreshBtn) {
        refreshBtn.disabled = false;
      }
    }
  }

  async function handleToggleSetting(key, nextVal, inputEl) {
    if (!key || state.savingKeys.has(key)) return;
    state.savingKeys.add(key);
    if (inputEl) inputEl.disabled = true;
    try {
      const updated = await apiJson("/api/settings/admin", {
        method: "PUT",
        body: JSON.stringify({ settings: { [key]: nextVal } }),
      });
      state.payload = updated;
      showToast(`全局开关已${nextVal ? "开启" : "关闭"}，全站在线页面即将同步生效`);
    } catch (err) {
      if (err.status === 401 || err.status === 503) {
        state.authenticated = false;
        state.payload = null;
        renderAuthView();
        showToast("授权已失效，请重新验证口令");
        return;
      }
      showToast(`保存失败：${err.message}`);
    } finally {
      state.savingKeys.delete(key);
      if (state.authenticated) renderSettings();
    }
  }

  async function handleResetDefaults() {
    const btn = $("btnResetDefaults");
    if (btn) btn.disabled = true;
    try {
      const updated = await apiJson("/api/settings/admin/reset", {
        method: "POST",
        body: "{}",
      });
      state.payload = updated;
      renderSettings();
      showToast("已恢复全部全局设置为默认值");
    } catch (err) {
      if (err.status === 401 || err.status === 503) {
        state.authenticated = false;
        state.payload = null;
        renderAuthView();
        showToast("授权已失效，请重新验证口令");
        return;
      }
      showToast(`重置失败：${err.message}`);
    } finally {
      if (btn) btn.disabled = false;
    }
  }

  async function handleLoginSubmit(e) {
    e.preventDefault();
    const input = $("tokenInput");
    const errEl = $("authError");
    const submitBtn = $("btnLoginSubmit");
    const rawToken = (input?.value || "").trim();
    if (!rawToken) {
      if (errEl) {
        errEl.textContent = "请输入内部唯一操作口令";
        errEl.classList.remove("hidden");
      }
      input?.focus();
      return;
    }
    if (errEl) errEl.classList.add("hidden");
    const origSubmitText = submitBtn?.textContent || "验证并进入设置";
    if (submitBtn) {
      submitBtn.disabled = true;
      submitBtn.textContent = "验证中...";
    }
    try {
      await apiJson("/api/our/auth/login", {
        method: "POST",
        body: JSON.stringify({ token: rawToken }),
      });
      if (input) input.value = "";
      state.authenticated = true;
      renderAuthView();
      await loadAdminSettings();
      showToast("口令验证通过，本设备已持久解锁全局设置");
    } catch (err) {
      if (errEl) {
        errEl.textContent =
          err.status === 503
            ? "服务器尚未配置内部操作口令，暂无法解锁全局设置"
            : err.message || "操作口令不正确，请核对后重试";
        errEl.classList.remove("hidden");
      }
      input?.focus();
      input?.select();
    } finally {
      if (submitBtn) {
        submitBtn.disabled = false;
        submitBtn.textContent = origSubmitText;
      }
    }
  }

  async function handleLogout() {
    state.loadSeq += 1;
    try {
      await apiJson("/api/our/auth/logout", { method: "POST", body: "{}" });
    } catch {}
    state.authenticated = false;
    state.payload = null;
    const tokInp = $("tokenInput");
    const eyeBtn = $("btnToggleTokenVis");
    if (tokInp) {
      tokInp.value = "";
      tokInp.type = "password";
    }
    if (eyeBtn) {
      eyeBtn.textContent = "显示";
      eyeBtn.setAttribute("aria-pressed", "false");
    }
    renderAuthView();
    showToast("已退出授权并锁定全局设置");
  }

  async function init() {
    initThemeToggle();

    $("authForm")?.addEventListener("submit", handleLoginSubmit);
    $("btnLogout")?.addEventListener("click", handleLogout);
    $("btnRefreshSettings")?.addEventListener("click", loadAdminSettings);
    $("btnResetDefaults")?.addEventListener("click", handleResetDefaults);

    const eyeBtn = $("btnToggleTokenVis");
    const tokInp = $("tokenInput");
    if (eyeBtn && tokInp) {
      eyeBtn.addEventListener("click", () => {
        const show = tokInp.type === "password";
        tokInp.type = show ? "text" : "password";
        eyeBtn.textContent = show ? "隐藏" : "显示";
        eyeBtn.setAttribute("aria-pressed", show ? "true" : "false");
      });
    }

    try {
      const st = await apiJson("/api/our/auth/status");
      state.configured = Boolean(st?.configured);
      state.authenticated = Boolean(st?.authenticated);
    } catch {
      state.configured = false;
      state.authenticated = false;
    }
    renderAuthView();
    if (state.authenticated) {
      await loadAdminSettings();
    } else if (state.configured) {
      $("tokenInput")?.focus();
    }
  }

  init();
})();

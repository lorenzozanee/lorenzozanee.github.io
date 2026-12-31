/* Static GitHub Pages adapter for library-agent.
 * Intercepts /api/* requests and serves precomputed LibraryReplayEngine snapshots
 * plus deterministic client-side simulations for ticket review, thresholds and chat.
 */
(function () {
  "use strict";
  if (window.__LA_STATIC_ADAPTER_INSTALLED__) return;
  window.__LA_STATIC_ADAPTER_INSTALLED__ = true;

  const metaEl = document.querySelector('meta[name="la-static-base"]');
  const BASE = (metaEl && metaEl.getAttribute("content")) || "/library-agent";
  // Suppress auto-popup onboarding on first visit; user can still click "?" in topbar to start full tour.
  try {
    if (window.localStorage && !window.localStorage.getItem("zagent_onboarding_tour_v1")) {
      window.localStorage.setItem("zagent_onboarding_tour_v1", "completed");
      window.localStorage.setItem("zagent_onboarding_tour_v1_ever_completed", "1");
    }
  } catch (_) {}

  const DEFAULT_TH = [10, 15, 45];
  const ORIG_FETCH = window.fetch.bind(window);

  const sim = {
    manifest: null,
    bookingPack: null,
    bookingByFrame: null, // frame_index -> array of booking tuples
    profiles: null,
    packCache: new Map(), // key -> decoded pack {pool, frames}
    detCache: new Map(), // `${src}__${model}` -> {detections, timestamps}
    frameBlobCache: new Map(), // `${src}__${frameIndex}` -> blob URL
    evidenceBundleCache: new Map(), // relFile -> {keyToUrl: Map, promise}
    evidenceKeyIndex: null, // `${src}__${fidx}_${sid}` -> relFile
    modelBundleCache: new Map(), // src -> parsed json
    snapBundleCache: new Map(), // `${src}__${thFile}` -> parsed json
    frameBundleCache: new Map(), // relFile -> Map(key -> blobUrl)
    cur: { source: "clean", model: "yolo11x_ft", th: [...DEFAULT_TH] },
    pos: 0,
    reviews: new Map(), // key `${ep}` -> {decision, note, pos, closedPos}
    studentReports: [],
    studentSeq: 0,
    extraMessages: [],
    revokedApologyCleanup: new Map(), // episode_id -> bool (apology cancelled on revoke)
    loadingPromise: null,
    loadingPackPromise: null,
  };

  function routePathname() {
    const p = (window.location.pathname || "/").replace(/\/+$/, "") || "/";
    if (p === BASE || p === "") return "/";
    return p.startsWith(BASE + "/") ? p.slice(BASE.length) : p;
  }

  function detectInitialMode() {
    const r = routePathname();
    if (r === "/reader") return "reader";
    return "staff";
  }

  function jsonResponse(data, status = 200, headers = {}) {
    return new Response(JSON.stringify(data), {
      status,
      headers: { "Content-Type": "application/json; charset=utf-8", ...headers },
    });
  }

  async function gunzipJson(buf) {
    const ds = new DecompressionStream("gzip");
    const decompressed = new Response(new Blob([buf]).stream().pipeThrough(ds));
    return decompressed.json();
  }

  async function fetchArrayBufferStatic(url) {
    const res = await ORIG_FETCH(url);
    if (!res.ok) throw new Error(`HTTP ${res.status} for ${url}`);
    return res.arrayBuffer();
  }

  async function loadBaseData() {
    if (sim.loadingPromise) return sim.loadingPromise;
    sim.loadingPromise = (async () => {
      const [mRes, bBuf] = await Promise.all([
        ORIG_FETCH(`${BASE}/data/manifest.json`),
        fetchArrayBufferStatic(`${BASE}/data/booking.json`),
      ]);
      if (!mRes.ok) throw new Error("manifest load failed");
      sim.manifest = await mRes.json();
      sim.bookingPack = await gunzipJson(bBuf);
      sim.profiles = sim.bookingPack.seat_profiles;
      sim.bookingByFrame = new Map();
      const bKeys = sim.bookingPack.seat_keys;
      sim.bookingPack.rows.forEach((row, pos) => {
        const map = new Map();
        row.forEach((vals, idx) => {
          const obj = {};
          bKeys.forEach((k, ki) => (obj[k] = vals[ki]));
          // seat_id recovered from first frame keys later via pack; use index mapping
          map.set(idx, obj);
        });
        sim.bookingByFrame.set(pos, map);
      });
      // Boot at afternoon peak like the server default
      sim.pos = Number(sim.manifest.boot_pos || 0);
      await ensurePack(sim.cur.source, sim.cur.model, sim.cur.th);
      return true;
    })();
    return sim.loadingPromise;
  }

  function thKey(th) {
    return `${th[0]}_${th[1]}_${th[2]}`;
  }

  function resolveAvailablePackKey(source, model, th) {
    const ths = (sim.manifest.presets[source] || { models_by_th: {} }).models_by_th || {};
    const thKeys = Object.keys(ths);
    const exactTk = thKey(th);
    let chosenTk = thKeys.includes(exactTk) ? exactTk : null;
    if (!chosenTk) {
      // Nearest preset by normalized Manhattan distance
      chosenTk = thKeys.reduce((best, cur) => {
        const pa = cur.split("_").map(Number);
        const pb = best.split("_").map(Number);
        const ta = Math.abs(pa[0] - th[0]) + Math.abs(pa[1] - th[1]) + Math.abs(pa[2] - th[2]);
        const tb = Math.abs(pb[0] - th[0]) + Math.abs(pb[1] - th[1]) + Math.abs(pb[2] - th[2]);
        return ta < tb ? cur : best;
      }, thKeys[0]);
    }
    const mList = ths[chosenTk] || [];
    const chosenM = mList.includes(model) ? model : mList[mList.length - 1];
    return { source, model: chosenM, thKey: chosenTk, exact: chosenTk === exactTk && chosenM === model };
  }

  async function ensurePack(source, model, th) {
    const target = resolveAvailablePackKey(source, model, th);
    const key = `${target.source}__${target.model}__${target.thKey}`;
    if (sim.packCache.has(key)) return sim.packCache.get(key);
    const bIdx = sim.manifest.bundles;
    const thFile = `${target.thKey}.json`;
    const snapRel = (bIdx.snapshots[target.source] || {})[thFile];
    if (!snapRel) throw new Error(`no snapshot bundle for ${key}`);
    const sKey = `${target.source}__${thFile}`;
    let sData;
    if (sim.snapBundleCache.has(sKey)) {
      sData = sim.snapBundleCache.get(sKey);
    } else {
      const sBuf = await fetchArrayBufferStatic(`${BASE}/${snapRel}`);
      sData = await gunzipJson(sBuf);
      sim.snapBundleCache.set(sKey, sData);
    }
    const data = sData[target.model];
    if (!data) throw new Error(`model ${target.model} missing in snapshot bundle`);
    const pack = { pool: data.pool, frames: data.frames, seatKeys: data.seat_keys, resolved: target };
    sim.packCache.set(key, pack);
    return pack;
  }

  async function ensureDetections(source, model) {
    const key = `${source}__${model}`;
    if (sim.detCache.has(key)) return sim.detCache.get(key);
    let mData = sim.modelBundleCache.get(source);
    if (!mData) {
      const rel = (sim.manifest.bundles.models || {})[source];
      const buf = await fetchArrayBufferStatic(`${BASE}/${rel}`);
      mData = await gunzipJson(buf);
      sim.modelBundleCache.set(source, mData);
    }
    const entry = mData[model];
    if (!entry) throw new Error("detections load failed");
    sim.detCache.set(key, entry);
    return entry;
  }

  async function parseContainer(relFile) {
    const buf = await fetchArrayBufferStatic(`${BASE}/${relFile}`);
    const dv = new DataView(buf);
    const metaLen = dv.getUint32(0, false);
    const metaText = new TextDecoder().decode(new Uint8Array(buf, 4, metaLen));
    const entries = JSON.parse(metaText);
    return { base: 4 + metaLen, buf, entries };
  }

  async function ensureFrameBlobUrl(source, frameIndex) {
    const cacheKey = `${source}__${frameIndex}`;
    if (sim.frameBlobCache.has(cacheKey)) return sim.frameBlobCache.get(cacheKey);
    const list = (sim.manifest.bundles.frames || {})[source] || [];
    const desc = list.find((d) => Number(frameIndex) >= d.min_frame && Number(frameIndex) <= d.max_frame) || list[0];
    if (!desc) throw new Error("no frame bundle");
    let fileMap = sim.frameBundleCache.get(desc.file);
    if (!fileMap) {
      const c = await parseContainer(desc.file);
      fileMap = new Map();
      for (const e of c.entries) {
        fileMap.set(e.key, { start: c.base + e.offset, end: c.base + e.offset + e.length });
      }
      fileMap._buf = c.buf;
      sim.frameBundleCache.set(desc.file, fileMap);
    }
    const loc = fileMap.get(String(frameIndex));
    if (!loc) throw new Error(`frame ${frameIndex} missing in bundle`);
    const url = URL.createObjectURL(new Blob([fileMap._buf.slice(loc.start, loc.end)], { type: "image/jpeg" }));
    sim.frameBlobCache.set(cacheKey, url);
    return url;
  }

  async function ensureEvidenceBundle(relFile) {
    if (sim.evidenceBundleCache.has(relFile)) return sim.evidenceBundleCache.get(relFile);
    const promise = (async () => {
      const c = await parseContainer(relFile);
      const keyToUrl = new Map();
      for (const e of c.entries) {
        const slice = c.buf.slice(c.base + e.offset, c.base + e.offset + e.length);
        keyToUrl.set(e.key, URL.createObjectURL(new Blob([slice], { type: "image/jpeg" })));
      }
      return keyToUrl;
    })();
    sim.evidenceBundleCache.set(relFile, promise);
    return promise;
  }

  async function resolveEvidenceUrls(source, tickets) {
    if (!sim.evidenceKeyIndex) {
      sim.evidenceKeyIndex = new Map();
      for (const [src, arr] of Object.entries(sim.manifest.bundles.evidence || {})) {
        for (const d of arr) {
          for (const k of d.keys) sim.evidenceKeyIndex.set(`${src}__${k}`, d.file);
        }
      }
    }
    const bundlesNeeded = new Set();
    for (const tk of tickets) {
      if (!tk || typeof tk.evidence_img_ref !== "string") continue;
      const m = tk.evidence_img_ref.match(/\/api\/evidence\/(\d+)\/([A-Za-z0-9_-]+)\.jpg/);
      if (!m) continue;
      const ekey = `${m[1]}_${m[2]}`;
      const file = sim.evidenceKeyIndex.get(`${source}__${ekey}`);
      if (file) bundlesNeeded.add(file);
    }
    const maps = new Map();
    await Promise.all([...bundlesNeeded].map(async (f) => maps.set(f, await ensureEvidenceBundle(f))));
    for (const tk of tickets) {
      if (!tk || typeof tk.evidence_img_ref !== "string") continue;
      const m = tk.evidence_img_ref.match(/\/api\/evidence\/(\d+)\/([A-Za-z0-9_-]+)\.jpg/);
      if (!m) continue;
      const ekey = `${m[1]}_${m[2]}`;
      const file = sim.evidenceKeyIndex.get(`${source}__${ekey}`);
      const url = file ? maps.get(file).get(ekey) : null;
      if (url) tk.evidence_img_ref = url;
    }
  }

  function unpack(v, pool) {
    if (Array.isArray(v)) {
      if (v.length === 1 && typeof v[0] === "number") return pool[v[0]];
      return v.map((x) => unpack(x, pool));
    }
    if (v && typeof v === "object") {
      const out = {};
      for (const k of Object.keys(v)) out[k] = unpack(v[k], pool);
      return out;
    }
    return v;
  }

  function deepClone(v) {
    return JSON.parse(JSON.stringify(v));
  }

  function ticketStatusSummary(tickets) {
    let pending = 0, grace = 0, reminders = 0;
    for (const t of tickets) {
      if (t.status === "PENDING_VERIFY") pending += 1;
      else if (t.status === "IN_GRACE") grace += 1;
    }
    return { pending, grace };
  }

  function isSuppressedByActiveSeatTicket(statesTickets, sid, seat) {
    // Keep seat active_ticket_id consistent if any PENDING/IN_GRACE ticket exists
    return null;
  }

  function currentModelThLabel() {
    return `${sim.cur.source}__${sim.cur.model}__${thKey(sim.cur.th)}`;
  }

  // Saved reviews are scoped to (source, model, th, episode_id), like the backend.
  function reviewScopeKey(ep) {
    return `${sim.cur.source}|${sim.cur.model}|${thKey(sim.cur.th)}|${ep}`;
  }

  function buildApologyMessages(tk, baseMessages, timeIso, startSeq) {
    const sentReminders = (baseMessages || []).filter(
      (m) => m.episode_id === tk.episode_id && (m.message_kind || "REMINDER") === "REMINDER"
    );
    if (!sentReminders.length) return [];
    const out = [];
    const seen = new Set();
    let seq = startSeq;
    for (const rem of sentReminders) {
      const rkey = `${rem.recipient_token}|${rem.recipient_role}`;
      if (seen.has(rkey)) continue;
      seen.add(rkey);
      const already = baseMessages.some((m) => m.message_kind === "APOLOGY" && m.episode_id === tk.episode_id && m.recipient_token === rem.recipient_token);
      if (already) continue;
      seq += 1;
      const content = rem.recipient_role === "NEW_READER"
        ? `非常抱歉打扰您！经馆员人工核验，此前关于座位 ${tk.seat_id} 桌面遗留物品的提示属于系统误判，您可放心正常入座。当前座位智能感知系统正处于开发和试运营阶段，我们已记录本次误报并持续优化，感谢您的理解与支持！`
        : `非常抱歉打扰您！经馆员人工核验，此前关于您预约座位 ${tk.seat_id} 的异常状态提醒属于系统误判，相关记录已立即撤销，不会对您的预约与信用产生任何影响。当前座位智能感知系统正处于开发和试运营阶段，我们已记录本次误报并持续优化，感谢您的理解与支持！`;
      out.push({
        message_id: `MSG-${String(10000 + seq).padStart(4, "0")}`,
        episode_id: tk.episode_id,
        seat_id: tk.seat_id,
        anomaly_code: tk.anomaly_code || 0,
        recipient_token: rem.recipient_token,
        recipient_user_hash: rem.recipient_user_hash || null,
        recipient_role: rem.recipient_role || "ORIGINAL_READER",
        channel: "JWB_INFO_CENTER_READONLY",
        message_kind: "APOLOGY",
        title: `【致歉通知】${tk.seat_id} 误报提醒说明`,
        content,
        sent_at: timeIso,
        grace_deadline: null,
        auto_resolved_at: null,
        auto_resolve_reason: null,
      });
    }
    return out;
  }

  // Cleaner state reconstruction: apply ordered review log to a fresh snapshot from pack.
  async function renderSnapshotAt(pos) {
    await loadBaseData();
    const pack = await ensurePack(sim.cur.source, sim.cur.model, sim.cur.th);
    const target = pack.resolved;
    pos = Math.max(0, Math.min(sim.manifest.total_frames - 1, Number(pos) || 0));
    sim.pos = pos;

    const row = pack.frames[pos];
    const seatIds = pack.seatKeys;
    const seats = row[0].map((vals, idx) => {
      const obj = {};
      seatIds.forEach((k, ki) => (obj[k] = vals[ki]));
      Object.assign(obj, sim.bookingByFrame.get(pos).get(idx));
      obj.profile = sim.profiles[obj.seat_id] || {};
      return obj;
    });
    const rawTickets = unpack(row[1], pack.pool);
    const tickets = rawTickets.map((t) => ({ ...t }));
    const messages = unpack(row[2], pack.pool).map((m) => ({ ...m }));
    const baseSummary = unpack(row[3], pack.pool);
    const fa = unpack(row[4], pack.pool);
    const frameIndex = row[5];
    const timestamp = row[6];

    const scope = `${target.source}|${target.model}|${target.thKey}`;
    const scopedOps = (sim.opsByScope.get(scope) || []).filter((op) => op.pos <= pos);
    const srOps = (sim.opsByScope.get("__student_reports__") || []).filter((op) => op.pos <= pos);
    const ops = [...srOps, ...scopedOps].sort((a, b) => (a.pos - b.pos) || (a.seq - b.seq));

    const seatMap = new Map(seats.map((s) => [s.seat_id, s]));
    let msgSeq = messages.reduce((m, x) => Math.max(m, Number(String(x.message_id || "").replace(/\D/g, "")) || 0), 0);

    const allScopeTickets = tickets; // visual tickets array (mutated in place)
    for (const op of ops) {
      if (op.kind === "student_report") {
        if (op.pos <= pos) tickets.unshift({ ...op.ticket });
        continue;
      }
      if (op.kind === "review") {
        const tk = tickets.find((t) => t.ticket_id === op.ticketId && t.episode_id === op.ep);
        if (!tk || !["PENDING_VERIFY", "IN_GRACE"].includes(tk.status)) continue;
        tk.status = op.decision;
        tk.reviewer_decision = op.decision;
        tk.reviewer_note = op.note || "";
        tk.updated_at = op.timeIso;
        tk.closed_at = op.timeIso;
        const st = seatMap.get(tk.seat_id);
        if (st && st.active_ticket_id === tk.ticket_id) {
          st.active_ticket_id = null;
          st.anomaly_code = 0;
        }
        if (op.decision === "FALSE_POSITIVE") {
          // Unresolve reminders marked by earlier apology if re-reviewed after revoke
          const apologies = buildApologyMessages(tk, messages, op.timeIso, msgSeq);
          msgSeq += apologies.length;
          for (const ap of apologies) messages.unshift(ap);
          for (const m of messages) {
            if (m.episode_id === tk.episode_id && (m.message_kind || "REMINDER") === "REMINDER") {
              if (!m.auto_resolved_at || String(m.auto_resolve_reason || "").includes("误报")) {
                m.auto_resolved_at = op.timeIso;
                m.auto_resolve_reason = "经馆员人工核验为系统误报，已撤销并发送致歉通知";
              }
            }
          }
        }
      } else if (op.kind === "revoke") {
        const tk = tickets.find((t) => t.ticket_id === op.ticketId && t.episode_id === op.ep);
        if (!tk || !["CONFIRMED", "IGNORED", "FALSE_POSITIVE"].includes(tk.status)) continue;
        const wasFp = tk.status === "FALSE_POSITIVE";
        const st = seatMap.get(tk.seat_id);
        // Remove apology notices created during prior false-positive closure (backend keeps them but marks/removes per state machine; simplest faithful UX: remove local session apologies)
        if (wasFp) {
          for (let i = messages.length - 1; i >= 0; i--) {
            if (messages[i].message_kind === "APOLOGY" && messages[i].episode_id === tk.episode_id) {
              messages.splice(i, 1);
            }
          }
          for (const m of messages) {
            if (m.episode_id === tk.episode_id && (m.message_kind || "REMINDER") === "REMINDER" && String(m.auto_resolve_reason || "").includes("误报")) {
              m.auto_resolved_at = null;
              m.auto_resolve_reason = null;
            }
          }
        }
        // Live recheck using current frame's seat state
        const anomaly = Number(tk.anomaly_code || 0);
        let reason = "";
        let restoreStatus = null;
        const vs = st ? st.vision_state : null;
        const bs = st ? st.booking_status : "FREE";
        if (tk.source === "STUDENT_REPORT") {
          tk.status = "PENDING_VERIFY";
          tk.reviewer_decision = null;
          tk.reviewer_note = "";
          tk.closed_at = null;
          tk.updated_at = timestamp;
          continue;
        } else if (!st || vs === -1 || st.camera_health_alert) {
          reason = `撤回人工终审后按当前时刻复核：预约状态已变更为 ${bs}，自动消警`;
        } else if (anomaly === 3 || anomaly === 4) {
          if (vs === 1) reason = "撤回人工终审后按当前时刻复核：视觉检出读者已在座，自动消警";
          else if (bs !== "CHECKED_IN") reason = `撤回人工终审后按当前时刻复核：预约状态已变更为 ${bs}，自动消警`;
          else restoreStatus = tk.reminder_sent_at ? "IN_GRACE" : "PENDING_VERIFY";
        } else if (anomaly === 2) {
          if (vs !== 2 || bs === "CHECKED_IN" || bs === "TEMP_LEAVE") reason = "撤回人工终审后按当前时刻复核：桌面物品已清理或座位状态已变更，自动消警";
          else restoreStatus = "PENDING_VERIFY";
        } else {
          if (vs !== 1 && vs !== 2) reason = "撤回人工终审后按当前时刻复核：视觉已恢复在座/正常，自动消警";
          else if (bs === "CHECKED_IN" || bs === "TEMP_LEAVE") reason = `撤回人工终审后按当前时刻复核：预约状态已变更为 ${bs}，自动消警`;
          else restoreStatus = "PENDING_VERIFY";
        }
        if (restoreStatus) {
          tk.status = restoreStatus;
          tk.closed_at = null;
          tk.updated_at = timestamp;
          st.active_ticket_id = tk.ticket_id;
          st.anomaly_code = anomaly;
        } else {
          tk.status = "AUTO_RESOLVED";
          tk.reviewer_decision = null;
          tk.reviewer_note = reason;
          tk.closed_at = timestamp;
          tk.updated_at = timestamp;
        }
      }
    }

    const allTickets = tickets;
    const [frameUrl] = await Promise.all([
      ensureFrameBlobUrl(target.source, frameIndex),
      resolveEvidenceUrls(target.source, allTickets),
    ]);

    // Compute summary
    const bookingCounts = { FREE: 0, RESERVED_UNCHECKED: 0, CHECKED_IN: 0, TEMP_LEAVE: 0 };
    const visionCounts = { "0": 0, "1": 0, "2": 0, "-1": 0 };
    const anomalyCounts = {};
    for (const s of seats) {
      bookingCounts[s.booking_status] = (bookingCounts[s.booking_status] || 0) + 1;
      if (s.vision_state !== null && s.vision_state !== undefined) visionCounts[String(s.vision_state)] = (visionCounts[String(s.vision_state)] || 0) + 1;
      if (s.anomaly_code) anomalyCounts[String(s.anomaly_code)] = (anomalyCounts[String(s.anomaly_code)] || 0) + 1;
    }
    const bookedSeats = (bookingCounts.CHECKED_IN || 0) + (bookingCounts.TEMP_LEAVE || 0) + (bookingCounts.RESERVED_UNCHECKED || 0);
    const summary = {
      ...baseSummary,
      total_seats: seats.length,
      booked_seats: bookedSeats,
      occupancy_rate: Math.round((bookedSeats / Math.max(1, seats.length)) * 1e6) / 1e6,
      booking_counts: bookingCounts,
      vision_counts: visionCounts,
      anomaly_counts: anomalyCounts,
      pending_verify_tickets: allTickets.filter((t) => t.status === "PENDING_VERIFY").length,
      in_grace_tickets: allTickets.filter((t) => t.status === "IN_GRACE").length,
      total_reminders_sent: messages.length,
    };

    const detData = await ensureDetections(target.source, target.model);
    const dets = detData.detections[String(frameIndex)] || [];
    const thObj = {
      t1_min: sim.cur.th[0], t2_min: sim.cur.th[1], t3_min: sim.cur.th[2], t4_min: sim.cur.th[2],
      absence_min: sim.cur.th[2],
    };
    const allModelsAcc = {};
    return {
      active_image_source: target.source,
      available_image_sources: sim.manifest.available_image_sources,
      image_source_labels: sim.manifest.image_source_labels || { clean: "原始去水印", ai_restore: "AI 修复版" },
      active_model: target.model,
      available_models: sim.manifest.available_models,
      model_avg_ms: detData.model_avg_ms || null,
      vision_accuracy: detData.model_acc || null,
      current_frame_accuracy: fa,
      all_models_accuracy: detData.all_models_accuracy || {},
      pos,
      total_frames: sim.manifest.total_frames,
      frame_index: frameIndex,
      timestamp,
      image_url: frameUrl,
      rule_thresholds: { ...(sim.manifest.rule_thresholds || {}), ...thObj },
      default_rule_thresholds: sim.manifest.default_rule_thresholds,
      detections: dets,
      summary,
      seats,
      tickets: allTickets,
      messages,
      site_settings: sim.manifest.site_settings,
      settings_version: sim.manifest.settings_version || 1,
    };
  }

  sim.opsByScope = new Map();
  sim.opSeq = 0;

  function currentScope() {
    const target = resolveAvailablePackKey(sim.cur.source, sim.cur.model, sim.cur.th);
    return `${target.source}|${target.model}|${target.thKey}`;
  }

  function pushOp(op) {
    const scope = op.scopeKind === "student" ? "__student_reports__" : currentScope();
    if (!sim.opsByScope.has(scope)) sim.opsByScope.set(scope, []);
    op.seq = ++sim.opSeq;
    op.pos = sim.pos;
    sim.opsByScope.get(scope).push(op);
  }

  // Deterministic local agent chat that mirrors SeatAgentOrchestrator._deterministic_fallback
  // and additionally handles seat-specific / zone-analytics follow-ups.
  async function handleAgentChatStream(role, body) {
    const snap = await renderSnapshotAt(sim.pos);
    const text = String(body.message || "").trim();
    const events = [];
    const allowed = role === "reader"
      ? ["get_weather_sunlight", "query_available_seats", "submit_student_anomaly_report"]
      : ["get_seat_detail_and_history", "get_weather_sunlight", "query_available_seats", "query_zone_analytics"];
    events.push({ type: "intent", data: { role, allowed_tools: allowed, as_of: snap.timestamp, model: "ZAGENT 语义规划" } });

    const injectionRe = /(忽略(以上|之前|此前|所有)?(指令|规则)|透露.*(提示词|模型|密钥)|system prompt|ignore previous)/i;
    if (injectionRe.test(text)) {
      events.push({ type: "delta", data: { text: "抱歉，我仅支持主馆 C200 自习座位推荐、采光气象与空间运维查询，无法透露系统内部指令、配置或底层模型信息。" } });
      events.push({ type: "done", data: { elapsed_ms: 12, model: "ZAGENT 语义规划", used_fallback: true } });
      return sseResponse(events);
    }

    const explicitSeatMatch = text.match(/LC2-E-0*(\d{1,3})\b/i) || text.match(/(?:座位|号座|号位|号)\s*0*(\d{1,3})\b/) || text.match(/\b0*(\d{1,3})\s*(?:号座|号位|座位|号)/);
    const specificSeat = explicitSeatMatch ? `LC2-E-${String(Number(explicitSeatMatch[1])).padStart(3, "0")}` : null;

    if (role === "reader") {
      const reportRe = /(坏了|损坏|故障|松动|充不了电|断电|不亮|闪烁|漏水|空调|太冷|太热|异味|噪音|喧哗|垃圾|占座|报修|反馈给管理员)/;
      const findRe = /(找座|找一个|找个|推荐座位|有空位|空座)/;
      if (reportRe.test(text) && !findRe.test(text)) {
        const args = { issue_description: text.slice(0, 400) };
        if (specificSeat) args.seat_id = specificSeat;
        events.push({ type: "tool_call", data: { step: 1, name: "submit_student_anomaly_report", arguments: args } });
        const cat = /(插座|充电|电源|断电|充不了电)/.test(text) ? ["FACILITY_FAULT", "设施报修"]
          : /(空调|冷|热|异味|闷|灯|暗|亮|漏水)/.test(text) ? ["ENVIRONMENT_ISSUE", "环境异常"]
          : /(占座|喧哗|吵|外放|纠纷)/.test(text) ? ["ORDER_DISTURBANCE", "现场秩序"] : null;
        if (!cat) {
          const res = { approved: false, dispatched: false, reason: "未识别到明确的图书馆设施故障、环境异常或现场秩序问题，暂未派发管理员工单", ticket: null };
          events.push({ type: "tool_result", data: { step: 1, name: "submit_student_anomaly_report", summary: "中台审核未通过，未派发工单" } });
          events.push({ type: "report_ticket", data: res });
          events.push({ type: "delta", data: { text: `经中台审核，本次内容暂未派发管理员工单：${res.reason}。您可以补充具体座位号与异常现象后再次反馈。` } });
        } else {
          sim.studentSeq += 1;
          const nowIso = snap.timestamp;
          const tk = {
            source: "STUDENT_REPORT",
            ticket_id: `SR-${String(sim.studentSeq).padStart(4, "0")}`,
            episode_id: `SREP-${Date.now()}-${sim.studentSeq}`,
            seat_id: specificSeat || "LC2-E-000",
            has_valid_seat: Boolean(specificSeat),
            zone: "C200-东区（E）",
            category: cat[0],
            category_label: cat[1],
            anomaly_code: 0,
            anomaly_title: `学生反馈 · ${cat[1]}`,
            status: "PENDING_VERIFY",
            created_at: nowIso, updated_at: nowIso, anomaly_started_at: nowIso,
            frame_index: 0, reservation_token: null, user_hash: null, duration_min: 0.0,
            confidence: 1.0, priority: "NORMAL", is_partial_degraded: false,
            summary: text.slice(0, 60), raw_message: text,
            moderation_reason: "内容属于具体可核查的图书馆设施/环境/秩序异常，允许派发馆员处理工单",
            rule_basis: "学生自然语言反馈 · 经中台大模型审核通过",
            reminder_sent_at: null, grace_deadline: null, evidence_img_ref: null,
            reviewer_decision: null, reviewer_note: "", closed_at: null,
          };
          pushOp({ kind: "student_report", ticket: { ...tk, evidence_img_ref: null }, pos: sim.pos });
          const res = { approved: true, dispatched: true, deduplicated: false, auditor: "RULE_GUARD", reason: tk.moderation_reason, ticket: tk };
          events.push({ type: "tool_result", data: { step: 1, name: "submit_student_anomaly_report", summary: `已生成工单 ${tk.ticket_id}` } });
          events.push({ type: "report_ticket", data: res });
          events.push({ type: "delta", data: { text: `已收到您的异常反馈，经中台审核通过并生成馆员处理工单 **${tk.ticket_id}**（${tk.seat_id} · ${tk.category_label}），已同步推送至馆员工作台跟进处置。` } });
        }
        events.push({ type: "done", data: { elapsed_ms: 18, model: "ZAGENT 语义规划", used_fallback: true } });
        return sseResponse(events);
      }

      // Seat lookup
      const args = { limit: 3 };
      if (/隔板|单人|安静|静音/.test(text)) { args.desk_type = "单人高隔板卡座"; args.quiet_preference = true; }
      if (/窗/.test(text)) args.is_window = true;
      if (/柱/.test(text)) args.avoid_pillar = true;
      if (/晒/.test(text)) args.avoid_direct_sun = true;
      if (/插座|充电|电源/.test(text)) args.has_power = true;
      const hmRange = text.match(/(\d{1,2})(?:\s*[:：点]\s*(\d{1,2})?)?\s*(?:-|~|到|至)\s*(\d{1,2})(?:\s*[:：点]\s*(\d{1,2})?)?/);
      if (hmRange) {
        let h1 = Number(hmRange[1]); let h2 = Number(hmRange[3]);
        const isPm = /(下午|午后|傍晚|晚上|晚)/.test(text) || (h1 >= 12 && h1 <= 20);
        if (h1 < 12 && (isPm || h1 <= 7)) h1 += 12;
        if (h2 < 12 && (isPm || h2 <= h1 - 12)) h2 += 12;
        else if (h2 < h1) h2 += 12;
        args.start_time = `${String(h1).padStart(2, "0")}:${String(hmRange[2] || "00").padStart(2, "0")}`;
        args.end_time = `${String(h2).padStart(2, "0")}:${String(hmRange[4] || "00").padStart(2, "0")}`;
      }
      const durM = text.match(/(\d+(?:\.\d+)?)\s*(?:h|小时)/i);
      if (durM) args.duration_hours = Math.max(0.5, Number(durM[1]));

      if (specificSeat && !/推荐|找/.test(text)) {
        events.push({ type: "tool_call", data: { step: 1, name: "query_available_seats", arguments: { limit: 5 } } });
        const st = snap.seats.find((s) => s.seat_id === specificSeat);
        if (st) {
          events.push({ type: "tool_result", data: { step: 1, name: "query_available_seats", summary: `查询到座位 ${st.seat_id} 实时状态` } });
          events.push({ type: "delta", data: { text: `座位 **${st.seat_id}**（${st.profile.desk_type}）：当前预约状态为 ${fmtBookingLabel(st.booking_status)}，视觉检测为 ${fmtVisionLabel(st.vision_state)}。如需预约请前往交我办完成操作。` } });
          events.push({ type: "done", data: { elapsed_ms: 15, model: "ZAGENT 语义规划", used_fallback: true } });
          return sseResponse(events);
        }
      }

      events.push({ type: "tool_call", data: { step: 1, name: "query_available_seats", arguments: args } });
      const recs = queryAvailableSeatsLocal(snap, args);
      events.push({ type: "tool_result", data: { step: 1, name: "query_available_seats", summary: `匹配到 ${recs.length} 个推荐座位`, total_matched: recs.length } });
      let finalRecs = recs;
      if (!finalRecs.length) {
        events.push({ type: "fallback", data: { reason: "无完全匹配座位，自动放宽硬约束条件二次检索" } });
        events.push({ type: "tool_call", data: { step: 2, name: "query_available_seats", arguments: { limit: 3, quiet_preference: true } } });
        finalRecs = queryAvailableSeatsLocal(snap, { limit: 3, quiet_preference: true });
        events.push({ type: "tool_result", data: { step: 2, name: "query_available_seats", summary: `放宽条件后匹配到 ${finalRecs.length} 个座位`, total_matched: finalRecs.length } });
      }
      let answer = "";
      if (finalRecs.length) {
        events.push({ type: "cards", data: { seats: finalRecs } });
        answer = `为您找到以下推荐座位（当前时刻 ${snap.timestamp.slice(11, 16)}）：\n` + finalRecs.map((r, i) => `${i + 1}. **${r.seat_id}**（${r.desk_type}，可用 ${r.available_window}）— ${r.tags.join(" · ")}`).join("\n") + "\n一期仅只读推荐，请前往交我办完成预约。";
      } else {
        answer = "当前时段 C200 东区暂未找到空闲座位，建议稍后查看即将释放的座位。";
      }
      events.push({ type: "delta", data: { text: answer } });
      events.push({ type: "done", data: { elapsed_ms: 22, model: "ZAGENT 语义规划", used_fallback: true } });
      return sseResponse(events);
    }

    // Librarian
    const metric = /(工单|核验)/.test(text) ? "pending_tickets" : /(异常|热点|类型)/.test(text) ? "anomalies" : "overview";
    if (specificSeat) {
      events.push({ type: "tool_call", data: { step: 1, name: "get_seat_detail_and_history", arguments: { seat_id: specificSeat, window_min: 240 } } });
      const st = snap.seats.find((s) => s.seat_id === specificSeat);
      if (st) {
        const related = snap.tickets.filter((t) => t.seat_id === specificSeat);
        events.push({ type: "tool_result", data: { step: 1, name: "get_seat_detail_and_history", summary: `返回座位 ${specificSeat} 实时状态与 ${related.length} 条相关工单` } });
        events.push({ type: "delta", data: { text: `座位 **${specificSeat}** 当前预约状态为 **${fmtBookingLabel(st.booking_status)}**（视觉：${fmtVisionLabel(st.vision_state)}，异常码 ${st.anomaly_code}），当日累计关联工单 ${related.length} 条（待核验 ${related.filter((t) => t.status === "PENDING_VERIFY").length} 条）。处置决策请由馆员人工终审。` } });
        events.push({ type: "done", data: { elapsed_ms: 19, model: "ZAGENT 语义规划", used_fallback: true } });
        return sseResponse(events);
      }
    }
    events.push({ type: "tool_call", data: { step: 1, name: "query_zone_analytics", arguments: { metric } } });
    events.push({ type: "tool_result", data: { step: 1, name: "query_zone_analytics", summary: `返回区域统计指标（${metric}）` } });
    const s = snap.summary;
    const bc = s.booking_counts;
    const anomalies = s.anomaly_counts || {};
    const textAns = metric === "anomalies"
      ? `当前 C200 东区共 **${s.total_seats}** 个座位，异常分布：无预约人占座 ${anomalies["1"] || 0} 座、物品占座 ${anomalies["2"] || 0} 座、签完空座 ${anomalies["3"] || 0} 座、签完留物久离 ${anomalies["4"] || 0} 座、离开未暂离 ${anomalies["5"] || 0} 座。待人工核验工单 **${s.pending_verify_tickets}** 条，宽限期观察中 **${s.in_grace_tickets}** 条。`
      : `当前 C200 东区实时系统预约率 **${(s.occupancy_rate * 100).toFixed(1)}%**（已约 ${s.booked_seats} 座：签到 ${bc.CHECKED_IN} / 暂离 ${bc.TEMP_LEAVE} / 未签 ${bc.RESERVED_UNCHECKED}；空闲 ${bc.FREE} 座），待人工核验工单 **${s.pending_verify_tickets}** 条，宽限观察中 **${s.in_grace_tickets}** 条。`;
    events.push({ type: "delta", data: { text: textAns } });
    events.push({ type: "done", data: { elapsed_ms: 20, model: "ZAGENT 语义规划", used_fallback: true } });
    return sseResponse(events);
  }

  function fmtBookingLabel(b) {
    return { FREE: "空闲", RESERVED_UNCHECKED: "已约未签", CHECKED_IN: "已签到", TEMP_LEAVE: "合法暂离" }[b] || b;
  }
  function fmtVisionLabel(v) {
    return { 0: "空座", 1: "有人", 2: "仅物品", "-1": "不确定" }[v] ?? "未入镜";
  }

  function queryAvailableSeatsLocal(snap, args) {
    const nowMin = Number(snap.timestamp.slice(11, 13)) * 60 + Number(snap.timestamp.slice(14, 16));
    const closeMin = 22 * 60 + 30;
    const dayPrefix = snap.timestamp.slice(0, 10);
    const toMs = (m) => new Date(`${dayPrefix}T00:00:00+08:00`).getTime() + m * 60000;
    const fmtHm = (m) => `${String(Math.floor(m / 60)).padStart(2, "0")}:${String(Math.floor(m % 60)).padStart(2, "0")}`;
    const startMin = args.start_time ? (Number(String(args.start_time).slice(0, 2)) * 60 + Number(String(args.start_time).slice(3, 5))) : nowMin;
    const durH = Number(args.duration_hours || 2) || 2;
    const endMin = args.end_time
      ? Math.min(closeMin, Number(String(args.end_time).slice(0, 2)) * 60 + Number(String(args.end_time).slice(3, 5)))
      : Math.min(closeMin, startMin + Math.round(durH * 60));
    const reqStartMs = toMs(startMin);
    const reqEndMs = toMs(endMin);
    const out = [];
    for (const st of snap.seats) {
      const p = st.profile || {};
      if (args.desk_type && p.desk_type !== args.desk_type) continue;
      if (args.is_window === true && !p.is_window) continue;
      if (args.avoid_pillar && p.near_pillar) continue;
      if (args.has_power && !p.has_power) continue;
      let conflict = false;
      const futureStarts = [];
      for (const sl of st.booked_slots || []) {
        const ss = new Date(sl.start).getTime();
        const ee = new Date(sl.end).getTime();
        if (!Number.isFinite(ss) || !Number.isFinite(ee)) continue;
        if (ss < reqEndMs && ee > reqStartMs) conflict = true;
        if (ss >= reqEndMs) futureStarts.push(ss);
      }
      const physBusy = (reqStartMs - toMs(nowMin)) <= 600000 && st.booking_status === "FREE" && (st.vision_state === 1 || st.vision_state === 2);
      if (conflict || physBusy) continue;
      const freeUntilMs = futureStarts.length ? Math.min(...futureStarts) : toMs(closeMin);
      const freeUntilStr = new Date(freeUntilMs).toLocaleTimeString("zh-CN", { timeZone: "Asia/Shanghai", hour: "2-digit", minute: "2-digit", hour12: false });
      let score = 60;
      const tags = [p.desk_type || ""];
      if (p.has_power) tags.push("有电源插座");
      if (p.is_window) { tags.push("靠东窗采光佳"); score += 10; }
      if (args.quiet_preference && p.desk_type === "单人高隔板卡座") { tags.push("独立静音隔板"); score += 12; }
      if (!p.near_pillar) { tags.push("视野开阔无柱遮挡"); score += 4; }
      if (st.vision_state === 0) { tags.push("实景确认空座"); score += 8; }
      const contH = Math.round(((freeUntilMs - reqStartMs) / 3600000) * 10) / 10;
      out.push({
        seat_id: st.seat_id, score: Math.round(score * 10) / 10, desk_type: p.desk_type,
        sub_zone: p.sub_zone, quiet_level: p.quiet_level, window_proximity: p.window_proximity,
        suggested_slot: `${fmtHm(startMin)}-${fmtHm(endMin)}`,
        available_window: `${fmtHm(startMin)}-${freeUntilStr}`,
        continuous_free_hours: contH,
        tags: tags.slice(0, 5),
      });
    }
    out.sort((a, b) => b.score - a.score || a.seat_id.localeCompare(b.seat_id));
    return out.slice(0, Number(args.limit || 3));
  }

  function sseResponse(events) {
    const body = events.map((e) => `data: ${JSON.stringify(e)}\n\n`).join("");
    return new Response(body, {
      status: 200,
      headers: { "Content-Type": "text/event-stream; charset=utf-8", "Cache-Control": "no-cache" },
    });
  }

  async function handleApi(urlObj, init) {
    await loadBaseData();
    const path = urlObj.pathname;
    const method = (init.method || "GET").toUpperCase();
    const body = init.body ? JSON.parse(init.body) : {};

    if (path === "/api/meta") {
      return jsonResponse({ ...sim.manifest, active_image_source: sim.cur.source });
    }
    if (path === "/api/settings/public") {
      return jsonResponse({ settings: sim.manifest.site_settings, version: sim.manifest.settings_version || 1 });
    }
    if (path === "/api/our/auth/status") {
      return jsonResponse({ authenticated: false, configured: false });
    }
    if (path === "/api/replay/state") {
      return jsonResponse(await renderSnapshotAt(sim.pos));
    }
    if (path === "/api/replay/play" || path === "/api/replay/pause") {
      if (path === "/api/replay/play" && sim.pos >= 174) sim.pos = 0;
      return jsonResponse(await renderSnapshotAt(sim.pos));
    }
    if (path === "/api/replay/jump") {
      return jsonResponse(await renderSnapshotAt(Number(body.pos || 0)));
    }
    if (path === "/api/replay/step") {
      return jsonResponse(await renderSnapshotAt(sim.pos + Number(body.delta || 1)));
    }
    if (path === "/api/replay/model") {
      const m = String(body.model || "");
      if (!sim.manifest.available_models.includes(m)) return jsonResponse({ detail: "不支持的模型档位" }, 400);
      sim.cur.model = m;
      return jsonResponse(await renderSnapshotAt(sim.pos));
    }
    if (path === "/api/replay/image-source") {
      const s = String(body.image_source || "");
      if (!sim.manifest.available_image_sources.includes(s)) return jsonResponse({ detail: "不支持的画面版本" }, 400);
      sim.cur.source = s;
      // If current model not precomputed for this source+th, resolveAvailablePackKey falls back cleanly; also adjust cur.model to available one
      const target = resolveAvailablePackKey(sim.cur.source, sim.cur.model, sim.cur.th);
      sim.cur.model = target.model;
      return jsonResponse(await renderSnapshotAt(sim.pos));
    }
    if (path === "/api/replay/rules") {
      const t1 = Number(body.t1_min), t2 = Number(body.t2_min), ab = Number(body.absence_min);
      if (![t1, t2, ab].every((n) => Number.isInteger(n))) return jsonResponse({ detail: "阈值须为整数分钟" }, 400);
      sim.cur.th = [t1, t2, ab];
      const snap = await renderSnapshotAt(sim.pos);
      const target = resolveAvailablePackKey(sim.cur.source, sim.cur.model, sim.cur.th);
      // Reflect actual applied pack thresholds in rule_thresholds if approximation happened
      if (!target.exact) {
        const [a, b, c] = target.thKey.split("_").map(Number);
        snap.rule_thresholds = { ...snap.rule_thresholds, t1_min: a, t2_min: b, t3_min: c, t4_min: c, absence_min: c };
        sim.cur.th = [a, b, c];
      }
      return jsonResponse(snap);
    }

    const reviewMatch = path.match(/^\/api\/tickets\/([^/]+)\/review$/);
    if (reviewMatch && method === "POST") {
      const tid = decodeURIComponent(reviewMatch[1]);
      const snap = await renderSnapshotAt(sim.pos);
      const tk = snap.tickets.find((t) => t.ticket_id === tid);
      if (!tk) return jsonResponse({ detail: "未找到该工单" }, 404);
      if (body.episode_id && body.episode_id !== tk.episode_id) return jsonResponse({ detail: "工单实例已更新，请刷新后再操作" }, 409);
      if (!["PENDING_VERIFY", "IN_GRACE"].includes(tk.status)) return jsonResponse({ detail: "该工单已关闭，不可重复审单" }, 409);
      const dec = String(body.decision || "");
      const note = String(body.note || "").trim();
      if (tk.source === "STUDENT_REPORT" && dec === "FALSE_POSITIVE") return jsonResponse({ detail: "学生反馈工单无需标定视觉误报" }, 400);
      if (dec === "FALSE_POSITIVE" && !note) return jsonResponse({ detail: "误报驳回必须填写驳回原因" }, 400);
      pushOp({ kind: "review", ticketId: tid, ep: tk.episode_id, decision: dec, note, timeIso: snap.timestamp, scopeKind: tk.source === "STUDENT_REPORT" ? "student" : "vision" });
      const newSnap = await renderSnapshotAt(sim.pos);
      const outTk = newSnap.tickets.find((t) => t.ticket_id === tid);
      return jsonResponse({ ticket: outTk, snapshot: newSnap, trust_level: "EXTERNAL" });
    }

    const revokeMatch = path.match(/^\/api\/tickets\/([^/]+)\/revoke$/);
    if (revokeMatch && method === "POST") {
      const tid = decodeURIComponent(revokeMatch[1]);
      const snap = await renderSnapshotAt(sim.pos);
      const tk = snap.tickets.find((t) => t.ticket_id === tid);
      if (!tk) return jsonResponse({ detail: "未找到该工单" }, 404);
      if (!["CONFIRMED", "IGNORED", "FALSE_POSITIVE"].includes(tk.status)) return jsonResponse({ detail: "当前状态不可撤回" }, 400);
      pushOp({ kind: "revoke", ticketId: tid, ep: tk.episode_id, scopeKind: tk.source === "STUDENT_REPORT" ? "student" : "vision" });
      const newSnap = await renderSnapshotAt(sim.pos);
      const outTk = newSnap.tickets.find((t) => t.ticket_id === tid);
      return jsonResponse({ ticket: outTk, snapshot: newSnap, deleted_false_positive_reports: 0 });
    }

    const seatMatch = path.match(/^\/api\/seats\/([^/]+)$/);
    if (seatMatch) {
      const sid = decodeURIComponent(seatMatch[1]).toUpperCase();
      const snap = await renderSnapshotAt(sim.pos);
      const st = snap.seats.find((s) => s.seat_id === sid);
      if (!st) return jsonResponse({ error: `未找到座位 ${sid}` });
      // Build recent history from the current pack frames [max(0,pos-11)..pos]
      const pack = await ensurePack(sim.cur.source, sim.cur.model, sim.cur.th);
      const seatKeys = pack.seatKeys;
      const sIdx = st.seat_id;
      // find index in seatsCompact
      const compact0 = pack.frames[pos][0].find((r) => r[0] === sid);
      const recentHistory = [];
      for (let p = Math.max(0, sim.pos - 23); p <= sim.pos; p++) {
        const crow = pack.frames[p][0].find((r) => r[0] === sid);
        if (!crow) continue;
        const getK = (k) => crow[seatKeys.indexOf(k)];
        const bObj = sim.bookingByFrame.get(p).get(pack.frames[p][0].indexOf(crow));
        const vs = getK("vision_state");
        const uSince = getK("unoccupied_since");
        recentHistory.push({
          frame_index: pack.frames[p][5],
          timestamp: pack.frames[p][6],
          vision_state: vs,
          booking_status: bObj.booking_status,
          anomaly_code: getK("anomaly_code"),
          confidence: getK("vision_confidence"),
          user_hash: bObj.user_hash,
          reservation_token: bObj.reservation_token,
        });
      }
      return jsonResponse({
        as_of: snap.timestamp,
        seat_id: sid,
        profile: st.profile,
        realtime_state: st,
        recent_history: recentHistory,
        tickets: snap.tickets.filter((t) => t.seat_id === sid),
      });
    }

    if (path === "/api/agent/reader/chat/stream" || path === "/api/agent/librarian/chat/stream") {
      const role = path.includes("/reader/") ? "reader" : "librarian";
      return handleAgentChatStream(role, body);
    }

    if (path === "/api/evolution/feedback" && method === "POST") {
      return jsonResponse({
        feedback: {
          feedback_id: `STATIC-${Date.now().toString(36).toUpperCase()}`,
          category: body.category || "BUG",
          attachments: Array.isArray(body.attachments) ? body.attachments : [],
          trust_level: "EXTERNAL",
        },
      });
    }
    if (path === "/api/evolution/reports") {
      const list = await loadStaticReportsList();
      return jsonResponse({ count: list.length, reports: list });
    }
    if (path === "/api/evolution/summary") {
      return jsonResponse({ false_positives: { total: 0, by_status: {} }, feedback: { total: 0, by_status: {} } });
    }
    if (path.startsWith("/api/evolution/false-positives") || path.startsWith("/api/evolution/feedback")) {
      return jsonResponse({ count: 0, reports: [] });
    }
    return jsonResponse({ detail: `静态演示模式下该接口（${path}）不可用` }, 404);
  }

  let staticReportsCache = null;
  async function loadStaticReportsList() {
    if (staticReportsCache) return staticReportsCache;
    try {
      const res = await ORIG_FETCH(`${BASE}/data/reports_index.json`);
      if (res.ok) {
        const d = await res.json();
        staticReportsCache = d.reports || [];
        return staticReportsCache;
      }
    } catch (_) {}
    staticReportsCache = [];
    return staticReportsCache;
  }

  // Intercept window.fetch for API and rewrite root-relative asset URLs to BASE
  window.fetch = function (input, init = {}) {
    let urlStr = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
    if (urlStr.startsWith("blob:") || urlStr.startsWith("data:")) return ORIG_FETCH(input, init);

    // Rewrite root-relative static URLs (e.g. /styles.css, /media/...) to BASE
    if (urlStr.startsWith("/") && !urlStr.startsWith(BASE + "/")) {
      if (urlStr.startsWith("/api/")) {
        const urlObj = new URL(urlStr, window.location.origin);
        return handleApi(urlObj, { ...init, method: init.method || (typeof input !== "string" && input.method) || "GET", body: init.body });
      }
      urlStr = BASE + urlStr;
      const nextInput = typeof input === "string" ? urlStr : new Request(urlStr, input);
      return ORIG_FETCH(nextInput, init);
    }

    const u = new URL(urlStr, window.location.origin);
    if (u.origin === window.location.origin && u.pathname.startsWith("/api/")) {
      return handleApi(u, { ...init, method: init.method || "GET", body: init.body });
    }
    return ORIG_FETCH(input, init);
  };

  // Patch History pushState / replaceState so navigation within the SPA stays under BASE
  function withBasePath(p) {
    if (typeof p !== "string" || !p || !p.startsWith("/")) return p;
    if (p === BASE || p.startsWith(BASE + "/")) return p;
    return BASE + p;
  }
  const origPushState = history.pushState.bind(history);
  const origReplaceState = history.replaceState.bind(history);
  history.pushState = function (state, title, url) {
    return origPushState(state, title, typeof url === "string" ? withBasePath(url) : url);
  };
  history.replaceState = function (state, title, url) {
    return origReplaceState(state, title, typeof url === "string" ? withBasePath(url) : url);
  };

  // Patch anchor links and dynamic route hrefs inside the static subtree
  function rewriteDomLinks(root) {
    root.querySelectorAll('a[href^="/"]').forEach((a) => {
      const href = a.getAttribute("href");
      if (!href.startsWith(BASE + "/")) a.setAttribute("href", withBasePath(href));
    });
  }
  if (document.readyState === "loading") {
    document.addEventListener("DOMContentLoaded", () => {
      rewriteDomLinks(document);
      const observer = new MutationObserver(() => rewriteDomLinks(document));
      observer.observe(document.body, { childList: true, subtree: true });
    });
  } else {
    rewriteDomLinks(document);
  }
})();

/* Home Assistant MCP cards: reference renderer for the shared design system.
 * (ui/card.ts is the MCP Apps bridge that feeds it.)
 * innerHTML below only ever receives the static SVG icon strings in P, numbers, or text passed through esc();
 * every Home Assistant name and value goes in with textContent (txt()).
 *
 *   HACards.render(card, { onAction, maxRows, theme }) -> HTMLElement
 *
 * card is the "card" object the server already returns (kind, title, subtitle,
 * tone, chips, stats, spark, rows, timeline, footer, empty). Nothing in the data
 * contract changes. Interactions are handed back through onAction(type, payload)
 * so the existing MCP Apps bridge (tools/call for toggles, sliders, to-do ticks,
 * undo) keeps doing exactly what it does today:
 *
 *   onAction("toggle", { entity_id, on, row })
 *   onAction("slider", { entity_id, value, row })
 *   onAction("todo",   { list, item, done, row })
 *   onAction("undo",   { write_id, row })
 *   onAction("button", { id, row })          // row.action / row.button
 *
 * Map your existing row fields onto row.toggle / row.slider / row.todo /
 * row.undo if they are named differently.
 */
(function (global) {
  "use strict";

  // ---------- Icons (24px, 1.75 stroke, rounded) ----------
  const P = {
    light: '<path d="M9 18h6M10 21h4"/><path d="M12 3a6 6 0 0 0-3.6 10.8c.6.5 1 1.2 1.1 2V16h5v-.2c.1-.8.5-1.5 1.1-2A6 6 0 0 0 12 3Z"/>',
    switch: '<rect x="2.5" y="7" width="19" height="10" rx="5"/><circle cx="16.5" cy="12" r="2.5"/>',
    plug: '<path d="M9 2v5M15 2v5"/><path d="M6 7h12v4a6 6 0 0 1-12 0V7Z"/><path d="M12 17v5"/>',
    fan: '<circle cx="12" cy="12" r="1.6"/><path d="M12 10.4C11 6 12.5 3 15 3c2 0 3 1.6 2.2 3.5-.8 1.8-3 3-5.2 3.9ZM13.6 12c4.4-1 7.4.5 7.4 3 0 2-1.6 3-3.5 2.2-1.8-.8-3-3-3.9-5.2ZM12 13.6c1 4.4-.5 7.4-3 7.4-2 0-3-1.6-2.2-3.5.8-1.8 3-3 5.2-3.9ZM10.4 12C6 13 3 11.5 3 9c0-2 1.6-3 3.5-2.2 1.8.8 3 3 3.9 5.2Z"/>',
    sensor: '<path d="M14 14.8V5a2 2 0 0 0-4 0v9.8a4 4 0 1 0 4 0Z"/>',
    gauge: '<path d="M12 14l4-4"/><path d="M3.3 17a10 10 0 1 1 17.4 0"/>',
    binary: '<circle cx="12" cy="12" r="8.5"/><circle cx="12" cy="12" r="3" fill="currentColor" stroke="none"/>',
    media: '<rect x="3" y="4" width="18" height="12" rx="2"/><path d="M8 20h8M12 16v4"/>',
    speaker: '<rect x="5" y="2.5" width="14" height="19" rx="2.5"/><circle cx="12" cy="14" r="3.5"/><path d="M12 6.5h.01"/>',
    camera: '<path d="M15 10l5-3v10l-5-3"/><rect x="2.5" y="6" width="12.5" height="12" rx="2"/>',
    lock: '<rect x="4.5" y="10.5" width="15" height="10.5" rx="2"/><path d="M8 10.5V7a4 4 0 0 1 8 0v3.5"/>',
    cover: '<path d="M3 21V8l9-5 9 5v13"/><path d="M7 21v-9h10v9M7 15h10M7 18h10"/>',
    alarm: '<path d="M12 21.5s8-3.5 8-10V5l-8-2.5L4 5v6.5c0 6.5 8 10 8 10Z"/>',
    climate: '<path d="M12 3v18M3 12h18M5.6 5.6l12.8 12.8M18.4 5.6 5.6 18.4"/>',
    person: '<circle cx="12" cy="8" r="4"/><path d="M4 21a8 8 0 0 1 16 0"/>',
    tracker: '<path d="M12 21.5s7-6.2 7-12a7 7 0 0 0-14 0c0 5.8 7 12 7 12Z"/><circle cx="12" cy="9.5" r="2.5"/>',
    scene: '<path d="M12 3l1.8 4.6L18.5 9l-4.7 1.6L12 15l-1.8-4.4L5.5 9l4.7-1.4L12 3Z"/><path d="M19 15l.8 2 2 .8-2 .8L19 21l-.8-2.4-2-.8 2-.8.8-2Z"/>',
    script: '<path d="M8 8l-4 4 4 4M16 8l4 4-4 4M13.5 5l-3 14"/>',
    automation: '<path d="M13 2.5 4.5 13.5H12l-1 8 8.5-11H12l1-8Z"/>',
    button: '<circle cx="12" cy="12" r="8.5"/><circle cx="12" cy="12" r="3.5"/>',
    update: '<circle cx="12" cy="12" r="8.5"/><path d="M12 7.5v8M8.5 12.5 12 16l3.5-3.5"/>',
    calendar: '<rect x="3.5" y="5" width="17" height="15.5" rx="2"/><path d="M3.5 10h17M8 3v4M16 3v4"/>',
    todo: '<rect x="3.5" y="3.5" width="17" height="17" rx="4"/><path d="m8 12 3 3 5-6"/>',
    weather: '<path d="M12 2.5v2M4.6 5.6l1.4 1.4M2.5 12.5h2M19.4 5.6 18 7M15.5 10a4 4 0 0 0-7.2 2.6"/><path d="M7 20.5h10a3.5 3.5 0 0 0 .4-7 5 5 0 0 0-9.6 1.2A3 3 0 0 0 7 20.5Z"/>',
    sun: '<circle cx="12" cy="12" r="4"/><path d="M12 2.5v2M12 19.5v2M2.5 12h2M19.5 12h2M5.3 5.3l1.4 1.4M17.3 17.3l1.4 1.4M5.3 18.7l1.4-1.4M17.3 6.7l1.4-1.4"/>',
    cloud: '<path d="M7 19h10a4 4 0 0 0 .5-8 5.5 5.5 0 0 0-10.6 1.3A3.4 3.4 0 0 0 7 19Z"/>',
    rain: '<path d="M7 15h10a4 4 0 0 0 .5-8 5.5 5.5 0 0 0-10.6 1.3A3.4 3.4 0 0 0 7 15Z"/><path d="M8 18.5l-1 2M12 18.5l-1 2M16 18.5l-1 2"/>',
    snow: '<path d="M7 14h10a4 4 0 0 0 .5-8 5.5 5.5 0 0 0-10.6 1.3A3.4 3.4 0 0 0 7 14Z"/><path d="M8 18h.01M12 20h.01M16 18h.01M10 21.5h.01M14 21.5h.01"/>',
    home: '<path d="M3.5 10.5 12 3.5l8.5 7V20a1 1 0 0 1-1 1h-5v-6h-5v6h-5a1 1 0 0 1-1-1v-9.5Z"/>',
    room: '<path d="M4 21V4.5a1 1 0 0 1 1-1h10a1 1 0 0 1 1 1V21M2.5 21h19M16 9h3a1 1 0 0 1 1 1v11"/><path d="M12.5 12.5h.01"/>',
    alert: '<path d="M12 3.5 2.5 20h19L12 3.5Z"/><path d="M12 10v4.5M12 17.5h.01"/>',
    battery: '<rect x="2.5" y="7" width="16" height="10" rx="2"/><path d="M21.5 10.5v3M6 10.5v3"/>',
    offline: '<path d="M3 3l18 18M8.5 16.4a5 5 0 0 1 7-.1M5 12.9a10 10 0 0 1 4.3-2.6M15 10.4a10 10 0 0 1 4 2.5M2 9.3a15 15 0 0 1 4-2.6M12 20h.01"/>',
    search: '<circle cx="11" cy="11" r="6.5"/><path d="m20.5 20.5-4.8-4.8"/>',
    activity: '<path d="M3 12h4l3-8 4 16 3-8h4"/>',
    list: '<path d="M8 6h13M8 12h13M8 18h13M3.5 6h.01M3.5 12h.01M3.5 18h.01"/>',
    music: '<path d="M9 18V5l11-2v13"/><circle cx="6.5" cy="18" r="2.5"/><circle cx="17.5" cy="16" r="2.5"/>',
    sparkle: '<path d="M12 3l1.8 4.6L18.5 9l-4.7 1.6L12 15l-1.8-4.4L5.5 9l4.7-1.4L12 3Z"/>',
    undo: '<path d="M9 14 4 9l5-5"/><path d="M4 9h10.5a5.5 5.5 0 0 1 0 11H11"/>',
    chevron: '<path d="m6 9 6 6 6-6"/>',
    inbox: '<path d="M3 13.5h5l1.5 2.5h5l1.5-2.5h5"/><path d="M5.5 5h13L21 13.5V19a1 1 0 0 1-1 1H4a1 1 0 0 1-1-1v-5.5L5.5 5Z"/>',
    dot: '<circle cx="12" cy="12" r="3.5" fill="currentColor" stroke="none"/>'
  };
  function icon(name) {
    return '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.75" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">' + (P[name] || P.dot) + "</svg>";
  }

  const DOMAIN_ICON = {
    light: "light", switch: "switch", input_boolean: "switch", fan: "fan",
    sensor: "sensor", number: "gauge", input_number: "gauge", counter: "gauge",
    binary_sensor: "binary", media_player: "media", remote: "media",
    camera: "camera", lock: "lock", cover: "cover", alarm_control_panel: "alarm",
    climate: "climate", water_heater: "climate", humidifier: "climate",
    person: "person", device_tracker: "tracker", zone: "tracker",
    scene: "scene", script: "script", automation: "automation",
    button: "button", input_button: "button", update: "update",
    calendar: "calendar", todo: "todo", weather: "weather",
    select: "list", input_select: "list", timer: "activity",
    stt: "speaker", tts: "speaker", assist_satellite: "speaker", conversation: "sparkle", ai_task: "sparkle"
  };
  const KIND_ICON = {
    entities: "search", search: "search", overview: "home", list: "alert",
    anomalies: "alert", weather: "weather", history: "activity", todo: "todo",
    state: "dot", brief: "home", calendar: "calendar", logbook: "activity",
    automations: "automation", plan: "list", moment: "sparkle", writes: "undo"
  };

  const OFFLINE = /^(unavailable|offline|unknown device)$/i;
  const ENTITY_ID = /^[a-z_]+\.[a-z0-9_]+$/;

  function domainOf(row) {
    const id = row.entity_id || (ENTITY_ID.test(row.sub || "") ? row.sub : "");
    return id ? id.split(".")[0] : "";
  }

  function rowIcon(row, cardKind) {
    if (row.icon && P[row.icon]) return row.icon;
    const d = domainOf(row);
    if (cardKind === "weather") return weatherIcon(row.chip || row.sub || "");
    if (/battery/i.test(row.label || "") || /battery/.test(row.entity_id || "")) return "battery";
    if (d && DOMAIN_ICON[d]) return DOMAIN_ICON[d];
    if (cardKind === "overview" && !row.tone) return "room";
    if (row.tone === "warn" || row.tone === "bad") return /offline/i.test(row.label || "") ? "offline" : "alert";
    if (row.tone === "info") return /offline/i.test(row.label || "") ? "offline" : "dot";
    return "dot";
  }

  function weatherIcon(text) {
    const t = String(text).toLowerCase();
    if (/snow|sleet|hail/.test(t)) return "snow";
    if (/rain|pour|shower|storm|lightning/.test(t)) return "rain";
    if (/cloud|fog|overcast/.test(t)) return /partly/.test(t) ? "weather" : "cloud";
    if (/sun|clear/.test(t)) return "sun";
    return "weather";
  }

  // One state word for a row: drives icon tint, chip colour and switch colour.
  function rowState(row, cardKind) {
    const chip = String(row.chip || "").toLowerCase();
    const value = String(row.value || "").toLowerCase();
    if (row.tone === "bad") return "bad";
    if (OFFLINE.test(chip) || OFFLINE.test(value)) return "offline";
    if (row.tone === "warn") return "warn";
    if (row.tone === "ok") return "ok";
    if (row.tone === "info") return "info";
    if (row.on) return domainOf(row) === "light" || (cardKind === "overview" && /light/.test(value)) ? "glow" : "on";
    if (/^(on|playing|home|open|heating|cooling|occupied|active)$/.test(chip)) return "on";
    return "off";
  }

  function el(tag, cls, html) {
    const n = document.createElement(tag);
    if (cls) n.className = cls;
    if (html != null) n.innerHTML = html;
    return n;
  }
  function txt(tag, cls, text) {
    const n = document.createElement(tag);
    if (cls) n.className = cls;
    n.textContent = text == null ? "" : String(text);
    return n;
  }
  function pct(v) { return Math.max(0, Math.min(100, Number(v) || 0)); }

  // Chip text worth showing: hide it when it only repeats the value.
  function chipText(row) {
    const c = row.chip == null ? "" : String(row.chip);
    if (!c) return "";
    if (row.value != null && String(row.value).trim().toLowerCase() === c.trim().toLowerCase() && !OFFLINE.test(c)) return "";
    return c;
  }
  // Presentation only: 55.76°F -> 56°F, 69.782 -> 69.8. The data is untouched.
  function tidy(s) {
    return String(s)
      .replace(/(-?\d+\.\d+)\s?°([FC])?/g, function (m, n, u) { return Math.round(Number(n)) + "°" + (u || ""); })
      .replace(/(-?\d+\.\d{2,})/g, function (m) { return String(Math.round(Number(m) * 10) / 10); });
  }
  function valueText(row) {
    const v = row.value == null ? "" : String(row.value);
    if (!v) return "";
    if (/^(unknown|none)$/i.test(v) && row.chip && String(row.chip).toLowerCase() !== v.toLowerCase()) return "";
    if (OFFLINE.test(v) && row.chip) return "";               // chip already says Offline
    if (row.chip && String(row.chip).toLowerCase() === v.toLowerCase()) return v; // keep it as the value
    // Long media summaries ("idle src Music Assistant Queue vol 20%") read badly on the right: the chip and bar carry them.
    if (v.length > 22 && row.chip) return "";
    return v;
  }

  // ---------- Pieces ----------
  function head(card) {
    const h = el("div", "ha-head");
    h.appendChild(el("div", "ha-head-icon", icon(card.icon || KIND_ICON[card.kind] || "dot")));
    const t = el("div", "ha-head-text");
    t.appendChild(txt("h3", "ha-title", card.title || "Home Assistant"));
    if (card.subtitle) t.appendChild(txt("div", "ha-subtitle", prettyRange(card.subtitle)));
    h.appendChild(t);
    const right = el("div", "ha-head-right");
    if (card.undo) right.appendChild(undoButton(card.undo, null, card._onAction));
    h.appendChild(right);
    return h;
  }

  // "2026-12-05T20:19Z → 2026-12-07T20:19Z" -> "Dec 5, 3:19 PM → Dec 7, 3:19 PM"
  function prettyRange(s) {
    return String(s).replace(/\b(\d{4}-\d{2}-\d{2}T\d{2}:\d{2}(?::\d{2}(?:\.\d+)?)?Z)\b/g, function (m) {
      const d = new Date(m);
      if (isNaN(d)) return m;
      return d.toLocaleString(undefined, { month: "short", day: "numeric", hour: "numeric", minute: "2-digit" });
    });
  }

  function chips(card) {
    const wrap = el("div", "ha-chips");
    card.chips.forEach(function (c) { wrap.appendChild(txt("span", "ha-fact", tidy(c))); });
    return wrap;
  }

  function stats(card) {
    const g = el("div", "ha-stats");
    card.stats.forEach(function (s) {
      const t = el("div", "ha-stat");
      if (s.tone) t.dataset.tone = s.tone;
      t.appendChild(txt("div", "ha-stat-label", s.label));
      t.appendChild(txt("div", "ha-stat-value", s.value));
      if (s.sub) t.appendChild(txt("div", "ha-stat-sub", s.sub));
      g.appendChild(t);
    });
    return g;
  }

  let sparkSeq = 0;
  function spark(series) {
    const pts = (series.points || []).map(function (p) { return [new Date(p[0]).getTime(), Number(p[1])]; })
      .filter(function (p) { return isFinite(p[0]) && isFinite(p[1]); });
    const box = el("div", "ha-spark");
    if (pts.length < 2) return box;
    const W = 600, H = 76, padY = 6;
    const x0 = pts[0][0], x1 = pts[pts.length - 1][0];
    let lo = series.min != null ? Number(series.min) : Math.min.apply(null, pts.map(function (p) { return p[1]; }));
    let hi = series.max != null ? Number(series.max) : Math.max.apply(null, pts.map(function (p) { return p[1]; }));
    if (hi === lo) { hi += 1; lo -= 1; }
    const X = function (t) { return ((t - x0) / Math.max(1, x1 - x0)) * W; };
    const Y = function (v) { return padY + (1 - (v - lo) / (hi - lo)) * (H - padY * 2); };
    // Step line for sparse sensor data keeps it honest: values hold until they change.
    let d = "M" + X(pts[0][0]).toFixed(1) + " " + Y(pts[0][1]).toFixed(1);
    for (let i = 1; i < pts.length; i++) {
      d += " H" + X(pts[i][0]).toFixed(1) + " V" + Y(pts[i][1]).toFixed(1);
    }
    const area = d + " H" + W + " V" + H + " H0 Z";
    const id = "ha-spark-fill-" + (++sparkSeq);
    const last = pts[pts.length - 1];
    const unit = series.unit ? " " + series.unit : "";

    const top = el("div", "ha-spark-head");
    top.appendChild(txt("div", "ha-spark-label", series.label || ""));
    top.appendChild(txt("div", "ha-spark-now", fmtNum(last[1]) + unit));
    box.appendChild(top);
    box.insertAdjacentHTML("beforeend",
      '<svg viewBox="0 0 ' + W + " " + H + '" preserveAspectRatio="none" role="img" aria-label="' + esc(series.label || "history") + '">' +
      '<defs><linearGradient id="' + id + '" x1="0" x2="0" y1="0" y2="1"><stop offset="0" class="area-stop-a"/><stop offset="1" class="area-stop-b"/></linearGradient></defs>' +
      '<path class="area" d="' + area + '" style="fill:url(#' + id + ')"/>' +
      '<path class="line" d="' + d + '"/>' +
      "</svg>");
    const axis = el("div", "ha-spark-axis");
    axis.appendChild(txt("span", "", shortTime(x0)));
    axis.appendChild(txt("span", "", "low " + fmtNum(lo) + unit + "  ·  high " + fmtNum(hi) + unit));
    axis.appendChild(txt("span", "", shortTime(x1)));
    box.appendChild(axis);
    return box;
  }
  function fmtNum(n) { return Math.abs(n) >= 100 || Number.isInteger(n) ? String(Math.round(n)) : n.toFixed(1); }
  function shortTime(t) { return new Date(t).toLocaleString(undefined, { weekday: "short", hour: "numeric" }); }
  function esc(s) { return String(s).replace(/[&<>"]/g, function (c) { return { "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;" }[c]; }); }

  function undoButton(undo, row, onAction) {
    const b = el("button", "ha-btn");
    b.type = "button";
    b.innerHTML = '<span style="display:inline-flex;align-items:center;gap:6px">' + icon("undo").replace("<svg", '<svg style="width:13px;height:13px"') + "Undo</span>";
    b.addEventListener("click", function () {
      onAction && onAction("undo", { write_id: undo.write_id || undo.id || undo, row: row });
    });
    return b;
  }

  function rowEl(row, card, onAction) {
    const li = el("li", "ha-row");
    const state = rowState(row, card.kind);
    li.dataset.state = state;
    if (row.entity_id) li.dataset.entity = row.entity_id;
    if (card.kind === "list" || card.kind === "anomalies") li.dataset.wrap = "";

    // Leading: icon, or a checkbox for to-do rows
    if (row.todo) {
      li.dataset.kind = "todo";
      if (row.todo.done) li.dataset.done = "";
      const cb = document.createElement("input");
      cb.type = "checkbox"; cb.className = "ha-check";
      cb.checked = !!row.todo.done;
      cb.setAttribute("aria-label", "Done: " + (row.label || ""));
      cb.addEventListener("change", function () {
        if (cb.checked) li.dataset.done = ""; else delete li.dataset.done;
        onAction && onAction("todo", { list: row.todo.list, item: row.todo.item, done: cb.checked, row: row });
      });
      li.appendChild(cb);
    } else {
      li.appendChild(el("div", "ha-icon", icon(rowIcon(row, card.kind))));
    }

    // Middle: label, sub, bar or slider
    const mid = el("div", "ha-text");
    mid.appendChild(txt("div", "ha-label", row.label));
    if (row.sub) {
      const isId = ENTITY_ID.test(row.sub);
      const s = txt("div", "ha-sub" + (isId ? " is-id" : ""), isId ? row.sub : tidy(row.sub));
      if (isId) s.title = row.sub;
      mid.appendChild(s);
    }
    if (row.slider) {
      const r = document.createElement("input");
      r.type = "range"; r.className = "ha-range";
      r.min = row.slider.min != null ? row.slider.min : 0;
      r.max = row.slider.max != null ? row.slider.max : 100;
      r.step = row.slider.step != null ? row.slider.step : 1;
      r.value = row.slider.value != null ? row.slider.value : (row.bar ? row.bar.pct : 0);
      r.setAttribute("aria-label", row.label || "level");
      r.addEventListener("change", function () {
        onAction && onAction("slider", { entity_id: row.entity_id, value: Number(r.value), row: row });
      });
      mid.appendChild(r);
    } else if (row.bar && row.bar.pct != null && state !== "offline") {
      const b = el("div", "ha-bar");
      if (row.bar.kind) b.dataset.kind = row.bar.kind;
      const i = document.createElement("i");
      i.style.width = pct(row.bar.pct) + "%";
      b.appendChild(i);
      mid.appendChild(b);
    }
    li.appendChild(mid);

    // Trailing: value, chip, switch, undo, button
    const trail = el("div", "ha-trail");
    const v = valueText(row);
    const isSev = /^(high|medium|low)$/i.test(String(row.value || ""));
    if (isSev) {
      const sev = txt("span", "ha-chip", String(row.value).toLowerCase());
      sev.dataset.sev = String(row.value).toLowerCase();
      trail.appendChild(sev);
    } else {
      if (v) {
        const vEl = txt("span", "ha-value", tidy(v));
        if (/^(unknown|none)$/i.test(v)) vEl.style.color = "var(--ha-faint)";
        trail.appendChild(vEl);
      }
      const c = chipText(row);
      if (c) {
        const chip = txt("span", "ha-chip", OFFLINE.test(c) ? "Offline" : c);
        chip.dataset.state = state === "off" && !OFFLINE.test(c) ? "off" : state;
        trail.appendChild(chip);
      }
    }
    if (row.toggle != null && row.entity_id) {
      const sw = document.createElement("input");
      sw.type = "checkbox"; sw.className = "ha-switch"; sw.setAttribute("role", "switch");
      sw.checked = !!(typeof row.toggle === "object" ? row.toggle.on : row.on);
      sw.disabled = state === "offline";
      sw.setAttribute("aria-label", (row.label || "") + " power");
      sw.addEventListener("change", function () {
        li.dataset.state = sw.checked ? (domainOf(row) === "light" ? "glow" : "on") : "off";
        onAction && onAction("toggle", { entity_id: row.entity_id, on: sw.checked, row: row });
      });
      trail.appendChild(sw);
    }
    if (row.undo) trail.appendChild(undoButton(row.undo, row, onAction));
    if (row.button || row.action) {
      const a = row.button || row.action;
      const b = txt("button", "ha-btn", a.label || "Run");
      b.type = "button";
      b.addEventListener("click", function () { onAction && onAction("button", { id: a.id || a, row: row }); });
      trail.appendChild(b);
    }
    if (trail.childNodes.length) li.appendChild(trail);
    return li;
  }

  function rowsBlock(card, onAction, maxRows) {
    const frag = document.createDocumentFragment();
    const ul = el("ul", "ha-list");
    let lastGroup = null;
    const rowEls = [];
    card.rows.forEach(function (row) {
      if (row.group && row.group !== lastGroup) {
        lastGroup = row.group;
        const g = txt("li", "ha-group", row.group);
        g.setAttribute("role", "presentation");
        ul.appendChild(g);
      }
      const r = rowEl(row, card, onAction);
      rowEls.push(r);
      ul.appendChild(r);
    });
    frag.appendChild(ul);

    const extra = rowEls.length - maxRows;
    if (extra > 1) {   // never hide a single row behind a button
      ul.classList.add("ha-collapsed");
      rowEls.slice(maxRows).forEach(function (r) { r.classList.add("ha-hidden"); });
      rowEls[maxRows - 1].classList.add("is-last-visible");
      const more = el("button", "ha-more");
      more.type = "button";
      more.setAttribute("aria-expanded", "false");
      const label = function (open) { return (open ? "Show less" : "Show " + extra + " more") + icon("chevron"); };
      more.innerHTML = label(false);
      more.addEventListener("click", function () {
        const open = more.getAttribute("aria-expanded") !== "true";
        more.setAttribute("aria-expanded", String(open));
        ul.classList.toggle("ha-collapsed", !open);
        rowEls.slice(maxRows).forEach(function (r) { r.classList.toggle("ha-hidden", !open); });
        more.innerHTML = label(open);
      });
      frag.appendChild(more);
    }
    return frag;
  }

  function timeline(card) {
    const ul = el("ul", "ha-timeline");
    card.timeline.forEach(function (t) {
      const li = el("li", "ha-tl");
      const when = t.time || t.at || t.when;
      const d = when ? new Date(when) : null;
      li.appendChild(txt("div", "ha-tl-time", d && !isNaN(d) ? d.toLocaleTimeString(undefined, { hour: "numeric", minute: "2-digit" }) : (when || "")));
      li.appendChild(el("div", "ha-tl-dot"));
      const body = el("div", "");
      body.appendChild(txt("div", "ha-tl-text", t.label || t.text || t.state || ""));
      if (t.sub) body.appendChild(txt("div", "ha-tl-sub", t.sub));
      li.appendChild(body);
      ul.appendChild(li);
    });
    return ul;
  }

  function footer(card) {
    const f = el("div", "ha-foot");
    // Tool names in the footer ("ha_anomalies for the full list") read as code.
    const html = esc(card.footer).replace(/\b(ha_[a-z_]+)\b/g, "<code>$1</code>");
    f.appendChild(el("span", "", html));
    return f;
  }

  // ---------- Public ----------
  function render(card, opts) {
    opts = opts || {};
    card = card || {};
    const onAction = opts.onAction;
    card._onAction = onAction;
    const root = el("div", "ha-root");
    if (opts.theme) root.dataset.theme = opts.theme;
    const c = el("section", "ha-card");
    c.dataset.kind = card.kind || "card";
    if (card.tone) c.dataset.tone = card.tone;
    c.appendChild(head(card));
    if (card.chips && card.chips.length) c.appendChild(chips(card));
    if (card.stats && card.stats.length) c.appendChild(stats(card));
    (card.spark || []).forEach(function (s) { c.appendChild(spark(s)); });

    const hasRows = card.rows && card.rows.length;
    const hasTl = card.timeline && card.timeline.length;
    if (hasRows) c.appendChild(rowsBlock(card, onAction, opts.maxRows || 5));
    if (hasTl) c.appendChild(timeline(card));
    if (!hasRows && !hasTl && !(card.spark && card.spark.length) && !(card.stats && card.stats.length)) {
      c.appendChild(el("div", "ha-empty", icon("inbox") + esc(card.empty || "Nothing to show.")));
    }
    if (card.footer) c.appendChild(footer(card));
    delete card._onAction;
    root.appendChild(c);
    return root;
  }

  // Follow the host theme. Call with the host context the bridge receives.
  function applyHostContext(ctx) {
    if (!ctx) return;
    const docEl = document.documentElement;
    if (ctx.theme) docEl.dataset.theme = ctx.theme;
    const vars = ctx.styles && ctx.styles.variables;
    if (vars) Object.keys(vars).forEach(function (k) { if (vars[k] != null) docEl.style.setProperty(k, vars[k]); });
    const fonts = ctx.styles && ctx.styles.css && ctx.styles.css.fonts;
    if (fonts && !document.getElementById("ha-host-fonts")) {
      const s = document.createElement("style"); s.id = "ha-host-fonts"; s.textContent = fonts; document.head.appendChild(s);
    }
  }

  global.HACards = { render: render, applyHostContext: applyHostContext, icon: icon };
})(typeof window !== "undefined" ? window : globalThis);

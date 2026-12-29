import {
  CORE_VERSION,
  CUT_TYPE_LABELS,
  FUEL_PRESETS,
  P_ATM_STD_PA,
  SPECIES_LABELS,
  buildPlannedCurve,
  cToK,
  calculateDryingEconomics,
  calculateShrinkage,
  calculateStagedBatch,
  calibrateKilnFactor,
  dryingGradient,
  emcHailwoodHorrobin,
  evaluateDryingStep,
  evaluateGradientStatus,
  evaluatePilotMetrics,
  findStepForMc,
  kToC,
  listActiveSchedules,
  parseFallbackProbeList,
  parseStrictDecimal,
  psychrometricState,
  recomputeRunJumpWarnings,
  selectActiveSchedule,
  summarizeProbes,
} from "./core/index.js";

import {
  DB_SCHEMA_VERSION,
  deleteItem,
  ensureSeedProfiles,
  exportUserDatabase,
  getAllStore,
  importUserDatabaseMerge,
  loadSettings,
  makeUuid,
  putItem,
  sanitizeSettings,
  saveSetting,
  setDbEventHandler,
  validateAndNormalizeSchedule,
  DEFAULT_PROFILES,
  isBuiltinProfile,
  restoreDefaultProfiles,
} from "./db.js";

// Оригинальный пиксельный SVG 16x16 кота-"блеп" (нарисован с нуля по сетке)
const BLEP_CAT_SVG =
  '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 16 16" width="20" height="20" style="vertical-align:-4px;margin-left:5px;shape-rendering:crispEdges" aria-hidden="true">' +
  '<rect x="2" y="1" width="2" height="3" fill="#6F675E"/>' +
  '<rect x="12" y="1" width="2" height="3" fill="#6F675E"/>' +
  '<rect x="3" y="2" width="1" height="2" fill="#D99BA0"/>' +
  '<rect x="12" y="2" width="1" height="2" fill="#D99BA0"/>' +
  '<rect x="2" y="4" width="12" height="9" fill="#8C8277"/>' +
  '<rect x="1" y="5" width="14" height="7" fill="#8C8277"/>' +
  '<rect x="3" y="4" width="2" height="2" fill="#5E564E"/>' +
  '<rect x="7" y="4" width="2" height="2" fill="#5E564E"/>' +
  '<rect x="11" y="4" width="2" height="2" fill="#5E564E"/>' +
  '<rect x="4" y="8" width="8" height="5" fill="#E9E2D8"/>' +
  '<rect x="4" y="6" width="3" height="3" fill="#FFFFFF"/>' +
  '<rect x="9" y="6" width="3" height="3" fill="#FFFFFF"/>' +
  '<rect x="5" y="7" width="2" height="2" fill="#1E232A"/>' +
  '<rect x="9" y="7" width="2" height="2" fill="#1E232A"/>' +
  '<rect x="5" y="7" width="1" height="1" fill="#FFFFFF"/>' +
  '<rect x="10" y="7" width="1" height="1" fill="#FFFFFF"/>' +
  '<rect x="7" y="9" width="2" height="1" fill="#C97B84"/>' +
  '<rect x="6" y="10" width="4" height="1" fill="#4A433C"/>' +
  '<rect x="7" y="11" width="2" height="3" fill="#E36C80"/>' +
  '<rect x="7" y="13" width="2" height="1" fill="#C75267"/>' +
  '</svg>';

const EASTER_QUOTES = [
  "Выше 30% (FSP) влагомеру не верь — верь весам и сушильному шкафу.",
  "Лишние градусы на ранних ступенях дают трещины, которые видны только на выгрузке.",
  "Таблица даёт старт, реальный цех даёт k_кам.",
  "Модель считает пар и диффузию, но отвечает всегда технолог.",
];

const VIEW_TITLES = {
  cycle: "Цикл сушки",
  journal: "Журнал партий",
  schedules: "Режимы и психрометрия",
  shrinkage: "Усушка и припуски",
  settings: "Настройки и система",
};

const state = {
  basePack: null,
  packSha256: "—",
  settings: null,
  profiles: [],
  runs: [],
  customSchedules: [],
  selectedRunUuid: null,
  lastCycleResult: null,
  lastCycleInputs: null,
  lastError: "",
  shMode: "allowance_for_target",
  csSteps: [
    { step_order: 1, mc_from_pct: 60, mc_to_pct: 30, td_c: 62, tw_c: 57, v: 2.0 },
    { step_order: 2, mc_from_pct: 30, mc_to_pct: 20, td_c: 68, tw_c: 58, v: 2.0 },
    { step_order: 3, mc_from_pct: 20, mc_to_pct: 8,  td_c: 76, tw_c: 56, v: 1.8 },
  ],
  easterClicks: 0,
  easterTimer: null,
  quoteIdx: 0,
};

const $ = (id) => document.getElementById(id);
const fmt = (n, d = 1) => Number(n).toLocaleString("ru-RU", { minimumFractionDigits: d, maximumFractionDigits: d });
const esc = (s) => String(s || "").replace(/[&<>"']/g, (m) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[m]));

function showToast(msg) {
  const el = $("toast");
  if (!el) return;
  el.textContent = msg;
  el.classList.add("show");
  clearTimeout(showToast._t);
  showToast._t = setTimeout(() => el.classList.remove("show"), 2600);
}

function setErr(id, msg) {
  const el = $(id);
  if (!el) return;
  if (msg) {
    state.lastError = msg;
    el.textContent = msg;
    el.classList.add("show");
  } else {
    el.textContent = "";
    el.classList.remove("show");
  }
}

function allSchedules() {
  const base = state.basePack ? (state.basePack.schedules || []) : [];
  return base.concat(state.customSchedules || []);
}

function resolveTheme(mode) {
  if (mode === "dark" || mode === "light") return mode;
  return (window.matchMedia && window.matchMedia("(prefers-color-scheme: dark)").matches) ? "dark" : "light";
}

function applyTheme(theme) {
  const mode = (theme === "dark" || theme === "light") ? theme : "auto";
  const eff = resolveTheme(mode);
  document.documentElement.setAttribute("data-theme", eff);
  const seg = $("set_theme_seg");
  if (seg) {
    seg.querySelectorAll("button").forEach((b) => b.classList.toggle("active", b.dataset.theme === mode));
  }
}

function switchView(viewName) {
  document.querySelectorAll(".view").forEach((el) => el.classList.remove("active"));
  const target = $("view_" + viewName);
  if (target) target.classList.add("active");
  document.querySelectorAll("[data-view]").forEach((btn) => {
    const isAct = btn.dataset.view === viewName;
    btn.classList.toggle("active", isAct);
    if (isAct) btn.setAttribute("aria-current", "page");
    else btn.removeAttribute("aria-current");
  });
  const titleEl = $("topbar_title");
  if (titleEl) titleEl.textContent = VIEW_TITLES[viewName] || "Xylokiln";
  const printBtn = $("btn_print");
  if (printBtn) printBtn.hidden = (viewName === "settings");
  const ws = document.querySelector(".workspace");
  if (ws) ws.scrollTop = 0;
}

function populateSpeciesSelects() {
  const avail = new Set(allSchedules().map((s) => s.species_group));
  const allKeys = Object.keys(SPECIES_LABELS);
  const schedKeys = allKeys.filter((k) => avail.has(k));
  const useSched = schedKeys.length ? schedKeys : allKeys;

  const fill = (id, keys) => {
    const sel = $(id);
    if (!sel) return;
    const prev = sel.value;
    sel.innerHTML = keys.map((k) => `<option value="${k}">${SPECIES_LABELS[k]}</option>`).join("");
    if (keys.includes(prev)) sel.value = prev;
  };
  fill("cy_species", useSched);
  fill("sc_sp", useSched);
  fill("ps_sp", allKeys);
  fill("cs_sp", allKeys);
  fill("sh_sp", allKeys);
}

function populateFuelSelect() {
  const sel = $("cy_fuel");
  if (!sel) return;
  sel.innerHTML = Object.values(FUEL_PRESETS)
    .map((f) => `<option value="${f.code}">${f.label} (${f.unit})</option>`)
    .join("");
  if (state.settings && FUEL_PRESETS[state.settings.fuel_type]) {
    sel.value = state.settings.fuel_type;
  }
}

function readPref(key, fallback = "") {
  try {
    if (!window.localStorage) return fallback;
    const cur = localStorage.getItem(`xylokiln_${key}`);
    if (cur !== null) return cur;
    const legacy = localStorage.getItem(`woodcalc_${key}`);
    return legacy !== null ? legacy : fallback;
  } catch (_) {
    return fallback;
  }
}

function writePref(key, value) {
  try {
    if (window.localStorage) localStorage.setItem(`xylokiln_${key}`, String(value));
  } catch (_) {}
}

function getProfileSortMode() {
  return readPref("prof_sort", "builtin") || "builtin";
}

function getSortedProfiles() {
  const mode = getProfileSortMode();
  return state.profiles.slice().sort((a, b) => {
    const pa = a.pinned ? 0 : 1;
    const pb = b.pinned ? 0 : 1;
    if (pa !== pb) return pa - pb;

    if (mode === "name") {
      return String(a.name || "").localeCompare(String(b.name || ""), "ru");
    }
    if (mode === "volume_desc") {
      const diff = (Number(b.chamber_volume_m3) || 0) - (Number(a.chamber_volume_m3) || 0);
      if (diff !== 0) return diff;
    } else if (mode === "volume_asc") {
      const diff = (Number(a.chamber_volume_m3) || 0) - (Number(b.chamber_volume_m3) || 0);
      if (diff !== 0) return diff;
    } else if (mode === "k_desc") {
      const diff = (Number(b.calibration_k) || 1) - (Number(a.calibration_k) || 1);
      if (Math.abs(diff) > 1e-6) return diff;
    } else {
      const ba = isBuiltinProfile(a.profile_uuid) ? 0 : 1;
      const bb = isBuiltinProfile(b.profile_uuid) ? 0 : 1;
      if (ba !== bb) return ba - bb;
    }
    return String(a.name || "").localeCompare(String(b.name || ""), "ru");
  });
}

function populateProfilesSelect() {
  const sel = $("cy_profile");
  if (!sel) return;
  const prev = sel.value;
  const sorted = getSortedProfiles();
  sel.innerHTML =
    '<option value="">Без профиля камеры (базовый расчёт)</option>' +
    sorted
      .map((p) => {
        const star = p.pinned ? "★ " : "";
        return `<option value="${esc(p.profile_uuid)}">${star}${esc(p.name)} · ${p.chamber_volume_m3} м³ · k=${Number(p.calibration_k).toFixed(2)}</option>`;
      })
      .join("");
  if (prev && sorted.some((p) => p.profile_uuid === prev)) {
    sel.value = prev;
  } else if (sorted.length && !prev) {
    sel.value = sorted[0].profile_uuid;
  }
}

function getSelectedProfile() {
  const uuid = $("cy_profile") ? $("cy_profile").value : "";
  return state.profiles.find((p) => p.profile_uuid === uuid) || null;
}

function refreshCycleScheduleOptions() {
  const sp = $("cy_species").value;
  const thM = Number($("cy_thick").value) / 1000.0;
  const sel = $("cy_sched");
  const prev = sel.value;
  const list = listActiveSchedules(allSchedules(), sp, thM, null);
  sel.innerHTML =
    `<option value="">Автовыбор (${list.length ? list[0].code : "нет"})</option>` +
    list.map((s) => {
      const tag = s.verified ? "" : " [польз.]";
      return `<option value="${esc(s.code)}">${esc(s.code)} — ${esc(s.name)}${tag}</option>`;
    }).join("");
  if (prev && list.some((s) => s.code === prev)) sel.value = prev;
}

function renderDryingSvg(plannedCurve, measurements = []) {
  if (!plannedCurve || !plannedCurve.length) return "";
  const W = 680, H = 220, pL = 44, pR = 24, pT = 18, pB = 30;
  let rawMaxT = plannedCurve[plannedCurve.length - 1].t_h || 10;
  let rawMaxW = 0;
  for (let i = 0; i < plannedCurve.length; i += 1) {
    if (plannedCurve[i].t_h > rawMaxT) rawMaxT = plannedCurve[i].t_h;
    if (plannedCurve[i].mc_pct > rawMaxW) rawMaxW = plannedCurve[i].mc_pct;
  }
  for (let i = 0; i < measurements.length; i += 1) {
    if (measurements[i].elapsed_h > rawMaxT) rawMaxT = measurements[i].elapsed_h;
    const mw = measurements[i].max_mc_pct || measurements[i].measured_mc_pct || 0;
    if (mw > rawMaxW) rawMaxW = mw;
  }
  if (rawMaxW <= 0) rawMaxW = 50;

  const stepW = rawMaxW <= 30 ? 5 : rawMaxW <= 70 ? 10 : rawMaxW <= 140 ? 20 : 25;
  const maxW = Math.max(stepW * 2, Math.ceil((rawMaxW + 2) / stepW) * stepW);

  const stepT = rawMaxT <= 24 ? 6 : rawMaxT <= 60 ? 12 : rawMaxT <= 192 ? 24 : rawMaxT <= 384 ? 48 : rawMaxT <= 720 ? 72 : 120;
  const maxT = Math.max(stepT, Math.ceil(rawMaxT / stepT) * stepT);

  const sx = (t) => pL + (t / maxT) * (W - pL - pR);
  const sy = (w) => pT + (1 - w / maxW) * (H - pT - pB);

  let grid = "";
  for (let wVal = 0; wVal <= maxW; wVal += stepW) {
    const y = sy(wVal);
    grid += `<line x1="${pL}" y1="${y.toFixed(1)}" x2="${W - pR}" y2="${y.toFixed(1)}" stroke="var(--border)" stroke-dasharray="3,3"/>`;
    grid += `<text x="${pL - 6}" y="${(y + 4).toFixed(1)}" text-anchor="end" font-size="10.5" fill="var(--muted)">${wVal}%</text>`;
  }
  for (let tVal = 0; tVal <= maxT; tVal += stepT) {
    const x = sx(tVal);
    grid += `<line x1="${x.toFixed(1)}" y1="${pT}" x2="${x.toFixed(1)}" y2="${H - pB}" stroke="var(--border)" stroke-dasharray="3,3"/>`;
    grid += `<text x="${x.toFixed(1)}" y="${H - 10}" text-anchor="middle" font-size="10.5" fill="var(--muted)">${tVal} ч</text>`;
  }

  const pts = plannedCurve.map((p) => `${sx(p.t_h).toFixed(1)},${sy(p.mc_pct).toFixed(1)}`).join(" ");
  let stageDots = "";
  for (let i = 0; i < plannedCurve.length; i += 1) {
    const p = plannedCurve[i];
    stageDots += `<circle cx="${sx(p.t_h).toFixed(1)}" cy="${sy(p.mc_pct).toFixed(1)}" r="3" fill="var(--accent)"/>`;
  }

  let factSvg = "";
  if (measurements.length) {
    const sorted = measurements.slice().sort((a, b) => a.elapsed_h - b.elapsed_h);
    const fPts = sorted.map((m) => `${sx(m.elapsed_h).toFixed(1)},${sy(m.measured_mc_pct).toFixed(1)}`).join(" ");
    factSvg += `<polyline fill="none" stroke="var(--ok)" stroke-width="2.2" points="${fPts}"/>`;
    for (let i = 0; i < sorted.length; i += 1) {
      const m = sorted[i];
      const cx = sx(m.elapsed_h);
      const cy = sy(m.measured_mc_pct);
      if (m.min_mc_pct !== undefined && m.max_mc_pct !== undefined && m.max_mc_pct > m.min_mc_pct) {
        factSvg += `<line x1="${cx.toFixed(1)}" y1="${sy(m.max_mc_pct).toFixed(1)}" x2="${cx.toFixed(1)}" y2="${sy(m.min_mc_pct).toFixed(1)}" stroke="var(--ok)" stroke-width="1.5" opacity="0.65"/>`;
      }
      factSvg += `<circle cx="${cx.toFixed(1)}" cy="${cy.toFixed(1)}" r="4.2" fill="var(--ok)" stroke="var(--surface)" stroke-width="1.5"/>`;
    }
  }

  return `<svg class="chart-svg" viewBox="0 0 ${W} ${H}" role="img" aria-label="График сушки W(t)">
    ${grid}
    <polyline fill="none" stroke="var(--accent)" stroke-width="2.5" points="${pts}"/>
    ${stageDots}
    ${factSvg}
    <text x="${W - pR}" y="${pT + 10}" text-anchor="end" font-size="11" fill="var(--accent)">— План</text>
    ${measurements.length ? `<text x="${W - pR - 58}" y="${pT + 10}" text-anchor="end" font-size="11" fill="var(--ok)">● Факт (S1–S8)</text>` : ""}
  </svg>`;
}

// ======================================================
// SCREEN 1: ЦИКЛ СУШКИ
// ======================================================
function calcCycle() {
  setErr("cy_err", "");
  const prof = getSelectedProfile();
  $("cy_profile_k_pill").textContent = `k = ${(prof ? prof.calibration_k : 1.0).toFixed(2)}`;
  const curr = state.settings.currency || "BYN";
  $("cy_curr_lbl").textContent = curr;

  const inputs = {
    species: $("cy_species").value,
    volume_m3: Number($("cy_vol").value),
    thickness_m: Number($("cy_thick").value) / 1000.0,
    mc_start_ratio: Number($("cy_w0").value) / 100.0,
    mc_end_ratio: Number($("cy_w1").value) / 100.0,
    init_temp_k: cToK(Number($("cy_tinit").value)),
    ambient_temp_k: cToK(Number($("cy_tamb").value)),
    ambient_rh_ratio: Number($("cy_rhamb").value) / 100.0,
    schedule_code: $("cy_sched").value || null,
    include_conditioning: $("cy_cond").checked,
    kiln_profile: prof,
  };

  try {
    const res = calculateStagedBatch(allSchedules(), inputs);
    const econ = calculateDryingEconomics({
      total_heat_j: res.total_heat_j,
      volume_m3: inputs.volume_m3,
      duration_s: res.total_duration_s,
      fuel_type: $("cy_fuel").value,
      fuel_price_per_unit: Number($("cy_fuel_price").value) || 0,
      boiler_efficiency: (Number($("cy_boiler_eff").value) || 78) / 100.0,
      fan_power_w: prof ? prof.fan_power_w : 6000.0,
      electricity_price_per_kwh: Number($("cy_elec_price").value) || 0,
      water_evaporated_kg: res.water_to_evaporate_kg,
    });
    const fanKwh = prof && res.fan_energy_kwh > 0 ? res.fan_energy_kwh : econ.fan_energy_kwh;
    const fanCost = fanKwh * (Number($("cy_elec_price").value) || 0);
    const totalCost = econ.fuel_cost + fanCost;
    const costPerM3 = totalCost / inputs.volume_m3;

    state.lastCycleResult = { res, econ, fanKwh, fanCost, totalCost, costPerM3 };
    state.lastCycleInputs = inputs;

    const verBadge = res.schedule_verified
      ? '<span class="pill ok">сверено (USDA)</span>'
      : '<span class="pill warn">пользовательский · не сверен</span>';
    $("cy_res_title").innerHTML = `${esc(res.schedule_code)} · ${esc(SPECIES_LABELS[inputs.species] || inputs.species)} ${Math.round(inputs.thickness_m * 1000)} мм ${verBadge}`;
    $("cy_res_sub").textContent = `${res.schedule_name}${res.profile_label ? " · " + res.profile_label : ""}`;

    const warnItems = (res.defect_risk_reasons || []).concat(res.warnings || []);
    $("cy_risk_box").innerHTML = `
      <div class="risk-banner ${res.defect_risk_level}">
        <strong>${esc(res.defect_risk_label)}</strong>
        ${warnItems.length ? `<ul>${warnItems.map((w) => `<li>${esc(w)}</li>`).join("")}</ul>` : ""}
      </div>`;

    $("cy_kpis").innerHTML = `
      <div class="kpi"><div class="kpi-k">Полный цикл (прогноз)</div><div class="kpi-v">≈${fmt(res.total_duration_h, 1)} ч</div><div class="kpi-s">Коридор ±15%: ${Math.round(res.total_duration_h * 0.85)}–${Math.round(res.total_duration_h * 1.15)} ч · ${fmt(res.total_duration_h / 24, 1)} сут (сушка ${fmt(res.drying_duration_h, 1)} ч)</div></div>
      <div class="kpi"><div class="kpi-k">Тепло в камеру</div><div class="kpi-v">${fmt(res.total_heat_kwh, 0)} кВт·ч</div><div class="kpi-s">Воды: ${fmt(res.water_to_evaporate_kg, 0)} кг · η≈${fmt(res.effective_efficiency * 100, 0)}%</div></div>
      <div class="kpi"><div class="kpi-k">Пик. мощность</div><div class="kpi-v">${fmt(res.peak_power_kw, 1)} кВт</div><div class="kpi-s">Средняя: ${fmt(res.average_power_kw, 1)} кВт (${esc(res.peak_stage_name)})</div></div>
      <div class="kpi"><div class="kpi-k">Энергозатраты</div><div class="kpi-v">${fmt(costPerM3, 1)} ${esc(curr)}/м³</div><div class="kpi-s">Партия: ${fmt(totalCost, 0)} ${esc(curr)}</div></div>`;

    $("cy_chart").innerHTML = renderDryingSvg(buildPlannedCurve(res));

    $("cy_econ_strip").innerHTML =
      `Топливо: <b>${fmt(econ.fuel_amount, 2)} ${esc(econ.fuel_unit)}</b> (${fmt(econ.fuel_cost, 0)} ${esc(curr)}) · ` +
      `Вентиляторы: <b>${fmt(fanKwh, 0)} кВт·ч</b> (${fmt(fanCost, 0)} ${esc(curr)}) · ` +
      `Вентиляция: ${fmt(res.heat_ventilation_j / 3.6e6, 0)} кВт·ч · Ограждения: ${fmt(res.heat_enclosure_j / 3.6e6, 0)} кВт·ч`;

    $("cy_stages_tbl").innerHTML = `<table>
      <thead><tr><th>Стадия</th><th>W (%)</th><th>T сух / T мокр</th><th>EMC</th><th>v</th><th>Время</th><th>Тепло</th><th>Мощн.</th><th>Прим.</th></tr></thead>
      <tbody>${res.stages.map((s) => `
        <tr>
          <td><b>${esc(s.name)}</b></td>
          <td class="num">${fmt(s.mc_from_ratio * 100, 1)} → ${fmt(s.mc_to_ratio * 100, 1)}</td>
          <td class="num">${fmt(kToC(s.dry_bulb_k), 1)} / ${fmt(kToC(s.wet_bulb_k), 1)} °C</td>
          <td class="num">${fmt(s.emc_ratio * 100, 1)}%</td>
          <td class="num">${fmt(s.air_velocity_m_s, 1)} м/с</td>
          <td class="num"><b>${fmt(s.duration_h, 1)} ч</b></td>
          <td class="num">${fmt(s.heat_kwh, 0)} кВт·ч</td>
          <td class="num">${fmt(s.average_power_kw, 1)} кВт</td>
          <td>${esc([s.adaptation_note, (/кондицион/i.test(s.name || "") || (!/прогрев/i.test(s.name || "") && Math.abs(s.mc_from_ratio - s.mc_to_ratio) < 1e-6 && s.emc_ratio > s.mc_to_ratio + 0.005)) ? "увлажнение корки (снятие напряжений)" : ""].filter(Boolean).join("; ") || "—")}</td>
        </tr>`).join("")}
      </tbody></table>`;
  } catch (e) {
    setErr("cy_err", e.message || String(e));
  }
}

async function freezeRunToJournal() {
  if (!state.lastCycleResult || !state.lastCycleInputs) return;
  const { res } = state.lastCycleResult;
  const inp = state.lastCycleInputs;
  const manualCode = ($("cy_batch_code").value || "").trim();
  const now = new Date();

  // Защита от дублей
  if (manualCode && state.runs.some((r) => r.status === "active" && r.batch_code === manualCode)) {
    setErr("cy_err", `Активная партия «${manualCode}» уже есть в журнале.`);
    return;
  }
  const dd = String(now.getMonth() + 1).padStart(2, "0") + String(now.getDate()).padStart(2, "0");
  const batchCode = manualCode || `П-${dd}-${String(state.runs.length + 1).padStart(2, "0")}`;

  const run = {
    run_uuid: makeUuid(),
    batch_code: batchCode,
    status: "active",
    created_at: now.toISOString(),
    updated_at: now.toISOString(),
    species: inp.species,
    species_label: SPECIES_LABELS[inp.species] || inp.species,
    thickness_mm: Math.round(inp.thickness_m * 1000),
    volume_m3: inp.volume_m3,
    mc_start_pct: inp.mc_start_ratio * 100,
    mc_end_pct: inp.mc_end_ratio * 100,
    schedule_code: res.schedule_code,
    schedule_name: res.schedule_name,
    profile_uuid: inp.kiln_profile ? inp.kiln_profile.profile_uuid : null,
    profile_label: res.profile_label || "",
    k_used: inp.kiln_profile ? inp.kiln_profile.calibration_k : 1.0,
    planned_duration_h: res.total_duration_h,
    planned_heat_kwh: res.total_heat_kwh,
    warmup_duration_h: res.warmup_duration_h,
    drying_duration_h: res.drying_duration_h,
    conditioning_duration_h: res.conditioning_duration_h,
    include_conditioning: Boolean(inp.include_conditioning),
    boiler_limited_steps: Number(res.boiler_limited_steps || 0),
    planned_curve: buildPlannedCurve(res),
    frozen_snapshot: {
      frozen_at_utc: now.toISOString(),
      core_version: CORE_VERSION,
      pack_id: state.basePack ? state.basePack.pack_id : "",
      pack_version: state.basePack ? state.basePack.pack_version : 0,
      pack_sha256: state.packSha256,
      inputs: {
        species: inp.species,
        volume_m3: inp.volume_m3,
        thickness_mm: Math.round(inp.thickness_m * 1000),
        mc_start_pct: inp.mc_start_ratio * 100,
        mc_end_pct: inp.mc_end_ratio * 100,
        schedule_code: res.schedule_code,
        k_used: inp.kiln_profile ? inp.kiln_profile.calibration_k : 1.0,
      },
      planned_duration_h: res.total_duration_h,
      planned_heat_kwh: res.total_heat_kwh,
    },
    measurements: [],
    actual_duration_h: null,
    actual_mc_end_pct: null,
    finished_at: null,
  };

  await putItem("runs", run);
  state.runs = await getAllStore("runs");
  state.selectedRunUuid = run.run_uuid;
  $("cy_batch_code").value = "";
  renderJournal();
  switchView("journal");
  showToast(`Партия ${batchCode} заморожена в журнале`);
}

function exportCycleCsv() {
  if (!state.lastCycleResult) return;
  const { res } = state.lastCycleResult;
  const q = (v) => `"${String(v).replace(/"/g, '""')}"`;
  const lines = [
    ["Xylokiln", CORE_VERSION, "Pack SHA256", state.packSha256].map(q).join(";"),
    ["Режим", res.schedule_code, res.schedule_name, "Цикл (ч)", res.total_duration_h.toFixed(1), "Тепло (кВт·ч)", Math.round(res.total_heat_kwh)].map(q).join(";"),
    "",
    ["Стадия", "W нач %", "W кон %", "T сух C", "T мокр C", "EMC %", "v м/с", "Время ч", "Тепло кВтч", "Мощн кВт"].map(q).join(";"),
    ...res.stages.map((s) => [
      s.name, (s.mc_from_ratio * 100).toFixed(1), (s.mc_to_ratio * 100).toFixed(1),
      kToC(s.dry_bulb_k).toFixed(1), kToC(s.wet_bulb_k).toFixed(1), (s.emc_ratio * 100).toFixed(1),
      s.air_velocity_m_s.toFixed(1), s.duration_h.toFixed(1), s.heat_kwh.toFixed(1), s.average_power_kw.toFixed(1),
    ].map(q).join(";")),
  ];
  downloadText(`xylokiln_${res.schedule_code}.csv`, "\uFEFF" + lines.join("\r\n"), "text/csv;charset=utf-8");
}

// ======================================================
// SCREEN 2: ЖУРНАЛ ПАРТИЙ (S1..S8, правка, переоткрытие, метрики)
// ======================================================
function renderJournal() {
  const sorted = state.runs.slice().sort((a, b) => String(b.created_at).localeCompare(String(a.created_at)));
  const activeCount = sorted.filter((r) => r.status === "active").length;
  $("nav_runs_badge").textContent = String(activeCount);
  const tabBadge = $("tab_runs_badge");
  if (tabBadge) {
    tabBadge.textContent = String(activeCount);
    tabBadge.hidden = activeCount === 0;
  }

  if (!sorted.length) {
    $("runs_list").innerHTML = '<div class="panel-sub">Партий пока нет.</div>';
    $("run_detail_panel").innerHTML = `
      <div class="empty-guide">
        <h3 class="panel-title" style="margin-bottom:8px">Как вести партию в журнале</h3>
        <ol class="empty-steps">
          <li>Настройте камеру, породу и влажность на экране <b>«Цикл сушки»</b>.</li>
          <li>Нажмите <b>«+ Снимок и в журнал»</b> — программа сохранит прогноз и снимок параметров.</li>
          <li>Вносите контрольные замеры (пробы S1…S8), а после выгрузки откалибруйте <b>k_кам</b>.</li>
        </ol>
        <div class="btn-row" style="margin-top:12px">
          <button type="button" class="btn" id="btn_empty_to_cycle">Перейти к расчёту цикла →</button>
        </div>
      </div>`;
    $("btn_empty_to_cycle").onclick = () => switchView("cycle");
    $("pilot_metrics_box").innerHTML = "";
    return;
  }

  if (!state.selectedRunUuid || !sorted.some((r) => r.run_uuid === state.selectedRunUuid)) {
    state.selectedRunUuid = sorted[0].run_uuid;
  }

  $("runs_list").innerHTML = sorted.map((r) => {
    const act = r.run_uuid === state.selectedRunUuid ? "active" : "";
    const stPill = r.status === "completed" ? '<span class="pill ok">завершена</span>' : '<span class="pill warn">в работе</span>';
    return `<div class="run-item ${act}" data-run-uuid="${esc(r.run_uuid)}">
      <div class="run-item-top"><span>${esc(r.batch_code)}</span>${stPill}</div>
      <div class="run-item-sub">${esc(r.species_label)} ${r.thickness_mm} мм · ${r.volume_m3} м³ · ${esc(r.schedule_code)}</div>
      <div class="run-item-sub">План: ${fmt(r.planned_duration_h, 1)} ч · замеров: ${(r.measurements || []).length}</div>
    </div>`;
  }).join("");

  $("runs_list").querySelectorAll(".run-item").forEach((el) => {
    el.addEventListener("click", () => {
      state.selectedRunUuid = el.dataset.runUuid;
      renderJournal();
    });
  });

  // Сводка метрик пилота по завершённым партиям
  const completed = sorted.filter((r) => r.status === "completed" && r.actual_duration_h > 0);
  if (completed.length) {
    const met = evaluatePilotMetrics(completed);
    const rmseVals = met.per_run
      .map((p) => p.rmse_mc_pp)
      .filter((v) => v !== null && Number.isFinite(v));
    const avgRmse = rmseVals.length
      ? rmseVals.reduce((acc, v) => acc + v, 0) / rmseVals.length
      : null;
    $("pilot_metrics_box").innerHTML = `<div class="panel" style="margin:0;background:var(--surface-2)">
      <div class="panel-title" style="margin-bottom:6px">Метрики пилота (${met.count} заверш.)</div>
      <div class="kv-row"><span>Смещение (со знаком)</span><b class="num">${fmt(met.bias_pct, 1)}%</b></div>
      <div class="kv-row"><span>MAPE (ср. |ошибка|)</span><b class="num">${fmt(met.mape_pct, 1)}%</b></div>
      ${avgRmse !== null ? `<div class="kv-row"><span>RMSE траектории (ср.)</span><b class="num">${fmt(avgRmse, 1)} п.п.</b></div>` : ""}
    </div>`;
  } else {
    $("pilot_metrics_box").innerHTML = "";
  }

  const run = sorted.find((r) => r.run_uuid === state.selectedRunUuid);
  renderRunDetail(run);
}

function renderRunDetail(run) {
  if (!run) return;
  const meas = (run.measurements || []).slice().sort((a, b) => a.elapsed_h - b.elapsed_h);
  const lastM = meas.length ? meas[meas.length - 1] : null;
  const hintElapsed = lastM ? Math.round(lastM.elapsed_h + 12) : 12;
  const createdMs = Date.parse(run.created_at || "");
  const elapsedClockH = Number.isFinite(createdMs)
    ? Math.max(0, Math.round(((Date.now() - createdMs) / 3600000) * 2) / 2)
    : null;

  let calHtml = "";
  if (run.status === "completed" && run.actual_duration_h > 0) {
    let newK;
    let calNote = "";
    const calOpts = (run.warmup_duration_h > 0 || run.drying_duration_h > 0 || run.include_conditioning)
      ? {
          warmup_hours: Number(run.warmup_duration_h) || 0,
          planned_drying_hours: Number(run.drying_duration_h) || 0,
          include_conditioning: Boolean(run.include_conditioning),
        }
      : null;
    try {
      newK = calibrateKilnFactor(run.planned_duration_h, run.actual_duration_h, run.k_used || 1.0, calOpts);
    } catch (_) {
      newK = calibrateKilnFactor(run.planned_duration_h, run.actual_duration_h, run.k_used || 1.0);
      calNote = " (упрощённая оценка: факт слишком близок к длительности прогрева/ВТО)";
    }
    const boilerWarn = run.boiler_limited_steps > 0
      ? `<div style="margin-top:4px;font-size:12px">Внимание: в расчёте срабатывало ограничение котла (${run.boiler_limited_steps} ступ.) — уточните мощность котла перед калибровкой.</div>`
      : "";
    const diffH = run.planned_duration_h - run.actual_duration_h;
    const errPct = (diffH / run.actual_duration_h) * 100;
    const runMetrics = evaluatePilotMetrics([run]);
    const runRmse = runMetrics.per_run[0] && Number.isFinite(runMetrics.per_run[0].rmse_mc_pp)
      ? runMetrics.per_run[0].rmse_mc_pp
      : null;
    const rmseNote = runRmse !== null ? ` · RMSE траектории <b>${fmt(runRmse, 1)} п.п.</b>` : "";
    calHtml = `<div class="risk-banner low" style="margin-top:10px">
      <strong>Партия завершена:</strong> факт <b>${fmt(run.actual_duration_h, 1)} ч</b> (план ${fmt(run.planned_duration_h, 1)} ч, ошибка ${errPct >= 0 ? "+" : ""}${fmt(errPct, 1)}%${rmseNote}).
      Рекомендуемый коэффициент камеры: <b>k_кам = ${newK.toFixed(3)}</b> (было ${(run.k_used || 1.0).toFixed(2)})${calNote}.
      ${boilerWarn}
      <div class="btn-row" style="margin-top:8px">
        ${run.profile_uuid ? `<button type="button" class="btn sm" id="btn_apply_cal" data-k="${newK.toFixed(3)}">Применить k=${newK.toFixed(3)} к профилю камеры</button>` : ""}
        <button type="button" class="btn sm sec" id="btn_cal_backup">Сохранить бэкап JSON</button>
      </div>
    </div>`;
  }

  const mRows = meas.map((m) => {
    const flags = [];
    if (m.outliers && m.outliers.length) flags.push("выброс");
    if (m.jump_warning) flags.push("скачок >8 п.п.");
    if (m.pin_above_fsp_warning) flags.push("игольч. >30%");
    const spreadTxt = m.spread_mc_pct !== undefined ? `${fmt(m.min_mc_pct, 1)}–${fmt(m.max_mc_pct, 1)}% (Δ${fmt(m.spread_mc_pct, 1)})` : "—";
    return `<tr>
      <td class="num">${fmt(m.elapsed_h, 1)} ч</td>
      <td class="num"><b>${fmt(m.measured_mc_pct, 1)}%</b></td>
      <td class="num">${spreadTxt}</td>
      <td>${esc(m.note || "—")} ${flags.length ? `<span class="pill warn">${flags.join(", ")}</span>` : ""}</td>
      <td>
        <button type="button" class="btn sm sec" data-edit-m="${esc(m.measurement_uuid)}">Изм.</button>
        <button type="button" class="btn sm danger" data-del-m="${esc(m.measurement_uuid)}">×</button>
      </td>
    </tr>`;
  }).join("");

  $("run_detail_panel").innerHTML = `
    <div class="panel-head">
      <div>
        <h2 class="panel-title">${esc(run.batch_code)} · ${esc(run.species_label)} ${run.thickness_mm} мм (${run.volume_m3} м³)</h2>
        <div class="panel-sub">Режим ${esc(run.schedule_code)} · k=${(run.k_used || 1).toFixed(2)} · снимок ядра ${esc(run.frozen_snapshot ? run.frozen_snapshot.core_version : "")}</div>
      </div>
      <div class="btn-row">
        <button type="button" class="btn sm sec" id="btn_export_snap">Снимок JSON</button>
        ${run.status === "completed" ? '<button type="button" class="btn sm sec" id="btn_reopen_run">Вернуть в работу</button>' : ""}
        <button type="button" class="btn sm danger" id="btn_del_run">Удалить</button>
      </div>
    </div>

    <div class="chart-box">${renderDryingSvg(run.planned_curve || [], meas)}</div>
    ${calHtml}

    ${run.status === "active" ? `
      <div class="panel" style="background:var(--surface-2);margin-top:10px">
        <div class="panel-title" style="margin-bottom:8px">Новый замер (пробы S1…S8)</div>
        <div class="probes-grid">
          ${[1, 2, 3, 4, 5, 6, 7, 8].map((n) => `
            <div class="field">
              <label for="pr_s${n}">S${n} (%)</label>
              <input id="pr_s${n}" type="text" inputmode="decimal" autocomplete="off" placeholder="${n <= 2 ? "обяз./проба" : "опц."}">
            </div>`).join("")}
        </div>
        <div id="rm_pin_warn" class="callout-hint" style="margin-top:8px;margin-bottom:8px" hidden></div>
        <div class="form-grid cols-3">
          <div class="field">
            <div class="field-head">
              <label for="rm_elapsed">Прошло от старта (ч)</label>
              ${elapsedClockH !== null ? `<button type="button" class="link-btn" id="btn_fill_clock_h">По часам: ~${fmt(elapsedClockH, 1)} ч</button>` : ""}
            </div>
            <input id="rm_elapsed" type="text" inputmode="decimal" autocomplete="off" value="" placeholder="напр. ${hintElapsed}">
          </div>
          <div class="field">
            <label for="rm_method">Метод замера</label>
            <select id="rm_method">
              <option value="pin" selected>Игольчатый влагомер</option>
              <option value="oven">Весовой (сушильный шкаф)</option>
              <option value="controller">Датчики контроллера</option>
            </select>
          </div>
          <div class="field">
            <label for="rm_note">Ступень / Tсух / заметка</label>
            <input id="rm_note" type="text" placeholder="Ст.2 · 68/58 °C">
          </div>
        </div>
        <div class="btn-row" style="margin-top:8px">
          <button type="button" class="btn" id="btn_add_meas">Записать замер</button>
        </div>
        <div id="rm_err" class="err-box"></div>
      </div>

      <div class="panel" style="background:var(--surface-2);margin-top:10px">
        <div class="panel-title" style="margin-bottom:8px">Завершить партию (только по факту выгрузки)</div>
        <div class="form-grid cols-3">
          <div class="field">
            <label for="rc_h">Факт. время цикла (ч)</label>
            <input id="rc_h" type="text" inputmode="decimal" autocomplete="off" value="" placeholder="факт (план ${Math.round(run.planned_duration_h)} ч)">
          </div>
          <div class="field">
            <label for="rc_mc">Факт. средняя W кон (%)</label>
            <input id="rc_mc" type="text" inputmode="decimal" autocomplete="off" value="" placeholder="факт (цель ${fmt(run.mc_end_pct, 1)}%)">
          </div>
          <div class="field" style="justify-content:flex-end">
            <button type="button" class="btn sec" id="btn_complete_run">Завершить партию</button>
          </div>
        </div>
        <div id="rc_err" class="err-box"></div>
      </div>
    ` : ""}

    <div class="table-wrap" style="margin-top:10px">
      ${mRows ? `<table><thead><tr><th>Прошло</th><th>W средн.</th><th>Разброс S1–S8</th><th>Заметка</th><th></th></tr></thead><tbody>${mRows}</tbody></table>`
        : '<div class="panel-sub">Замеров пока нет. Введите от 1 до 8 проб S1…S8 выше.</div>'}
    </div>
  `;

  $("btn_export_snap").onclick = () => {
    downloadText(`xylokiln_snapshot_${run.batch_code}.json`, JSON.stringify(run.frozen_snapshot || run, null, 2), "application/json");
  };
  if ($("btn_cal_backup")) {
    $("btn_cal_backup").onclick = () => {
      if (typeof window.__wcExportBackup === "function") window.__wcExportBackup();
    };
  }
  if ($("btn_fill_clock_h") && elapsedClockH !== null) {
    $("btn_fill_clock_h").onclick = () => {
      const inp = $("rm_elapsed");
      if (inp) inp.value = String(elapsedClockH);
    };
  }
  const updateLivePinWarn = () => {
    const box = $("rm_pin_warn");
    const mSel = $("rm_method");
    if (!box || !mSel) return;
    if (mSel.value !== "pin") {
      box.hidden = true;
      return;
    }
    const over = [];
    for (let i = 1; i <= 8; i += 1) {
      const el = $("pr_s" + i);
      if (!el || el.value === "") continue;
      const parsed = parseStrictDecimal(el.value);
      if (parsed.ok && parsed.value > 30) over.push(`S${i}=${fmt(parsed.value, 1)}%`);
    }
    if (over.length) {
      box.hidden = false;
      box.innerHTML = `<span class="callout-hint-text"><b>Игольчатый влагомер выше 30% (${esc(over.join(", "))}):</b> выше точки насыщения волокна показания ориентировочны — для точного контроля используйте весовой метод (сушильный шкаф).</span>`;
    } else {
      box.hidden = true;
    }
  };
  for (let i = 1; i <= 8; i += 1) {
    const el = $("pr_s" + i);
    if (el) {
      el.addEventListener("input", updateLivePinWarn);
      el.addEventListener("change", updateLivePinWarn);
    }
  }
  if ($("rm_method")) $("rm_method").addEventListener("change", updateLivePinWarn);
  $("btn_del_run").onclick = async () => {
    if (!window.confirm(`Удалить партию ${run.batch_code}?`)) return;
    await deleteItem("runs", run.run_uuid);
    state.runs = await getAllStore("runs");
    state.selectedRunUuid = null;
    renderJournal();
    showToast("Партия удалена");
  };
  if ($("btn_reopen_run")) {
    $("btn_reopen_run").onclick = async () => {
      if (!window.confirm("Вернуть завершённую партию в работу (сбросить факт для исправления)?")) return;
      run.status = "active";
      run.actual_duration_h = null;
      run.actual_mc_end_pct = null;
      run.finished_at = null;
      run.updated_at = new Date().toISOString();
      await putItem("runs", run);
      state.runs = await getAllStore("runs");
      renderJournal();
      showToast("Партия возвращена в работу");
    };
  }
  if ($("btn_apply_cal")) {
    $("btn_apply_cal").onclick = async (ev) => {
      const kVal = Number(ev.currentTarget.dataset.k);
      const prof = state.profiles.find((p) => p.profile_uuid === run.profile_uuid);
      if (!prof) return;
      const nowIso = new Date().toISOString();
      const oldK = Number(prof.calibration_k) || 1.0;
      prof.k_history = Array.isArray(prof.k_history) ? prof.k_history.slice(-99) : [];
      prof.k_history.push({
        ts_utc: nowIso,
        old_k: oldK,
        new_k: kVal,
        run_uuid: run.run_uuid,
        batch_code: run.batch_code,
        note: "Калибровка по завершённой партии",
      });
      prof.calibration_k = kVal;
      prof.updated_at = nowIso;
      await putItem("profiles", prof);
      state.profiles = await getAllStore("profiles");
      populateProfilesSelect();
      renderProfilesSettings();
      calcCycle();
      showToast(`Профиль обновлён: k_кам = ${kVal.toFixed(3)}`);
    };
  }
  if ($("btn_add_meas")) {
    $("btn_add_meas").onclick = async () => {
      setErr("rm_err", "");
      const vals = [];
      for (let i = 1; i <= 8; i += 1) {
        const el = $("pr_s" + i);
        const parsed = parseStrictDecimal(el ? el.value : "");
        if (parsed.empty) continue;
        if (!parsed.ok || !(parsed.value >= 0.1 && parsed.value <= 300)) {
          setErr("rm_err", `Проба S${i}: укажите корректное число от 0.1 до 300%.`);
          return;
        }
        vals.push(parsed.value);
      }
      if (!vals.length) {
        setErr("rm_err", "Введите влажность хотя бы одной пробы (S1…S8).");
        return;
      }
      const elParsed = parseStrictDecimal($("rm_elapsed") ? $("rm_elapsed").value : "");
      if (!elParsed.ok || !(elParsed.value >= 0 && elParsed.value <= 50000)) {
        setErr("rm_err", "Время от старта должно быть числом от 0 до 50000 ч.");
        return;
      }
      const elapsedH = elParsed.value;
      try {
        const method = ($("rm_method") && $("rm_method").value) || "pin";
        const prevMean = lastM ? lastM.measured_mc_pct : run.mc_start_pct;
        const summary = summarizeProbes(vals, prevMean, { method });
        const nowIso = new Date().toISOString();
        run.measurements.push({
          measurement_uuid: makeUuid(),
          measured_at: nowIso,
          updated_at: nowIso,
          elapsed_h: elapsedH,
          method,
          probes: vals,
          measured_mc_pct: summary.mean_mc_pct,
          min_mc_pct: summary.min_mc_pct,
          max_mc_pct: summary.max_mc_pct,
          spread_mc_pct: summary.spread_mc_pct,
          outliers: summary.outliers,
          jump_warning: summary.jump_warning,
          pin_above_fsp_warning: summary.pin_above_fsp_warning,
          note: ($("rm_note").value || "").trim(),
        });
        recomputeRunJumpWarnings(run.measurements, run.mc_start_pct);
        run.updated_at = nowIso;
        await putItem("runs", run);
        state.runs = await getAllStore("runs");
        renderJournal();
        showToast(`Замер записан: W=${fmt(summary.mean_mc_pct, 1)}% (Δ${fmt(summary.spread_mc_pct, 1)}%)`);
      } catch (e) {
        setErr("rm_err", e.message);
      }
    };
  }
  if ($("btn_complete_run")) {
    $("btn_complete_run").onclick = async () => {
      setErr("rc_err", "");
      const hParsed = parseStrictDecimal($("rc_h") ? $("rc_h").value : "");
      if (!hParsed.ok || !(hParsed.value >= 0.1 && hParsed.value <= 50000)) {
        setErr("rc_err", "Фактическая длительность цикла должна быть числом от 0.1 до 50000 ч.");
        return;
      }
      const actH = hParsed.value;
      const mcParsed = parseStrictDecimal($("rc_mc") ? $("rc_mc").value : "");
      let actMc = null;
      if (!mcParsed.empty) {
        if (!mcParsed.ok || !(mcParsed.value >= 0.1 && mcParsed.value <= 300)) {
          setErr("rc_err", "Конечная влажность должна быть числом от 0.1 до 300%.");
          return;
        }
        actMc = mcParsed.value;
      }
      if (!window.confirm(`Зафиксировать факт ${actH} ч (план ${fmt(run.planned_duration_h, 1)} ч) и завершить партию?`)) return;
      run.status = "completed";
      run.actual_duration_h = actH;
      run.actual_mc_end_pct = actMc;
      run.finished_at = new Date().toISOString();
      run.updated_at = run.finished_at;
      await putItem("runs", run);
      state.runs = await getAllStore("runs");
      renderJournal();
      showToast("Партия завершена");
    };
  }

  $("run_detail_panel").querySelectorAll("[data-del-m]").forEach((btn) => {
    btn.onclick = async () => {
      if (!window.confirm("Удалить этот замер?")) return;
      const uid = btn.dataset.delM;
      run.measurements = run.measurements.filter((m) => m.measurement_uuid !== uid);
      recomputeRunJumpWarnings(run.measurements, run.mc_start_pct);
      run.updated_at = new Date().toISOString();
      await putItem("runs", run);
      state.runs = await getAllStore("runs");
      renderJournal();
      showToast("Замер удалён");
    };
  });
  $("run_detail_panel").querySelectorAll("[data-edit-m]").forEach((btn) => {
    btn.onclick = () => {
      const uid = btn.dataset.editM;
      const m = run.measurements.find((x) => x.measurement_uuid === uid);
      if (!m) return;
      openMeasDialog(run, m);
    };
  });
}

// ======================================================
// SCREEN 3: ПСИХРОМЕТРИЯ, СПРАВОЧНИК И КОНСТРУКТОР РЕЖИМОВ
// ======================================================
function calcPsychroUi() {
  setErr("ps_err", "");
  try {
    const td = Number($("ps_td").value);
    const tw = Number($("ps_tw").value);
    const mc = Number($("ps_mc").value);
    const sp = $("ps_sp").value;
    const ps = psychrometricState(cToK(td), cToK(tw), P_ATM_STD_PA);
    const emc = emcHailwoodHorrobin(ps.dry_bulb_k, ps.rh_ratio);
    const grad = dryingGradient(mc / 100.0, emc);
    const gs = evaluateGradientStatus(grad, mc / 100.0, { species: sp, verified_schedule: false });
    $("ps_out").innerHTML = `
      <div class="kv-row"><span>Относительная влажность (RH)</span><b class="num">${fmt(ps.rh_ratio * 100, 1)} %</b></div>
      <div class="kv-row"><span>Равновесная влажность (EMC)</span><b class="num">${fmt(emc * 100, 2)} %</b></div>
      <div class="kv-row"><span>Точка росы</span><b class="num">${fmt(kToC(ps.dew_point_k), 1)} °C</b></div>
      <div class="kv-row"><span>Влагосодержание</span><b class="num">${fmt(ps.humidity_ratio_kg_kg * 1000, 1)} г/кг</b></div>
      <div class="kv-row"><span>Энтальпия</span><b class="num">${fmt(ps.enthalpy_j_kg / 1000, 1)} кДж/кг</b></div>
      <div class="kv-row"><span>Градиент сушки (W / EMC)</span><span><b class="num">${fmt(grad, 2)}</b> <span class="pill ${gs.cls}">${esc(gs.text)}</span></span></div>
      <div class="g-scale-wrap" aria-label="Шкала градиента сушки G">
        <div class="g-scale-bar">
          <div class="g-zone soft"></div>
          <div class="g-zone norm"></div>
          <div class="g-zone risk"></div>
          <div class="g-marker" style="left:${Math.min(100, Math.max(0, (grad / 4.5) * 100)).toFixed(1)}%" title="G = ${fmt(grad, 2)}"></div>
        </div>
        <div class="g-scale-labels">
          <span>Мягкий (&lt;2.0)</span>
          <span>Норма (2.0–3.0)</span>
          <span>Риск (&gt;3.0)</span>
        </div>
      </div>`;
  } catch (e) {
    setErr("ps_err", e.message);
  }
}

function calcScheduleBrowser() {
  setErr("sc_err", "");
  const sp = $("sc_sp").value;
  const thM = Number($("sc_th").value) / 1000.0;
  const mcRatio = Number($("sc_mc").value) / 100.0;
  const sel = $("sc_code");
  const prev = sel.value;
  const list = listActiveSchedules(allSchedules(), sp, thM, null);
  sel.innerHTML = list.map((s) => `<option value="${esc(s.code)}">${esc(s.code)} — ${esc(s.name)}${s.verified ? "" : " [польз.]"}</option>`).join("");
  if (prev && list.some((s) => s.code === prev)) sel.value = prev;

  const sched = selectActiveSchedule(allSchedules(), sp, thM, { schedule_code: sel.value || null });
  if (!sched) {
    setErr("sc_err", "Нет подходящего режима для этой породы и толщины.");
    $("sc_out").innerHTML = "";
    return;
  }
  const activeStep = findStepForMc(sched, mcRatio);
  let activeHtml = '<div class="kv-row"><span>Активная ступень</span><b class="pill ok">Влажность ниже конечной ступени</b></div>';
  if (activeStep) {
    const ev = evaluateDryingStep(activeStep, mcRatio);
    const gs = evaluateGradientStatus(ev.gradient, mcRatio, { species: sp, verified_schedule: Boolean(sched.verified) });
    activeHtml = `<div class="kv-row">
      <span>Активная ступень №${ev.step_order}</span>
      <span><b class="num">${fmt(kToC(ev.psychro.dry_bulb_k), 1)}/${fmt(kToC(ev.psychro.wet_bulb_k), 1)} °C · EMC ${fmt(ev.calc_emc_ratio * 100, 1)}% · G=${fmt(ev.gradient, 2)}</b> <span class="pill ${gs.cls}">${esc(gs.text)}</span></span>
    </div>`;
  }
  const badge = sched.verified ? '<span class="pill ok">сверено (USDA)</span>' : '<span class="pill warn">пользовательский · не сверен</span>';
  $("sc_out").innerHTML = `
    <div style="margin-bottom:8px"><b>${esc(sched.code)}</b> ${badge}</div>
    ${activeHtml}
    <div class="table-wrap" style="margin-top:8px"><table>
      <thead><tr><th>№</th><th>W (%)</th><th>T сух</th><th>T мокр</th><th>EMC</th><th>v</th></tr></thead>
      <tbody>${sched.steps.map((st) => `
        <tr class="${activeStep && st.step_order === activeStep.step_order ? "active-row" : ""}">
          <td>${st.step_order}</td>
          <td class="num">${fmt(st.mc_from_ratio * 100, 0)} → ${fmt(st.mc_to_ratio * 100, 0)}%</td>
          <td class="num">${fmt(kToC(st.dry_bulb_k), 1)} °C</td>
          <td class="num">${fmt(kToC(st.wet_bulb_k), 1)} °C</td>
          <td class="num">${fmt(st.emc_ratio * 100, 1)}%</td>
          <td class="num">${fmt(st.air_velocity_m_s, 1)} м/с</td>
        </tr>`).join("")}
      </tbody></table></div>`;
}

function renderCustomEditor() {
  const sp = $("cs_sp").value || "pine";
  $("cs_steps_body").innerHTML = state.csSteps.map((st, idx) => {
    let emcBadge = "—";
    try {
      const ps = psychrometricState(cToK(st.td_c), cToK(st.tw_c));
      const emc = emcHailwoodHorrobin(ps.dry_bulb_k, ps.rh_ratio);
      const g = dryingGradient(st.mc_from_pct / 100.0, emc);
      const gs = evaluateGradientStatus(g, st.mc_from_pct / 100.0, { species: sp, verified_schedule: false });
      emcBadge = `${fmt(emc * 100, 1)}% · <span class="pill ${gs.cls}">G=${fmt(g, 1)}</span>`;
    } catch (_) {
      emcBadge = '<span class="pill bad">ошибка T</span>';
    }
    return `<tr>
      <td>${idx + 1}</td>
      <td><input type="number" value="${st.mc_from_pct}" data-cs-i="${idx}" data-cs-f="mc_from_pct" style="width:70px"></td>
      <td><input type="number" value="${st.mc_to_pct}" data-cs-i="${idx}" data-cs-f="mc_to_pct" style="width:70px"></td>
      <td><input type="number" value="${st.td_c}" data-cs-i="${idx}" data-cs-f="td_c" style="width:70px"></td>
      <td><input type="number" value="${st.tw_c}" data-cs-i="${idx}" data-cs-f="tw_c" style="width:70px"></td>
      <td><input type="number" step="0.1" value="${st.v}" data-cs-i="${idx}" data-cs-f="v" style="width:64px"></td>
      <td class="num">${emcBadge}</td>
      <td><button type="button" class="btn sm danger" data-cs-del="${idx}">×</button></td>
    </tr>`;
  }).join("");

  $("cs_steps_body").querySelectorAll("input").forEach((inp) => {
    inp.onchange = () => {
      const i = Number(inp.dataset.csI);
      state.csSteps[i][inp.dataset.csF] = Number(inp.value);
      renderCustomEditor();
    };
  });
  $("cs_steps_body").querySelectorAll("[data-cs-del]").forEach((b) => {
    b.onclick = () => {
      if (state.csSteps.length <= 1) return;
      state.csSteps.splice(Number(b.dataset.csDel), 1);
      renderCustomEditor();
    };
  });

  $("cs_saved_list").innerHTML = state.customSchedules.length
    ? `<div class="panel-sub" style="margin-bottom:6px">Сохранённые пользовательские режимы:</div>` +
      state.customSchedules.map((sc) => `
        <div class="kv-row">
          <span><b>${esc(sc.code)}</b> — ${esc(sc.name)} (${esc(SPECIES_LABELS[sc.species_group] || sc.species_group)}, до ${Math.round(sc.thickness_max_m * 1000)} мм) <span class="pill warn">не сверен</span></span>
          <button type="button" class="btn sm danger" data-del-csched="${esc(sc.schedule_uuid)}">Удалить</button>
        </div>`).join("")
    : "";
  $("cs_saved_list").querySelectorAll("[data-del-csched]").forEach((b) => {
    b.onclick = async () => {
      await deleteItem("custom_schedules", b.dataset.delCsched);
      state.customSchedules = await getAllStore("custom_schedules");
      populateSpeciesSelects();
      refreshCycleScheduleOptions();
      calcScheduleBrowser();
      renderCustomEditor();
      showToast("Пользовательский режим удалён");
    };
  });
}

// ======================================================
// SCREEN 4: УСУШКА И СХЕМА СЕЧЕНИЯ
// ======================================================
function calcShrinkageUi() {
  setErr("sh_err", "");
  const isAllow = state.shMode === "allowance_for_target";
  $("sh_vol_lbl").textContent = isAllow ? "Объём сухой (вход, м³)" : "Объём сырой (вход, м³)";
  try {
    const d = calculateShrinkage({
      mode: state.shMode,
      species: $("sh_sp").value,
      cut_type: $("sh_cut").value,
      thickness_mm: Number($("sh_thick").value),
      width_mm: Number($("sh_width").value),
      length_m: Number($("sh_len").value),
      mc_green_pct: Number($("sh_w0").value),
      mc_target_pct: Number($("sh_w1").value),
      volume_m3: Number($("sh_vol").value),
    });
    const fmtSignedDelta = (val) => {
      const signed = isAllow ? val : -val;
      const s = signed > 0 ? "+" : (signed < 0 ? "−" : "");
      return `${s}${fmt(Math.abs(signed), 2)}`;
    };
    const isSwelling = d.delta_thickness_mm < 0;
    $("sh_kpis").innerHTML = `
      <div class="kpi"><div class="kpi-k">${isAllow ? "Пильный сырой размер" : "Сухой размер"}</div><div class="kpi-v">${fmt(isAllow ? d.green_thickness_mm : d.dry_thickness_mm, 2)} × ${fmt(isAllow ? d.green_width_mm : d.dry_width_mm, 2)}</div><div class="kpi-s">мм (толщ. × шир.)</div></div>
      <div class="kpi"><div class="kpi-k">${isAllow ? (isSwelling ? "Поправка (разбухание)" : "Припуск на усушку") : (isSwelling ? "Разбухание" : "Усушка")}</div><div class="kpi-v">${fmtSignedDelta(d.delta_thickness_mm)} / ${fmtSignedDelta(d.delta_width_mm)}</div><div class="kpi-s">мм (толщ. / шир.)</div></div>
      <div class="kpi"><div class="kpi-k">Объёмная усушка</div><div class="kpi-v">${fmt(d.volumetric_shrinkage_pct, 2)}%</div><div class="kpi-s">Потеря: ${fmt(d.volume_loss_m3, 2)} м³</div></div>
      <div class="kpi"><div class="kpi-k">${isAllow ? "Сырой (расч.) → сухой (вход)" : "Сырой (вход) → сухой (расч.)"}</div><div class="kpi-v">${fmt(d.volume_green_m3, 2)} → ${fmt(d.volume_dry_m3, 2)}</div><div class="kpi-s">м³</div></div>`;

    // Наглядная SVG-схема сечения до и после сушки
    const maxW = 240, maxH = 100;
    const scale = Math.min(maxW / d.green_width_mm, maxH / d.green_thickness_mm);
    const gw = d.green_width_mm * scale, gh = d.green_thickness_mm * scale;
    const dw = d.dry_width_mm * scale, dh = d.dry_thickness_mm * scale;
    const x0 = 180 - gw / 2, y0 = 72 - gh / 2;
    $("sh_diagram").innerHTML = `<svg viewBox="0 0 360 144" role="img" aria-label="Схема сечения до и после сушки">
      <rect x="${x0.toFixed(1)}" y="${y0.toFixed(1)}" width="${gw.toFixed(1)}" height="${gh.toFixed(1)}" fill="var(--accent-soft)" stroke="var(--accent)" stroke-width="1.8" stroke-dasharray="5,3" rx="2"/>
      <rect x="${(x0 + (gw - dw) / 2).toFixed(1)}" y="${(y0 + (gh - dh) / 2).toFixed(1)}" width="${dw.toFixed(1)}" height="${dh.toFixed(1)}" fill="var(--surface)" stroke="var(--text)" stroke-width="2" rx="2"/>
      <text x="180" y="${(y0 - 6).toFixed(1)}" text-anchor="middle" font-size="11" fill="var(--accent)">Сырой: ${fmt(d.green_thickness_mm, 2)} × ${fmt(d.green_width_mm, 2)} мм</text>
      <text x="180" y="${(y0 + gh + 15).toFixed(1)}" text-anchor="middle" font-size="11" fill="var(--text)">Сухой (${fmt(d.mc_target_pct, 0)}%): ${fmt(d.dry_thickness_mm, 2)} × ${fmt(d.dry_width_mm, 2)} мм</text>
    </svg>`;

    $("sh_details").innerHTML = `
      <div class="kv-row"><span>Порода и распил</span><b>${esc(d.species_label)} · ${esc(CUT_TYPE_LABELS[d.cut_type])}</b></div>
      <div class="kv-row"><span>Номинальный размер при W=20%</span><b class="num">${fmt(d.size_at_20pct_thickness_mm, 2)} × ${fmt(d.size_at_20pct_width_mm, 2)} мм</b></div>
      <div class="kv-row"><span>Усушка по длине</span><b class="num">${fmt(d.delta_length_mm, 1)} мм</b></div>`;
  } catch (e) {
    setErr("sh_err", e.message);
  }
}

// ======================================================
// SCREEN 5: НАСТРОЙКИ, ПРОФИЛИ, ДИАГНОСТИКА, ПАСХАЛКА
// ======================================================
function normalizeProfileName(str) {
  return String(str || "").trim().replace(/\s+/g, " ").toLowerCase();
}

function openDialog(dlg) {
  if (!dlg) return;
  if (typeof dlg.showModal === "function") {
    if (!dlg.open) dlg.showModal();
  } else {
    dlg.setAttribute("open", "");
  }
}

function closeDialog(dlg) {
  if (!dlg) return;
  if (typeof dlg.close === "function") {
    if (dlg.open) dlg.close();
  } else {
    dlg.removeAttribute("open");
  }
}

let editingProfileUuid = null;
let selectProfileAfterSave = false;

function openProfileDialog(profile, { selectOnSave = false } = {}) {
  const dlg = $("profile_dialog");
  if (!dlg) return;
  editingProfileUuid = profile ? profile.profile_uuid : null;
  selectProfileAfterSave = selectOnSave;
  setErr("pf_err", "");

  const isEdit = Boolean(profile);
  const isBuiltin = isEdit && isBuiltinProfile(profile.profile_uuid);
  $("pf_dlg_title").textContent = isEdit ? "Настройка профиля камеры" : "Новый профиль камеры";
  $("pf_name").value = isEdit ? (profile.name || "") : "";
  $("pf_vol").value = isEdit ? String(profile.chamber_volume_m3) : "40";
  $("pf_tmax").value = isEdit ? String(Math.round(kToC(profile.max_temp_k))) : "85";
  $("pf_vel").value = isEdit ? String(profile.air_velocity_m_s) : "2.0";
  $("pf_k").value = isEdit ? Number(profile.calibration_k).toFixed(2) : "1.00";
  $("pf_boiler").value = isEdit && profile.boiler_power_w ? String(Math.round(profile.boiler_power_w / 1000)) : "";
  $("pf_fan").value = isEdit && Number.isFinite(profile.fan_power_w) ? String(Number((profile.fan_power_w / 1000).toFixed(1))) : "11";
  $("pf_humid").value = isEdit && profile.humidification ? profile.humidification : "spray";
  $("pf_vfd").checked = Boolean(isEdit && profile.has_vfd);

  const delBtn = $("btn_pf_delete");
  if (delBtn) delBtn.hidden = !isEdit;
  const resetBtn = $("btn_pf_reset");
  if (resetBtn) resetBtn.hidden = !isBuiltin;

  const histWrap = $("pf_k_history_wrap");
  const histList = $("pf_k_history_list");
  const hist = isEdit && Array.isArray(profile.k_history) ? profile.k_history : [];
  if (histWrap && histList) {
    histWrap.open = false;
    histWrap.hidden = hist.length === 0;
    histList.innerHTML = hist.slice(-15).reverse().map((h) => {
      const dt = h.ts_utc ? String(h.ts_utc).slice(0, 16).replace("T", " ") : "—";
      const note = h.batch_code ? `Партия ${h.batch_code}` : (h.note || "");
      return `<div class="k-hist-item"><span>${esc(dt)} · ${esc(note)}</span><b class="num">${Number(h.old_k).toFixed(2)} → ${Number(h.new_k).toFixed(2)}</b></div>`;
    }).join("");
  }

  openDialog(dlg);
  setTimeout(() => $("pf_name").focus(), 20);
}

let editingMeasCtx = null;

function openMeasDialog(run, meas) {
  const dlg = $("meas_dialog");
  if (!dlg) return;
  const probes = Array.isArray(meas.probes) && meas.probes.length ? meas.probes : [meas.measured_mc_pct];
  const useFallback = probes.length > 8;
  editingMeasCtx = { runUuid: run.run_uuid, measUuid: meas.measurement_uuid, useFallback };
  setErr("md_err", "");

  const gridWrap = $("md_probes_grid_wrap");
  const fbWrap = $("md_probes_fallback_wrap");
  if (gridWrap) gridWrap.hidden = useFallback;
  if (fbWrap) fbWrap.hidden = !useFallback;

  if (useFallback) {
    $("md_probes").value = probes.join("; ");
  } else {
    for (let i = 1; i <= 8; i += 1) {
      const inp = $("md_s" + i);
      if (inp) inp.value = i <= probes.length ? String(probes[i - 1]) : "";
    }
  }
  $("md_elapsed").value = String(meas.elapsed_h);
  $("md_method").value = meas.method || "pin";
  $("md_note").value = meas.note || "";
  openDialog(dlg);
  setTimeout(() => (useFallback ? $("md_probes") : $("md_s1")).focus(), 20);
}

function isDefaultProfileModified(cur, def) {
  return (
    cur.name !== def.name ||
    Number(cur.chamber_volume_m3) !== Number(def.chamber_volume_m3) ||
    Math.abs(Number(cur.max_temp_k) - Number(def.max_temp_k)) > 0.05 ||
    Math.abs(Number(cur.air_velocity_m_s) - Number(def.air_velocity_m_s)) > 1e-4 ||
    (cur.boiler_power_w || null) !== (def.boiler_power_w || null) ||
    Number(cur.fan_power_w || 0) !== Number(def.fan_power_w || 0) ||
    Boolean(cur.has_vfd) !== Boolean(def.has_vfd) ||
    (cur.humidification || "steam") !== (def.humidification || "steam") ||
    Math.abs((Number(cur.calibration_k) || 1) - (Number(def.calibration_k) || 1)) > 1e-4
  );
}

function renderProfilesSettings() {
  const sortSel = $("prof_sort");
  if (sortSel) sortSel.value = getProfileSortMode();

  const sorted = getSortedProfiles();
  if (!sorted.length) {
    $("profiles_list").innerHTML = '<div class="panel-sub">Список профилей пуст. Добавьте камеру или нажмите «Вернуть базовые».</div>';
    return;
  }

  const pinSvg = '<svg viewBox="0 0 24 24" aria-hidden="true"><path d="M12 17v5M9 3h6l-1 6 3 3v2H7v-2l3-3-1-6z"/></svg>';

  $("profiles_list").innerHTML = sorted.map((p) => {
    const builtin = isBuiltinProfile(p.profile_uuid);
    const pinned = Boolean(p.pinned);
    const fanKw = Number.isFinite(p.fan_power_w) ? `${Number((p.fan_power_w / 1000).toFixed(1))} кВт` : "—";
    return `
    <div class="kv-row prof-row${builtin ? " is-builtin" : ""}${pinned ? " is-pinned" : ""}">
      <div class="prof-info">
        <div class="prof-title-line">
          <b>${esc(p.name)}</b>
          <span class="pill">k=${Number(p.calibration_k).toFixed(2)}</span>
          ${builtin ? '<span class="pill builtin">Базовый</span>' : ""}
        </div>
        <div class="panel-sub">${p.chamber_volume_m3} м³ · Tmax ${Math.round(kToC(p.max_temp_k))} °C · v=${p.air_velocity_m_s} м/с · котёл ${p.boiler_power_w ? Math.round(p.boiler_power_w / 1000) + " кВт" : "без огр."} · вент. ${fanKw} · ${p.has_vfd ? "ПЧ" : "без ПЧ"}</div>
      </div>
      <div class="btn-row prof-actions">
        <button type="button" class="btn sm sec btn-pin${pinned ? " pinned" : ""}" data-pin-prof="${esc(p.profile_uuid)}" title="${pinned ? "Открепить профиль" : "Закрепить сверху"}" aria-label="${pinned ? "Открепить профиль" : "Закрепить сверху"}" aria-pressed="${pinned ? "true" : "false"}">${pinSvg}</button>
        <button type="button" class="btn sm sec" data-use-prof="${esc(p.profile_uuid)}">Выбрать →</button>
        <button type="button" class="btn sm sec" data-edit-prof="${esc(p.profile_uuid)}">Настроить</button>
      </div>
    </div>`;
  }).join("");

  $("profiles_list").querySelectorAll("[data-pin-prof]").forEach((b) => {
    b.onclick = async () => {
      const p = state.profiles.find((x) => x.profile_uuid === b.dataset.pinProf);
      if (!p) return;
      p.pinned = !p.pinned;
      p.updated_at = new Date().toISOString();
      await putItem("profiles", p);
      state.profiles = await getAllStore("profiles");
      populateProfilesSelect();
      renderProfilesSettings();
      showToast(p.pinned ? `Закреплён: ${p.name}` : `Откреплён: ${p.name}`);
    };
  });

  $("profiles_list").querySelectorAll("[data-use-prof]").forEach((b) => {
    b.onclick = () => {
      const uid = b.dataset.useProf;
      const p = state.profiles.find((x) => x.profile_uuid === uid);
      if (!p) return;
      $("cy_profile").value = uid;
      calcCycle();
      switchView("cycle");
      showToast(`Выбрана камера: ${p.name}`);
    };
  });

  $("profiles_list").querySelectorAll("[data-edit-prof]").forEach((b) => {
    b.onclick = () => {
      const p = state.profiles.find((x) => x.profile_uuid === b.dataset.editProf);
      if (!p) return;
      openProfileDialog(p);
    };
  });
}

function isNativeApp() {
  return Boolean(
    window.__TAURI_INTERNALS__ ||
    window.__TAURI__ ||
    (window.Capacitor && typeof window.Capacitor.isNativePlatform === "function" && window.Capacitor.isNativePlatform())
  );
}

async function downloadText(filename, text, mime) {
  const tauriInvoke =
    (window.__TAURI__ && window.__TAURI__.core && window.__TAURI__.core.invoke) ||
    (window.__TAURI_INTERNALS__ && window.__TAURI_INTERNALS__.invoke);
  if (typeof tauriInvoke === "function") {
    try {
      const saved = await tauriInvoke("save_text_file", { filename, content: text });
      return Boolean(saved);
    } catch (err) {
      console.error("Native save error:", err);
      showToast(`Ошибка сохранения: ${(err && err.message) || err}`);
      return false;
    }
  }

  const cap = window.Capacitor;
  if (
    cap &&
    typeof cap.isNativePlatform === "function" &&
    cap.isNativePlatform() &&
    cap.Plugins &&
    cap.Plugins.Filesystem &&
    cap.Plugins.Share
  ) {
    try {
      const safeName = String(filename || "xylokiln_export.txt").replace(/[^a-zA-Z0-9._-]+/g, "_");
      const written = await cap.Plugins.Filesystem.writeFile({
        path: safeName,
        data: text,
        directory: "CACHE",
        encoding: "utf8",
      });
      await cap.Plugins.Share.share({
        title: safeName,
        url: written.uri,
        dialogTitle: `Сохранить или отправить ${safeName}`,
      });
      return true;
    } catch (err) {
      if (err && /cancel|dismiss|abort/i.test(String(err.message || err))) return false;
      console.error("Mobile export error:", err);
      showToast(`Ошибка экспорта: ${(err && err.message) || err}`);
      return false;
    }
  }

  const blob = new Blob([text], { type: mime });
  const url = URL.createObjectURL(blob);
  const a = document.createElement("a");
  a.href = url;
  a.download = filename;
  a.style.display = "none";
  document.body.appendChild(a);
  a.click();
  a.remove();
  setTimeout(() => URL.revokeObjectURL(url), 60000);
  return true;
}

async function triggerPrint() {
  const cap = window.Capacitor;
  const isCapNative = Boolean(
    cap && typeof cap.isNativePlatform === "function" && cap.isNativePlatform()
  );
  if (isCapNative) {
    const nativePrint = cap.Plugins && cap.Plugins.XylokilnPrint;
    if (nativePrint && typeof nativePrint.printPage === "function") {
      try {
        const title = ($("topbar_title") && $("topbar_title").textContent) || "Карта сушки";
        await nativePrint.printPage({ jobName: `Xylokiln — ${title}` });
      } catch (err) {
        if (err && /cancel/i.test(String(err.message || err))) return;
        console.error("Android print error:", err);
        showToast(`Ошибка печати: ${(err && err.message) || err}`);
      }
      return;
    }
    showToast("Печать недоступна в этой сборке Android — используйте экспорт CSV/JSON");
    return;
  }
  window.print();
}

function showEasterCard() {
  const q = EASTER_QUOTES[state.quoteIdx % EASTER_QUOTES.length];
  $("easter_quote").innerHTML = `${esc(q)}${BLEP_CAT_SVG}`;
  $("easter_meta").textContent = `Xylokiln ${CORE_VERSION} · local physics core`;
  $("easter_modal").classList.add("open");
}

function bindEasterTrigger(el) {
  if (!el) return;
  el.addEventListener("click", () => {
    state.easterClicks += 1;
    clearTimeout(state.easterTimer);
    state.easterTimer = setTimeout(() => { state.easterClicks = 0; }, 4000);
    if (state.easterClicks >= 7) {
      state.easterClicks = 0;
      state.quoteIdx = Math.floor(Math.random() * EASTER_QUOTES.length);
      showEasterCard();
    }
  });
}

async function registerSw() {
  if (isNativeApp()) return;
  if (!("serviceWorker" in navigator)) return;
  try {
    const hadController = Boolean(navigator.serviceWorker.controller);
    const reg = await navigator.serviceWorker.register("./sw.js", { updateViaCache: "none" });
    document.addEventListener("visibilitychange", () => {
      if (document.visibilityState === "visible") reg.update().catch(() => {});
    });
    let swReloading = false;
    const showUpdate = (worker) => {
      $("update_banner").classList.add("show");
      $("btn_apply_update").onclick = () => {
        const hasActive = state.runs.some((r) => r.status === "active");
        if (hasActive && !window.confirm("Есть активная партия. Убедитесь, что текущий замер записан. Перезагрузить приложение для обновления?")) {
          return;
        }
        worker.postMessage({ type: "SKIP_WAITING" });
      };
    };
    if (reg.waiting) showUpdate(reg.waiting);
    reg.addEventListener("updatefound", () => {
      const nw = reg.installing;
      if (!nw) return;
      nw.addEventListener("statechange", () => {
        if (nw.state === "installed" && navigator.serviceWorker.controller) {
          showUpdate(nw);
        }
      });
    });
    navigator.serviceWorker.addEventListener("controllerchange", () => {
      if (!hadController || swReloading) return;
      swReloading = true;
      window.location.reload();
    });
  } catch (_) {}
}

async function init() {
  if (!window.indexedDB || !window.Promise || !window.fetch) {
    $("app_shell").style.display = "none";
    $("unsupported_box").style.display = "block";
    return;
  }

  if (navigator.storage && navigator.storage.persist) {
    navigator.storage.persist().catch(() => {});
  }

  setDbEventHandler((_type, msg) => showToast(msg));
  if ($("btn_print")) {
    $("btn_print").onclick = () => { triggerPrint(); };
  }
  // Скрытая карточка активна только в Настройках
  bindEasterTrigger($("settings_ver_pill"));
  if ($("btn_close_easter")) $("btn_close_easter").onclick = () => $("easter_modal").classList.remove("open");
  document.addEventListener("keydown", (ev) => {
    if (ev.key === "Escape" && $("easter_modal") && $("easter_modal").classList.contains("open")) {
      $("easter_modal").classList.remove("open");
    }
  });
  if ($("btn_next_quote")) {
    $("btn_next_quote").onclick = () => {
      state.quoteIdx = (state.quoteIdx + 1) % EASTER_QUOTES.length;
      showEasterCard();
    };
  }

  // Загружаем read-only пакет USDA и проверяем реальный SHA-256 по сырым байтам
  const [packRes, sigRes] = await Promise.all([
    fetch("./packs/xylokiln_usda_base_v1.json"),
    fetch("./packs/xylokiln_usda_base_v1.sig.json"),
  ]);
  if (!packRes.ok || !sigRes.ok) {
    throw new Error("Не удалось загрузить базовый пакет режимов USDA");
  }
  const packBuf = await packRes.arrayBuffer();
  const sigMeta = await sigRes.json();
  if (!sigMeta || typeof sigMeta.sha256 !== "string" || !/^[0-9a-f]{64}$/i.test(sigMeta.sha256)) {
    throw new Error("Манифест пакета USDA не содержит корректный SHA-256.");
  }
  let verifiedSha = sigMeta.sha256;
  if (globalThis.isSecureContext && globalThis.crypto && globalThis.crypto.subtle) {
    const digest = await globalThis.crypto.subtle.digest("SHA-256", packBuf);
    const actualSha = Array.from(new Uint8Array(digest))
      .map((b) => b.toString(16).padStart(2, "0"))
      .join("");
    if (actualSha !== sigMeta.sha256.toLowerCase()) {
      throw new Error("Контрольная сумма SHA-256 пакета режимов USDA не совпадает — файл повреждён.");
    }
    verifiedSha = actualSha;
    state.packSha256Status = "verified";
  } else {
    state.packSha256Status = "insecure_context";
  }
  state.basePack = JSON.parse(new TextDecoder("utf-8").decode(packBuf));
  state.packSha256 = verifiedSha;

  state.settings = await loadSettings();
  state.profiles = await ensureSeedProfiles();
  state.runs = await getAllStore("runs");
  state.customSchedules = await getAllStore("custom_schedules");

  applyTheme(state.settings.theme);
  $("set_currency").value = state.settings.currency || "BYN";
  $("cy_fuel_price").value = state.settings.fuel_price;
  $("cy_elec_price").value = state.settings.electricity_price;
  $("cy_boiler_eff").value = Math.round((state.settings.boiler_efficiency || 0.78) * 100);

  const shortHash = String(state.packSha256).slice(0, 12);
  $("sb_ver_trigger").textContent = `Xylokiln v${CORE_VERSION}`;
  $("settings_ver_pill").textContent = `v${CORE_VERSION}`;
  $("sb_pack_hash").textContent = `Пакет: ${state.basePack.pack_id} v${state.basePack.pack_version} (${shortHash})`;
  $("sb_pack_info").textContent = `${state.basePack.pack_id} · ${(state.basePack.schedules || []).length} реж.`;
  const shaStatusTxt = state.packSha256Status === "verified"
    ? "SHA-256 проверен"
    : "SHA-256 не проверен (HTTP — откройте через HTTPS или localhost)";
  $("set_pack_meta").textContent =
    `Ядро: v${CORE_VERSION} · Схема БД: v${DB_SCHEMA_VERSION} · Пакет: ${state.basePack.pack_id} v${state.basePack.pack_version} ` +
    `(${(state.basePack.schedules || []).length} режимов, valid_from ${state.basePack.valid_from}, ${shaStatusTxt}: ${shortHash}…)`;

  populateSpeciesSelects();
  populateFuelSelect();
  populateProfilesSelect();
  refreshCycleScheduleOptions();

  // Навигация
  document.querySelectorAll("[data-view]").forEach((btn) => {
    btn.addEventListener("click", () => switchView(btn.dataset.view));
  });

  // Степперы (- / +)
  document.querySelectorAll(".stepper button").forEach((btn) => {
    btn.addEventListener("click", () => {
      const inp = $(btn.dataset.target);
      if (!inp) return;
      const step = Number(btn.dataset.step);
      const min = inp.min !== "" ? Number(inp.min) : -Infinity;
      const max = inp.max !== "" ? Number(inp.max) : Infinity;
      const next = Math.max(min, Math.min(max, (Number(inp.value) || 0) + step));
      inp.value = String(next);
      inp.dispatchEvent(new Event("change"));
    });
  });

  // Защита числовых полей от случайного изменения колесом мыши при прокрутке
  document.addEventListener("wheel", () => {
    const el = document.activeElement;
    if (el && el.tagName === "INPUT" && el.type === "number") el.blur();
  }, { passive: true });

  const debounce = (fn, ms = 250) => {
    let t = null;
    return (...args) => {
      clearTimeout(t);
      t = setTimeout(() => fn(...args), ms);
    };
  };
  const liveCycle = debounce(() => calcCycle(), 250);
  const liveThick = debounce(() => {
    const v = Number($("cy_thick").value);
    if (Number.isFinite(v) && v >= 5 && v <= 300) {
      refreshCycleScheduleOptions();
      calcCycle();
    }
  }, 250);

  // События экрана 1 (Цикл)
  if ($("btn_edit_active_profile")) {
    $("btn_edit_active_profile").onclick = () => {
      const cur = getSelectedProfile();
      openProfileDialog(cur, { selectOnSave: !cur });
    };
  }
  ["cy_species", "cy_thick"].forEach((id) => {
    $(id).addEventListener("change", () => { refreshCycleScheduleOptions(); calcCycle(); });
  });
  $("cy_thick").addEventListener("input", liveThick);
  const updateEnvSummary = () => {
    const el = $("cy_env_summary");
    if (!el) return;
    const ti = $("cy_tinit").value || "10";
    const ta = $("cy_tamb").value || "5";
    const rh = $("cy_rhamb").value || "75";
    const vto = $("cy_cond").checked ? "ВТО вкл." : "без ВТО";
    el.textContent = `${ti} °C · улица ${ta} °C / ${rh}% · ${vto}`;
  };
  updateEnvSummary();

  const SEASON_PRESETS = {
    winter: { tinit: -5, tamb: -10, rhamb: 80, label: "Зима" },
    spring: { tinit: 10, tamb: 5, rhamb: 75, label: "Весна–Осень" },
    summer: { tinit: 20, tamb: 22, rhamb: 65, label: "Лето" },
  };
  if ($("cy_season_chips")) {
    $("cy_season_chips").querySelectorAll("[data-season]").forEach((btn) => {
      btn.onclick = () => {
        const p = SEASON_PRESETS[btn.dataset.season];
        if (!p) return;
        $("cy_tinit").value = String(p.tinit);
        $("cy_tamb").value = String(p.tamb);
        $("cy_rhamb").value = String(p.rhamb);
        $("cy_season_chips").querySelectorAll("[data-season]").forEach((b) => b.classList.toggle("active", b === btn));
        updateEnvSummary();
        calcCycle();
        showToast(`Условия: ${p.label}`);
      };
    });
  }

  ["cy_profile", "cy_vol", "cy_tinit", "cy_w0", "cy_w1", "cy_tamb", "cy_rhamb", "cy_sched", "cy_cond"].forEach((id) => {
    $(id).addEventListener("change", () => {
      if (id === "cy_tinit" || id === "cy_tamb" || id === "cy_rhamb" || id === "cy_cond") updateEnvSummary();
      calcCycle();
    });
  });
  ["cy_vol", "cy_tinit", "cy_w0", "cy_w1", "cy_tamb", "cy_rhamb"].forEach((id) => {
    $(id).addEventListener("input", () => {
      if (id === "cy_tinit" || id === "cy_tamb" || id === "cy_rhamb") updateEnvSummary();
      const raw = $(id).value;
      if (raw !== "" && Number.isFinite(Number(raw))) liveCycle();
    });
  });
  ["cy_fuel_price", "cy_elec_price", "cy_boiler_eff"].forEach((id) => {
    $(id).addEventListener("input", () => {
      const raw = $(id).value;
      if (raw !== "" && Number.isFinite(Number(raw))) liveCycle();
    });
  });
  ["cy_fuel", "cy_fuel_price", "cy_elec_price", "cy_boiler_eff"].forEach((id) => {
    $(id).addEventListener("change", async () => {
      const clean = sanitizeSettings({
        fuel_type: $("cy_fuel").value,
        fuel_price: Number($("cy_fuel_price").value),
        electricity_price: Number($("cy_elec_price").value),
        boiler_efficiency: Number($("cy_boiler_eff").value) / 100.0,
      });
      if (clean.fuel_type !== undefined) state.settings.fuel_type = clean.fuel_type;
      if (clean.fuel_price !== undefined) state.settings.fuel_price = clean.fuel_price;
      else $("cy_fuel_price").value = state.settings.fuel_price;
      if (clean.electricity_price !== undefined) state.settings.electricity_price = clean.electricity_price;
      else $("cy_elec_price").value = state.settings.electricity_price;
      if (clean.boiler_efficiency !== undefined) state.settings.boiler_efficiency = clean.boiler_efficiency;
      else $("cy_boiler_eff").value = Math.round((state.settings.boiler_efficiency || 0.78) * 100);
      await Promise.all([
        saveSetting("fuel_type", state.settings.fuel_type),
        saveSetting("fuel_price", state.settings.fuel_price),
        saveSetting("electricity_price", state.settings.electricity_price),
        saveSetting("boiler_efficiency", state.settings.boiler_efficiency),
      ]);
      calcCycle();
    });
  });
  $("btn_freeze_run").onclick = freezeRunToJournal;
  $("btn_export_csv").onclick = exportCycleCsv;
  $("btn_new_from_cycle").onclick = () => switchView("cycle");
  $("btn_to_shrinkage").onclick = () => {
    state.shMode = "green_to_dry";
    $("sh_mode_seg").querySelectorAll("button").forEach((b) => b.classList.toggle("active", b.dataset.mode === state.shMode));
    $("sh_sp").value = $("cy_species").value;
    $("sh_thick").value = $("cy_thick").value;
    $("sh_w0").value = $("cy_w0").value;
    $("sh_w1").value = $("cy_w1").value;
    $("sh_vol").value = $("cy_vol").value;
    calcShrinkageUi();
    switchView("shrinkage");
  };

  // Подвкладки экрана 3 (Психрометр / Справочник / Свой режим)
  const switchSchedTab = (tabName) => {
    if ($("sched_subtabs")) {
      $("sched_subtabs").querySelectorAll("[data-sched-tab]").forEach((btn) => {
        const act = btn.dataset.schedTab === tabName;
        btn.classList.toggle("active", act);
        btn.setAttribute("aria-selected", act ? "true" : "false");
      });
    }
    document.querySelectorAll("[data-sched-pane]").forEach((pane) => {
      pane.hidden = pane.dataset.schedPane !== tabName;
    });
  };
  if ($("sched_subtabs")) {
    $("sched_subtabs").querySelectorAll("[data-sched-tab]").forEach((btn) => {
      btn.onclick = () => switchSchedTab(btn.dataset.schedTab);
    });
  }

  // События экрана 3 (Психрометрия + Режимы + Конструктор)
  const livePsychro = debounce(() => calcPsychroUi(), 220);
  const liveSched = debounce(() => calcScheduleBrowser(), 220);
  ["ps_td", "ps_tw", "ps_mc", "ps_sp"].forEach((id) => $(id).addEventListener("change", calcPsychroUi));
  ["ps_td", "ps_tw", "ps_mc"].forEach((id) => {
    $(id).addEventListener("input", () => {
      const raw = $(id).value;
      if (raw !== "" && Number.isFinite(Number(raw))) livePsychro();
    });
  });
  ["sc_sp", "sc_th", "sc_mc", "sc_code"].forEach((id) => $(id).addEventListener("change", calcScheduleBrowser));
  ["sc_th", "sc_mc"].forEach((id) => {
    $(id).addEventListener("input", () => {
      const raw = $(id).value;
      if (raw !== "" && Number.isFinite(Number(raw))) liveSched();
    });
  });
  $("cs_sp").addEventListener("change", renderCustomEditor);
  $("btn_clone_sched").onclick = () => {
    const sched = selectActiveSchedule(allSchedules(), $("sc_sp").value, Number($("sc_th").value) / 1000.0, { schedule_code: $("sc_code").value || null });
    if (!sched) return;
    $("cs_code").value = `${sched.code}-MY`;
    $("cs_name").value = `${sched.name} (цеховой)`;
    $("cs_sp").value = sched.species_group;
    $("cs_tmax").value = String(Math.round(sched.thickness_max_m * 1000));
    state.csSteps = sched.steps.map((st, i) => ({
      step_order: i + 1,
      mc_from_pct: Math.round(st.mc_from_ratio * 100),
      mc_to_pct: Math.round(st.mc_to_ratio * 100),
      td_c: Number(kToC(st.dry_bulb_k).toFixed(1)),
      tw_c: Number(kToC(st.wet_bulb_k).toFixed(1)),
      v: Number(st.air_velocity_m_s.toFixed(1)),
    }));
    renderCustomEditor();
    switchSchedTab("custom");
    showToast("Режим скопирован в «Свой режим»");
  };
  $("btn_cs_add_step").onclick = () => {
    const last = state.csSteps[state.csSteps.length - 1] || { mc_to_pct: 20, td_c: 70, tw_c: 55, v: 2.0 };
    state.csSteps.push({
      step_order: state.csSteps.length + 1,
      mc_from_pct: last.mc_to_pct,
      mc_to_pct: Math.max(6, last.mc_to_pct - 6),
      td_c: last.td_c + 4,
      tw_c: last.tw_c,
      v: last.v,
    });
    renderCustomEditor();
  };
  $("btn_cs_save").onclick = async () => {
    setErr("cs_err", "");
    const code = ($("cs_code").value || "").trim();
    const name = ($("cs_name").value || "").trim();
    if (!code || !name) {
      setErr("cs_err", "Укажите код и название пользовательского режима.");
      return;
    }
    const sp = $("cs_sp").value;
    if (!Object.prototype.hasOwnProperty.call(SPECIES_LABELS, sp)) {
      setErr("cs_err", "Выберите допустимую породу древесины.");
      return;
    }
    const tmaxMm = Number($("cs_tmax").value);
    if (!(Number.isFinite(tmaxMm) && tmaxMm >= 10 && tmaxMm <= 300)) {
      setErr("cs_err", "Максимальная толщина должна быть от 10 до 300 мм.");
      return;
    }
    try {
      const nowIso = new Date().toISOString();
      const steps = state.csSteps.map((st, idx) => {
        const tdK = cToK(Number(st.td_c));
        const twK = cToK(Number(st.tw_c));
        const ps = psychrometricState(tdK, twK);
        const emc = emcHailwoodHorrobin(ps.dry_bulb_k, ps.rh_ratio);
        return {
          step_order: idx + 1,
          mc_from_ratio: Number(st.mc_from_pct) / 100.0,
          mc_to_ratio: Number(st.mc_to_pct) / 100.0,
          dry_bulb_k: tdK,
          wet_bulb_k: twK,
          emc_ratio: emc,
          air_velocity_m_s: Number(st.v),
        };
      });
      const sched = validateAndNormalizeSchedule({
        schedule_uuid: makeUuid(),
        code,
        name,
        jurisdiction: "CUSTOM",
        species_group: sp,
        thickness_min_m: 0.010,
        thickness_max_m: tmaxMm / 1000.0,
        doc_code: "USER",
        doc_edition: "custom",
        verified: false,
        updated_at: nowIso,
        steps,
      }, nowIso);
      await putItem("custom_schedules", sched);
      state.customSchedules = await getAllStore("custom_schedules");
      populateSpeciesSelects();
      refreshCycleScheduleOptions();
      calcScheduleBrowser();
      renderCustomEditor();
      showToast(`Пользовательский режим ${code} сохранён`);
    } catch (e) {
      setErr("cs_err", e.message);
    }
  };

  // События экрана 4 (Усушка)
  $("sh_mode_seg").querySelectorAll("button").forEach((b) => {
    b.onclick = () => {
      state.shMode = b.dataset.mode;
      $("sh_mode_seg").querySelectorAll("button").forEach((x) => x.classList.toggle("active", x === b));
      calcShrinkageUi();
    };
  });
  const liveShrink = debounce(() => calcShrinkageUi(), 250);
  ["sh_sp", "sh_cut", "sh_thick", "sh_width", "sh_len", "sh_vol", "sh_w0", "sh_w1"].forEach((id) => {
    $(id).addEventListener("change", calcShrinkageUi);
  });
  ["sh_thick", "sh_width", "sh_len", "sh_vol", "sh_w0", "sh_w1"].forEach((id) => {
    $(id).addEventListener("input", () => {
      const raw = $(id).value;
      if (raw !== "" && Number.isFinite(Number(raw))) liveShrink();
    });
  });

  // События экрана 5 (Настройки)
  const setTheme = async (t) => {
    state.settings.theme = t;
    applyTheme(t);
    await saveSetting("theme", t);
  };
  $("set_theme_seg").querySelectorAll("button").forEach((b) => {
    b.onclick = () => setTheme(b.dataset.theme);
  });
  if (window.matchMedia) {
    const mq = window.matchMedia("(prefers-color-scheme: dark)");
    const onSysTheme = () => {
      if (!state.settings || state.settings.theme === "auto") applyTheme("auto");
    };
    if (typeof mq.addEventListener === "function") mq.addEventListener("change", onSysTheme);
  }
  const updateCurrencyChips = () => {
    const cur = String(state.settings.currency || "BYN").trim().toUpperCase();
    if ($("set_curr_chips")) {
      $("set_curr_chips").querySelectorAll("[data-curr]").forEach((b) => {
        b.classList.toggle("active", b.dataset.curr === cur);
      });
    }
  };
  const applyCurrency = async (rawVal) => {
    const val = String(rawVal || "").trim() || "BYN";
    state.settings.currency = val;
    $("set_currency").value = val;
    updateCurrencyChips();
    await saveSetting("currency", val);
    calcCycle();
    showToast(`Валюта: ${val}`);
  };
  updateCurrencyChips();
  $("set_currency").addEventListener("change", () => applyCurrency($("set_currency").value));
  if ($("set_curr_chips")) {
    $("set_curr_chips").querySelectorAll("[data-curr]").forEach((b) => {
      b.onclick = () => applyCurrency(b.dataset.curr);
    });
  }
  // Закрываемая выделяшка про хранилище iOS Safari
  const iosHint = $("ios_storage_hint");
  if (iosHint) {
    if (readPref("hide_ios_hint") === "1") {
      iosHint.hidden = true;
    }
    if ($("btn_hide_ios_hint")) {
      $("btn_hide_ios_hint").onclick = () => {
        iosHint.hidden = true;
        writePref("hide_ios_hint", "1");
      };
    }
  }

  // Сортировка профилей и возврат базовых
  if ($("prof_sort")) {
    $("prof_sort").value = getProfileSortMode();
    $("prof_sort").addEventListener("change", () => {
      writePref("prof_sort", $("prof_sort").value);
      populateProfilesSelect();
      renderProfilesSettings();
    });
  }
  if ($("btn_restore_defaults")) {
    $("btn_restore_defaults").onclick = async () => {
      const byId = new Map(state.profiles.map((p) => [p.profile_uuid, p]));
      const missingCount = DEFAULT_PROFILES.filter((d) => !byId.has(d.profile_uuid)).length;
      const modifiedCount = DEFAULT_PROFILES.filter((d) => {
        const cur = byId.get(d.profile_uuid);
        return cur && isDefaultProfileModified(cur, d);
      }).length;

      if (missingCount === 0 && modifiedCount === 0) {
        showToast("Все базовые профили уже в исходном состоянии");
        return;
      }

      let resetModified = false;
      if (modifiedCount > 0) {
        const msg = missingCount > 0
          ? "Восстановить удалённые базовые профили и сбросить изменённые базовые к исходным значениям?\nПользовательские камеры не пострадают."
          : "Сбросить изменённые базовые профили к исходным заводским значениям?\nПользовательские камеры не пострадают.";
        if (!window.confirm(msg)) return;
        resetModified = true;
      }

      const res = await restoreDefaultProfiles({ resetModified });
      state.profiles = res.profiles;
      populateProfilesSelect();
      renderProfilesSettings();
      calcCycle();
      showToast(resetModified ? "Базовые профили восстановлены и сброшены" : "Удалённые базовые профили восстановлены");
    };
  }

  // GUI-диалог профиля сушильной камеры (закрытие только кнопками или Esc)
  const pfDlg = $("profile_dialog");
  $("btn_add_profile").onclick = () => openProfileDialog(null);
  $("btn_pf_close").onclick = () => closeDialog(pfDlg);
  $("btn_pf_cancel").onclick = () => closeDialog(pfDlg);
  $("btn_pf_delete").onclick = async () => {
    if (!editingProfileUuid) return;
    const p = state.profiles.find((x) => x.profile_uuid === editingProfileUuid);
    if (!p) return;
    const isBuiltin = isBuiltinProfile(p.profile_uuid);
    const msg = isBuiltin
      ? `Удалить базовый профиль «${p.name}»?\nЕго всегда можно вернуть кнопкой «Вернуть базовые».`
      : `Удалить профиль камеры «${p.name}»?`;
    if (!window.confirm(msg)) return;
    await deleteItem("profiles", p.profile_uuid);
    state.profiles = await getAllStore("profiles");
    populateProfilesSelect();
    renderProfilesSettings();
    calcCycle();
    closeDialog(pfDlg);
    showToast("Профиль удалён");
  };
  $("btn_pf_reset").onclick = () => {
    const def = DEFAULT_PROFILES.find((d) => d.profile_uuid === editingProfileUuid);
    if (!def) return;
    $("pf_name").value = def.name;
    $("pf_vol").value = String(def.chamber_volume_m3);
    $("pf_tmax").value = String(Math.round(kToC(def.max_temp_k)));
    $("pf_vel").value = String(def.air_velocity_m_s);
    $("pf_k").value = Number(def.calibration_k).toFixed(2);
    $("pf_boiler").value = def.boiler_power_w ? String(Math.round(def.boiler_power_w / 1000)) : "";
    $("pf_fan").value = Number.isFinite(def.fan_power_w) ? String(Number((def.fan_power_w / 1000).toFixed(1))) : "9";
    $("pf_humid").value = def.humidification || "steam";
    $("pf_vfd").checked = Boolean(def.has_vfd);
    setErr("pf_err", "");
    showToast("Значения сброшены — нажмите «Сохранить»");
  };

  $("pf_form").addEventListener("submit", async (ev) => {
    ev.preventDefault();
    setErr("pf_err", "");
    const name = ($("pf_name").value || "").trim().replace(/\s+/g, " ");
    if (!name) {
      setErr("pf_err", "Укажите название камеры.");
      $("pf_name").focus();
      return;
    }
    const normName = normalizeProfileName(name);
    const dup = state.profiles.find(
      (p) => p.profile_uuid !== editingProfileUuid && normalizeProfileName(p.name) === normName
    );
    if (dup) {
      setErr("pf_err", `Камера «${dup.name}» уже существует — задайте уникальное название.`);
      $("pf_name").focus();
      return;
    }

    const vol = Number($("pf_vol").value);
    const tmax = Number($("pf_tmax").value);
    const vel = Number($("pf_vel").value);
    const kVal = Number($("pf_k").value);
    const boilerRaw = ($("pf_boiler").value || "").trim();
    const boilerKw = boilerRaw === "" ? null : Number(boilerRaw);
    const fanRaw = ($("pf_fan").value || "").trim();
    const fanKw = fanRaw === "" ? 0 : Number(fanRaw);
    const humid = $("pf_humid").value;
    const hasVfd = $("pf_vfd").checked;

    if (!(Number.isFinite(vol) && vol >= 1 && vol <= 5000)) {
      setErr("pf_err", "Объём загрузки должен быть от 1 до 5000 м³.");
      return;
    }
    if (!(Number.isFinite(tmax) && tmax >= 30 && tmax <= 200)) {
      setErr("pf_err", "Макс. температура Tmax должна быть от 30 до 200 °C.");
      return;
    }
    if (!(Number.isFinite(vel) && vel >= 0.2 && vel <= 15)) {
      setErr("pf_err", "Скорость воздуха должна быть от 0.2 до 15 м/с.");
      return;
    }
    if (!(Number.isFinite(kVal) && kVal >= 0.40 && kVal <= 2.50)) {
      setErr("pf_err", "Коэффициент k_кам должен быть в диапазоне 0.40..2.50.");
      return;
    }
    if (boilerKw !== null && !(Number.isFinite(boilerKw) && boilerKw >= 1 && boilerKw <= 20000)) {
      setErr("pf_err", "Мощность котла: оставьте пустой или укажите от 1 до 20000 кВт.");
      return;
    }
    if (!(Number.isFinite(fanKw) && fanKw >= 0 && fanKw <= 500)) {
      setErr("pf_err", "Мощность вентиляторов должна быть от 0 до 500 кВт.");
      return;
    }

    const nowIso = new Date().toISOString();
    const existing = editingProfileUuid
      ? state.profiles.find((p) => p.profile_uuid === editingProfileUuid)
      : null;

    let kHistory = existing && Array.isArray(existing.k_history) ? existing.k_history.slice(-99) : [];
    if (existing && Math.abs((Number(existing.calibration_k) || 1.0) - kVal) > 1e-6) {
      kHistory.push({
        ts_utc: nowIso,
        old_k: Number(existing.calibration_k) || 1.0,
        new_k: kVal,
        run_uuid: null,
        batch_code: "",
        note: "Правка в форме профиля",
      });
    }

    const prof = existing
      ? {
          ...existing,
          name,
          chamber_volume_m3: vol,
          max_temp_k: cToK(tmax),
          air_velocity_m_s: vel,
          boiler_power_w: boilerKw === null ? null : Math.round(boilerKw * 1000),
          fan_power_w: Math.round(fanKw * 1000),
          has_vfd: hasVfd,
          humidification: humid,
          calibration_k: kVal,
          k_history: kHistory,
          updated_at: nowIso,
        }
      : {
          profile_uuid: makeUuid(),
          vendor: "Цех",
          model_code: `K-${Math.round(vol)}`,
          name,
          chamber_volume_m3: vol,
          max_temp_k: cToK(tmax),
          air_velocity_m_s: vel,
          boiler_power_w: boilerKw === null ? null : Math.round(boilerKw * 1000),
          fan_power_w: Math.round(fanKw * 1000),
          has_vfd: hasVfd,
          vfd_low_mc_factor: 0.70,
          humidification: humid,
          enclosure_u_w_m2_k: 0.75,
          calibration_k: kVal,
          pinned: false,
          k_history: [],
          updated_at: nowIso,
          notes: "",
        };

    await putItem("profiles", prof);
    state.profiles = await getAllStore("profiles");
    populateProfilesSelect();
    if (selectProfileAfterSave) {
      $("cy_profile").value = prof.profile_uuid;
    }
    renderProfilesSettings();
    calcCycle();
    closeDialog(pfDlg);
    showToast(existing ? "Профиль камеры обновлён" : "Профиль камеры добавлен");
  });

  // GUI-диалог редактирования замера (закрытие только кнопками или Esc)
  const mdDlg = $("meas_dialog");
  $("btn_md_close").onclick = () => closeDialog(mdDlg);
  $("btn_md_cancel").onclick = () => closeDialog(mdDlg);
  $("md_form").addEventListener("submit", async (ev) => {
    ev.preventDefault();
    setErr("md_err", "");
    if (!editingMeasCtx) return;
    const run = state.runs.find((r) => r.run_uuid === editingMeasCtx.runUuid);
    const m = run && run.measurements ? run.measurements.find((x) => x.measurement_uuid === editingMeasCtx.measUuid) : null;
    if (!run || !m) {
      closeDialog(mdDlg);
      return;
    }
    const vals = [];
    if (editingMeasCtx.useFallback) {
      const fb = parseFallbackProbeList($("md_probes") ? $("md_probes").value : "");
      if (!fb.ok || !fb.values.length || fb.values.some((v) => !(v >= 0.1 && v <= 300))) {
        setErr("md_err", "Укажите корректные пробы от 0.1 до 300% через «;» или пробел (десятичная запятая допускается).");
        return;
      }
      vals.push(...fb.values);
    } else {
      for (let i = 1; i <= 8; i += 1) {
        const el = $("md_s" + i);
        const parsed = parseStrictDecimal(el ? el.value : "");
        if (parsed.empty) continue;
        if (!parsed.ok || !(parsed.value >= 0.1 && parsed.value <= 300)) {
          setErr("md_err", `Проба S${i}: укажите корректное число от 0.1 до 300%.`);
          return;
        }
        vals.push(parsed.value);
      }
      if (!vals.length) {
        setErr("md_err", "Введите влажность хотя бы одной пробы (S1…S8).");
        return;
      }
    }
    const elParsed = parseStrictDecimal($("md_elapsed") ? $("md_elapsed").value : "");
    if (!elParsed.ok || !(elParsed.value >= 0 && elParsed.value <= 50000)) {
      setErr("md_err", "Время от старта должно быть числом от 0 до 50000 ч.");
      return;
    }
    const elapsedH = elParsed.value;
    const method = $("md_method").value || "pin";
    const summary = summarizeProbes(vals, null, { method });
    const nowIso = new Date().toISOString();
    m.method = method;
    m.probes = vals;
    m.elapsed_h = elapsedH;
    m.measured_mc_pct = summary.mean_mc_pct;
    m.min_mc_pct = summary.min_mc_pct;
    m.max_mc_pct = summary.max_mc_pct;
    m.spread_mc_pct = summary.spread_mc_pct;
    m.outliers = summary.outliers;
    m.pin_above_fsp_warning = summary.pin_above_fsp_warning;
    m.note = ($("md_note").value || "").trim();
    m.updated_at = nowIso;
    recomputeRunJumpWarnings(run.measurements, run.mc_start_pct);
    run.updated_at = nowIso;
    await putItem("runs", run);
    state.runs = await getAllStore("runs");
    renderJournal();
    closeDialog(mdDlg);
    showToast("Замер исправлен");
  });
  const renderLastBackupMeta = () => {
    const el = $("set_last_backup");
    if (!el) return;
    const iso = readPref("last_backup_iso", "");
    if (!iso) {
      el.textContent = "Последний бэкап JSON: ещё не сохранялся";
      return;
    }
    const dt = new Date(iso);
    const label = Number.isFinite(dt.getTime())
      ? dt.toLocaleString("ru-RU", { year: "numeric", month: "2-digit", day: "2-digit", hour: "2-digit", minute: "2-digit" })
      : iso.slice(0, 16).replace("T", " ");
    el.textContent = `Последний бэкап JSON: ${label}`;
  };
  renderLastBackupMeta();

  async function exportBackupJson() {
    const dump = await exportUserDatabase({
      core_version: CORE_VERSION,
      pack_id: state.basePack.pack_id,
      pack_sha256: state.packSha256,
    });
    const nowIso = new Date().toISOString();
    const d = nowIso.slice(0, 10);
    const saved = await downloadText(`xylokiln_backup_${d}.json`, JSON.stringify(dump, null, 2), "application/json");
    if (!saved) return;
    writePref("last_backup_iso", nowIso);
    renderLastBackupMeta();
    showToast("Резервная копия сохранена");
  }
  window.__wcExportBackup = exportBackupJson;

  $("btn_export_db").onclick = () => { exportBackupJson(); };
  $("inp_import_db").onchange = async (ev) => {
    const f = ev.target.files && ev.target.files[0];
    if (!f) return;
    try {
      const txt = await f.text();
      const res = await importUserDatabaseMerge(txt);
      state.settings = await loadSettings();
      state.profiles = await ensureSeedProfiles();
      state.runs = await getAllStore("runs");
      state.customSchedules = await getAllStore("custom_schedules");
      applyTheme(state.settings.theme);
      $("set_currency").value = state.settings.currency;
      updateCurrencyChips();
      if (FUEL_PRESETS[state.settings.fuel_type]) $("cy_fuel").value = state.settings.fuel_type;
      $("cy_fuel_price").value = state.settings.fuel_price;
      $("cy_elec_price").value = state.settings.electricity_price;
      $("cy_boiler_eff").value = Math.round((state.settings.boiler_efficiency || 0.78) * 100);
      populateSpeciesSelects();
      populateProfilesSelect();
      refreshCycleScheduleOptions();
      renderProfilesSettings();
      renderJournal();
      calcCycle();
      showToast(`Импорт (слияние): партий ${res.mergedRuns}, камер ${res.mergedProfiles}, режимов ${res.mergedSchedules}`);
      if (res.kConflicts && res.kConflicts.length) {
        const lines = res.kConflicts.map(
          (c) => `• ${c.name}: локальный k=${c.local_k.toFixed(3)} (сохранён) vs из файла k=${c.incoming_k.toFixed(3)}`
        );
        window.alert("Обнаружены отличия калибровки k_кам при импорте (локальные значения сохранены):\n" + lines.join("\n"));
      }
    } catch (e) {
      showToast("Ошибка импорта: " + e.message);
    } finally {
      ev.target.value = "";
    }
  };
  $("btn_copy_diag").onclick = async () => {
    const diag = {
      app: "Xylokiln",
      core_version: CORE_VERSION,
      db_schema_version: DB_SCHEMA_VERSION,
      pack_id: state.basePack.pack_id,
      pack_version: state.basePack.pack_version,
      pack_sha256: state.packSha256,
      pack_sha256_status: state.packSha256Status || "unknown",
      secure_context: Boolean(globalThis.isSecureContext),
      viewport: `${window.innerWidth}x${window.innerHeight}`,
      online: navigator.onLine,
      runs_count: state.runs.length,
      profiles_count: state.profiles.length,
      custom_schedules_count: state.customSchedules.length,
      last_error: state.lastError || null,
      ua: navigator.userAgent,
    };
    const text = JSON.stringify(diag, null, 2);
    if (navigator.clipboard && navigator.clipboard.writeText) {
      await navigator.clipboard.writeText(text);
      showToast("Диагностика скопирована в буфер");
    } else {
      window.prompt("Скопируйте диагностику:", text);
    }
  };

  // Тихий индикатор сети (ISA-101): в онлайне скрыт, в офлайне янтарный бейдж
  const updOnline = () => {
    const p = $("offline_pill");
    if (!p) return;
    if (navigator.onLine) {
      p.hidden = true;
    } else {
      p.hidden = false;
      p.textContent = "Офлайн";
      p.title = "Нет сети — приложение работает локально";
      p.className = "pill warn";
    }
  };
  window.addEventListener("online", updOnline);
  window.addEventListener("offline", updOnline);
  updOnline();

  // Первичный рендер всех экранов
  calcCycle();
  renderJournal();
  calcPsychroUi();
  calcScheduleBrowser();
  renderCustomEditor();
  calcShrinkageUi();
  renderProfilesSettings();
  registerSw();
}

init().catch((err) => {
  state.lastError = err && err.message ? err.message : String(err);
  if ($("sb_pack_hash")) $("sb_pack_hash").textContent = "Ошибка загрузки пакета";
  if ($("set_pack_meta")) $("set_pack_meta").textContent = "Ошибка запуска: " + state.lastError;
  setErr("cy_err", "Ошибка запуска: " + state.lastError);
});

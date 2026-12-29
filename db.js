import { cToK, psychrometricState } from "./core/psychrometrics.js";
import { emcHailwoodHorrobin } from "./core/emc.js";
import { SPECIES_LABELS } from "./core/shrinkage.js";

export const DB_NAME = "woodcalc_local_db";
export const DB_SCHEMA_VERSION = 2;
export const ALLOWED_BACKUP_APPS = new Set(["WoodCalc", "Xylokiln"]);

const MAX_IMPORT_BYTES = 10 * 1024 * 1024;
const MAX_K_HISTORY = 100;
const ALLOWED_SPECIES_GROUPS = new Set(Object.keys(SPECIES_LABELS));
const ALLOWED_SETTINGS_KEYS = new Set([
  "theme",
  "currency",
  "fuel_type",
  "fuel_price",
  "electricity_price",
  "boiler_efficiency",
]);
const FORBIDDEN_KEYS = new Set(["__proto__", "constructor", "prototype"]);

let dbPromise = null;
let dbEventHandler = null;

export function setDbEventHandler(fn) {
  dbEventHandler = typeof fn === "function" ? fn : null;
}

function emitDbEvent(type, message) {
  if (dbEventHandler) {
    try {
      dbEventHandler(type, message);
    } catch (_) {
      // ignore UI callback errors
    }
  }
}

export function makeUuid() {
  if (typeof crypto !== "undefined" && typeof crypto.randomUUID === "function") {
    return crypto.randomUUID();
  }
  const tpl = "xxxxxxxx-xxxx-4xxx-yxxx-xxxxxxxxxxxx";
  return tpl.replace(/[xy]/g, (c) => {
    const r = (Math.random() * 16) | 0;
    const v = c === "x" ? r : ((r & 0x3) | 0x8);
    return v.toString(16);
  });
}

export function fnv1aHex(str) {
  let h = 0x811c9dc5;
  for (let i = 0; i < str.length; i += 1) {
    h ^= str.charCodeAt(i);
    h = Math.imul(h, 0x01000193);
  }
  return (h >>> 0).toString(16).padStart(8, "0");
}

export async function sha256HexUtf8(str) {
  if (
    typeof globalThis === "undefined" ||
    !globalThis.crypto ||
    !globalThis.crypto.subtle ||
    typeof TextEncoder === "undefined"
  ) {
    return null;
  }
  const bytes = new TextEncoder().encode(str);
  const digest = await globalThis.crypto.subtle.digest("SHA-256", bytes);
  return Array.from(new Uint8Array(digest))
    .map((b) => b.toString(16).padStart(2, "0"))
    .join("");
}

export const DEFAULT_SETTINGS = {
  theme: "auto",
  currency: "BYN",
  fuel_type: "chips_wet",
  fuel_price: 45,
  electricity_price: 0.32,
  boiler_efficiency: 0.78,
};

export const DEFAULT_PROFILES = [
  {
    profile_uuid: "builtin-kiln-30-std",
    vendor: "Цеховая",
    model_code: "СК-30",
    name: "Пример: стандартная камера 30 м³ (пар)",
    chamber_volume_m3: 30,
    max_temp_k: cToK(90),
    air_velocity_m_s: 2.0,
    boiler_power_w: 180000,
    fan_power_w: 9000,
    has_vfd: false,
    vfd_low_mc_factor: 0.70,
    humidification: "steam",
    enclosure_u_w_m2_k: 0.75,
    calibration_k: 1.0,
    k_history: [],
    updated_at: "2026-01-01T00:00:00.000Z",
    notes: "Пример профиля (k=1,00) — перед пилотом создайте профиль реальной камеры",
  },
  {
    profile_uuid: "builtin-kiln-50-vfd",
    vendor: "Евро-класс",
    model_code: "K-50 VFD",
    name: "Пример: камера 50 м³ с ПЧ (форсунки)",
    chamber_volume_m3: 50,
    max_temp_k: cToK(85),
    air_velocity_m_s: 2.5,
    boiler_power_w: 260000,
    fan_power_w: 15000,
    has_vfd: true,
    vfd_low_mc_factor: 0.70,
    humidification: "spray",
    enclosure_u_w_m2_k: 0.60,
    calibration_k: 1.0,
    k_history: [],
    updated_at: "2026-01-01T00:00:00.000Z",
    notes: "Пример профиля с ПЧ (k=1,00) — перед пилотом создайте профиль реальной камеры",
  },
];

function stripDangerousKeys(val) {
  if (val === null || typeof val !== "object") return val;
  if (Array.isArray(val)) return val.map(stripDangerousKeys);
  const out = {};
  for (const [k, v] of Object.entries(val)) {
    if (FORBIDDEN_KEYS.has(k)) continue;
    out[k] = stripDangerousKeys(v);
  }
  return out;
}

function parseUtcMs(ts) {
  if (typeof ts !== "string" || !ts) return NaN;
  const ms = Date.parse(ts);
  return Number.isFinite(ms) ? ms : NaN;
}

function isNewerOrEqual(incomingTs, existingTs) {
  const inc = parseUtcMs(incomingTs);
  const ext = parseUtcMs(existingTs);
  if (Number.isFinite(inc) && Number.isFinite(ext)) return inc >= ext;
  if (Number.isFinite(inc) && !Number.isFinite(ext)) return true;
  return false;
}

function isStrictlyNewer(incomingTs, existingTs) {
  const inc = parseUtcMs(incomingTs);
  const ext = parseUtcMs(existingTs);
  if (Number.isFinite(inc) && Number.isFinite(ext)) return inc > ext;
  if (Number.isFinite(inc) && !Number.isFinite(ext)) return true;
  return false;
}

const VALID_RUN_STATUSES = new Set(["active", "completed", "aborted"]);
const VALID_METHODS = new Set(["pin", "oven", "controller"]);
const BASE_DEFAULT_TS = "2026-01-01T00:00:00.000Z";

export function sanitizeSettings(rawSettings) {
  const out = {};
  if (!rawSettings || typeof rawSettings !== "object") return out;
  for (const [k, v] of Object.entries(rawSettings)) {
    if (!ALLOWED_SETTINGS_KEYS.has(k)) continue;
    if (k === "theme") {
      if (v === "auto" || v === "light" || v === "dark") out[k] = v;
    } else if (k === "currency") {
      if (typeof v === "string" && v.trim().length >= 1 && v.trim().length <= 8) out[k] = v.trim();
    } else if (k === "fuel_type") {
      if (typeof v === "string" && v.trim().length >= 1 && v.trim().length <= 32) out[k] = v.trim();
    } else if (k === "fuel_price" || k === "electricity_price") {
      const n = Number(v);
      if (Number.isFinite(n) && n >= 0 && n <= 1e7) out[k] = n;
    } else if (k === "boiler_efficiency") {
      const n = Number(v);
      if (Number.isFinite(n) && n >= 0.20 && n <= 1.0) out[k] = n;
    }
  }
  return out;
}

export function validateAndNormalizeSchedule(sc, nowIso = new Date().toISOString()) {
  if (!sc || typeof sc !== "object" || typeof sc.schedule_uuid !== "string" || !sc.schedule_uuid.trim()) {
    throw new Error("Некорректная запись пользовательского режима в резервной копии");
  }
  const code = typeof sc.code === "string" ? sc.code.trim() : "";
  const name = typeof sc.name === "string" ? sc.name.trim() : "";
  if (!code || !name) {
    throw new Error(`Пользовательский режим ${sc.schedule_uuid} должен иметь код и название`);
  }
  if (typeof sc.species_group !== "string" || !ALLOWED_SPECIES_GROUPS.has(sc.species_group)) {
    throw new Error(`Недопустимая порода в пользовательском режиме ${code}`);
  }
  const thMin = sc.thickness_min_m !== undefined ? Number(sc.thickness_min_m) : 0.010;
  const thMax = sc.thickness_max_m !== undefined ? Number(sc.thickness_max_m) : 0.150;
  if (
    !(Number.isFinite(thMin) && thMin >= 0.005 && thMin <= 1.0) ||
    !(Number.isFinite(thMax) && thMax >= thMin && thMax <= 1.0)
  ) {
    throw new Error(`Недопустимый диапазон толщин в режиме ${code}`);
  }
  if (!Array.isArray(sc.steps) || sc.steps.length === 0) {
    throw new Error(`Пользовательский режим ${code} не содержит ступеней`);
  }
  const normSteps = sc.steps.map((st, idx) => {
    const mcFrom = Number(st.mc_from_ratio);
    const mcTo = Number(st.mc_to_ratio);
    const tdK = Number(st.dry_bulb_k);
    const twK = Number(st.wet_bulb_k);
    const vel = Number(st.air_velocity_m_s);
    if (
      !(Number.isFinite(mcFrom) && mcFrom >= 0 && mcFrom <= 3.0) ||
      !(Number.isFinite(mcTo) && mcTo >= 0 && mcTo <= mcFrom) ||
      !(Number.isFinite(tdK) && tdK >= 273.15 && tdK <= 473.15) ||
      !(Number.isFinite(twK) && twK >= 273.15 && twK <= tdK) ||
      !(Number.isFinite(vel) && vel >= 0.1 && vel <= 15.0)
    ) {
      throw new Error(`Недопустимые параметры ступени ${idx + 1} в режиме ${code}`);
    }
    const ps = psychrometricState(tdK, twK);
    const emcRatio = emcHailwoodHorrobin(ps.dry_bulb_k, ps.rh_ratio);
    return {
      ...st,
      step_order: Number.isFinite(Number(st.step_order)) ? Number(st.step_order) : idx + 1,
      mc_from_ratio: mcFrom,
      mc_to_ratio: mcTo,
      dry_bulb_k: tdK,
      wet_bulb_k: twK,
      air_velocity_m_s: vel,
      emc_ratio: emcRatio,
    };
  });
  return {
    ...sc,
    code,
    name,
    species_group: sc.species_group,
    thickness_min_m: thMin,
    thickness_max_m: thMax,
    updated_at: sc.updated_at || nowIso,
    steps: normSteps,
  };
}

export function migrateBackupV1ToV2(rawData) {
  const nowIso = new Date().toISOString();
  const data = stripDangerousKeys(rawData || {});

  const runs = [];
  if (Array.isArray(data.runs)) {
    for (const r of data.runs) {
      if (!r || typeof r !== "object" || typeof r.run_uuid !== "string" || !r.run_uuid.trim()) continue;
      const status = VALID_RUN_STATUSES.has(r.status) ? r.status : "active";
      const vol = Number(r.volume_m3);
      const thick = Number(r.thickness_mm);
      const planH = Number(r.planned_duration_h);
      if (
        (r.volume_m3 !== undefined && !(Number.isFinite(vol) && vol > 0 && vol <= 10000)) ||
        (r.thickness_mm !== undefined && !(Number.isFinite(thick) && thick > 0 && thick <= 1000)) ||
        (r.planned_duration_h !== undefined && !(Number.isFinite(planH) && planH > 0 && planH <= 50000))
      ) {
        throw new Error(`Недопустимые параметры партии ${r.batch_code || r.run_uuid}`);
      }
      if (r.actual_duration_h !== undefined && r.actual_duration_h !== null) {
        const actH = Number(r.actual_duration_h);
        if (!(Number.isFinite(actH) && actH > 0 && actH <= 50000)) {
          throw new Error(`Недопустимая фактическая длительность партии ${r.batch_code || r.run_uuid}`);
        }
      } else if (status === "completed") {
        throw new Error(`Завершённая партия ${r.batch_code || r.run_uuid} не содержит корректную фактическую длительность`);
      }
      if (r.actual_mc_end_pct !== undefined && r.actual_mc_end_pct !== null) {
        const actMc = Number(r.actual_mc_end_pct);
        if (!(Number.isFinite(actMc) && actMc > 0 && actMc <= 300)) {
          throw new Error(`Недопустимая конечная влажность партии ${r.batch_code || r.run_uuid}`);
        }
      }
      const measurements = Array.isArray(r.measurements)
        ? r.measurements.map((m) => {
            if (!m || typeof m !== "object") {
              throw new Error(`Повреждённый замер в партии ${r.batch_code || r.run_uuid}`);
            }
            const elH = Number(m.elapsed_h);
            const mcPct = Number(m.measured_mc_pct);
            if (!(Number.isFinite(elH) && elH >= 0 && elH <= 50000) || !(Number.isFinite(mcPct) && mcPct > 0 && mcPct <= 300)) {
              throw new Error(`Недопустимые значения замера в партии ${r.batch_code || r.run_uuid}`);
            }
            let normProbes = m.probes;
            if (m.probes !== undefined) {
              if (!Array.isArray(m.probes) || m.probes.length === 0) {
                throw new Error(`Некорректный список проб в замере партии ${r.batch_code || r.run_uuid}`);
              }
              normProbes = m.probes.map((pv) => {
                const n = Number(pv);
                if (!(Number.isFinite(n) && n > 0 && n <= 300)) {
                  throw new Error(`Недопустимое значение пробы в замере партии ${r.batch_code || r.run_uuid}`);
                }
                return n;
              });
            }
            const method = VALID_METHODS.has(m.method) ? m.method : "pin";
            return {
              ...m,
              measurement_uuid: m.measurement_uuid ? String(m.measurement_uuid) : makeUuid(),
              elapsed_h: elH,
              measured_mc_pct: mcPct,
              ...(normProbes !== undefined ? { probes: normProbes } : {}),
              method,
            };
          })
        : [];
      runs.push({
        ...r,
        status,
        updated_at: r.updated_at || r.finished_at || r.started_at || nowIso,
        measurements,
      });
    }
  }

  const profiles = [];
  if (Array.isArray(data.profiles)) {
    for (const p of data.profiles) {
      if (!p || typeof p !== "object" || typeof p.profile_uuid !== "string" || !p.profile_uuid.trim()) continue;
      const kVal = Number(p.calibration_k);
      const vol = Number(p.chamber_volume_m3);
      const maxT = Number(p.max_temp_k);
      const vel = Number(p.air_velocity_m_s);
      if (
        !(Number.isFinite(kVal) && kVal >= 0.40 && kVal <= 2.50) ||
        !(Number.isFinite(vol) && vol > 0 && vol <= 5000) ||
        !(Number.isFinite(maxT) && maxT >= 273.15 && maxT <= 500.0) ||
        !(Number.isFinite(vel) && vel >= 0.1 && vel <= 20.0)
      ) {
        throw new Error(`Недопустимые параметры профиля камеры ${p.name || p.profile_uuid}`);
      }
      if (p.boiler_power_w !== undefined && p.boiler_power_w !== null) {
        const bp = Number(p.boiler_power_w);
        if (!(Number.isFinite(bp) && bp > 0 && bp <= 50000000)) {
          throw new Error(`Недопустимая мощность котла профиля ${p.name || p.profile_uuid}`);
        }
      }
      if (p.fan_power_w !== undefined && p.fan_power_w !== null) {
        const fp = Number(p.fan_power_w);
        if (!(Number.isFinite(fp) && fp >= 0 && fp <= 5000000)) {
          throw new Error(`Недопустимая мощность вентиляторов профиля ${p.name || p.profile_uuid}`);
        }
      }
      profiles.push({
        ...p,
        calibration_k: kVal,
        updated_at: p.updated_at || BASE_DEFAULT_TS,
        k_history: Array.isArray(p.k_history) ? p.k_history.slice(-MAX_K_HISTORY) : [],
      });
    }
  }

  const custom_schedules = [];
  if (Array.isArray(data.custom_schedules)) {
    for (const sc of data.custom_schedules) {
      if (!sc || typeof sc !== "object" || !sc.schedule_uuid) continue;
      custom_schedules.push(validateAndNormalizeSchedule(sc, nowIso));
    }
  }

  const settings = sanitizeSettings(data.settings);
  return { runs, profiles, custom_schedules, settings };
}

export function mergeMeasurements(localList, incomingList) {
  const byId = new Map();
  const add = (list, preferExistingOnTie) => {
    if (!Array.isArray(list)) return;
    for (let i = 0; i < list.length; i += 1) {
      const m = list[i];
      if (!m || typeof m !== "object") continue;
      const id = m.measurement_uuid || `${m.measured_at || ""}|${m.elapsed_h}|${m.measured_mc_pct}`;
      const prev = byId.get(id);
      const shouldReplace = !prev || (
        preferExistingOnTie
          ? isStrictlyNewer(m.updated_at || m.measured_at, prev.updated_at || prev.measured_at)
          : isNewerOrEqual(m.updated_at || m.measured_at, prev.updated_at || prev.measured_at)
      );
      if (shouldReplace) {
        byId.set(id, {
          ...m,
          measurement_uuid: m.measurement_uuid || id,
          method: m.method || "pin",
        });
      }
    }
  };
  add(localList, false);
  // При равной метке времени сохраняем локальную запись (строго > для incoming)
  add(incomingList, true);
  return Array.from(byId.values()).sort((a, b) => (Number(a.elapsed_h) || 0) - (Number(b.elapsed_h) || 0));
}

export function mergeKHistory(localHist, incomingHist) {
  const byKey = new Map();
  const add = (list) => {
    if (!Array.isArray(list)) return;
    for (let i = 0; i < list.length; i += 1) {
      const item = list[i];
      if (!item || typeof item !== "object" || !item.ts_utc) continue;
      const key = `${item.ts_utc}|${item.run_uuid || ""}|${item.new_k}`;
      if (!byKey.has(key)) byKey.set(key, item);
    }
  };
  add(localHist);
  add(incomingHist);
  return Array.from(byKey.values())
    .sort((a, b) => (parseUtcMs(a.ts_utc) || 0) - (parseUtcMs(b.ts_utc) || 0))
    .slice(-MAX_K_HISTORY);
}

export function mergeRunRecord(prev, incoming) {
  if (!prev) return incoming;
  const measurements = mergeMeasurements(prev.measurements, incoming.measurements);
  const incNewer = isStrictlyNewer(incoming.updated_at, prev.updated_at);
  const prevNewer = isStrictlyNewer(prev.updated_at, incoming.updated_at);

  const prevValidCompleted =
    prev.status === "completed" &&
    Number.isFinite(Number(prev.actual_duration_h)) &&
    Number(prev.actual_duration_h) > 0;
  const incValidCompleted =
    incoming.status === "completed" &&
    Number.isFinite(Number(incoming.actual_duration_h)) &&
    Number(incoming.actual_duration_h) > 0;

  // Уважаем более свежий updated_at (включая переоткрытие партии); при равенстве — completed приоритетнее
  let incomingWins;
  if (incNewer) {
    incomingWins = true;
  } else if (prevNewer) {
    incomingWins = false;
  } else if (incValidCompleted && !prevValidCompleted) {
    incomingWins = true;
  } else {
    incomingWins = false;
  }

  const winner = incomingWins ? incoming : prev;
  const loser = incomingWins ? prev : incoming;
  const base = { ...loser, ...winner, measurements };

  if (winner.status === "completed" && Number.isFinite(Number(winner.actual_duration_h)) && Number(winner.actual_duration_h) > 0) {
    base.status = "completed";
    base.actual_duration_h = Number(winner.actual_duration_h);
    base.actual_mc_end_pct = winner.actual_mc_end_pct !== undefined ? winner.actual_mc_end_pct : null;
    base.finished_at = winner.finished_at !== undefined ? winner.finished_at : null;
  } else {
    base.status = winner.status === "completed" ? "active" : (winner.status || "active");
    if (base.status !== "completed") {
      base.actual_duration_h = null;
      base.actual_mc_end_pct = null;
      base.finished_at = null;
    }
  }
  return base;
}

export function mergeProfileRecord(prev, incoming) {
  if (!prev) {
    return {
      merged: {
        ...incoming,
        k_history: mergeKHistory([], incoming.k_history),
      },
      kConflict: null,
    };
  }
  const mergedHistory = mergeKHistory(prev.k_history, incoming.k_history);
  const prevK = Number(prev.calibration_k);
  const incK = Number(incoming.calibration_k);
  const kDiffers = Number.isFinite(prevK) && Number.isFinite(incK) && Math.abs(prevK - incK) > 1e-6;
  const incomingWins = isNewerOrEqual(incoming.updated_at, prev.updated_at);

  const merged = incomingWins ? { ...prev, ...incoming } : { ...incoming, ...prev };
  merged.k_history = mergedHistory;

  let kConflict = null;
  if (kDiffers) {
    const prevUntouched =
      (!Array.isArray(prev.k_history) || prev.k_history.length === 0) &&
      prev.updated_at === BASE_DEFAULT_TS;
    const incomingCalibrated =
      (Array.isArray(incoming.k_history) && incoming.k_history.length > 0) ||
      (parseUtcMs(incoming.updated_at) > parseUtcMs(BASE_DEFAULT_TS));
    if (prevUntouched && incomingCalibrated) {
      merged.calibration_k = incoming.calibration_k;
    } else {
      // Сохраняем локальный k_кам при реальном конфликте, чтобы планшет со сбитой датой не затёр калибровку тихо
      merged.calibration_k = prev.calibration_k;
      kConflict = {
        profile_uuid: prev.profile_uuid,
        name: prev.name || incoming.name || prev.profile_uuid,
        local_k: prevK,
        incoming_k: incK,
      };
    }
  }
  return { merged, kConflict };
}

function openTransaction(db, stores, mode, strict = false) {
  if (strict && mode === "readwrite") {
    try {
      return db.transaction(stores, mode, { durability: "strict" });
    } catch (_) {
      return db.transaction(stores, mode);
    }
  }
  return db.transaction(stores, mode);
}

export function openLocalDb() {
  if (dbPromise) return dbPromise;
  dbPromise = new Promise((resolve, reject) => {
    const req = indexedDB.open(DB_NAME, DB_SCHEMA_VERSION);
    req.onblocked = () => {
      emitDbEvent("blocked", "Закройте другие вкладки Xylokiln для завершения обновления базы данных.");
    };
    req.onupgradeneeded = (ev) => {
      const db = ev.target.result;
      const tx = ev.target.transaction;
      const oldVersion = ev.oldVersion || 0;

      if (oldVersion < 1) {
        if (!db.objectStoreNames.contains("runs")) {
          db.createObjectStore("runs", { keyPath: "run_uuid" });
        }
        if (!db.objectStoreNames.contains("profiles")) {
          db.createObjectStore("profiles", { keyPath: "profile_uuid" });
        }
        if (!db.objectStoreNames.contains("custom_schedules")) {
          db.createObjectStore("custom_schedules", { keyPath: "schedule_uuid" });
        }
        if (!db.objectStoreNames.contains("settings")) {
          db.createObjectStore("settings", { keyPath: "key" });
        }
      }

      if (oldVersion < 2) {
        if (!db.objectStoreNames.contains("sys_meta")) {
          db.createObjectStore("sys_meta", { keyPath: "key" });
        }
        const nowIso = new Date().toISOString();
        if (tx && db.objectStoreNames.contains("profiles")) {
          const pCursor = tx.objectStore("profiles").openCursor();
          pCursor.onsuccess = (e) => {
            const cur = e.target.result;
            if (!cur) return;
            const val = cur.value;
            let changed = false;
            if (!val.updated_at) {
              val.updated_at = "2026-01-01T00:00:00.000Z";
              changed = true;
            }
            if (!Array.isArray(val.k_history)) {
              val.k_history = [];
              changed = true;
            }
            if (changed) cur.update(val);
            cur.continue();
          };
        }
        if (tx && db.objectStoreNames.contains("custom_schedules")) {
          const sCursor = tx.objectStore("custom_schedules").openCursor();
          sCursor.onsuccess = (e) => {
            const cur = e.target.result;
            if (!cur) return;
            const val = cur.value;
            if (!val.updated_at) {
              val.updated_at = nowIso;
              cur.update(val);
            }
            cur.continue();
          };
        }
      }
    };
    req.onsuccess = () => {
      const db = req.result;
      db.onversionchange = () => {
        db.close();
        dbPromise = null;
        emitDbEvent("versionchange", "База данных обновлена в другой вкладке. Перезагрузите страницу.");
      };
      db.onclose = () => {
        dbPromise = null;
      };
      resolve(db);
    };
    req.onerror = () => {
      dbPromise = null;
      const err = req.error;
      if (err && err.name === "VersionError") {
        reject(new Error("Локальная база новее текущей версии страницы. Обновите страницу (Ctrl+F5)."));
      } else {
        reject(err || new Error("Не удалось открыть IndexedDB"));
      }
    };
  });
  return dbPromise;
}

function txDone(tx) {
  return new Promise((resolve, reject) => {
    tx.oncomplete = () => resolve();
    tx.onerror = () => reject(tx.error || new Error("Ошибка транзакции IndexedDB"));
    tx.onabort = () => reject(tx.error || new Error("Транзакция IndexedDB отменена"));
  });
}

function reqPromise(req) {
  return new Promise((resolve, reject) => {
    req.onsuccess = () => resolve(req.result);
    req.onerror = () => reject(req.error);
  });
}

export async function getAllStore(storeName) {
  const db = await openLocalDb();
  const tx = openTransaction(db, storeName, "readonly", false);
  return reqPromise(tx.objectStore(storeName).getAll());
}

export async function putItem(storeName, item) {
  const db = await openLocalDb();
  const tx = openTransaction(db, storeName, "readwrite", true);
  tx.objectStore(storeName).put(item);
  await txDone(tx);
  return item;
}

export const BUILTIN_PROFILE_IDS = new Set(DEFAULT_PROFILES.map((p) => p.profile_uuid));

export function isBuiltinProfile(profileUuid) {
  return BUILTIN_PROFILE_IDS.has(profileUuid);
}

export async function deleteItem(storeName, key) {
  const db = await openLocalDb();
  const tx = openTransaction(db, storeName, "readwrite", true);
  tx.objectStore(storeName).delete(key);
  await txDone(tx);
}

export async function loadSettings() {
  const rows = await getAllStore("settings");
  const raw = {};
  for (let i = 0; i < rows.length; i += 1) {
    if (ALLOWED_SETTINGS_KEYS.has(rows[i].key)) {
      raw[rows[i].key] = rows[i].value;
    }
  }
  return { ...DEFAULT_SETTINGS, ...sanitizeSettings(raw) };
}

export async function saveSetting(key, value) {
  if (!ALLOWED_SETTINGS_KEYS.has(key)) return false;
  const clean = sanitizeSettings({ [key]: value });
  if (!Object.prototype.hasOwnProperty.call(clean, key)) return false;
  await putItem("settings", { key, value: clean[key] });
  return true;
}

const LEGACY_PROFILE_NAMES = {
  "builtin-kiln-30-std": "Стандартная камера 30 м³ (пар)",
  "builtin-kiln-50-vfd": "Камера 50 м³ с ПЧ (форсунки)",
};

export async function ensureSeedProfiles() {
  const existing = await getAllStore("profiles");
  if (existing.length > 0) {
    for (let i = 0; i < existing.length; i += 1) {
      const cur = existing[i];
      const legacyName = LEGACY_PROFILE_NAMES[cur.profile_uuid];
      if (legacyName && cur.name === legacyName) {
        const def = DEFAULT_PROFILES.find((d) => d.profile_uuid === cur.profile_uuid);
        if (def) {
          cur.name = def.name;
          if (!cur.notes || cur.notes.indexOf("Пример") === -1) cur.notes = def.notes;
          await putItem("profiles", cur);
        }
      }
    }
    return existing;
  }
  for (let i = 0; i < DEFAULT_PROFILES.length; i += 1) {
    await putItem("profiles", { ...DEFAULT_PROFILES[i], pinned: false, k_history: [] });
  }
  return getAllStore("profiles");
}

export async function restoreDefaultProfiles({ resetModified = true } = {}) {
  const existing = await getAllStore("profiles");
  const byId = new Map(existing.map((p) => [p.profile_uuid, p]));
  let restored = 0;
  let reset = 0;

  for (let i = 0; i < DEFAULT_PROFILES.length; i += 1) {
    const def = DEFAULT_PROFILES[i];
    const cur = byId.get(def.profile_uuid);
    if (!cur) {
      await putItem("profiles", { ...def, pinned: false, k_history: [] });
      restored += 1;
    } else if (resetModified) {
      await putItem("profiles", {
        ...def,
        pinned: Boolean(cur.pinned),
        k_history: Array.isArray(cur.k_history) ? cur.k_history : [],
      });
      reset += 1;
    }
  }
  return { profiles: await getAllStore("profiles"), restored, reset };
}

export async function exportUserDatabase(meta) {
  const db = await openLocalDb();
  const tx = openTransaction(db, ["runs", "profiles", "custom_schedules", "settings"], "readonly", false);
  const [runs, profiles, custom_schedules, settingsRows] = await Promise.all([
    reqPromise(tx.objectStore("runs").getAll()),
    reqPromise(tx.objectStore("profiles").getAll()),
    reqPromise(tx.objectStore("custom_schedules").getAll()),
    reqPromise(tx.objectStore("settings").getAll()),
  ]);
  const settings = { ...DEFAULT_SETTINGS };
  for (let i = 0; i < settingsRows.length; i += 1) {
    if (ALLOWED_SETTINGS_KEYS.has(settingsRows[i].key)) {
      settings[settingsRows[i].key] = settingsRows[i].value;
    }
  }
  const data = { runs, profiles, custom_schedules, settings };
  const canonicalData = JSON.stringify(data);
  const sha256 = await sha256HexUtf8(canonicalData);
  const payload = {
    app: "Xylokiln",
    schema_version: DB_SCHEMA_VERSION,
    exported_at_utc: new Date().toISOString(),
    core_version: (meta && meta.core_version) || "",
    pack_id: (meta && meta.pack_id) || "",
    pack_sha256: (meta && meta.pack_sha256) || "",
    checksum_fnv1a: fnv1aHex(canonicalData),
    data,
  };
  if (sha256) payload.checksum_sha256 = sha256;
  return payload;
}

export async function validateBackupPayload(rawText) {
  if (typeof rawText !== "string") {
    throw new Error("Некорректный формат файла резервной копии");
  }
  const byteLen = typeof TextEncoder !== "undefined"
    ? new TextEncoder().encode(rawText).length
    : rawText.length * 2;
  if (byteLen > MAX_IMPORT_BYTES) {
    throw new Error("Файл резервной копии слишком велик (лимит 10 МБ)");
  }
  const parsed = JSON.parse(rawText);
  if (!parsed || !ALLOWED_BACKUP_APPS.has(parsed.app) || !parsed.data || typeof parsed.data !== "object") {
    throw new Error("Файл не является резервной копией Xylokiln / WoodCalc");
  }
  const fileVer = Number(parsed.schema_version || 1);
  if (!Number.isFinite(fileVer) || fileVer < 1 || fileVer > DB_SCHEMA_VERSION) {
    throw new Error(`Версия схемы файла (${parsed.schema_version}) новее поддерживаемой (${DB_SCHEMA_VERSION})`);
  }

  // Проверка контрольной суммы СТРОГО ДО миграции v1 -> v2
  const rawCanonical = JSON.stringify(parsed.data);
  if (fileVer >= 2) {
    if (typeof parsed.checksum_fnv1a !== "string" || !/^[0-9a-f]{8}$/i.test(parsed.checksum_fnv1a)) {
      throw new Error("В резервной копии схемы v2 отсутствует корректная контрольная сумма checksum_fnv1a");
    }
  }
  if (parsed.checksum_sha256 !== undefined) {
    if (typeof parsed.checksum_sha256 !== "string" || !/^[0-9a-f]{64}$/i.test(parsed.checksum_sha256)) {
      throw new Error("Некорректный формат контрольной суммы SHA-256 в резервной копии");
    }
    const actualSha = await sha256HexUtf8(rawCanonical);
    if (actualSha && actualSha !== parsed.checksum_sha256.toLowerCase()) {
      throw new Error("Контрольная сумма SHA-256 файла нарушена (данные повреждены или изменены вручную)");
    }
  }
  if (parsed.checksum_fnv1a !== undefined) {
    if (typeof parsed.checksum_fnv1a !== "string" || parsed.checksum_fnv1a.toLowerCase() !== fnv1aHex(rawCanonical)) {
      throw new Error("Контрольная сумма файла нарушена (данные повреждены или изменены вручную)");
    }
  }

  return migrateBackupV1ToV2(parsed.data);
}

export async function importUserDatabaseMerge(rawText) {
  const normalized = await validateBackupPayload(rawText);

  // Фаза 2: единая мульти-store readwrite-транзакция с durability: "strict" и явным tx.abort() при сбое
  const db = await openLocalDb();
  const tx = openTransaction(db, ["runs", "profiles", "custom_schedules", "settings"], "readwrite", true);
  let mergedRuns = 0;
  let mergedProfiles = 0;
  let mergedSchedules = 0;
  const kConflicts = [];

  try {
    const runsStore = tx.objectStore("runs");
    const profilesStore = tx.objectStore("profiles");
    const schedulesStore = tx.objectStore("custom_schedules");
    const settingsStore = tx.objectStore("settings");

    const [existingRuns, existingProfiles, existingSchedules] = await Promise.all([
      reqPromise(runsStore.getAll()),
      reqPromise(profilesStore.getAll()),
      reqPromise(schedulesStore.getAll()),
    ]);

    const runMap = new Map(existingRuns.map((r) => [r.run_uuid, r]));
    const profileMap = new Map(existingProfiles.map((p) => [p.profile_uuid, p]));
    const scheduleMap = new Map(existingSchedules.map((s) => [s.schedule_uuid, s]));

    for (const r of normalized.runs) {
      if (!r || typeof r.run_uuid !== "string" || !r.run_uuid) continue;
      const merged = mergeRunRecord(runMap.get(r.run_uuid), r);
      runsStore.put(merged);
      mergedRuns += 1;
    }

    for (const p of normalized.profiles) {
      if (!p || typeof p.profile_uuid !== "string" || !p.profile_uuid) continue;
      const { merged, kConflict } = mergeProfileRecord(profileMap.get(p.profile_uuid), p);
      if (kConflict) kConflicts.push(kConflict);
      profilesStore.put(merged);
      mergedProfiles += 1;
    }

    for (const sc of normalized.custom_schedules) {
      if (!sc || typeof sc.schedule_uuid !== "string" || !sc.schedule_uuid) continue;
      const prev = scheduleMap.get(sc.schedule_uuid);
      if (!prev || isNewerOrEqual(sc.updated_at, prev.updated_at)) {
        schedulesStore.put(sc);
        mergedSchedules += 1;
      }
    }

    for (const [k, v] of Object.entries(normalized.settings)) {
      if (ALLOWED_SETTINGS_KEYS.has(k)) {
        settingsStore.put({ key: k, value: v });
      }
    }

    await txDone(tx);
  } catch (err) {
    try {
      tx.abort();
    } catch (_) {
      // transaction already aborted or finished
    }
    throw err;
  }

  return { mergedRuns, mergedProfiles, mergedSchedules, kConflicts };
}

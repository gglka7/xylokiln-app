/**
 * Сводка многоточечного замера влагомера (1..8 контрольных досок S1..S8).
 * Выбросы: вне [4%, 120%] или скачок > 8 п.п. от предыдущего среднего.
 * При игольчатом методе (pin) выше 30% FSP выставляется предупреждение о сниженной точности.
 */
export function summarizeProbes(probeValues, prevMeanPct = null, opts = null) {
  const method = (opts && opts.method) || "pin";
  const clean = [];
  const outliers = [];
  for (let i = 0; i < probeValues.length; i += 1) {
    const v = Number(probeValues[i]);
    if (!Number.isFinite(v)) continue;
    clean.push(v);
    if (v < 4.0 || v > 120.0) {
      outliers.push({ index: i + 1, value: v, reason: "вне диапазона 4..120%" });
    }
  }
  if (!clean.length) {
    throw new Error("Введите хотя бы одно значение влажности пробы");
  }
  let sum = 0.0;
  let min = clean[0];
  let max = clean[0];
  for (let i = 0; i < clean.length; i += 1) {
    sum += clean[i];
    if (clean[i] < min) min = clean[i];
    if (clean[i] > max) max = clean[i];
  }
  const mean = sum / clean.length;
  const spread = max - min;
  const jumpWarning = (prevMeanPct !== null && prevMeanPct !== undefined && Math.abs(mean - prevMeanPct) > 8.0);
  const pinAboveFspWarning = method === "pin" && max > 30.0;
  return {
    count: clean.length,
    method,
    mean_mc_pct: mean,
    min_mc_pct: min,
    max_mc_pct: max,
    spread_mc_pct: spread,
    outliers,
    jump_warning: jumpWarning,
    pin_above_fsp_warning: pinAboveFspWarning,
  };
}

/**
 * Построение точек плановой кривой W(t) по массиву стадий StagedBatchResult.
 */
export function buildPlannedCurve(stagedResult) {
  const points = [];
  let tH = 0.0;
  const stages = stagedResult.stages || [];
  if (!stages.length) return points;
  points.push({ t_h: 0.0, mc_pct: stages[0].mc_from_ratio * 100.0, stage: stages[0].name });
  for (let i = 0; i < stages.length; i += 1) {
    const st = stages[i];
    tH += st.duration_h;
    points.push({
      t_h: tH,
      mc_pct: st.mc_to_ratio * 100.0,
      stage: st.name,
      stage_type: st.stage_type,
      step_order: st.step_order,
    });
  }
  return points;
}

/**
 * Линейная интерполяция плановой влажности на момент времени t_h (для расчёта RMSE траектории).
 */
export function interpolatePlannedMc(curve, tH) {
  if (!curve.length) return null;
  if (tH <= curve[0].t_h) return curve[0].mc_pct;
  for (let i = 1; i < curve.length; i += 1) {
    const a = curve[i - 1];
    const b = curve[i];
    if (tH <= b.t_h) {
      const span = b.t_h - a.t_h;
      if (span <= 1e-9) return b.mc_pct;
      const frac = (tH - a.t_h) / span;
      return a.mc_pct + frac * (b.mc_pct - a.mc_pct);
    }
  }
  return curve[curve.length - 1].mc_pct;
}

function invertDryingHours(totalH, warmupH, includeConditioning) {
  const rem = totalH - warmupH;
  if (includeConditioning) {
    if (!(rem > 2.5)) {
      throw new Error("Фактическая длительность слишком мала относительно прогрева и ВТО для калибровки k_кам");
    }
    return rem <= 27.0 ? (rem - 2.0) : (rem / 1.08);
  }
  if (!(rem > 0.5)) {
    throw new Error("Фактическая длительность слишком мала относительно прогрева для калибровки k_кам");
  }
  return rem;
}

/**
 * Калибровка поправочного коэффициента камеры k_кам по завершённой партии.
 * При передаче opts ({ warmup_hours, planned_drying_hours, include_conditioning })
 * выполняет точную кусочную инверсию без немасштабируемого прогрева и ВТО.
 */
export function calibrateKilnFactor(plannedDurationH, actualDurationH, currentK = 1.0, opts = null) {
  if (!(plannedDurationH > 0 && actualDurationH > 0 && currentK > 0)) {
    throw new Error("Для калибровки k_кам нужны положительные план, факт и текущий k_кам");
  }
  let raw;
  if (opts && (opts.warmup_hours > 0 || opts.include_conditioning || opts.planned_drying_hours > 0)) {
    const warmupH = Math.max(0.0, Number(opts.warmup_hours) || 0.0);
    const includeCond = Boolean(opts.include_conditioning);
    const planDryH = (opts.planned_drying_hours > 0)
      ? Number(opts.planned_drying_hours)
      : invertDryingHours(plannedDurationH, warmupH, includeCond);
    const actDryH = invertDryingHours(actualDurationH, warmupH, includeCond);
    raw = currentK * (planDryH / actDryH);
  } else {
    raw = currentK * (plannedDurationH / actualDurationH);
  }
  return Math.max(0.40, Math.min(2.50, raw));
}

/**
 * Метрики точности пилота для завершённых партий:
 * - ошибка срока со знаком e = (прогноз - факт) / факт
 * - смещение (среднее со знаком) и MAPE (%)
 * - RMSE по точкам замеров (в п.п. влажности)
 */
export function evaluatePilotMetrics(completedRuns) {
  const perRun = [];
  let sumSigned = 0.0;
  let sumAbs = 0.0;
  for (let i = 0; i < completedRuns.length; i += 1) {
    const r = completedRuns[i];
    if (!(r.planned_duration_h > 0 && r.actual_duration_h > 0)) continue;
    const signedErr = (r.planned_duration_h - r.actual_duration_h) / r.actual_duration_h;
    sumSigned += signedErr;
    sumAbs += Math.abs(signedErr);

    let rmsePp = null;
    if (Array.isArray(r.planned_curve) && Array.isArray(r.measurements) && r.measurements.length) {
      let sqSum = 0.0;
      let nPts = 0;
      for (let j = 0; j < r.measurements.length; j += 1) {
        const m = r.measurements[j];
        const predMc = interpolatePlannedMc(r.planned_curve, m.elapsed_h);
        if (predMc !== null) {
          const diff = predMc - m.measured_mc_pct;
          sqSum += diff * diff;
          nPts += 1;
        }
      }
      if (nPts > 0) rmsePp = Math.sqrt(sqSum / nPts);
    }

    perRun.push({
      batch_code: r.batch_code,
      planned_h: r.planned_duration_h,
      actual_h: r.actual_duration_h,
      diff_h: r.planned_duration_h - r.actual_duration_h,
      signed_err_pct: signedErr * 100.0,
      abs_err_pct: Math.abs(signedErr) * 100.0,
      rmse_mc_pp: rmsePp,
    });
  }
  const n = perRun.length;
  return {
    count: n,
    bias_pct: n ? (sumSigned / n) * 100.0 : null,
    mape_pct: n ? (sumAbs / n) * 100.0 : null,
    per_run: perRun,
  };
}

const STRICT_DECIMAL_RE = /^[+-]?(?:\d+(?:\.\d+)?|\.\d+)$/;

/**
 * Строгий парсер десятичного числа (поддерживает "." и русскую "," без тихой потери опечаток).
 */
export function parseStrictDecimal(raw) {
  if (typeof raw === "number") {
    return Number.isFinite(raw)
      ? { ok: true, empty: false, value: raw }
      : { ok: false, empty: false, value: NaN };
  }
  const trimmed = String(raw === null || raw === undefined ? "" : raw).trim();
  if (trimmed === "") {
    return { ok: false, empty: true, value: NaN };
  }
  const normalized = trimmed.replace(/\u00A0/g, "").replace(",", ".");
  if (!STRICT_DECIMAL_RE.test(normalized)) {
    return { ok: false, empty: false, value: NaN };
  }
  const val = Number(normalized);
  if (!Number.isFinite(val)) {
    return { ok: false, empty: false, value: NaN };
  }
  return { ok: true, empty: false, value: val };
}

/**
 * Безопасный парсер текстового списка проб (fallback только для замеров с >8 пробами).
 * Разделители: ";" или пробелы/переносы. Десятичная запятая (28,6) не рвётся на два числа.
 */
export function parseFallbackProbeList(raw) {
  const trimmed = String(raw === null || raw === undefined ? "" : raw).trim();
  if (!trimmed) return { ok: false, values: [] };
  const tokens = trimmed.split(/[;\s]+/).filter(Boolean);
  if (!tokens.length) return { ok: false, values: [] };
  const values = [];
  for (let i = 0; i < tokens.length; i += 1) {
    const parsed = parseStrictDecimal(tokens[i]);
    if (!parsed.ok) return { ok: false, values: [] };
    values.push(parsed.value);
  }
  return { ok: true, values };
}

/**
 * Пересчитывает флаг jump_warning (> 8 п.п. от предыдущего по времени замера или W_нач)
 * для всей хронологии замеров партии (при добавлении, правке и удалении замера).
 */
export function recomputeRunJumpWarnings(measurements, mcStartPct = null) {
  if (!Array.isArray(measurements) || !measurements.length) return measurements;
  const order = measurements.map((m, idx) => ({ m, idx }));
  order.sort((a, b) => {
    const ea = Number.isFinite(Number(a.m && a.m.elapsed_h)) ? Number(a.m.elapsed_h) : 0;
    const eb = Number.isFinite(Number(b.m && b.m.elapsed_h)) ? Number(b.m.elapsed_h) : 0;
    if (ea !== eb) return ea - eb;
    const ta = String((a.m && a.m.measured_at) || "");
    const tb = String((b.m && b.m.measured_at) || "");
    if (ta !== tb) return ta.localeCompare(tb);
    return a.idx - b.idx;
  });
  let prevMean = Number.isFinite(Number(mcStartPct)) ? Number(mcStartPct) : null;
  for (let i = 0; i < order.length; i += 1) {
    const m = order[i].m;
    if (!m || typeof m !== "object") continue;
    const cur = Number(m.measured_mc_pct);
    if (Number.isFinite(cur)) {
      m.jump_warning = prevMean !== null && Math.abs(cur - prevMean) > 8.0;
      prevMean = cur;
    } else {
      m.jump_warning = false;
    }
  }
  return measurements;
}

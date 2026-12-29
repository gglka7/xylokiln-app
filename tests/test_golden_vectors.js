import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

import {
  FUEL_PRESETS,
  cToK,
  calculateDryingEconomics,
  calculateKilnBatch,
  calculateShrinkage,
  calculateStagedBatch,
  calibrateKilnFactor,
  dryingGradient,
  emcHailwoodHorrobin,
  evaluateGradientStatus,
  evaluatePilotMetrics,
  parseFallbackProbeList,
  parseStrictDecimal,
  psychrometricState,
  recomputeRunJumpWarnings,
  saturationVaporPressurePa,
  summarizeProbes,
} from "../core/index.js";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const vectors = JSON.parse(fs.readFileSync(path.join(__dirname, "golden_vectors.json"), "utf8"));
const usdaPack = JSON.parse(
  fs.readFileSync(path.join(__dirname, "..", "packs", "xylokiln_usda_base_v1.json"), "utf8")
);

function assertDictClose(actual, expected, ctx) {
  for (const [k, expV] of Object.entries(expected)) {
    assert.ok(Object.prototype.hasOwnProperty.call(actual, k), `${ctx}: missing key ${k}`);
    const actV = actual[k];
    if (typeof expV === "number") {
      const tol = Math.max(1e-12, Math.abs(expV) * 1e-9);
      assert.ok(
        Math.abs(Number(actV) - expV) <= tol,
        `${ctx}.${k}: actual=${actV} != expected=${expV} (tol=${tol})`
      );
    } else {
      assert.equal(actV, expV, `${ctx}.${k}: actual=${actV} != expected=${expV}`);
    }
  }
}

// 1. Психрометрия (включая перегретый пар и отсутствие скачка энтальпии)
for (const c of vectors.psychrometrics) {
  const st = psychrometricState(cToK(c.input.td_c), cToK(c.input.tw_c), c.input.pressure_pa);
  const out = { ...st, psat_td_pa: saturationVaporPressurePa(cToK(c.input.td_c)) };
  assertDictClose(out, c.expected, `psychro:${c.input.name}`);
}
const psBelow = psychrometricState(cToK(115.0), cToK(99.90));
const psAbove = psychrometricState(cToK(115.0), cToK(99.96));
assert.ok(psAbove.enthalpy_j_kg > psBelow.enthalpy_j_kg, "enthalpy_j_kg must not drop across 0.999*P boundary");
assert.throws(() => psychrometricState(cToK(130.0), cToK(100.5)), /точку кипения/);

// 2. EMC + градиент
for (const c of vectors.emc) {
  const e = emcHailwoodHorrobin(cToK(c.input.t_c), c.input.rh);
  const g = dryingGradient(c.input.wood_mc, e);
  assertDictClose({ emc_ratio: e, gradient: g }, c.expected, `emc:${c.input.name}`);
}

// 3. Упрощённый баланс
assertDictClose(calculateKilnBatch(vectors.kiln_batch.input), vectors.kiln_batch.expected, "kiln_batch");

// 4. Многоступенчатый цикл calculateStagedBatch по открытому пакету USDA (паритет Python <-> JS rel <= 1e-9)
const stagedResults = {};
for (const c of vectors.staged_batch_usda) {
  const res = calculateStagedBatch(usdaPack.schedules, c.input);
  stagedResults[c.name] = res;
  assertDictClose({ ...res, stages_count: res.stages.length }, c.expected, `staged:${c.name}`);
}
assert.ok(
  stagedResults.pine_50_winter_frozen_vfd.fan_energy_kwh < stagedResults.pine_50_winter_frozen_no_vfd.fan_energy_kwh * 0.85,
  "VFD must significantly reduce fan energy below FSP"
);
assert.ok(
  stagedResults.oak_50_humid_heat_vent_guard.specific_kwh_per_kg_water < 5.0,
  "Humid heat ventilation guard must prevent kWh/kg explosion"
);
assert.ok(
  stagedResults.oak_50_humid_heat_vent_guard.warnings.some((w) => w.includes("Наружный воздух слишком влажный")),
  "Humid heat scenario must emit ambient humidity warning"
);
assert.ok(
  stagedResults.beech_50_boiler_limited_no_hum.boiler_limited_steps > 0,
  "Small boiler scenario must flag boiler_limited_steps"
);

// 5. Усушка (оба режима)
assertDictClose(calculateShrinkage(vectors.shrinkage.input), vectors.shrinkage.expected, "shrinkage");
assertDictClose(
  calculateShrinkage(vectors.shrinkage_green_to_dry.input),
  vectors.shrinkage_green_to_dry.expected,
  "shrinkage_green_to_dry"
);

// 6. Экономика и чистота FUEL_PRESETS (без привязанных валютных цен)
assertDictClose(calculateDryingEconomics(vectors.economics.input), vectors.economics.expected, "economics");
for (const preset of Object.values(FUEL_PRESETS)) {
  assert.equal("default_price_per_unit" in preset, false, `FUEL_PRESETS.${preset.code} must not contain currency prices`);
}

// 7. Независимые физические проверки (USDA Wood Handbook Table 4-2 EMC)
const usdaRef = [
  { tC: 21.1, rh: 0.65, expPct: 12.0, tol: 0.25 },
  { tC: 71.1, rh: 0.50, expPct: 7.1,  tol: 0.25 },
  { tC: 93.3, rh: 0.30, expPct: 3.5,  tol: 0.30 },
];
for (const ref of usdaRef) {
  const emcPct = emcHailwoodHorrobin(cToK(ref.tC), ref.rh) * 100.0;
  assert.ok(
    Math.abs(emcPct - ref.expPct) <= ref.tol,
    `USDA Table 4-2 EMC @ ${ref.tC}C/${ref.rh * 100}%: got ${emcPct.toFixed(2)}%, expected ${ref.expPct}%`
  );
}

// 8. Функции пилота (пробы S1..S8, метод замера, кусочная калибровка k_кам, метрики)
const pr = summarizeProbes([34.0, 31.5, 36.2, 33.0, 32.8, 35.1, 33.4, 34.0], 38.0, { method: "pin" });
assert.equal(pr.count, 8);
assert.ok(Math.abs(pr.mean_mc_pct - 33.75) < 1e-9);
assert.ok(Math.abs(pr.spread_mc_pct - 4.7) < 1e-9);
assert.equal(pr.outliers.length, 0);
assert.equal(pr.jump_warning, false);
assert.equal(pr.pin_above_fsp_warning, true);

const prOven = summarizeProbes([72.0, 68.0], 70.0, { method: "oven" });
assert.equal(prOven.outliers.length, 0);
assert.equal(prOven.pin_above_fsp_warning, false);

const prBad = summarizeProbes([3.0, 125.0], 20.0);
assert.equal(prBad.outliers.length, 2);
assert.equal(prBad.jump_warning, true);

// Legacy и точная кусочная калибровка k_кам (вычет прогрева + ВТО)
assert.ok(Math.abs(calibrateKilnFactor(100, 125, 1.0) - 0.8) < 1e-9);
const kExact = calibrateKilnFactor(6.0 + 100.0 + 8.0, 6.0 + 125.0 + 10.0, 1.0, {
  warmup_hours: 6.0,
  planned_drying_hours: 100.0,
  include_conditioning: true,
});
assert.ok(Math.abs(kExact - 0.8) < 1e-12, `Piecewise calibration expected 0.8, got ${kExact}`);
assert.throws(
  () => calibrateKilnFactor(50.0, 7.0, 1.0, { warmup_hours: 6.0, include_conditioning: true }),
  /слишком мала/
);

const met = evaluatePilotMetrics([
  { batch_code: "P1", planned_duration_h: 90, actual_duration_h: 100 },
  { batch_code: "P2", planned_duration_h: 105, actual_duration_h: 100 },
]);
assert.equal(met.count, 2);
assert.ok(Math.abs(met.bias_pct - (-2.5)) < 1e-9);
assert.ok(Math.abs(met.mape_pct - 7.5) < 1e-9);

// 9. Единый статус градиента
assert.equal(evaluateGradientStatus(5.2, 0.25, { species: "pine", verified_schedule: true }).cls, "ok");
assert.equal(evaluateGradientStatus(5.2, 0.25, { species: "oak", verified_schedule: true }).cls, "bad");

// 10. Регрессии P0-03 / P1-05 (строгий парсер с запятой, elapsed_h = 0 на старте, пересчёт jump_warning)
assert.deepEqual(parseStrictDecimal("28,6"), { ok: true, empty: false, value: 28.6 });
assert.deepEqual(parseStrictDecimal("28.5"), { ok: true, empty: false, value: 28.5 });
assert.deepEqual(parseStrictDecimal("0"), { ok: true, empty: false, value: 0 });
assert.equal(parseStrictDecimal("").empty, true);
assert.equal(parseStrictDecimal("28..5").ok, false);
assert.equal(parseStrictDecimal("28%").ok, false);
assert.equal(parseStrictDecimal("Infinity").ok, false);
assert.deepEqual(parseFallbackProbeList("28,6; 29,1 27.8"), { ok: true, values: [28.6, 29.1, 27.8] });
assert.equal(parseFallbackProbeList("28,6, 29,1").ok, false);

const seq = [
  { elapsed_h: 0, measured_mc_pct: 44.0, jump_warning: true },
  { elapsed_h: 12, measured_mc_pct: 38.0, jump_warning: true },
  { elapsed_h: 24, measured_mc_pct: 26.0, jump_warning: false },
];
recomputeRunJumpWarnings(seq, 45.0);
assert.equal(seq[0].jump_warning, false);
assert.equal(seq[1].jump_warning, false);
assert.equal(seq[2].jump_warning, true);

console.log("JS golden vectors (rel <= 1e-9) + 6 USDA staged scenarios + pilot math: ALL OK");

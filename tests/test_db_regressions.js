import assert from "node:assert/strict";
import {
  ALLOWED_BACKUP_APPS,
  DB_NAME,
  fnv1aHex,
  mergeMeasurements,
  mergeRunRecord,
  migrateBackupV1ToV2,
  sanitizeSettings,
  sha256HexUtf8,
  validateAndNormalizeSchedule,
  validateBackupPayload,
} from "../db.js";
import { cToK } from "../core/psychrometrics.js";

// Инварианты сохранности данных (не нарушать!)
assert.equal(DB_NAME, "woodcalc_local_db");
assert.equal(ALLOWED_BACKUP_APPS.has("WoodCalc"), true);
assert.equal(ALLOWED_BACKUP_APPS.has("Xylokiln"), true);

// P1-02: mergeRunRecord уважает более свежее переоткрытие и не создаёт «зомби-партию»
const reopenedLocal = {
  run_uuid: "r-1",
  status: "active",
  actual_duration_h: null,
  actual_mc_end_pct: null,
  finished_at: null,
  updated_at: "2026-12-29T12:00:00.000Z",
  measurements: [],
};
const oldCompletedBackup = {
  run_uuid: "r-1",
  status: "completed",
  actual_duration_h: 96.5,
  actual_mc_end_pct: 10.2,
  finished_at: "2026-12-29T10:00:00.000Z",
  updated_at: "2026-12-29T10:00:00.000Z",
  measurements: [],
};
const mergedReopen = mergeRunRecord(reopenedLocal, oldCompletedBackup);
assert.equal(mergedReopen.status, "active");
assert.equal(mergedReopen.actual_duration_h, null);

// P1-02: если completed новее или на равенстве timestamp — атомарно переносятся все поля завершения
const mergedCompletedWins = mergeRunRecord(
  { ...reopenedLocal, updated_at: "2026-12-29T09:00:00.000Z" },
  oldCompletedBackup
);
assert.equal(mergedCompletedWins.status, "completed");
assert.equal(mergedCompletedWins.actual_duration_h, 96.5);
assert.equal(mergedCompletedWins.actual_mc_end_pct, 10.2);
assert.equal(mergedCompletedWins.finished_at, "2026-12-29T10:00:00.000Z");

const mergedTieCompletedWins = mergeRunRecord(
  { ...reopenedLocal, updated_at: "2026-12-29T10:00:00.000Z" },
  oldCompletedBackup
);
assert.equal(mergedTieCompletedWins.status, "completed");
assert.equal(mergedTieCompletedWins.actual_duration_h, 96.5);

// P0-03: mergeMeasurements при равной метке времени сохраняет локальную запись (строго > для incoming)
const localM = [
  { measurement_uuid: "m-1", measured_at: "2026-12-29T10:00:00.000Z", elapsed_h: 12, measured_mc_pct: 28.6 },
];
const incomingEqualM = [
  { measurement_uuid: "m-1", measured_at: "2026-12-29T10:00:00.000Z", elapsed_h: 12, measured_mc_pct: 31.0 },
];
const mergedEq = mergeMeasurements(localM, incomingEqualM);
assert.equal(mergedEq[0].measured_mc_pct, 28.6);

const incomingNewerM = [
  {
    measurement_uuid: "m-1",
    measured_at: "2026-12-29T10:00:00.000Z",
    updated_at: "2026-12-29T11:00:00.000Z",
    elapsed_h: 12,
    measured_mc_pct: 27.4,
  },
];
const mergedNewer = mergeMeasurements(localM, incomingNewerM);
assert.equal(mergedNewer[0].measured_mc_pct, 27.4);

// P1-02 & P1-07: migrateBackupV1ToV2 отвергает completed без actual_duration_h, невалидные actual_mc_end_pct, probes, fan_power_w
assert.throws(
  () => migrateBackupV1ToV2({ runs: [{ run_uuid: "r-z", status: "completed", actual_duration_h: null }] }),
  /фактическую длительность/
);
assert.throws(
  () => migrateBackupV1ToV2({ runs: [{ run_uuid: "r-mc", status: "completed", actual_duration_h: 80, actual_mc_end_pct: -5 }] }),
  /конечная влажность/
);
assert.throws(
  () => migrateBackupV1ToV2({
    runs: [{
      run_uuid: "r-pr",
      status: "active",
      measurements: [{ elapsed_h: 10, measured_mc_pct: 25, probes: [25, -3] }],
    }],
  }),
  /значение пробы/
);
assert.throws(
  () => migrateBackupV1ToV2({
    profiles: [{
      profile_uuid: "p-1",
      name: "Bad Fan",
      calibration_k: 1.0,
      chamber_volume_m3: 30,
      max_temp_k: cToK(90),
      air_velocity_m_s: 2.0,
      fan_power_w: -5000,
    }],
  }),
  /вентиляторов/
);

// P1-03 & P1-04: validateAndNormalizeSchedule отвергает невалидный species_group и невалидные ступени
assert.throws(
  () => validateAndNormalizeSchedule({
    schedule_uuid: "sc-xss",
    code: "XSS",
    name: "Bad",
    species_group: "<img src=x>",
    steps: [{ mc_from_ratio: 0.4, mc_to_ratio: 0.2, dry_bulb_k: cToK(60), wet_bulb_k: cToK(55), air_velocity_m_s: 2.0 }],
  }),
  /порода/
);
assert.throws(
  () => validateAndNormalizeSchedule({
    schedule_uuid: "sc-bad",
    code: "BAD",
    name: "Inverted MC",
    species_group: "pine",
    steps: [{ mc_from_ratio: 0.2, mc_to_ratio: 0.4, dry_bulb_k: cToK(60), wet_bulb_k: cToK(55), air_velocity_m_s: 2.0 }],
  }),
  /Недопустимые параметры ступени/
);

// P1-07: sanitizeSettings отбрасывает КПД > 1.0 и отрицательные цены
const cleanedSet = sanitizeSettings({ boiler_efficiency: 1.5, fuel_price: -10, electricity_price: 0.35, currency: "BYN" });
assert.equal("boiler_efficiency" in cleanedSet, false);
assert.equal("fuel_price" in cleanedSet, false);
assert.equal(cleanedSet.electricity_price, 0.35);

// P1-07: validateBackupPayload требует checksum_fnv1a для v2, сохраняет обратную совместимость v1 (WoodCalc)
const sampleData = { runs: [], profiles: [], custom_schedules: [], settings: { currency: "RUB" } };
const canonical = JSON.stringify(sampleData);
const fnv = fnv1aHex(canonical);
const sha = await sha256HexUtf8(canonical);

await assert.rejects(
  () => validateBackupPayload(JSON.stringify({ app: "Xylokiln", schema_version: 2, data: sampleData })),
  /checksum_fnv1a/
);
await assert.rejects(
  () => validateBackupPayload(JSON.stringify({
    app: "Xylokiln",
    schema_version: 2,
    checksum_fnv1a: fnv,
    checksum_sha256: "0".repeat(64),
    data: sampleData,
  })),
  /SHA-256/
);
const validV2 = await validateBackupPayload(JSON.stringify({
  app: "Xylokiln",
  schema_version: 2,
  checksum_fnv1a: fnv,
  checksum_sha256: sha,
  data: sampleData,
}));
assert.equal(validV2.settings.currency, "RUB");

// Старый v1 бэкап WoodCalc проходит совместимо (и с проверкой fnv1a до миграции)
const validV1 = await validateBackupPayload(JSON.stringify({
  app: "WoodCalc",
  schema_version: 1,
  checksum_fnv1a: fnv,
  data: sampleData,
}));
assert.equal(validV1.settings.currency, "RUB");

console.log("JS DB & backup regression tests (P0-03, P1-02, P1-03, P1-04, P1-07): ALL OK");

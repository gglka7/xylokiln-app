import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const webRoot = path.resolve(__dirname, "..");
const appJs = fs.readFileSync(path.join(webRoot, "app.js"), "utf8");
const indexHtml = fs.readFileSync(path.join(webRoot, "index.html"), "utf8");

// P0-03 (MODIFY): md_form использует 8 полей S1..S8 + скрытый fallback >8 проб и не рвёт запятую
for (let i = 1; i <= 8; i += 1) {
  assert.ok(indexHtml.includes(`id="md_s${i}"`), `index.html must define #md_s${i}`);
}
assert.ok(indexHtml.includes('id="md_probes_fallback_wrap"'), "index.html must define #md_probes_fallback_wrap");
assert.ok(
  indexHtml.includes('<input type="text" id="md_elapsed" inputmode="decimal"'),
  "#md_elapsed must use type=text inputmode=decimal"
);
assert.equal(
  appJs.includes('.replace(/,/g, " ")'),
  false,
  "md_form must never split Russian decimal commas with .replace(/,/g, ' ')"
);
assert.ok(appJs.includes("m.updated_at = nowIso;"), "md_form must set m.updated_at");
assert.ok(
  (appJs.match(/recomputeRunJumpWarnings\(/g) || []).length >= 3,
  "recomputeRunJumpWarnings must run on add, edit, and delete measurement"
);

// Границы валидации: elapsed_h >= 0 (замер на старте сушки), пробы/факт >= 0.1
assert.ok(
  (appJs.match(/elParsed\.value >= 0 && elParsed\.value <= 50000/g) || []).length === 2,
  "elapsed_h must allow >= 0 in both btn_add_meas and md_form"
);
assert.ok(appJs.includes("parsed.value >= 0.1 && parsed.value <= 300"));
assert.ok(appJs.includes("hParsed.value >= 0.1 && hParsed.value <= 50000"));
assert.ok(appJs.includes("mcParsed.value >= 0.1 && mcParsed.value <= 300"));

// P1-03: btn_cs_save использует validateAndNormalizeSchedule из db.js
assert.ok(appJs.includes("validateAndNormalizeSchedule({"), "btn_cs_save must call validateAndNormalizeSchedule");

// P1-04: экранирование species_group и inputs.species в innerHTML
assert.ok(
  appJs.includes("${esc(SPECIES_LABELS[sc.species_group] || sc.species_group)}"),
  "sc.species_group must be escaped via esc()"
);
assert.ok(
  appJs.includes("${esc(SPECIES_LABELS[inputs.species] || inputs.species)}"),
  "inputs.species must be escaped via esc()"
);

// P1-05: дробные поля ввода замеров/завершения переведены на type="text" inputmode="decimal", нет дубля Number(elRaw)
assert.ok(appJs.includes('id="pr_s${n}" type="text" inputmode="decimal"'));
assert.ok(appJs.includes('id="rm_elapsed" type="text" inputmode="decimal"'));
assert.ok(appJs.includes('id="rc_h" type="text" inputmode="decimal"'));
assert.ok(appJs.includes('id="rc_mc" type="text" inputmode="decimal"'));
assert.equal(appJs.includes("elapsed_h: Number(elRaw)"), false);

// P1-06: async downloadText с возвратом boolean и проверкой перед last_backup_iso, без 2-го аргумента в showToast
assert.ok(appJs.includes("async function downloadText("));
assert.ok(appJs.includes("const saved = await downloadText("));
assert.ok(appJs.includes("if (!saved) return;"));
assert.equal(/showToast\([^)]*,\s*true\s*\)/.test(appJs), false, "showToast must not receive unused 2nd boolean arg");

// P1-07: синхронизация полей экономики и чипов валюты после импорта
assert.ok(appJs.includes("updateCurrencyChips();"));
assert.ok(appJs.includes('if (FUEL_PRESETS[state.settings.fuel_type]) $("cy_fuel").value = state.settings.fuel_type;'));

// DEC-03: вывод rmse_mc_pp в pilot_metrics_box
assert.ok(appJs.includes("RMSE траектории (ср.)"));

// Android print bridge: вызов Capacitor XylokilnPrint.printPage с fallback на window.print()
assert.ok(appJs.includes("cap.Plugins && cap.Plugins.XylokilnPrint"));
assert.ok(appJs.includes("nativePrint.printPage("));

console.log("JS journal, UI & Android print regression tests: ALL OK");

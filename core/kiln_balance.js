import { emcHailwoodHorrobin, rhFromEmcHailwoodHorrobin } from "./emc.js";
import {
  P_ATM_STD_PA,
  WATER_AIR_MOLAR_RATIO,
  cToK,
  kToC,
  psychrometricState,
  saturationVaporPressurePa,
  wetBulbFromRh,
} from "./psychrometrics.js";
import { selectActiveSchedule } from "./scheduler.js";
import { SPECIES_LABELS } from "./shrinkage.js";

export { SPECIES_LABELS };

export const SPECIES_DEFAULTS = {
  pine:   [410.0, 1.00],
  spruce: [380.0, 0.85],
  larch:  [520.0, 1.45],
  fir:    [330.0, 0.85],
  cedar:  [360.0, 0.95],
  birch:  [520.0, 1.35],
  aspen:  [410.0, 1.15],
  alder:  [430.0, 1.20],
  linden: [400.0, 1.00],
  oak:    [580.0, 3.20],
  beech:  [560.0, 1.85],
  ash:    [570.0, 1.95],
  maple:  [530.0, 1.65],
};

const SPECIES_DIFFUSION_FACTOR = {
  pine: 1.00,
  spruce: 0.85,
  larch: 1.40,
  fir: 0.85,
  cedar: 0.95,
  birch: 1.25,
  aspen: 1.15,
  alder: 1.15,
  linden: 1.00,
  oak: 2.00,
  beech: 1.55,
  ash: 1.60,
  maple: 1.45,
};

export const HARD_TO_DRY_SPECIES = new Set(["oak", "beech", "larch", "ash", "maple"]);
export const COLLAPSE_PRONE_SPECIES = new Set(["oak", "beech", "larch"]);

const C_DRY_WOOD_J_KG_K = 1550.0;
const C_WATER_J_KG_K = 4186.0;
const C_ICE_J_KG_K = 2100.0;
const C_BOUND_FROZEN_J_KG_K = 2800.0;
const L_ICE_MELT_J_KG = 334000.0;
const VENT_EXCESS_FACTOR = 1.25;
const DEFAULT_KILN_U_W_M2_K = 0.75;
const FSP_RATIO = 0.30;
const BASE_DRYING_TIME_H = 96.0;
const REF_MC_LOG = Math.log(0.60 / 0.12);

const REF_STAGE_K_H = 0.0235;
const REF_TEMP_C = 70.0;
const TEMP_COEFF_ABOVE_FSP = 0.018;
const TEMP_COEFF_BELOW_FSP = 0.024;

function sorptionHeatJ(dryMassKg, mcFromRatio, mcToRatio) {
  if (mcToRatio >= FSP_RATIO) return 0.0;
  const wHi = Math.min(mcFromRatio, FSP_RATIO);
  if (wHi <= mcToRatio) return 0.0;
  return dryMassKg * (1.17e6 / 14.0) * (Math.exp(-14.0 * mcToRatio) - Math.exp(-14.0 * wHi));
}

function woodAndWaterHeatingJ(dryMassKg, mcRatio, tFromK, tToK) {
  const dt = Math.max(0.0, tToK - tFromK);
  if (dt <= 0.0) return [0.0, 0.0, 0.0];
  const heatWood = dryMassKg * C_DRY_WOOD_J_KG_K * dt;
  if (tFromK < 273.15 && 273.15 < tToK) {
    const dtSub = 273.15 - tFromK;
    const dtPos = tToK - 273.15;
    const wFree = Math.max(0.0, mcRatio - FSP_RATIO);
    const wBound = Math.min(mcRatio, FSP_RATIO);
    const heatWater = dryMassKg * (
      (wFree * C_ICE_J_KG_K + wBound * C_BOUND_FROZEN_J_KG_K) * dtSub
      + mcRatio * C_WATER_J_KG_K * dtPos
    );
    const heatIce = dryMassKg * wFree * L_ICE_MELT_J_KG;
    return [heatWood, heatWater, heatIce];
  }
  if (tToK <= 273.15) {
    const wFree = Math.max(0.0, mcRatio - FSP_RATIO);
    const wBound = Math.min(mcRatio, FSP_RATIO);
    const heatWater = dryMassKg * (wFree * C_ICE_J_KG_K + wBound * C_BOUND_FROZEN_J_KG_K) * dt;
    return [heatWood, heatWater, 0.0];
  }
  return [heatWood, dryMassKg * mcRatio * C_WATER_J_KG_K * dt, 0.0];
}

function stageDryingDurationH(wFrom, wTo, stepEmc, tStepC, vel, thicknessM, speciesDiffK) {
  const dtRef = tStepC - REF_TEMP_C;
  let totalH = 0.0;
  if (wFrom > FSP_RATIO) {
    const z1To = Math.max(wTo, FSP_RATIO);
    const tempF1 = Math.exp(TEMP_COEFF_ABOVE_FSP * dtRef);
    const k1 = (REF_STAGE_K_H * tempF1 * Math.pow(vel / 2.0, 0.65)) / (speciesDiffK * Math.pow(thicknessM / 0.040, 1.40));
    totalH += Math.log((wFrom - stepEmc) / (z1To - stepEmc)) / k1;
  }
  if (wTo < FSP_RATIO) {
    const z2From = Math.min(wFrom, FSP_RATIO);
    const tempF2 = Math.exp(TEMP_COEFF_BELOW_FSP * dtRef);
    const k2 = (REF_STAGE_K_H * tempF2 * Math.pow(vel / 2.0, 0.25)) / (speciesDiffK * Math.pow(thicknessM / 0.040, 1.80));
    totalH += Math.log((z2From - stepEmc) / (wTo - stepEmc)) / k2;
  }
  return totalH;
}

function ambientHumidityRatio(ambientTempK, ambientRhRatio) {
  if (!(ambientTempK >= 220.0 && ambientTempK <= 333.15)) {
    throw new Error("ambient_temp_k вне диапазона -53..+60 °C");
  }
  if (!(ambientRhRatio >= 0.05 && ambientRhRatio <= 1.0)) {
    throw new Error("ambient_rh_ratio должен быть в пределах 0.05..1.0");
  }
  const pVa = ambientRhRatio * saturationVaporPressurePa(ambientTempK);
  return WATER_AIR_MOLAR_RATIO * pVa / Math.max(P_ATM_STD_PA - pVa, 1000.0);
}

function clampStepToMaxTemp(tdK, twK, maxTempK) {
  const origPs = psychrometricState(tdK, twK);
  const origEmc = emcHailwoodHorrobin(origPs.dry_bulb_k, origPs.rh_ratio);
  if (tdK <= maxTempK + 1e-6) {
    return [tdK, twK, origEmc, origPs, ""];
  }
  const newTdK = maxTempK;
  const maxEmc = emcHailwoodHorrobin(newTdK, 0.98);
  const targetEmc = Math.min(origEmc, maxEmc);
  let newRh = rhFromEmcHailwoodHorrobin(newTdK, targetEmc);
  newRh = Math.max(0.08, Math.min(0.98, newRh));
  const newTwK = wetBulbFromRh(newTdK, newRh);
  const newPs = psychrometricState(newTdK, newTwK);
  const newEmc = emcHailwoodHorrobin(newPs.dry_bulb_k, newPs.rh_ratio);
  const note = `T прижата к ${Math.round(kToC(newTdK))} °C (было ${Math.round(kToC(tdK))} °C)`;
  return [newTdK, newTwK, newEmc, newPs, note];
}

function humidificationHeatJ(humidification, waterKg, tdC, stage) {
  if (humidification === "none" || waterKg <= 0.0) return 0.0;
  const latentJKg = (2501.0 - 2.36 * Math.min(tdC, 100.0)) * 1000.0;
  if (humidification === "spray") {
    const heatWaterJKg = 4186.0 * Math.max(0.0, tdC - 15.0);
    return 1.15 * waterKg * (heatWaterJKg + latentJKg);
  }
  const factor = stage === "warmup" ? 0.35 : 0.90;
  return factor * waterKg * latentJKg;
}

function stageFanKwh(profile, vel, durationS) {
  if (!profile || !(profile.fan_power_w > 0.0) || !(durationS > 0.0)) return 0.0;
  const ratio = vel / profile.air_velocity_m_s;
  const powerKw = (profile.fan_power_w / 1000.0) * (profile.has_vfd ? Math.pow(ratio, 3) : 1.0);
  return powerKw * (durationS / 3600.0);
}

function validateCommonInputs(opts) {
  const {
    species,
    volume_m3,
    thickness_m,
    mc_start_ratio,
    mc_end_ratio,
    kiln_efficiency,
    basic_density_kg_m3 = null,
  } = opts;

  if (!SPECIES_DEFAULTS[species] && (basic_density_kg_m3 === null || basic_density_kg_m3 === undefined)) {
    throw new Error(`Неизвестная порода '${species}', укажите basic_density_kg_m3 явно`);
  }
  if (!(volume_m3 > 0.0)) throw new Error("volume_m3 должен быть > 0");
  if (!(thickness_m >= 0.010 && thickness_m <= 0.150)) {
    throw new Error("thickness_m вне диапазона 10..150 мм (0.010..0.150 м)");
  }
  if (!(mc_end_ratio >= 0.04 && mc_end_ratio < mc_start_ratio && mc_start_ratio <= 1.80)) {
    throw new Error("Требуется 0.04 <= mc_end_ratio < mc_start_ratio <= 1.80");
  }
  if (!(kiln_efficiency >= 0.15 && kiln_efficiency <= 1.0)) {
    throw new Error("kiln_efficiency должен быть в пределах 0.15..1.0");
  }

  const def = SPECIES_DEFAULTS[species] || [500.0, 1.2];
  const rhoBas = (basic_density_kg_m3 !== null && basic_density_kg_m3 !== undefined) ? basic_density_kg_m3 : def[0];
  return [rhoBas, def[1]];
}

export function gradientLimits(mcRatio, species = null) {
  const isHard = Boolean(species && HARD_TO_DRY_SPECIES.has(species));
  if (mcRatio > 0.30) {
    return isHard ? [3.2, 4.2] : [4.5, 5.5];
  }
  if (mcRatio > 0.20) {
    return isHard ? [3.0, 4.0] : [7.5, 8.8];
  }
  return isHard ? [4.5, 6.0] : [6.5, 8.5];
}

export function evaluateGradientStatus(gradient, mcRatio, opts = {}) {
  const { species = null, verified_schedule = false } = opts;
  const [limWarn, limHigh] = gradientLimits(mcRatio, species);
  if (gradient <= limWarn) {
    if (verified_schedule) {
      return { cls: "ok", level: "low", text: "в пределах нормы режима по таблице" };
    }
    if (mcRatio > 0.30) return { cls: "ok", level: "low", text: "норма (своб. влага)" };
    if (mcRatio > 0.20) return { cls: "ok", level: "low", text: "норма (20–30%)" };
    return { cls: "ok", level: "low", text: "норма (досушка ≤20%)" };
  }
  if (gradient <= limHigh) {
    if (verified_schedule) {
      return { cls: "warn", level: "medium", text: "повышенная жёсткость (норма таблицы)" };
    }
    return { cls: "warn", level: "medium", text: "повыш. жёсткость" };
  }
  return { cls: "bad", level: "high", text: "жёстко (риск трещин)" };
}

export function assessDryingRisks(opts) {
  const {
    species,
    thickness_m,
    mc_start_ratio,
    mc_end_ratio,
    schedule_code,
    include_conditioning,
    stages,
  } = opts;

  let score = 0;
  const reasons = [];
  const extraWarnings = [];

  const thicknessMm = thickness_m * 1000.0;
  const isHard = HARD_TO_DRY_SPECIES.has(species);
  const codeU = String(schedule_code || "").toUpperCase();

  if (thicknessMm > 60.0) {
    extraWarnings.push(
      `Толщина ${thicknessMm.toFixed(0)} мм выходит за основной калибровочный диапазон (25–60 мм): `
      + "срок ориентировочный, рекомендуется предварительная атмосферная подсушка."
    );
    if (isHard) {
      score += 2;
      reasons.push(`Толстое сечение (${thicknessMm.toFixed(0)} мм) трудной породы — повышенный риск внутренних и торцевых трещин.`);
    } else {
      score += 1;
      reasons.push(`Толстое сечение (${thicknessMm.toFixed(0)} мм) — повышенный перепад влажности по толщине и риск трещин.`);
    }
  }

  const isHt = codeU.includes("ВТ") || codeU.includes("-HT");
  const isForced = codeU.endsWith("-Ф") || codeU.endsWith("Ф");
  if ((isHt || isForced) && isHard) {
    score += 3;
    reasons.push(`Жёсткий/высокотемпературный режим (${schedule_code}) для склонной к дефектам породы — высокий риск коллапса и растрескивания.`);
    extraWarnings.push(`Режим ${schedule_code} опасен для данной породы: выберите мягкий или нормальный режим.`);
  } else if (isHt) {
    score += 1;
    reasons.push(`Высокотемпературный режим (${schedule_code}) — повышенный риск коробления и снижения прочности.`);
  }

  const dryingStages = stages.filter((s) => s.stage_type === "drying");
  if (dryingStages.length) {
    const t0C = kToC(dryingStages[0].dry_bulb_k);
    if (mc_start_ratio > 0.35) {
      if (COLLAPSE_PRONE_SPECIES.has(species) && t0C > 58.0) {
        score += 2;
        reasons.push(`Высокая стартовая температура ${t0C.toFixed(0)} °C при W₀=${(mc_start_ratio * 100).toFixed(0)}% — риск коллапса клеток и поверхностных трещин.`);
      } else if (isHard && t0C > 68.0) {
        score += 1;
        reasons.push(`Повышенная стартовая температура ${t0C.toFixed(0)} °C при W₀=${(mc_start_ratio * 100).toFixed(0)}% — контролируйте торцы на трещины.`);
      }
    }

    let worstGLevel = 0;
    let worstGMsg = "";
    let minEmc = Infinity;
    for (let i = 0; i < dryingStages.length; i += 1) {
      const s = dryingStages[i];
      if (s.emc_ratio < minEmc) minEmc = s.emc_ratio;
      if (s.emc_ratio <= 0.0) continue;
      const g = s.mc_from_ratio / s.emc_ratio;
      const wPct = s.mc_from_ratio * 100.0;
      const [limWarn, limHigh] = gradientLimits(s.mc_from_ratio, species);
      if (g > limHigh && worstGLevel < 2) {
        worstGLevel = 2;
        worstGMsg = `Высокий градиент сушки G=${g.toFixed(2)} на «${s.name}» (W=${wPct.toFixed(0)}%, EMC=${(s.emc_ratio * 100).toFixed(1)}%) — риск поверхностного растрескивания.`;
      } else if (g > limWarn && worstGLevel < 1) {
        worstGLevel = 1;
        worstGMsg = `Повышенный градиент сушки G=${g.toFixed(2)} на «${s.name}» (W=${wPct.toFixed(0)}%, EMC=${(s.emc_ratio * 100).toFixed(1)}%) — следите за качеством поверхности.`;
      }
    }
    if (worstGLevel > 0) {
      score += worstGLevel;
      reasons.push(worstGMsg);
    }
    if (mc_end_ratio <= minEmc + 0.005) {
      extraWarnings.push(
        `Целевая влажность ${(mc_end_ratio * 100).toFixed(1)}% вплотную к предельной EMC режима (${(minEmc * 100).toFixed(1)}%): `
        + "досушка будет сильно затянута или недостижима без коррекции ступени."
      );
    }
  }

  if (!include_conditioning && mc_end_ratio <= 0.12 && (thicknessMm >= 40.0 || isHard)) {
    score += 1;
    reasons.push("Отключено финальное кондиционирование (ВТО) при W_кон ≤ 12% — риск остаточных напряжений (закала) при раскрое.");
  }
  if (mc_end_ratio < 0.08) {
    score += 1;
    extraWarnings.push(`Очень низкая целевая влажность (${(mc_end_ratio * 100).toFixed(1)}%): повышен риск пересушки и растрескивания.`);
  }

  if (score >= 3) {
    return { level: "high", label: "Высокий риск дефектов", reasons, extraWarnings };
  }
  if (score >= 1) {
    return { level: "medium", label: "Средний риск дефектов", reasons, extraWarnings };
  }
  return { level: "low", label: "Низкий риск дефектов", reasons: [], extraWarnings };
}

export function calculateKilnBatch(opts) {
  const {
    species,
    volume_m3,
    thickness_m,
    mc_start_ratio,
    mc_end_ratio,
    init_temp_k,
    kiln_temp_k,
    air_velocity_m_s = 2.0,
    kiln_efficiency = 0.50,
    basic_density_kg_m3 = null,
  } = opts;

  const [rhoBas, speciesTimeK] = validateCommonInputs({
    species,
    volume_m3,
    thickness_m,
    mc_start_ratio,
    mc_end_ratio,
    kiln_efficiency,
    basic_density_kg_m3,
  });
  if (!(kiln_temp_k > init_temp_k)) {
    throw new Error("kiln_temp_k должна быть выше init_temp_k");
  }
  if (!(air_velocity_m_s >= 0.5 && air_velocity_m_s <= 5.0)) {
    throw new Error("air_velocity_m_s вне диапазона 0.5..5.0 м/с");
  }

  const dryMass = volume_m3 * rhoBas;
  const waterMass = dryMass * (mc_start_ratio - mc_end_ratio);

  const [heatWood, heatWaterSens, heatIce] = woodAndWaterHeatingJ(
    dryMass, mc_start_ratio, init_temp_k, kiln_temp_k
  );
  const heatWater = heatWaterSens + heatIce;

  const tKilnC = kToC(kiln_temp_k);
  const latentJKg = (2501.0 - 2.36 * tKilnC) * 1000.0;
  const heatEvap = waterMass * latentJKg;
  const heatSorp = sorptionHeatJ(dryMass, mc_start_ratio, mc_end_ratio);

  const theoHeat = heatWood + heatWater + heatEvap + heatSorp;
  const totalHeat = theoHeat / kiln_efficiency;

  const thicknessFactor = Math.pow(thickness_m / 0.040, 1.5);
  const mcFactor = Math.log(mc_start_ratio / mc_end_ratio) / REF_MC_LOG;
  const velFactor = Math.pow(2.0 / air_velocity_m_s, 0.5);
  const durationH = BASE_DRYING_TIME_H * speciesTimeK * thicknessFactor * mcFactor * velFactor;
  const durationS = durationH * 3600.0;
  const avgPowerW = totalHeat / durationS;

  return {
    dry_wood_mass_kg: dryMass,
    water_to_evaporate_kg: waterMass,
    heat_wood_j: heatWood,
    heat_water_j: heatWater,
    heat_evaporation_j: heatEvap,
    heat_sorption_j: heatSorp,
    theoretical_heat_j: theoHeat,
    total_heat_j: totalHeat,
    theoretical_heat_kwh: theoHeat / 3.6e6,
    total_heat_kwh: totalHeat / 3.6e6,
    specific_kwh_per_kg_water: (totalHeat / 3.6e6) / waterMass,
    estimated_duration_s: durationS,
    estimated_duration_h: durationH,
    average_power_w: avgPowerW,
    average_power_kw: avgPowerW / 1000.0,
  };
}

export function calculateStagedBatch(schedules, opts) {
  const {
    species,
    volume_m3,
    thickness_m,
    mc_start_ratio,
    mc_end_ratio,
    init_temp_k,
    air_velocity_m_s = null,
    kiln_efficiency = 0.50,
    jurisdiction = null,
    schedule_code = null,
    include_conditioning = true,
    basic_density_kg_m3 = null,
    ambient_temp_k = null,
    ambient_rh_ratio = 0.75,
    enclosure_u_w_m2_k = null,
    kiln_profile = null,
  } = opts;

  const [rhoBas] = validateCommonInputs({
    species,
    volume_m3,
    thickness_m,
    mc_start_ratio,
    mc_end_ratio,
    kiln_efficiency,
    basic_density_kg_m3,
  });
  if (air_velocity_m_s !== null && air_velocity_m_s !== undefined) {
    if (!(air_velocity_m_s >= 0.5 && air_velocity_m_s <= 5.0)) {
      throw new Error("air_velocity_m_s вне диапазона 0.5..5.0 м/с");
    }
  }

  const sched = selectActiveSchedule(schedules, species, thickness_m, {
    jurisdiction,
    schedule_code,
    max_temp_k: kiln_profile ? kiln_profile.max_temp_k : null,
  });
  if (!sched) {
    const codeHint = schedule_code ? ` (код '${schedule_code}')` : "";
    throw new Error(`Режим сушки для породы '${species}' и толщины ${(thickness_m * 1000).toFixed(0)} мм${codeHint} не найден`);
  }

  const stepRows = (sched.steps || []).slice().sort((a, b) => a.step_order - b.step_order);
  if (!stepRows.length) {
    throw new Error(`В режиме '${sched.code}' отсутствуют ступени`);
  }

  const clipped = [];
  const nSteps = stepRows.length;
  for (let idx = 0; idx < nSteps; idx += 1) {
    const row = stepRows[idx];
    let rawFrom = Number(row.mc_from_ratio);
    let rawTo = Number(row.mc_to_ratio);
    if (idx === 0 && mc_start_ratio > rawFrom) rawFrom = mc_start_ratio;
    if (idx === nSteps - 1 && mc_end_ratio < rawTo) rawTo = mc_end_ratio;

    const effFrom = Math.min(rawFrom, mc_start_ratio);
    const effTo = Math.max(rawTo, mc_end_ratio);
    if (effFrom > effTo + 1e-9) {
      clipped.push([row, effFrom, effTo]);
    }
  }
  if (!clipped.length) {
    throw new Error("Диапазон влажности не пересекается со ступенями выбранного режима");
  }

  const effU = enclosure_u_w_m2_k !== null && enclosure_u_w_m2_k !== undefined
    ? enclosure_u_w_m2_k
    : (kiln_profile && kiln_profile.enclosure_u_w_m2_k !== undefined ? kiln_profile.enclosure_u_w_m2_k : DEFAULT_KILN_U_W_M2_K);
  const physicalHeat = ambient_temp_k !== null && ambient_temp_k !== undefined;
  const dAmb = physicalHeat ? ambientHumidityRatio(ambient_temp_k, ambient_rh_ratio) : 0.0;
  const tAmbC = physicalHeat ? kToC(ambient_temp_k) : 0.0;
  const uaKilnWK = effU * (15.0 * Math.pow(volume_m3, 2.0 / 3.0));

  const warningsList = [];
  if (kiln_profile) {
    if (volume_m3 > kiln_profile.chamber_volume_m3 + 1e-6) {
      warningsList.push(
        `Объём партии (${volume_m3.toFixed(0)} м³) превышает паспортную загрузку камеры (${kiln_profile.chamber_volume_m3.toFixed(0)} м³).`
      );
    }
    if (kiln_profile.humidification === "none") {
      warningsList.push(
        "Камера без системы увлажнения: мягкий прогрев, ступени с Δt ≤ 3 °C и финальное ВТО невозможно выдержать точно."
      );
    }
  }

  const calK = kiln_profile && kiln_profile.calibration_k !== undefined ? kiln_profile.calibration_k : 1.0;
  const boilerW = kiln_profile && kiln_profile.boiler_power_w !== undefined ? kiln_profile.boiler_power_w : null;
  const maxTK = kiln_profile && kiln_profile.max_temp_k !== undefined ? kiln_profile.max_temp_k : null;
  const humMode = kiln_profile && kiln_profile.humidification ? kiln_profile.humidification : "steam";

  const dryMass = volume_m3 * rhoBas;
  const speciesDiffK = SPECIES_DIFFUSION_FACTOR[species] !== undefined ? SPECIES_DIFFUSION_FACTOR[species] : 1.2;
  const stages = [];
  let totalTheoJ = 0.0;
  let totalVentJ = 0.0;
  let totalEnclJ = 0.0;
  let totalHumJ = 0.0;
  let totalFanKwh = 0.0;

  // 1. Начальный прогрев (ВТО)
  const firstStep = clipped[0][0];
  let firstTdK = Number(firstStep.dry_bulb_k);
  if (maxTK !== null && firstTdK > maxTK) firstTdK = maxTK;
  if (!(firstTdK > init_temp_k)) {
    throw new Error("Температура первой ступени должна быть выше начальной температуры древесины");
  }

  const warmupTdK = Math.min(firstTdK, cToK(98.0));
  const warmupTwK = warmupTdK - 1.5;
  const warmupPsychro = psychrometricState(warmupTdK, warmupTwK);
  const warmupEmc = emcHailwoodHorrobin(warmupPsychro.dry_bulb_k, warmupPsychro.rh_ratio);

  const warmupRateHPer10mm = init_temp_k < 273.15 ? 1.8 : 1.2;
  const warmupH = Math.max(1.0, (thickness_m / 0.010) * warmupRateHPer10mm);
  let warmupS = warmupH * 3600.0;
  const [hwWood, hwWater, heatIceJ] = woodAndWaterHeatingJ(dryMass, mc_start_ratio, init_temp_k, firstTdK);
  const warmupTheoJ = hwWood + hwWater + heatIceJ;
  totalTheoJ += warmupTheoJ;

  const warmupNotes = [];
  let warmupHeatJ;
  if (physicalHeat) {
    const tAvgWC = 0.5 * (kToC(init_temp_k) + kToC(firstTdK));
    const pEnclW = uaKilnWK * Math.max(0.0, tAvgWC - tAmbC);
    const mHumWKg = volume_m3 * (4.0 + 0.10 * Math.max(0.0, 20.0 - kToC(init_temp_k)));
    const warmupHumJ = humidificationHeatJ(humMode, mHumWKg, kToC(warmupTdK), "warmup");
    const fixedWJ = warmupTheoJ * 1.12 + warmupHumJ;
    let warmupEnclJ = pEnclW * warmupS + 0.12 * warmupTheoJ;
    warmupHeatJ = warmupTheoJ + warmupEnclJ + warmupHumJ;
    if (boilerW !== null && (warmupHeatJ / warmupS) > boilerW) {
      if (boilerW <= pEnclW + 500.0) {
        warningsList.push("Мощность котла не покрывает даже теплопотери корпуса на прогреве.");
      } else {
        const origH = warmupS / 3600.0;
        warmupS = fixedWJ / (boilerW - pEnclW);
        warmupEnclJ = pEnclW * warmupS + 0.12 * warmupTheoJ;
        warmupHeatJ = warmupTheoJ + warmupEnclJ + warmupHumJ;
        warmupNotes.push(`котёл ${(boilerW / 1000).toFixed(0)} кВт: прогрев ${origH.toFixed(1)}→${(warmupS / 3600).toFixed(1)} ч`);
      }
    }
    totalEnclJ += warmupEnclJ;
    totalHumJ += warmupHumJ;
  } else {
    warmupHeatJ = warmupTheoJ / kiln_efficiency;
    if (boilerW !== null && (warmupHeatJ / warmupS) > boilerW) {
      const origH = warmupS / 3600.0;
      warmupS = warmupHeatJ / boilerW;
      warmupNotes.push(`котёл ${(boilerW / 1000).toFixed(0)} кВт: прогрев ${origH.toFixed(1)}→${(warmupS / 3600).toFixed(1)} ч`);
    }
  }
  if (warmupNotes.length) {
    warningsList.push(`Прогрев растянут из-за ограничения мощности котла (${warmupNotes.join(", ")}).`);
  }

  const firstVel = air_velocity_m_s !== null && air_velocity_m_s !== undefined
    ? air_velocity_m_s
    : (kiln_profile ? kiln_profile.air_velocity_m_s : Number(firstStep.air_velocity_m_s));
  const wFanKwh = stageFanKwh(kiln_profile, firstVel, warmupS);
  totalFanKwh += wFanKwh;

  stages.push({
    stage_type: "warmup",
    name: "Прогрев (ВТО)",
    step_order: null,
    mc_from_ratio: mc_start_ratio,
    mc_to_ratio: mc_start_ratio,
    dry_bulb_k: warmupTdK,
    wet_bulb_k: warmupTwK,
    emc_ratio: warmupEmc,
    air_velocity_m_s: firstVel,
    water_evaporated_kg: 0.0,
    heat_j: warmupHeatJ,
    heat_kwh: warmupHeatJ / 3.6e6,
    duration_s: warmupS,
    duration_h: warmupS / 3600.0,
    average_power_kw: warmupS > 0 ? (warmupHeatJ / warmupS) / 1000.0 : 0.0,
    fan_energy_kwh: wFanKwh,
    adapted: warmupNotes.length > 0,
    adaptation_note: warmupNotes.join("; "),
  });

  // 2. Основные ступени сушки
  let prevTdK = firstTdK;
  let dryingDurationS = 0.0;
  let dryingHeatJ = 0.0;
  let totalWaterKg = 0.0;
  let clampedTempCount = 0;
  let boilerLimitedSteps = 0;
  let ventLimitedSteps = 0;
  let tightDtWarned = false;

  for (let i = 0; i < clipped.length; i += 1) {
    const [row, wFrom, wTo] = clipped[i];
    const rawTdK = Number(row.dry_bulb_k);
    const rawTwK = Number(row.wet_bulb_k);
    const notes = [];

    let tdK, twK, stepEmc, psychro;
    if (maxTK !== null && rawTdK > maxTK + 1e-6) {
      let tNote;
      [tdK, twK, stepEmc, psychro, tNote] = clampStepToMaxTemp(rawTdK, rawTwK, maxTK);
      notes.push(tNote);
      clampedTempCount += 1;
    } else {
      tdK = rawTdK;
      twK = rawTwK;
      psychro = psychrometricState(tdK, twK);
      stepEmc = emcHailwoodHorrobin(psychro.dry_bulb_k, psychro.rh_ratio);
    }

    if (kiln_profile && kiln_profile.humidification === "none" && (tdK - twK) <= 3.01 && !tightDtWarned) {
      tightDtWarned = true;
      notes.push("Δt ≤ 3 °C без увлажнения");
    }

    if (wTo <= stepEmc + 1e-4) {
      throw new Error(
        `Ступень ${row.step_order}: конечная влажность (${(wTo * 100).toFixed(1)}%) должна быть выше EMC среды (${(stepEmc * 100).toFixed(1)}%)`
      );
    }

    let vel;
    if (air_velocity_m_s !== null && air_velocity_m_s !== undefined) {
      vel = air_velocity_m_s;
    } else if (kiln_profile) {
      vel = kiln_profile.air_velocity_m_s;
      if (kiln_profile.has_vfd && wFrom <= FSP_RATIO + 1e-6) {
        vel = Math.max(0.8, kiln_profile.air_velocity_m_s * (kiln_profile.vfd_low_mc_factor || 0.70));
        notes.push(`ПЧ: ${vel.toFixed(2)} м/с`);
      }
    } else {
      vel = Number(row.air_velocity_m_s);
    }

    const tStepC = kToC(tdK);
    const stepH = stageDryingDurationH(wFrom, wTo, stepEmc, tStepC, vel, thickness_m, speciesDiffK) / calK;
    let stepS = stepH * 3600.0;

    const waterKg = dryMass * (wFrom - wTo);
    const latentJKg = (2501.0 - 2.36 * Math.min(tStepC, 100.0)) * 1000.0;
    const heatEvap = waterKg * latentJKg;
    const heatSorp = sorptionHeatJ(dryMass, wFrom, wTo);
    const [hsWood, hsWater] = woodAndWaterHeatingJ(dryMass, wFrom, prevTdK, tdK);
    const stepTheoJ = heatEvap + heatSorp + hsWood + hsWater;
    totalTheoJ += stepTheoJ;

    let stepHeatJ;
    if (physicalHeat) {
      let stepVentJ;
      if (psychro.humidity_ratio_kg_kg < 10.0) {
        let deltaW = psychro.humidity_ratio_kg_kg - dAmb;
        if (deltaW <= 0.002) {
          ventLimitedSteps += 1;
          notes.push("влажный наруж. воздух (проветривание ограничено)");
          deltaW = 0.002;
        }
        const mDryAir = (waterKg / deltaW) * VENT_EXCESS_FACTOR;
        stepVentJ = mDryAir * (1006.0 + dAmb * 1860.0) * Math.max(0.0, tStepC - tAmbC);
      } else {
        stepVentJ = waterKg * 1860.0 * Math.max(0.0, tStepC - 100.0);
      }
      const pEnclS = uaKilnWK * Math.max(0.0, tStepC - tAmbC);
      let stepEnclJ = pEnclS * stepS;
      stepHeatJ = stepTheoJ + stepVentJ + stepEnclJ;
      if (boilerW !== null && (stepHeatJ / stepS) > boilerW && boilerW > pEnclS + 500.0) {
        const origH = stepS / 3600.0;
        stepS = (stepTheoJ + stepVentJ) / (boilerW - pEnclS);
        stepEnclJ = pEnclS * stepS;
        stepHeatJ = stepTheoJ + stepVentJ + stepEnclJ;
        notes.push(`котёл: ${origH.toFixed(1)}→${(stepS / 3600).toFixed(1)} ч`);
        boilerLimitedSteps += 1;
      }
      totalVentJ += stepVentJ;
      totalEnclJ += stepEnclJ;
    } else {
      stepHeatJ = stepTheoJ / kiln_efficiency;
      if (boilerW !== null && (stepHeatJ / stepS) > boilerW) {
        const origH = stepS / 3600.0;
        stepS = stepHeatJ / boilerW;
        notes.push(`котёл: ${origH.toFixed(1)}→${(stepS / 3600).toFixed(1)} ч`);
        boilerLimitedSteps += 1;
      }
    }

    const stFanKwh = stageFanKwh(kiln_profile, vel, stepS);
    totalFanKwh += stFanKwh;

    stages.push({
      stage_type: "drying",
      name: `Ступень ${row.step_order}`,
      step_order: Number(row.step_order),
      mc_from_ratio: wFrom,
      mc_to_ratio: wTo,
      dry_bulb_k: tdK,
      wet_bulb_k: twK,
      emc_ratio: stepEmc,
      air_velocity_m_s: vel,
      water_evaporated_kg: waterKg,
      heat_j: stepHeatJ,
      heat_kwh: stepHeatJ / 3.6e6,
      duration_s: stepS,
      duration_h: stepS / 3600.0,
      average_power_kw: stepS > 0 ? (stepHeatJ / stepS) / 1000.0 : 0.0,
      fan_energy_kwh: stFanKwh,
      adapted: notes.length > 0,
      adaptation_note: notes.join("; "),
    });

    prevTdK = tdK;
    dryingDurationS += stepS;
    dryingHeatJ += stepHeatJ;
    totalWaterKg += waterKg;
  }

  if (clampedTempCount) {
    warningsList.push(
      `Температура прижата к потолку камеры (${kToC(maxTK).toFixed(0)} °C, пересчитана Tмокр под EMC) — затронуто ступеней: ${clampedTempCount}.`
    );
  }
  if (boilerLimitedSteps) {
    warningsList.push(
      `Сработало ограничение котла (${(boilerW / 1000).toFixed(0)} кВт) — длительность увеличена (ступеней: ${boilerLimitedSteps}).`
    );
  }
  if (ventLimitedSteps) {
    warningsList.push(
      `Наружный воздух слишком влажный для эффективного проветривания (ступеней: ${ventLimitedSteps}) — требуется повышение Tсух или осушение.`
    );
  }

  // 3. Финальное кондиционирование (ВТО)
  let condS = 0.0;
  let condHeatJ = 0.0;
  if (include_conditioning) {
    const lastStep = clipped[clipped.length - 1][0];
    let condTdK = Math.min(Number(lastStep.dry_bulb_k), cToK(85.0));
    if (maxTK !== null) condTdK = Math.min(condTdK, maxTK);
    const condTwK = condTdK - 3.0;
    const condPsychro = psychrometricState(condTdK, condTwK);
    const condEmc = emcHailwoodHorrobin(condPsychro.dry_bulb_k, condPsychro.rh_ratio);

    let lastVel;
    if (air_velocity_m_s !== null && air_velocity_m_s !== undefined) {
      lastVel = air_velocity_m_s;
    } else if (kiln_profile && kiln_profile.has_vfd) {
      lastVel = Math.max(0.8, kiln_profile.air_velocity_m_s * (kiln_profile.vfd_low_mc_factor || 0.70));
    } else if (kiln_profile) {
      lastVel = kiln_profile.air_velocity_m_s;
    } else {
      lastVel = Number(lastStep.air_velocity_m_s);
    }

    condS = Math.max(2.0 * 3600.0, dryingDurationS * 0.08);
    const avgDryingPowerW = dryingDurationS > 0 ? dryingHeatJ / dryingDurationS : 0.0;
    if (physicalHeat) {
      const condEnclJ = uaKilnWK * Math.max(0.0, kToC(condTdK) - tAmbC) * condS;
      const mHumCKg = dryMass * 0.010 + volume_m3 * 0.35 * (condS / 3600.0);
      const condHumJ = humidificationHeatJ(humMode, mHumCKg, kToC(condTdK), "conditioning");
      condHeatJ = condEnclJ + condHumJ;
      totalEnclJ += condEnclJ;
      totalHumJ += condHumJ;
    } else {
      condHeatJ = avgDryingPowerW * 0.25 * condS;
    }
    const cFanKwh = stageFanKwh(kiln_profile, lastVel, condS);
    totalFanKwh += cFanKwh;

    stages.push({
      stage_type: "conditioning",
      name: "Кондиционирование (ВТО)",
      step_order: null,
      mc_from_ratio: mc_end_ratio,
      mc_to_ratio: mc_end_ratio,
      dry_bulb_k: condTdK,
      wet_bulb_k: condTwK,
      emc_ratio: condEmc,
      air_velocity_m_s: lastVel,
      water_evaporated_kg: 0.0,
      heat_j: condHeatJ,
      heat_kwh: condHeatJ / 3.6e6,
      duration_s: condS,
      duration_h: condS / 3600.0,
      average_power_kw: condS > 0 ? (condHeatJ / condS) / 1000.0 : 0.0,
      fan_energy_kwh: cFanKwh,
      adapted: false,
      adaptation_note: "",
    });
  }

  const totalDurationS = warmupS + dryingDurationS + condS;
  const totalHeatJ = warmupHeatJ + dryingHeatJ + condHeatJ;
  const avgPowerW = totalHeatJ / totalDurationS;
  let peakStage = stages[0];
  let peakPowerW = -1.0;
  for (let i = 0; i < stages.length; i += 1) {
    const p = stages[i].duration_s > 0 ? stages[i].heat_j / stages[i].duration_s : 0.0;
    if (p > peakPowerW) {
      peakPowerW = p;
      peakStage = stages[i];
    }
  }
  const effEta = totalHeatJ > 0 ? totalTheoJ / totalHeatJ : kiln_efficiency;

  const risk = assessDryingRisks({
    species,
    thickness_m,
    mc_start_ratio,
    mc_end_ratio,
    schedule_code: String(sched.code),
    include_conditioning,
    stages,
  });
  for (let i = 0; i < risk.extraWarnings.length; i += 1) {
    warningsList.push(risk.extraWarnings[i]);
  }

  return {
    schedule_code: String(sched.code),
    schedule_name: String(sched.name),
    schedule_verified: Boolean(sched.verified),
    dry_wood_mass_kg: dryMass,
    water_to_evaporate_kg: totalWaterKg,
    stages,
    warmup_duration_s: warmupS,
    warmup_duration_h: warmupS / 3600.0,
    drying_duration_s: dryingDurationS,
    drying_duration_h: dryingDurationS / 3600.0,
    conditioning_duration_s: condS,
    conditioning_duration_h: condS / 3600.0,
    total_duration_s: totalDurationS,
    total_duration_h: totalDurationS / 3600.0,
    total_heat_j: totalHeatJ,
    total_heat_kwh: totalHeatJ / 3.6e6,
    specific_kwh_per_kg_water: (totalHeatJ / 3.6e6) / totalWaterKg,
    average_power_w: avgPowerW,
    average_power_kw: avgPowerW / 1000.0,
    peak_power_w: peakPowerW,
    peak_power_kw: peakPowerW / 1000.0,
    peak_stage_name: peakStage.name,
    heat_ice_melt_j: heatIceJ,
    heat_ventilation_j: totalVentJ,
    heat_enclosure_j: totalEnclJ,
    heat_humidification_j: totalHumJ,
    effective_efficiency: effEta,
    heat_model: physicalHeat ? "physical" : "efficiency",
    fan_energy_kwh: totalFanKwh,
    profile_label: kiln_profile ? (kiln_profile.name || `${kiln_profile.vendor} ${kiln_profile.model_code}`) : "",
    warnings: warningsList,
    defect_risk_level: risk.level,
    defect_risk_label: risk.label,
    defect_risk_reasons: risk.reasons,
    boiler_limited_steps: boilerLimitedSteps,
  };
}

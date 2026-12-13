export const T0_K = 273.15;
export const P_ATM_STD_PA = 101325.0;
export const WATER_AIR_MOLAR_RATIO = 0.621945;

const TC_K = 647.096;
const PC_PA = 22.064e6;

export function cToK(tempC) {
  return tempC + T0_K;
}

export function kToC(tempK) {
  return tempK - T0_K;
}

export function saturationVaporPressurePa(tempK) {
  if (!(tempK >= 220.0 && tempK <= 647.0)) {
    throw new Error(`temp_k=${tempK} вне допустимого диапазона 220..647 K`);
  }
  const tau = 1.0 - (tempK / TC_K);
  const poly =
    -7.85951783 * tau
    + 1.84408259 * Math.pow(tau, 1.5)
    - 11.7866497 * Math.pow(tau, 3.0)
    + 22.6807411 * Math.pow(tau, 3.5)
    - 15.9618719 * Math.pow(tau, 4.0)
    + 1.80122502 * Math.pow(tau, 7.5);
  return PC_PA * Math.exp((TC_K / tempK) * poly);
}

export function boilingPointK(pressurePa = P_ATM_STD_PA) {
  if (!(pressurePa >= 1000.0 && pressurePa <= 20.0e6)) {
    throw new Error("pressure_pa вне диапазона 1 кПа .. 20 МПа");
  }
  let lo = 273.15;
  let hi = 647.0;
  for (let i = 0; i < 60; i += 1) {
    const mid = 0.5 * (lo + hi);
    if (saturationVaporPressurePa(mid) < pressurePa) {
      lo = mid;
    } else {
      hi = mid;
    }
  }
  return 0.5 * (lo + hi);
}

export function dewPointFromVaporPressure(vaporPressurePa) {
  const pMin = saturationVaporPressurePa(250.0);
  const pMax = saturationVaporPressurePa(647.0);
  if (!(vaporPressurePa >= pMin && vaporPressurePa <= pMax)) {
    throw new Error(`vapor_pressure_pa=${vaporPressurePa} вне диапазона расчёта точки росы`);
  }
  let lo = 250.0;
  let hi = 647.0;
  for (let i = 0; i < 60; i += 1) {
    const mid = 0.5 * (lo + hi);
    if (saturationVaporPressurePa(mid) < vaporPressurePa) {
      lo = mid;
    } else {
      hi = mid;
    }
  }
  return 0.5 * (lo + hi);
}

function adiabaticHumidityRatio(dryBulbK, wetBulbK, pressurePa) {
  const psW = saturationVaporPressurePa(wetBulbK);
  if (psW >= pressurePa) {
    throw new Error("Температура мокрого термометра достигла или превысила точку кипения");
  }
  const wS = WATER_AIR_MOLAR_RATIO * psW / (pressurePa - psW);
  const tD = kToC(dryBulbK);
  const tW = kToC(wetBulbK);
  const num = (2501.0 - 2.326 * tW) * wS - 1.006 * (tD - tW);
  const den = 2501.0 + 1.86 * tD - 4.186 * tW;
  return num / den;
}

export function psychrometricState(dryBulbK, wetBulbK, pressurePa = P_ATM_STD_PA) {
  if (!(dryBulbK >= 273.15 && dryBulbK <= 473.15)) {
    throw new Error("dry_bulb_k вне камерного диапазона 273.15..473.15 K (0..200 °C)");
  }
  if (!(wetBulbK >= 250.0 && wetBulbK <= dryBulbK)) {
    throw new Error("wet_bulb_k должен быть <= dry_bulb_k");
  }

  const psW = saturationVaporPressurePa(wetBulbK);
  const pSd = saturationVaporPressurePa(dryBulbK);
  const tD = kToC(dryBulbK);

  let pV;
  let rh;
  let w;
  let enthalpyJKg;
  let dewK;

  if (psW >= pressurePa * 0.999) {
    if (psW > pressurePa * 1.002 || dryBulbK <= wetBulbK) {
      throw new Error("Температура мокрого термометра достигла или превысила точку кипения");
    }
    pV = pressurePa;
    rh = Math.min(1.0, Math.max(0.0, pV / pSd));
    w = WATER_AIR_MOLAR_RATIO * 999.0;
    enthalpyJKg = (1.006 * tD + w * (2501.0 + 1.86 * tD)) * 1000.0;
    dewK = wetBulbK;
  } else {
    w = adiabaticHumidityRatio(dryBulbK, wetBulbK, pressurePa);
    if (w < 0.0) {
      throw new Error("Физически невозможная психрометрическая разность (влагосодержание < 0)");
    }
    pV = (w * pressurePa) / (WATER_AIR_MOLAR_RATIO + w);
    rh = Math.min(1.0, Math.max(0.0, pV / pSd));
    enthalpyJKg = (1.006 * tD + w * (2501.0 + 1.86 * tD)) * 1000.0;
    dewK = pV >= saturationVaporPressurePa(250.0) ? dewPointFromVaporPressure(pV) : 250.0;
  }

  return {
    dry_bulb_k: dryBulbK,
    wet_bulb_k: wetBulbK,
    pressure_pa: pressurePa,
    rh_ratio: rh,
    vapor_pressure_pa: pV,
    sat_vapor_pressure_pa: pSd,
    humidity_ratio_kg_kg: w,
    enthalpy_j_kg: enthalpyJKg,
    dew_point_k: dewK,
  };
}

export function wetBulbFromRh(dryBulbK, rhRatio, pressurePa = P_ATM_STD_PA) {
  if (!(dryBulbK >= 273.15 && dryBulbK <= 473.15)) {
    throw new Error("dry_bulb_k вне диапазона 273.15..473.15 K");
  }
  if (!(rhRatio >= 0.0 && rhRatio <= 1.0)) {
    throw new Error("rh_ratio должен быть в пределах 0.0..1.0");
  }

  const pSd = saturationVaporPressurePa(dryBulbK);
  const pV = rhRatio * pSd;
  if (pV >= pressurePa * 0.99999) {
    throw new Error("Парциальное давление пара >= атмосферного (невозможно при данном P)");
  }

  const wTarget = WATER_AIR_MOLAR_RATIO * pV / (pressurePa - pV);
  const tBoil = boilingPointK(pressurePa);
  let lo = 250.0;
  let hi = Math.min(dryBulbK, tBoil - 1e-5);

  for (let i = 0; i < 60; i += 1) {
    const mid = 0.5 * (lo + hi);
    if (adiabaticHumidityRatio(dryBulbK, mid, pressurePa) < wTarget) {
      lo = mid;
    } else {
      hi = mid;
    }
  }
  return 0.5 * (lo + hi);
}

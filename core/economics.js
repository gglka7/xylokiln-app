export const FUEL_PRESETS = {
  chips_wet: {
    code: "chips_wet",
    label: "Щепа/опилки W≈40%",
    unit: "нас. м³",
    lhv_j_per_unit: 2.85e9,
    default_boiler_efficiency: 0.78,
  },
  chips_dry: {
    code: "chips_dry",
    label: "Стружка/щепа W≈15%",
    unit: "нас. м³",
    lhv_j_per_unit: 3.10e9,
    default_boiler_efficiency: 0.80,
  },
  pellets: {
    code: "pellets",
    label: "Пеллеты древесные",
    unit: "кг",
    lhv_j_per_unit: 17.5e6,
    default_boiler_efficiency: 0.86,
  },
  firewood: {
    code: "firewood",
    label: "Дрова хвойные W≈25%",
    unit: "скл. м³",
    lhv_j_per_unit: 6.08e9,
    default_boiler_efficiency: 0.75,
  },
  natural_gas: {
    code: "natural_gas",
    label: "Природный газ",
    unit: "м³",
    lhv_j_per_unit: 33.5e6,
    default_boiler_efficiency: 0.92,
  },
  electricity: {
    code: "electricity",
    label: "Электроэнергия (ТЭН)",
    unit: "кВт·ч",
    lhv_j_per_unit: 3.6e6,
    default_boiler_efficiency: 0.98,
  },
  diesel: {
    code: "diesel",
    label: "Дизельное топливо",
    unit: "л",
    lhv_j_per_unit: 35.8e6,
    default_boiler_efficiency: 0.90,
  },
};

export function calculateDryingEconomics(opts) {
  const {
    total_heat_j,
    volume_m3,
    duration_s,
    fuel_type,
    fuel_price_per_unit,
    boiler_efficiency = null,
    fan_power_w = 0.0,
    electricity_price_per_kwh = 0.0,
    water_evaporated_kg = 0.0,
  } = opts;

  const preset = FUEL_PRESETS[fuel_type];
  if (!preset) {
    throw new Error(`Неизвестный вид топлива '${fuel_type}'`);
  }
  if (!(total_heat_j > 0.0)) throw new Error("total_heat_j должен быть > 0");
  if (!(volume_m3 > 0.0)) throw new Error("volume_m3 должен быть > 0");
  if (!(duration_s > 0.0)) throw new Error("duration_s должен быть > 0");
  if (fuel_price_per_unit < 0.0) throw new Error("fuel_price_per_unit не может быть отрицательной");
  if (fan_power_w < 0.0) throw new Error("fan_power_w не может быть отрицательной");
  if (electricity_price_per_kwh < 0.0) throw new Error("electricity_price_per_kwh не может быть отрицательной");

  const eff = boiler_efficiency === null || boiler_efficiency === undefined
    ? preset.default_boiler_efficiency
    : boiler_efficiency;
  if (!(eff >= 0.20 && eff <= 1.0)) {
    throw new Error("boiler_efficiency должен быть в пределах 0.20..1.0");
  }

  const fuel_energy_j = total_heat_j / eff;
  const fuel_amount = fuel_energy_j / preset.lhv_j_per_unit;
  const fuel_cost = fuel_amount * fuel_price_per_unit;

  const fan_energy_kwh = (fan_power_w * duration_s) / 3.6e6;
  const fan_cost = fan_energy_kwh * electricity_price_per_kwh;

  const total_cost = fuel_cost + fan_cost;
  const cost_per_m3 = total_cost / volume_m3;
  const cost_per_kg_water = water_evaporated_kg > 0.0 ? (total_cost / water_evaporated_kg) : 0.0;

  return {
    fuel_type: preset.code,
    fuel_label: preset.label,
    fuel_unit: preset.unit,
    boiler_efficiency: eff,
    lhv_kwh_per_unit: preset.lhv_j_per_unit / 3.6e6,
    chamber_heat_j: total_heat_j,
    chamber_heat_kwh: total_heat_j / 3.6e6,
    fuel_energy_j,
    fuel_energy_kwh: fuel_energy_j / 3.6e6,
    fuel_amount,
    fuel_cost,
    fan_energy_kwh,
    fan_cost,
    total_cost,
    cost_per_m3,
    cost_per_kg_water,
  };
}

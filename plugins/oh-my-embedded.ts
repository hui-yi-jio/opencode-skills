// V2 port of the oh-my-embedded tool layer (original: oh-my-embedded@0.1.1, MIT).
// V1 插件在 OpenCode 2.x 不会执行，这里把纯计算工具 + MCP 注册迁移到 V2 Plugin API。
// 工具名保持不变（embedded-*），skills/ 里引用的就是这些名字。
import { existsSync } from "node:fs"
import { dirname, join } from "node:path"
import { execFileSync } from "node:child_process"
import { Plugin } from "@opencode/plugin"

// --- V1 tool() shim: 把原来的 zod 风格参数声明转成 JSON Schema ---
function field(type: string): any {
  const f: any = { type }
  f.describe = (d: string) => ((f.description = d), f)
  f.optional = () => ((f.__optional = true), f)
  return f
}

function tool(def: any): any {
  const properties: Record<string, any> = {}
  const required: string[] = []
  for (const [key, value] of Object.entries(def.args ?? {})) {
    const { __optional, ...rest } = value as any
    properties[key] = rest
    if (!__optional) required.push(key)
  }
  return {
    ...def,
    input: { type: "object", properties, required, additionalProperties: false },
  }
}

tool.schema = {
  string: () => field("string"),
  number: () => field("number"),
}

// src/tools/power-calculator.ts
var powerCalculator = tool({
  description: "Calculate power budget for embedded systems. Estimates battery life, total current draw, regulator efficiency, and sleep/active power modes. Supports LDO vs DC-DC comparison.",
  args: {
    components: tool.schema.string().describe('JSON array of components with their current draw. Format: [{"name": "ESP32", "active_mA": 240, "sleep_mA": 0.01, "duty_cycle": 0.1}, ...]'),
    supply_voltage: tool.schema.number().describe("Supply voltage in volts (e.g., 3.3, 5.0)"),
    battery_mAh: tool.schema.number().optional().describe("Battery capacity in mAh. If provided, calculates estimated battery life."),
    regulator_type: tool.schema.string().optional().describe('Regulator type: "ldo" or "dcdc". Default: "ldo". Affects efficiency calculation.'),
    input_voltage: tool.schema.number().optional().describe("Input voltage before regulator in volts. Required for regulator efficiency calc.")
  },
  async execute(args) {
    const components = JSON.parse(args.components);
    const regulatorType = args.regulator_type ?? "ldo";
    const inputVoltage = args.input_voltage ?? args.supply_voltage;
    const supplyVoltage = args.supply_voltage;
    const componentBreakdown = components.map((c) => {
      const avgCurrent = c.active_mA * c.duty_cycle + c.sleep_mA * (1 - c.duty_cycle);
      return {
        name: c.name,
        active_mA: c.active_mA,
        sleep_mA: c.sleep_mA,
        duty_cycle_pct: (c.duty_cycle * 100).toFixed(1),
        average_mA: Number(avgCurrent.toFixed(3))
      };
    });
    const totalActiveCurrent = components.reduce((sum, c) => sum + c.active_mA, 0);
    const totalSleepCurrent = components.reduce((sum, c) => sum + c.sleep_mA, 0);
    const totalAverageCurrent = componentBreakdown.reduce((sum, c) => sum + c.average_mA, 0);
    let efficiency = 1;
    if (regulatorType === "ldo") {
      efficiency = inputVoltage > 0 ? supplyVoltage / inputVoltage : 1;
    } else {
      efficiency = 0.9;
    }
    const inputCurrentAvg = totalAverageCurrent / efficiency;
    const totalPowerW = inputVoltage * inputCurrentAvg / 1000;
    let batteryLife = null;
    if (args.battery_mAh) {
      const hoursTotal = args.battery_mAh / inputCurrentAvg;
      const days = Math.floor(hoursTotal / 24);
      const hours = Math.floor(hoursTotal % 24);
      batteryLife = days > 0 ? `${days}d ${hours}h (${hoursTotal.toFixed(1)}h total)` : `${hours}h ${Math.round(hoursTotal % 1 * 60)}min`;
    }
    const result = {
      summary: {
        total_active_current_mA: Number(totalActiveCurrent.toFixed(2)),
        total_sleep_current_mA: Number(totalSleepCurrent.toFixed(3)),
        total_average_current_mA: Number(totalAverageCurrent.toFixed(3)),
        regulator_type: regulatorType.toUpperCase(),
        regulator_efficiency_pct: Number((efficiency * 100).toFixed(1)),
        input_current_avg_mA: Number(inputCurrentAvg.toFixed(3)),
        total_power_W: Number(totalPowerW.toFixed(4)),
        ...batteryLife && {
          battery_capacity_mAh: args.battery_mAh,
          estimated_battery_life: batteryLife
        }
      },
      components: componentBreakdown,
      recommendations: generatePowerRecommendations(totalActiveCurrent, totalSleepCurrent, regulatorType, efficiency, inputVoltage, supplyVoltage)
    };
    return JSON.stringify(result, null, 2);
  }
});
function generatePowerRecommendations(activeCurrent, sleepCurrent, regulatorType, efficiency, inputVoltage, supplyVoltage) {
  const recs = [];
  if (regulatorType === "ldo" && efficiency < 0.7) {
    const waste = ((1 - efficiency) * 100).toFixed(0);
    recs.push(`LDO wastes ${waste}% of energy (Vin=${inputVoltage}V → Vout=${supplyVoltage}V). Consider DC-DC converter for ~90% efficiency.`);
  }
  if (sleepCurrent > 1) {
    recs.push(`Sleep current ${sleepCurrent.toFixed(2)}mA is high. Check for: pullup resistors on unused GPIOs, LEDs without MOSFET switches, always-on sensors.`);
  }
  if (activeCurrent > 500) {
    recs.push(`Active current ${activeCurrent.toFixed(0)}mA is substantial. Ensure supply rail can handle peak with decoupling (100uF bulk + 100nF per IC).`);
  }
  if (regulatorType === "ldo" && activeCurrent > 300) {
    const pdiss = (inputVoltage - supplyVoltage) * activeCurrent / 1000;
    recs.push(`LDO thermal dissipation: ${pdiss.toFixed(2)}W. ${pdiss > 0.5 ? "NEEDS heatsink or switch to DC-DC." : "Acceptable for SOT-223/DPAK package."}`);
  }
  return recs;
}

// src/tools/impedance-calculator.ts
var impedanceCalculator = tool({
  description: "Calculate RF impedance matching networks, transmission line impedance, and LC filter parameters. Supports L-network, Pi-network, and microstrip calculations.",
  args: {
    calculation: tool.schema.string().describe('Type of calculation: "l_match" (L-network matching), "pi_match" (Pi-network), "microstrip" (trace impedance), "lc_filter" (low/high/bandpass filter)'),
    params: tool.schema.string().describe("JSON parameters depending on calculation type. " + 'l_match: {"z_source": 50, "z_load": 150, "freq_MHz": 915} | ' + 'pi_match: {"z_source": 50, "z_load": 50, "q_factor": 5, "freq_MHz": 2400} | ' + 'microstrip: {"width_mm": 1.2, "height_mm": 1.6, "er": 4.4, "thickness_um": 35} | ' + 'lc_filter: {"type": "lowpass", "cutoff_MHz": 100, "z0": 50, "order": 3}')
  },
  async execute(args) {
    const params = JSON.parse(args.params);
    switch (args.calculation) {
      case "l_match":
        return JSON.stringify(calcLMatch(params), null, 2);
      case "pi_match":
        return JSON.stringify(calcPiMatch(params), null, 2);
      case "microstrip":
        return JSON.stringify(calcMicrostrip(params), null, 2);
      case "lc_filter":
        return JSON.stringify(calcLcFilter(params), null, 2);
      default:
        return `Unknown calculation type: ${args.calculation}. Supported: l_match, pi_match, microstrip, lc_filter`;
    }
  }
});
function calcLMatch(p) {
  const rs = Math.min(p.z_source, p.z_load);
  const rl = Math.max(p.z_source, p.z_load);
  const q = Math.sqrt(rl / rs - 1);
  const omega = 2 * Math.PI * p.freq_MHz * 1e6;
  const xL = q * rs;
  const xC = rl / q;
  const L_nH = xL / omega * 1e9;
  const C_pF = 1 / (omega * xC) * 1000000000000;
  const xL_lp = rl / q;
  const xC_lp = q * rs;
  const L_lp_nH = xL_lp / omega * 1e9;
  const C_lp_pF = 1 / (omega * xC_lp) * 1000000000000;
  return {
    input: { z_source: p.z_source, z_load: p.z_load, freq_MHz: p.freq_MHz },
    q_factor: Number(q.toFixed(2)),
    bandwidth_MHz: Number((p.freq_MHz / q).toFixed(1)),
    highpass_network: {
      topology: p.z_source < p.z_load ? "Series C → Shunt L" : "Shunt L → Series C",
      L_nH: Number(L_nH.toFixed(2)),
      C_pF: Number(C_pF.toFixed(2))
    },
    lowpass_network: {
      topology: p.z_source < p.z_load ? "Series L → Shunt C" : "Shunt C → Series L",
      L_nH: Number(L_lp_nH.toFixed(2)),
      C_pF: Number(C_lp_pF.toFixed(2))
    },
    note: "Use lowpass topology for harmonic rejection. Use E24 nearest standard values."
  };
}
function calcPiMatch(p) {
  const omega = 2 * Math.PI * p.freq_MHz * 1e6;
  const q = p.q_factor;
  const rVirt = p.z_source / (1 + q * q);
  const q2 = Math.sqrt(p.z_load / rVirt - 1);
  const c1_pF = q / (omega * p.z_source) * 1000000000000;
  const c2_pF = q2 / (omega * p.z_load) * 1000000000000;
  const lTotal = rVirt * (q + q2) / omega * 1e9;
  return {
    input: p,
    topology: "Shunt C1 → Series L → Shunt C2",
    C1_pF: Number(c1_pF.toFixed(2)),
    L_nH: Number(lTotal.toFixed(2)),
    C2_pF: Number(c2_pF.toFixed(2)),
    virtual_impedance_ohm: Number(rVirt.toFixed(2)),
    note: "Pi-network provides more harmonic attenuation than L-match. Good for PA output matching."
  };
}
function calcMicrostrip(p) {
  const w = p.width_mm;
  const h = p.height_mm;
  const er = p.er;
  const t = p.thickness_um / 1000;
  const wEff = w + t / Math.PI * (1 + Math.log(2 * h / t));
  const ratio = wEff / h;
  let z0;
  let eEff;
  if (ratio <= 1) {
    eEff = (er + 1) / 2 + (er - 1) / 2 * (1 / Math.sqrt(1 + 12 / ratio));
    z0 = 60 / Math.sqrt(eEff) * Math.log(8 / ratio + ratio / 4);
  } else {
    eEff = (er + 1) / 2 + (er - 1) / 2 * (1 / Math.sqrt(1 + 12 / ratio));
    z0 = 120 * Math.PI / (Math.sqrt(eEff) * (ratio + 1.393 + 0.667 * Math.log(ratio + 1.444)));
  }
  const vf = 1 / Math.sqrt(eEff);
  const lambda_1GHz_mm = 300 / 1 * vf;
  return {
    input: p,
    impedance_ohm: Number(z0.toFixed(2)),
    effective_er: Number(eEff.toFixed(3)),
    velocity_factor: Number(vf.toFixed(3)),
    wavelength_1GHz_mm: Number(lambda_1GHz_mm.toFixed(1)),
    quarter_wave_915MHz_mm: Number((lambda_1GHz_mm * 1000 / (915 * 4)).toFixed(2)),
    quarter_wave_2400MHz_mm: Number((lambda_1GHz_mm * 1000 / (2400 * 4)).toFixed(2)),
    recommendations: z0 > 45 && z0 < 55 ? "Good 50Ω match for RF traces." : `Impedance is ${z0.toFixed(1)}Ω — adjust trace width for 50Ω. ${z0 > 50 ? "Increase" : "Decrease"} width.`
  };
}
function calcLcFilter(p) {
  const omega = 2 * Math.PI * p.cutoff_MHz * 1e6;
  const z0 = p.z0;
  const gValues = {
    1: [1],
    2: [1.4142, 1.4142],
    3: [1, 2, 1],
    4: [0.7654, 1.8478, 1.8478, 0.7654],
    5: [0.618, 1.618, 2, 1.618, 0.618]
  };
  const g = gValues[p.order];
  if (!g) {
    return { error: `Order ${p.order} not supported. Use 1-5.` };
  }
  const elements = g.map((gVal, i) => {
    if (p.type === "lowpass") {
      if (i % 2 === 0) {
        const L2 = gVal * z0 / omega;
        return { type: "L (series)", value_nH: Number((L2 * 1e9).toFixed(2)) };
      }
      const C = gVal / (omega * z0);
      return { type: "C (shunt)", value_pF: Number((C * 1000000000000).toFixed(2)) };
    }
    if (i % 2 === 0) {
      const C = 1 / (omega * gVal * z0);
      return { type: "C (series)", value_pF: Number((C * 1000000000000).toFixed(2)) };
    }
    const L = z0 / (omega * gVal);
    return { type: "L (shunt)", value_nH: Number((L * 1e9).toFixed(2)) };
  });
  return {
    input: p,
    filter_type: `Butterworth ${p.type}`,
    order: p.order,
    elements,
    note: "Values are ideal Butterworth. Use nearest E24 standard values. Add 5% margin for component tolerances."
  };
}

// src/tools/resistor-divider.ts
var E24_BASE = [
  1,
  1.1,
  1.2,
  1.3,
  1.5,
  1.6,
  1.8,
  2,
  2.2,
  2.4,
  2.7,
  3,
  3.3,
  3.6,
  3.9,
  4.3,
  4.7,
  5.1,
  5.6,
  6.2,
  6.8,
  7.5,
  8.2,
  9.1
];
function nearestE24(value) {
  const decades = [1, 10, 100, 1000, 1e4, 1e5, 1e6, 1e7];
  let best = 0;
  let bestDiff = Infinity;
  for (const decade of decades) {
    for (const base of E24_BASE) {
      const candidate = base * decade;
      const diff = Math.abs(candidate - value) / value;
      if (diff < bestDiff) {
        bestDiff = diff;
        best = candidate;
      }
    }
  }
  return best;
}
function formatResistor(ohms) {
  if (ohms >= 1e6)
    return `${(ohms / 1e6).toFixed(1)}MΩ`;
  if (ohms >= 1000)
    return `${(ohms / 1000).toFixed(1)}kΩ`;
  return `${ohms.toFixed(1)}Ω`;
}
var resistorDivider = tool({
  description: "Design resistor voltage dividers with E24 standard values. Supports forward (Vin→Vout) and reverse (find R values) calculations. Includes current draw and power dissipation.",
  args: {
    mode: tool.schema.string().describe('"forward" = given R1, R2, Vin → calculate Vout. "design" = given Vin, Vout → find optimal R1, R2 from E24 series.'),
    vin: tool.schema.number().describe("Input voltage in volts"),
    vout: tool.schema.number().optional().describe("Desired output voltage (required for design mode)"),
    r1: tool.schema.number().optional().describe("Upper resistor in ohms (for forward mode)"),
    r2: tool.schema.number().optional().describe("Lower resistor in ohms (for forward mode)"),
    max_current_uA: tool.schema.number().optional().describe("Maximum allowed divider current in µA. Default: 100µA. Lower = better for battery."),
    load_impedance: tool.schema.number().optional().describe("Load impedance in ohms (e.g., ADC input impedance). Affects output voltage accuracy.")
  },
  async execute(args) {
    if (args.mode === "forward") {
      return JSON.stringify(forwardCalc(args), null, 2);
    }
    return JSON.stringify(designCalc(args), null, 2);
  }
});
function forwardCalc(args) {
  const r1 = args.r1 ?? 1e4;
  const r2 = args.r2 ?? 1e4;
  const vin = args.vin;
  const r2Eff = args.load_impedance ? r2 * args.load_impedance / (r2 + args.load_impedance) : r2;
  const vout = vin * (r2Eff / (r1 + r2Eff));
  const current = vin / (r1 + r2);
  const powerR1 = current * current * r1;
  const powerR2 = current * current * r2;
  return {
    input: { vin, r1: formatResistor(r1), r2: formatResistor(r2) },
    vout: Number(vout.toFixed(4)),
    divider_current_uA: Number((current * 1e6).toFixed(2)),
    power_r1_uW: Number((powerR1 * 1e6).toFixed(2)),
    power_r2_uW: Number((powerR2 * 1e6).toFixed(2)),
    ...args.load_impedance && {
      load_effect: {
        r2_effective: formatResistor(r2Eff),
        vout_no_load: Number((vin * (r2 / (r1 + r2))).toFixed(4)),
        vout_with_load: Number(vout.toFixed(4)),
        error_pct: Number(((vin * (r2 / (r1 + r2)) - vout) / (vin * (r2 / (r1 + r2))) * 100).toFixed(2))
      }
    }
  };
}
function designCalc(args) {
  const vin = args.vin;
  const vout = args.vout ?? vin / 2;
  const maxCurrent = (args.max_current_uA ?? 100) * 0.000001;
  const ratio = vout / vin;
  const rTotalMin = vin / maxCurrent;
  let bestR1 = 0;
  let bestR2 = 0;
  let bestError = Infinity;
  const decades = [1, 10, 100, 1000, 1e4, 1e5, 1e6];
  for (const d1 of decades) {
    for (const b1 of E24_BASE) {
      const r2Candidate = b1 * d1;
      const r1Ideal = r2Candidate * (1 / ratio - 1);
      const r1Nearest = nearestE24(r1Ideal);
      const total = r1Nearest + r2Candidate;
      if (total < rTotalMin * 0.5)
        continue;
      if (total > rTotalMin * 100)
        continue;
      const actualRatio = r2Candidate / (r1Nearest + r2Candidate);
      const error45 = Math.abs(actualRatio - ratio) / ratio;
      if (error45 < bestError) {
        bestError = error45;
        bestR1 = r1Nearest;
        bestR2 = r2Candidate;
      }
    }
  }
  const actualVout = vin * (bestR2 / (bestR1 + bestR2));
  const current = vin / (bestR1 + bestR2);
  return {
    target: { vin, vout_desired: vout, ratio: Number(ratio.toFixed(4)) },
    result: {
      R1: formatResistor(bestR1),
      R1_ohms: bestR1,
      R2: formatResistor(bestR2),
      R2_ohms: bestR2,
      vout_actual: Number(actualVout.toFixed(4)),
      error_mV: Number(((actualVout - vout) * 1000).toFixed(2)),
      error_pct: Number((bestError * 100).toFixed(3)),
      divider_current_uA: Number((current * 1e6).toFixed(2))
    },
    recommendations: [
      `Use 1% tolerance resistors for ${bestError * 100 < 0.5 ? "good" : "acceptable"} accuracy.`,
      current * 1e6 < 10 ? "Very low current — ensure ADC input impedance is >> R1+R2." : "Current draw acceptable for most applications."
    ]
  };
}

// src/tools/pin-mapper.ts
var ESP32_PINS = [
  { gpio: 0, functions: ["GPIO", "CLK_OUT1", "EMAC_TX_CLK"], touch: "T1", strapping: true, notes: "Boot mode select. Pull-up. LOW=download mode." },
  { gpio: 1, functions: ["GPIO", "U0TXD", "CLK_OUT3", "EMAC_RXD2"], notes: "UART0 TX (default console). Avoid for general use." },
  { gpio: 2, functions: ["GPIO", "HSPIWP", "HS2_DATA0", "SD_DATA0"], adc: "ADC2_CH2", touch: "T2", strapping: true, notes: "Must be LOW or floating for flash boot." },
  { gpio: 3, functions: ["GPIO", "U0RXD", "CLK_OUT2"], notes: "UART0 RX (default console). Avoid for general use." },
  { gpio: 4, functions: ["GPIO", "HSPIHD", "HS2_DATA1", "SD_DATA1", "EMAC_TX_ER"], adc: "ADC2_CH0", touch: "T0" },
  { gpio: 5, functions: ["GPIO", "VSPICS0", "HS1_DATA6", "EMAC_RX_CLK"], strapping: true, notes: "Strapping pin. HIGH at boot for SPI flash timing." },
  { gpio: 12, functions: ["GPIO", "HSPIQ", "HS2_DATA2", "SD_DATA2", "MTDI"], adc: "ADC2_CH5", touch: "T5", strapping: true, notes: "MTDI strapping. Sets flash voltage. Do NOT pull high if using 3.3V flash." },
  { gpio: 13, functions: ["GPIO", "HSPID", "HS2_DATA3", "SD_DATA3", "MTCK"], adc: "ADC2_CH4", touch: "T4" },
  { gpio: 14, functions: ["GPIO", "HSPICLK", "HS2_CLK", "SD_CLK", "MTMS"], adc: "ADC2_CH6", touch: "T6", notes: "Outputs PWM at boot." },
  { gpio: 15, functions: ["GPIO", "HSPICS0", "HS2_CMD", "SD_CMD", "MTDO"], adc: "ADC2_CH3", touch: "T3", strapping: true, notes: "Strapping pin. Controls UART0 debug output at boot." },
  { gpio: 16, functions: ["GPIO", "HS1_DATA4", "U2RXD", "EMAC_CLK_OUT"], notes: "OK for general use. Used by PSRAM on WROVER modules." },
  { gpio: 17, functions: ["GPIO", "HS1_DATA5", "U2TXD", "EMAC_CLK_OUT_180"], notes: "OK for general use. Used by PSRAM on WROVER modules." },
  { gpio: 18, functions: ["GPIO", "VSPICLK", "HS1_DATA7"] },
  { gpio: 19, functions: ["GPIO", "VSPIQ", "U0CTS", "EMAC_TXD0"] },
  { gpio: 21, functions: ["GPIO", "VSPIHD", "EMAC_TX_EN"], notes: "Default I2C SDA." },
  { gpio: 22, functions: ["GPIO", "VSPIWP", "U0RTS", "EMAC_TXD1"], notes: "Default I2C SCL." },
  { gpio: 23, functions: ["GPIO", "VSPID", "HS1_STROBE"] },
  { gpio: 25, functions: ["GPIO", "EMAC_RXD0"], adc: "ADC2_CH8", dac: "DAC1" },
  { gpio: 26, functions: ["GPIO", "EMAC_RXD1"], adc: "ADC2_CH9", dac: "DAC2" },
  { gpio: 27, functions: ["GPIO", "EMAC_RX_DV"], adc: "ADC2_CH7", touch: "T7" },
  { gpio: 32, functions: ["GPIO", "XTAL_32K_P"], adc: "ADC1_CH4", touch: "T9", notes: "32kHz crystal if RTC needed." },
  { gpio: 33, functions: ["GPIO", "XTAL_32K_N"], adc: "ADC1_CH5", touch: "T8", notes: "32kHz crystal if RTC needed." },
  { gpio: 34, functions: ["GPIO"], adc: "ADC1_CH6", input_only: true, notes: "Input only. No pullup/pulldown." },
  { gpio: 35, functions: ["GPIO"], adc: "ADC1_CH7", input_only: true, notes: "Input only. No pullup/pulldown." },
  { gpio: 36, functions: ["GPIO", "SENSOR_VP"], adc: "ADC1_CH0", input_only: true, notes: "Input only (SVP). No pullup/pulldown." },
  { gpio: 39, functions: ["GPIO", "SENSOR_VN"], adc: "ADC1_CH3", input_only: true, notes: "Input only (SVN). No pullup/pulldown." }
];
var pinMapper = tool({
  description: "ESP32 pin mapping tool. Find available GPIO pins by function (SPI, I2C, ADC, DAC, Touch, UART), check pin conflicts, identify strapping pins, and get pin assignment recommendations.",
  args: {
    action: tool.schema.string().describe('"find" = find pins by function, "check" = check pin assignment for conflicts, "available" = list all available pins, "info" = get details on a specific GPIO'),
    function_filter: tool.schema.string().optional().describe('Filter by function: "adc", "dac", "touch", "spi", "i2c", "uart", "input_only", "safe" (no strapping pins)'),
    gpio: tool.schema.number().optional().describe("GPIO number for info action"),
    assigned_pins: tool.schema.string().optional().describe('JSON array of already assigned pins for conflict check. Format: [{"gpio": 18, "use": "SPI_CLK"}, ...]'),
    mcu: tool.schema.string().optional().describe('MCU variant: "esp32" (default), "esp32s3", "esp32c3". Currently ESP32 classic is fully supported.')
  },
  async execute(args) {
    switch (args.action) {
      case "find":
        return JSON.stringify(findPins(args.function_filter ?? "safe"), null, 2);
      case "check":
        return JSON.stringify(checkConflicts(args.assigned_pins ?? "[]"), null, 2);
      case "available":
        return JSON.stringify(listAvailable(), null, 2);
      case "info":
        return JSON.stringify(getPinInfo(args.gpio ?? 0), null, 2);
      default:
        return `Unknown action: ${args.action}. Use: find, check, available, info`;
    }
  }
});
function findPins(filter) {
  let filtered;
  switch (filter) {
    case "adc":
      filtered = ESP32_PINS.filter((p) => p.adc);
      break;
    case "adc1":
      filtered = ESP32_PINS.filter((p) => p.adc?.startsWith("ADC1"));
      break;
    case "adc2":
      filtered = ESP32_PINS.filter((p) => p.adc?.startsWith("ADC2"));
      break;
    case "dac":
      filtered = ESP32_PINS.filter((p) => p.dac);
      break;
    case "touch":
      filtered = ESP32_PINS.filter((p) => p.touch);
      break;
    case "spi":
      filtered = ESP32_PINS.filter((p) => p.functions.some((f) => f.includes("SPI")));
      break;
    case "i2c":
      filtered = ESP32_PINS.filter((p) => [21, 22].includes(p.gpio));
      break;
    case "uart":
      filtered = ESP32_PINS.filter((p) => p.functions.some((f) => f.includes("U0") || f.includes("U2")));
      break;
    case "input_only":
      filtered = ESP32_PINS.filter((p) => p.input_only);
      break;
    case "safe":
      filtered = ESP32_PINS.filter((p) => !p.strapping && !p.input_only && p.gpio !== 1 && p.gpio !== 3);
      break;
    default:
      filtered = ESP32_PINS;
  }
  return {
    filter,
    count: filtered.length,
    pins: filtered.map((p) => ({
      gpio: p.gpio,
      functions: p.functions.join(", "),
      ...p.adc && { adc: p.adc },
      ...p.dac && { dac: p.dac },
      ...p.touch && { touch: p.touch },
      ...p.strapping && { strapping: true },
      ...p.input_only && { input_only: true },
      ...p.notes && { notes: p.notes }
    })),
    ...filter === "adc" && {
      warning: "ADC2 channels cannot be used when WiFi is active. Use ADC1 for WiFi projects."
    }
  };
}
function checkConflicts(assignedJson) {
  const assigned = JSON.parse(assignedJson);
  const conflicts = [];
  const warnings = [];
  for (const pin of assigned) {
    const info = ESP32_PINS.find((p) => p.gpio === pin.gpio);
    if (!info) {
      conflicts.push(`GPIO${pin.gpio} (${pin.use}): Invalid GPIO number for ESP32.`);
      continue;
    }
    if (info.strapping) {
      warnings.push(`GPIO${pin.gpio} (${pin.use}): Strapping pin! ${info.notes ?? "May affect boot behavior."}`);
    }
    if (info.input_only && !["ADC", "INPUT", "SENSOR"].some((f) => pin.use.toUpperCase().includes(f))) {
      conflicts.push(`GPIO${pin.gpio} (${pin.use}): Input-only pin — cannot be used as output.`);
    }
    if ([1, 3].includes(pin.gpio)) {
      warnings.push(`GPIO${pin.gpio} (${pin.use}): UART0 console pin. Will conflict with serial monitor.`);
    }
    if ([16, 17].includes(pin.gpio)) {
      warnings.push(`GPIO${pin.gpio} (${pin.use}): Used by PSRAM on ESP32-WROVER modules. Check your module.`);
    }
  }
  const gpioUsage = new Map;
  for (const pin of assigned) {
    const uses = gpioUsage.get(pin.gpio) ?? [];
    uses.push(pin.use);
    gpioUsage.set(pin.gpio, uses);
  }
  for (const [gpio, uses] of gpioUsage) {
    if (uses.length > 1) {
      conflicts.push(`GPIO${gpio}: Assigned to multiple functions: ${uses.join(", ")}`);
    }
  }
  return {
    assigned_pins: assigned.length,
    conflicts: conflicts.length > 0 ? conflicts : "None",
    warnings: warnings.length > 0 ? warnings : "None",
    status: conflicts.length === 0 ? "OK" : "CONFLICTS FOUND"
  };
}
function listAvailable() {
  return {
    total_gpios: ESP32_PINS.length,
    safe_gpios: ESP32_PINS.filter((p) => !p.strapping && !p.input_only && p.gpio !== 1 && p.gpio !== 3).length,
    categories: {
      strapping: ESP32_PINS.filter((p) => p.strapping).map((p) => p.gpio),
      input_only: ESP32_PINS.filter((p) => p.input_only).map((p) => p.gpio),
      uart0_console: [1, 3],
      psram_wrover: [16, 17],
      adc1_wifi_safe: ESP32_PINS.filter((p) => p.adc?.startsWith("ADC1")).map((p) => p.gpio),
      adc2_no_wifi: ESP32_PINS.filter((p) => p.adc?.startsWith("ADC2")).map((p) => p.gpio),
      dac: ESP32_PINS.filter((p) => p.dac).map((p) => p.gpio),
      touch: ESP32_PINS.filter((p) => p.touch).map((p) => p.gpio)
    }
  };
}
function getPinInfo(gpio) {
  const info = ESP32_PINS.find((p) => p.gpio === gpio);
  if (!info)
    return { error: `GPIO${gpio} not found in ESP32 pin map.` };
  return {
    gpio: info.gpio,
    functions: info.functions,
    adc: info.adc ?? "N/A",
    dac: info.dac ?? "N/A",
    touch: info.touch ?? "N/A",
    strapping: info.strapping ?? false,
    input_only: info.input_only ?? false,
    notes: info.notes ?? "General purpose GPIO. Safe to use."
  };
}

// src/tools/decoupling-advisor.ts
var KNOWN_ICS = {
  esp32: {
    name: "ESP32",
    category: "MCU + WiFi/BT",
    vcc_pins: 4,
    recommended_bulk_uF: 22,
    recommended_bypass_nF: 100,
    bypass_per_pin: true,
    extra_caps: "10uF tantalum on 3.3V rail near module",
    notes: "WiFi TX bursts draw 300-500mA peaks. Ensure low-ESR bulk cap."
  },
  "esp32-s3": {
    name: "ESP32-S3",
    category: "MCU + WiFi/BT",
    vcc_pins: 5,
    recommended_bulk_uF: 22,
    recommended_bypass_nF: 100,
    bypass_per_pin: true,
    extra_caps: "10uF MLCC (X5R/X7R) + 100uF tantalum bulk",
    notes: "USB-OTG adds transient load. Add 4.7uF near USB VBUS."
  },
  stm32f4: {
    name: "STM32F4xx",
    category: "MCU",
    vcc_pins: 5,
    recommended_bulk_uF: 4.7,
    recommended_bypass_nF: 100,
    bypass_per_pin: true,
    extra_caps: "1uF on VDDA, 4.7uF + 1uF on VCAP pins",
    notes: "VCAP pins require specific values per datasheet. Do NOT omit."
  },
  ldo: {
    name: "Generic LDO",
    category: "Power",
    vcc_pins: 1,
    recommended_bulk_uF: 10,
    recommended_bypass_nF: 100,
    bypass_per_pin: false,
    extra_caps: "Input: 10uF, Output: 10uF minimum. Check datasheet for stability requirements.",
    notes: "Some LDOs require ESR in specific range for stability. Tantalum or X5R MLCC recommended."
  },
  dcdc: {
    name: "Generic DC-DC Buck",
    category: "Power",
    vcc_pins: 1,
    recommended_bulk_uF: 22,
    recommended_bypass_nF: 100,
    bypass_per_pin: false,
    extra_caps: "Input: 22uF low-ESR, Output: 22uF low-ESR. Follow datasheet exactly for inductor and caps.",
    notes: "DC-DC converter caps are CRITICAL for operation. Wrong values cause oscillation or failure."
  },
  opamp: {
    name: "Generic Op-Amp",
    category: "Analog",
    vcc_pins: 2,
    recommended_bulk_uF: 10,
    recommended_bypass_nF: 100,
    bypass_per_pin: true,
    notes: "Place 100nF as close as possible to each supply pin. For high-speed op-amps, add 10pF in parallel."
  },
  adc_external: {
    name: "External ADC (ADS1115/MCP3008)",
    category: "Analog",
    vcc_pins: 2,
    recommended_bulk_uF: 10,
    recommended_bypass_nF: 100,
    bypass_per_pin: true,
    extra_caps: "100nF + 10uF on AVDD. Ferrite bead between digital and analog supply.",
    notes: "Separate analog and digital ground planes. Star-ground at ADC."
  }
};
var decouplingAdvisor = tool({
  description: "Recommend decoupling capacitor placement and values for ICs in embedded designs. Covers ESP32, STM32, LDOs, DC-DC converters, ADCs, and op-amps. Includes PCB layout guidelines.",
  args: {
    ic_type: tool.schema.string().describe('IC type: "esp32", "esp32-s3", "stm32f4", "ldo", "dcdc", "opamp", "adc_external", or "custom"'),
    custom_vcc_pins: tool.schema.number().optional().describe("Number of VCC pins (for custom IC type)"),
    operating_freq_MHz: tool.schema.number().optional().describe("Operating frequency in MHz. Higher freq = more critical bypass placement."),
    switching_freq_MHz: tool.schema.number().optional().describe("Switching frequency for DC-DC converters in MHz."),
    board_layers: tool.schema.number().optional().describe("Number of PCB layers (2, 4, 6). Affects ground plane recommendations.")
  },
  async execute(args) {
    const profile = KNOWN_ICS[args.ic_type];
    if (!profile && args.ic_type !== "custom") {
      return JSON.stringify({
        error: `Unknown IC type: ${args.ic_type}`,
        available: Object.keys(KNOWN_ICS)
      }, null, 2);
    }
    const vccPins = profile?.vcc_pins ?? args.custom_vcc_pins ?? 1;
    const freqMHz = args.operating_freq_MHz ?? 160;
    const bom = [];
    const bypassPerPin = profile?.bypass_per_pin ?? true;
    bom.push({
      value: `${profile?.recommended_bypass_nF ?? 100}nF`,
      quantity: bypassPerPin ? vccPins : 1,
      type: "MLCC C0G/X7R 0402 or 0603",
      purpose: "High-frequency bypass per VCC pin"
    });
    bom.push({
      value: `${profile?.recommended_bulk_uF ?? 10}uF`,
      quantity: 1,
      type: "MLCC X5R/X7R 0805 or 1206",
      purpose: "Bulk decoupling for transient current demand"
    });
    if (freqMHz > 200) {
      bom.push({
        value: "10pF",
        quantity: vccPins,
        type: "MLCC C0G 0402",
        purpose: "Ultra-high-frequency bypass (>200MHz harmonics)"
      });
    }
    if (profile?.extra_caps) {
      bom.push({
        value: profile.extra_caps,
        quantity: 1,
        type: "See description",
        purpose: "IC-specific requirement"
      });
    }
    const layers = args.board_layers ?? 2;
    const layoutRules = [
      "Place bypass caps on SAME LAYER as IC, within 3mm of VCC pin.",
      "Route cap to VCC pin directly, then to ground plane via shortest path.",
      "Use wide traces (>0.3mm) or direct pad-to-pad routing for bypass caps.",
      layers >= 4 ? "Use dedicated ground plane (layer 2). Via directly under bypass cap pad to ground plane." : "On 2-layer board: use ground fill on bottom layer. Keep ground return path short.",
      "Do NOT route signal traces between IC and its bypass caps.",
      "Place bulk cap within 10mm of IC. Bulk cap is less placement-critical than bypass."
    ];
    if (args.ic_type === "dcdc" || args.ic_type === "ldo") {
      layoutRules.push("Input cap MUST be close to regulator input pin.", "Output cap MUST be close to regulator output pin.", "Keep input and output current loops as small as possible.");
    }
    return JSON.stringify({
      ic: profile?.name ?? "Custom IC",
      category: profile?.category ?? "Unknown",
      vcc_pins: vccPins,
      operating_freq_MHz: freqMHz,
      bom,
      layout_rules: layoutRules,
      ...profile?.notes && { notes: profile.notes },
      general_tips: [
        "Always use X7R or C0G dielectric. Avoid Y5V (loses capacitance with voltage/temp).",
        "MLCC capacitance drops with DC bias. A '10uF' 0402 at 3.3V may be only 4uF effective.",
        "For critical analog circuits, use C0G caps (no piezoelectric noise).",
        "Check self-resonant frequency (SRF) of bypass caps — must be above operating frequency."
      ]
    }, null, 2);
  }
});

// ---------------------------------------------------------------------------
// 注册
// ---------------------------------------------------------------------------

const TOOLS: Record<string, any> = {
  "embedded-power-calculator": powerCalculator,
  "embedded-impedance-calculator": impedanceCalculator,
  "embedded-resistor-divider": resistorDivider,
  "embedded-pin-mapper": pinMapper,
  "embedded-decoupling-advisor": decouplingAdvisor,
}

const HOME = process.env.HOME ?? "~"
const MCP_DIR = join(HOME, ".local/share/oh-my-embedded")
const MCP_TIMEOUT = { startup: 30_000 }

function commandExists(cmd: string): boolean {
  try {
    execFileSync("sh", ["-c", `command -v ${cmd}`], { stdio: "ignore" })
    return true
  } catch {
    return false
  }
}

const KICAD_PYTHON_PATHS = [
  "/usr/lib/python3/dist-packages",
  "/usr/local/lib/python3/dist-packages",
  "/Applications/KiCad/KiCad.app/Contents/Frameworks/Python.framework/Versions/3.9/lib/python3.9/site-packages",
]

function findKicadPythonPath(): string | undefined {
  for (const p of KICAD_PYTHON_PATHS) {
    if (existsSync(join(p, "pcbnew.py"))) return p
  }
  try {
    const out = execFileSync("python3", ["-c", "import pcbnew; print(pcbnew.__file__)"], {
      encoding: "utf8",
    }).trim()
    if (out) return dirname(out)
  } catch {}
  return undefined
}

function registerMcp(editor: any) {
  const espMcpDir = join(MCP_DIR, "esp-mcp")
  if (existsSync(espMcpDir)) {
    editor.set("esp-mcp", {
      type: "local",
      command: ["uv", "run", "--directory", espMcpDir, "--python", "3.11", "python", "main.py"],
      timeout: MCP_TIMEOUT,
    })
  }

  const kicadEntry = join(MCP_DIR, "kicad-mcp-server", "dist", "index.js")
  const kicadPythonPath = existsSync(kicadEntry) ? findKicadPythonPath() : undefined
  if (existsSync(kicadEntry) && kicadPythonPath) {
    editor.set("kicad-mcp", {
      type: "local",
      command: ["node", kicadEntry],
      environment: { PYTHONPATH: kicadPythonPath },
      timeout: MCP_TIMEOUT,
    })
  }

  const jlcEntry = join(MCP_DIR, "jlc-cli", "packages", "mcp", "dist", "index.js")
  if (existsSync(jlcEntry)) {
    editor.set("jlcpcb-mcp", {
      type: "local",
      command: ["node", jlcEntry],
      timeout: MCP_TIMEOUT,
    })
  }

  if (commandExists("uvx")) {
    editor.set("spicebridge", {
      type: "local",
      command: ["uvx", "spicebridge"],
      timeout: MCP_TIMEOUT,
    })
  }
  if (commandExists("mcp-server-gdb")) {
    editor.set("mcp-server-gdb", {
      type: "local",
      command: ["mcp-server-gdb"],
      timeout: MCP_TIMEOUT,
    })
  }
  if (commandExists("serial-mcp-server")) {
    editor.set("serial-mcp-server", {
      type: "local",
      command: ["serial-mcp-server"],
      timeout: MCP_TIMEOUT,
    })
  }
}

export default Plugin.define({
  id: "oh-my-embedded",
  async setup(ctx) {
    await ctx.tool.transform((editor) => {
      for (const [name, def] of Object.entries(TOOLS)) {
        editor.add({
          name,
          description: def.description,
          input: def.input,
          async execute(args: any) {
            return { content: await def.execute(args) }
          },
        })
      }
    })

    // 方便验证：把实际注册的 tool id 写进日志
    for (const t of await ctx.tool.list()) {
      if (t.id.startsWith("embedded-")) console.log(`[oh-my-embedded] tool registered: ${t.id}`)
    }

    await ctx.mcp.transform((editor) => registerMcp(editor))
  },
})

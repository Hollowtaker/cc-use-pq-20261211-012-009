/**
 * Exact measurement handling for inspection readings.
 *
 * Older equipment stores a plain unsigned integer in its original unit
 * (the legacy 9-byte `check` record). Newer records keep extra digits:
 * an exact unscaled significand plus a decimal scale and a unit code.
 *
 * Every threshold comparison goes through bigint rational arithmetic so that
 * values such as 90.004 and 89.996 are judged against a 90 threshold without
 * ever rounding through a JavaScript number or collapsing to a short integer.
 */

/** JSON-safe exact reading: physical value = digits / 10^scale, in `unit`. */
export interface Reading {
  /** Exact signed unscaled integer rendered as a decimal string (e.g. "90004"). */
  digits: string;
  /** Number of decimal places (0..9). */
  scale: number;
  /** Canonical unit code: "" for the record/nominal unit, otherwise a registry code. */
  unit: string;
}

export interface ExactMeasure {
  significand: bigint;
  scale: number;
  unit: string;
}

interface UnitFactor {
  symbol: string;
  /** Factor to the registry base unit (micrometre) as num/den rational. */
  num: bigint;
  den: bigint;
}

/** Length/thickness units used by the fictional coating line, all exact rationals. */
export const UNITS: Record<string, UnitFactor> = {
  "": { symbol: "", num: 1n, den: 1n },
  um: { symbol: "µm", num: 1n, den: 1n },
  nm: { symbol: "nm", num: 1n, den: 1000n },
  mm: { symbol: "mm", num: 1000n, den: 1n },
  cm: { symbol: "cm", num: 10_000n, den: 1n },
  mil: { symbol: "mil", num: 127n, den: 5n }, // 1 mil = 25.4 µm = 127/5 µm
  in: { symbol: "in", num: 25_400n, den: 1n }, // 1 inch = 25 400 µm
};

/** Wire unit codes used by the extended check record (byte at offset 11). */
export const UNIT_CODES: Record<number, string> = {
  0: "",
  1: "um",
  2: "nm",
  3: "mm",
  4: "cm",
  5: "mil",
  6: "in",
};

const CODE_BY_UNIT = new Map(Object.entries(UNIT_CODES).map(([code, unit]) => [unit, Number(code)]));

export function unitCode(unit: string): number {
  const code = CODE_BY_UNIT.get(unit ?? "");
  if (code === undefined) throw new Error("unsupported measurement unit: " + unit);
  return code;
}

export function unitFromCode(code: number): string {
  const unit = UNIT_CODES[code];
  if (unit === undefined) throw new Error("unknown measurement unit code: " + code);
  return unit;
}

export function isReading(value: unknown): value is Reading {
  return !!value && typeof value === "object" &&
    typeof (value as Reading).digits === "string" &&
    /^-?\d+$/.test((value as Reading).digits) &&
    Number.isInteger((value as Reading).scale) &&
    (value as Reading).scale >= 0 && (value as Reading).scale <= 9 &&
    typeof (value as Reading).unit === "string";
}

export function toExact(reading: Reading): ExactMeasure {
  let significand: bigint;
  try {
    significand = BigInt(reading.digits);
  } catch {
    throw new Error("invalid exact reading digits: " + reading.digits);
  }
  if (!Number.isInteger(reading.scale) || reading.scale < 0 || reading.scale > 9) {
    throw new Error("invalid reading scale");
  }
  return { significand, scale: reading.scale, unit: reading.unit ?? "" };
}

export function legacyReading(value: number, unit = ""): Reading {
  if (!Number.isSafeInteger(value)) throw new Error("legacy reading must be an integer");
  return { digits: String(value), scale: 0, unit };
}

const POW10 = [1n, 10n, 100n, 1000n, 10_000n, 100_000n, 1_000_000n, 10_000_000n, 100_000_000n, 1_000_000_000n];

function pow10(scale: number): bigint {
  const factor = POW10[scale];
  if (factor === undefined) throw new Error("scale out of range");
  return factor;
}

/**
 * Exact three-way comparison of two readings, honouring original units.
 * Returns -1 when a < b, 0 when equal, 1 when a > b.
 */
export function compareReadings(a: Reading, b: Reading): -1 | 0 | 1 {
  const left = toExact(a);
  const right = toExact(b);
  const fa = UNITS[left.unit];
  const fb = UNITS[right.unit];
  // Same nominal unit (or a unit not in the registry): align decimal scales
  // directly. This is also the legacy integer path (both scale 0, unit "").
  if (!fa || !fb || left.unit === right.unit || left.unit === "" || right.unit === "") {
    const lhs = left.significand * pow10(right.scale);
    const rhs = right.significand * pow10(left.scale);
    return lhs > rhs ? 1 : lhs < rhs ? -1 : 0;
  }
  // Different registered units: compare rational values in the base unit.
  // value = significand / 10^scale * num / den
  const lhs = left.significand * fa.num * pow10(right.scale) * fb.den;
  const rhs = right.significand * fb.num * pow10(left.scale) * fa.den;
  return lhs > rhs ? 1 : lhs < rhs ? -1 : 0;
}

/** Render the exact decimal text without losing any recorded digit. */
export function formatDecimal(digits: string, scale: number): string {
  if (!/^-?\d+$/.test(digits)) throw new Error("invalid decimal digits");
  if (!Number.isInteger(scale) || scale < 0 || scale > 9) throw new Error("invalid scale");
  const negative = digits.startsWith("-");
  const raw = negative ? digits.slice(1) : digits;
  let text: string;
  if (scale === 0) {
    text = raw;
  } else if (raw.length <= scale) {
    text = "0." + "0".repeat(scale - raw.length) + raw;
  } else {
    text = raw.slice(0, raw.length - scale) + "." + raw.slice(raw.length - scale);
  }
  return (negative ? "-" : "") + text;
}

/** Human-readable original-unit reading, e.g. "89.996 µm". */
export function formatReading(reading: Reading): string {
  const decimal = formatDecimal(reading.digits, reading.scale);
  const factor = UNITS[reading.unit];
  const symbol = factor?.symbol ?? reading.unit;
  return symbol ? decimal + " " + symbol : decimal;
}

/**
 * Coarse short-integer projection of an exact reading: truncation toward zero
 * to whole nominal units. This is the lossy view a legacy short-integer
 * pipeline would see; it exists so callers can demonstrate the threshold trap.
 */
export function shortIntegerProjection(reading: Reading): number {
  const exact = toExact(reading);
  const coarse = exact.significand / pow10(exact.scale);
  if (coarse < 0n || coarse > 0xffffffffn) throw new Error("coarse reading does not fit u32");
  return Number(coarse);
}

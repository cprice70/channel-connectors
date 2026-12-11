import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import {
  decimalFromScaledInteger,
  decimalStringFromJsonNumber,
  decimalStringOf,
  multiplyDecimalString,
  sumDecimalStrings,
} from "./money.js";

describe("decimalFromScaledInteger", () => {
  it("shifts the decimal point for a divisor of 100", () => {
    expect(decimalFromScaledInteger(1234, 100)).toBe("12.34");
  });

  it("keeps three places for a divisor of 1000 rather than rounding to two", () => {
    expect(decimalFromScaledInteger(1234, 1000)).toBe("1.234");
  });

  it("treats a divisor of 1 as a whole number", () => {
    expect(decimalFromScaledInteger(1234, 1)).toBe("1234");
  });

  it("pads when the amount has fewer digits than the divisor implies", () => {
    expect(decimalFromScaledInteger(5, 100)).toBe("0.05");
  });

  it("handles zero", () => {
    expect(decimalFromScaledInteger(0, 100)).toBe("0.00");
  });

  it("keeps the sign on a refund", () => {
    expect(decimalFromScaledInteger(-1234, 100)).toBe("-12.34");
  });

  it("multiplies before scaling, so a unit price times quantity stays exact", () => {
    // 5.00 x 3 = 15.00, computed as (500 * 3) / 100 with no float in sight
    expect(decimalFromScaledInteger(500 * 3, 100)).toBe("15.00");
  });

  it("refuses a divisor that is not a power of ten rather than rounding", () => {
    expect(decimalFromScaledInteger(1234, 3)).toBeNull();
  });

  it("refuses a zero or negative divisor", () => {
    expect(decimalFromScaledInteger(1234, 0)).toBeNull();
    expect(decimalFromScaledInteger(1234, -100)).toBeNull();
  });

  it("refuses a non-integer amount", () => {
    expect(decimalFromScaledInteger(12.5, 100)).toBeNull();
    expect(decimalFromScaledInteger(Number.NaN, 100)).toBeNull();
    expect(decimalFromScaledInteger(Number.POSITIVE_INFINITY, 100)).toBeNull();
  });

  it("refuses an amount past the safe integer range, where precision is already lost", () => {
    // A caller multiplying a unit price by a quantity can land here, and the
    // product would render as a plausible but wrong number.
    expect(decimalFromScaledInteger(Number.MAX_SAFE_INTEGER + 2, 100)).toBeNull();
  });

  it("still accepts the largest safe integer", () => {
    expect(decimalFromScaledInteger(Number.MAX_SAFE_INTEGER, 100)).not.toBeNull();
  });
});

describe("multiplyDecimalString", () => {
  it("multiplies a two-decimal price by a whole quantity", () => {
    expect(multiplyDecimalString("5.00", 3)).toBe("15.00");
  });

  it("multiplies a price with a different number of decimal places", () => {
    expect(multiplyDecimalString("1.999", 2)).toBe("3.998");
  });

  it("keeps a whole-number price whole", () => {
    expect(multiplyDecimalString("12", 4)).toBe("48");
  });

  it("keeps the sign on a negative price", () => {
    expect(multiplyDecimalString("-5.00", 2)).toBe("-10.00");
  });

  it("refuses a quantity that is not a positive integer", () => {
    expect(multiplyDecimalString("5.00", 0)).toBeNull();
    expect(multiplyDecimalString("5.00", -1)).toBeNull();
    expect(multiplyDecimalString("5.00", 1.5)).toBeNull();
  });

  it("refuses a string that is not a plain decimal", () => {
    expect(multiplyDecimalString("", 2)).toBeNull();
    expect(multiplyDecimalString("USD 5.00", 2)).toBeNull();
    expect(multiplyDecimalString("5.00.00", 2)).toBeNull();
    expect(multiplyDecimalString("5e2", 2)).toBeNull();
  });

  it("refuses when the product would exceed a safe integer", () => {
    expect(multiplyDecimalString(String(Number.MAX_SAFE_INTEGER), 2)).toBeNull();
  });
});

describe("decimalStringOf", () => {
  it("accepts a plain decimal string", () => {
    expect(decimalStringOf("12.34")).toBe("12.34");
  });

  it("accepts a whole number and a negative", () => {
    expect(decimalStringOf("1234")).toBe("1234");
    expect(decimalStringOf("-12.34")).toBe("-12.34");
  });

  it("trims surrounding whitespace", () => {
    expect(decimalStringOf(" 12.34 ")).toBe("12.34");
  });

  it("rejects anything that is not a decimal string", () => {
    expect(decimalStringOf("")).toBeNull();
    expect(decimalStringOf("USD 12.34")).toBeNull();
    expect(decimalStringOf("12.34.56")).toBeNull();
    expect(decimalStringOf("1e5")).toBeNull();
    expect(decimalStringOf(undefined)).toBeNull();
    expect(decimalStringOf(null)).toBeNull();
  });

  it("rejects a number, because a float must never reach a money column", () => {
    expect(decimalStringOf(12.34)).toBeNull();
  });
});

describe("decimalStringFromJsonNumber", () => {
  it("keeps the literal a marketplace sent as a JSON number", () => {
    expect(decimalStringFromJsonNumber(24.95)).toBe("24.95");
    expect(decimalStringFromJsonNumber(1.5)).toBe("1.5");
    expect(decimalStringFromJsonNumber(0)).toBe("0");
    expect(decimalStringFromJsonNumber(-3.1)).toBe("-3.1");
  });

  it("accepts a decimal string as-is", () => {
    expect(decimalStringFromJsonNumber(" 7.00 ")).toBe("7.00");
  });

  it("refuses values it cannot render exactly", () => {
    expect(decimalStringFromJsonNumber(1e21)).toBeNull();
    // Shortest round-trip text is "0.30000000000000004": 17 significant digits.
    expect(decimalStringFromJsonNumber(0.1 + 0.2)).toBeNull();
    expect(decimalStringFromJsonNumber(Number.NaN)).toBeNull();
    expect(decimalStringFromJsonNumber("12,00")).toBeNull();
    expect(decimalStringFromJsonNumber(null)).toBeNull();
    expect(decimalStringFromJsonNumber(undefined)).toBeNull();
  });

  it("pins edge cases around zero, precision and exponent form", () => {
    expect(decimalStringFromJsonNumber(-0)).toBe("0");
    expect(decimalStringFromJsonNumber(1e-7)).toBeNull();
    expect(decimalStringFromJsonNumber(0.05)).toBe("0.05");
    expect(decimalStringFromJsonNumber(24.5)).toBe("24.5");
    expect(decimalStringFromJsonNumber(1234567890.12345)).toBe("1234567890.12345");
    expect(decimalStringFromJsonNumber(1234567890123456)).toBeNull();
  });
});

describe("sumDecimalStrings", () => {
  it("adds exactly, keeping the widest scale", () => {
    expect(sumDecimalStrings(["24.95", "1.5"])).toBe("26.45");
    expect(sumDecimalStrings(["10", "2.25", "-0.25"])).toBe("12.00");
    expect(sumDecimalStrings(["5"])).toBe("5");
  });

  it("sums nothing to zero", () => {
    expect(sumDecimalStrings([])).toBe("0");
  });

  it("returns null when any value is missing or malformed", () => {
    expect(sumDecimalStrings(["1.00", null])).toBeNull();
    expect(sumDecimalStrings(["1.00", "abc"])).toBeNull();
  });

  it("pins edge cases around negatives and safe-integer overflow", () => {
    expect(sumDecimalStrings(["-5.00", "1.25"])).toBe("-3.75");
    expect(sumDecimalStrings(["-0.25"])).toBe("-0.25");
    expect(sumDecimalStrings(["9007199254740991", "1"])).toBeNull();
  });
});

it("never converts money through a float", () => {
  const sources = [
    "src/money.ts",
    "src/etsy/orders.ts",
    "src/amazon/orders.ts",
    "src/walmart/orders.ts",
  ];
  for (const path of sources) {
    const source = readFileSync(path, "utf8");
    // parseFloat and Number() used loosely on a money value silently round.
    expect(source, `${path} must not use parseFloat`).not.toMatch(/parseFloat/);
    expect(source, `${path} must not use toFixed`).not.toMatch(/toFixed/);
  }
});

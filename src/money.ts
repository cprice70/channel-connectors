/**
 * Money as a decimal string, never a float.
 *
 * These values end up in NUMERIC columns that feed revenue reports. A float
 * cannot represent 0.1 exactly, so nothing here converts through one: the
 * decimal point is moved by string manipulation on an integer.
 */

/**
 * Renders an integer amount scaled by a power-of-ten divisor, e.g. (1234, 100) -> "12.34".
 *
 * Returns null rather than guessing when the inputs cannot be represented exactly:
 * a non-integer or unsafely large amount, a non-positive divisor, or a divisor
 * that is not a power of ten. Etsy always uses powers of ten; anything else means
 * the shape changed and a wrong number is worse than no number.
 */
export function decimalFromScaledInteger(amount: number, divisor: number): string | null {
  if (!Number.isSafeInteger(amount)) return null;
  if (!Number.isSafeInteger(divisor) || divisor <= 0) return null;

  const places = Math.round(Math.log10(divisor));
  if (10 ** places !== divisor) return null;
  if (places === 0) return String(amount);

  const negative = amount < 0;
  const digits = String(Math.abs(amount)).padStart(places + 1, "0");
  const whole = digits.slice(0, digits.length - places);
  const fraction = digits.slice(digits.length - places);
  return `${negative ? "-" : ""}${whole}.${fraction}`;
}

/**
 * Multiplies a plain decimal string by a positive integer quantity, exactly,
 * e.g. ("5.00", 3) -> "15.00". Used to turn a marketplace's per-unit price into
 * an extended line total without ever converting through a float.
 *
 * Returns null when the string is not a plain decimal, when the quantity is
 * not a positive integer, or when the multiplication would exceed a safe
 * integer -- the same "null over a wrong number" rule as the rest of this file.
 */
export function multiplyDecimalString(decimal: string, quantity: number): string | null {
  if (!Number.isSafeInteger(quantity) || quantity < 1) return null;

  // Validated once, by the one function whose job is deciding what a decimal
  // string looks like, rather than a second regex here that could quietly
  // drift from decimalStringOf's over time.
  const validated = decimalStringOf(decimal);
  if (validated === null) return null;

  const match = /^(-?)(\d+)(?:\.(\d+))?$/.exec(validated);
  if (!match) return null;
  const [, sign, whole, fraction = ""] = match;

  const magnitude = Number(whole + fraction);
  if (!Number.isSafeInteger(magnitude)) return null;

  const product = magnitude * quantity;
  if (!Number.isSafeInteger(product)) return null;

  return decimalFromScaledInteger(sign === "-" ? -product : product, 10 ** fraction.length);
}

/**
 * A decimal string exactly as the marketplace sent it, or null.
 *
 * Numbers are rejected on purpose. Accepting one would mean a float had already
 * carried the value, and by then any rounding has happened.
 */
export function decimalStringOf(value: unknown): string | null {
  if (typeof value !== "string") return null;
  const trimmed = value.trim();
  return /^-?\d+(\.\d+)?$/.test(trimmed) ? trimmed : null;
}

/**
 * Money from a marketplace that sends amounts as JSON numbers, as a decimal string.
 *
 * JSON.parse has already turned the text into a double, so the question is
 * whether that double still says exactly what the marketplace wrote.
 * String(n) returns the same value the marketplace wrote, with trailing
 * zeros dropped (24.50 becomes "24.5"), for any literal of 15 or fewer
 * significant digits. This returns null when that shortest round-trip form
 * has more than 15 significant digits or uses exponent notation, and for
 * non-finite numbers: a wrong amount is worse than no amount. A literal
 * longer than 15 digits was already rounded by JSON.parse and cannot be
 * recovered here.
 *
 * A string is accepted and validated the same way decimalStringOf does.
 */
export function decimalStringFromJsonNumber(value: unknown): string | null {
  if (typeof value === "string") return decimalStringOf(value);
  if (typeof value !== "number" || !Number.isFinite(value)) return null;

  const text = String(value);
  if (!/^-?\d+(\.\d+)?$/.test(text)) return null;

  const significant = text.replace(/[-.]/g, "").replace(/^0+/, "");
  return significant.length > 15 ? null : text;
}

/**
 * Adds decimal strings exactly, e.g. ["24.95", "1.5"] -> "26.45", at the
 * widest scale among the inputs. An empty list sums to "0".
 *
 * Returns null when any value is null or not a plain decimal, or when the
 * scaled total would exceed a safe integer.
 */
export function sumDecimalStrings(values: readonly (string | null)[]): string | null {
  const parts: { negative: boolean; whole: string; fraction: string }[] = [];
  let places = 0;

  for (const value of values) {
    const validated = value === null ? null : decimalStringOf(value);
    if (validated === null) return null;
    const match = /^(-?)(\d+)(?:\.(\d+))?$/.exec(validated);
    if (!match) return null;
    const [, sign, whole, fraction = ""] = match;
    parts.push({ negative: sign === "-", whole: whole!, fraction });
    places = Math.max(places, fraction.length);
  }

  let total = 0;
  for (const part of parts) {
    const scaled = Number(part.whole + part.fraction.padEnd(places, "0"));
    if (!Number.isSafeInteger(scaled)) return null;
    total += part.negative ? -scaled : scaled;
    if (!Number.isSafeInteger(total)) return null;
  }

  return decimalFromScaledInteger(total, 10 ** places);
}

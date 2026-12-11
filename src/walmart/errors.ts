export class WalmartApiError extends Error {
  constructor(
    readonly status: number,
    readonly path: string,
    message: string,
    /** Calls left in this endpoint's token bucket, when Walmart says. */
    readonly tokenCount: number | null = null,
    /** Walmart's own error code (e.g. CONTENT_NOT_FOUND.GMP_ORDER_API), when it sent one. */
    readonly code: string | null = null,
  ) {
    super(message);
    this.name = "WalmartApiError";
  }
}

/**
 * Pulls a human-readable detail out of Walmart's various error body shapes:
 * the token endpoint's `error_description`, the API's `error[]` or
 * `errors.error[]`, and the top-level `errors[]` array Items/Feeds use.
 */
export function walmartErrorDetail(body: unknown): string | null {
  if (typeof body !== "object" || body === null) return null;
  const record = body as Record<string, unknown>;

  if (typeof record.error_description === "string") return record.error_description;

  const errorList = Array.isArray(record.error)
    ? record.error
    : Array.isArray((record.errors as Record<string, unknown> | undefined)?.error)
      ? ((record.errors as Record<string, unknown>).error as unknown[])
      : Array.isArray(record.errors)
        ? record.errors
        : null;

  const first = errorList?.[0] as Record<string, unknown> | undefined;
  if (typeof first?.description === "string") return first.description;
  return null;
}

/**
 * Pulls Walmart's own error code out of the same body shapes as
 * walmartErrorDetail: `error[0].code`, `errors.error[0].code`, or
 * `errors[0].code`.
 */
export function walmartErrorCode(body: unknown): string | null {
  if (typeof body !== "object" || body === null) return null;
  const record = body as Record<string, unknown>;

  const errorList = Array.isArray(record.error)
    ? record.error
    : Array.isArray((record.errors as Record<string, unknown> | undefined)?.error)
      ? ((record.errors as Record<string, unknown>).error as unknown[])
      : Array.isArray(record.errors)
        ? record.errors
        : null;

  const first = errorList?.[0] as Record<string, unknown> | undefined;
  return typeof first?.code === "string" ? first.code : null;
}

import { WALMART_HOSTS, WALMART_SERVICE_NAME, type WalmartEnvironment } from "./constants.js";
import { WalmartApiError, walmartErrorCode, walmartErrorDetail } from "./errors.js";

type Fetch = typeof fetch;

export interface WalmartCredentials {
  clientId: string;
  clientSecret: string;
  environment: WalmartEnvironment;
}

/**
 * Walmart refused the client ID and secret (401 from the token endpoint).
 * The HTTP client also throws it when Walmart rejects a freshly minted access token.
 */
export class WalmartAuthError extends Error {
  constructor(message: string, options?: { cause?: unknown }) {
    super(message, options);
    this.name = "WalmartAuthError";
  }
}

/** The token endpoint could not be reached at all (network failure, timeout, etc). */
export class WalmartUnreachableError extends Error {
  constructor(message: string, options?: { cause?: unknown }) {
    super(message, options);
    this.name = "WalmartUnreachableError";
  }
}

export interface WalmartTokenProvider {
  getAccessToken(): Promise<string>;
  /** Drops the cached token so the next call mints a new one (after a 401). */
  invalidate(): void;
}

export interface WalmartTokenOptions {
  fetch?: Fetch;
  now?: () => number;
  correlationId?: () => string;
}

/**
 * Mints access tokens from a seller's own client ID and secret (the
 * client-credentials grant), caching each until a minute before it expires.
 * Walmart issues 15-minute tokens, so nothing is worth persisting.
 */
export function createWalmartTokenProvider(credentials: WalmartCredentials, options: WalmartTokenOptions = {}): WalmartTokenProvider {
  const doFetch = options.fetch ?? fetch;
  const now = options.now ?? Date.now;
  const correlationId = options.correlationId ?? (() => crypto.randomUUID());
  let cached: { token: string; expiresAt: number } | null = null;
  let inflight: Promise<string> | null = null;

  async function exchange(): Promise<string> {
    let response: Response;
    try {
      response = await doFetch(`${WALMART_HOSTS[credentials.environment]}/v3/token`, {
        method: "POST",
        headers: {
          authorization: `Basic ${btoa(`${credentials.clientId}:${credentials.clientSecret}`)}`,
          "content-type": "application/x-www-form-urlencoded",
          accept: "application/json",
          "WM_SVC.NAME": WALMART_SERVICE_NAME,
          "WM_QOS.CORRELATION_ID": correlationId(),
        },
        body: new URLSearchParams({ grant_type: "client_credentials" }).toString(),
        signal: AbortSignal.timeout(10_000),
      });
    } catch (cause) {
      throw new WalmartUnreachableError("Couldn't reach Walmart's token endpoint", { cause });
    }

    const body = (await response.json().catch(() => null)) as Record<string, unknown> | null;
    if (response.status === 401) {
      throw new WalmartAuthError("Walmart rejected the client credentials.");
    }
    if (!response.ok || typeof body?.access_token !== "string") {
      const message = walmartErrorDetail(body) ?? response.statusText ?? "";
      throw new WalmartApiError(response.status, "/v3/token", message, null, walmartErrorCode(body));
    }

    const expiresIn = typeof body.expires_in === "number" ? body.expires_in : 900;
    cached = { token: body.access_token, expiresAt: now() + Math.max(expiresIn - 60, expiresIn / 2) * 1000 };
    return body.access_token;
  }

  return {
    async getAccessToken() {
      if (cached && cached.expiresAt > now()) return cached.token;
      // Collapse concurrent refreshes into one request.
      inflight ??= exchange().finally(() => {
        inflight = null;
      });
      return inflight;
    },
    invalidate() {
      cached = null;
    },
  };
}

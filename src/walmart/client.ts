import { WALMART_HOSTS, WALMART_SERVICE_NAME, type WalmartEnvironment } from "./constants.js";
import { WalmartApiError, walmartErrorCode, walmartErrorDetail } from "./errors.js";
import { WalmartAuthError, WalmartUnreachableError, type WalmartTokenProvider } from "./token.js";

export { WalmartApiError } from "./errors.js";

type Fetch = typeof fetch;

/** Walmart's "nothing matched" answer: a 404 carrying one of its own NOT_FOUND error codes. A bare 404 from a gateway or a wrong path is not this. */
export function isWalmartNotFound(error: unknown): boolean {
  return error instanceof WalmartApiError && error.status === 404 && error.code !== null && error.code.includes("NOT_FOUND");
}

export type WalmartQuery = Record<string, string | number | undefined>;

export interface WalmartClient {
  get<T>(path: string, query?: WalmartQuery): Promise<T>;
}

export interface WalmartClientOptions {
  tokens: WalmartTokenProvider;
  environment: WalmartEnvironment;
  fetch?: Fetch;
  sleep?: (ms: number) => Promise<void>;
  now?: () => number;
  correlationId?: () => string;
  /** Retries for 429 and 5xx responses. */
  maxRetries?: number;
}

const MAX_WAIT_MS = 30_000;

/**
 * GET-only Walmart Marketplace client. Walmart rate-limits each endpoint with
 * its own token bucket and says when it refills, so a 429 waits for that time
 * rather than guessing.
 */
export function createWalmartClient(options: WalmartClientOptions): WalmartClient {
  const doFetch = options.fetch ?? fetch;
  const sleep = options.sleep ?? ((ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms)));
  const now = options.now ?? Date.now;
  const correlationId = options.correlationId ?? (() => crypto.randomUUID());
  const maxRetries = options.maxRetries ?? 3;
  const host = WALMART_HOSTS[options.environment];

  async function send(path: string, query: WalmartQuery = {}): Promise<Response> {
    const url = new URL(`${host}${path}`);
    for (const [key, value] of Object.entries(query)) {
      if (value !== undefined) url.searchParams.set(key, String(value));
    }

    let authRetried = false;
    for (let attempt = 0; ; ) {
      const accessToken = await options.tokens.getAccessToken();
      let response: Response;
      try {
        response = await doFetch(url, {
          method: "GET",
          headers: {
            "WM_SEC.ACCESS_TOKEN": accessToken,
            "WM_QOS.CORRELATION_ID": correlationId(),
            "WM_SVC.NAME": WALMART_SERVICE_NAME,
            accept: "application/json",
          },
          signal: AbortSignal.timeout(20_000),
        });
      } catch (cause) {
        if (attempt >= maxRetries) throw new WalmartUnreachableError(`Couldn't reach Walmart (${path})`, { cause });
        await sleep(backoffFor(attempt));
        attempt += 1;
        continue;
      }

      if (response.status === 401) {
        await response.body?.cancel().catch(() => undefined);
        if (authRetried) throw new WalmartAuthError("Walmart rejected a freshly minted access token.");
        authRetried = true;
        options.tokens.invalidate();
        continue;
      }
      authRetried = false;

      const retryable = response.status === 429 || response.status >= 500;
      if (!retryable || attempt >= maxRetries) {
        if (response.ok) return response;
        throw await toError(response, path);
      }
      await response.body?.cancel().catch(() => undefined);
      await sleep(waitFor(response, attempt, now()));
      attempt += 1;
    }
  }

  return {
    async get<T>(path: string, query?: WalmartQuery): Promise<T> {
      const response = await send(path, query);
      try {
        return (await response.json()) as T;
      } catch (error) {
        if (error instanceof Error && (error.name === "AbortError" || error.name === "TimeoutError")) {
          throw new WalmartUnreachableError(`Timed out reading Walmart's response (${path})`, { cause: error });
        }
        if (error instanceof SyntaxError) {
          throw new WalmartApiError(response.status, path, "Walmart returned a response that is not JSON");
        }
        throw error;
      }
    },
  };
}

function backoffFor(attempt: number): number {
  return Math.min(1000 * 2 ** attempt, MAX_WAIT_MS);
}

function waitFor(response: Response, attempt: number, nowMs: number): number {
  if (response.status === 429) {
    const replenishAt = Number(response.headers.get("x-next-replenish-time"));
    if (replenishAt > nowMs) return Math.min(replenishAt - nowMs, MAX_WAIT_MS);
  }
  return backoffFor(attempt);
}

async function toError(response: Response, path: string): Promise<WalmartApiError> {
  const text = await response.text().catch(() => "");
  let body: unknown = null;
  try {
    body = JSON.parse(text);
  } catch {
    body = null;
  }
  const detail = walmartErrorDetail(body);
  const code = walmartErrorCode(body);
  const tokenCount = response.headers.get("x-current-token-count");
  const message = detail || (text.trim() ? text.trim().slice(0, 200) : "") || response.statusText || `HTTP ${response.status}`;
  return new WalmartApiError(response.status, path, message, tokenCount === null ? null : Number(tokenCount), code);
}

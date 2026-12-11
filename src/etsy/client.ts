import { ETSY_API_BASE } from "./constants.js";

type Fetch = typeof fetch;

export class EtsyApiError extends Error {
  constructor(
    readonly status: number,
    message: string,
    /** Requests left in Etsy's rolling 24-hour window for the whole app key, when Etsy says. */
    readonly remainingToday: number | null = null,
  ) {
    super(message);
    this.name = "EtsyApiError";
  }
}

export type EtsyQuery = Record<string, string | number | undefined>;

export interface EtsyClient {
  get<T>(path: string, query?: EtsyQuery): Promise<T>;
  /** Resolves when Etsy answers 2xx and discards the body unread (for access checks on endpoints that return buyer data). */
  probe(path: string, query?: EtsyQuery): Promise<void>;
}

export interface EtsyClientOptions {
  keystring: string;
  sharedSecret: string;
  getAccessToken: () => Promise<string>;
  baseUrl?: string;
  fetch?: Fetch;
  sleep?: (ms: number) => Promise<void>;
  /** Retries for 429 and 5xx responses. */
  maxRetries?: number;
}

const MAX_WAIT_MS = 30_000;

/** GET-only Etsy Open API v3 client. Etsy's rate limit belongs to the app key, shared by every connected shop. */
export function createEtsyClient(options: EtsyClientOptions): EtsyClient {
  const doFetch = options.fetch ?? fetch;
  const baseUrl = options.baseUrl ?? ETSY_API_BASE;
  const sleep = options.sleep ?? ((ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms)));
  const maxRetries = options.maxRetries ?? 3;

  async function send(path: string, query: EtsyQuery = {}): Promise<Response> {
    const url = new URL(`${baseUrl}${path}`);
    for (const [key, value] of Object.entries(query)) {
      if (value !== undefined) url.searchParams.set(key, String(value));
    }

    for (let attempt = 0; ; attempt++) {
      const response = await doFetch(url, {
        method: "GET",
        headers: {
          "x-api-key": `${options.keystring}:${options.sharedSecret}`,
          authorization: `Bearer ${await options.getAccessToken()}`,
          accept: "application/json",
        },
        signal: AbortSignal.timeout(20_000),
      });
      const retryable = response.status === 429 || response.status >= 500;
      if (!retryable || attempt >= maxRetries) {
        if (response.ok) return response;
        throw await toError(response);
      }
      await response.body?.cancel().catch(() => undefined);
      await sleep(waitFor(response, attempt));
    }
  }

  return {
    async get<T>(path: string, query?: EtsyQuery): Promise<T> {
      const response = await send(path, query);
      return (await response.json()) as T;
    },
    async probe(path: string, query?: EtsyQuery): Promise<void> {
      const response = await send(path, query);
      await response.body?.cancel().catch(() => undefined);
    },
  };
}

function waitFor(response: Response, attempt: number): number {
  const retryAfter = Number(response.headers.get("retry-after"));
  const ms = response.status === 429 && retryAfter > 0 ? retryAfter * 1000 : 1000 * 2 ** attempt;
  return Math.min(ms, MAX_WAIT_MS);
}

async function toError(response: Response): Promise<EtsyApiError> {
  const body = (await response.json().catch(() => null)) as { error?: unknown } | null;
  const remaining = response.headers.get("x-remaining-today");
  const message = typeof body?.error === "string" ? body.error : response.statusText || `HTTP ${response.status}`;
  return new EtsyApiError(response.status, message, remaining === null ? null : Number(remaining));
}

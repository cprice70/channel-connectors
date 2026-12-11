import { PACKAGE_VERSION } from "../version.js";
import type { LwaTokenProvider } from "./lwa.js";

type Fetch = typeof fetch;

export class SpApiError extends Error {
  constructor(
    readonly status: number,
    readonly code: string | null,
    message: string,
    readonly rateLimit: string | null = null,
  ) {
    super(message);
    this.name = "SpApiError";
  }
}

export type Query = Record<string, string | number | string[] | undefined>;

export interface SpApiClient {
  get<T>(path: string, query?: Query): Promise<T>;
}

export interface SpApiClientOptions {
  endpoint: string;
  tokens: LwaTokenProvider;
  fetch?: Fetch;
  userAgent?: string;
  sleep?: (ms: number) => Promise<void>;
  /** Retries for 429 and 5xx responses. */
  maxRetries?: number;
}

/**
 * Minimal SP-API client. Authorization is the LWA access token in
 * x-amz-access-token; Amazon requires a user-agent of the form Name/version (Language=x).
 */
export function createSpApiClient(options: SpApiClientOptions): SpApiClient {
  const doFetch = options.fetch ?? fetch;
  const userAgent = options.userAgent ?? `channel-connectors/${PACKAGE_VERSION} (Language=TypeScript)`;
  const sleep = options.sleep ?? ((ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms)));
  const maxRetries = options.maxRetries ?? 3;

  return {
    async get<T>(path: string, query: Query = {}): Promise<T> {
      const url = new URL(path, options.endpoint);
      for (const [key, value] of Object.entries(query)) {
        if (value === undefined) continue;
        url.searchParams.set(key, Array.isArray(value) ? value.join(",") : String(value));
      }

      let response: Response;
      for (let attempt = 0; ; attempt++) {
        response = await doFetch(url, {
          method: "GET",
          headers: {
            "x-amz-access-token": await options.tokens.getAccessToken(),
            "user-agent": userAgent,
            accept: "application/json",
          },
          signal: AbortSignal.timeout(20_000),
        });
        const retryable = response.status === 429 || response.status >= 500;
        if (!retryable || attempt >= maxRetries) break;
        // Amazon's token bucket refills continuously; back off 1s, 2s, 4s.
        await response.body?.cancel().catch(() => undefined);
        await sleep(1000 * 2 ** attempt);
      }

      const body = (await response.json().catch(() => null)) as { errors?: { code?: string; message?: string }[] } | null;
      if (!response.ok) {
        const first = body?.errors?.[0];
        throw new SpApiError(
          response.status,
          first?.code ?? null,
          first?.message ?? response.statusText ?? `HTTP ${response.status}`,
          response.headers.get("x-amzn-ratelimit-limit"),
        );
      }
      return body as T;
    },
  };
}

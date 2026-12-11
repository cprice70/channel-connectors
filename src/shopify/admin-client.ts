import { adminGraphqlUrl } from "./constants.js";

type Fetch = typeof fetch;

export class ShopifyApiError extends Error {
  constructor(
    message: string,
    readonly status: number | null,
    readonly code: string | null,
  ) {
    super(message);
    this.name = "ShopifyApiError";
  }
}

export interface ShopifyAdminClient {
  query<T>(document: string, variables?: Record<string, unknown>): Promise<T>;
}

interface GraphqlResponse<T> {
  data?: T;
  // Store-level failures (402 "Unavailable Shop", 423 locked) send a bare string.
  errors?: { message: string; extensions?: { code?: string } }[] | string;
  extensions?: { cost?: { throttleStatus?: { currentlyAvailable: number; restoreRate: number } } };
}

/**
 * GraphQL Admin API client. Shopify rate limits by query cost; a THROTTLED
 * response is retried after waiting long enough for the bucket to refill.
 */
export function createShopifyAdminClient(options: {
  shop: string;
  getAccessToken: () => Promise<string>;
  fetch?: Fetch;
  sleep?: (ms: number) => Promise<void>;
  maxRetries?: number;
}): ShopifyAdminClient {
  const doFetch = options.fetch ?? fetch;
  const sleep = options.sleep ?? ((ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms)));
  const maxRetries = options.maxRetries ?? 4;
  const url = adminGraphqlUrl(options.shop);

  return {
    async query<T>(document: string, variables: Record<string, unknown> = {}): Promise<T> {
      for (let attempt = 0; ; attempt++) {
        const response = await doFetch(url, {
          method: "POST",
          headers: {
            "content-type": "application/json",
            accept: "application/json",
            "x-shopify-access-token": await options.getAccessToken(),
          },
          body: JSON.stringify({ query: document, variables }),
          signal: AbortSignal.timeout(30_000),
        });

        if (response.status === 401 || response.status === 403) {
          throw new ShopifyApiError(
            `Shopify refused access (${response.status}). The app may have been uninstalled or lost a scope; reconnect the store.`,
            response.status,
            null,
          );
        }
        if (response.status === 429 || response.status >= 500) {
          if (attempt >= maxRetries) throw new ShopifyApiError(`Shopify returned ${response.status}`, response.status, null);
          await sleep(Math.min(1000 * 2 ** attempt, 10_000));
          continue;
        }

        const body = (await response.json()) as GraphqlResponse<T>;
        if (typeof body.errors === "string") {
          throw new ShopifyApiError(body.errors, response.status, null);
        }
        const throttled = body.errors?.some((e) => e.extensions?.code === "THROTTLED");
        if (throttled) {
          if (attempt >= maxRetries) throw new ShopifyApiError("Shopify kept throttling the request", response.status, "THROTTLED");
          const status = body.extensions?.cost?.throttleStatus;
          const waitMs = status && status.restoreRate > 0 ? Math.ceil((100 / status.restoreRate) * 1000) : 2000;
          await sleep(waitMs);
          continue;
        }
        if (body.errors?.length) {
          const first = body.errors[0]!;
          throw new ShopifyApiError(first.message, response.status, first.extensions?.code ?? null);
        }
        if (!response.ok || body.data === undefined) {
          throw new ShopifyApiError(`Shopify returned ${response.status} without data`, response.status, null);
        }
        return body.data;
      }
    },
  };
}

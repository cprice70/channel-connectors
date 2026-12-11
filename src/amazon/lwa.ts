type Fetch = typeof fetch;

export const LWA_TOKEN_ENDPOINT = "https://api.amazon.com/auth/o2/token";

export type LwaErrorReason = "invalid_refresh_token" | "invalid_client" | "unreachable" | "unexpected";

export class LwaError extends Error {
  constructor(
    readonly reason: LwaErrorReason,
    message: string,
    options?: { cause?: unknown },
  ) {
    super(message, options);
    this.name = "LwaError";
  }
}

export interface LwaCredentials {
  clientId: string;
  clientSecret: string;
  refreshToken: string;
}

export interface LwaTokenProvider {
  getAccessToken(): Promise<string>;
}

/**
 * Exchanges a selling partner's refresh token for short-lived access tokens,
 * caching each one until a minute before it expires.
 */
export function createLwaTokenProvider(
  credentials: LwaCredentials,
  options: { fetch?: Fetch; now?: () => number; endpoint?: string } = {},
): LwaTokenProvider {
  const doFetch = options.fetch ?? fetch;
  const now = options.now ?? Date.now;
  let cached: { token: string; expiresAt: number } | null = null;
  let inflight: Promise<string> | null = null;

  async function exchange(): Promise<string> {
    let response: Response;
    try {
      response = await doFetch(options.endpoint ?? LWA_TOKEN_ENDPOINT, {
        method: "POST",
        headers: { "content-type": "application/x-www-form-urlencoded;charset=UTF-8" },
        body: new URLSearchParams({
          grant_type: "refresh_token",
          refresh_token: credentials.refreshToken,
          client_id: credentials.clientId,
          client_secret: credentials.clientSecret,
        }).toString(),
        signal: AbortSignal.timeout(10_000),
      });
    } catch (cause) {
      throw new LwaError("unreachable", "Couldn't reach Login with Amazon", { cause });
    }

    const body = (await response.json().catch(() => null)) as Record<string, unknown> | null;
    if (!response.ok || typeof body?.access_token !== "string") {
      const code = typeof body?.error === "string" ? body.error : "";
      if (code === "invalid_grant") {
        throw new LwaError(
          "invalid_refresh_token",
          "Amazon rejected the refresh token. It may be mistyped, revoked, or from a different app. Authorize the app again in Solution Provider Portal and paste the new token.",
        );
      }
      if (code === "invalid_client" || code === "unauthorized_client") {
        throw new LwaError(
          "invalid_client",
          "Amazon rejected the LWA client credentials. The client secret may have expired and need rotating.",
        );
      }
      const detail = typeof body?.error_description === "string" ? body.error_description : response.statusText;
      throw new LwaError("unexpected", `Login with Amazon returned ${response.status}: ${detail}`);
    }

    const expiresIn = typeof body.expires_in === "number" ? body.expires_in : 3600;
    cached = { token: body.access_token, expiresAt: now() + (expiresIn - 60) * 1000 };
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
  };
}

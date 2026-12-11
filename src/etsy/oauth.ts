import { createHash, randomBytes } from "node:crypto";
import { ETSY_AUTHORIZE_URL, ETSY_REFRESH_TOKEN_TTL_MS, ETSY_SCOPES, ETSY_TOKEN_URL } from "./constants.js";

type Fetch = typeof fetch;

/** RFC 7636 S256 challenge: base64url(sha256(verifier)). */
export function pkceChallenge(verifier: string): string {
  return createHash("sha256").update(verifier).digest("base64url");
}

/** A 43-character verifier (32 random bytes) and its S256 challenge. */
export function createPkcePair(): { verifier: string; challenge: string } {
  const verifier = randomBytes(32).toString("base64url");
  return { verifier, challenge: pkceChallenge(verifier) };
}

export function buildEtsyAuthorizeUrl(input: {
  clientId: string;
  redirectUri: string;
  state: string;
  codeChallenge: string;
  scopes?: readonly string[];
}): string {
  const params = new URLSearchParams({
    response_type: "code",
    client_id: input.clientId,
    redirect_uri: input.redirectUri,
    scope: (input.scopes ?? ETSY_SCOPES).join(" "),
    state: input.state,
    code_challenge: input.codeChallenge,
    code_challenge_method: "S256",
  });
  // URLSearchParams writes spaces as "+"; Etsy's examples use %20. Literal "+" is already %2B.
  return `${ETSY_AUTHORIZE_URL}?${params.toString().replace(/\+/g, "%20")}`;
}

export interface EtsyTokenSet {
  accessToken: string;
  accessTokenExpiresAt: string;
  refreshToken: string;
  refreshTokenExpiresAt: string;
  /** Space-separated scopes Etsy granted. */
  scope: string;
}

export type EtsyAuthErrorReason = "invalid_grant" | "invalid_client" | "unreachable" | "unexpected";

export class EtsyAuthError extends Error {
  constructor(
    readonly reason: EtsyAuthErrorReason,
    message: string,
    options?: { cause?: unknown },
  ) {
    super(message, options);
    this.name = "EtsyAuthError";
  }
}

interface TokenRequest {
  clientId: string;
  fetch?: Fetch;
  now?: () => number;
}

async function tokenRequest(request: TokenRequest, body: Record<string, string>): Promise<EtsyTokenSet> {
  const doFetch = request.fetch ?? fetch;
  const now = request.now ?? Date.now;

  let response: Response;
  try {
    response = await doFetch(ETSY_TOKEN_URL, {
      method: "POST",
      headers: { "content-type": "application/x-www-form-urlencoded", accept: "application/json" },
      body: new URLSearchParams({ client_id: request.clientId, ...body }).toString(),
      signal: AbortSignal.timeout(15_000),
    });
  } catch (cause) {
    throw new EtsyAuthError("unreachable", "Couldn't reach Etsy", { cause });
  }

  const json = (await response.json().catch(() => null)) as Record<string, unknown> | null;
  if (!response.ok) {
    const code = typeof json?.error === "string" ? json.error : "";
    const description = typeof json?.error_description === "string" ? json.error_description : response.statusText;
    if (code === "invalid_grant") throw new EtsyAuthError("invalid_grant", "Etsy access was revoked or expired. Reconnect the shop.");
    if (code === "invalid_client") {
      throw new EtsyAuthError("invalid_client", "Etsy rejected the app keys.");
    }
    throw new EtsyAuthError("unexpected", `Etsy token request failed (${response.status}): ${description}`);
  }
  if (typeof json?.access_token !== "string" || typeof json.refresh_token !== "string" || typeof json.expires_in !== "number") {
    throw new EtsyAuthError("unexpected", "Etsy's token response was missing the access token, refresh token or expiry.");
  }

  const issuedAt = now();
  return {
    accessToken: json.access_token,
    accessTokenExpiresAt: new Date(issuedAt + json.expires_in * 1000).toISOString(),
    refreshToken: json.refresh_token,
    refreshTokenExpiresAt: new Date(issuedAt + ETSY_REFRESH_TOKEN_TTL_MS).toISOString(),
    scope: typeof json.scope === "string" ? json.scope : "",
  };
}

/** Exchange the OAuth callback code, proving the request came from this app with the PKCE verifier. */
export function exchangeEtsyCode(request: TokenRequest & { redirectUri: string; code: string; codeVerifier: string }): Promise<EtsyTokenSet> {
  return tokenRequest(request, {
    grant_type: "authorization_code",
    redirect_uri: request.redirectUri,
    code: request.code,
    code_verifier: request.codeVerifier,
  });
}

/**
 * Refresh an access token. Etsy rotates the refresh token on every refresh, so
 * the caller must store the whole returned set before using it.
 */
export function refreshEtsyToken(request: TokenRequest & { refreshToken: string }): Promise<EtsyTokenSet> {
  return tokenRequest(request, { grant_type: "refresh_token", refresh_token: request.refreshToken });
}

/** True when the access token is within `marginMs` of expiring. */
export function needsRefresh(tokens: EtsyTokenSet, now = Date.now(), marginMs = 5 * 60_000): boolean {
  return Date.parse(tokens.accessTokenExpiresAt) - marginMs <= now;
}

/** Required scopes missing from Etsy's space-separated grant. */
export function missingScopes(granted: string, required: readonly string[] = ETSY_SCOPES): string[] {
  const have = new Set(granted.split(/\s+/).filter(Boolean));
  return required.filter((scope) => !have.has(scope));
}

/** Etsy access tokens start with the numeric id of the Etsy user who authorized them. */
export function userIdFromToken(accessToken: string): string | null {
  return /^(\d+)\./.exec(accessToken)?.[1] ?? null;
}

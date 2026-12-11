import { classifyWriteStatus, unreachable, WRITE_TIMEOUT_MS, type QuantityWriteResult } from "../write.js";
import { WALMART_HOSTS, WALMART_SERVICE_NAME, type WalmartEnvironment } from "./constants.js";
import { walmartErrorDetail } from "./errors.js";

export interface SetWalmartQuantityInput {
  /** A minted Walmart access token (not the client secret). */
  accessToken: string;
  sku: string;
  quantity: number;
  environment?: WalmartEnvironment;
  fetch?: typeof fetch;
  correlationId?: () => string;
}

/** Sets one seller-fulfilled item's inventory with Walmart's single-item inventory update. */
export async function setWalmartQuantity(input: SetWalmartQuantityInput): Promise<QuantityWriteResult> {
  const doFetch = input.fetch ?? fetch;
  const url = new URL(`${WALMART_HOSTS[input.environment ?? "production"]}/v3/inventory`);
  url.searchParams.set("sku", input.sku);

  let response: Response;
  try {
    response = await doFetch(url.toString(), {
      method: "PUT",
      headers: {
        "WM_SEC.ACCESS_TOKEN": input.accessToken,
        "WM_QOS.CORRELATION_ID": (input.correlationId ?? (() => crypto.randomUUID()))(),
        "WM_SVC.NAME": WALMART_SERVICE_NAME,
        "content-type": "application/json",
        accept: "application/json",
      },
      body: JSON.stringify({ sku: input.sku, quantity: { unit: "EACH", amount: input.quantity } }),
      signal: AbortSignal.timeout(WRITE_TIMEOUT_MS),
    });
  } catch (cause) {
    return unreachable("Walmart", cause);
  }
  if (response.ok) {
    await response.body?.cancel().catch(() => undefined);
    return { ok: true };
  }
  const body = (await response.json().catch(() => null)) as unknown;
  return {
    ok: false,
    kind: classifyWriteStatus(response.status),
    message: walmartErrorDetail(body) ?? (response.statusText || `HTTP ${response.status}`),
  };
}

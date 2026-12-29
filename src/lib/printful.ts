import { timingSafeEqual } from 'crypto';
/**
 * Printful API v1 client.
 * Docs: https://developers.printful.com/docs/#tag/Orders-API
 *
 * Env vars (set in .env.local, add to Vercel env later):
 *   PRINTFUL_API_KEY    — Private token from Printful Developers
 *   PRINTFUL_STORE_ID   — Numeric store ID from Printful dashboard
 */

const BASE = 'https://api.printful.com';

function authHeaders(): Record<string, string> {
  const token = process.env.PRINTFUL_API_KEY;
  const storeId = process.env.PRINTFUL_STORE_ID;
  if (!token) throw new Error('PRINTFUL_API_KEY not set');
  const headers: Record<string, string> = {
    Authorization: `Bearer ${token}`,
    'Content-Type': 'application/json',
  };
  if (storeId) headers['X-PF-Store-Id'] = storeId;
  return headers;
}

// ---------- Types ----------

export interface PrintfulRecipient {
  name: string;
  address1: string;
  address2?: string | null;
  city: string;
  state_code: string;   // e.g. 'NV'
  country_code: string; // e.g. 'US'
  zip: string;
  email?: string;
  phone?: string;
}

export interface PrintfulOrderItem {
  /** Printful catalog variant id (a number) OR a store sync_variant_id */
  sync_variant_id?: number;
  variant_id?: number;
  quantity: number;
  /** Optional — if you want to override files on a per-order basis */
  files?: Array<{ url: string; filename?: string }>;
  /** Optional — human label */
  name?: string;
}

export interface PrintfulOrderRequest {
  external_id?: string;          // our order token
  recipient: PrintfulRecipient;
  items: PrintfulOrderItem[];
  /** optional — test orders stay in draft forever without confirm */
  confirm?: boolean;
  retail_costs?: {
    currency?: 'USD';
    subtotal?: string;
    total?: string;
  };
  /**
   * Personal gift note — Printful prints this on a slip in the
   * package and hides retail prices on the packing slip when set.
   */
  gift?: {
    subject: string;
    message: string;
  };
  /** Optional override for the printed packing-slip text. */
  packing_slip?: {
    email?: string;
    phone?: string;
    message?: string;
    logo_url?: string;
  };
}

export interface PrintfulOrderResponse {
  code: number;
  result?: {
    id: number;
    external_id?: string;
    status: string;
    shipping?: string;
    created: number;
    updated: number;
    recipient: PrintfulRecipient;
    items: Array<{ id: number; variant_id: number; quantity: number; status: string }>;
  };
  error?: { reason: string; message: string };
}

// ---------- Calls ----------

/** Create an order in Printful (draft by default; pass confirm:true to auto-submit) */
export async function createOrder(
  payload: PrintfulOrderRequest,
): Promise<PrintfulOrderResponse> {
  const res = await fetch(`${BASE}/orders${payload.confirm ? '?confirm=1' : ''}`, {
    method: 'POST',
    headers: authHeaders(),
    body: JSON.stringify(payload),
  });
  const data = (await res.json()) as PrintfulOrderResponse;
  return data;
}

/** Confirm a previously-created draft order (turns it into a real fulfillment) */
export async function confirmOrder(orderId: number | string) {
  const res = await fetch(`${BASE}/orders/${orderId}/confirm`, {
    method: 'POST',
    headers: authHeaders(),
  });
  return (await res.json()) as PrintfulOrderResponse;
}

/** Get the status of an order by Printful ID */
export async function getOrder(orderId: number | string) {
  const res = await fetch(`${BASE}/orders/${orderId}`, {
    headers: authHeaders(),
  });
  return (await res.json()) as PrintfulOrderResponse;
}

/**
 * Get live shipping rates from Printful for a recipient + cart.
 * POST https://api.printful.com/shipping/rates
 *
 * Returns the cheapest standard rate plus optional faster options.
 * For our checkout we use the cheapest by default and surface the
 * delivery estimate to the customer.
 */
export interface PrintfulShippingRate {
  id: string;       // e.g. "STANDARD"
  name: string;     // human label shown in Stripe Checkout
  rate: string;     // price as string, USD
  currency: string; // "USD"
  minDeliveryDays?: number;
  maxDeliveryDays?: number;
}

export interface PrintfulRateRecipient {
  country_code: string;
  state_code?: string;
  zip?: string;
  city?: string;
  address1?: string;
}

export async function getShippingRates(payload: {
  recipient: PrintfulRateRecipient;
  items: Array<{ sync_variant_id?: number; variant_id?: number; quantity: number }>;
  currency?: string;
}): Promise<PrintfulShippingRate[]> {
  const body = {
    recipient: payload.recipient,
    items: payload.items,
    currency: payload.currency ?? 'USD',
  };
  const res = await fetch(`${BASE}/shipping/rates`, {
    method: 'POST',
    headers: authHeaders(),
    body: JSON.stringify(body),
  });
  const data = (await res.json()) as {
    code: number;
    result?: Array<{
      id: string;
      name: string;
      rate: string;
      currency: string;
      minDeliveryDays?: number;
      maxDeliveryDays?: number;
    }>;
    error?: { reason: string; message: string };
  };
  if (data.code >= 400 || !data.result) {
    throw new Error(data.error?.message ?? `Printful shipping/rates failed (${data.code})`);
  }
  return data.result;
}

/** Cancel an order */
export async function cancelOrder(orderId: number | string) {
  const res = await fetch(`${BASE}/orders/${orderId}`, {
    method: 'DELETE',
    headers: authHeaders(),
  });
  return (await res.json()) as PrintfulOrderResponse;
}

/** List store products. Paginates through all pages — Printful caps each
 *  page at 100 (default 20), so for stores with >100 products we'd need
 *  multiple round-trips. Returns the standard {code, result, ...} envelope
 *  with the merged result array. */
/** GET a Printful endpoint with retry/backoff on 429 (rate limit) and 5xx.
 *  Printful throttles at ~120 req/min, so a full store sync (one call per
 *  product) can trip it; without this, throttled products silently fail to
 *  fetch their variants and get skipped. */
async function pfGet(url: string, attempt = 0): Promise<any> {
  const res = await fetch(url, { headers: authHeaders() });
  if ((res.status === 429 || res.status >= 500) && attempt < 5) {
    const retryAfter = Number(res.headers.get('retry-after'));
    const waitSec = retryAfter > 0 ? retryAfter : Math.min(2 ** attempt, 20);
    await new Promise((r) => setTimeout(r, waitSec * 1000));
    return pfGet(url, attempt + 1);
  }
  return res.json();
}

export async function listStoreProducts() {
  const all: unknown[] = [];
  const limit = 100;
  let offset = 0;
  let lastCode = 200;
  for (;;) {
    const data = (await pfGet(`${BASE}/store/products?limit=${limit}&offset=${offset}`)) as {
      code: number; result?: unknown[]; paging?: { total?: number };
    };
    lastCode = data.code;
    if (data.code >= 400 || !Array.isArray(data.result)) {
      return data;
    }
    all.push(...data.result);
    if (data.result.length < limit) break;
    offset += limit;
  }
  return { code: lastCode, result: all };
}

/** Get a single store product with its variants */
export async function getStoreProduct(productId: number | string) {
  return await pfGet(`${BASE}/store/products/${productId}`);
}

// ---------- Webhook helpers ----------

/**
 * Printful webhook signing. Printful currently sends unsigned webhooks (they
 * auth by letting you configure a dedicated URL), so we verify via a shared
 * secret you set on both sides.
 *
 * We expect the request to include ?secret= in the URL and compare against
 * PRINTFUL_WEBHOOK_SECRET. Rotate that secret when things look weird.
 */
export function verifyWebhookSecret(urlSecret: string | null): boolean {
  const expected = process.env.PRINTFUL_WEBHOOK_SECRET;
  if (!expected || !urlSecret) return false;
  // Compared in constant time so the secret can't be worked out from how
  // long a wrong guess takes to be refused.
  const a = Buffer.from(urlSecret);
  const b = Buffer.from(expected);
  return a.length === b.length && timingSafeEqual(a, b);
}

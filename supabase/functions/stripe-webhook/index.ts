const API_VERSION = "2026-11-18.endive";
const MAX_BODY_BYTES = 256 * 1024;
const SIGNATURE_TOLERANCE_SECONDS = 300;
const encoder = new TextEncoder();
const referenceFormat = /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/;
const eventTypes = new Set([
  "checkout.session.completed",
  "checkout.session.async_payment_succeeded",
  "checkout.session.async_payment_failed",
  "checkout.session.expired",
]);

function parseSupabaseSecretKeys(raw: string): string {
  let keys: unknown;
  try {
    keys = JSON.parse(raw);
  } catch {
    throw new Error(
      "Missing or invalid server configuration: SUPABASE_SECRET_KEYS",
    );
  }
  if (!keys || typeof keys !== "object" || Array.isArray(keys)) {
    throw new Error(
      "Missing or invalid server configuration: SUPABASE_SECRET_KEYS",
    );
  }
  const key = (keys as Record<string, unknown>).default;
  if (typeof key !== "string" || !key.trim()) {
    throw new Error("Missing default Supabase secret key");
  }
  return key;
}

async function readBody(request: Request): Promise<Uint8Array<ArrayBuffer>> {
  if (!request.body) throw new Error("Missing body");
  const reader = request.body.getReader();
  const body = new Uint8Array(MAX_BODY_BYTES);
  let length = 0;
  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) return body.subarray(0, length);
      if (length + value.length > body.length) {
        await reader.cancel();
        throw new Error("Body exceeds limit");
      }
      body.set(value, length);
      length += value.length;
    }
  } finally {
    reader.releaseLock();
  }
}

async function verifySignature(
  body: Uint8Array<ArrayBuffer>,
  header: string,
  secret: string,
  now: number,
): Promise<boolean> {
  const fields = header.split(",").map((field) => field.trim());
  const timestamps = fields.filter((field) => field.startsWith("t="));
  const timestamp = timestamps[0]?.slice(2);
  if (
    timestamps.length !== 1 || !/^\d{1,12}$/.test(timestamp) ||
    Math.abs(Math.floor(now / 1000) - Number(timestamp)) >
      SIGNATURE_TOLERANCE_SECONDS
  ) return false;

  const prefix = encoder.encode(timestamp + ".");
  const signed = new Uint8Array(prefix.length + body.length);
  signed.set(prefix);
  signed.set(body, prefix.length);
  const key = await crypto.subtle.importKey(
    "raw",
    encoder.encode(secret),
    { name: "HMAC", hash: "SHA-256" },
    false,
    ["verify"],
  );

  for (const field of fields) {
    if (!/^v1=[a-fA-F0-9]{64}$/.test(field)) continue;
    const digest = Uint8Array.from(
      field.slice(3).match(/../g)!,
      (pair) => parseInt(pair, 16),
    );
    if (await crypto.subtle.verify("HMAC", key, digest, signed)) return true;
  }
  return false;
}

function result(status: number, outcome: string): Response {
  return Response.json({ outcome }, {
    status,
    headers: { "Cache-Control": "no-store" },
  });
}

export function createWebhookHandler({
  env = (key: string) => Deno.env.get(key),
  fetcher = fetch,
  now = Date.now,
} = {}) {
  return async (request: Request): Promise<Response> => {
    if (request.method !== "POST") return result(405, "method_not_allowed");
    const signature = request.headers.get("stripe-signature");
    if (!signature || signature.length > 4096) {
      return result(400, "invalid_signature");
    }
    const signingSecret = env("STRIPE_WEBHOOK_SECRET");
    if (!signingSecret?.startsWith("whsec_")) return result(503, "unavailable");

    let event;
    try {
      const body = await readBody(request);
      if (!await verifySignature(body, signature, signingSecret, now())) {
        return result(400, "invalid_signature");
      }
      event = JSON.parse(
        new TextDecoder("utf-8", { fatal: true }).decode(body),
      );
    } catch {
      return result(400, "invalid_request");
    }

    if (event?.object !== "event") return result(400, "invalid_event");
    if (!eventTypes.has(event.type)) return result(200, "ignored");
    const session = event.data?.object;
    if (session?.object !== "checkout.session") {
      return result(400, "invalid_event");
    }
    const reference = session.metadata?.checkout_reference;
    if (reference === undefined) return result(200, "ignored");

    const environment = env("STRIPE_CHECKOUT_ENVIRONMENT");
    if (environment !== "test" && environment !== "live") {
      return result(503, "unavailable");
    }
    const live = environment === "live";
    if (event.livemode !== live || session.livemode !== live) {
      return result(400, "environment_mismatch");
    }
    if (
      typeof reference !== "string" || !referenceFormat.test(reference) ||
      session.client_reference_id !== reference || session.mode !== "payment" ||
      typeof session.id !== "string" || session.id.length > 255 ||
      !new RegExp(`^cs_${environment}_[A-Za-z0-9]+$`).test(session.id) ||
      !Number.isSafeInteger(session.amount_total) || session.currency !== "aud"
    ) return result(400, "invalid_session");

    let state: "paid" | "failed" | "expired";
    if (event.type === "checkout.session.expired") {
      if (session.status !== "expired" || session.payment_status !== "unpaid") {
        return result(400, "invalid_session");
      }
      state = "expired";
    } else if (event.type === "checkout.session.async_payment_failed") {
      if (
        session.status !== "complete" || session.payment_status !== "unpaid"
      ) {
        return result(400, "invalid_session");
      }
      state = "failed";
    } else {
      if (
        event.type === "checkout.session.completed" &&
        session.payment_status === "unpaid"
      ) {
        return result(200, "awaiting_payment");
      }
      if (session.status !== "complete" || session.payment_status !== "paid") {
        return result(400, "invalid_session");
      }
      state = "paid";
    }

    try {
      const stripeKey = env("STRIPE_SECRET_KEY");
      if (!stripeKey?.startsWith(`sk_${environment}_`)) {
        return result(503, "unavailable");
      }
      const url = new URL(
        `https://api.stripe.com/v1/checkout/sessions/${session.id}`,
      );
      url.searchParams.append("expand[]", "line_items");
      url.searchParams.append("expand[]", "payment_intent");
      const response = await fetcher(url, {
        headers: {
          Authorization: `Bearer ${stripeKey}`,
          "Stripe-Version": API_VERSION,
        },
        signal: AbortSignal.timeout(10_000),
        redirect: "error",
      });
      if (!response.ok) return result(503, "stripe_unavailable");

      const confirmed = await response.json();
      const intent = confirmed?.payment_intent;
      const items = confirmed?.line_items;
      const item = items?.data?.[0];
      if (
        confirmed?.object !== "checkout.session" ||
        confirmed.id !== session.id ||
        confirmed.client_reference_id !== reference ||
        confirmed.metadata?.checkout_reference !== reference ||
        confirmed.livemode !== live || confirmed.mode !== "payment" ||
        !Number.isSafeInteger(confirmed.expires_at) ||
        confirmed.expires_at <= 0 ||
        confirmed.amount_total !== session.amount_total ||
        confirmed.currency !== "aud" ||
        items?.has_more !== false || !Array.isArray(items.data) ||
        items.data.length !== 1 ||
        item?.quantity !== 1 || item.currency !== "aud" ||
        item.amount_total !== session.amount_total ||
        item.price?.livemode !== live || item.price.type !== "one_time" ||
        item.price.currency !== "aud" ||
        item.price.unit_amount !== session.amount_total ||
        typeof item.price.id !== "string" || item.price.id.length > 255 ||
        !/^price_[A-Za-z0-9]+$/.test(item.price.id)
      ) return result(409, "stripe_payment_mismatch");

      const validIntent = intent?.object === "payment_intent" &&
        typeof intent.id === "string" && intent.id.length <= 255 &&
        /^pi_[A-Za-z0-9]+$/.test(intent.id) &&
        intent.id === session.payment_intent &&
        intent.livemode === live &&
        intent.metadata?.checkout_reference === reference &&
        intent.currency === "aud";

      if (state === "paid") {
        if (
          confirmed.status !== "complete" ||
          confirmed.payment_status !== "paid" ||
          !validIntent || intent.status !== "succeeded" ||
          intent.amount_received !== session.amount_total
        ) return result(409, "stripe_payment_mismatch");
      } else {
        const definitelyUnpaid = confirmed.payment_status === "unpaid" && (
          (state === "expired" && confirmed.status === "expired" &&
            intent === null && session.payment_intent === null) ||
          (confirmed.status === session.status && validIntent &&
            intent.status === "canceled" && intent.amount_received === 0)
        );
        // A failed asynchronous attempt may still have a retryable or
        // processing PaymentIntent. Such a draft gets no deletion deadline.
        if (!definitelyUnpaid) {
          return result(200, "retained_for_reconciliation");
        }
      }

      const supabaseUrl = env("SUPABASE_URL");
      const keys = env("SUPABASE_SECRET_KEYS");
      if (!supabaseUrl || !keys) return result(503, "unavailable");
      const rpcResponse = await fetcher(
        new URL("/rest/v1/rpc/reconcile_private_support_checkout", supabaseUrl),
        {
          method: "POST",
          headers: {
            apikey: parseSupabaseSecretKeys(keys),
            "Content-Type": "application/json",
          },
          signal: AbortSignal.timeout(10_000),
          redirect: "error",
          body: JSON.stringify({
            p_reference: reference,
            p_session_id: session.id,
            p_payment_intent_id: state === "paid" ? intent.id : null,
            p_price_id: item.price.id,
            p_session_expires_at: confirmed.expires_at,
            p_amount: session.amount_total,
            p_currency: "AUD",
            p_livemode: live,
            p_state: state,
          }),
        },
      );
      if (!rpcResponse.ok) return result(503, "database_unavailable");

      const outcome = await rpcResponse.json();
      switch (outcome) {
        case "completed":
        case "duplicate":
        case "closed":
          return result(200, outcome);
        case "missing":
          // Preserve a retryable error for a genuinely missing draft.
          return result(503, outcome);
        case "mismatch":
          return result(409, outcome);
        default:
          return result(503, "database_unavailable");
      }
    } catch {
      return result(503, "unavailable");
    }
  };
}

export default { fetch: createWebhookHandler() };

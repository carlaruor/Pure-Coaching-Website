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

const NOTIFICATION_FROM =
  "Pure Coaching Website <notifications@pure-coaching.com.au>";
const NOTIFICATION_TO = "info@pure-coaching.com.au";
const NOTIFICATION_TIMEOUT_MS = 10_000;

type PurchaseNotification = {
  templateVersion: 1 | 2;
  purchaserIsParticipant?: boolean | null;
  participantFirstName?: string | null;
  participantLastName?: string | null;
  id: string;
  attempt: number;
  deadline: string;
  firstName: string;
  lastName: string;
  email: string;
  phone: string;
  packageName: string;
  sessionCount: number;
  amountCents: number;
  currency: string;
  paymentStatus: string;
  livemode: boolean;
  days: string[] | null;
  time: string | null;
};

function escapeHtml(value: string): string {
  const entities: Record<string, string> = {
    "&": "&amp;",
    "<": "&lt;",
    ">": "&gt;",
    "'": "&#39;",
    '"': "&quot;",
  };
  return value.replace(/[&<>'"]/g, (character) => entities[character]);
}

function purchaseEmail(purchase: PurchaseNotification) {
  // Package names are catalogued by the checkout draft. Strip header delimiters defensively.
  const subject = `New Private Support Purchase – ${
    purchase.packageName.replaceAll("\r", " ").replaceAll("\n", " ")
  }`;
  const legacySections = [
    {
      title: "Purchaser Details",
      rows: [
        ["Full name", `${purchase.firstName} ${purchase.lastName}`],
        ["Email", purchase.email],
        ["Phone", purchase.phone],
      ],
    },
    {
      title: "Purchase Details",
      rows: [
        ["Package", purchase.packageName],
        ["Number of sessions", String(purchase.sessionCount)],
        [
          "Total paid",
          `${purchase.currency} ${(purchase.amountCents / 100).toFixed(2)}`,
        ],
        ["Payment status", purchase.paymentStatus],
      ],
    },
    {
      title: "Booking Preferences",
      rows: [
        ["Preferred days", purchase.days?.join(", ") || "—"],
        ["Preferred time", purchase.time || "—"],
      ],
    },
  ];
  const participantName =
    typeof purchase.purchaserIsParticipant === "boolean" &&
      purchase.participantFirstName && purchase.participantLastName
      ? `${purchase.participantFirstName} ${purchase.participantLastName}`
      : "Participant details not provided";
  const reference = `Purchase Reference: ${purchase.id}`;
  const sections = purchase.templateVersion === 1 ? legacySections : [
    {
      title: "Payment Summary",
      rows: [
        ["Package name", purchase.packageName],
        ["Support hours", String(purchase.sessionCount)],
        [
          "Total amount paid",
          `${purchase.currency} ${(purchase.amountCents / 100).toFixed(2)}`,
        ],
      ],
    },
    { title: "Participant Details", rows: [["Full name", participantName]] },
    {
      title: "Purchaser Details",
      rows: [
        ["Full name", `${purchase.firstName} ${purchase.lastName}`],
        ["Email address", purchase.email],
        ["Phone number", purchase.phone],
        [
          "Purchasing for themselves",
          purchase.purchaserIsParticipant === true
            ? "Yes"
            : purchase.purchaserIsParticipant === false
            ? "No"
            : "Not provided",
        ],
      ],
    },
    { ...legacySections[2], title: "Preferred Availability" },
    { title: "Questionnaire", rows: [["Status", "Not yet completed"]] },
    { title: "Purchase Reference", rows: [["Purchase UUID", purchase.id]] },
  ];
  const legacyReference = purchase.templateVersion === 1 ? reference : "";
  const tables = sections.map(({ title, rows }) =>
    `<h2 style="color:#1D252D;font-size:18px">${title}</h2><table style="width:100%;border-collapse:collapse;background:#f8fbfd;border:1px solid #B7DCF6">${
      rows.map(([label, value]) =>
        `<tr><th scope="row" style="padding:10px 12px;text-align:left;border-bottom:1px solid #e7edf1;color:#1D252D;width:34%;font-size:14px">${label}</th><td style="padding:10px 12px;border-bottom:1px solid #e7edf1;color:#020A0A;font-size:14px;white-space:pre-wrap">${
          escapeHtml(value)
        }</td></tr>`
      ).join("")
    }</table>`
  ).join("");
  const sandbox = purchase.livemode ? "" : "Stripe Sandbox purchase";
  const html =
    `<!doctype html><html><body style="margin:0;background:#f4f7f9;font-family:Arial,sans-serif;color:#020A0A"><div style="max-width:680px;margin:0 auto;padding:28px 16px"><div style="height:8px;background:#FF5900;border-radius:12px 12px 0 0"></div><div style="background:#fff;padding:28px;border-radius:0 0 12px 12px"><p style="margin:0 0 8px;color:#FF5900;font-size:12px;font-weight:700;letter-spacing:.12em;text-transform:uppercase">Pure Coaching website</p><h1 style="color:#1D252D;font-size:26px">${
      escapeHtml(subject)
    }</h1>${sandbox ? `<p>${sandbox}</p>` : ""}${
      legacyReference
        ? `<p style="color:#42515c">${escapeHtml(legacyReference)}</p>`
        : ""
    }${tables}<p style="margin:22px 0 0;color:#5d6971;font-size:12px">This notification contains personal information. Handle it according to Pure Coaching’s privacy and retention procedures.</p></div></div></body></html>`;
  const text = [
    subject,
    sandbox,
    legacyReference,
    ...sections.map(({ title, rows }) =>
      [title, ...rows.map(([label, value]) => `${label}: ${value}`)].join("\n")
    ),
  ].filter(Boolean).join("\n\n");
  return {
    from: NOTIFICATION_FROM,
    to: [NOTIFICATION_TO],
    subject,
    html,
    text,
  };
}

export async function notifyPrivateSupportPurchase(
  selector:
    | { p_session_id: string; p_livemode: boolean }
    | { p_purchase_id: string; p_livemode: boolean },
  {
    env = (key: string) => Deno.env.get(key),
    fetcher = fetch,
    now = Date.now,
  } = {},
): Promise<string> {
  try {
    const url = env("SUPABASE_URL");
    const keys = env("SUPABASE_SECRET_KEYS");
    const resendKey = env("RESEND_API_KEY");
    if (!url || !keys || !resendKey) return "unavailable";
    const apikey = parseSupabaseSecretKeys(keys);
    const rpc = async (name: string, args: Record<string, unknown>) => {
      const response = await fetcher(new URL(`/rest/v1/rpc/${name}`, url), {
        method: "POST",
        headers: { apikey, "Content-Type": "application/json" },
        body: JSON.stringify(args),
        signal: AbortSignal.timeout(NOTIFICATION_TIMEOUT_MS),
        redirect: "error",
      });
      if (!response.ok) throw new Error("Notification state unavailable");
      return await response.json();
    };

    const purchase: PurchaseNotification | null = await rpc(
      "claim_private_support_purchase_notification_v2",
      selector,
    );
    if (!purchase) return "not_claimed";
    if (purchase.templateVersion !== 1 && purchase.templateVersion !== 2) {
      return "unavailable";
    }
    // Never call the provider after the claim lease or the conservative retry window.
    if (!(Date.parse(purchase.deadline) - now() > NOTIFICATION_TIMEOUT_MS)) {
      return "claim_expired";
    }

    let providerId: string | null = null;
    let retryable = true;
    try {
      const response = await fetcher("https://api.resend.com/emails", {
        method: "POST",
        headers: {
          Authorization: `Bearer ${resendKey}`,
          "Content-Type": "application/json",
          "Idempotency-Key": `pure-private-support-purchase/${purchase.id}`,
        },
        body: JSON.stringify(purchaseEmail(purchase)),
        signal: AbortSignal.timeout(NOTIFICATION_TIMEOUT_MS),
        redirect: "error",
      });
      const body = await response.json().catch(() => null);
      if (
        response.ok && typeof body?.id === "string" &&
        referenceFormat.test(body.id)
      ) {
        providerId = body.id;
      }
      retryable = !providerId && (
        response.ok || response.status === 408 || response.status === 429 ||
        response.status >= 500 ||
        (response.status === 409 &&
          body?.name === "concurrent_idempotent_requests")
      );
    } catch {
      // A timeout or transport failure cannot establish whether Resend accepted it.
    }

    retryable = retryable && purchase.attempt < 3;
    const finished = await rpc("finish_private_support_purchase_notification", {
      p_purchase_id: purchase.id,
      p_attempt: purchase.attempt,
      p_provider_id: providerId,
      p_retryable: retryable,
    });
    if (finished !== true) return "unavailable";
    return providerId ? "sent" : retryable ? "retryable_failure" : "failed";
  } catch {
    // The payment transaction has already committed. Leave the durable claim recoverable.
    return "unavailable";
  }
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
          if (state === "paid") {
            await notifyPrivateSupportPurchase({
              p_session_id: session.id,
              p_livemode: live,
            }, { env, fetcher, now });
          }
          return result(200, outcome);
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

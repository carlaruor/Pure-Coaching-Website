import { createWebhookHandler } from "./index.ts";

const timestamp = 1_800_000_000;
const signingSecret = "whsec_synthetic";
const reference = "3d8205a0-d7de-4d06-9a21-2c80685f35e5";
const checkout = {
  object: "checkout.session",
  id: "cs_test_Synthetic",
  livemode: false,
  mode: "payment",
  payment_status: "paid",
  status: "complete",
  client_reference_id: reference,
  metadata: { checkout_reference: reference },
  amount_total: 75000,
  currency: "aud",
  payment_intent: "pi_Synthetic" as string | null,
  expires_at: timestamp + 3600,
};
const paid = {
  ...checkout,
  payment_intent: {
    object: "payment_intent",
    id: checkout.payment_intent,
    status: "succeeded",
    livemode: false,
    amount_received: 75000,
    currency: "aud",
    metadata: checkout.metadata,
  },
  line_items: {
    has_more: false,
    data: [{
      amount_total: 75000,
      quantity: 1,
      currency: "aud",
      price: {
        id: "price_Synthetic",
        type: "one_time",
        livemode: false,
        unit_amount: 75000,
        currency: "aud",
      },
    }],
  },
};

function equal(actual: unknown, expected: unknown) {
  if (actual !== expected) {
    throw new Error(`Expected ${expected}, got ${actual}`);
  }
}

async function request(
  type = "checkout.session.completed",
  session = checkout,
  signedAt = timestamp,
  secret = signingSecret,
  tamper = false,
) {
  const body = JSON.stringify(
    {
      object: "event",
      livemode: session.livemode,
      type,
      data: { object: session },
    },
    null,
    2,
  );
  const encoder = new TextEncoder();
  const key = await crypto.subtle.importKey(
    "raw",
    encoder.encode(secret),
    { name: "HMAC", hash: "SHA-256" },
    false,
    ["sign"],
  );
  const digest = new Uint8Array(
    await crypto.subtle.sign(
      "HMAC",
      key,
      encoder.encode(`${signedAt}.${body}`),
    ),
  );
  const hex = Array.from(digest, (byte) => byte.toString(16).padStart(2, "0"))
    .join("");
  return new Request("https://local.invalid", {
    method: "POST",
    headers: {
      "Stripe-Signature": `t=${signedAt},v1=${"0".repeat(64)},v1=${hex}`,
    },
    body: tamper ? body + " " : body,
  });
}

function fixture(
  apiSession: unknown = paid,
  rpcOutcome = "completed",
  rpcStatus = 200,
) {
  const calls: Record<string, unknown>[] = [];
  let stripeCalls = 0;
  const env: Record<string, string> = {
    STRIPE_WEBHOOK_SECRET: signingSecret,
    STRIPE_CHECKOUT_ENVIRONMENT: "test",
    STRIPE_SECRET_KEY: "sk_test_synthetic",
    SUPABASE_URL: "https://supabase.invalid",
    SUPABASE_SECRET_KEYS: '{"default":"sb_secret_synthetic"}',
  };
  return {
    calls,
    stripeCalls: () => stripeCalls,
    handle: createWebhookHandler({
      env: (name) => env[name],
      now: () => timestamp * 1000,
      fetcher: (input, init) => {
        const url = new URL(String(input));
        if (url.origin === "https://api.stripe.com") {
          stripeCalls++;
          equal(url.pathname, "/v1/checkout/sessions/cs_test_Synthetic");
          equal(
            url.searchParams.getAll("expand[]").join(","),
            "line_items,payment_intent",
          );
          return Promise.resolve(Response.json(apiSession));
        }
        equal(
          url.href,
          "https://supabase.invalid/rest/v1/rpc/reconcile_private_support_checkout",
        );
        calls.push(JSON.parse(String(init?.body)));
        return Promise.resolve(
          Response.json(rpcOutcome, { status: rpcStatus }),
        );
      },
    }),
  };
}

Deno.test("verifies raw payload and rejects incorrect, stale, future and tampered signatures", async () => {
  const { handle, calls } = fixture();
  for (
    const invalid of [
      await request(undefined, checkout, timestamp, "whsec_wrong"),
      await request(undefined, checkout, timestamp - 301),
      await request(undefined, checkout, timestamp + 301),
      await request(undefined, checkout, timestamp, signingSecret, true),
    ]
  ) equal((await handle(invalid)).status, 400);
  equal(calls.length, 0);
});

Deno.test("paid Checkout event reconciles verified price, intent, amount and test mode", async () => {
  const { handle, calls } = fixture();
  equal((await handle(await request())).status, 200);
  equal(calls.length, 1);
  equal(calls[0].p_state, "paid");
  equal(calls[0].p_amount, 75000);
  equal(calls[0].p_livemode, false);
  equal(calls[0].p_reference, reference);
  equal(calls[0].p_price_id, "price_Synthetic");
  equal(calls[0].p_payment_intent_id, "pi_Synthetic");
});

Deno.test("unpaid completion is skipped and asynchronous success is processed", async () => {
  const { handle, calls, stripeCalls } = fixture();
  const unpaid = await handle(
    await request(undefined, { ...checkout, payment_status: "unpaid" }),
  );
  equal((await unpaid.json()).outcome, "awaiting_payment");
  equal(calls.length, 0);
  equal(stripeCalls(), 0);
  equal(
    (await handle(await request("checkout.session.async_payment_succeeded")))
      .status,
    200,
  );
  equal(calls[0].p_state, "paid");
});

Deno.test("starts retention only after Stripe confirms the session is definitively unpaid", async () => {
  const expired = {
    ...checkout,
    status: "expired",
    payment_status: "unpaid",
    payment_intent: null,
  };
  const failed = { ...checkout, payment_status: "unpaid" };
  for (
    const [event, snapshot, apiSession, state] of [
      ["checkout.session.expired", expired, { ...paid, ...expired }, "expired"],
      ["checkout.session.async_payment_failed", failed, {
        ...paid,
        payment_status: "unpaid",
        payment_intent: {
          ...paid.payment_intent,
          status: "canceled",
          amount_received: 0,
        },
      }, "failed"],
    ] as const
  ) {
    const { handle, calls, stripeCalls } = fixture(apiSession, "closed");
    equal((await handle(await request(event, snapshot))).status, 200);
    equal(stripeCalls(), 1);
    equal(calls.length, 1);
    equal(calls[0].p_state, state);
    equal(calls[0].p_payment_intent_id, null);
    equal(calls[0].p_price_id, "price_Synthetic");
    equal(calls[0].p_session_expires_at, checkout.expires_at);
  }
});

Deno.test("retains processing, retryable and now-paid sessions after a delayed failure event", async () => {
  for (const status of ["processing", "requires_payment_method", "succeeded"]) {
    const { handle, calls } = fixture({
      ...paid,
      payment_status: status === "succeeded" ? "paid" : "unpaid",
      payment_intent: { ...paid.payment_intent, status },
    });
    const response = await handle(
      await request("checkout.session.async_payment_failed", {
        ...checkout,
        payment_status: "unpaid",
      }),
    );
    equal(response.status, 200);
    equal((await response.json()).outcome, "retained_for_reconciliation");
    equal(calls.length, 0);
  }
});

Deno.test("environment, Stripe amount and Stripe intent mismatches never call RPC", async () => {
  const environment = fixture();
  equal(
    (await environment.handle(
      await request(undefined, { ...checkout, livemode: true }),
    )).status,
    400,
  );
  equal(environment.stripeCalls(), 0);
  for (
    const apiSession of [
      { ...paid, amount_total: 50000 },
      { ...paid, payment_intent: { ...paid.payment_intent, id: "pi_Other" } },
    ]
  ) {
    const { handle, calls } = fixture(apiSession);
    equal((await handle(await request())).status, 409);
    equal(calls.length, 0);
  }
});

Deno.test("acknowledges duplicates and surfaces missing drafts and database failures", async () => {
  for (
    const [outcome, rpcStatus, status] of [
      ["duplicate", 200, 200],
      ["missing", 200, 503],
      ["mismatch", 200, 409],
      ["failure", 500, 503],
    ] as const
  ) {
    equal(
      (await fixture(paid, outcome, rpcStatus).handle(await request())).status,
      status,
    );
  }
});

import { createWebhookHandler, notifyPrivateSupportPurchase } from "./index.ts";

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
  notificationFetch?: typeof fetch,
) {
  const calls: Record<string, unknown>[] = [];
  let stripeCalls = 0;
  const env: Record<string, string> = {
    STRIPE_WEBHOOK_SECRET: signingSecret,
    ...(notificationFetch ? { RESEND_API_KEY: "synthetic-resend-key" } : {}),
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
        if (
          notificationFetch &&
          !url.pathname.endsWith("/reconcile_private_support_checkout")
        ) {
          return notificationFetch(input, init);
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

const purchase = {
  id: reference,
  attempt: 1,
  deadline: new Date((timestamp + 120) * 1000).toISOString(),
  firstName: "Synthetic <img>",
  lastName: "Tester",
  email: "test@example.invalid",
  phone: "0400000000",
  packageName: "15 Sessions",
  sessionCount: 15,
  amountCents: 75000,
  currency: "AUD",
  paymentStatus: "paid",
  livemode: false,
  days: ["Mon", "Wed"],
  time: "I'm flexible",
  notes: "must never appear",
  questionnaire: "must never appear",
  checkoutUrl: "must never appear",
};
const providerId = "5cf8e134-3020-4d63-9151-32e42716b651";

function notificationFixture(
  provider = () => Response.json({ id: providerId }),
  settle = true,
  fields: Record<string, unknown> = {},
) {
  const emails: { key: string | null; body: string }[] = [];
  const finishes: Record<string, unknown>[] = [];
  const claims: Record<string, unknown>[] = [];
  let attempt = 0;
  let eligible = true;
  const fetcher: typeof fetch = (input, init) => {
    const url = new URL(String(input));
    if (
      url.pathname.endsWith("/claim_private_support_purchase_notification_v2")
    ) {
      const selector = JSON.parse(String(init?.body));
      claims.push(selector);
      if (!eligible) return Promise.resolve(Response.json(null));
      eligible = false;
      return Promise.resolve(
        Response.json({
          ...purchase,
          templateVersion: 2,
          ...fields,
          attempt: ++attempt,
        }),
      );
    }
    if (
      url.pathname.endsWith("/finish_private_support_purchase_notification")
    ) {
      finishes.push(JSON.parse(String(init?.body)));
      return Promise.resolve(Response.json(settle));
    }
    equal(url.href, "https://api.resend.com/emails");
    emails.push({
      key: new Headers(init?.headers).get("Idempotency-Key"),
      body: String(init?.body),
    });
    return Promise.resolve(provider());
  };
  return {
    emails,
    finishes,
    claims,
    fetcher,
    release: () => eligible = true,
    retry: () =>
      notifyPrivateSupportPurchase({
        p_purchase_id: reference,
        p_livemode: false,
      }, {
        env: (key) =>
          ({
            SUPABASE_URL: "https://supabase.invalid",
            SUPABASE_SECRET_KEYS: '{"default":"sb_secret_synthetic"}',
            RESEND_API_KEY: "synthetic-resend-key",
          } as Record<string, string>)[key],
        fetcher,
        now: () => timestamp * 1000,
      }),
  };
}

Deno.test("emails persisted data once across concurrent completed and duplicate webhooks", async () => {
  const delivery = notificationFixture();
  const created = fixture(paid, "completed", 200, delivery.fetcher);
  const duplicate = fixture(paid, "duplicate", 200, delivery.fetcher);
  const requests = await Promise.all([
    request(),
    request("checkout.session.async_payment_succeeded"),
  ]);
  for (
    const response of await Promise.all([
      created.handle(requests[0]),
      duplicate.handle(requests[1]),
    ])
  ) equal(response.status, 200);
  equal(delivery.claims.length, 2);
  equal(delivery.emails.length, 1);
  equal(delivery.finishes.length, 1);
  equal(delivery.finishes[0].p_provider_id, providerId);
  equal(delivery.claims[0].p_session_id, checkout.id);
  const message = JSON.parse(delivery.emails[0].body);
  equal(message.subject, "New Private Support Purchase – 15 Sessions");
  equal(
    message.from,
    "Pure Coaching Website <notifications@pure-coaching.com.au>",
  );
  equal(message.to[0], "info@pure-coaching.com.au");
  for (const content of ["&lt;img&gt;", "AUD 750.00", "Mon, Wed", reference]) {
    equal(message.html.includes(content), true);
  }
  equal(message.html.includes("<img>"), false);
  equal(delivery.emails[0].body.includes("must never appear"), false);
});

Deno.test("ambiguous Resend responses and persistence failures preserve payment and allow the identical retry", async () => {
  let sent = false;
  const delivery = notificationFixture(() => {
    if (!sent) {
      sent = true;
      throw new Error("Synthetic timeout after acceptance");
    }
    return Response.json({ id: providerId });
  }, false);
  const { handle } = fixture(paid, "completed", 200, delivery.fetcher);
  const response = await handle(await request());
  equal(response.status, 200);
  equal((await response.json()).outcome, "completed");
  equal(delivery.finishes[0].p_retryable, true);
  equal(await delivery.retry(), "not_claimed");
  delivery.release();
  equal(await delivery.retry(), "unavailable");
  equal(delivery.finishes[1].p_attempt, 2);
  equal(delivery.finishes[1].p_provider_id, providerId);
  equal(delivery.emails[1].key, delivery.emails[0].key);
  equal(delivery.emails[1].body, delivery.emails[0].body);
});

Deno.test("classifies provider failures and skips emails when no purchase was verified", async () => {
  for (
    const [status, name, retryable] of [
      [200, "no_id", true],
      [403, "validation_error", false],
      [409, "invalid_idempotent_request", false],
      [409, "concurrent_idempotent_requests", true],
      [429, "rate_limit_exceeded", true],
      [503, "internal_server_error", true],
    ] as const
  ) {
    const delivery = notificationFixture(() =>
      Response.json({ name }, { status })
    );
    equal(await delivery.retry(), retryable ? "retryable_failure" : "failed");
    equal(delivery.finishes[0].p_retryable, retryable);
    equal(delivery.finishes[0].p_provider_id, null);
  }
  const delivery = notificationFixture();
  for (const state of ["missing", "mismatch"]) {
    const { handle } = fixture(paid, state, 200, delivery.fetcher);
    await handle(await request());
  }
  equal(delivery.claims.length, 0);
  equal(delivery.emails.length, 0);
});

Deno.test("participant template renders self, third-party and unknown legacy identity without inference", async () => {
  for (
    const [relationship, first, last, name, answer] of [
      [
        true,
        "Synthetic <img>",
        "Tester",
        "Synthetic &lt;img&gt; Tester",
        "Yes",
      ],
      [
        false,
        "Other <b>",
        "Person & Family",
        "Other &lt;b&gt; Person &amp; Family",
        "No",
      ],
      [null, null, null, "Participant details not provided", "Not provided"],
    ] as const
  ) {
    const delivery = notificationFixture(undefined, true, {
      purchaserIsParticipant: relationship,
      participantFirstName: first,
      participantLastName: last,
    });
    equal(await delivery.retry(), "sent");
    const message = JSON.parse(delivery.emails[0].body);
    let position = -1;
    for (
      const heading of [
        "Payment Summary",
        "Participant Details",
        "Purchaser Details",
        "Preferred Availability",
        "Questionnaire",
        "Purchase Reference",
      ]
    ) {
      const next = message.html.indexOf(heading);
      equal(next > position, true);
      position = next;
    }
    for (
      const expected of [
        name,
        "Stripe Sandbox purchase",
        "Not yet completed",
        reference,
        "Support hours",
      ]
    ) {
      equal(message.html.includes(expected), true);
    }
    equal(message.text.includes(`Purchasing for themselves: ${answer}`), true);
    equal(message.html.includes("<b>"), false);
  }
});

Deno.test("an earlier attempt retains the exact original Resend payload and key", async () => {
  let sends = 0;
  const delivery = notificationFixture(
    () =>
      ++sends === 1
        ? Response.json(null, { status: 503 })
        : Response.json({ id: providerId }),
    true,
    {
      templateVersion: 1,
      purchaserIsParticipant: false,
      participantFirstName: "Ignored",
    },
  );
  equal(await delivery.retry(), "retryable_failure");
  delivery.release();
  equal(await delivery.retry(), "sent");
  equal(delivery.emails[0].body, delivery.emails[1].body);
  equal(delivery.emails[0].key, delivery.emails[1].key);
  equal(delivery.emails[0].key, `pure-private-support-purchase/${reference}`);
  const digest = new Uint8Array(
    await crypto.subtle.digest(
      "SHA-256",
      new TextEncoder().encode(delivery.emails[0].body),
    ),
  );
  const hex = Array.from(digest, (byte) => byte.toString(16).padStart(2, "0"))
    .join("");
  // Captured from the deployed renderer using the same synthetic purchase.
  equal(
    hex,
    "9c1fd7045b314d856f6720c5df263ea4320ae01d1814e047dcf154b8f72e9097",
  );
});

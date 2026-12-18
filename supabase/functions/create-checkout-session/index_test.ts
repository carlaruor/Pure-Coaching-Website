import {
  type CheckoutRpcClient,
  createCheckoutHandler,
  PACKAGE_CATALOG,
  resolvePackage,
  trustedClientIp,
  trustedRedirectUrl,
  validateBookingPayload,
  validateStripePrice,
} from "./index.ts";

function assert(
  condition: unknown,
  message = "Assertion failed",
): asserts condition {
  if (!condition) throw new Error(message);
}

function assertThrows(action: () => unknown, expected: string): void {
  try {
    action();
  } catch (error) {
    assert(
      error instanceof Error && error.message.includes(expected),
      `Expected error containing ${expected}`,
    );
    return;
  }
  throw new Error(`Expected error containing ${expected}`);
}

const CLIENT_REQUEST_ID = "123e4567-e89b-42d3-a456-426614174000";
const CHECKOUT_REFERENCE = "523e4567-e89b-42d3-a456-426614174111";

function validPayload(): Record<string, unknown> {
  return {
    clientRequestId: CLIENT_REQUEST_ID,
    purchaserIsParticipant: true,
    packageKey: "5-sessions",
    purchaser: {
      firstName: "Synthetic",
      lastName: "Customer",
      email: "synthetic@example.invalid",
      phone: "0400 000 000",
    },
    booking: {
      package: "Untrusted browser label",
      price: "$1.00 AUD",
      days: ["Wed", "Mon"],
      time: "I'm flexible",
      notes: "Synthetic availability only",
    },
    turnstileToken: "synthetic-turnstile-token",
  };
}

function environment(
  overrides: Record<string, string> = {},
): (name: string) => string | undefined {
  const values: Record<string, string> = {
    ALLOWED_ORIGINS: "https://example.test",
    PRIVATE_CHECKOUT_OWNERSHIP_SECRET: "a".repeat(64),
    PRIVATE_CHECKOUT_ENABLED: "true",
    PRIVATE_CHECKOUT_SUCCESS_URL:
      "https://example.test/payment-success.html?session_id={CHECKOUT_SESSION_ID}",
    PRIVATE_CHECKOUT_CANCEL_URL:
      "https://example.test/private-support.html?payment=cancelled",
    STRIPE_CHECKOUT_ENVIRONMENT: "test",
    STRIPE_SECRET_KEY: "sk_test_synthetic_secret",
    STRIPE_PRICE_5_SESSIONS: "price_synthetic5",
    STRIPE_PRICE_10_SESSIONS: "price_synthetic10",
    STRIPE_PRICE_15_SESSIONS: "price_synthetic15",
    PRIVATE_CHECKOUT_TESTER_TOKEN:
      "synthetic-private-checkout-token-with-ample-entropy-1234567890",
    TURNSTILE_SECRET_KEY: "turnstile-synthetic-secret",
    RATE_LIMIT_SALT: "synthetic-rate-limit-salt-at-least-32-characters",
    SB_REGION: "synthetic-edge-region",
    SUPABASE_URL: "https://synthetic.supabase.co",
    SUPABASE_SECRET_KEYS: '{"default":"sb_secret_synthetic"}',
    ...overrides,
  };
  return (name) => values[name];
}

function jsonRequest(
  payload: Record<string, unknown>,
  origin = "https://example.test",
  testerToken =
    "synthetic-private-checkout-token-with-ample-entropy-1234567890",
  clientIp = "203.0.113.8",
): Request {
  const body = JSON.stringify(payload);
  const headers = new Headers({
    Origin: origin,
    "Content-Type": "application/json",
    "Content-Length": String(new TextEncoder().encode(body).length),
  });
  if (clientIp) headers.set("cf-connecting-ip", clientIp);
  if (testerToken) headers.set("x-private-checkout-token", testerToken);
  return new Request(
    "https://synthetic.supabase.co/functions/v1/create-checkout-session",
    {
      method: "POST",
      headers,
      body,
    },
  );
}

function stripePrice(
  overrides: Record<string, unknown> = {},
): Record<string, unknown> {
  return {
    id: "price_synthetic5",
    object: "price",
    active: true,
    currency: "aud",
    unit_amount: 25000,
    type: "one_time",
    recurring: null,
    livemode: false,
    ...overrides,
  };
}

function successfulRpc(
  calls: Array<{ name: string; args?: Record<string, unknown> }>,
  claimOutcome: Record<string, unknown> = {
    outcome: "claimed",
    reference: CHECKOUT_REFERENCE,
    claimCount: 1,
  },
): CheckoutRpcClient {
  return {
    async rpc(name, args) {
      calls.push({ name, args });
      if (name === "enforce_form_submission_rate_limit") {
        return { data: true, error: null };
      }
      if (name === "claim_private_support_checkout_draft_v4") {
        return {
          data: {
            ...claimOutcome,
            ...(claimOutcome.outcome === "claimed"
              ? {
                stripeRequestData: args?.p_stripe_request_data,
                requestExpiresAt: args?.p_stripe_request_expires_at,
              }
              : {}),
          },
          error: null,
        };
      }
      if (name === "register_private_support_payment_ownership") {
        return {
          data: claimOutcome.outcome === "existing"
            ? "cs_test_existing"
            : "cs_test_synthetic",
          error: null,
        };
      }
      if (name === "finalize_private_support_checkout_draft") {
        return { data: true, error: null };
      }
      if (name === "fail_private_support_checkout_draft") {
        return { data: true, error: null };
      }
      return { data: null, error: { message: "Unexpected RPC" } };
    },
  };
}

Deno.test("validates and sanitises the existing booking fields without trusting browser pricing", () => {
  const booking = validateBookingPayload(validPayload());
  assert(booking.packageKey === "5-sessions");
  assert(booking.purchaser.email === "synthetic@example.invalid");
  assert(booking.booking.days.join(",") === "Mon,Wed");
  assert(!("price" in booking.booking));
  assert(!("package" in booking.booking));

  assertThrows(
    () =>
      validateBookingPayload({
        ...validPayload(),
        packageKey: "custom-package",
      }),
    "selected package",
  );
  assertThrows(() =>
    validateBookingPayload({
      ...validPayload(),
      booking: { days: ["Mon", "Mon"], time: "I'm flexible", notes: "" },
    }), "must not be duplicated");
  assertThrows(() =>
    validateBookingPayload({
      ...validPayload(),
      purchaser: {
        firstName: "Synthetic",
        lastName: "Customer",
        email: "bad",
        phone: "0400000000",
      },
    }), "valid email");
});

Deno.test("rejects malformed JSON as a client error", async () => {
  const handler = createCheckoutHandler({ env: environment() });
  const response = await handler(
    new Request(
      "https://synthetic.supabase.co/functions/v1/create-checkout-session",
      {
        method: "POST",
        headers: {
          Origin: "https://example.test",
          "Content-Type": "application/json",
        },
        body: "{invalid-json",
      },
    ),
  );
  const result = await response.json();
  assert(response.status === 400 && result.code === "INVALID_JSON");
});

Deno.test("trusts the platform client IP only in a hosted Supabase environment", () => {
  const request = new Request("https://synthetic.supabase.co", {
    headers: { "cf-connecting-ip": "203.0.113.8" },
  });
  assert(trustedClientIp(request, environment()) === "203.0.113.8");
  assert(trustedClientIp(request, environment({ SB_REGION: "" })) === null);
  const invalid = new Request("https://synthetic.supabase.co", {
    headers: { "cf-connecting-ip": "not-an-ip" },
  });
  assert(trustedClientIp(invalid, environment()) === null);
});

Deno.test("resolves only server-configured package price IDs", () => {
  const selected = resolvePackage("10-sessions", environment());
  assert(selected.priceId === "price_synthetic10");
  assert(selected.sessions === 10);
  assert(selected.amountCents === 50000);
  assert(selected.currency === "AUD");
  assert(PACKAGE_CATALOG["15-sessions"].amountCents === 75000);
});

Deno.test("requires trusted server redirect URLs and a success placeholder", () => {
  const origins = new Set(["https://example.test"]);
  assert(
    trustedRedirectUrl(
      "https://example.test/payment-success.html?session_id={CHECKOUT_SESSION_ID}",
      origins,
      "test",
      true,
    ).includes("CHECKOUT_SESSION_ID"),
  );
  assertThrows(
    () =>
      trustedRedirectUrl(
        "https://evil.test/success?session_id={CHECKOUT_SESSION_ID}",
        origins,
        "test",
        true,
      ),
    "not trusted",
  );
  assertThrows(
    () =>
      trustedRedirectUrl("https://example.test/success", origins, "test", true),
    "must contain",
  );
});

Deno.test("verifies Stripe prices against the server catalogue and environment", () => {
  const selected = resolvePackage("5-sessions", environment());
  validateStripePrice(stripePrice(), selected, "test");
  assertThrows(
    () =>
      validateStripePrice(stripePrice({ unit_amount: 1 }), selected, "test"),
    "temporarily unavailable",
  );
  assertThrows(
    () =>
      validateStripePrice(stripePrice({ currency: "usd" }), selected, "test"),
    "temporarily unavailable",
  );
  assertThrows(
    () =>
      validateStripePrice(stripePrice({ livemode: true }), selected, "test"),
    "temporarily unavailable",
  );
  assertThrows(
    () =>
      validateStripePrice(
        stripePrice({ type: "recurring", recurring: { interval: "month" } }),
        selected,
        "test",
      ),
    "temporarily unavailable",
  );
});

Deno.test("creates one Stripe Checkout Session using an opaque reference and server price", async () => {
  const rpcCalls: Array<{ name: string; args?: Record<string, unknown> }> = [];
  const stripeRequests: Array<{ url: string; init?: RequestInit }> = [];
  const fakeFetch =
    (async (input: string | URL | Request, init?: RequestInit) => {
      const url = String(input);
      if (url.includes("turnstile")) {
        return new Response(
          JSON.stringify({
            success: true,
            hostname: "example.test",
            action: "private_checkout",
          }),
          { status: 200 },
        );
      }
      stripeRequests.push({ url, init });
      if (url.includes("/v1/prices/")) {
        return new Response(JSON.stringify(stripePrice()), { status: 200 });
      }
      if (url.endsWith("/v1/checkout/sessions")) {
        return new Response(
          JSON.stringify({
            id: "cs_test_synthetic123",
            url: "https://checkout.stripe.com/c/pay/cs_test_synthetic123",
            expires_at: 1795579200,
            livemode: false,
          }),
          { status: 200 },
        );
      }
      return new Response("not found", { status: 404 });
    }) as typeof fetch;
  const handler = createCheckoutHandler({
    env: environment({ RATE_LIMIT_ENABLED: "false" }),
    fetch: fakeFetch,
    now: () => new Date("2026-11-25T03:00:00.000Z"),
    createSupabaseClient: () => successfulRpc(rpcCalls),
  });

  const response = await handler(jsonRequest({
    ...validPayload(),
    purchaserIsParticipant: false,
    participantFirstName: "ParticipantOnlyFirst",
    participantLastName: "ParticipantOnlyLast",
  }));
  const result = await response.json();
  assert(response.status === 200, JSON.stringify(result));
  assert(result.ok === true && result.reused === false);
  assert(
    stripeRequests.length === 2,
    `Expected price retrieval and Session creation, received ${stripeRequests.length}`,
  );
  const creation = stripeRequests.find((request) =>
    request.url.endsWith("/v1/checkout/sessions")
  );
  assert(creation);
  const body = new URLSearchParams(String(creation.init?.body));
  assert(body.get("line_items[0][price]") === "price_synthetic5");
  assert(body.get("line_items[0][quantity]") === "1");
  assert(body.get("client_reference_id") === CHECKOUT_REFERENCE);
  assert(body.get("metadata[checkout_reference]") === CHECKOUT_REFERENCE);
  assert(
    body.get("payment_intent_data[metadata][checkout_reference]") ===
      CHECKOUT_REFERENCE,
  );
  assert(body.get("customer_email") === "synthetic@example.invalid");
  assert(!String(creation.init?.body).includes("Synthetic%20Customer"));
  assert(!String(creation.init?.body).includes("25000"));
  assert(!creation.url.includes("ParticipantOnly"));
  assert(!String(creation.init?.body).includes("ParticipantOnly"));
  assert(!JSON.stringify(result).includes("ParticipantOnly"));
  const draftClaim = rpcCalls.find((call) =>
    call.name === "claim_private_support_checkout_draft_v4"
  );
  const draftData = draftClaim?.args?.p_booking_data as {
    participant?: { firstName?: string };
  };
  assert(draftData.participant?.firstName === "ParticipantOnlyFirst");
  assert(
    new Headers(creation.init?.headers).get("Idempotency-Key") ===
      `private-checkout/${CHECKOUT_REFERENCE}`,
  );
  assert(
    rpcCalls.filter((call) =>
      call.name === "claim_private_support_checkout_draft_v4"
    ).length === 1,
  );
  assert(
    rpcCalls.filter((call) =>
      call.name === "enforce_form_submission_rate_limit"
    ).length === 2,
    "Checkout rate limiting must not inherit the general form bypass",
  );
  assert(
    rpcCalls.filter((call) =>
      call.name === "finalize_private_support_checkout_draft"
    ).length === 1,
  );
  assert(
    rpcCalls.every((call) => !call.name.includes("private_support_purchases")),
  );
});

Deno.test("returns an existing checkout without creating a duplicate Stripe Session", async () => {
  const rpcCalls: Array<{ name: string; args?: Record<string, unknown> }> = [];
  let checkoutCreationCount = 0;
  const fakeFetch = (async (input: string | URL | Request) => {
    const url = String(input);
    if (url.includes("turnstile")) {
      return new Response(
        JSON.stringify({
          success: true,
          hostname: "example.test",
          action: "private_checkout",
        }),
        { status: 200 },
      );
    }
    if (url.includes("/v1/prices/")) {
      return new Response(JSON.stringify(stripePrice()), { status: 200 });
    }
    if (url.endsWith("/v1/checkout/sessions")) checkoutCreationCount += 1;
    return new Response("not found", { status: 404 });
  }) as typeof fetch;
  const handler = createCheckoutHandler({
    env: environment(),
    fetch: fakeFetch,
    createSupabaseClient: () =>
      successfulRpc(rpcCalls, {
        outcome: "existing",
        reference: CHECKOUT_REFERENCE,
        checkoutUrl: "https://checkout.stripe.com/c/pay/cs_test_existing",
        sessionExpiresAt: "2026-11-25T04:00:00.000Z",
      }),
  });
  const response = await handler(jsonRequest(validPayload()));
  const result = await response.json();
  assert(response.status === 200 && result.reused === true);
  const repeated = await handler(jsonRequest(validPayload()));
  const second = await repeated.json();
  assert(second.ownershipCredential === result.ownershipCredential);
  assert(result.sessionId === "cs_test_existing");
  const registrations = rpcCalls.filter((call) =>
    call.name === "register_private_support_payment_ownership"
  );
  assert(registrations.length === 2);
  assert(
    registrations[0].args?.p_credential_hash ===
      registrations[1].args?.p_credential_hash,
  );
  assert(
    registrations[0].args?.p_credential_hash !== result.ownershipCredential,
  );

  assert(checkoutCreationCount === 0);
  assert(
    rpcCalls.every((call) =>
      call.name !== "finalize_private_support_checkout_draft"
    ),
  );
});

Deno.test("keeps checkout disabled by default and rejects invalid origins and Turnstile", async () => {
  const disabled = createCheckoutHandler({
    env: environment({ PRIVATE_CHECKOUT_ENABLED: "false" }),
  });
  const disabledResponse = await disabled(jsonRequest(validPayload()));
  assert(disabledResponse.status === 503);

  const wrongOrigin = createCheckoutHandler({ env: environment() });
  const wrongOriginResponse = await wrongOrigin(
    jsonRequest(validPayload(), "https://evil.test"),
  );
  assert(wrongOriginResponse.status === 403);

  const restrictedSandbox = createCheckoutHandler({ env: environment() });
  const restrictedResponse = await restrictedSandbox(
    jsonRequest(validPayload(), "https://example.test", ""),
  );
  assert(restrictedResponse.status === 401);

  const rpcCalls: Array<{ name: string; args?: Record<string, unknown> }> = [];
  const failedTurnstileFetch = (async (input: string | URL | Request) => {
    if (String(input).includes("turnstile")) {
      return new Response(JSON.stringify({ success: false }), { status: 200 });
    }
    throw new Error("Stripe must not be called after failed Turnstile");
  }) as typeof fetch;
  const failedTurnstile = createCheckoutHandler({
    env: environment(),
    fetch: failedTurnstileFetch,
    createSupabaseClient: () => successfulRpc(rpcCalls),
  });
  const failedTurnstileResponse = await failedTurnstile(
    jsonRequest(validPayload()),
  );
  assert(failedTurnstileResponse.status === 400);
  assert(rpcCalls.length === 0);

  const incompleteTurnstile = createCheckoutHandler({
    env: environment(),
    fetch: (async (input: string | URL | Request) => {
      if (String(input).includes("turnstile")) {
        return new Response(JSON.stringify({ success: true }), { status: 200 });
      }
      throw new Error(
        "Stripe must not be called for an incomplete Turnstile result",
      );
    }) as typeof fetch,
    createSupabaseClient: () => successfulRpc([]),
  });
  const incompleteTurnstileResponse = await incompleteTurnstile(
    jsonRequest(validPayload()),
  );
  assert(incompleteTurnstileResponse.status === 400);
});

Deno.test("uses the email limit without a global fallback when the trusted IP is unavailable", async () => {
  const rpcCalls: Array<{ name: string; args?: Record<string, unknown> }> = [];
  const handler = createCheckoutHandler({
    env: environment({ RATE_LIMIT_ENABLED: "false" }),
    fetch: (async (input: string | URL | Request) => {
      if (String(input).includes("turnstile")) {
        return new Response(
          JSON.stringify({
            success: true,
            hostname: "example.test",
            action: "private_checkout",
          }),
          { status: 200 },
        );
      }
      throw new Error("Stripe must not be called for an existing checkout");
    }) as typeof fetch,
    createSupabaseClient: () =>
      successfulRpc(rpcCalls, {
        outcome: "existing",
        reference: CHECKOUT_REFERENCE,
        checkoutUrl: "https://checkout.stripe.com/c/pay/cs_test_existing",
        sessionExpiresAt: "2026-11-25T04:00:00.000Z",
      }),
  });
  const response = await handler(
    jsonRequest(validPayload(), "https://example.test", undefined, ""),
  );
  assert(response.status === 200);
  assert(
    rpcCalls.filter((call) =>
      call.name === "enforce_form_submission_rate_limit"
    )
      .length === 1,
    "A missing trusted IP must not collapse all visitors into one rate bucket",
  );
});

async function verifyAmbiguousCheckoutRetry(failFinalization: boolean) {
  let storedRequest: unknown;
  let storedExpiry: unknown;
  let checkoutAttempts = 0;
  let failedDraftCalls = 0;
  let finalizeAttempts = 0;
  const checkoutBodies: string[] = [];
  const idempotencyKeys: string[] = [];
  const rpc: CheckoutRpcClient = {
    async rpc(name, args) {
      if (name === "enforce_form_submission_rate_limit") {
        return { data: true, error: null };
      }
      if (name === "claim_private_support_checkout_draft_v4") {
        assert(args?.p_stripe_livemode === false);
        storedRequest ??= args?.p_stripe_request_data;
        storedExpiry ??= args?.p_stripe_request_expires_at;
        return {
          data: {
            outcome: "claimed",
            reference: CHECKOUT_REFERENCE,
            claimCount: storedRequest ? 2 : 1,
            stripeRequestData: storedRequest,
            requestExpiresAt: storedExpiry,
          },
          error: null,
        };
      }
      if (name === "register_private_support_payment_ownership") {
        return { data: "cs_test_synthetic", error: null };
      }
      if (name === "finalize_private_support_checkout_draft") {
        if (++finalizeAttempts === 1 && failFinalization) {
          return {
            data: null,
            error: { message: "Synthetic persistence failure" },
          };
        }
        return { data: true, error: null };
      }
      if (name === "fail_private_support_checkout_draft") {
        failedDraftCalls += 1;
        return { data: true, error: null };
      }
      return { data: null, error: { message: "Unexpected RPC" } };
    },
  };
  const fakeFetch = (async (
    input: string | URL | Request,
    init?: RequestInit,
  ) => {
    const url = String(input);
    if (url.includes("turnstile")) {
      return new Response(
        JSON.stringify({
          success: true,
          hostname: "example.test",
          action: "private_checkout",
        }),
        { status: 200 },
      );
    }
    if (url.includes("/v1/prices/")) {
      return new Response(JSON.stringify(stripePrice()), { status: 200 });
    }
    if (url.endsWith("/v1/checkout/sessions")) {
      checkoutAttempts += 1;
      checkoutBodies.push(String(init?.body));
      idempotencyKeys.push(
        new Headers(init?.headers).get("Idempotency-Key") || "",
      );
      if (checkoutAttempts === 1 && !failFinalization) {
        return new Response(JSON.stringify({ error: { type: "api_error" } }), {
          status: 500,
        });
      }
      return new Response(
        JSON.stringify({
          id: "cs_test_recovered123",
          url: "https://checkout.stripe.com/c/pay/cs_test_recovered123",
          expires_at: 1795579200,
          livemode: false,
        }),
        { status: 200 },
      );
    }
    return new Response("not found", { status: 404 });
  }) as typeof fetch;
  let nowCalls = 0;
  const handler = createCheckoutHandler({
    env: environment(),
    fetch: fakeFetch,
    now: () => {
      nowCalls += 1;
      return new Date(
        nowCalls === 1
          ? "2026-11-25T03:00:00.000Z"
          : "2026-11-25T03:05:00.000Z",
      );
    },
    createSupabaseClient: () => rpc,
  });

  const first = await handler(jsonRequest(validPayload()));
  const firstResult = await first.json();
  assert(first.status === (failFinalization ? 500 : 503));
  assert(firstResult.ok === false && !("checkoutUrl" in firstResult));
  if (!failFinalization) assert(firstResult.code === "CHECKOUT_RETRY_PENDING");
  const second = await handler(jsonRequest(validPayload()));
  assert(second.status === 200, await second.text());
  assert(
    checkoutBodies.length === 2 && checkoutBodies[0] === checkoutBodies[1],
  );
  assert(idempotencyKeys[0] === idempotencyKeys[1]);
  assert(
    new URLSearchParams(checkoutBodies[1]).get("expires_at") === "1795579200",
  );
  assert(
    failedDraftCalls === 0,
    "Ambiguous responses or persistence failures must remain retryable",
  );
}

Deno.test("retries an ambiguous Stripe failure with identical persisted parameters", () =>
  verifyAmbiguousCheckoutRetry(false));

Deno.test("retries a created Stripe session after finalization fails without releasing the URL", () =>
  verifyAmbiguousCheckoutRetry(true));

Deno.test("rejects a concurrent duplicate before contacting Stripe", async () => {
  const rpcCalls: Array<{ name: string; args?: Record<string, unknown> }> = [];
  let checkoutCreationCount = 0;
  const fakeFetch = (async (input: string | URL | Request) => {
    const url = String(input);
    if (url.includes("turnstile")) {
      return new Response(
        JSON.stringify({
          success: true,
          hostname: "example.test",
          action: "private_checkout",
        }),
        { status: 200 },
      );
    }
    if (url.includes("/v1/prices/")) {
      return new Response(JSON.stringify(stripePrice()), { status: 200 });
    }
    if (url.endsWith("/v1/checkout/sessions")) checkoutCreationCount += 1;
    return new Response("not found", { status: 404 });
  }) as typeof fetch;
  const handler = createCheckoutHandler({
    env: environment(),
    fetch: fakeFetch,
    createSupabaseClient: () =>
      successfulRpc(rpcCalls, { outcome: "in_progress" }),
  });
  const response = await handler(jsonRequest(validPayload()));
  const result = await response.json();
  assert(response.status === 409 && result.code === "CHECKOUT_IN_PROGRESS");
  assert(checkoutCreationCount === 0);
});

Deno.test("validates explicit, normalised and consistent participant identity", () => {
  const self = validateBookingPayload(validPayload()).participant;
  assert(
    self.isPurchaser && self.firstName === "Synthetic" &&
      self.lastName === "Customer",
  );
  const thirdParty = {
    ...validPayload(),
    purchaserIsParticipant: false,
    participantFirstName: " Other ",
    participantLastName: " Person ",
  };
  const other = validateBookingPayload(thirdParty).participant;
  assert(
    !other.isPurchaser && other.firstName === "Other" &&
      other.lastName === "Person",
  );
  for (
    const payload of [
      { ...validPayload(), purchaserIsParticipant: undefined },
      { ...validPayload(), purchaserIsParticipant: "true" },
      { ...thirdParty, participantFirstName: undefined },
      { ...thirdParty, participantLastName: "  " },
      { ...thirdParty, participantLastName: "a".repeat(101) },
      { ...thirdParty, participantFirstName: "Bad\tName" },
      { ...thirdParty, participantFirstName: 42 },
      { ...thirdParty, purchaserIsParticipant: true },
      { ...validPayload(), participantFirstName: "Synthetic" },
    ]
  ) {
    let rejected = false;
    try {
      validateBookingPayload(payload);
    } catch {
      rejected = true;
    }
    assert(rejected);
  }
  assert(
    validateBookingPayload({
      ...validPayload(),
      participantFirstName: " Synthetic ",
      participantLastName: "Customer",
    }).participant.firstName === "Synthetic",
  );
});

Deno.test("participant changes alter the claim hash; legacy retries use the stored hash for ownership", async () => {
  const seen: Array<{ name: string; args?: Record<string, unknown> }> = [];
  const handler = createCheckoutHandler({
    env: environment(),
    fetch: ((input) => {
      assert(String(input).includes("turnstile"));
      return Promise.resolve(
        Response.json({
          success: true,
          hostname: "example.test",
          action: "private_checkout",
        }),
      );
    }) as typeof fetch,
    createSupabaseClient: () =>
      successfulRpc(seen, {
        outcome: "existing",
        reference: CHECKOUT_REFERENCE,
        checkoutUrl: "https://checkout.stripe.com/c/pay/cs_test_existing",
        sessionExpiresAt: "2026-11-25T04:00:00.000Z",
        usesLegacyHash: true,
      }),
  });
  for (
    const payload of [
      validPayload(),
      {
        ...validPayload(),
        participantFirstName: " Synthetic ",
        participantLastName: "Customer",
      },
      {
        ...validPayload(),
        purchaserIsParticipant: false,
        participantFirstName: "Other",
        participantLastName: "Person",
      },
    ]
  ) assert((await handler(jsonRequest(payload))).status === 200);
  const claims = seen.filter((call) =>
    call.name === "claim_private_support_checkout_draft_v4"
  );
  assert(claims.length === 3);
  assert(claims[0].args?.p_payload_hash === claims[1].args?.p_payload_hash);
  assert(claims[0].args?.p_payload_hash !== claims[2].args?.p_payload_hash);
  assert(
    claims[0].args?.p_legacy_payload_hash ===
      claims[2].args?.p_legacy_payload_hash,
  );
  const registration = seen.find((call) =>
    call.name === "register_private_support_payment_ownership"
  );
  assert(
    registration?.args?.p_payload_hash ===
      claims[0].args?.p_legacy_payload_hash,
  );
});

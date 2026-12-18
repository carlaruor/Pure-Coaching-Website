import { createVerificationHandler } from "./index.ts";
import {
  capturePaymentReturn,
  createOwnedCheckout,
  newCheckoutIdentity,
  storePaymentProof,
} from "../../../private-payment-session.js";
import { pollPaymentStatus } from "../../../payment-success.js";

const origin = "https://example.test";
const sessionId = "cs_test_Synthetic";
const ownershipCredential = "c".repeat(64);
const proof = { sessionId, ownershipCredential };

function equal(actual: unknown, expected: unknown) {
  if (JSON.stringify(actual) !== JSON.stringify(expected)) {
    throw new Error("Unexpected test result");
  }
}

function request(body: unknown, from = origin) {
  return new Request("https://local.invalid", {
    method: "POST",
    headers: { origin: from, "Content-Type": "application/json" },
    body: JSON.stringify(body),
  });
}

function fixture(status: unknown = null, limit = true) {
  const calls: { url: string; body: Record<string, unknown> }[] = [];
  const handler = createVerificationHandler({
    env: (name) =>
      ({
        ALLOWED_ORIGINS: origin,
        STRIPE_CHECKOUT_ENVIRONMENT: "test",
        RATE_LIMIT_SALT: "synthetic-salt",
        SUPABASE_URL: "https://db.invalid",
        SUPABASE_SECRET_KEYS: '{"default":"synthetic-project-key"}',
      } as Record<string, string>)[name],
    fetcher: (url, init) => {
      const path = new URL(String(url)).pathname;
      calls.push({ url: path, body: JSON.parse(String(init?.body)) });
      return Promise.resolve(
        Response.json(path.endsWith("rate_limit") ? limit : status),
      );
    },
  });
  return { handler, calls };
}

Deno.test("verification uses only an authorised origin and endpoint-specific rate bucket", async () => {
  const { handler, calls } = fixture(null, false);
  equal(
    (await handler(request(proof, "https://lookalike.invalid"))).status,
    403,
  );
  equal(calls.length, 0);
  const response = await handler(request(proof));
  equal(response.status, 429);
  equal(response.headers.get("Cache-Control"), "no-store");
  equal(response.headers.get("Access-Control-Allow-Origin"), origin);
  equal(response.headers.get("Retry-After"), "60");
  equal(calls.length, 1);
  equal(calls[0].body.p_window_seconds, 60);
  equal(calls[0].body.p_limit, 100);
});

Deno.test("missing, invalid, unknown and cross-mode proof responses are indistinguishable", async () => {
  const { handler, calls } = fixture();
  for (
    const body of [{}, { ...proof, sessionId: "cs_live_Synthetic" }, proof]
  ) {
    const response = await handler(request(body));
    equal(response.status, 404);
    equal(await response.json(), { state: "unauthorised" });
  }
  const reads = calls.filter((call) =>
    call.url.endsWith("payment_confirmation")
  );
  equal(reads.length, 1);
  equal(reads[0].body.p_session_id, sessionId);
  equal(reads[0].body.p_livemode, false);
  equal(/^[a-f0-9]{64}$/.test(String(reads[0].body.p_credential_hash)), true);
  equal(reads[0].body.p_credential_hash === ownershipCredential, false);
});

Deno.test("only allowlisted status and purchase fields are returned", async () => {
  for (const state of ["pending", "unpaid", "confirmed"]) {
    const details = {
      packageName: "5 Sessions",
      sessionCount: 5,
      supportHours: 5,
      amountCents: 25000,
      currency: "AUD",
    };
    const { handler } = fixture({
      state,
      ...details,
      purchaser_email: "test@example.invalid",
    });
    const response = await handler(request(proof));
    equal(response.status, 200);
    equal(
      await response.json(),
      state === "confirmed" ? { state, ...details } : { state },
    );
  }
});

Deno.test("a matching checkout return strips the URL and supports same-tab refresh", () => {
  const storage = new Map<string, string>();
  const browser = {
    location: { href: "https://example.test/payment-success.html" },
    sessionStorage: {
      getItem: (key: string) => storage.get(key),
      setItem: (key: string, value: string) => storage.set(key, value),
    },
    history: {
      state: null as unknown,
      replaceState(state: unknown, _title: string, path: string) {
        this.state = state;
        browser.location.href = new URL(path, origin).href;
      },
    },
  };
  storePaymentProof(proof, browser.sessionStorage);
  equal(capturePaymentReturn(browser), null);
  browser.location.href += "?session_id=cs_test_Other";
  equal(capturePaymentReturn(browser), null);
  equal(browser.location.href.includes("session_id"), false);
  browser.location.href += `?session_id=${sessionId}`;
  equal(capturePaymentReturn(browser), proof);
  equal(browser.location.href.includes("session_id"), false);
  equal(capturePaymentReturn(browser), proof);
  storage.clear();
  equal(capturePaymentReturn(browser), null);
});

Deno.test("polling handles delayed confirmation and stops within 30 seconds", async () => {
  let elapsed = 0;
  let checks = 0;
  const settings = {
    clock: () => elapsed,
    pause: (delay: number) => {
      elapsed += delay;
      return Promise.resolve();
    },
    onPending: () => {},
  };
  const status = await pollPaymentStatus(
    () => Promise.resolve({ state: ++checks === 3 ? "confirmed" : "pending" }),
    settings,
  );
  equal(status.state, "confirmed");
  equal(elapsed, 3000);
  elapsed = 0;
  equal(
    (await pollPaymentStatus(
      () => Promise.resolve({ state: "pending" }),
      settings,
    )).state,
    "pending",
  );
  equal(elapsed <= 30_000, true);
});

Deno.test("checkout handoff stores ownership before returning the Stripe URL", async () => {
  const identity = newCheckoutIdentity();
  equal(
    identity.clientRequestId === newCheckoutIdentity().clientRequestId,
    false,
  );
  const url = `https://checkout.stripe.com/c/pay/${sessionId}`;
  let stored: unknown;
  const mock = {
    fetch: (_url: string, init: RequestInit) => {
      equal(
        JSON.parse(String(init.body)).ownershipNonce,
        identity.ownershipNonce,
      );
      return Promise.resolve(
        Response.json({ ok: true, checkoutUrl: url, ...proof }),
      );
    },
    sessionStorage: {
      setItem: (_key: string, value: string) => stored = JSON.parse(value),
    },
  };
  const browser = mock as unknown as NonNullable<
    Parameters<typeof createOwnedCheckout>[1]
  >["browser"];
  equal(await createOwnedCheckout(identity, { browser }), url);
  equal(stored, proof);
});

Deno.test("ownership handoff accepts live g/pay links and rejects wrong mode or session", async () => {
  const identity = newCheckoutIdentity();
  const liveSession = "cs_live_Synthetic";
  const liveUrl =
    `https://checkout.stripe.com/g/pay/${liveSession}#synthetic%2Ffragment`;
  let stored = 0;
  let checkoutUrl = liveUrl;
  let responseSession = liveSession;
  const mock = {
    fetch: () =>
      Promise.resolve(Response.json({
        ok: true,
        checkoutUrl,
        sessionId: responseSession,
        ownershipCredential,
      })),
    sessionStorage: { setItem: () => stored++ },
  };
  const browser = mock as unknown as NonNullable<
    Parameters<typeof createOwnedCheckout>[1]
  >["browser"];
  equal(
    await createOwnedCheckout(identity, { mode: "live", browser }),
    liveUrl,
  );
  for (const replacement of ["cs_live_Different", "cs_test_Synthetic"]) {
    responseSession = replacement;
    checkoutUrl = replacement === "cs_live_Different"
      ? liveUrl
      : liveUrl.replace(liveSession, replacement);
    let rejected = false;
    try {
      await createOwnedCheckout(identity, { mode: "live", browser });
    } catch {
      rejected = true;
    }
    equal(rejected, true);
  }
  equal(stored, 1);
});

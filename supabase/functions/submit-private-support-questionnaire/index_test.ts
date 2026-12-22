import {
  createQuestionnaireHandler,
  notifyPrivateSupportQuestionnaire,
} from "./index.ts";

const origin = "https://example.test";
const ownershipCredential = "a".repeat(64);
const questionnaireCredential = "b".repeat(64);
const issue = {
  action: "issue",
  sessionId: "cs_test_Synthetic",
  ownershipCredential,
};
const submit = {
  action: "submit",
  questionnaireCredential,
  consent: true,
  answers: { personalGoals: "  Synthetic goal  " },
};
const expiry = "2030-01-01T00:00:00Z";

function equal(actual: unknown, expected: unknown) {
  if (JSON.stringify(actual) !== JSON.stringify(expected)) {
    throw new Error("Unexpected result");
  }
}

function fixture(
  outcome: unknown,
  limit = true,
  configured = true,
  notification?: typeof fetch,
) {
  const calls: Record<string, unknown>[] = [];
  const handler = createQuestionnaireHandler({
    env: (name) =>
      ({
        ALLOWED_ORIGINS: origin,
        ...(notification ? { RESEND_API_KEY: "synthetic-resend-key" } : {}),
        STRIPE_CHECKOUT_ENVIRONMENT: "test",
        RATE_LIMIT_SALT: "synthetic-salt",
        SUPABASE_URL: "https://database.invalid",
        SUPABASE_SECRET_KEYS: '{"default":"synthetic"}',
        PRIVATE_QUESTIONNAIRE_ISSUANCE_SECRET: configured ? "c".repeat(64) : "",
      } as Record<string, string>)[name],
    fetcher: (input, init) => {
      if (
        notification &&
        (String(input).includes("questionnaire_notification") ||
          String(input) === "https://api.resend.com/emails")
      ) {
        return notification(input, init);
      }
      calls.push(JSON.parse(String(init?.body)));
      return Promise.resolve(
        Response.json(String(input).endsWith("rate_limit") ? limit : outcome),
      );
    },
  });
  return {
    calls,
    post: (body: unknown, from = origin) =>
      handler(
        new Request("https://local.invalid", {
          method: "POST",
          headers: { origin: from, "Content-Type": "application/json" },
          body: JSON.stringify(body),
        }),
      ),
  };
}

Deno.test("issues the same scoped credential for repeated ownership proofs and sends only hashes to the RPC", async () => {
  const { calls, post } = fixture(expiry);
  const first = await post(issue);
  equal(first.status, 200);
  equal(first.headers.get("Cache-Control"), "no-store");
  const data = await first.json();
  equal(data.state, "issued");
  equal(data.expiresAt, expiry);
  equal(await (await post(issue)).json(), data);
  equal(/^[a-f0-9]{64}$/.test(data.questionnaireCredential), true);
  equal(JSON.stringify(calls).includes(ownershipCredential), false);
  equal(JSON.stringify(calls).includes(data.questionnaireCredential), false);
  equal(calls[1].p_livemode, false);
});

Deno.test("normalises answers and returns only completion status for initial and ambiguous retries", async () => {
  const { calls, post } = fixture("completed");
  equal(await (await post(submit)).json(), { state: "completed" });
  equal(
    await (await post({
      ...submit,
      answers: { personalGoals: "Synthetic goal", interests: "" },
    })).json(),
    { state: "completed" },
  );
  equal(calls[1], calls[3]);
  equal(calls[1].p_answers, {
    personalGoals: "Synthetic goal",
    interests: "",
    supportPreferences: "",
  });
  equal(calls[1].p_consent, true);
  equal(JSON.stringify(calls).includes(questionnaireCredential), false);
  equal((await fixture("conflict").post(submit)).status, 409);
  equal((await fixture("unauthorised").post(submit)).status, 404);
});

Deno.test("rejects missing consent, malformed proofs, oversized bodies and unknown or empty answers", async () => {
  const { calls, post } = fixture("completed");
  for (
    const answers of [
      {},
      { interests: " \t " },
      { interests: "x".repeat(2001) },
      { interests: 1 },
      { notes: "unknown" },
      { interests: "\u0000" },
    ]
  ) {
    equal((await post({ ...submit, answers })).status, 400);
  }
  equal((await post({ ...submit, consent: undefined })).status, 400);
  equal((await post({ ...submit, consent: "true" })).status, 400);
  equal(
    (await post({ ...submit, answers: { interests: "x".repeat(42_000) } }))
      .status,
    400,
  );
  equal(
    (await post({ ...submit, questionnaireCredential: "invalid" })).status,
    404,
  );
  equal((await post({ ...issue, sessionId: "cs_live_Synthetic" })).status, 404);
  equal(calls.every((call) => Object.hasOwn(call, "p_rate_key")), true);
});

Deno.test("fails closed for disallowed origins, missing configuration and rate limits", async () => {
  const { calls, post } = fixture(null, false);
  const cors = await post(issue, "https://other.invalid");
  equal(cors.status, 403);
  equal(cors.headers.get("Access-Control-Allow-Origin"), null);
  equal(calls.length, 0);
  equal((await post(issue)).status, 429);
  equal(calls.length, 1);
  equal((await fixture(null, true, false).post(issue)).status, 503);
  equal((await fixture(null).post(issue)).status, 404);
});

const purchaseId = "9f075c1c-bf19-40ca-b9de-9b27187c653e";
const messageId = "532b83c4-8f3b-45b2-b754-718a545a2f79";
function deliveryFixture(
  provider = () => Response.json({ id: messageId }),
  settle = true,
  answers: Record<string, unknown> = {},
) {
  const claim = {
    id: purchaseId,
    attempt: 1,
    templateVersion: 1,
    deadline: "2030-01-01T00:00:00Z",
    purchaserFirstName: "Synthetic <b>",
    purchaserLastName: "Purchaser",
    participantFirstName: "Other <img>\r\n",
    participantLastName: "Participant & Family",
    packageName: "15 Sessions",
    supportHours: 15,
    completedAt: "2026-12-22T17:05:06Z",
    livemode: false,
    answers: "private answer",
    consent: "private consent",
    ownershipCredential: "private credential",
    ...answers,
  };
  let eligible = true;
  let attempt = 0;
  const requests: { key: string | null; body: string }[] = [];
  const results: Record<string, unknown>[] = [];
  const selectors: Record<string, unknown>[] = [];
  const fetcher: typeof fetch = (input, init) => {
    const url = String(input);
    if (url.endsWith("/claim_private_support_questionnaire_notification_v2")) {
      selectors.push(JSON.parse(String(init?.body)));
      if (!eligible) return Promise.resolve(Response.json(null));
      eligible = false;
      return Promise.resolve(Response.json({ ...claim, attempt: ++attempt }));
    }
    if (url.endsWith("/finish_private_support_questionnaire_notification")) {
      results.push(JSON.parse(String(init?.body)));
      return Promise.resolve(Response.json(settle));
    }
    equal(url, "https://api.resend.com/emails");
    requests.push({
      key: new Headers(init?.headers).get("Idempotency-Key"),
      body: String(init?.body),
    });
    return Promise.resolve(provider());
  };
  return {
    fetcher,
    requests,
    results,
    selectors,
    release: () => eligible = true,
    retry: () =>
      notifyPrivateSupportQuestionnaire({
        p_purchase_id: purchaseId,
        p_livemode: false,
      }, {
        env: (key) =>
          ({
            SUPABASE_URL: "https://database.invalid",
            SUPABASE_SECRET_KEYS: '{"default":"synthetic"}',
            RESEND_API_KEY: "synthetic-resend-key",
          } as Record<string, string>)[key],
        fetcher,
      }),
  };
}

Deno.test("concurrent completions claim one styled, escaped and privacy-safe questionnaire email", async () => {
  const delivery = deliveryFixture();
  const { post } = fixture("completed", true, true, delivery.fetcher);
  for (const response of await Promise.all([post(submit), post(submit)])) {
    equal(await response.json(), { state: "completed" });
  }
  equal(delivery.selectors.length, 2);
  equal(delivery.requests.length, 1);
  equal(delivery.results[0].p_provider_id, messageId);
  const { key, body } = delivery.requests[0];
  equal(key, `pure-private-support-questionnaire/${purchaseId}`);
  const message = JSON.parse(body);
  equal(
    message.from,
    "Pure Coaching Website <notifications@pure-coaching.com.au>",
  );
  equal(message.to, ["info@pure-coaching.com.au"]);
  equal(
    message.subject.startsWith("New Private Support Questionnaire – Other"),
    true,
  );
  equal(/[\r\n]/.test(message.subject), false);
  for (
    const expected of [
      "Questionnaire completed",
      "Other &lt;img&gt;",
      "&amp; Family",
      "Synthetic &lt;b&gt;",
      "23/12/2026 03:05:06 AEST",
      purchaseId,
      "Stripe Sandbox purchase",
      "securely stored in the purchase record",
      "#FF5900",
      "#B7DCF6",
      "15 Sessions",
      "Support hours",
    ]
  ) equal(message.html.includes(expected), true);
  equal(message.text.includes(purchaseId), true);
  for (
    const excluded of [
      "private answer",
      "private consent",
      "private credential",
      "Synthetic goal",
    ]
  ) {
    equal(body.includes(excluded), false);
  }
});

Deno.test("ambiguous Resend and settlement failures leave submission complete and preserve the recovery payload", async () => {
  let first = true;
  const delivery = deliveryFixture(() => {
    if (first) {
      first = false;
      throw new Error("Synthetic disconnect after acceptance");
    }
    return Response.json({ id: messageId });
  }, false);
  const { post } = fixture("completed", true, true, delivery.fetcher);
  equal(await (await post(submit)).json(), { state: "completed" });
  equal(delivery.results[0].p_retryable, true);
  equal(await delivery.retry(), "not_claimed");
  delivery.release();
  equal(await delivery.retry(), "unavailable");
  equal(delivery.selectors[2].p_purchase_id, purchaseId);
  equal(delivery.requests[0], delivery.requests[1]);
  equal(delivery.results[1].p_provider_id, messageId);
});

Deno.test("questionnaire provider failures never invalidate completion", async () => {
  for (
    const [status, retryable] of [[503, true], [429, true], [
      403,
      false,
    ]] as const
  ) {
    const delivery = deliveryFixture(() => Response.json(null, { status }));
    const { post } = fixture("completed", true, true, delivery.fetcher);
    equal((await post(submit)).status, 200);
    equal(delivery.results[0].p_retryable, retryable);
    equal(delivery.results[0].p_provider_id, null);
  }
  const delivery = deliveryFixture();
  equal(
    (await fixture("conflict", true, true, delivery.fetcher).post(submit))
      .status,
    409,
  );
  equal(delivery.selectors.length, 0);
});

Deno.test("template 2 places only escaped answers in mobile-friendly vertical blocks and plain text", async () => {
  const goal = "<img src=x> & plan\nSecond line";
  const long = "x".repeat(2000);
  const delivery = deliveryFixture(undefined, true, {
    templateVersion: 2,
    personalGoals: goal,
    interests: "  ",
    supportPreferences: long,
    extraQuestion: "private extra answer",
  });
  const { post } = fixture("completed", true, true, delivery.fetcher);
  equal(await (await post(submit)).json(), { state: "completed" });
  const { body } = delivery.requests[0];
  const message = JSON.parse(body);
  for (
    const part of [
      "<strong",
      "Personal goals</strong>",
      "&lt;img src=x&gt; &amp; plan<br>Second line",
      "Interests and hobbies</strong>",
      "Not provided",
      long,
      "overflow-wrap:anywhere",
    ]
  ) equal(message.html.includes(part), true);
  equal(
    message.html.indexOf("Getting to Know You") <
      message.html.indexOf("Purchase Reference"),
    true,
  );
  equal(message.text.includes(`Personal goals\n${goal}`), true);
  equal(message.text.includes("Interests and hobbies\nNot provided"), true);
  equal(message.text.includes(`Support preferences\n${long}`), true);
  for (
    const excluded of [
      "private answer",
      "private consent",
      "private credential",
      "private extra answer",
    ]
  ) {
    equal(body.includes(excluded), false);
  }
  equal(message.html.includes("<img src=x>"), false);
  delivery.release();
  equal(await delivery.retry(), "sent");
  equal(delivery.requests[0], delivery.requests[1]);
});

Deno.test("template 1 still produces the original questionnaire notification payload", async () => {
  const delivery = deliveryFixture(undefined, true, {
    personalGoals: "Do not use in template 1",
  });
  equal(await delivery.retry(), "sent");
  const digest = new Uint8Array(
    await crypto.subtle.digest(
      "SHA-256",
      new TextEncoder().encode(delivery.requests[0].body),
    ),
  );
  const hex = Array.from(digest, (byte) => byte.toString(16).padStart(2, "0"))
    .join("");
  equal(
    hex,
    "9b31040dfc8f218a4a99c99c73aa266560ff9da9bd2cb304dc3590813dd17370",
  );
});

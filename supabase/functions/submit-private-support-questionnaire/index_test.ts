import { createQuestionnaireHandler } from "./index.ts";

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

function fixture(outcome: unknown, limit = true, configured = true) {
  const calls: Record<string, unknown>[] = [];
  const handler = createQuestionnaireHandler({
    env: (name) =>
      ({
        ALLOWED_ORIGINS: origin,
        STRIPE_CHECKOUT_ENVIRONMENT: "test",
        RATE_LIMIT_SALT: "synthetic-salt",
        SUPABASE_URL: "https://database.invalid",
        SUPABASE_SECRET_KEYS: '{"default":"synthetic"}',
        PRIVATE_QUESTIONNAIRE_ISSUANCE_SECRET: configured ? "c".repeat(64) : "",
      } as Record<string, string>)[name],
    fetcher: (input, init) => {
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

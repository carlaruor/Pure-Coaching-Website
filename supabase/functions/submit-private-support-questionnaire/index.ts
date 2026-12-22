const MAX_REQUEST_BYTES = 40_960;
const TIMEOUT_MS = 7000;
const encoder = new TextEncoder();

const hashPattern = /^[a-f0-9]{64}$/;
const answerFields = [
  "personalGoals",
  "interests",
  "supportPreferences",
] as const;

function toHex(buffer: ArrayBuffer): string {
  return Array.from(
    new Uint8Array(buffer),
    (byte) => byte.toString(16).padStart(2, "0"),
  ).join("");
}

async function digest(value: string): Promise<string> {
  return toHex(await crypto.subtle.digest("SHA-256", encoder.encode(value)));
}

async function questionnaireCredential(
  secret: string,
  mode: string,
  sessionId: string,
  ownership: string,
): Promise<string> {
  const key = await crypto.subtle.importKey(
    "raw",
    encoder.encode(secret),
    { name: "HMAC", hash: "SHA-256" },
    false,
    ["sign"],
  );
  return toHex(
    await crypto.subtle.sign(
      "HMAC",
      key,
      encoder.encode(
        `private-support-questionnaire:v1:${mode}:${sessionId}:${ownership}`,
      ),
    ),
  );
}

function normaliseAnswers(value: unknown): Record<string, string> | null {
  if (!value || typeof value !== "object" || Array.isArray(value)) return null;
  const source = value as Record<string, unknown>;
  if (
    Object.keys(source).some((field) =>
      !answerFields.some((allowed) => allowed === field)
    )
  ) return null;
  const answers: Record<string, string> = {};
  for (const field of answerFields) {
    const raw = Object.hasOwn(source, field) ? source[field] : "";
    if (
      typeof raw !== "string" || raw.length > 2000 || !raw.isWellFormed() ||
      raw.includes("\0")
    ) return null;
    answers[field] = raw.trim();
  }
  return Object.values(answers).some(Boolean) ? answers : null;
}

async function readRequest(request: Request) {
  if (!request.body) throw new Error("Missing body");
  const reader = request.body.getReader();
  const buffer = new Uint8Array(MAX_REQUEST_BYTES);
  let length = 0;
  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) {
        return JSON.parse(
          new TextDecoder("utf-8", { fatal: true }).decode(
            buffer.subarray(0, length),
          ),
        );
      }
      if (length + value.length > buffer.length) {
        await reader.cancel();
        throw new Error("Request too large");
      }
      buffer.set(value, length);
      length += value.length;
    }
  } finally {
    reader.releaseLock();
  }
}

function trustedRateSource(request: Request, hosted: boolean): string {
  const ip = hosted
    ? request.headers.get("cf-connecting-ip")?.trim().toLowerCase()
    : null;
  if (ip && ip.length <= 45) {
    if (
      /^(?:[0-9]{1,3}\.){3}[0-9]{1,3}$/.test(ip) &&
      ip.split(".").every((part) => Number(part) <= 255)
    ) {
      return ip;
    }
    if (/^[0-9a-f:]+$/.test(ip) && ip.includes(":")) {
      try {
        return new URL(`http://[${ip}]/`).hostname;
      } catch {
        // Use the shared fallback for invalid gateway values.
      }
    }
  }
  return "shared";
}

export function createQuestionnaireHandler({
  env = (name: string) => Deno.env.get(name),
  fetcher = fetch,
} = {}) {
  return async (request: Request): Promise<Response> => {
    const headers = new Headers({
      "Cache-Control": "no-store",
      "X-Content-Type-Options": "nosniff",
      Vary: "Origin",
    });
    const reply = (status: number, state: string) =>
      Response.json({ state }, { status, headers });
    const origin = request.headers.get("origin");
    const mode = env("STRIPE_CHECKOUT_ENVIRONMENT");
    const allowed =
      env("ALLOWED_ORIGINS")?.split(",").map((value) => value.trim()) || [];
    if (
      (mode !== "live" && mode !== "test") || !allowed.length ||
      allowed.includes("*")
    ) {
      return reply(503, "unavailable");
    }
    let validOrigin = false;
    try {
      const url = new URL(origin || "");
      validOrigin = url.origin === origin && allowed.includes(origin) &&
        (url.protocol === "https:" ||
          (mode === "test" && url.protocol === "http:" &&
            ["localhost", "127.0.0.1", "[::1]"].includes(url.hostname)));
    } catch {
      // Requests without an allowed browser origin do not receive CORS headers.
    }
    if (!validOrigin || !origin) return reply(403, "unauthorised");
    headers.set("Access-Control-Allow-Origin", origin);
    headers.set("Access-Control-Allow-Methods", "POST, OPTIONS");
    headers.set("Access-Control-Allow-Headers", "content-type");
    if (request.method === "OPTIONS") {
      return new Response(null, { status: 204, headers });
    }
    if (request.method !== "POST") return reply(405, "unauthorised");
    if (
      request.headers.get("content-type")?.split(";")[0]?.trim() !==
        "application/json"
    ) {
      return reply(400, "invalid");
    }

    try {
      const salt = env("RATE_LIMIT_SALT");
      const baseUrl = env("SUPABASE_URL");
      const rawKeys = env("SUPABASE_SECRET_KEYS");
      const signingSecret = env("PRIVATE_QUESTIONNAIRE_ISSUANCE_SECRET");
      if (
        !salt?.trim() || !baseUrl || !rawKeys || !signingSecret ||
        !hashPattern.test(signingSecret)
      ) {
        return reply(503, "unavailable");
      }
      const keys = JSON.parse(rawKeys);
      if (
        !keys || typeof keys !== "object" || Array.isArray(keys) ||
        typeof keys.default !== "string" || !keys.default.trim()
      ) return reply(503, "unavailable");
      const rpc = async (name: string, args: Record<string, unknown>) => {
        const response = await fetcher(
          new URL(`/rest/v1/rpc/${name}`, baseUrl),
          {
            method: "POST",
            headers: {
              apikey: keys.default,
              "Content-Type": "application/json",
            },
            redirect: "error",
            signal: AbortSignal.timeout(TIMEOUT_MS),
            body: JSON.stringify(args),
          },
        );
        if (!response.ok) throw new Error("Questionnaire service unavailable");
        return await response.json();
      };
      const source = trustedRateSource(
        request,
        Boolean(env("SB_REGION") || env("DENO_DEPLOYMENT_ID")),
      );
      const limit = await rpc("enforce_form_submission_rate_limit", {
        p_rate_key: await digest(
          `${salt}:private-support-questionnaire:${mode}:${source}`,
        ),
        p_limit: source === "shared" ? 100 : 30,
        p_window_seconds: 60,
      });
      if (limit === false) {
        headers.set("Retry-After", "60");
        return reply(429, "rate_limited");
      }
      if (limit !== true) return reply(503, "unavailable");

      let body;
      try {
        body = await readRequest(request);
      } catch {
        return reply(400, "invalid");
      }
      if (!body || typeof body !== "object" || Array.isArray(body)) {
        return reply(400, "invalid");
      }
      if (body.action === "issue") {
        if (Object.keys(body).length !== 3) return reply(400, "invalid");
        if (
          typeof body.sessionId !== "string" || body.sessionId.length > 255 ||
          !new RegExp(`^cs_${mode}_[A-Za-z0-9]+$`).test(body.sessionId) ||
          typeof body.ownershipCredential !== "string" ||
          !hashPattern.test(body.ownershipCredential)
        ) {
          return reply(404, "unauthorised");
        }
        const credential = await questionnaireCredential(
          signingSecret,
          mode,
          body.sessionId,
          body.ownershipCredential,
        );
        const expiry = await rpc(
          "issue_private_support_questionnaire_credential",
          {
            p_session_id: body.sessionId,
            p_ownership_hash: await digest(body.ownershipCredential),
            p_credential_hash: await digest(credential),
            p_livemode: mode === "live",
          },
        );
        if (expiry === null) return reply(404, "unauthorised");
        if (
          typeof expiry !== "string" || !Number.isFinite(Date.parse(expiry))
        ) return reply(503, "unavailable");
        return Response.json({
          state: "issued",
          questionnaireCredential: credential,
          expiresAt: expiry,
        }, { headers });
      }
      if (
        body.action !== "submit" || Object.keys(body).length !== 4 ||
        body.consent !== true
      ) {
        return reply(400, "invalid");
      }
      if (
        typeof body.questionnaireCredential !== "string" ||
        !hashPattern.test(body.questionnaireCredential)
      ) {
        return reply(404, "unauthorised");
      }
      const answers = normaliseAnswers(body.answers);
      if (!answers) return reply(400, "invalid");
      const outcome = await rpc("complete_private_support_questionnaire", {
        p_credential_hash: await digest(body.questionnaireCredential),
        p_livemode: mode === "live",
        p_answers: answers,
        p_consent: true,
      });
      if (outcome === "completed") return reply(200, "completed");
      if (outcome === "conflict") return reply(409, "conflict");
      if (outcome === "unauthorised") return reply(404, "unauthorised");
      if (outcome === "invalid") return reply(400, "invalid");
      return reply(503, "unavailable");
    } catch {
      return reply(503, "unavailable");
    }
  };
}

export default { fetch: createQuestionnaireHandler() };

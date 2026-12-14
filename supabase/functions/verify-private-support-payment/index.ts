const MAX_REQUEST_BYTES = 1024;
const TIMEOUT_MS = 7000;
const encoder = new TextEncoder();

async function digest(value: string): Promise<string> {
  const bytes = new Uint8Array(
    await crypto.subtle.digest("SHA-256", encoder.encode(value)),
  );
  return Array.from(bytes, (byte) => byte.toString(16).padStart(2, "0")).join(
    "",
  );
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

export function createVerificationHandler({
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
      return reply(404, "unauthorised");
    }

    try {
      const salt = env("RATE_LIMIT_SALT");
      const baseUrl = env("SUPABASE_URL");
      const rawKeys = env("SUPABASE_SECRET_KEYS");
      if (!salt || !baseUrl || !rawKeys) return reply(503, "unavailable");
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
        if (!response.ok) throw new Error("Verification service unavailable");
        return await response.json();
      };
      const source = trustedRateSource(
        request,
        Boolean(env("SB_REGION") || env("DENO_DEPLOYMENT_ID")),
      );
      const limit = await rpc("enforce_form_submission_rate_limit", {
        p_rate_key: await digest(
          `${salt}:private-support-payment:${mode}:${source}`,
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
        return reply(404, "unauthorised");
      }
      if (
        typeof body?.sessionId !== "string" || body.sessionId.length > 255 ||
        !new RegExp(`^cs_${mode}_[A-Za-z0-9]+$`).test(body.sessionId) ||
        typeof body.ownershipCredential !== "string" ||
        !/^[a-f0-9]{64}$/.test(body.ownershipCredential)
      ) {
        return reply(404, "unauthorised");
      }
      const status = await rpc("read_private_support_payment_confirmation", {
        p_session_id: body.sessionId,
        p_credential_hash: await digest(body.ownershipCredential),
        p_livemode: mode === "live",
      });
      if (status === null) return reply(404, "unauthorised");
      if (status?.state === "pending" || status?.state === "unpaid") {
        return reply(200, status.state);
      }
      if (
        status?.state !== "confirmed" ||
        typeof status.packageName !== "string" ||
        ![5, 10, 15].includes(status.sessionCount) ||
        status.supportHours !== status.sessionCount ||
        status.amountCents !== status.sessionCount * 5000 ||
        status.currency !== "AUD"
      ) {
        return reply(503, "unavailable");
      }
      return Response.json({
        state: "confirmed",
        packageName: status.packageName,
        sessionCount: status.sessionCount,
        supportHours: status.supportHours,
        amountCents: status.amountCents,
        currency: status.currency,
      }, { headers });
    } catch {
      return reply(503, "unavailable");
    }
  };
}

export default { fetch: createVerificationHandler() };

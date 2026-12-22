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

function parseSupabaseSecretKeys(raw: string): string {
  const keys = JSON.parse(raw);
  if (
    !keys || typeof keys !== "object" || Array.isArray(keys) ||
    typeof keys.default !== "string" || !keys.default.trim()
  ) {
    throw new Error("Supabase configuration unavailable");
  }
  return keys.default;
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

const NOTIFICATION_FROM =
  "Pure Coaching Website <notifications@pure-coaching.com.au>";
const NOTIFICATION_TO = "info@pure-coaching.com.au";
const NOTIFICATION_TIMEOUT_MS = 10_000;
const referenceFormat = /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/;
const brisbaneDateTime = new Intl.DateTimeFormat("en-AU", {
  timeZone: "Australia/Brisbane",
  year: "numeric",
  month: "2-digit",
  day: "2-digit",
  hour: "2-digit",
  minute: "2-digit",
  second: "2-digit",
  hourCycle: "h23",
});

type QuestionnaireNotification = {
  id: string;
  attempt: number;
  deadline: string;
  templateVersion: number;
  personalGoals?: string | null;
  interests?: string | null;
  supportPreferences?: string | null;
  purchaserFirstName: string;
  purchaserLastName: string;
  participantFirstName: string | null;
  participantLastName: string | null;
  packageName: string;
  supportHours: number;
  completedAt: string;
  livemode: boolean;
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

function formatBrisbaneTimestamp(value: string): string {
  const parts = Object.fromEntries(
    brisbaneDateTime.formatToParts(new Date(value)).map((
      { type, value },
    ) => [type, value]),
  );
  return `${parts.day}/${parts.month}/${parts.year} ${parts.hour}:${parts.minute}:${parts.second} AEST`;
}

function questionnaireEmail(purchase: QuestionnaireNotification) {
  const participant =
    purchase.participantFirstName && purchase.participantLastName
      ? `${purchase.participantFirstName} ${purchase.participantLastName}`
      : "Participant details not provided";
  const subject = `New Private Support Questionnaire – ${
    participant.replaceAll("\r", " ").replaceAll("\n", " ")
  }`;
  const heading = "Questionnaire completed";
  const introduction =
    "The Private Support questionnaire for this purchase has been completed.";
  const notice = "The responses are securely stored in the purchase record.";
  const sandbox = purchase.livemode ? "" : "Stripe Sandbox purchase";
  const sections: { title: string; rows: string[][]; stacked?: boolean }[] = [
    {
      title: "Participant and purchaser",
      rows: [
        ["Participant full name", participant],
        [
          "Purchaser full name",
          `${purchase.purchaserFirstName} ${purchase.purchaserLastName}`,
        ],
      ],
    },
    {
      title: "Purchase Details",
      rows: [
        ["Package name", purchase.packageName],
        ["Support hours", String(purchase.supportHours)],
      ],
    },
    {
      title: "Questionnaire",
      rows: [
        ["Status", "Completed"],
        [
          "Completed at",
          formatBrisbaneTimestamp(purchase.completedAt),
        ],
      ],
    },
    { title: "Purchase Reference", rows: [["Purchase UUID", purchase.id]] },
  ];
  if (purchase.templateVersion === 2) {
    sections.splice(sections.length - 1, 0, {
      title: "Getting to Know You",
      stacked: true,
      rows: [
        [
          "Personal goals",
          purchase.personalGoals?.trim()
            ? purchase.personalGoals
            : "Not provided",
        ],
        [
          "Interests and hobbies",
          purchase.interests?.trim() ? purchase.interests : "Not provided",
        ],
        [
          "Support preferences",
          purchase.supportPreferences?.trim()
            ? purchase.supportPreferences
            : "Not provided",
        ],
      ],
    });
  }
  const tables = sections.map(({ title, rows, stacked }) =>
    stacked
      ? `<h2 style="color:#1D252D;font-size:18px">${title}</h2><table role="presentation" width="100%" style="width:100%;table-layout:fixed;border-collapse:collapse;background:#f8fbfd;border:1px solid #B7DCF6">${
        rows.map(([label, value]) =>
          `<tr><td style="padding:10px 12px;border-bottom:1px solid #e7edf1;color:#020A0A;font-size:14px;overflow-wrap:anywhere;word-break:break-word"><strong style="color:#1D252D">${label}</strong><div style="margin-top:6px;white-space:pre-wrap">${
            escapeHtml(value).replace(/\r\n?|\n/g, "<br>")
          }</div></td></tr>`
        ).join("")
      }</table>`
      : `<h2 style="color:#1D252D;font-size:18px">${title}</h2><table style="width:100%;border-collapse:collapse;background:#f8fbfd;border:1px solid #B7DCF6">${
        rows.map(([label, value]) =>
          `<tr><th scope="row" style="padding:10px 12px;text-align:left;border-bottom:1px solid #e7edf1;color:#1D252D;width:34%;font-size:14px">${label}</th><td style="padding:10px 12px;border-bottom:1px solid #e7edf1;color:#020A0A;font-size:14px;white-space:pre-wrap">${
            escapeHtml(value)
          }</td></tr>`
        ).join("")
      }</table>`
  ).join("");
  const html =
    `<!doctype html><html><body style="margin:0;background:#f4f7f9;font-family:Arial,sans-serif;color:#020A0A"><div style="max-width:680px;margin:0 auto;padding:28px 16px"><div style="height:8px;background:#FF5900;border-radius:12px 12px 0 0"></div><div style="background:#fff;padding:28px;border-radius:0 0 12px 12px"><p style="margin:0 0 8px;color:#FF5900;font-size:12px;font-weight:700;letter-spacing:.12em;text-transform:uppercase">Pure Coaching website</p><h1 style="color:#1D252D;font-size:26px">${heading}</h1>${
      sandbox ? `<p>${sandbox}</p>` : ""
    }<p style="color:#42515c">${introduction}</p>${tables}<p style="margin:22px 0 0;color:#5d6971;font-size:12px">${notice}</p></div></div></body></html>`;
  const text = [
    heading,
    sandbox,
    introduction,
    ...sections.map(({ title, rows, stacked }) =>
      stacked
        ? [title, ...rows.map(([label, value]) => `${label}\n${value}`)].join(
          "\n\n",
        )
        : [title, ...rows.map(([label, value]) => `${label}: ${value}`)].join(
          "\n",
        )
    ),
    notice,
  ].filter(Boolean).join("\n\n");
  return {
    from: NOTIFICATION_FROM,
    to: [NOTIFICATION_TO],
    subject,
    html,
    text,
  };
}

export async function notifyPrivateSupportQuestionnaire(
  selector:
    | { p_credential_hash: string; p_livemode: boolean }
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

    const purchase: QuestionnaireNotification | null = await rpc(
      "claim_private_support_questionnaire_notification_v2",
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
          "Idempotency-Key":
            `pure-private-support-questionnaire/${purchase.id}`,
        },
        body: JSON.stringify(questionnaireEmail(purchase)),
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
    const finished = await rpc(
      "finish_private_support_questionnaire_notification",
      {
        p_purchase_id: purchase.id,
        p_attempt: purchase.attempt,
        p_provider_id: providerId,
        p_retryable: retryable,
      },
    );
    if (finished !== true) return "unavailable";
    return providerId ? "sent" : retryable ? "retryable_failure" : "failed";
  } catch {
    // The questionnaire transaction has already committed. Leave the durable claim recoverable.
    return "unavailable";
  }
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
      const apikey = parseSupabaseSecretKeys(rawKeys);
      const rpc = async (name: string, args: Record<string, unknown>) => {
        const response = await fetcher(
          new URL(`/rest/v1/rpc/${name}`, baseUrl),
          {
            method: "POST",
            headers: {
              apikey,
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
      const credentialHash = await digest(body.questionnaireCredential);
      const outcome = await rpc("complete_private_support_questionnaire", {
        p_credential_hash: credentialHash,
        p_livemode: mode === "live",
        p_answers: answers,
        p_consent: true,
      });
      if (outcome === "completed") {
        await notifyPrivateSupportQuestionnaire({
          p_credential_hash: credentialHash,
          p_livemode: mode === "live",
        }, { env, fetcher });
        return reply(200, "completed");
      }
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

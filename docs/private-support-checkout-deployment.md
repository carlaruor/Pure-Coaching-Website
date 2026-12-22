# Private Support Stripe Checkout preparation

## Status and scope

The `create-checkout-session` Edge Function prepares a Stripe-hosted, one-time Checkout Session for the existing Private Support booking fields. The public booking form uses the shared checkout helper and ships with payment disabled. This implementation does not verify payments, create `private_support_purchases`, send notifications, submit questionnaires or fulfil sessions.

Do not enable real customer checkout until a separately reviewed Stripe webhook verifies signed events and atomically creates the purchase record. A success-page redirect is not proof of payment.

## Server-controlled catalogue

| Package key | Sessions | Trusted amount | Required Stripe secret |
| --- | ---: | ---: | --- |
| `5-sessions` | 5 | AUD 250.00 | `STRIPE_PRICE_5_SESSIONS` |
| `10-sessions` | 10 | AUD 500.00 | `STRIPE_PRICE_10_SESSIONS` |
| `15-sessions` | 15 | AUD 750.00 | `STRIPE_PRICE_15_SESSIONS` |

The function retrieves the configured Price from Stripe and verifies that it is active, one-time, Australian dollars, has the expected integer amount and belongs to the configured test/live environment. Browser-supplied labels, prices and Price IDs are not used.

## Request contract

A checkout client sends JSON matching this shape. Generate an independent random 32-byte lowercase hex `ownershipNonce` with each new request and preserve it along with the UUID on retries. It is required in live mode. Existing restricted Sandbox clients can omit it.

```json
{
  "clientRequestId": "client-generated-random-uuid-v4",
  "ownershipNonce": "client-generated-random-64-character-lowercase-hex",
  "packageKey": "5-sessions",
  "purchaserIsParticipant": true,
  "purchaser": {
    "firstName": "Synthetic",
    "lastName": "Customer",
    "email": "synthetic@example.invalid",
    "phone": "0400 000 000"
  },
  "booking": {
    "days": ["Mon", "Wed"],
    "time": "I'm flexible",
    "notes": "Synthetic scheduling note"
  },
  "turnstileToken": "single-use-token-for-action-private_checkout"
}
```

The body is limited to 16 KiB. The function validates and canonicalises every field before storing a draft or calling Stripe. The only Stripe metadata is an opaque server-generated checkout reference; purchaser details, availability, notes, health information and disability information must never be copied into Stripe metadata.

Every request must include the boolean `purchaserIsParticipant`. For a
self-purchase, omit participant names and the server derives them from the
validated purchaser. For another participant, send `participantFirstName`
and `participantLastName` at the top level. Both names are trimmed and
validated using the same rules as purchaser names. Use a new request ID and
ownership nonce when changing participant details. The temporary Sandbox
tester supports both choices.

## Required migration

Review and manually apply, in order:

1. `supabase/migrations/20261124000000_private_support_purchases.sql`
2. `supabase/migrations/20261127000000_private_support_checkout_drafts.sql`
3. `supabase/migrations/20261127010000_harden_private_support_checkout_drafts.sql`

The second migration creates `private.private_support_checkout_drafts`, enables RLS, revokes `public`, `anon` and `authenticated` access, and grants access only to `service_role`. The public-schema RPC wrappers exist only because the private schema is not exposed through PostgREST; execution is revoked from browser roles.

The historical draft hardening migration stores immutable Stripe request
inputs and the original session expiry. The [webhook migration and deployment
runbook](private-support-stripe-webhook-deployment.md) describes the required
v3 claim RPC, the compatible checkout function deployment order and current
cleanup policy.

## Participant identity rollout

1. Confirm `20261214000000_private_support_purchase_participant_identity.sql`
   is applied. With checkout disabled, apply
   `20261218000000_propagate_private_support_participant_identity.sql`.
   Existing Stripe sessions can continue reconciling during rollout. The
   migration retains the v3 claim RPC for the previously deployed function
   and grants the new v4 RPC to `service_role` only.
2. After the migration is available to PostgREST, deploy the updated
   `create-checkout-session` function through its existing CLI bundling path.
   The updated function calls v4. The webhook uses the existing
   reconciliation RPC signature and does not need redeployment for this change.
3. Update controlled checkout clients to send the explicit participant flag
   before issuing new requests. An upgraded client can retry a legacy request
   with its original request ID, nonce (if used) and booking data. Its supplied
   identity is validated, but that draft and any resulting purchase retain
   unknown participant identity. Existing records are not backfilled.
   Keep public checkout disabled until its booking UI supports the contract.

## Payment confirmation handoff

`private-payment-session.js` exports `newCheckoutIdentity()` and
`createOwnedCheckout(payload, { testerToken })`. A controlled same-origin
checkout client should generate the identity once, supply the current
Turnstile token and synthetic booking, and navigate the same tab to the
returned URL with `location.assign(url)`. Generate a new identity only for a
new checkout. The helper stores only the Stripe Session ID and ownership
credential in tab-scoped session storage before returning the redirect URL.
Keep checkout initiation and the success page on the same origin and in the
same tab. The temporary localhost tester remains the controlled Sandbox flow.

The checkout response includes `sessionId` and `ownershipCredential`.
Checkout derives the same signed credential on a retry of the same request.
Supabase stores only its SHA-256 hash, attached to the draft and its bound
Stripe session, with a 48-hour expiry from first issuance. This expiry does
not restart on retries. Keep the server signing secret stable while old
checkout attempts may be retried. A rotation prevents reissuing an
outstanding credential from checkout, but already stored credentials remain
valid until their own expiry.

For a new environment, apply the checkout draft migrations, payment
reconciliation migration, purchase notification migration and then
`20261213010000_private_support_payment_confirmation.sql`. Also apply the
existing form rate-limit migration before deploying the verification
function. For an environment with reconciliation and notifications already
installed, only the new payment confirmation migration is required. Review
`supabase migration list --linked` and `supabase db push --linked --dry-run`
before applying any pending migrations.

1. Configure `PRIVATE_CHECKOUT_OWNERSHIP_SECRET` as 32 cryptographically random
   bytes encoded as 64 lowercase hex characters in the server environment.
   Reuse `ALLOWED_ORIGINS`, `STRIPE_CHECKOUT_ENVIRONMENT` and `RATE_LIMIT_SALT`.
   Supabase supplies `SUPABASE_URL` and `SUPABASE_SECRET_KEYS`. The verifier
   does not need a Stripe API key. Keep `PRIVATE_CHECKOUT_ENABLED=false`
   throughout deployment.
2. For `verify-private-support-payment`, use **Edge Functions → Deploy a new
   function → Via Editor** in the Supabase Dashboard and name the function
   exactly `verify-private-support-payment`. Paste only
   [its self-contained index.ts](../supabase/functions/verify-private-support-payment/index.ts)
   and disable gateway JWT verification in **Details**. The endpoint
   authenticates the checkout ownership credential itself.
3. Deploy the matching `create-checkout-session` revision after the migration
   is present. This function retains its existing CLI bundling path.
   Use the production or approved Sandbox origin’s
   `/payment-success.html?session_id={CHECKOUT_SESSION_ID}` as its success
   URL. Existing Stripe sessions retain the redirect configured when created.
   Keep public checkout disabled.
4. In an explicitly authorised controlled Sandbox check, use the same-tab
   checkout helper. Verify pending-to-confirmed status after the webhook
   commits, refresh with the clean address bar, and confirm that a fresh tab
   or an incorrect proof cannot read the purchase. Confirm that the
   questionnaire button remains disabled.

The verifier uses strict origin checks, separate rate buckets keyed by
environment and trusted gateway IP (or a bounded shared fallback), and
returns no purchaser details. Payment state comes from the persisted purchase
or a verified terminal draft. A local expiry or missing terminal event leaves
the status pending. A proof expired after 48 hours, another device, or lost tab
storage requires support assistance. No customer-facing recovery link is
introduced here. A cancelled/refunded persisted state does not display a
successful payment.

## Public booking configuration

The public booking form reads the public Turnstile site key from
`form-submission-config.js`. It uses the `private_checkout` action and
shares the checkout endpoint and payment proof storage with
`private-payment-session.js`. Keep `privateSupportCheckoutEnabled=false`
in the website config and `PRIVATE_CHECKOUT_ENABLED=false` in the server
environment for this release. The booking form checks HTTPS and accepts
only live Checkout URLs. The existing temporary localhost tester is the
Sandbox entry point and supplies the tester credential separately.

The browser keeps booking details and retry identity in page memory.
An unchanged retry reuses the request UUID and ownership nonce, with a new
Turnstile token. A network or otherwise uncertain outcome blocks edited
retries in that page. Once Checkout is prepared, the browser saves only
its Session ID and ownership credential in the shared tab-scoped key.
The booking form blocks a new purchase while the current checkout is unresolved.
Open its payment status in the same tab. After the server confirms a paid or
terminal unpaid result, use **Start Another Purchase** in the booking form.
The next request gets a new UUID and nonce. The old proof remains scoped to its
Stripe session so Back and refresh can still verify that payment, and each
questionnaire credential or completion marker stays bound to its own purchase.
Closing or refreshing the page before proof was
saved can lose the retry identity. If an earlier payment may have succeeded,
check its status with support before starting over.

## Required Edge Function configuration

Configure secrets in the intended Supabase project without writing values to the repository:

- `ALLOWED_ORIGINS`: exact comma-separated website origins, never `*`.
- `TURNSTILE_SECRET_KEY`: existing private Turnstile secret.
- `RATE_LIMIT_SALT`: existing random server-side salt.
- `SUPABASE_SECRET_KEYS`: Supabase-injected secret-key JSON used by the existing function pattern.
- `PRIVATE_CHECKOUT_OWNERSHIP_SECRET`: server-only 64 lowercase hex characters.
- `PRIVATE_CHECKOUT_ENABLED`: keep `false` until sandbox review is complete.
- `STRIPE_CHECKOUT_ENVIRONMENT`: `test` for sandbox review; later `live` only after webhook approval.
- `PRIVATE_CHECKOUT_TESTER_TOKEN`: at least 32 random bytes, stored only as an Edge Function secret and supplied out-of-band to authorised sandbox testers. Never place it in frontend code.
- `STRIPE_SECRET_KEY`: matching `sk_test_...` or `sk_live_...` server secret.
- `STRIPE_PRICE_5_SESSIONS`, `STRIPE_PRICE_10_SESSIONS`, `STRIPE_PRICE_15_SESSIONS`: matching one-time Stripe Price IDs.
- `PRIVATE_CHECKOUT_SUCCESS_URL`: trusted HTTPS URL containing the literal `{CHECKOUT_SESSION_ID}` placeholder.
- `PRIVATE_CHECKOUT_CANCEL_URL`: trusted HTTPS cancellation URL.

The success and cancellation URL origins must also appear in `ALLOWED_ORIGINS`. Local HTTP URLs are accepted only for `localhost`, `127.0.0.1` or `::1` while the environment is `test`.

Checkout rate limiting is always active and does not use the general form `RATE_LIMIT_ENABLED` switch. The email limit is always applied. The IP limit is applied only when the hosted Supabase environment provides a valid `cf-connecting-ip`; a missing header does not place every visitor into a shared global bucket. Supabase documents this header as platform-populated. Confirm its presence in `function_edge_logs` during the controlled deployment test without logging the address in application logs.

In test mode, the function also requires the server-only tester token in the `X-Private-Checkout-Token` request header. CORS and Turnstile remain required but are not treated as tester authorisation. The public website must never contain this token, and the public payment button remains disabled.

## Safe sandbox deployment procedure

This branch does not deploy the function or enable checkout. After review and explicit approval:

1. Create three one-time Stripe **test-mode** Prices in AUD for exactly 25000, 50000 and 75000 cents.
2. Apply the checkout, reconciliation and payment confirmation migrations in the order documented above for the intended Supabase project.
3. Confirm the draft table is in the non-exposed `private` schema and browser roles cannot execute any checkout-draft RPC.
4. Configure only test-mode Stripe secrets, a high-entropy tester token, trusted staging URLs and `PRIVATE_CHECKOUT_ENABLED=false`.
5. Deploy with `supabase functions deploy create-checkout-session --no-verify-jwt`. JWT verification is disabled because the public endpoint uses strict origin checks, Turnstile, rate limits and server-side validation.
6. Configure the Turnstile widget for the action `private_checkout` in a non-public test harness. Send the tester token from a controlled test client, never from committed or browser-delivered code.
7. Change `PRIVATE_CHECKOUT_ENABLED=true` only for a controlled synthetic sandbox test, then return it to `false`.
8. Verify duplicate requests return the same unexpired Checkout URL and concurrent requests do not create multiple Sessions. Simulate an ambiguous provider timeout and confirm the retry reuses the identical body, `expires_at` and idempotency key.
9. For a checkout-only environment, confirm that a Checkout Session alone creates no purchase. After installing the webhook migration, cleanup retains unresolved drafts until reconciliation or privileged review. Follow the [Stripe Sandbox webhook runbook](private-support-stripe-webhook-deployment.md) to verify payment confirmation.

Keep the public booking flag disabled throughout the controlled Sandbox procedure.

## Security and launch blockers

- A signed Stripe webhook and replay-safe payment verification are mandatory before real payments or purchase fulfilment.
- The success page requires a matching ownership proof and a paid purchase persisted by the webhook.
- Stripe test and live keys, Prices and redirect URLs must remain isolated. The function rejects a key or Price whose mode does not match `STRIPE_CHECKOUT_ENVIRONMENT`.
- Trusted proxy behaviour for `cf-connecting-ip` should be confirmed in the deployed Supabase environment. If unavailable, the email limit still applies and no shared fallback IP bucket is created.
- Turnstile hostname/action validation requires the future widget to issue tokens for `private_checkout`.
- Stripe receives the purchaser email to prefill Checkout. Overseas processing and the final privacy wording require business approval before launch.
- The package catalogue, GST/tax treatment, cancellation/refund terms and advertised amounts require business approval.
- Temporary-draft cleanup must be scheduled and monitored. Operational access to private booking drafts should be limited and audited. Delayed payment events must be reconciled before the 30-day deadline.
- Stripe API v1 caches the first result for an idempotency key, including some `500` responses. Identical retries prevent duplicates but might not recover a cached provider error. After the bounded retry count, an authorised operator must reconcile the opaque reference in Stripe before permitting a new checkout; the future webhook should automate this recovery path.
- `STRIPE_API_VERSION` is pinned to `2026-11-18.endive`, the current Stripe API version verified during this review. The future webhook endpoint should use a compatible pinned version, and the pin must be reviewed before production deployment.
- Supabase currently injects `SUPABASE_SECRET_KEYS` as a JSON dictionary and the function correctly reads its `default` value. Do not create a custom secret with a `SUPABASE_` prefix; that namespace is platform-reserved.

## Optional questionnaire backend

With public checkout disabled, apply
`20261222000000_private_support_questionnaire_submission.sql` after
`20261213010000_private_support_payment_confirmation.sql` and the preceding
migrations in the project's migration history. Check the migration dry run
and wait for PostgREST to expose the two service-role-only RPCs before deploying.

1. Set `PRIVATE_QUESTIONNAIRE_ISSUANCE_SECRET` to a separate, randomly generated
   32-byte secret encoded as 64 lowercase hex characters. Reuse the project's
   `ALLOWED_ORIGINS`, `STRIPE_CHECKOUT_ENVIRONMENT`, and `RATE_LIMIT_SALT`.
   Supabase supplies `SUPABASE_URL` and `SUPABASE_SECRET_KEYS`. Keep the
   secret stable during existing issuance windows. Rotating it prevents
   reissuing prior credentials, while previously issued credentials can
   still be used until expiry.
2. In the target Supabase Dashboard, use **Edge Functions → Deploy a new
   function → Via Editor** and name it `submit-private-support-questionnaire`.
   Paste its standalone `index.ts` and turn off gateway JWT verification in
   the function's details. The endpoint verifies payment ownership and
   questionnaire credentials itself. This deployment leaves the questionnaire
   entry point and payment confirmation button disabled.
3. In a controlled Sandbox check, use an existing verified synthetic paid
   purchase with an unexpired ownership credential. Send JSON POST requests
   from an allowlisted origin. Keep credentials out of URLs, logs and shell
   history. Test expiry, changed-answer retries and duplicate completion.

Issue with `{action: "issue", sessionId, ownershipCredential}`. The response
contains the questionnaire credential and its fixed expiry. One credential
can be issued per purchase. Its lifetime is capped at 24 hours and at the
remaining payment ownership lifetime. Repeating a valid issuance returns
the same credential and expiry. An expired credential cannot be renewed
through this endpoint.

Submit with `{action: "submit", questionnaireCredential, consent: true, answers}`.
The answer object accepts only `personalGoals`, `interests`, and
`supportPreferences`. The endpoint trims answers, requires at least one
non-blank answer and enforces the 2,000-character field limit. The purchase
records consent wording version `2026-12-22.v1`, corresponding to “I confirm
that I am authorised to provide this information and have read the Privacy
Policy.” The database sets the consent timestamp and saves the answers
when it consumes the credential.

A first successful submission and an identical normalised retry return
`200 {"state":"completed"}` while the credential is valid. A changed payload
after completion returns a conflict. Unknown, expired or ineligible
credentials share the same unauthorised response, and responses contain
no saved answers. If the connection drops, retry the same answers with
the original credential before expiry. Once expired, an ambiguous outcome
requires a privileged support check. Cross-device recovery is outside this flow.

### Questionnaire completion notification

Apply `20261222010000_private_support_questionnaire_notification.sql` after
`20261222000000_private_support_questionnaire_submission.sql`. The migration
adds independent `questionnaire_email_*` fields and queues the notification
in the same transaction that completes the questionnaire. Existing completed
questionnaires keep a NULL queue timestamp. Then apply
`20261222020000_private_support_questionnaire_notification_answers.sql`.
The new claim RPC pins template 2 on the first attempt and returns only
the three answer fields. Earlier attempts keep their pinned template and
original Resend key. During rollout, the older sender can claim template 1
and cannot retrieve answers or claim template 2.

After PostgREST exposes the versioned claim RPC, deploy the updated
`submit-private-support-questionnaire` using the Dashboard instructions
above. Reuse the existing `RESEND_API_KEY` authorised for
`notifications@pure-coaching.com.au`. The recipient is
`info@pure-coaching.com.au`. No additional secret is needed. In a controlled
Sandbox check, confirm the message contains the purchase UUID and completion
time in Brisbane, and compare the UUID with the purchase notification. For
a newly claimed template 2 notification, use synthetic answers to check
line breaks, empty answers and the layout in the receiving mail client.

The questionnaire sender pins its own template version and uses
`pure-private-support-questionnaire/<purchase-uuid>` for Resend idempotency.
Delivery permits three attempts, with a two-minute lease and a 23-hour
window from questionnaire completion. Keep the Resend account and persisted
email fields stable during retries. A payload conflict ends automatic
retry eligibility. Successful questionnaire submission remains complete
when Resend fails.

For one eligible notification, inspect its `questionnaire_email_*` tracking
fields from a privileged console and wait for the lease to expire. Load
`SUPABASE_URL`, `SUPABASE_SECRET_KEYS` and `RESEND_API_KEY` from approved
secret storage in a trusted operator environment. Set
`SUPABASE_PROJECT_HOST` to the project hostname and `PURCHASE_UUID` to
the purchase ID. Use `test` or `live` to match the original purchase.

```sh
deno run --allow-env=SUPABASE_URL,SUPABASE_SECRET_KEYS,RESEND_API_KEY \
  --allow-net="$SUPABASE_PROJECT_HOST,api.resend.com" \
  supabase/scripts/retry-private-support-questionnaire-notification.ts "$PURCHASE_UUID" test
```

The script prints a status only. It can recover a notification within its
retry window even after the questionnaire credential expires. Check Resend's
request and delivery records for ambiguous outcomes. Beyond the window or
attempt limit, investigate manually and keep the original queue timestamp,
attempt counter and provider key. There is no scheduled retry worker.


#### Privacy implications of emailing answers

Free-text questionnaire answers may contain sensitive participant information.
Template 2 sends the three answers to Resend and creates a copy in the internal
mailbox. Mailbox access, forwarding, archives and backups can expose or retain
that copy independently of the purchase record. Keep access limited to staff
who need it and cover both the mailbox and provider records in retention,
deletion and incident-response procedures. The application excludes consent
metadata, credentials and extra questionnaire fields from the claim and email.
Use synthetic answers for Sandbox checks and avoid copying mail content into
diagnostics or support tickets.

Resend states that it stores message content and delivery logs in the United
States, with retention that depends on the plan. Confirm the account's actual
retention and access settings and review the existing privacy arrangements for
this processing before using real participant responses. [Resend data storage
and retention](https://resend.com/security/gdpr)

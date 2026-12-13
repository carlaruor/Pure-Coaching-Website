# Private Support Stripe Sandbox webhook deployment

Keep `PRIVATE_CHECKOUT_ENABLED=false` throughout this rollout and let any in-flight
checkout creation requests finish before applying the migration. Use the intended
Supabase Sandbox or staging project and the same Stripe Sandbox that owns its
configured prices and Checkout Sessions.

## Apply the database migration

From the reviewed feature branch, authenticate the Supabase CLI and link the
intended Sandbox or staging project. Review the migration history and dry run.

```sh
supabase login
supabase link --project-ref "$SANDBOX_SUPABASE_PROJECT_REF"
supabase migration list --linked
supabase db push --linked --dry-run
```

The payment-related migrations must be present in this order.

1. `20261124000000_private_support_purchases.sql`
2. `20261127000000_private_support_checkout_drafts.sql`
3. `20261127010000_harden_private_support_checkout_drafts.sql`
4. `20261203000000_reconcile_private_support_stripe_payments.sql`

If the first three are already applied, only the fourth migration should be
pending. On a fresh project, review all pending baseline migrations. Apply
the reviewed set with `supabase db push --linked`. This migration retires the
v2 claim RPC. Deploy the matching `create-checkout-session` revision, which
uses v3 to persist mode before contacting Stripe, before any future controlled
checkout testing. An older checkout function cannot claim drafts against the
new schema. Keep checkout disabled if reverting the function alone.

## Configure Stripe and deploy the receiver

1. Open **Workbench → Webhooks** within the Stripe Sandbox. Add an event
   destination for **Your account** that sends **snapshot** events to
   `https://<sandbox-supabase-project-ref>.supabase.co/functions/v1/stripe-webhook`.
   Choose API version `2026-11-18.endive`. Subscribe to exactly these events.
   - `checkout.session.completed`
   - `checkout.session.async_payment_succeeded`
   - `checkout.session.async_payment_failed`
   - `checkout.session.expired`

   [Stripe webhook configuration](https://docs.stripe.com/webhooks)

2. Reveal the destination's signing secret and set `STRIPE_WEBHOOK_SECRET` to
   that `whsec_…` value. Confirm that `STRIPE_SECRET_KEY` is the same Sandbox's
   `sk_test_…` key and `STRIPE_CHECKOUT_ENVIRONMENT=test`. These two settings
   are shared with Checkout Session creation. Supabase supplies `SUPABASE_URL`
   and `SUPABASE_SECRET_KEYS`. The function uses the latter's `default`
   service-role secret. Set the Stripe values in the Supabase dashboard or
   use a protected env file outside the repo. Keep existing checkout secrets
   and the disabled flag as configured.

   ```sh
   supabase secrets set --project-ref "$SANDBOX_SUPABASE_PROJECT_REF" \
     --env-file "$STRIPE_WEBHOOK_ENV_FILE"
   ```

   [Supabase Edge Function secrets](https://supabase.com/docs/guides/functions/secrets)

3. Deploy the receiver once the reconciliation migration and matching checkout
   function are in place. For an existing environment with both prerequisites,
   deploy only `stripe-webhook`.

   **Dashboard.** In the target project, go to **Edge Functions → Deploy a new
   function → Via Editor**, or open the existing `stripe-webhook` function for
   editing. Name it `stripe-webhook` and paste the contents of
   [the webhook entrypoint](../supabase/functions/stripe-webhook/index.ts) into
   the editor's `index.ts`. The entrypoint is self-contained. Deploy the
   function and turn off JWT verification on its **Details** tab before
   sending Stripe deliveries.

   [Dashboard deployment](https://supabase.com/docs/guides/functions/quickstart-dashboard) · [JWT verification setting](https://supabase.com/kb/troubleshooting/edge-function-401-error-response)

   **CLI.** The committed `[functions.stripe-webhook]`
   configuration disables gateway JWT verification because Stripe sends a
   signed request. The function authenticates the raw request with Stripe
   HMAC-SHA256 and rejects timestamps more than 300 seconds from its clock.

   ```sh
   supabase functions deploy stripe-webhook --project-ref "$SANDBOX_SUPABASE_PROJECT_REF" --no-verify-jwt
   ```

   [Supabase function configuration](https://supabase.com/docs/guides/functions/function-configuration)

4. POST an unsigned request to the endpoint and expect HTTP 400 with
   `invalid_signature`. In a separately authorised Sandbox validation, use
   a fresh synthetic booking created through the controlled checkout flow and
   inspect its new delivery in Workbench. Stripe's generic fixture lacks the
   stored draft binding. Leave public checkout disabled and leave historical
   events untouched. From a privileged SQL console, check the synthetic
   record by session ID. Expect one purchase with `payment_status='paid'`
   and `stripe_livemode is false`, and its draft in `completed` state.
   Inspect only the identifiers, status, environment, amount and count.

## Reconciliation and limitations

- A paid event needs a matching Checkout Session, succeeded PaymentIntent
  and one fixed-price line item from Stripe. The database binds that Stripe
  price to the draft's constrained package, session count, amount and AUD
  currency. Browser redirects have no role in confirming payment.
- The RPC serialises deliveries for a draft and uses unique session,
  PaymentIntent and reference constraints across purchases. The purchase
  row still identifies a duplicate after completed draft cleanup.
- Only `stripe_livemode is true` denotes a live purchase. Sandbox rows are
  explicitly false and older rows have unknown provenance (NULL). Future
  live fulfilment and reporting must use the explicit live predicate.
- Checkout v3 stores Stripe mode before creating a session. Bound legacy drafts
  get their mode from the stored Stripe session ID prefix. Unbound legacy drafts
  have unknown provenance and require privileged review. Reconciliation can
  bind an unbound v3 draft from verified Stripe data when the opaque reference,
  mode, price, amount, currency and original session expiry all match. The
  binding and purchase commit together. The browser receives a Checkout URL
  only after the creation function persists the session ID.
- Workbench shows non-2xx deliveries for a missing draft, verification
  mismatch or upstream failure. Investigate them without copying webhook
  payloads or secrets into logs. Stripe controls delivery retries. This
  release has no event replay or reconciliation job.
- This webhook records the initial payment. Refunds, disputes, notifications,
  questionnaires and public payment-success handling are outside its scope.

## Draft retention and scheduling

- Checkout's 48-hour operational window only limits reuse. It is independent
  of payment finality. Completed drafts are eligible for deletion after their
  original 30-day reconciliation deadline.
- An expired session qualifies for unpaid cleanup only when the signed event
  is confirmed by a current Stripe API read as expired and unpaid, with no
  PaymentIntent or a cancelled PaymentIntent with zero amount received. An
  asynchronous failure only qualifies if the current session is unpaid and
  its matching PaymentIntent is cancelled with zero amount received.
- A definitively unpaid draft becomes eligible after both the original
  reconciliation deadline and 30 days from the first verified terminal
  observation. Duplicate deliveries do not reset the clock. A local expiry,
  an unbound session, or an asynchronous failure with a processing or retryable
  PaymentIntent gives the draft no automatic deletion deadline.
- Checkout claims call cleanup. The repository defines no Cron job, and the
  hosted schedule was not verified. With checkout disabled, claim-driven
  cleanup does not run. In the target project's Cron dashboard, check for an
  existing job. After retention approval, schedule one hourly job if none
  exists, with privileges to execute `select public.cleanup_private_support_checkout_drafts();`.
  Verify its first run in Cron and avoid duplicate schedules.
- Review retained unresolved and legacy drafts through a privileged process.
  Check Stripe in the original mode and account, and establish the outcome
  before deleting booking data. Keep Sandbox and live projects and endpoints
  separate so changing credentials cannot strand outstanding deliveries.
  Drafts purged before this migration and unmatched legacy sessions require
  manual investigation. No automatic historical reconciliation is provided.

## Local verification

```sh
deno test --allow-env supabase/functions
deno fmt --check supabase/functions/stripe-webhook
deno check supabase/functions/stripe-webhook/index.ts
bash supabase/tests/stripe-webhook.sh
```

The database test requires `initdb`, `pg_ctl`, `postgres` and `psql` on PATH.
It creates a disposable cluster and uses a private Unix socket. The existing
form integration tests are opt-in and use an approved local/staging endpoint
with Turnstile test credentials. See the form submission runbook for its
environment variables.

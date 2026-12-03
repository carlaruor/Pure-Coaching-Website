# Private Support Stripe Sandbox webhook deployment

Keep `PRIVATE_CHECKOUT_ENABLED=false` throughout this rollout. Use the intended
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
the reviewed set with `supabase db push --linked`.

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

3. Deploy only the receiver. The committed `[functions.stripe-webhook]`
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
- Age-based cleanup retains every session-bound draft whose purchase has
  yet to be recorded, including locally expired drafts and drafts with an
  unpaid Stripe terminal event. These drafts contain booking data. Review
  them through a privileged retention process and confirm their final
  Stripe state before deletion. A draft deleted before this migration or
  a session whose ID was never persisted needs manual investigation.
- Workbench shows non-2xx deliveries for a missing draft, verification
  mismatch or upstream failure. Investigate them without copying webhook
  payloads or secrets into logs. Stripe controls delivery retries. This
  release has no event replay or reconciliation job.
- This webhook records the initial payment. Refunds, disputes, notifications,
  questionnaires and public payment-success handling are outside its scope.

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

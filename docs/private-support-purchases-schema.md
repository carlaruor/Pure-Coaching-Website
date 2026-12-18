# Private Support purchases schema

## Scope

Migration `supabase/migrations/20261124000000_private_support_purchases.sql` prepares secure database storage for future Private Support package purchases. It does not connect Stripe, enable the disabled booking button, submit the optional questionnaire, send email, or change the frontend.

Migration `supabase/migrations/20261127000000_private_support_checkout_drafts.sql` separately prepares short-lived, private booking drafts used while a Stripe-hosted Checkout Session is open. Incremental migration `supabase/migrations/20261127010000_harden_private_support_checkout_drafts.sql` persists immutable Stripe request parameters for safe retries and adds a bounded reconciliation period. Drafts are not purchases. See `docs/private-support-checkout-deployment.md` for the security model, deployment order and cleanup procedure.

Purchases remain separate from `form_submissions` and `employment_applications`. No customer table is introduced, and card details must never be stored in this table.

## Current booking model

The current Private Support page offers these packages:

| Package | Sessions | Amount |
| --- | ---: | ---: |
| 5 Sessions | 5 | AUD 250.00 |
| 10 Sessions | 10 | AUD 500.00 |
| 15 Sessions | 15 | AUD 750.00 |

The booking interface currently collects purchaser first name, last name, email and phone, plus preferred days, preferred time of day and optional scheduling notes. The future payment service must resolve the selected package against a server-controlled catalogue and write the trusted session count and amount in cents; it must not trust price values supplied by the browser.

The separate optional questionnaire currently contains who the sessions are for, an optional participant name, personal goals, interests and preferred activities, and support preferences. A future authenticated flow can store that payload in `questionnaire_data` and set `questionnaire_completed_at` on the corresponding verified purchase.

## Table design

`public.private_support_purchases` contains:

- generated UUID identity plus creation and automatically maintained update timestamps;
- purchaser contact details and nullable participant identity fields;
- package name, session count, integer amount in cents and three-letter currency (default `AUD`);
- payment state and nullable unique Stripe Checkout Session and Payment Intent identifiers;
- payment confirmation timestamp with state consistency checks;
- JSON object fields for booking and optional completed questionnaire data;
- bounded email-delivery tracking consistent with the existing submission tables.

Allowed payment states are `pending`, `processing`, `paid`, `failed`, `cancelled`, `refunded` and `partially_refunded`. The database requires a payment confirmation timestamp for paid or refunded states and prohibits one for incomplete or failed states.

The table has indexes for creation time, payment workflow, purchaser email, paid purchases awaiting questionnaires, and retryable failed emails. Nullable Stripe identifiers are protected by unique constraints.

## Participant identity

Migration `20261214000000_private_support_purchase_participant_identity.sql`
adds `purchaser_is_participant` (boolean), `participant_first_name` (text) and
`participant_last_name` (text). There are no defaults or backfill. Existing
rows retain three NULLs. Reconciliation also leaves legacy drafts with no participant identity as three NULLs.

A known identity requires an explicit boolean and both names. Each name
must contain a non-whitespace character and be 1–100 characters after
trimming surrounding spaces. When the flag is true, both stored participant
names must exactly match the stored purchaser names. When the flag is false,
both participant names are still required. Different people can share names.
The constraint also applies when purchaser names are edited.

### Checkout and reconciliation

Migration `20261218000000_propagate_private_support_participant_identity.sql`
adds the participant constraint to the private draft JSON, introduces claim
RPC v4 and updates reconciliation in place. Checkout hashes the validated
participant identity with the booking. The private draft stores it in
`booking_data.participant`; the Stripe request carries the existing opaque
reference and no participant fields.

A retry with the same participant data uses the original draft. Changing
participant details on a participant-aware request conflicts with the
original request ID. A retry that matches the pre-participant hash can
resume a legacy draft, preserving the original hash and ownership credential.
Such a retry does not add participant data to that legacy draft. Only a new
checkout request records a new participant identity.

Reconciliation copies the three fields from the locked draft in the same
transaction that creates the verified purchase. Existing purchase records,
payment status and notification payloads retain their prior behaviour.
The public booking form and questionnaire still need their own participant
collection and handoff changes before public checkout can be enabled.

## Security

Row Level Security is enabled. `public`, `anon` and `authenticated` receive no table privileges; `service_role` is the only application role granted table access. No permissive RLS policies are created. Future Stripe webhook, purchase and questionnaire code must run in trusted server-side functions and must never expose the service-role credential to the browser.

The schema stores Stripe references only. It must never store card numbers, security codes, expiry dates or other card details.

## Manual review and application

For the additive participant identity migration, apply it after the existing
purchase migrations. Check that the pre-existing rows retain three NULLs
and that reconciliation and notification regression tests still pass.

For the original purchase table migration on a fresh project:

1. Review the package catalogue, payment states and retention requirements with the business.
2. Confirm the preceding migrations have created the `private` schema and that `gen_random_uuid()` is available in the Supabase project.
3. Review the SQL in the Supabase SQL editor, then apply it to the intended project.
4. Confirm RLS is enabled and `anon` and `authenticated` cannot select, insert, update or delete rows.
5. Confirm `service_role` can manage rows through a controlled server-side test using synthetic data only.
6. Confirm `updated_at` changes during an update and all unique/check constraints reject invalid synthetic records.

For rollback before any production integration, remove the trigger, table and dedicated trigger function after confirming that no purchase records need preservation. Once purchases exist, treat rollback as a data migration and export or retain required business records before any destructive action.

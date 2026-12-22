#!/usr/bin/env bash
# Run against a fresh disposable PostgreSQL cluster over a private Unix socket.
set -euo pipefail
cd "$(dirname "$0")/../.."
cluster=$(mktemp -d)
trap 'pg_ctl -D "$cluster/data" -m immediate stop >/dev/null 2>&1 || true; rm -rf "$cluster"' EXIT
initdb -D "$cluster/data" -A trust -U postgres --no-locale >/dev/null
pg_ctl -D "$cluster/data" -l "$cluster/postgres.log" \
  -o "-c listen_addresses='' -k '$cluster'" -w start >/dev/null
db=(psql -X -qAt -v ON_ERROR_STOP=1 -h "$cluster" -U postgres -d postgres)
"${db[@]}" -c 'create role anon; create role authenticated; create role service_role bypassrls;'
for migration in supabase/migrations/202611*private_support*.sql; do
  "${db[@]}" -f "$migration"
done
"${db[@]}" <<'SQL'
insert into private.private_support_checkout_drafts (
  opaque_reference, client_request_id, payload_hash, booking_data, package_key, package_name,
  session_count, total_amount_cents, stripe_price_id, stripe_checkout_session_id, status,
  created_at, expires_at, reconciliation_expires_at
)
select md5('draft' || n)::uuid, gen_random_uuid(), repeat('a', 64),
       '{"purchaser":{"firstName":"Synthetic","lastName":"Tester","email":"test@example.invalid","phone":"0400000000"},"booking":{}}',
       '15-sessions', '15 Sessions', 15, 75000, 'price_Synthetic', (case when n = 7 then null when n = 6 then 'cs_live_Synthetic' else 'cs_test_Synthetic' end) || n,
       'expired', now() - interval '40 days', now() - interval '38 days', now() - interval '10 days'
from generate_series(1, 7) as n;
SQL
"${db[@]}" -f supabase/migrations/20261203000000_reconcile_private_support_stripe_payments.sql
"${db[@]}" <<'SQL'
create function public.test_claim(n integer, live boolean)
returns jsonb language sql security invoker as $$
  select public.claim_private_support_checkout_draft_v3(
    md5('claim' || n)::uuid, repeat('b', 64),
    '{"purchaser":{"firstName":"Synthetic","lastName":"Tester","email":"test@example.invalid","phone":"0400000000"},"booking":{}}',
    '15-sessions', '15 Sessions', 15::smallint, 75000, 'AUD', 'price_Synthetic',
    '{"mode":"payment"}', now() + interval '1 hour', live
  );
$$;

create function public.test_reconcile(n integer, intent text, state text default 'paid',
  amount integer default 75000, live boolean default false, price text default 'price_Synthetic')
returns text language sql security invoker as $$
  select public.reconcile_private_support_checkout(
    md5('draft' || n)::uuid, 'cs_test_Synthetic' || n, intent,
    price, amount, 'AUD', live, 1800000000, state
  );
$$;
SQL

assert_result() {
  local actual
  actual=$("${db[@]}" -c "$1")
  if [[ "$actual" != "$2" ]]; then
    echo "Expected $2, received $actual for $1" >&2
    exit 1
  fi
}

assert_result "set role service_role; select public.cleanup_private_support_checkout_drafts()" 0
assert_result "set role service_role; select test_reconcile(1, 'pi_Synthetic1', 'paid', 50000)" mismatch
assert_result "set role service_role; select test_reconcile(1, 'pi_Synthetic1', 'paid', 75000, true)" mismatch
assert_result "set role service_role; select test_reconcile(1, 'pi_Synthetic1', 'paid', 75000, false, 'price_Other')" mismatch
assert_result "set role service_role; select test_reconcile(99, 'pi_Missing')" missing
assert_result "set role service_role; select test_reconcile(2, null, 'expired')" closed
assert_result "set role service_role; select test_reconcile(3, null, 'failed')" closed
assert_result "select count(*) from public.private_support_purchases" 0
assert_result "select has_function_privilege('anon', 'public.reconcile_private_support_checkout(uuid,text,text,text,integer,text,boolean,bigint,text)', 'execute')" f
assert_result "select has_function_privilege('authenticated', 'public.reconcile_private_support_checkout(uuid,text,text,text,integer,text,boolean,bigint,text)', 'execute')" f
assert_result "select has_function_privilege('service_role', 'public.claim_private_support_checkout_draft_v2(uuid,text,jsonb,text,text,smallint,integer,text,text,jsonb,timestamptz)', 'execute')" f

# Hold the row lock after completing the draft while a second connection
# reconciles the same payment. A later terminal event must also be harmless.
"${db[@]}" >"$cluster/first" <<'SQL' &
begin;
set role service_role;
select test_reconcile(1, 'pi_Synthetic1');
select pg_sleep(1);
commit;
SQL
first_pid=$!
"${db[@]}" >"$cluster/second" <<'SQL'
begin;
set role service_role;
select test_reconcile(1, 'pi_Synthetic1');
select pg_sleep(1);
commit;
SQL
wait "$first_pid"
outcomes=$(cat "$cluster/first" "$cluster/second" | sed '/^$/d' | sort)
[[ "$outcomes" == $'completed\nduplicate' ]]
assert_result "set role service_role; select test_reconcile(1, null, 'failed')" duplicate
assert_result "set role service_role; select test_reconcile(4, 'pi_Synthetic1')" mismatch
assert_result "select status from private.private_support_checkout_drafts where stripe_checkout_session_id = 'cs_test_Synthetic1'" completed
assert_result "select count(*) from public.private_support_purchases where stripe_livemode is false and payment_status = 'paid' and session_count = 15" 1

# Force the draft update to fail after purchase insertion. Both writes must roll back.
"${db[@]}" <<'SQL'
create function private.test_checkout_update_failure() returns trigger language plpgsql as $$
begin
  raise exception 'Synthetic draft update failure';
end;
$$;
create trigger test_checkout_update_failure before update on private.private_support_checkout_drafts
  for each row when (new.stripe_checkout_session_id = 'cs_test_Synthetic5')
  execute function private.test_checkout_update_failure();
SQL
if "${db[@]}" -c "set role service_role; select test_reconcile(5, 'pi_Synthetic5')" >"$cluster/failure" 2>&1; then
  echo "Expected a synthetic draft update failure" >&2
  exit 1
fi
grep -q 'Synthetic draft update failure' "$cluster/failure"
assert_result "select count(*) from public.private_support_purchases" 1
assert_result "select status from private.private_support_checkout_drafts where stripe_checkout_session_id = 'cs_test_Synthetic5'" expired
assert_result "set role service_role; select public.cleanup_private_support_checkout_drafts()" 1
assert_result "set role service_role; select test_reconcile(1, 'pi_Synthetic1')" duplicate
assert_result "select count(*) from private.private_support_checkout_drafts where status <> 'completed'" 6
assert_result "set role service_role; select public.reconcile_private_support_checkout(
  md5('draft6')::uuid, 'cs_live_Synthetic6', 'pi_Synthetic6', 'price_Synthetic',
  75000, 'AUD', true, 1800000000, 'paid')" completed
assert_result "select count(*) from public.private_support_purchases where payment_status = 'paid' and stripe_livemode is true" 1
assert_result "select count(*) from public.private_support_purchases where payment_status = 'paid' and stripe_livemode is false" 1
# Replay within the grace period must not restart the clock. Age two
# verified unpaid records while leaving locally expired, unresolved rows alone.
assert_result "set role service_role; select test_reconcile(2, null, 'expired')" duplicate
assert_result "update private.private_support_checkout_drafts
  set stripe_terminal_unpaid_at = now() - interval '31 days'
  where stripe_checkout_session_id in ('cs_test_Synthetic2', 'cs_test_Synthetic3');
  set role service_role; select public.cleanup_private_support_checkout_drafts()" 3
assert_result "select count(*) from private.private_support_checkout_drafts where stripe_checkout_session_id in ('cs_test_Synthetic4', 'cs_test_Synthetic5')" 2
assert_result "set role service_role; select test_reconcile(7, 'pi_Legacy')" mismatch

# A claimed test draft with no saved session survives cleanup and can be bound
# by reconciliation, but only using its original mode and Stripe expiry.
assert_result "set role service_role; select test_claim(8, false)->>'outcome'" claimed
assert_result "set role service_role; select test_claim(8, true)->>'outcome'" conflict
"${db[@]}" -c "update private.private_support_checkout_drafts
  set created_at = now() - interval '40 days', expires_at = now() - interval '38 days',
      reconciliation_expires_at = now() - interval '10 days',
      stripe_request_expires_at = now() - interval '40 days' + interval '1 hour'
  where client_request_id = md5('claim8')::uuid"
assert_result "set role service_role; select public.cleanup_private_support_checkout_drafts()" 0
recover="select public.reconcile_private_support_checkout(
  opaque_reference, 'cs_test_Recovered', 'pi_Recovered', 'price_Synthetic',
  75000, 'AUD', false, floor(extract(epoch from stripe_request_expires_at))::bigint, 'paid')
  from private.private_support_checkout_drafts where client_request_id = md5('claim8')::uuid"
assert_result "set role service_role; ${recover/cs_test_Recovered/cs_live_Recovered}" mismatch
assert_result "set role service_role; ${recover/false/true}" mismatch
cross_mode=${recover/cs_test_Recovered/cs_live_Recovered}
assert_result "set role service_role; ${cross_mode/false/true}" mismatch
assert_result "set role service_role; ${recover/::bigint/::bigint + 1}" mismatch
assert_result "set role service_role; $recover" completed
assert_result "select status || ':' || stripe_checkout_session_id from private.private_support_checkout_drafts where client_request_id = md5('claim8')::uuid" completed:cs_test_Recovered
assert_result "set role service_role; $recover" duplicate

# An open sandbox Checkout URL cannot be returned after a live credential switch.
assert_result "set role service_role; select test_claim(9, false)->>'outcome'" claimed
assert_result "set role service_role; select public.finalize_private_support_checkout_draft(
  opaque_reference, payload_hash, 'cs_test_Bound', 'https://checkout.stripe.com/synthetic',
  stripe_request_expires_at) from private.private_support_checkout_drafts
  where client_request_id = md5('claim9')::uuid" t
assert_result "set role service_role; select test_claim(9, false)->>'outcome'" existing
assert_result "set role service_role; select test_claim(9, true)->>'outcome'" conflict
echo "Stripe webhook database tests passed"

# Apply notification migration after creating verified purchases to check
# that the prior records remain permanently ineligible for automatic delivery.
"${db[@]}" -f supabase/migrations/20261213000000_private_support_purchase_notifications.sql
assert_result "select count(*) from public.private_support_purchases where email_notification_queued_at is not null" 0
assert_result "set role service_role; select public.claim_private_support_purchase_notification(false, 'cs_test_Synthetic1') is null" t
assert_result "select has_function_privilege('anon', 'public.claim_private_support_purchase_notification(boolean,text,uuid)', 'execute')" f
assert_result "select has_function_privilege('authenticated', 'public.finish_private_support_purchase_notification(uuid,integer,text,boolean)', 'execute')" f

# A new verified purchase is eligible. Concurrent workers get one claim.
assert_result "set role service_role; select test_reconcile(4, 'pi_Notification4')" completed
assert_result "set role service_role; select public.claim_private_support_purchase_notification(true, 'cs_test_Synthetic4') is null" t
claim="select coalesce(public.claim_private_support_purchase_notification(false, 'cs_test_Synthetic4')->>'attempt', 'none')"
"${db[@]}" >"$cluster/email-first" <<SQL &
begin;
set role service_role;
$claim;
select pg_sleep(1);
commit;
SQL
email_pid=$!
"${db[@]}" >"$cluster/email-second" <<SQL
begin;
set role service_role;
$claim;
select pg_sleep(1);
commit;
SQL
wait "$email_pid"
[[ "$(cat "$cluster/email-first" "$cluster/email-second" | sed '/^$/d' | sort)" == $'1\nnone' ]]

purchase_id="(select id from public.private_support_purchases where stripe_checkout_session_id = 'cs_test_Synthetic4')"
finish="select public.finish_private_support_purchase_notification($purchase_id"
age_attempt="update public.private_support_purchases set email_last_attempt_at = now() - interval '3 minutes' where id = $purchase_id"
assert_result "set role service_role; $finish, 1, null, true)" t
assert_result "select payment_status || ':' || email_status || ':' || email_attempt_count from public.private_support_purchases where id = $purchase_id" paid:failed:1
assert_result "set role service_role; $claim" none
assert_result "$age_attempt; set role service_role; $claim" 2
assert_result "$age_attempt; set role service_role; $claim" 3
provider_id=5cf8e134-3020-4d63-9151-32e42716b651
assert_result "set role service_role; $finish, 2, '$provider_id', false)" f
assert_result "$age_attempt; set role service_role; $claim" none
assert_result "set role service_role; $finish, 3, '$provider_id', false)" t
assert_result "select payment_status || ':' || email_status || ':' || email_attempt_count || ':' || email_provider_id from public.private_support_purchases where id = $purchase_id and email_sent_at is not null and email_last_attempt_at is not null" "paid:sent:3:$provider_id"
assert_result "set role service_role; select test_reconcile(4, 'pi_Notification4'); $claim" $'duplicate\nnone'

# An unresolved delivery beyond Resend's safe retry window is never reclaimed.
"${db[@]}" -c "drop trigger test_checkout_update_failure on private.private_support_checkout_drafts"
assert_result "set role service_role; select test_reconcile(5, 'pi_Notification5')" completed
assert_result "set role service_role; select public.claim_private_support_purchase_notification(false, 'cs_test_Synthetic5')->>'attempt'" 1
assert_result "update public.private_support_purchases
  set email_notification_queued_at = now() - interval '24 hours',
      email_last_attempt_at = now() - interval '3 minutes'
  where stripe_checkout_session_id = 'cs_test_Synthetic5';
  set role service_role;
  select public.claim_private_support_purchase_notification(false, 'cs_test_Synthetic5') is null" t
echo "Purchase notification database tests passed"

"${db[@]}" -f supabase/migrations/20261213010000_private_support_payment_confirmation.sql
assert_result "select has_function_privilege('anon', 'public.read_private_support_payment_confirmation(text,text,boolean)', 'execute')" f
assert_result "select has_function_privilege('authenticated', 'public.register_private_support_payment_ownership(uuid,text,text,boolean)', 'execute')" f
register="select public.register_private_support_payment_ownership(
  opaque_reference, payload_hash, repeat(chr(99), 64), false)
  from private.private_support_checkout_drafts where client_request_id = md5('claim9')::uuid"
read_status="select public.read_private_support_payment_confirmation('cs_test_Bound', repeat(chr(99), 64), false)"
assert_result "set role service_role; $read_status is null" t
assert_result "set role service_role; $register" cs_test_Bound
assert_result "set role service_role; $register" cs_test_Bound
assert_result "set role service_role; ${register/99/100}" ""
assert_result "set role service_role; $read_status ->>'state'" pending
assert_result "set role service_role; ${read_status/cs_test_Bound/cs_test_Synthetic1} is null" t
assert_result "set role service_role; ${read_status/99/100} is null" t
assert_result "set role service_role; ${read_status/false/true} is null" t
assert_result "set role service_role; select public.reconcile_private_support_checkout(
  opaque_reference, 'cs_test_Bound', 'pi_Confirmation9', 'price_Synthetic', 75000,
  'AUD', false, 1800000000, 'paid')
  from private.private_support_checkout_drafts where client_request_id = md5('claim9')::uuid" completed
assert_result "set role service_role; $read_status ->>'state'" confirmed
assert_result "set role service_role; $read_status ->>'supportHours'" 15
assert_result "set role service_role; $read_status ->>'amountCents'" 75000
assert_result "set role service_role; select count(*) from jsonb_object_keys(($read_status))" 6
assert_result "update private.private_support_payment_ownership set expires_at = now() - interval '1 second';
  set role service_role; $read_status is null" t
assert_result "set role service_role; $register" ""
echo "Payment confirmation database tests passed"

# Verify the additive columns against existing paid and notified purchases.
before_identity=$("${db[@]}" -c "select md5(jsonb_agg(to_jsonb(p) order by id)::text) from public.private_support_purchases p")
"${db[@]}" -f supabase/migrations/20261214000000_private_support_purchase_participant_identity.sql
assert_result "select md5(jsonb_agg(to_jsonb(p) - array[
  'purchaser_is_participant', 'participant_first_name', 'participant_last_name'
] order by id)::text) from public.private_support_purchases p" "$before_identity"
assert_result "select count(*) from public.private_support_purchases where
  purchaser_is_participant is not null or participant_first_name is not null or participant_last_name is not null" 0
assert_result "select relrowsecurity from pg_class where oid = 'public.private_support_purchases'::regclass" t
assert_result "select has_column_privilege('anon', 'public.private_support_purchases', 'participant_first_name', 'select')" f
assert_result "select has_column_privilege('authenticated', 'public.private_support_purchases', 'participant_first_name', 'update')" f

# A checkout draft with no participant details still reconciles and can notify.
assert_result "set role service_role; select test_claim(10, false)->>'outcome'" claimed
assert_result "set role service_role; select public.finalize_private_support_checkout_draft(
  opaque_reference, payload_hash, 'cs_test_Identity10', 'https://checkout.stripe.com/synthetic',
  stripe_request_expires_at) from private.private_support_checkout_drafts
  where client_request_id = md5('claim10')::uuid" t
reconcile_identity="select public.reconcile_private_support_checkout(
  opaque_reference, 'cs_test_Identity10', 'pi_Identity10', 'price_Synthetic', 75000,
  'AUD', false, 1800000000, 'paid')
  from private.private_support_checkout_drafts where client_request_id = md5('claim10')::uuid"
assert_result "set role service_role; $reconcile_identity" completed
assert_result "set role service_role; $reconcile_identity" duplicate
assert_result "select count(*) from public.private_support_purchases
  where stripe_checkout_session_id = 'cs_test_Identity10' and payment_status = 'paid'
    and purchaser_is_participant is null and participant_first_name is null and participant_last_name is null" 1
assert_result "set role service_role; select public.claim_private_support_purchase_notification(
  false, 'cs_test_Identity10')->>'attempt'" 1

"${db[@]}" <<'SQL'
set role service_role;
do $$
declare
  candidate record;
  failed_constraint text;
begin
  for candidate in
    select * from (values
      (null::boolean, 'Synthetic', 'Tester'),
      (true, null, null),
      (false, 'Other', null),
      (false, null, 'Person'),
      (false, E'\t', 'Person'),
      (false, 'Other', repeat('s', 101)),
      (true, 'synthetic', 'Tester'),
      (true, 'Synthetic', 'Different')
    ) as invalid(flag, first_name, last_name)
  loop
    begin
      update public.private_support_purchases
        set purchaser_is_participant = candidate.flag,
            participant_first_name = candidate.first_name,
            participant_last_name = candidate.last_name
        where stripe_checkout_session_id = 'cs_test_Identity10';
      raise exception 'Accepted inconsistent participant identity';
    exception when check_violation then
      get stacked diagnostics failed_constraint = constraint_name;
      if failed_constraint <> 'private_support_purchases_participant_identity_consistent' then
        raise;
      end if;
    end;
  end loop;
end;
$$;
SQL
assert_result "set role service_role; update public.private_support_purchases
  set purchaser_is_participant = true, participant_first_name = purchaser_first_name,
      participant_last_name = purchaser_last_name
  where stripe_checkout_session_id = 'cs_test_Identity10' returning purchaser_is_participant" t
assert_result "set role service_role; update public.private_support_purchases
  set purchaser_is_participant = false, participant_first_name = 'Other',
      participant_last_name = 'Person'
  where stripe_checkout_session_id = 'cs_test_Identity10' returning participant_first_name" Other
echo "Purchase participant identity database tests passed"

# Simulate a deployed v3 draft and a Stripe Session issued before identity.
assert_result "set role service_role; select test_claim(11, false)->>'outcome'" claimed
assert_result "set role service_role; select public.finalize_private_support_checkout_draft(
  opaque_reference, payload_hash, 'cs_test_Participant11', 'https://checkout.stripe.com/synthetic',
  stripe_request_expires_at) from private.private_support_checkout_drafts
  where client_request_id = md5('claim11')::uuid" t
"${db[@]}" -f supabase/migrations/20261218000000_propagate_private_support_participant_identity.sql
assert_result "select has_function_privilege('authenticated', 'public.claim_private_support_checkout_draft_v4(uuid,text,text,jsonb,text,text,smallint,integer,text,text,jsonb,timestamptz,boolean)', 'execute')" f
"${db[@]}" <<'SQL'
create function public.test_participant_claim(n integer, hash_char text, self_purchase boolean, first_name text, last_name text)
returns jsonb language sql security invoker as $$
  select public.claim_private_support_checkout_draft_v4(
    md5('claim' || n)::uuid, repeat(hash_char, 64), repeat('b', 64),
    jsonb_build_object(
      'purchaser', '{"firstName":"Synthetic","lastName":"Tester","email":"test@example.invalid","phone":"0400000000"}'::jsonb,
      'participant', jsonb_build_object('isPurchaser', self_purchase, 'firstName', first_name, 'lastName', last_name),
      'booking', '{}'::jsonb
    ),
    '15-sessions', '15 Sessions', 15::smallint, 75000, 'AUD', 'price_Synthetic',
    '{"mode":"payment"}', now() + interval '1 hour', false
  );
$$;
SQL
assert_result "set role service_role; select test_participant_claim(11, 'c', true, 'Synthetic', 'Tester')->>'usesLegacyHash'" true
assert_result "select booking_data ? 'participant' from private.private_support_checkout_drafts where client_request_id = md5('claim11')::uuid" f
assert_result "set role service_role; select test_participant_claim(12, 'c', true, 'Synthetic', 'Tester')->>'outcome'" claimed
assert_result "set role service_role; select test_participant_claim(12, 'c', true, 'Synthetic', 'Tester')->>'outcome'" in_progress
assert_result "set role service_role; select test_participant_claim(12, 'd', false, 'Other', 'Person')->>'outcome'" conflict
assert_result "set role service_role; select test_participant_claim(13, 'e', false, 'Other', 'Person')->>'outcome'" claimed
if "${db[@]}" -c "set role service_role; select test_participant_claim(14, 'f', true, 'Other', 'Person')" >"$cluster/participant-invalid" 2>&1; then
  echo "Expected draft participant constraint failure" >&2
  exit 1
fi
grep -q 'private_support_checkout_participant_identity_consistent' "$cluster/participant-invalid"

for n in 12 13; do
  assert_result "set role service_role; select public.finalize_private_support_checkout_draft(
    opaque_reference, payload_hash, 'cs_test_Participant$n', 'https://checkout.stripe.com/synthetic',
    stripe_request_expires_at) from private.private_support_checkout_drafts
    where client_request_id = md5('claim$n')::uuid" t
done
participant_reconcile() {
  echo "select public.reconcile_private_support_checkout(
    opaque_reference, 'cs_test_Participant$1', 'pi_Participant$1', 'price_Synthetic', 75000,
    'AUD', false, 1800000000, 'paid')
    from private.private_support_checkout_drafts where client_request_id = md5('claim$1')::uuid"
}
assert_result "set role service_role; $(participant_reconcile 11)" completed
assert_result "select count(*) from public.private_support_purchases where stripe_checkout_session_id = 'cs_test_Participant11'
  and purchaser_is_participant is null and participant_first_name is null and participant_last_name is null" 1

race=$(participant_reconcile 12)
"${db[@]}" -c "begin; set role service_role; $race; select pg_sleep(1); commit" >"$cluster/participant-first" &
participant_pid=$!
"${db[@]}" -c "set role service_role; $race" >"$cluster/participant-second"
wait "$participant_pid"
[[ "$(cat "$cluster/participant-first" "$cluster/participant-second" | sed '/^$/d' | sort)" == $'completed\nduplicate' ]]
assert_result "select purchaser_is_participant::text || ':' || participant_first_name || ':' || participant_last_name
  from public.private_support_purchases where stripe_checkout_session_id = 'cs_test_Participant12'" true:Synthetic:Tester

"${db[@]}" -c "create trigger test_participant_reconciliation_failure before update on private.private_support_checkout_drafts
  for each row when (new.stripe_checkout_session_id = 'cs_test_Participant13')
  execute function private.test_checkout_update_failure()"
if "${db[@]}" -c "set role service_role; $(participant_reconcile 13)" >"$cluster/participant-rollback" 2>&1; then
  echo "Expected forced participant reconciliation rollback" >&2
  exit 1
fi
grep -q 'Synthetic draft update failure' "$cluster/participant-rollback"
assert_result "select count(*) from public.private_support_purchases where stripe_checkout_session_id = 'cs_test_Participant13'" 0
assert_result "select status from private.private_support_checkout_drafts where stripe_checkout_session_id = 'cs_test_Participant13'" open
"${db[@]}" -c "drop trigger test_participant_reconciliation_failure on private.private_support_checkout_drafts"
assert_result "set role service_role; $(participant_reconcile 13)" completed
assert_result "select purchaser_is_participant::text || ':' || participant_first_name || ':' || participant_last_name
  from public.private_support_purchases where stripe_checkout_session_id = 'cs_test_Participant13'" false:Other:Person
assert_result "set role service_role; select count(*) from jsonb_object_keys(
  public.claim_private_support_purchase_notification(false, 'cs_test_Participant13')) key
  where key ilike '%participant%'" 0
echo "Participant checkout and reconciliation tests passed"

"${db[@]}" -f supabase/migrations/20261218010000_private_support_notification_participant_template.sql
assert_result "select has_function_privilege('anon', 'public.claim_private_support_purchase_notification_v2(boolean,text,uuid,integer)', 'execute')" f
assert_result "set role service_role; select public.claim_private_support_purchase_notification_v2(false, 'cs_test_Synthetic4') is null" t
assert_result "set role service_role; select public.claim_private_support_purchase_notification_v2(false, 'cs_test_Synthetic1') is null" t
age_notification="update public.private_support_purchases set email_last_attempt_at = now() - interval '3 minutes'"
assert_result "$age_notification where stripe_checkout_session_id = 'cs_test_Participant13';
  set role service_role; select public.claim_private_support_purchase_notification_v2(false, 'cs_test_Participant13')->>'templateVersion'" 1
assert_result "set role service_role; select public.claim_private_support_purchase_notification_v2(false, 'cs_test_Participant13') is null" t
assert_result "set role service_role; select public.claim_private_support_purchase_notification_v2(false, 'cs_test_Participant12')->>'participantFirstName'" Synthetic
assert_result "select email_template_version from public.private_support_purchases where stripe_checkout_session_id = 'cs_test_Participant12'" 2
assert_result "$age_notification where stripe_checkout_session_id = 'cs_test_Participant12';
  set role service_role; select public.claim_private_support_purchase_notification(false, 'cs_test_Participant12') is null" t
assert_result "set role service_role; select public.claim_private_support_purchase_notification_v2(false, 'cs_test_Participant12')->>'templateVersion'" 2
echo "Purchase notification template compatibility tests passed"

"${db[@]}" -f supabase/migrations/20261222000000_private_support_questionnaire_submission.sql
assert_result "select relrowsecurity from pg_class where oid = 'private.private_support_questionnaire_credentials'::regclass" t
assert_result "select has_table_privilege('anon', 'private.private_support_questionnaire_credentials', 'select')" f
assert_result "select has_function_privilege('authenticated', 'public.issue_private_support_questionnaire_credential(text,text,text,boolean)', 'execute')" f
assert_result "select has_function_privilege('anon', 'public.complete_private_support_questionnaire(text,boolean,jsonb,boolean)', 'execute')" f
"${db[@]}" <<'SQL'
insert into private.private_support_payment_ownership(draft_id, credential_hash, expires_at)
select id, repeat('a', 64),
  case stripe_checkout_session_id when 'cs_test_Participant12' then now() + interval '48 hours'
    else now() + interval '2 hours' end
from private.private_support_checkout_drafts
where stripe_checkout_session_id in ('cs_test_Participant12', 'cs_test_Participant13');
SQL
issue="select public.issue_private_support_questionnaire_credential('cs_test_Participant12', repeat(chr(97), 64), repeat('b', 64), false)"
assert_result "set role service_role; $issue is not null" t
assert_result "set role service_role; $issue = (select expires_at from private.private_support_questionnaire_credentials)" t
wrong_owner=${issue/97/120}
assert_result "set role service_role; $wrong_owner is null" t
assert_result "set role service_role; ${issue/false/true} is null" t
assert_result "select expires_at = issued_at + interval '24 hours' from private.private_support_questionnaire_credentials" t
issue_short="select public.issue_private_support_questionnaire_credential('cs_test_Participant13', repeat('a', 64), repeat('c', 64), false)"
assert_result "set role service_role; $issue_short is not null" t
assert_result "select credential.expires_at = ownership.expires_at
  from private.private_support_questionnaire_credentials credential
  join private.private_support_payment_ownership ownership using (draft_id)
  where credential.credential_hash = repeat('c', 64)" t

answers='{"personalGoals":"Synthetic","interests":"","supportPreferences":""}'
submit_questionnaire="select public.complete_private_support_questionnaire(repeat('b', 64), false, '$answers', true)"
assert_result "set role service_role; ${submit_questionnaire/false/true}" unauthorised
assert_result "set role service_role; ${submit_questionnaire/%true)/false)}" invalid
assert_result "set role service_role; ${submit_questionnaire/Synthetic/  }" invalid
assert_result "set role service_role; select public.complete_private_support_questionnaire(
  repeat('b', 64), false, jsonb_build_object('personalGoals', repeat('x', 2001), 'interests', '', 'supportPreferences', ''), true)" invalid

# Hold the first completion transaction open while a changed submission waits.
"${db[@]}" -c "begin; set role service_role; $submit_questionnaire; select pg_sleep(1); commit" >"$cluster/questionnaire-first" &
questionnaire_pid=$!
# Wait for the completion session to reach its in-transaction sleep.
for attempt in {1..50}; do
  if [[ $("${db[@]}" -c "select count(*) from pg_stat_activity where wait_event = 'PgSleep' and query like '%complete_private_support_questionnaire%'") == 1 ]]; then
    break
  fi
  sleep .02
done
assert_result "set role service_role; ${submit_questionnaire/Synthetic/Changed}" conflict
wait "$questionnaire_pid"
grep -q '^completed$' "$cluster/questionnaire-first"
assert_result "set role service_role; $submit_questionnaire" completed
assert_result "set role service_role; $issue is null" t
assert_result "select questionnaire_data ->> 'personalGoals' from public.private_support_purchases where stripe_checkout_session_id = 'cs_test_Participant12'" Synthetic
assert_result "select questionnaire_data #>> '{consent,version}' from public.private_support_purchases where stripe_checkout_session_id = 'cs_test_Participant12'" 2026-12-22.v1
assert_result "select count(*) from public.private_support_purchases p
  join private.private_support_questionnaire_credentials q on p.id = q.purchase_id
  where p.questionnaire_completed_at = q.consumed_at
    and p.questionnaire_completed_at = (p.questionnaire_data #>> '{consent,acceptedAt}')::timestamptz
    and p.questionnaire_data #>> '{consent,accepted}' = 'true'" 1

submit_short="select public.complete_private_support_questionnaire(repeat('c', 64), false, '$answers', true)"
assert_result "update public.private_support_purchases set payment_status = 'refunded' where stripe_checkout_session_id = 'cs_test_Participant13';
  set role service_role; $submit_short" unauthorised
assert_result "set role service_role; $issue_short is null" t
"${db[@]}" -c "update public.private_support_purchases set payment_status = 'paid' where stripe_checkout_session_id = 'cs_test_Participant13';
  create trigger test_questionnaire_rollback before update on public.private_support_purchases
  for each row when (new.stripe_checkout_session_id = 'cs_test_Participant13')
  execute function private.test_checkout_update_failure()"
if "${db[@]}" -c "set role service_role; $submit_short" >"$cluster/questionnaire-rollback" 2>&1; then
  echo "Expected questionnaire completion rollback" >&2
  exit 1
fi
grep -q 'Synthetic draft update failure' "$cluster/questionnaire-rollback"
assert_result "select consumed_at is null from private.private_support_questionnaire_credentials where credential_hash = repeat('c', 64)" t
assert_result "select questionnaire_data is null from public.private_support_purchases where stripe_checkout_session_id = 'cs_test_Participant13'" t
assert_result "drop trigger test_questionnaire_rollback on public.private_support_purchases;
  update private.private_support_questionnaire_credentials set issued_at = now() - interval '2 hours', expires_at = now() - interval '1 hour'
    where credential_hash = repeat('c', 64);
  set role service_role; $submit_short" unauthorised
assert_result "set role service_role; $issue_short is null" t
echo "Private Support questionnaire database tests passed"

"${db[@]}" -f supabase/migrations/20261222010000_private_support_questionnaire_notification.sql
assert_result "select has_function_privilege('anon', 'public.claim_private_support_questionnaire_notification(boolean,text,uuid)', 'execute')" f
assert_result "select has_function_privilege('authenticated', 'public.finish_private_support_questionnaire_notification(uuid,integer,text,boolean)', 'execute')" f
historical_questionnaire="(select id from public.private_support_purchases where stripe_checkout_session_id = 'cs_test_Participant12')"
assert_result "set role service_role; select public.claim_private_support_questionnaire_notification(false, null, $historical_questionnaire) is null" t
assert_result "select questionnaire_email_queued_at is null from public.private_support_purchases where id = $historical_questionnaire" t

"${db[@]}" -c "insert into private.private_support_payment_ownership(draft_id, credential_hash)
  select id, repeat('d', 64) from private.private_support_checkout_drafts where stripe_checkout_session_id = 'cs_test_Identity10'"
assert_result "set role service_role; select public.issue_private_support_questionnaire_credential(
  'cs_test_Identity10', repeat('d', 64), repeat('e', 64), false) is not null" t
questionnaire_purchase="(select id from public.private_support_purchases where stripe_checkout_session_id = 'cs_test_Identity10')"
purchase_email_state="select concat_ws(':', email_status, email_attempt_count, email_last_attempt_at, email_template_version) from public.private_support_purchases where id = $questionnaire_purchase"
original_purchase_email=$("${db[@]}" -c "$purchase_email_state")
new_submission="select public.complete_private_support_questionnaire(repeat('e', 64), false, '$answers', true)"
assert_result "set role service_role; $new_submission" completed
assert_result "select questionnaire_email_queued_at = questionnaire_completed_at from public.private_support_purchases where id = $questionnaire_purchase" t
assert_result "set role service_role; $new_submission" completed
assert_result "set role service_role; select public.claim_private_support_questionnaire_notification(true, null, $questionnaire_purchase) is null" t
claim_questionnaire_email="select coalesce(public.claim_private_support_questionnaire_notification(false, repeat('e', 64))->>'attempt', 'none')"

"${db[@]}" -c "begin; set role service_role; $claim_questionnaire_email; select pg_sleep(1); commit" >"$cluster/questionnaire-email-first" &
notification_pid=$!
"${db[@]}" -c "set role service_role; $claim_questionnaire_email" >"$cluster/questionnaire-email-second"
wait "$notification_pid"
[[ "$(cat "$cluster/questionnaire-email-first" "$cluster/questionnaire-email-second" | sed '/^$/d' | sort)" == $'1\nnone' ]]
finish_questionnaire_email="select public.finish_private_support_questionnaire_notification($questionnaire_purchase"
assert_result "set role service_role; $finish_questionnaire_email, 1, null, true)" t
assert_result "select payment_status || ':' || questionnaire_email_status || ':' || questionnaire_email_retryable::text
  from public.private_support_purchases where id = $questionnaire_purchase and questionnaire_completed_at is not null" paid:failed:true
recovery="select public.claim_private_support_questionnaire_notification(false, null, $questionnaire_purchase)"
assert_result "set role service_role; $recovery is null" t
assert_result "update public.private_support_purchases
  set questionnaire_email_last_attempt_at = now() - interval '3 minutes',
      questionnaire_email_queued_at = now() - interval '24 hours' where id = $questionnaire_purchase;
  set role service_role; $recovery is null" t
assert_result "update public.private_support_purchases
  set questionnaire_email_queued_at = questionnaire_completed_at where id = $questionnaire_purchase;
  set role service_role; $recovery ->>'templateVersion'" 1
assert_result "set role service_role; $finish_questionnaire_email, 1, '$provider_id', false)" f
assert_result "set role service_role; $finish_questionnaire_email, 2, '$provider_id', false)" t
assert_result "set role service_role; $recovery is null" t
assert_result "set role service_role; $claim_questionnaire_email" none
assert_result "select questionnaire_email_status || ':' || questionnaire_email_attempt_count || ':' || questionnaire_email_provider_id
  from public.private_support_purchases where id = $questionnaire_purchase and questionnaire_email_sent_at is not null" "sent:2:$provider_id"
assert_result "$purchase_email_state" "$original_purchase_email"
echo "Private Support questionnaire notification database tests passed"

# One notification was already claimed by the old sender, one is newly queued.
assert_result "set role service_role; select test_claim(15, false)->>'outcome'" claimed
assert_result "set role service_role; select public.finalize_private_support_checkout_draft(
  opaque_reference, payload_hash, 'cs_test_Participant15', 'https://checkout.stripe.com/synthetic',
  stripe_request_expires_at) from private.private_support_checkout_drafts
  where client_request_id = md5('claim15')::uuid" t
assert_result "set role service_role; $(participant_reconcile 15)" completed
"${db[@]}" -c "insert into private.private_support_payment_ownership(draft_id, credential_hash)
  select id, repeat('f', 64) from private.private_support_checkout_drafts
  where stripe_checkout_session_id in ('cs_test_Participant15', 'cs_test_Participant11')"
assert_result "set role service_role; select public.issue_private_support_questionnaire_credential(
  'cs_test_Participant15', repeat('f', 64), repeat('1', 64), false) is not null" t
assert_result "set role service_role; select public.issue_private_support_questionnaire_credential(
  'cs_test_Participant11', repeat('f', 64), repeat('2', 64), false) is not null" t
assert_result "set role service_role; select public.complete_private_support_questionnaire(repeat('1', 64), false, '$answers', true)" completed
assert_result "set role service_role; select public.complete_private_support_questionnaire(repeat('2', 64), false, '$answers', true)" completed
assert_result "set role service_role; select public.claim_private_support_questionnaire_notification(false, repeat('1', 64))->>'templateVersion'" 1
"${db[@]}" -f supabase/migrations/20261222020000_private_support_questionnaire_notification_answers.sql
assert_result "select has_function_privilege('authenticated', 'public.claim_private_support_questionnaire_notification_v2(boolean,text,uuid,integer)', 'execute')" f
assert_result "update public.private_support_purchases set questionnaire_email_last_attempt_at = now() - interval '3 minutes'
  where stripe_checkout_session_id = 'cs_test_Participant15';
  set role service_role; select public.claim_private_support_questionnaire_notification_v2(false, repeat('1', 64))->>'templateVersion'" 1

claim_answers="select public.claim_private_support_questionnaire_notification_v2(false, repeat('2', 64))"
template_payload=$("${db[@]}" -c "set role service_role; $claim_answers")
assert_result "select '$template_payload'::jsonb ->> 'templateVersion'" 2
assert_result "select '$template_payload'::jsonb ->> 'personalGoals'" Synthetic
assert_result "select count(*) from jsonb_object_keys('$template_payload'::jsonb) as key
  where key in ('personalGoals', 'interests', 'supportPreferences')" 3
assert_result "select '$template_payload'::jsonb ?| array['consent', 'questionnaire_data', 'credential', 'ownershipCredential']" f
assert_result "update public.private_support_purchases set questionnaire_email_last_attempt_at = now() - interval '3 minutes'
  where stripe_checkout_session_id = 'cs_test_Participant11';
  set role service_role; select public.claim_private_support_questionnaire_notification(false, repeat('2', 64)) is null" t
assert_result "set role service_role; $claim_answers ->>'templateVersion'" 2
echo "Private Support questionnaire answer template database tests passed"

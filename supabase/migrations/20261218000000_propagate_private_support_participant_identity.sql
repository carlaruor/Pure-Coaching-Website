-- Existing drafts have no participant object and keep unknown identity.
alter table private.private_support_checkout_drafts
  add constraint private_support_checkout_participant_identity_consistent
  check (
    not (booking_data ? 'participant')
    or coalesce((
      jsonb_typeof(booking_data -> 'participant') = 'object'
      and jsonb_typeof(booking_data #> '{participant,isPurchaser}') = 'boolean'
      and jsonb_typeof(booking_data #> '{participant,firstName}') = 'string'
      and jsonb_typeof(booking_data #> '{participant,lastName}') = 'string'
      and (booking_data #>> '{participant,firstName}') ~ '[^[:space:]]'
      and (booking_data #>> '{participant,lastName}') ~ '[^[:space:]]'
      and length(btrim(booking_data #>> '{participant,firstName}')) between 1 and 100
      and length(btrim(booking_data #>> '{participant,lastName}')) between 1 and 100
      and (
        (booking_data #> '{participant,isPurchaser}') = 'false'::jsonb
        or (
          (booking_data #>> '{participant,firstName}') collate "C" = (booking_data #>> '{purchaser,firstName}') collate "C"
          and (booking_data #>> '{participant,lastName}') collate "C" = (booking_data #>> '{purchaser,lastName}') collate "C"
        )
      )
    ), false)
  );

-- Delegate to the existing locked claim flow. The legacy hash may only
-- resume a legacy row and never adds participant data to that row.
create function public.claim_private_support_checkout_draft_v4(
  p_client_request_id uuid,
  p_payload_hash text,
  p_legacy_payload_hash text,
  p_booking_data jsonb,
  p_package_key text,
  p_package_name text,
  p_session_count smallint,
  p_total_amount_cents integer,
  p_currency text,
  p_stripe_price_id text,
  p_stripe_request_data jsonb,
  p_stripe_request_expires_at timestamptz,
  p_stripe_livemode boolean
)
returns jsonb
language plpgsql
security invoker
set search_path = ''
as $$
declare
  claim jsonb;
begin
  if p_booking_data is null or not (p_booking_data ? 'participant') then
    raise exception 'Participant identity required';
  end if;

  claim := public.claim_private_support_checkout_draft_v3(
    p_client_request_id, p_payload_hash, p_booking_data, p_package_key,
    p_package_name, p_session_count, p_total_amount_cents, p_currency,
    p_stripe_price_id, p_stripe_request_data, p_stripe_request_expires_at, p_stripe_livemode
  );
  if claim ->> 'outcome' = 'conflict' and exists (
    select 1 from private.private_support_checkout_drafts
    where client_request_id = p_client_request_id
      and payload_hash = p_legacy_payload_hash
      and stripe_livemode = p_stripe_livemode
      and not (booking_data ? 'participant')
  ) then
    claim := public.claim_private_support_checkout_draft_v3(
      p_client_request_id, p_legacy_payload_hash, p_booking_data, p_package_key,
      p_package_name, p_session_count, p_total_amount_cents, p_currency,
      p_stripe_price_id, p_stripe_request_data, p_stripe_request_expires_at, p_stripe_livemode
    );
    return claim || jsonb_build_object('usesLegacyHash', true);
  end if;
  return claim;
end;
$$;

revoke all on function public.claim_private_support_checkout_draft_v4(
  uuid, text, text, jsonb, text, text, smallint, integer, text, text, jsonb, timestamptz, boolean
) from public, anon, authenticated;
grant execute on function public.claim_private_support_checkout_draft_v4(
  uuid, text, text, jsonb, text, text, smallint, integer, text, text, jsonb, timestamptz, boolean
) to service_role;

create or replace function public.reconcile_private_support_checkout(
  p_reference uuid,
  p_session_id text,
  p_payment_intent_id text,
  p_price_id text,
  p_amount integer,
  p_currency text,
  p_livemode boolean,
  p_session_expires_at bigint,
  p_state text
)
returns text
language plpgsql
security invoker
set search_path = ''
as $$
declare
  draft private.private_support_checkout_drafts%rowtype;
  purchase public.private_support_purchases%rowtype;
begin
  if p_reference is null or p_livemode is null
     or p_session_id is null or length(p_session_id) > 255
     or p_session_id !~ (case when p_livemode then '^cs_live_' else '^cs_test_' end || '[A-Za-z0-9]+$')
     or p_currency is distinct from 'AUD'
     or p_amount is null or p_amount not in (25000, 50000, 75000)
     or p_state is null or p_state not in ('paid', 'expired', 'failed')
     or p_session_expires_at is null or p_session_expires_at <= 0
     or p_price_id is null or length(p_price_id) > 255
     or p_price_id !~ '^price_[A-Za-z0-9]+$'
     or (p_state = 'paid' and (
       p_payment_intent_id is null or length(p_payment_intent_id) > 255
       or p_payment_intent_id !~ '^pi_[A-Za-z0-9]+$'
     )) then
    return 'mismatch';
  end if;

  select * into draft
    from private.private_support_checkout_drafts
    where opaque_reference = p_reference
    for update;

  -- Also recognise duplicates after completed drafts age out. The existing
  -- unique session and intent constraints cover cross-draft races.
  select * into purchase
    from public.private_support_purchases
    where stripe_checkout_session_id = p_session_id;

  if purchase.id is not null then
    if purchase.stripe_checkout_reference is distinct from p_reference
       or purchase.stripe_livemode is distinct from p_livemode
       or purchase.currency is distinct from p_currency
       or purchase.total_amount_cents is distinct from p_amount
       or purchase.stripe_price_id is distinct from p_price_id
       or (p_state = 'paid' and purchase.stripe_payment_intent_id is distinct from p_payment_intent_id) then
      return 'mismatch';
    end if;
    return 'duplicate';
  end if;

  if draft.id is null then
    return 'missing';
  end if;

  -- Draft constraints bind package key, package name, session count and amount.
  if draft.stripe_livemode is distinct from p_livemode
     or (draft.stripe_checkout_session_id is not null and draft.stripe_checkout_session_id <> p_session_id)
     or (draft.stripe_checkout_session_id is null and (
       draft.stripe_request_data is null
       or floor(extract(epoch from draft.stripe_request_expires_at)) is distinct from p_session_expires_at
     ))
     or draft.currency <> p_currency or draft.total_amount_cents <> p_amount
     or draft.stripe_price_id <> p_price_id or draft.status = 'completed' then
    return 'mismatch';
  end if;

  if p_state <> 'paid' then
    if draft.stripe_terminal_unpaid_at is not null then
      return 'duplicate';
    end if;
    update private.private_support_checkout_drafts
      set status = p_state, stripe_terminal_unpaid_at = now(),
          stripe_checkout_session_id = p_session_id,
          stripe_checkout_url = null, lease_expires_at = null
      where id = draft.id;
    return 'closed';
  end if;

  insert into public.private_support_purchases (
    purchaser_first_name, purchaser_last_name, purchaser_email, purchaser_phone,
    purchaser_is_participant, participant_first_name, participant_last_name,
    package_name, session_count, total_amount_cents, currency, payment_status,
    stripe_checkout_session_id, stripe_payment_intent_id, payment_confirmed_at,
    booking_data, stripe_livemode, stripe_checkout_reference, stripe_price_id
  ) values (
    draft.booking_data #>> '{purchaser,firstName}', draft.booking_data #>> '{purchaser,lastName}',
    draft.booking_data #>> '{purchaser,email}', draft.booking_data #>> '{purchaser,phone}',
    (draft.booking_data #>> '{participant,isPurchaser}')::boolean,
    draft.booking_data #>> '{participant,firstName}', draft.booking_data #>> '{participant,lastName}',
    draft.package_name, draft.session_count, draft.total_amount_cents, draft.currency, 'paid',
    p_session_id, p_payment_intent_id, now(), draft.booking_data -> 'booking',
    p_livemode, p_reference, p_price_id
  )
  on conflict do nothing
  returning * into purchase;

  if purchase.id is null then
    return 'mismatch';
  end if;

  update private.private_support_checkout_drafts
    set status = 'completed', stripe_terminal_unpaid_at = null,
        stripe_checkout_session_id = p_session_id,
        stripe_checkout_url = null, lease_expires_at = null, last_error_code = null
    where id = draft.id;
  return 'completed';
end;
$$;

notify pgrst, 'reload schema';

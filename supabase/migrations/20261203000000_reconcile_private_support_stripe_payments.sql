-- Existing purchases retain unknown provenance. Only explicit true means live.
alter table public.private_support_purchases
  add column stripe_livemode boolean,
  add column stripe_checkout_reference uuid unique,
  add column stripe_price_id text,
  add constraint private_support_purchases_stripe_provenance
    check (
      (stripe_livemode is null and stripe_checkout_reference is null and stripe_price_id is null)
      or (
        stripe_livemode is not null and stripe_checkout_reference is not null
        and stripe_checkout_session_id is not null
        and stripe_checkout_session_id ~ (
          case when stripe_livemode then '^cs_live_' else '^cs_test_' end || '[A-Za-z0-9]+$'
        )
        and stripe_payment_intent_id is not null
        and stripe_payment_intent_id ~ '^pi_[A-Za-z0-9]+$'
        and stripe_price_id is not null and stripe_price_id ~ '^price_[A-Za-z0-9]+$'
      )
    );

alter table private.private_support_checkout_drafts
  add column stripe_livemode boolean,
  add column stripe_terminal_unpaid_at timestamptz;

-- Existing bound IDs carry Stripe's mode prefix. Unbound legacy drafts
-- retain unknown provenance and require privileged review.
update private.private_support_checkout_drafts
  set stripe_livemode = stripe_checkout_session_id ~ '^cs_live_'
  where stripe_checkout_session_id is not null;

alter table private.private_support_checkout_drafts
  add constraint private_support_checkout_draft_stripe_mode
    check (
      stripe_checkout_session_id is null
      or (
        stripe_livemode is not null
        and stripe_checkout_session_id ~ (
          case when stripe_livemode then '^cs_live_' else '^cs_test_' end || '[A-Za-z0-9]+$'
        )
      )
    ),
  add constraint private_support_checkout_draft_terminal_state
    check (
      stripe_terminal_unpaid_at is null
      or (stripe_checkout_session_id is not null and status in ('expired', 'failed'))
    );

-- Retire claims that cannot record the mode before any Stripe API call.
revoke execute on function public.claim_private_support_checkout_draft_v2(
  uuid, text, jsonb, text, text, smallint, integer, text, text, jsonb, timestamptz
) from service_role;
revoke execute on function private.claim_private_support_checkout_draft_v2(
  uuid, text, jsonb, text, text, smallint, integer, text, text, jsonb, timestamptz
) from service_role;

create or replace function private.cleanup_private_support_checkout_drafts()
returns integer
language plpgsql
security invoker
set search_path = ''
as $$
declare
  deleted_count integer;
begin
  delete from private.private_support_checkout_drafts
    where reconciliation_expires_at <= now()
      and (
        status = 'completed'
        or stripe_terminal_unpaid_at <= now() - interval '30 days'
      );
  get diagnostics deleted_count = row_count;
  return deleted_count;
end;
$$;

create or replace function public.claim_private_support_checkout_draft_v3(
  p_client_request_id uuid,
  p_payload_hash text,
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
  draft private.private_support_checkout_drafts%rowtype;
begin
  if p_stripe_livemode is null
     or p_stripe_request_data is null
     or jsonb_typeof(p_stripe_request_data) is distinct from 'object'
     or octet_length(p_stripe_request_data::text) > 8192
     or p_stripe_request_expires_at is null
     or p_stripe_request_expires_at < now() + interval '30 minutes'
     or p_stripe_request_expires_at > now() + interval '24 hours' then
    raise exception 'Invalid persisted Stripe request parameters';
  end if;

  perform private.cleanup_private_support_checkout_drafts();

  insert into private.private_support_checkout_drafts (
    client_request_id,
    payload_hash,
    booking_data,
    package_key,
    package_name,
    session_count,
    total_amount_cents,
    currency,
    stripe_price_id,
    stripe_request_data,
    stripe_request_expires_at,
    stripe_livemode,
    lease_expires_at
  )
  values (
    p_client_request_id,
    p_payload_hash,
    p_booking_data,
    p_package_key,
    p_package_name,
    p_session_count,
    p_total_amount_cents,
    p_currency,
    p_stripe_price_id,
    p_stripe_request_data,
    p_stripe_request_expires_at,
    p_stripe_livemode,
    now() + interval '2 minutes'
  )
  on conflict (client_request_id) do nothing
  returning * into draft;

  if draft.id is not null then
    return jsonb_build_object(
      'outcome', 'claimed',
      'reference', draft.opaque_reference,
      'claimCount', draft.claim_count,
      'stripeRequestData', draft.stripe_request_data,
      'requestExpiresAt', draft.stripe_request_expires_at
    );
  end if;

  select * into draft
    from private.private_support_checkout_drafts
    where client_request_id = p_client_request_id
    for update;

  if draft.id is null then
    raise exception 'Checkout draft claim could not be resolved';
  end if;

  if draft.stripe_livemode is distinct from p_stripe_livemode
     or draft.payload_hash <> p_payload_hash then
    return jsonb_build_object('outcome', 'conflict');
  end if;

  if draft.status = 'open' then
    if draft.stripe_session_expires_at > now() then
      return jsonb_build_object(
        'outcome', 'existing',
        'reference', draft.opaque_reference,
        'checkoutUrl', draft.stripe_checkout_url,
        'sessionExpiresAt', draft.stripe_session_expires_at
      );
    end if;

    update private.private_support_checkout_drafts
      set status = 'expired', lease_expires_at = null
      where id = draft.id;
    return jsonb_build_object('outcome', 'expired');
  end if;

  if draft.status in ('failed', 'expired', 'completed') then
    return jsonb_build_object('outcome', draft.status);
  end if;

  if draft.stripe_request_data is null
     or draft.stripe_request_expires_at is null
     or draft.stripe_request_expires_at < now() + interval '30 minutes' then
    update private.private_support_checkout_drafts
      set status = 'expired', lease_expires_at = null
      where id = draft.id;
    return jsonb_build_object('outcome', 'expired');
  end if;

  if draft.lease_expires_at > now() then
    return jsonb_build_object('outcome', 'in_progress');
  end if;

  if draft.claim_count >= 5 then
    return jsonb_build_object('outcome', 'exhausted');
  end if;

  update private.private_support_checkout_drafts
    set claim_count = claim_count + 1,
        lease_expires_at = now() + interval '2 minutes'
    where id = draft.id
    returning * into draft;

  return jsonb_build_object(
    'outcome', 'claimed',
    'reference', draft.opaque_reference,
    'claimCount', draft.claim_count,
    'stripeRequestData', draft.stripe_request_data,
    'requestExpiresAt', draft.stripe_request_expires_at
  );
end;
$$;

revoke all on function public.claim_private_support_checkout_draft_v3(
  uuid, text, jsonb, text, text, smallint, integer, text, text, jsonb, timestamptz, boolean
) from public, anon, authenticated;
grant execute on function public.claim_private_support_checkout_draft_v3(
  uuid, text, jsonb, text, text, smallint, integer, text, text, jsonb, timestamptz, boolean
) to service_role;

create function public.reconcile_private_support_checkout(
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
    package_name, session_count, total_amount_cents, currency, payment_status,
    stripe_checkout_session_id, stripe_payment_intent_id, payment_confirmed_at,
    booking_data, stripe_livemode, stripe_checkout_reference, stripe_price_id
  ) values (
    draft.booking_data #>> '{purchaser,firstName}', draft.booking_data #>> '{purchaser,lastName}',
    draft.booking_data #>> '{purchaser,email}', draft.booking_data #>> '{purchaser,phone}',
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

revoke all on function public.reconcile_private_support_checkout(
  uuid, text, text, text, integer, text, boolean, bigint, text
) from public, anon, authenticated;
grant execute on function public.reconcile_private_support_checkout(
  uuid, text, text, text, integer, text, boolean, bigint, text
) to service_role;

notify pgrst, 'reload schema';

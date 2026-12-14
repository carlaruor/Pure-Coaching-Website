create table private.private_support_payment_ownership (
  draft_id uuid primary key references private.private_support_checkout_drafts(id) on delete cascade,
  credential_hash text not null check (credential_hash ~ '^[a-f0-9]{64}$'),
  expires_at timestamptz not null default (now() + interval '48 hours')
);
alter table private.private_support_payment_ownership enable row level security;
revoke all on table private.private_support_payment_ownership from public, anon, authenticated;
grant select, insert on table private.private_support_payment_ownership to service_role;

create function public.register_private_support_payment_ownership(
  p_reference uuid, p_payload_hash text, p_credential_hash text, p_livemode boolean
)
returns text
language plpgsql
security invoker
set search_path = ''
as $$
declare
  draft private.private_support_checkout_drafts%rowtype;
begin
  select * into draft from private.private_support_checkout_drafts
    where opaque_reference = p_reference and payload_hash = p_payload_hash
      and stripe_livemode = p_livemode and stripe_checkout_session_id is not null
      and status <> 'failed'
    for update;
  if draft.id is null then return null; end if;

  insert into private.private_support_payment_ownership (draft_id, credential_hash)
    values (draft.id, p_credential_hash)
    on conflict (draft_id) do nothing;

  if exists (
    select 1 from private.private_support_payment_ownership
    where draft_id = draft.id and credential_hash = p_credential_hash and expires_at > now()
  ) then
    return draft.stripe_checkout_session_id;
  end if;
  return null;
end;
$$;

create function public.read_private_support_payment_confirmation(
  p_session_id text, p_credential_hash text, p_livemode boolean
)
returns jsonb
language sql
stable
security invoker
set search_path = ''
as $$
  select case
    when purchase.payment_status = 'paid' and purchase.payment_confirmed_at is not null
      then jsonb_build_object(
        'state', 'confirmed',
        'packageName', purchase.package_name,
        'sessionCount', purchase.session_count,
        'supportHours', purchase.session_count,
        'amountCents', purchase.total_amount_cents,
        'currency', purchase.currency
      )
    when purchase.payment_status in ('failed', 'cancelled', 'refunded', 'partially_refunded')
      or draft.stripe_terminal_unpaid_at is not null
      then jsonb_build_object('state', 'unpaid')
    else jsonb_build_object('state', 'pending')
  end
  from private.private_support_checkout_drafts as draft
  join private.private_support_payment_ownership as proof on proof.draft_id = draft.id
  left join public.private_support_purchases as purchase
    on purchase.stripe_checkout_session_id = draft.stripe_checkout_session_id
    and purchase.stripe_checkout_reference = draft.opaque_reference
    and purchase.stripe_livemode = draft.stripe_livemode
  where draft.stripe_checkout_session_id = p_session_id
    and draft.stripe_livemode = p_livemode
    and proof.credential_hash = p_credential_hash
    and proof.expires_at > now();
$$;

revoke all on function public.register_private_support_payment_ownership(uuid, text, text, boolean)
  from public, anon, authenticated;
revoke all on function public.read_private_support_payment_confirmation(text, text, boolean)
  from public, anon, authenticated;
grant execute on function public.register_private_support_payment_ownership(uuid, text, text, boolean)
  to service_role;
grant execute on function public.read_private_support_payment_confirmation(text, text, boolean)
  to service_role;

notify pgrst, 'reload schema';

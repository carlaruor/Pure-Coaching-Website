create table private.private_support_questionnaire_credentials (
  purchase_id uuid primary key references public.private_support_purchases(id) on delete cascade,
  draft_id uuid not null references private.private_support_payment_ownership(draft_id) on delete cascade,
  stripe_livemode boolean not null,
  credential_hash text not null unique check (credential_hash ~ '^[a-f0-9]{64}$'),
  issued_at timestamptz not null,
  expires_at timestamptz not null,
  consumed_at timestamptz,
  check (expires_at > issued_at and expires_at <= issued_at + interval '24 hours'),
  check (consumed_at is null or (consumed_at >= issued_at and consumed_at < expires_at))
);
alter table private.private_support_questionnaire_credentials enable row level security;
revoke all on table private.private_support_questionnaire_credentials from public, anon, authenticated;
grant select, insert on table private.private_support_questionnaire_credentials to service_role;
grant update (consumed_at) on private.private_support_questionnaire_credentials to service_role;

create function public.issue_private_support_questionnaire_credential(
  p_session_id text, p_ownership_hash text, p_credential_hash text, p_livemode boolean
)
returns timestamptz
language plpgsql
security invoker
set search_path = ''
as $$
declare
  target_purchase uuid;
  target_draft uuid;
  ownership_expiry timestamptz;
  issued timestamptz;
begin
  select purchase.id, draft.id, ownership.expires_at into target_purchase, target_draft, ownership_expiry
  from private.private_support_checkout_drafts as draft
  join private.private_support_payment_ownership as ownership on ownership.draft_id = draft.id
  join public.private_support_purchases as purchase
    on purchase.stripe_checkout_session_id = draft.stripe_checkout_session_id
    and purchase.stripe_checkout_reference = draft.opaque_reference
    and purchase.stripe_livemode = draft.stripe_livemode
  where draft.stripe_checkout_session_id = p_session_id
    and draft.stripe_livemode = p_livemode
    and ownership.credential_hash = p_ownership_hash
    and purchase.payment_status = 'paid' and purchase.payment_confirmed_at is not null
    and purchase.questionnaire_completed_at is null
  for update of purchase;

  issued := clock_timestamp();
  if target_purchase is null or ownership_expiry <= issued then return null; end if;

  insert into private.private_support_questionnaire_credentials (
    purchase_id, draft_id, stripe_livemode, credential_hash, issued_at, expires_at
  ) values (
    target_purchase, target_draft, p_livemode, p_credential_hash, issued,
    least(ownership_expiry, issued + interval '24 hours')
  ) on conflict (purchase_id) do nothing;

  return (
    select least(credential.expires_at, ownership.expires_at)
    from private.private_support_questionnaire_credentials as credential
    join private.private_support_payment_ownership as ownership on ownership.draft_id = credential.draft_id
    where credential.purchase_id = target_purchase and credential.draft_id = target_draft
      and credential.stripe_livemode = p_livemode and credential.credential_hash = p_credential_hash
      and credential.consumed_at is null
      and least(credential.expires_at, ownership.expires_at) > clock_timestamp()
  );
end;
$$;

create function public.complete_private_support_questionnaire(
  p_credential_hash text, p_livemode boolean, p_answers jsonb, p_consent boolean
)
returns text
language plpgsql
security invoker
set search_path = ''
as $$
declare
  target_purchase uuid;
  previous_data jsonb;
  previous_completion timestamptz;
  consumed timestamptz;
  expiry timestamptz;
  completed timestamptz;
begin
  if p_consent is distinct from true or jsonb_typeof(p_answers) is distinct from 'object' then
    return 'invalid';
  end if;
  if not (p_answers ?& array['personalGoals', 'interests', 'supportPreferences'])
     or p_answers - array['personalGoals', 'interests', 'supportPreferences'] <> '{}'::jsonb
     or exists (
       select 1 from jsonb_each(p_answers) as answer
       where jsonb_typeof(answer.value) <> 'string' or length(answer.value #>> '{}') > 2000
     )
     or not exists (
       select 1 from jsonb_each_text(p_answers) as answer where answer.value ~ '[^[:space:]]'
     ) then
    return 'invalid';
  end if;

  select purchase.id, purchase.questionnaire_data, purchase.questionnaire_completed_at
    into target_purchase, previous_data, previous_completion
  from private.private_support_questionnaire_credentials as credential
  join public.private_support_purchases as purchase on purchase.id = credential.purchase_id
  where credential.credential_hash = p_credential_hash and credential.stripe_livemode = p_livemode
    and purchase.stripe_livemode = p_livemode
    and purchase.payment_status = 'paid' and purchase.payment_confirmed_at is not null
  for update of purchase;
  if target_purchase is null then return 'unauthorised'; end if;

  -- Re-read consumption after acquiring the purchase lock so concurrent
  -- requests observe the committed outcome of the winning submission.
  select credential.consumed_at, least(credential.expires_at, ownership.expires_at)
    into consumed, expiry
  from private.private_support_questionnaire_credentials as credential
  join private.private_support_payment_ownership as ownership on ownership.draft_id = credential.draft_id
  where credential.purchase_id = target_purchase and credential.credential_hash = p_credential_hash;

  completed := clock_timestamp();
  if expiry is null or expiry <= completed then return 'unauthorised'; end if;

  if previous_completion is not null or consumed is not null then
    if consumed = previous_completion and previous_data - 'consent' = p_answers then
      return 'completed';
    end if;
    return 'conflict';
  end if;

  update private.private_support_questionnaire_credentials
    set consumed_at = completed
    where purchase_id = target_purchase and consumed_at is null;
  if not found then return 'unauthorised'; end if;

  update public.private_support_purchases
    set questionnaire_data = p_answers || jsonb_build_object(
          'consent', jsonb_build_object('accepted', true, 'acceptedAt', completed, 'version', '2026-12-22.v1')
        ),
        questionnaire_completed_at = completed
    where id = target_purchase;

  return 'completed';
end;
$$;

revoke all on function public.issue_private_support_questionnaire_credential(text, text, text, boolean),
  public.complete_private_support_questionnaire(text, boolean, jsonb, boolean)
  from public, anon, authenticated;
grant execute on function public.issue_private_support_questionnaire_credential(text, text, text, boolean),
  public.complete_private_support_questionnaire(text, boolean, jsonb, boolean)
  to service_role;

notify pgrst, 'reload schema';

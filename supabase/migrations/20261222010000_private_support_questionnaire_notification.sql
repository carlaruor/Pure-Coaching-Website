alter table public.private_support_purchases
  add column questionnaire_email_queued_at timestamptz,
  add column questionnaire_email_status text not null default 'pending'
    check (questionnaire_email_status in ('pending', 'sent', 'failed')),
  add column questionnaire_email_attempt_count smallint not null default 0
    check (questionnaire_email_attempt_count between 0 and 3),
  add column questionnaire_email_last_attempt_at timestamptz,
  add column questionnaire_email_sent_at timestamptz,
  add column questionnaire_email_provider_id text
    check (questionnaire_email_provider_id ~ '^[0-9a-f]{8}(-[0-9a-f]{4}){3}-[0-9a-f]{12}$'),
  add column questionnaire_email_retryable boolean not null default false,
  add column questionnaire_email_template_version smallint
    check (questionnaire_email_template_version = 1),
  add constraint private_support_questionnaire_email_sent_consistent
    check ((questionnaire_email_status = 'sent') = (questionnaire_email_sent_at is not null)
       and (questionnaire_email_status = 'sent') = (questionnaire_email_provider_id is not null));

-- Completion consumes the credential before updating the purchase. Queue
-- only that transition, in the same transaction. Historical rows stay NULL.
create function private.queue_private_support_questionnaire_notification()
returns trigger
language plpgsql
security invoker
set search_path = ''
as $$
begin
  if new.payment_status = 'paid' and new.payment_confirmed_at is not null
     and exists (
       select 1 from private.private_support_questionnaire_credentials as credential
       where credential.purchase_id = new.id
         and credential.stripe_livemode = new.stripe_livemode
         and credential.consumed_at = new.questionnaire_completed_at
     ) then
    new.questionnaire_email_queued_at := new.questionnaire_completed_at;
  end if;
  return new;
end;
$$;

revoke all on function private.queue_private_support_questionnaire_notification() from public, anon, authenticated;
grant execute on function private.queue_private_support_questionnaire_notification() to service_role;

create trigger queue_private_support_questionnaire_notification
  before update of questionnaire_completed_at on public.private_support_purchases
  for each row
  when (old.questionnaire_completed_at is null and new.questionnaire_completed_at is not null)
  execute function private.queue_private_support_questionnaire_notification();

create function public.claim_private_support_questionnaire_notification(
  p_livemode boolean,
  p_credential_hash text default null,
  p_purchase_id uuid default null
)
returns jsonb
language sql
security invoker
set search_path = ''
as $$
  update public.private_support_purchases as purchase
    set questionnaire_email_attempt_count = purchase.questionnaire_email_attempt_count + 1,
        questionnaire_email_last_attempt_at = statement_timestamp(),
        questionnaire_email_status = 'pending',
        questionnaire_email_retryable = true,
        questionnaire_email_template_version = coalesce(purchase.questionnaire_email_template_version, 1)
    where (p_credential_hash is null) <> (p_purchase_id is null)
      and (purchase.id = p_purchase_id or exists (
        select 1 from private.private_support_questionnaire_credentials as credential
        join private.private_support_payment_ownership as ownership on ownership.draft_id = credential.draft_id
        where credential.purchase_id = purchase.id
          and credential.credential_hash = p_credential_hash
          and credential.stripe_livemode = p_livemode
          and credential.consumed_at = purchase.questionnaire_completed_at
          and least(credential.expires_at, ownership.expires_at) > statement_timestamp()
      ))
      and purchase.stripe_livemode = p_livemode
      and purchase.stripe_checkout_reference is not null
      and purchase.payment_status = 'paid'
      and purchase.payment_confirmed_at is not null
      and purchase.questionnaire_completed_at is not null
      and purchase.questionnaire_email_status in ('pending', 'failed')
      and (purchase.questionnaire_email_attempt_count = 0 or purchase.questionnaire_email_retryable)
      and purchase.questionnaire_email_attempt_count < 3
      and (purchase.questionnaire_email_last_attempt_at is null
           or purchase.questionnaire_email_last_attempt_at <= statement_timestamp() - interval '2 minutes')
      and purchase.questionnaire_email_queued_at + interval '23 hours'
          > statement_timestamp() + interval '1 minute'
    returning jsonb_build_object(
      'id', purchase.id,
      'attempt', purchase.questionnaire_email_attempt_count,
      'templateVersion', purchase.questionnaire_email_template_version,
      'deadline', least(
        purchase.questionnaire_email_last_attempt_at + interval '2 minutes',
        purchase.questionnaire_email_queued_at + interval '23 hours'
      ),
      'purchaserFirstName', purchase.purchaser_first_name,
      'purchaserLastName', purchase.purchaser_last_name,
      'participantFirstName', purchase.participant_first_name,
      'participantLastName', purchase.participant_last_name,
      'packageName', purchase.package_name,
      'supportHours', purchase.session_count,
      'completedAt', purchase.questionnaire_completed_at,
      'livemode', purchase.stripe_livemode
    );
$$;

create function public.finish_private_support_questionnaire_notification(
  p_purchase_id uuid,
  p_attempt integer,
  p_provider_id text,
  p_retryable boolean
)
returns boolean
language sql
security invoker
set search_path = ''
as $$
  with finished as (
    update public.private_support_purchases as purchase
      set questionnaire_email_status = case when p_provider_id is null then 'failed' else 'sent' end,
          questionnaire_email_sent_at = case when p_provider_id is not null then statement_timestamp() end,
          questionnaire_email_provider_id = p_provider_id,
          questionnaire_email_retryable = p_provider_id is null and coalesce(p_retryable, false)
            and purchase.questionnaire_email_attempt_count < 3
            and purchase.questionnaire_email_queued_at + interval '23 hours' > statement_timestamp()
      where purchase.id = p_purchase_id
        and purchase.questionnaire_email_queued_at is not null
        and purchase.questionnaire_email_status = 'pending'
        and purchase.questionnaire_email_attempt_count = p_attempt
        and p_attempt between 1 and 3
        and (p_provider_id is null or p_provider_id ~ '^[0-9a-f]{8}(-[0-9a-f]{4}){3}-[0-9a-f]{12}$')
      returning 1
  )
  select exists(select 1 from finished);
$$;

revoke all on function public.claim_private_support_questionnaire_notification(boolean, text, uuid),
  public.finish_private_support_questionnaire_notification(uuid, integer, text, boolean)
  from public, anon, authenticated;
grant execute on function public.claim_private_support_questionnaire_notification(boolean, text, uuid),
  public.finish_private_support_questionnaire_notification(uuid, integer, text, boolean)
  to service_role;

notify pgrst, 'reload schema';

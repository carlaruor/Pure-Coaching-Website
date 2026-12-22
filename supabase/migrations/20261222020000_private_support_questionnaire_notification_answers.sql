alter table public.private_support_purchases
  drop constraint private_support_purchases_questionnaire_email_template_ve_check,
  add constraint private_support_questionnaire_email_template_version_allowed
    check (questionnaire_email_template_version in (1, 2));

create function public.claim_private_support_questionnaire_notification_v2(
  p_livemode boolean,
  p_credential_hash text default null,
  p_purchase_id uuid default null,
  p_max_template_version integer default 2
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
        questionnaire_email_template_version = case
          when purchase.questionnaire_email_attempt_count = 0 then p_max_template_version
          else coalesce(purchase.questionnaire_email_template_version, 1)
        end
    where p_max_template_version in (1, 2)
      and coalesce(purchase.questionnaire_email_template_version, 1) <= p_max_template_version
      and (p_credential_hash is null) <> (p_purchase_id is null)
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
    ) || case when purchase.questionnaire_email_template_version = 2 then jsonb_build_object(
      'personalGoals', purchase.questionnaire_data ->> 'personalGoals',
      'interests', purchase.questionnaire_data ->> 'interests',
      'supportPreferences', purchase.questionnaire_data ->> 'supportPreferences'
    ) else '{}'::jsonb end;
$$;

-- Old senders can finish template 1 deliveries during rollout. They cannot
-- claim template 2 deliveries or retrieve questionnaire answers.
create or replace function public.claim_private_support_questionnaire_notification(
  p_livemode boolean,
  p_credential_hash text default null,
  p_purchase_id uuid default null
)
returns jsonb
language sql
security invoker
set search_path = ''
as $$
  select public.claim_private_support_questionnaire_notification_v2(
    p_livemode, p_credential_hash, p_purchase_id, 1
  );
$$;

revoke all on function public.claim_private_support_questionnaire_notification_v2(boolean, text, uuid, integer)
  from public, anon, authenticated;
grant execute on function public.claim_private_support_questionnaire_notification_v2(boolean, text, uuid, integer)
  to service_role;

notify pgrst, 'reload schema';

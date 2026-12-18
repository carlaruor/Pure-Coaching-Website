-- A NULL version with a prior attempt identifies a pre-migration payload.
alter table public.private_support_purchases
  add column email_template_version smallint check (email_template_version in (1, 2));

create function public.claim_private_support_purchase_notification_v2(
  p_livemode boolean,
  p_session_id text default null,
  p_purchase_id uuid default null,
  p_max_template_version integer default 2
)
returns jsonb
language sql
security invoker
set search_path = ''
as $$
  update public.private_support_purchases as purchase
    set email_attempt_count = purchase.email_attempt_count + 1,
        email_last_attempt_at = statement_timestamp(),
        email_status = 'pending',
        email_retryable = true,
        email_template_version = case
          when purchase.email_attempt_count = 0 then p_max_template_version
          else coalesce(purchase.email_template_version, 1)
        end
    where p_max_template_version in (1, 2)
      and coalesce(purchase.email_template_version, 1) <= p_max_template_version
      and (p_session_id is null) <> (p_purchase_id is null)
      and (purchase.stripe_checkout_session_id = p_session_id or purchase.id = p_purchase_id)
      and purchase.stripe_livemode = p_livemode
      and purchase.stripe_checkout_reference is not null
      and purchase.payment_status = 'paid'
      and purchase.email_status in ('pending', 'failed')
      and (purchase.email_attempt_count = 0 or purchase.email_retryable)
      and purchase.email_attempt_count < 3
      and (purchase.email_last_attempt_at is null
           or purchase.email_last_attempt_at <= statement_timestamp() - interval '2 minutes')
      and purchase.email_notification_queued_at + interval '23 hours'
          > statement_timestamp() + interval '1 minute'
    returning jsonb_build_object(
      'id', purchase.id,
      'templateVersion', purchase.email_template_version,
      'attempt', purchase.email_attempt_count,
      'deadline', least(
        purchase.email_last_attempt_at + interval '2 minutes',
        purchase.email_notification_queued_at + interval '23 hours'
      ),
      'firstName', purchase.purchaser_first_name,
      'lastName', purchase.purchaser_last_name,
      'email', purchase.purchaser_email,
      'phone', purchase.purchaser_phone,
      'packageName', purchase.package_name,
      'sessionCount', purchase.session_count,
      'amountCents', purchase.total_amount_cents,
      'currency', purchase.currency,
      'paymentStatus', purchase.payment_status,
      'livemode', purchase.stripe_livemode,
      'days', purchase.booking_data -> 'days',
      'time', purchase.booking_data -> 'time'
    ) || case when purchase.email_template_version = 2 then jsonb_build_object(
      'purchaserIsParticipant', purchase.purchaser_is_participant,
      'participantFirstName', purchase.participant_first_name,
      'participantLastName', purchase.participant_last_name
    ) else '{}'::jsonb end;
$$;

-- Old senders continue using template 1 and cannot consume attempts for
-- purchases already claimed with template 2.
create or replace function public.claim_private_support_purchase_notification(
  p_livemode boolean,
  p_session_id text default null,
  p_purchase_id uuid default null
)
returns jsonb
language sql
security invoker
set search_path = ''
as $$
  select public.claim_private_support_purchase_notification_v2(
    p_livemode, p_session_id, p_purchase_id, 1
  );
$$;

revoke all on function public.claim_private_support_purchase_notification_v2(boolean, text, uuid, integer)
  from public, anon, authenticated;
grant execute on function public.claim_private_support_purchase_notification_v2(boolean, text, uuid, integer)
  to service_role;

notify pgrst, 'reload schema';

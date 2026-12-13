-- Existing purchases keep NULL eligibility, including on repeated deliveries.
alter table public.private_support_purchases
  add column email_notification_queued_at timestamptz;
alter table public.private_support_purchases
  alter column email_notification_queued_at set default now();

create function public.claim_private_support_purchase_notification(
  p_livemode boolean,
  p_session_id text default null,
  p_purchase_id uuid default null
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
        email_retryable = true
    where (p_session_id is null) <> (p_purchase_id is null)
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
    );
$$;

create function public.finish_private_support_purchase_notification(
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
      set email_status = case when p_provider_id is null then 'failed' else 'sent' end,
          email_sent_at = case when p_provider_id is not null then statement_timestamp() end,
          email_provider_id = p_provider_id,
          email_retryable = p_provider_id is null and coalesce(p_retryable, false)
            and purchase.email_attempt_count < 3
            and purchase.email_notification_queued_at + interval '23 hours' > statement_timestamp()
      where purchase.id = p_purchase_id
        and purchase.email_notification_queued_at is not null
        and purchase.email_status = 'pending'
        and purchase.email_attempt_count = p_attempt
        and p_attempt between 1 and 3
        and (p_provider_id is null or p_provider_id ~ '^[0-9a-f]{8}(-[0-9a-f]{4}){3}-[0-9a-f]{12}$')
      returning 1
  )
  select exists(select 1 from finished);
$$;

revoke all on function public.claim_private_support_purchase_notification(boolean, text, uuid)
  from public, anon, authenticated;
revoke all on function public.finish_private_support_purchase_notification(uuid, integer, text, boolean)
  from public, anon, authenticated;
grant execute on function public.claim_private_support_purchase_notification(boolean, text, uuid)
  to service_role;
grant execute on function public.finish_private_support_purchase_notification(uuid, integer, text, boolean)
  to service_role;

notify pgrst, 'reload schema';

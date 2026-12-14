-- Unknown participant identity is represented by three NULLs.
alter table public.private_support_purchases
  add column purchaser_is_participant boolean,
  add column participant_first_name text,
  add column participant_last_name text,
  add constraint private_support_purchases_participant_identity_consistent
    check (
      (
        purchaser_is_participant is null
        and participant_first_name is null
        and participant_last_name is null
      )
      or (
        purchaser_is_participant is not null
        and participant_first_name is not null
        and participant_last_name is not null
        and participant_first_name ~ '[^[:space:]]'
        and participant_last_name ~ '[^[:space:]]'
        and length(btrim(participant_first_name)) between 1 and 100
        and length(btrim(participant_last_name)) between 1 and 100
        and (
          not purchaser_is_participant
          or (
            participant_first_name collate "C" = purchaser_first_name collate "C"
            and participant_last_name collate "C" = purchaser_last_name collate "C"
          )
        )
      )
    );

notify pgrst, 'reload schema';

-- ==============================================================================
-- HIROTO AI v1.1 — Remove PASS (0U) System & Enforce Mandatory Every-Period Signals
-- Migration: 20261127000000_remove_pass_mandatory_signals.sql
-- ==============================================================================

-- 1. Update partial index to track all real directional signals (BIG / SMALL)
drop index if exists public.idx_global_signals_active_bets_wingo;
create index if not exists idx_global_signals_active_bets_wingo
    on public.global_signals (issue_number desc)
    where issue_number like '20%' and predicted_type in ('BIG', 'SMALL');

-- 2. Auto-maintain outcome_win for every settled directional signal
create or replace function public.trg_settle_global_signals_meta()
returns trigger
language plpgsql
security definer
as $$
declare
    v_actual text;
    v_pred text;
begin
    if new.actual_number is not null then
        v_actual := case when new.actual_number >= 5 then 'big' else 'small' end;
        new.actual_result := v_actual;
    elsif new.actual_result is not null then
        v_actual := lower(trim(new.actual_result));
    else
        v_actual := null;
    end if;

    if v_actual in ('big', 'small') then
        if new.settled_at is null then
            new.settled_at := now();
        end if;
        v_pred := upper(coalesce(new.predicted_type, ''));
        if v_pred not in ('BIG', 'SMALL') then
            new.outcome_win := null;
        else
            new.outcome_win := (v_pred = upper(v_actual));
        end if;
    else
        new.outcome_win := null;
    end if;

    return new;
end;
$$;

-- 3. Remove PASS bypass in token consumption & authorization RPCs
create or replace function public.consume_prediction_token(
    p_license_key text,
    p_device_id text,
    p_period text,
    p_prediction_type text default null
)
returns json
language plpgsql
security definer
as $$
declare
    v_user record;
    v_already_consumed boolean;
    v_resolved_pred text;
begin
    select * into v_user
    from public.user_profiles
    where license_key = upper(trim(p_license_key))
    for update;

    if not found then
        return json_build_object('success', false, 'error', 'KEY_NOT_FOUND');
    end if;

    if v_user.active_device_id is not null and v_user.active_device_id <> p_device_id then
        return json_build_object(
            'success', false,
            'error', 'DEVICE_MISMATCH',
            'message', 'Your account has been accessed from another device.'
        );
    end if;

    select exists (
        select 1 from public.token_ledger
        where license_key = upper(trim(p_license_key))
          and period_number = p_period
    ) into v_already_consumed;

    if v_already_consumed then
        return json_build_object(
            'success', true,
            'deducted', 0,
            'tokens_balance', v_user.tokens_balance,
            'message', 'Period already unlocked'
        );
    end if;

    if v_user.tokens_balance < 1 then
        return json_build_object(
            'success', false,
            'error', 'INSUFFICIENT_TOKENS',
            'tokens_balance', 0,
            'message', 'Your token balance is empty. Recharge tokens to view next prediction.'
        );
    end if;

    select predicted_type into v_resolved_pred
    from public.global_signals
    where issue_number = p_period;

    if v_resolved_pred is null or upper(v_resolved_pred) not in ('BIG', 'SMALL') then
        v_resolved_pred := nullif(upper(trim(coalesce(p_prediction_type, ''))), '');
    end if;

    update public.user_profiles
    set
        tokens_balance = tokens_balance - 1,
        last_active_at = now(),
        updated_at = now()
    where license_key = upper(trim(p_license_key))
    returning * into v_user;

    insert into public.token_ledger (license_key, period_number, prediction_type, tokens_deducted, device_id)
    values (upper(trim(p_license_key)), p_period, coalesce(v_resolved_pred, 'SIGNAL'), 1, p_device_id);

    return json_build_object(
        'success', true,
        'deducted', 1,
        'tokens_balance', v_user.tokens_balance
    );
end;
$$;

create or replace function public.get_authorized_prediction(
    p_license_key text,
    p_device_id text,
    p_period text
)
returns json
language plpgsql
security definer
as $$
declare
    v_user record;
    v_signal record;
    v_already_consumed boolean;
    v_prediction_type text;
begin
    select * into v_user
    from public.user_profiles
    where license_key = upper(trim(p_license_key))
      and status = 'active'
    for update;

    if not found then
        return json_build_object('success', false, 'error', 'INVALID_LICENSE', 'message', 'Invalid or inactive license key');
    end if;

    if v_user.active_device_id is not null and v_user.active_device_id <> p_device_id then
        return json_build_object('success', false, 'error', 'DEVICE_MISMATCH', 'message', 'Key is active on another device');
    end if;

    select * into v_signal
    from public.global_signals
    where issue_number = p_period;

    if v_signal.issue_number is null or v_signal.predicted_type is null then
        return json_build_object(
            'success', true,
            'status', 'SYNCING',
            'tokens_balance', v_user.tokens_balance,
            'signal', null
        );
    end if;

    select exists (
        select 1 from public.token_ledger
        where license_key = upper(trim(p_license_key))
          and period_number = p_period
    ) into v_already_consumed;

    if not v_already_consumed then
        if v_user.tokens_balance < 1 then
            return json_build_object(
                'success', false,
                'error', 'INSUFFICIENT_TOKENS',
                'tokens_balance', 0,
                'message', 'Token balance empty'
            );
        end if;

        update public.user_profiles
        set tokens_balance = tokens_balance - 1,
            last_active_at = now(),
            updated_at = now()
        where license_key = upper(trim(p_license_key))
        returning * into v_user;

        v_prediction_type := v_signal.predicted_type;
        insert into public.token_ledger (license_key, period_number, prediction_type, tokens_deducted, device_id)
        values (upper(trim(p_license_key)), p_period, v_prediction_type, 1, p_device_id);
    end if;

    return json_build_object(
        'success', true,
        'status', 'UNLOCKED',
        'tokens_balance', v_user.tokens_balance,
        'signal', row_to_json(v_signal)
    );
end;
$$;

-- 4. Purge any unsettled legacy PASS / 0U rows so active periods always emit real signals
delete from public.global_signals
where actual_number is null
  and (upper(coalesce(predicted_type, '')) = 'PASS' or coalesce(stake_units, '') = '0U');

grant execute on function public.consume_prediction_token(text, text, text, text) to anon, authenticated, service_role;
grant execute on function public.get_authorized_prediction(text, text, text) to anon, authenticated, service_role;

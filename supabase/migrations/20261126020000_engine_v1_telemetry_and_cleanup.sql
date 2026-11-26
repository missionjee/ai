-- ==============================================================================
-- HIROTO v1 — Closed-Loop Telemetry, Signal Hygiene, Drift Persistence & Admin RPCs
-- Migration: 20261126020000_engine_v1_telemetry_and_cleanup.sql
-- ==============================================================================

-- 1. Extend global_signals with diagnostic, calibration, and outcome tracking columns
alter table public.global_signals
    add column if not exists calibrated_p numeric(6,4),
    add column if not exists hurst_exponent numeric(5,3),
    add column if not exists shannon_entropy numeric(5,3),
    add column if not exists moe_expert text,
    add column if not exists active_submodels jsonb,
    add column if not exists outcome_win boolean,
    add column if not exists settled_at timestamptz;

alter table public.global_signals
    alter column engine_version set default 'v1';

-- 2. Auto-maintain outcome_win and settled_at when draws settle or insert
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
        if coalesce(new.stake_units, '1U') = '0U' or v_pred not in ('BIG', 'SMALL') then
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

drop trigger if exists trg_global_signals_settle_meta on public.global_signals;
create trigger trg_global_signals_settle_meta
before insert or update on public.global_signals
for each row
execute function public.trg_settle_global_signals_meta();

-- 3. Persistent Closed-Loop Engine Telemetry Table (service_role strictly)
create table if not exists public.engine_telemetry (
    id text primary key,
    submodel_state jsonb not null default '{}'::jsonb,
    feature_weights jsonb not null default '{}'::jsonb,
    rolling_metrics jsonb not null default '{}'::jsonb,
    last_evaluated_issue text,
    updated_at timestamptz default now()
);

insert into public.engine_telemetry (id, submodel_state, feature_weights, rolling_metrics, last_evaluated_issue)
values (
    'engine_v1_global',
    '{}'::jsonb,
    '{}'::jsonb,
    '{"activeWins30":0,"activeTotal30":0,"activeWinRate30":0.5,"passWins30":0,"passTotal30":0,"brierEma":0.25,"cusumDrift":0,"driftMode":false,"consecutiveActiveLosses":0}'::jsonb,
    null
)
on conflict (id) do nothing;

-- 4. Admin Audit Log Table (service_role strictly)
create table if not exists public.admin_audit_logs (
    id bigserial primary key,
    action text not null,
    target_key text,
    details jsonb default '{}'::jsonb,
    created_at timestamptz default now()
);

-- 5. Initial Data Hygiene: Remove stray non-WinGo rows & dead legacy fallback placeholders
delete from public.global_signals
where issue_number not like '20%';

delete from public.global_signals
where actual_number is null
  and actual_result is null
  and (
      created_at < now() - interval '2 hours'
      or (strategy = 'Active Meta-Learner' and confidence = 58)
  );

-- Backfill outcome_win & settled_at on all existing settled rows
update public.global_signals
set settled_at = coalesce(settled_at, created_at, now()),
    outcome_win = case
        when coalesce(stake_units, '1U') = '0U' or upper(coalesce(predicted_type, '')) not in ('BIG', 'SMALL') then null
        else (
            upper(predicted_type) = upper(
                case
                    when actual_number is not null then (case when actual_number >= 5 then 'big' else 'small' end)
                    else coalesce(actual_result, '')
                end
            )
        )
    end
where issue_number like '20%'
  and (actual_number is not null or actual_result is not null);

-- 6. Smart Ring-Buffer Pruning: Always evict stale unsettled placeholders before oldest settled rounds
create or replace function public.prune_global_signals()
returns trigger
language plpgsql
security definer
as $$
declare
    v_cutoff_issue text;
    v_count integer;
begin
    if not pg_try_advisory_xact_lock(749201) then
        return new;
    end if;

    delete from public.global_signals
    where issue_number not like '20%';

    delete from public.global_signals
    where actual_number is null
      and actual_result is null
      and created_at < now() - interval '2 hours';

    select count(*) into v_count
    from public.global_signals
    where issue_number like '20%';

    if v_count > 5000 then
        select issue_number into v_cutoff_issue
        from public.global_signals
        where issue_number like '20%'
        order by issue_number desc
        offset 5000 limit 1;

        if v_cutoff_issue is not null then
            delete from public.global_signals
            where issue_number like '20%'
              and issue_number < v_cutoff_issue;
        end if;
    end if;
    return new;
end;
$$;

drop trigger if exists trigger_prune_global_signals on public.global_signals;
create trigger trigger_prune_global_signals
after insert on public.global_signals
for each statement
execute function public.prune_global_signals();

-- 7. Ensure token_ledger prediction_type resolves from global_signals cleanly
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

    if v_resolved_pred is null or upper(v_resolved_pred) not in ('BIG', 'SMALL', 'PASS') then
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

-- 8. Admin RPCs (service_role exclusively)
create or replace function public.admin_create_license_key(
    p_license_key text,
    p_tokens integer default 100,
    p_expires_days integer default 30,
    p_role text default 'user'
)
returns json
language plpgsql
security definer
as $$
declare
    v_key text;
    v_expires timestamptz;
    v_row record;
begin
    v_key := upper(trim(p_license_key));
    if v_key is null or length(v_key) < 4 then
        return json_build_object('success', false, 'error', 'INVALID_KEY');
    end if;

    v_expires := case
        when p_expires_days is null or p_expires_days <= 0 then null
        else now() + make_interval(days => p_expires_days)
    end;

    insert into public.user_profiles (license_key, tokens_balance, status, role, expires_at)
    values (v_key, greatest(0, coalesce(p_tokens, 100)), 'active', coalesce(nullif(trim(p_role), ''), 'user'), v_expires)
    returning * into v_row;

    insert into public.admin_audit_logs (action, target_key, details)
    values ('CREATE_KEY', v_key, jsonb_build_object('tokens', v_row.tokens_balance, 'expires_days', p_expires_days, 'role', v_row.role));

    return json_build_object('success', true, 'profile', row_to_json(v_row));
exception when unique_violation then
    return json_build_object('success', false, 'error', 'KEY_ALREADY_EXISTS');
end;
$$;

create or replace function public.admin_reset_device_lock(p_license_key text)
returns json
language plpgsql
security definer
as $$
declare
    v_key text;
begin
    v_key := upper(trim(p_license_key));
    update public.user_profiles
    set active_device_id = null,
        device_name = null,
        updated_at = now()
    where license_key = v_key;

    if not found then
        return json_build_object('success', false, 'error', 'KEY_NOT_FOUND');
    end if;

    insert into public.admin_audit_logs (action, target_key, details)
    values ('RESET_DEVICE_LOCK', v_key, '{}'::jsonb);

    return json_build_object('success', true, 'license_key', v_key);
end;
$$;

create or replace function public.admin_set_license_status(
    p_license_key text,
    p_status text
)
returns json
language plpgsql
security definer
as $$
declare
    v_key text;
    v_status text;
begin
    v_key := upper(trim(p_license_key));
    v_status := lower(trim(coalesce(p_status, 'active')));
    if v_status not in ('active', 'suspended', 'revoked') then
        return json_build_object('success', false, 'error', 'INVALID_STATUS');
    end if;

    update public.user_profiles
    set status = v_status,
        updated_at = now()
    where license_key = v_key;

    if not found then
        return json_build_object('success', false, 'error', 'KEY_NOT_FOUND');
    end if;

    insert into public.admin_audit_logs (action, target_key, details)
    values ('SET_STATUS', v_key, jsonb_build_object('status', v_status));

    return json_build_object('success', true, 'license_key', v_key, 'status', v_status);
end;
$$;

-- RLS Policies & Strict Grants on new tables and functions
alter table public.engine_telemetry enable row level security;
alter table public.admin_audit_logs enable row level security;

drop policy if exists "Service role full access on engine_telemetry" on public.engine_telemetry;
create policy "Service role full access on engine_telemetry" on public.engine_telemetry
    for all using (auth.role() = 'service_role') with check (auth.role() = 'service_role');

drop policy if exists "Service role full access on admin_audit_logs" on public.admin_audit_logs;
create policy "Service role full access on admin_audit_logs" on public.admin_audit_logs
    for all using (auth.role() = 'service_role') with check (auth.role() = 'service_role');

revoke all on public.engine_telemetry, public.admin_audit_logs from anon, authenticated;
grant all on public.engine_telemetry, public.admin_audit_logs to service_role;
grant usage, select on sequence public.admin_audit_logs_id_seq to service_role;

revoke execute on function public.admin_create_license_key(text, integer, integer, text) from anon, authenticated;
grant execute on function public.admin_create_license_key(text, integer, integer, text) to service_role;

revoke execute on function public.admin_reset_device_lock(text) from anon, authenticated;
grant execute on function public.admin_reset_device_lock(text) to service_role;

revoke execute on function public.admin_set_license_status(text, text) from anon, authenticated;
grant execute on function public.admin_set_license_status(text, text) to service_role;

-- ==============================================================================
-- HIROTO AI — IDEMPOTENT ONE-SHOT PRODUCTION SETUP & SECURITY HARDENING SCRIPT
-- Project Ref: fvmbqikdomcjalladwmz
--
-- IMPORTANT BEFORE CLICKING RUN:
--   Add Secret `SUPABASE_SECRET_KEY` (= Supabase service_role / secret key)
--   to Cloudflare Worker `hiroto-engine-worker` FIRST so the 24/7 Worker
--   keeps write permissions when direct anonymous REST access is revoked below.
--
-- Safe to run once cleanly (or re-run safely) in Supabase SQL Editor.
-- ==============================================================================

create extension if not exists "uuid-ossp";

-- 1. TABLES & INDEXES
create table if not exists public.user_profiles (
    id uuid primary key default gen_random_uuid(),
    license_key text unique not null,
    tokens_balance integer not null default 100 check (tokens_balance >= 0),
    active_device_id text,
    device_name text,
    last_login_at timestamptz default now(),
    last_active_at timestamptz default now(),
    role text not null default 'user',
    status text not null default 'active',
    expires_at timestamptz default (now() + interval '30 days'),
    created_at timestamptz default now(),
    updated_at timestamptz default now()
);

create index if not exists idx_profiles_license on public.user_profiles (license_key);
create index if not exists idx_profiles_device on public.user_profiles (active_device_id);

create table if not exists public.token_ledger (
    id bigserial primary key,
    license_key text not null,
    period_number text not null,
    prediction_type text,
    tokens_deducted integer not null default 1,
    device_id text not null,
    created_at timestamptz default now()
);

create index if not exists idx_ledger_license on public.token_ledger (license_key);
create index if not exists idx_ledger_period on public.token_ledger (period_number);

create table if not exists public.global_signals (
    issue_number text primary key,
    predicted_type text not null,
    confidence integer not null,
    status text not null,
    lucky_digits integer[] default '{}',
    stake_units text default '1U',
    strategy text,
    reason text,
    big_prob integer default 50,
    small_prob integer default 50,
    regime text default 'balanced',
    pattern text default 'Standard',
    is_sniper boolean default false,
    engine_version text default 'v1',
    actual_result text,
    actual_number integer,
    calibrated_p numeric(6,4),
    hurst_exponent numeric(5,3),
    shannon_entropy numeric(5,3),
    moe_expert text,
    active_submodels jsonb,
    outcome_win boolean,
    settled_at timestamptz,
    created_at timestamptz default now()
);

create table if not exists public.engine_telemetry (
    id text primary key,
    submodel_state jsonb not null default '{}'::jsonb,
    feature_weights jsonb not null default '{}'::jsonb,
    rolling_metrics jsonb not null default '{}'::jsonb,
    last_evaluated_issue text,
    updated_at timestamptz default now()
);

create table if not exists public.admin_audit_logs (
    id bigserial primary key,
    action text not null,
    target_key text,
    details jsonb default '{}'::jsonb,
    created_at timestamptz default now()
);

create index if not exists idx_global_signals_issue on public.global_signals (issue_number desc);
create index if not exists idx_global_signals_settled_wingo
    on public.global_signals (issue_number desc)
    where actual_number is not null and issue_number like '20%';
create index if not exists idx_global_signals_active_bets_wingo
    on public.global_signals (issue_number desc)
    where issue_number like '20%' and stake_units <> '0U' and predicted_type is not null;
create index if not exists idx_global_signals_unsettled_wingo
    on public.global_signals (issue_number desc)
    where issue_number like '20%' and actual_number is null;

-- Add global_signals to realtime publication safely (skips if already added)
do $$
begin
    if not exists (
        select 1
        from pg_publication_tables
        where pubname = 'supabase_realtime'
          and schemaname = 'public'
          and tablename = 'global_signals'
    ) then
        alter publication supabase_realtime add table public.global_signals;
    end if;
end $$;

-- 2. ORPHAN CLEANUP & CASCADE FOREIGN KEY
delete from public.token_ledger
where license_key in (select license_key from public.user_profiles where status = 'deleted')
   or license_key not in (select license_key from public.user_profiles);

delete from public.user_profiles where status = 'deleted';

alter table public.token_ledger drop constraint if exists fk_token_ledger_license;
alter table public.token_ledger
    add constraint fk_token_ledger_license
    foreign key (license_key)
    references public.user_profiles (license_key)
    on delete cascade
    on update cascade;

-- 3. 5,000-ROUND WINGO RING-BUFFER PRUNING TRIGGER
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

-- 4. SECURITY-DEFINER AUTH, DEVICE LOCK & TOKEN RPCS
create or replace function public.auth_license_device(
    p_license_key text,
    p_device_id text,
    p_device_name text default 'Browser'
)
returns json
language plpgsql
security definer
as $$
declare
    v_user record;
begin
    select * into v_user
    from public.user_profiles
    where license_key = upper(trim(p_license_key))
    for update;

    if not found then
        return json_build_object(
            'success', false,
            'code', 'KEY_NOT_FOUND',
            'message', 'Invalid license key. Please check and retry.'
        );
    end if;

    if v_user.status = 'revoked' then
        return json_build_object(
            'success', false,
            'code', 'KEY_REVOKED',
            'message', 'This license key has been revoked by administration.'
        );
    end if;

    if v_user.expires_at is not null and v_user.expires_at < now() then
        return json_build_object(
            'success', false,
            'code', 'KEY_EXPIRED',
            'message', 'This license key has expired.'
        );
    end if;

    if v_user.active_device_id is not null and v_user.active_device_id <> p_device_id then
        return json_build_object(
            'success', false,
            'code', 'DEVICE_LOCKED',
            'message', 'This license key is already locked to another device. Ask an administrator to reset the device lock.'
        );
    end if;

    update public.user_profiles
    set
        active_device_id = p_device_id,
        device_name = coalesce(p_device_name, device_name),
        last_login_at = now(),
        last_active_at = now(),
        updated_at = now()
    where license_key = upper(trim(p_license_key))
    returning * into v_user;

    return json_build_object(
        'success', true,
        'license_key', v_user.license_key,
        'tokens_balance', v_user.tokens_balance,
        'active_device_id', v_user.active_device_id,
        'status', v_user.status,
        'expires_at', v_user.expires_at
    );
end;
$$;

create or replace function public.verify_single_device(
    p_license_key text,
    p_device_id text
)
returns json
language plpgsql
security definer
as $$
declare
    v_user record;
begin
    select * into v_user
    from public.user_profiles
    where license_key = upper(trim(p_license_key));

    if not found then
        return json_build_object('valid', false, 'reason', 'KEY_NOT_FOUND');
    end if;

    if v_user.status <> 'active' then
        return json_build_object('valid', false, 'reason', 'INACTIVE');
    end if;

    if v_user.active_device_id is not null and v_user.active_device_id <> p_device_id then
        return json_build_object(
            'valid', false,
            'reason', 'DEVICE_MISMATCH',
            'message', 'Session terminated. Your account was logged in from another device.'
        );
    end if;

    update public.user_profiles
    set last_active_at = now()
    where license_key = upper(trim(p_license_key));

    return json_build_object(
        'valid', true,
        'tokens_balance', v_user.tokens_balance
    );
end;
$$;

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

    select predicted_type into v_prediction_type
    from public.global_signals
    where issue_number = p_period;

    if v_prediction_type is null or upper(v_prediction_type) not in ('BIG', 'SMALL', 'PASS') then
        v_prediction_type := nullif(upper(trim(coalesce(p_prediction_type, ''))), '');
    end if;

    update public.user_profiles
    set
        tokens_balance = tokens_balance - 1,
        last_active_at = now(),
        updated_at = now()
    where license_key = upper(trim(p_license_key))
    returning * into v_user;

    insert into public.token_ledger (license_key, period_number, prediction_type, tokens_deducted, device_id)
    values (upper(trim(p_license_key)), p_period, coalesce(v_prediction_type, 'SIGNAL'), 1, p_device_id);

    return json_build_object(
        'success', true,
        'deducted', 1,
        'tokens_balance', v_user.tokens_balance
    );
end;
$$;

create or replace function public.credit_user_tokens(
    p_license_key text,
    p_token_amount integer
)
returns json
language plpgsql
security definer
as $$
declare
    v_new_balance integer;
begin
    update public.user_profiles
    set
        tokens_balance = tokens_balance + p_token_amount,
        updated_at = now()
    where license_key = upper(trim(p_license_key))
    returning tokens_balance into v_new_balance;

    if not found then
        return json_build_object('success', false, 'error', 'KEY_NOT_FOUND');
    end if;

    return json_build_object(
        'success', true,
        'new_balance', v_new_balance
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

    if coalesce(v_signal.stake_units, '1U') = '0U' then
        return json_build_object(
            'success', true,
            'status', 'UNLOCKED',
            'tokens_balance', v_user.tokens_balance,
            'signal', row_to_json(v_signal)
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

create or replace function public.get_recent_settled_signals(
    p_limit integer default 120
)
returns setof public.global_signals
language sql
security definer
stable
as $$
    select *
    from public.global_signals
    where issue_number like '20%'
      and actual_number is not null
    order by issue_number desc
    limit greatest(1, least(coalesce(p_limit, 120), 1000));
$$;

-- 5. LIFECYCLE PURGE TRIGGERS & ADMIN DELETE RPC
create or replace function public.on_license_key_hard_deleted()
returns trigger
language plpgsql
security definer
as $$
begin
    delete from public.token_ledger where license_key = old.license_key;
    return old;
end;
$$;

drop trigger if exists trg_cleanup_token_ledger on public.user_profiles;
create trigger trg_cleanup_token_ledger
after delete on public.user_profiles
for each row
execute function public.on_license_key_hard_deleted();

create or replace function public.on_license_key_status_changed()
returns trigger
language plpgsql
security definer
as $$
begin
    if new.status = 'deleted' then
        delete from public.token_ledger where license_key = new.license_key;
        delete from public.user_profiles where license_key = new.license_key;
    end if;
    return new;
end;
$$;

drop trigger if exists trg_purge_on_status_deleted on public.user_profiles;
create trigger trg_purge_on_status_deleted
after update of status on public.user_profiles
for each row
when (new.status = 'deleted')
execute function public.on_license_key_status_changed();

create or replace function public.delete_license_cascade(p_license_key text)
returns json
language plpgsql
security definer
as $$
declare
    v_key text;
    v_purged_ledger integer;
begin
    v_key := upper(trim(p_license_key));
    delete from public.token_ledger where license_key = v_key;
    get diagnostics v_purged_ledger = row_count;
    delete from public.user_profiles where license_key = v_key;
    return json_build_object(
        'success', true,
        'license_key', v_key,
        'ledger_rows_purged', v_purged_ledger,
        'message', 'License key and all associated historical data permanently scrubbed.'
    );
end;
$$;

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

-- 6. HARDENED RLS & GRANTS (Zero anonymous table access)
alter table public.user_profiles enable row level security;
alter table public.token_ledger enable row level security;
alter table public.global_signals enable row level security;
alter table public.engine_telemetry enable row level security;
alter table public.admin_audit_logs enable row level security;

drop policy if exists "Allow read access to user_profiles" on public.user_profiles;
drop policy if exists "Allow insert access to user_profiles" on public.user_profiles;
drop policy if exists "Allow update access to user_profiles" on public.user_profiles;
drop policy if exists "Allow delete access to user_profiles" on public.user_profiles;
drop policy if exists "Service role full access on user_profiles" on public.user_profiles;
create policy "Service role full access on user_profiles" on public.user_profiles
    for all using (auth.role() = 'service_role') with check (auth.role() = 'service_role');

drop policy if exists "Allow read access to token_ledger" on public.token_ledger;
drop policy if exists "Allow insert access to token_ledger" on public.token_ledger;
drop policy if exists "Allow delete access to token_ledger" on public.token_ledger;
drop policy if exists "Service role full access on token_ledger" on public.token_ledger;
create policy "Service role full access on token_ledger" on public.token_ledger
    for all using (auth.role() = 'service_role') with check (auth.role() = 'service_role');

drop policy if exists "Allow public read access to global_signals" on public.global_signals;
drop policy if exists "Allow service write access to global_signals" on public.global_signals;
drop policy if exists "Allow service update access to global_signals" on public.global_signals;
drop policy if exists "Service role full access on global_signals" on public.global_signals;
create policy "Service role full access on global_signals" on public.global_signals
    for all using (auth.role() = 'service_role') with check (auth.role() = 'service_role');

grant usage on schema public to anon, authenticated, service_role;
revoke all on public.user_profiles, public.token_ledger, public.global_signals, public.engine_telemetry, public.admin_audit_logs from anon, authenticated;
grant all on public.user_profiles, public.token_ledger, public.global_signals, public.engine_telemetry, public.admin_audit_logs to service_role;

revoke execute on function public.credit_user_tokens(text, integer) from anon, authenticated;
grant execute on function public.credit_user_tokens(text, integer) to service_role;

revoke execute on function public.delete_license_cascade(text) from anon, authenticated;
grant execute on function public.delete_license_cascade(text) to service_role;

revoke execute on function public.admin_create_license_key(text, integer, integer, text) from anon, authenticated;
grant execute on function public.admin_create_license_key(text, integer, integer, text) to service_role;

revoke execute on function public.admin_reset_device_lock(text) from anon, authenticated;
grant execute on function public.admin_reset_device_lock(text) to service_role;

revoke execute on function public.admin_set_license_status(text, text) from anon, authenticated;
grant execute on function public.admin_set_license_status(text, text) to service_role;

grant execute on function public.auth_license_device(text, text, text) to anon, authenticated, service_role;
grant execute on function public.verify_single_device(text, text) to anon, authenticated, service_role;
grant execute on function public.consume_prediction_token(text, text, text, text) to anon, authenticated, service_role;
grant execute on function public.get_authorized_prediction(text, text, text) to anon, authenticated, service_role;
grant execute on function public.get_recent_settled_signals(integer) to anon, authenticated, service_role;

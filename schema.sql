-- ==============================================================================
-- HIROTO AI — SUPABASE DATABASE SCHEMA
-- Project Ref: fvmbqikdomcjalladwmz
-- Features: 
--  1. License Key Authentication
--  2. Token Credit System (1 Token = 1 Prediction)
--  3. Single-Device Session Lock (Strict Anti-Multi-Device Sharing)
--  4. Token Audit Ledger
-- ==============================================================================

-- Enable UUID extension
create extension if not exists "uuid-ossp";

-- 1. USER PROFILES & LICENSES TABLE
create table if not exists public.user_profiles (
    id uuid primary key default gen_random_uuid(),
    license_key text unique not null,
    tokens_balance integer not null default 100 check (tokens_balance >= 0),
    active_device_id text,
    device_name text,
    last_login_at timestamptz default now(),
    last_active_at timestamptz default now(),
    role text not null default 'user',
    status text not null default 'active', -- 'active', 'suspended', 'revoked'
    expires_at timestamptz default (now() + interval '30 days'),
    created_at timestamptz default now(),
    updated_at timestamptz default now()
);

-- Index for instant key lookups
create index if not exists idx_profiles_license on public.user_profiles (license_key);
create index if not exists idx_profiles_device on public.user_profiles (active_device_id);

-- 2. TOKEN LEDGER (1 Token per prediction usage log)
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

-- 3. FUNCTION: Authenticate License & Bind Single Device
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
    where license_key = upper(trim(p_license_key));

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

    -- Bind device to user account (Single Device Enforcement)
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

-- 4. FUNCTION: Verify Single Device Active Session (Heartbeat)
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

    -- Strict single-device check
    if v_user.active_device_id is not null and v_user.active_device_id <> p_device_id then
        return json_build_object(
            'valid', false, 
            'reason', 'DEVICE_MISMATCH',
            'message', 'Session terminated. Your account was logged in from another device.'
        );
    end if;

    -- Update last active ping
    update public.user_profiles
    set last_active_at = now()
    where license_key = upper(trim(p_license_key));

    return json_build_object(
        'valid', true,
        'tokens_balance', v_user.tokens_balance
    );
end;
$$;

-- 5. FUNCTION: Deduct 1 Token per Prediction with Concurrency Lock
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
    -- 1. Verify single device lock
    select * into v_user 
    from public.user_profiles 
    where license_key = upper(trim(p_license_key))
    for update; -- Lock row for atomic token deduction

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

    -- 2. Avoid double charging the same period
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

    -- 3. Check token balance
    if v_user.tokens_balance < 1 then
        return json_build_object(
            'success', false,
            'error', 'INSUFFICIENT_TOKENS',
            'tokens_balance', 0,
            'message', 'Your token balance is empty. Recharge tokens to view next prediction.'
        );
    end if;

    -- 4. Deduct 1 token atomically
    update public.user_profiles
    set 
        tokens_balance = tokens_balance - 1,
        last_active_at = now(),
        updated_at = now()
    where license_key = upper(trim(p_license_key))
    returning * into v_user;

    -- 5. Record transaction in ledger
    insert into public.token_ledger (license_key, period_number, prediction_type, tokens_deducted, device_id)
    values (upper(trim(p_license_key)), p_period, p_prediction_type, 1, p_device_id);

    return json_build_object(
        'success', true,
        'deducted', 1,
        'tokens_balance', v_user.tokens_balance
    );
end;
$$;

-- 6. FUNCTION: Credit Tokens (Admin Utility)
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

-- 7. Row Level Security (RLS) & Hardened Security Policies
alter table public.user_profiles enable row level security;
alter table public.token_ledger enable row level security;

-- Drop legacy permissive policies
drop policy if exists "Allow read access to user_profiles" on public.user_profiles;
drop policy if exists "Allow insert access to user_profiles" on public.user_profiles;
drop policy if exists "Allow update access to user_profiles" on public.user_profiles;
drop policy if exists "Allow delete access to user_profiles" on public.user_profiles;

drop policy if exists "Allow read access to token_ledger" on public.token_ledger;
drop policy if exists "Allow insert access to token_ledger" on public.token_ledger;
drop policy if exists "Allow delete access to token_ledger" on public.token_ledger;

-- Strict service_role write/read access (users access only via SECURITY DEFINER RPCs)
create policy "Service role full access on user_profiles" on public.user_profiles 
    for all 
    using (auth.role() = 'service_role') 
    with check (auth.role() = 'service_role');

create policy "Service role full access on token_ledger" on public.token_ledger 
    for all 
    using (auth.role() = 'service_role') 
    with check (auth.role() = 'service_role');

-- Grant schema access
grant usage on schema public to anon, authenticated, service_role;
revoke all on public.user_profiles, public.token_ledger from anon, authenticated;
grant all on all tables in schema public to service_role;

-- Grant execution ONLY to safe client RPCs
grant execute on function public.auth_license_device(text, text, text) to anon, authenticated, service_role;
grant execute on function public.verify_single_device(text, text) to anon, authenticated, service_role;
grant execute on function public.consume_prediction_token(text, text, text, text) to anon, authenticated, service_role;
grant execute on function public.get_authorized_prediction(text, text, text) to anon, authenticated, service_role;

-- Revoke dangerous admin RPC execution from anon and authenticated
revoke execute on function public.credit_user_tokens(text, integer) from anon, authenticated;
grant execute on function public.credit_user_tokens(text, integer) to service_role;

-- ==============================================================================
-- 8. CENTRAL 24/7 GLOBAL SIGNALS (Single Source of Truth for all connected users)
-- ==============================================================================
create table if not exists public.global_signals (
    issue_number text primary key,
    predicted_type text not null,          -- 'BIG' or 'SMALL'
    confidence integer not null,           -- 50 to 95
    status text not null,                  -- 'SNIPER', 'CLEARED', 'HOLD'
    lucky_digits integer[] default '{}',   -- e.g. [7, 8]
    stake_units text default '1U',         -- '0U', '1U', '2U'
    strategy text,                         -- Leading model name
    reason text,                           -- Signal justification
    big_prob integer default 50,
    small_prob integer default 50,
    regime text default 'balanced',
    pattern text default 'Standard',
    is_sniper boolean default false,
    engine_version text default 'gpt 6 astra',
    actual_result text,                    -- 'big' or 'small' (updated upon settlement)
    actual_number integer,                 -- 0 to 9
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

-- Realtime Publication for instant sub-second WebSocket broadcast to all apps
alter publication supabase_realtime add table public.global_signals;

-- Row Level Security (Restricted Access: Zero Direct Public Reads or Forged Writes)
alter table public.global_signals enable row level security;
drop policy if exists "Allow public read access to global_signals" on public.global_signals;
drop policy if exists "Allow service write access to global_signals" on public.global_signals;
drop policy if exists "Allow service update access to global_signals" on public.global_signals;

create policy "Allow service write access to global_signals" on public.global_signals 
    for insert 
    with check (auth.role() = 'service_role');

create policy "Allow service update access to global_signals" on public.global_signals 
    for update 
    using (auth.role() = 'service_role');

create policy "Service role full access on global_signals" on public.global_signals
    for all
    using (auth.role() = 'service_role')
    with check (auth.role() = 'service_role');

-- Revoke direct anon/authenticated table access: Scrapers CANNOT read global_signals directly via REST
revoke all on public.global_signals from anon, authenticated;
grant all on public.global_signals to service_role;

-- Auto-Pruning Trigger: Keeps strictly latest 5,000 WinGo ('20%') rounds without touching external records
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

-- ==============================================================================
-- 9. ZERO-LEAK RPC: Get Authorized Prediction with Atomic Token Deduction
-- ==============================================================================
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
    -- 1. Validate License Key
    select * into v_user
    from public.user_profiles
    where license_key = upper(trim(p_license_key))
      and status = 'active'
    for update;

    if not found then
        return json_build_object('success', false, 'error', 'INVALID_LICENSE', 'message', 'Invalid or inactive license key');
    end if;

    -- 2. Verify Single-Device Lock
    if v_user.active_device_id is not null and v_user.active_device_id <> p_device_id then
        return json_build_object('success', false, 'error', 'DEVICE_MISMATCH', 'message', 'Key is active on another device');
    end if;

    -- 3. Check target signal BEFORE deducting any user token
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

    -- 4. 0U [PASS] filter signals never deduct tokens
    if coalesce(v_signal.stake_units, '1U') = '0U' then
        return json_build_object(
            'success', true,
            'status', 'UNLOCKED',
            'tokens_balance', v_user.tokens_balance,
            'signal', row_to_json(v_signal)
        );
    end if;

    -- 5. Check if already unlocked for this period by this user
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

    -- 6. Return authorized signal and updated balance
    return json_build_object(
        'success', true,
        'status', 'UNLOCKED',
        'tokens_balance', v_user.tokens_balance,
        'signal', row_to_json(v_signal)
    );
end;
$$;

-- Safe historical settled draws RPC (never exposes active/unsettled signals)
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

grant execute on function public.get_recent_settled_signals(integer) to anon, authenticated, service_role;

-- ==============================================================================
-- 9. AUTOMATED CASCADE DELETION & STORAGE LIFECYCLE MANAGEMENT
-- ==============================================================================

-- A. Hard Delete Cascade Trigger (Fires when license is deleted)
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

-- B. Soft Delete Status Change Trigger (Fires when status is updated to 'deleted')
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

-- C. Atomic Administrative Purge RPC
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

revoke execute on function public.delete_license_cascade(text) from anon, authenticated;
grant execute on function public.delete_license_cascade(text) to service_role;

-- D. Foreign Key Constraint with ON DELETE CASCADE
alter table public.token_ledger
    drop constraint if exists fk_token_ledger_license;

alter table public.token_ledger
    add constraint fk_token_ledger_license
    foreign key (license_key)
    references public.user_profiles (license_key)
    on delete cascade
    on update cascade;


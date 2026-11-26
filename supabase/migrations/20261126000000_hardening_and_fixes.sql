-- ==============================================================================
-- HIROTO AI — Security Hardening, Non-Zero-Edge Settlement & Sync Fixes
--
-- IMPORTANT DEPLOYMENT ORDER:
--   BEFORE applying this migration to Supabase, configure the Cloudflare Worker
--   secret (`SUPABASE_SECRET_KEY` = service/secret key) on `hiroto-engine-worker`
--   so Worker writes/settlements on `global_signals` continue operating after
--   anonymous REST writes are revoked below.
-- ==============================================================================

-- 1. Partial indexes for fast WinGo hydration, recovery lookups, and unsettled sweeps (excludes unrelated keys like drona_*)
create index if not exists idx_global_signals_settled_wingo
    on public.global_signals (issue_number desc)
    where actual_number is not null and issue_number like '20%';

create index if not exists idx_global_signals_active_bets_wingo
    on public.global_signals (issue_number desc)
    where issue_number like '20%' and stake_units <> '0U' and predicted_type is not null;

create index if not exists idx_global_signals_unsettled_wingo
    on public.global_signals (issue_number desc)
    where issue_number like '20%' and actual_number is null;

-- 2. Fix FIFO Pruning Trigger: strictly scope to WinGo 20* rows so third-party rows
--    (e.g., drona_*) are never deleted or counted against the 5,000-round ring buffer.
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

-- 3. Enforce true single-device binding in auth_license_device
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

-- 4. Fix get_authorized_prediction: never deduct tokens when signal is missing (SYNCING)
--    or filtered to PASS (stake_units = '0U')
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

    -- Fetch target signal FIRST before charging tokens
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

    -- 0U PASS rounds never consume user tokens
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

-- 5. Safe Historical Settled Signals RPC (never exposes unsettled active signals to anonymous REST)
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

-- 6. Tighten RLS & Routine Privileges (zero direct anon table reads/mutations)
alter table public.user_profiles enable row level security;
alter table public.token_ledger enable row level security;
alter table public.global_signals enable row level security;

drop policy if exists "Allow read access to user_profiles" on public.user_profiles;
drop policy if exists "Allow insert access to user_profiles" on public.user_profiles;
drop policy if exists "Allow update access to user_profiles" on public.user_profiles;
drop policy if exists "Allow delete access to user_profiles" on public.user_profiles;
drop policy if exists "Service role full access on user_profiles" on public.user_profiles;

create policy "Service role full access on user_profiles" on public.user_profiles
    for all
    using (auth.role() = 'service_role')
    with check (auth.role() = 'service_role');

drop policy if exists "Allow read access to token_ledger" on public.token_ledger;
drop policy if exists "Allow insert access to token_ledger" on public.token_ledger;
drop policy if exists "Allow delete access to token_ledger" on public.token_ledger;
drop policy if exists "Service role full access on token_ledger" on public.token_ledger;

create policy "Service role full access on token_ledger" on public.token_ledger
    for all
    using (auth.role() = 'service_role')
    with check (auth.role() = 'service_role');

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

revoke all on public.user_profiles, public.token_ledger, public.global_signals from anon, authenticated;
grant all on public.user_profiles, public.token_ledger, public.global_signals to service_role;

revoke execute on function public.credit_user_tokens(text, integer) from anon, authenticated;
grant execute on function public.credit_user_tokens(text, integer) to service_role;

revoke execute on function public.delete_license_cascade(text) from anon, authenticated;
grant execute on function public.delete_license_cascade(text) to service_role;

grant execute on function public.auth_license_device(text, text, text) to anon, authenticated, service_role;
grant execute on function public.verify_single_device(text, text) to anon, authenticated, service_role;
grant execute on function public.consume_prediction_token(text, text, text, text) to anon, authenticated, service_role;
grant execute on function public.get_authorized_prediction(text, text, text) to anon, authenticated, service_role;
grant execute on function public.get_recent_settled_signals(integer) to anon, authenticated, service_role;

-- =============================================================================
-- Salonzoft · Migration 0024 · Per-user 4-digit PIN & terminal lock-screen switch
-- -----------------------------------------------------------------------------
-- Every tenant membership automatically receives a unique random 4-digit PIN
-- (0000–9999) per tenant. Staff can lock a shared POS terminal and unlock /
-- switch directly to any active member of the same tenant & branch using their
-- 4-digit PIN (authenticated via the `pin-unlock` Edge Function).
-- =============================================================================

create table public.member_pins (
  membership_id  uuid primary key,
  tenant_id      uuid not null,
  user_id        uuid not null references auth.users (id) on delete cascade,
  pin_code       text not null check (pin_code ~ '^[0-9]{4}$'),
  created_at     timestamptz not null default now(),
  updated_at     timestamptz not null default now(),
  unique (tenant_id, pin_code),
  foreign key (membership_id, tenant_id) references public.tenant_memberships (id, tenant_id) on delete cascade
);
create index member_pins_tenant_idx on public.member_pins (tenant_id);
create index member_pins_user_idx on public.member_pins (user_id);
create trigger member_pins_updated_at before update on public.member_pins
  for each row execute function app.set_updated_at();

alter table public.member_pins enable row level security;
revoke all on public.member_pins from anon, authenticated;
grant select on public.member_pins to authenticated;
grant all on public.member_pins to service_role;

-- Users can view their own PIN; managers with team.manage can view team PINs.
create policy member_pins_select on public.member_pins
  for select to authenticated
  using (
    user_id = (select auth.uid())
    or tenant_id in (select app.tenants_with_permission('team.manage'))
  );

-- Brute-force protection log for PIN unlocks (service-role only).
create table public.pin_unlock_attempts (
  id             bigint generated always as identity primary key,
  tenant_id      uuid not null references public.tenants (id) on delete cascade,
  actor_user_id  uuid references auth.users (id) on delete set null,
  succeeded      boolean not null default false,
  created_at     timestamptz not null default now()
);
create index pin_unlock_attempts_tenant_time_idx on public.pin_unlock_attempts (tenant_id, created_at desc);

alter table public.pin_unlock_attempts enable row level security;
revoke all on public.pin_unlock_attempts from anon, authenticated;
grant all on public.pin_unlock_attempts to service_role;

-- ---------------------------------------------------------------------------
-- Random 4-digit PIN generator (unique per tenant)
-- ---------------------------------------------------------------------------
create or replace function app.generate_unique_pin(p_tenant_id uuid)
returns text
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_pin text;
  v_try integer := 0;
begin
  perform 1 from public.tenants where id = p_tenant_id for update;

  loop
    v_try := v_try + 1;
    v_pin := lpad(floor(random() * 10000)::integer::text, 4, '0');
    exit when not exists (
      select 1 from public.member_pins
      where tenant_id = p_tenant_id and pin_code = v_pin
    );
    if v_try >= 200 then
      -- Deterministic fallback scan if random probes collide in a dense tenant.
      select lpad(g::text, 4, '0') into v_pin
      from generate_series(0, 9999) as g
      where not exists (
        select 1 from public.member_pins
        where tenant_id = p_tenant_id and pin_code = lpad(g::text, 4, '0')
      )
      limit 1;
      if v_pin is null then
        perform app.raise('PIN_POOL_EXHAUSTED', 'No available 4-digit PINs remain for this business');
      end if;
      exit;
    end if;
  end loop;

  return v_pin;
end;
$$;
revoke all on function app.generate_unique_pin(uuid) from public, anon, authenticated;

-- Auto-assign a random 4-digit PIN whenever a tenant membership is created.
create or replace function app.assign_member_pin()
returns trigger
language plpgsql
security definer
set search_path = ''
as $$
begin
  insert into public.member_pins (membership_id, tenant_id, user_id, pin_code)
  values (new.id, new.tenant_id, new.user_id, app.generate_unique_pin(new.tenant_id))
  on conflict (membership_id) do nothing;
  return new;
end;
$$;
revoke all on function app.assign_member_pin() from public, anon, authenticated;

create trigger tenant_memberships_assign_pin
  after insert on public.tenant_memberships
  for each row execute function app.assign_member_pin();

-- Backfill existing memberships.
do $$
declare
  r record;
begin
  for r in
    select m.id, m.tenant_id, m.user_id
    from public.tenant_memberships m
    where not exists (select 1 from public.member_pins p where p.membership_id = m.id)
  loop
    insert into public.member_pins (membership_id, tenant_id, user_id, pin_code)
    values (r.id, r.tenant_id, r.user_id, app.generate_unique_pin(r.tenant_id))
    on conflict (membership_id) do nothing;
  end loop;
end;
$$;

-- ---------------------------------------------------------------------------
-- RPC: regenerate a member's 4-digit PIN (self or team.manage)
-- ---------------------------------------------------------------------------
create or replace function public.regenerate_member_pin(p_membership_id uuid)
returns text
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_actor uuid := auth.uid();
  v_m record;
  v_pin text;
begin
  if v_actor is null then
    perform app.raise('UNAUTHENTICATED', 'Sign in first');
  end if;

  select id, tenant_id, user_id into v_m
  from public.tenant_memberships
  where id = p_membership_id;

  if not found then
    perform app.raise('NOT_FOUND', 'Member not found');
  end if;

  if v_m.user_id <> v_actor and not app.has_permission(v_m.tenant_id, 'team.manage') then
    perform app.raise('FORBIDDEN', 'You do not have permission to change this PIN');
  end if;

  v_pin := app.generate_unique_pin(v_m.tenant_id);

  insert into public.member_pins (membership_id, tenant_id, user_id, pin_code)
  values (v_m.id, v_m.tenant_id, v_m.user_id, v_pin)
  on conflict (membership_id) do update
    set pin_code = excluded.pin_code, updated_at = now();

  -- Audit the change without recording the PIN value itself.
  insert into public.audit_logs (tenant_id, actor_user_id, action, entity_type, entity_id)
  values (v_m.tenant_id, v_actor, 'member.pin_regenerated', 'tenant_membership', v_m.id);

  return v_pin;
end;
$$;
revoke all on function public.regenerate_member_pin(uuid) from public, anon;
grant execute on function public.regenerate_member_pin(uuid) to authenticated;

-- ---------------------------------------------------------------------------
-- Service-role RPC: resolve a 4-digit PIN on a locked terminal
-- Verifies:
--   1. The locked terminal's current user is an active member of p_tenant_id
--   2. Rate limit (max 10 failed attempts per 5 minutes per tenant)
--   3. The PIN belongs to an active member of the same tenant
--   4. If p_branch_id is given, the matched member has access to that branch
-- ---------------------------------------------------------------------------
create or replace function public.resolve_pin_login(
  p_tenant_id     uuid,
  p_actor_user_id uuid,
  p_pin           text,
  p_branch_id     uuid default null
)
returns jsonb
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_failed integer;
  v_target record;
  v_has_branch boolean;
begin
  if p_tenant_id is null or p_actor_user_id is null then
    perform app.raise('FORBIDDEN', 'Terminal is not authorized');
  end if;

  -- Confirm the locked terminal's session belongs to an active member of this tenant.
  if not exists (
    select 1 from public.tenant_memberships
    where tenant_id = p_tenant_id and user_id = p_actor_user_id and status = 'active'
  ) then
    perform app.raise('FORBIDDEN', 'Terminal is not authorized for this business');
  end if;

  -- Rate limit failed PIN attempts per tenant.
  select count(*) into v_failed
  from public.pin_unlock_attempts
  where tenant_id = p_tenant_id
    and not succeeded
    and created_at > now() - interval '5 minutes';

  if v_failed >= 10 then
    perform app.raise('PIN_RATE_LIMITED', 'Too many incorrect PIN attempts. Try again in a few minutes.');
  end if;

  if p_pin is null or p_pin !~ '^[0-9]{4}$' then
    insert into public.pin_unlock_attempts (tenant_id, actor_user_id, succeeded)
    values (p_tenant_id, p_actor_user_id, false);
    perform app.raise('INVALID_PIN', 'Invalid PIN');
  end if;

  select m.id as membership_id, m.user_id, m.is_owner, m.all_branches, u.email
  into v_target
  from public.member_pins mp
  join public.tenant_memberships m
    on m.id = mp.membership_id and m.tenant_id = mp.tenant_id
  join auth.users u on u.id = m.user_id
  where mp.tenant_id = p_tenant_id
    and mp.pin_code = p_pin
    and m.status = 'active';

  if not found or v_target.email is null then
    insert into public.pin_unlock_attempts (tenant_id, actor_user_id, succeeded)
    values (p_tenant_id, p_actor_user_id, false);
    perform app.raise('INVALID_PIN', 'Invalid PIN');
  end if;

  -- Enforce same-branch access when the terminal is locked on a specific branch.
  if p_branch_id is not null then
    v_has_branch := v_target.is_owner
      or v_target.all_branches
      or exists (
        select 1 from public.user_branch_access uba
        where uba.membership_id = v_target.membership_id
          and uba.tenant_id = p_tenant_id
          and uba.branch_id = p_branch_id
      );
    if not v_has_branch then
      insert into public.pin_unlock_attempts (tenant_id, actor_user_id, succeeded)
      values (p_tenant_id, p_actor_user_id, false);
      perform app.raise('PIN_WRONG_BRANCH', 'This PIN does not have access to the current branch');
    end if;
  end if;

  insert into public.pin_unlock_attempts (tenant_id, actor_user_id, succeeded)
  values (p_tenant_id, p_actor_user_id, true);

  -- Opportunistic cleanup of old attempt rows.
  delete from public.pin_unlock_attempts
  where tenant_id = p_tenant_id and created_at < now() - interval '1 day';

  insert into public.audit_logs (tenant_id, actor_user_id, action, entity_type, entity_id)
  values (p_tenant_id, p_actor_user_id, 'terminal.pin_unlock', 'auth_user', v_target.user_id);

  return jsonb_build_object(
    'user_id', v_target.user_id,
    'email', v_target.email,
    'same_user', v_target.user_id = p_actor_user_id
  );
end;
$$;
revoke all on function public.resolve_pin_login(uuid, uuid, text, uuid) from public, anon, authenticated;
grant execute on function public.resolve_pin_login(uuid, uuid, text, uuid) to service_role;

begin;

-- Coordinate the initial order with publishers while preserving all public snapshots.
lock table public.jobs_public_content in share row exclusive mode;

create table jobs_private.vacancy_display_order (
  singleton boolean primary key default true check (singleton),
  version bigint not null default 1 check (version > 0),
  vacancy_ids uuid[] not null
);

create table jobs_private.vacancy_display_order_audit (
  version bigint primary key,
  actor_user_id uuid not null,
  changed_at timestamptz not null default clock_timestamp(),
  previous_ids uuid[] not null,
  vacancy_ids uuid[] not null
);

alter table jobs_private.vacancy_display_order enable row level security;
alter table jobs_private.vacancy_display_order_audit enable row level security;
revoke all on jobs_private.vacancy_display_order, jobs_private.vacancy_display_order_audit
  from public, anon, authenticated, service_role;

create trigger jobs_vacancy_order_audit_append_only
  before update or delete on jobs_private.vacancy_display_order_audit
  for each row execute function jobs_private.reject_audit_change();
create trigger jobs_vacancy_order_audit_no_truncate
  before truncate on jobs_private.vacancy_display_order_audit
  for each statement execute function jobs_private.reject_audit_change();

insert into jobs_private.vacancy_display_order (vacancy_ids)
select coalesce(array_agg(id order by published_at desc, id), '{}'::uuid[])
from public.jobs_public_content
where kind = 'vacancy' and (expires_on is null or expires_on >= current_date);

-- Publication, withdrawal and archive already update the public projection in
-- their transactions. Serialize membership and ordering on the same state row.
create function jobs_private.sync_vacancy_display_order() returns trigger
language plpgsql security definer set search_path = '' as $$
declare removed_id uuid;
begin
  if tg_op = 'DELETE' then
    if old.kind = 'vacancy' then removed_id := old.id; end if;
  elsif new.kind = 'vacancy' and (new.expires_on is null or new.expires_on >= current_date) then
    if (case when tg_op = 'INSERT' then true
             else old.kind <> 'vacancy' or old.expires_on < current_date end) then
      update jobs_private.vacancy_display_order
      set vacancy_ids = array_append(array_remove(vacancy_ids, new.id), new.id),
          version = version + 1
      where singleton;
    end if;
  elsif tg_op = 'UPDATE' and old.kind = 'vacancy' then
    removed_id := old.id;
  end if;

  if removed_id is not null then
    update jobs_private.vacancy_display_order
    set vacancy_ids = array_remove(vacancy_ids, removed_id), version = version + 1
    where singleton and removed_id = any(vacancy_ids);
  end if;
  return null;
end;
$$;
revoke all on function jobs_private.sync_vacancy_display_order() from public, anon, authenticated, service_role;
create trigger jobs_sync_vacancy_display_order
  after insert or delete or update of expires_on, kind on public.jobs_public_content
  for each row execute function jobs_private.sync_vacancy_display_order();

-- Expiration takes effect on reads even when no rows are written at midnight.
create function jobs_private.live_vacancy_display_ids() returns uuid[]
language sql stable security definer set search_path = '' as $$
  select coalesce(array_agg(ranked.id order by ranked.position), '{}'::uuid[])
  from jobs_private.vacancy_display_order state
  cross join lateral unnest(state.vacancy_ids) with ordinality as ranked(id, position)
  join public.jobs_public_content p on p.id = ranked.id
  where state.singleton and p.kind = 'vacancy'
    and (p.expires_on is null or p.expires_on >= current_date);
$$;
revoke all on function jobs_private.live_vacancy_display_ids() from public, anon, authenticated, service_role;
grant execute on function jobs_private.live_vacancy_display_ids() to anon, authenticated;

-- A single paginated public query can read the projection in homepage order.
-- The caller's existing publication policies still apply to every row.
create view public.jobs_public_catalogue with (security_invoker = true) as
select p.*, ranked.position as vacancy_position
from public.jobs_public_content p
left join unnest((select jobs_private.live_vacancy_display_ids()))
  with ordinality as ranked(id, position) on p.kind = 'vacancy' and p.id = ranked.id;
revoke all on public.jobs_public_catalogue from public, anon, authenticated, service_role;
grant select on public.jobs_public_catalogue to anon, authenticated;

create function jobs_private.read_vacancy_display_order() returns jsonb
language plpgsql stable security definer set search_path = '' as $$
declare result jsonb;
begin
  if auth.uid() is null or auth.jwt()->>'is_anonymous' = 'true' or jobs_private.role() is null then
    raise exception 'jobs.forbidden' using errcode = '42501';
  end if;

  select jsonb_build_object(
    'version', state.version::text,
    'items', coalesce((
      select jsonb_agg(jsonb_build_object(
        'id', p.id, 'slug', p.slug, 'title_en', p.title_en, 'title_vi', p.title_vi,
        'location_en', location.title_en, 'location_vi', location.title_vi,
        'data', jsonb_strip_nulls(jsonb_build_object(
          'location_slug', p.data->'location_slug',
          'vacancy_images', p.data->'vacancy_images',
          'vacancy_image', p.data->'vacancy_image'
        ))
      ) order by ranked.position)
      from unnest(jobs_private.live_vacancy_display_ids()) with ordinality as ranked(id, position)
      join public.jobs_public_content p on p.id = ranked.id
      left join public.jobs_public_content location on location.kind = 'location'
        and location.slug = p.data->>'location_slug'
    ), '[]'::jsonb)
  ) into result
  from jobs_private.vacancy_display_order state where state.singleton;
  return result;
end;
$$;

create function jobs_private.save_vacancy_display_order(p_expected_version bigint, p_ids uuid[]) returns text
language plpgsql security definer set search_path = '' as $$
declare
  actor uuid := auth.uid();
  current_version bigint;
  visible_ids uuid[];
begin
  if actor is null or auth.jwt()->>'is_anonymous' = 'true' then
    raise exception 'jobs.forbidden' using errcode = '42501';
  end if;

  -- Share-lock membership and identity until commit so suspension/ban and save
  -- have a consistent order. Use the same eligibility rule as other Jobs RPCs.
  perform 1 from jobs_private.staff_members membership
  join auth.users identity_row on identity_row.id = membership.user_id
  where membership.user_id = actor for share of membership, identity_row;
  if not found or jobs_private.role() is null then
    raise exception 'jobs.forbidden' using errcode = '42501';
  end if;

  select version into current_version from jobs_private.vacancy_display_order
  where singleton for update;
  if current_version is distinct from p_expected_version then
    raise exception 'jobs.vacancy_order_changed' using errcode = 'PT409';
  end if;

  visible_ids := jobs_private.live_vacancy_display_ids();
  if p_ids is null or coalesce(array_ndims(p_ids), 1) <> 1
    or array_lower(p_ids, 1) is distinct from array_lower(visible_ids, 1)
    or cardinality(p_ids) <> cardinality(visible_ids) then
    raise exception 'jobs.vacancy_order_changed' using errcode = 'PT409';
  end if;
  if array(select id from unnest(p_ids) as input(id) order by id)
    is distinct from array(select id from unnest(visible_ids) as live(id) order by id) then
    raise exception 'jobs.vacancy_order_changed' using errcode = 'PT409';
  end if;
  if p_ids = visible_ids then return current_version::text; end if;

  update jobs_private.vacancy_display_order state
  set vacancy_ids = p_ids, version = state.version + 1
  where singleton returning version into current_version;
  insert into jobs_private.vacancy_display_order_audit (version, actor_user_id, previous_ids, vacancy_ids)
    values (current_version, actor, visible_ids, p_ids);
  return current_version::text;
end;
$$;

create function public.jobs_get_vacancy_display_order() returns jsonb
language sql stable security invoker set search_path = '' as $$
  select jobs_private.read_vacancy_display_order();
$$;
create function public.jobs_save_vacancy_display_order(p_expected_version bigint, p_ids uuid[]) returns text
language sql security invoker set search_path = '' as $$
  select jobs_private.save_vacancy_display_order(p_expected_version, p_ids);
$$;

revoke all on function jobs_private.read_vacancy_display_order(),
  jobs_private.save_vacancy_display_order(bigint, uuid[]), public.jobs_get_vacancy_display_order(),
  public.jobs_save_vacancy_display_order(bigint, uuid[]) from public, anon, authenticated, service_role;
grant execute on function jobs_private.read_vacancy_display_order(),
  jobs_private.save_vacancy_display_order(bigint, uuid[]), public.jobs_get_vacancy_display_order(),
  public.jobs_save_vacancy_display_order(bigint, uuid[]) to authenticated;

notify pgrst, 'reload schema';
commit;

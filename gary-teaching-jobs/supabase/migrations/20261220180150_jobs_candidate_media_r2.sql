begin;

-- The provider is enabled explicitly after the private worker is configured.
create table jobs_private.candidate_media_settings (
  singleton boolean primary key default true check(singleton),
  enabled boolean not null default false
);
insert into jobs_private.candidate_media_settings default values;
alter table jobs_private.candidate_media_settings enable row level security;
revoke all on jobs_private.candidate_media_settings from public,anon,authenticated;

create table jobs_private.candidate_media (
  id uuid primary key default gen_random_uuid(),
  candidate_id uuid not null references public.jobs_candidates(id),
  application_id uuid references public.jobs_applications(id),
  kind text not null check(kind in ('portrait','document','cv')),
  bucket text not null check(bucket in ('garyjobs-r2-candidate-cvs','garyjobs-r2-profile-photos')),
  object_path text not null unique,
  file_name text not null check(char_length(file_name) between 1 and 200),
  mime_type text not null check(mime_type in ('application/pdf','application/vnd.openxmlformats-officedocument.wordprocessingml.document','image/jpeg','image/png','image/webp')),
  size_bytes integer not null check(size_bytes between 1 and 10485760),
  fingerprint text not null check(fingerprint ~ '^[a-f0-9]{64}$'),
  uploaded_by uuid not null,
  state text not null default 'pending' check(state in ('pending','ready','deleting')),
  lease_until timestamptz not null default now(),
  lease_id uuid,
  lease_actor uuid,
  created_at timestamptz not null default now(),
  ready_at timestamptz,
  check((kind='cv')=(application_id is not null)),
  check(kind<>'portrait' or (mime_type in ('image/jpeg','image/png','image/webp') and bucket='garyjobs-r2-profile-photos')),
  check(kind='portrait' or bucket='garyjobs-r2-candidate-cvs'),
  check(kind<>'cv' or mime_type in ('application/pdf','application/vnd.openxmlformats-officedocument.wordprocessingml.document')),
  unique nulls not distinct(candidate_id,application_id,kind,fingerprint)
);
alter table jobs_private.candidate_media enable row level security;
revoke all on jobs_private.candidate_media from public,anon,authenticated;

alter table public.jobs_application_documents
  add column storage_provider text not null default 'supabase' check(storage_provider in ('supabase','r2')),
  add column candidate_media_id uuid unique references jobs_private.candidate_media(id);
alter table public.jobs_application_documents add constraint jobs_document_provider_reference
  check((storage_provider='r2')=(candidate_media_id is not null));
-- Historical direct inserts may only record legacy Supabase objects.
alter policy jobs_document_insert on public.jobs_application_documents with check(
  storage_provider='supabase' and candidate_media_id is null and candidate_id=(select auth.uid())
  and object_path like candidate_id::text||'/'||application_id::text||'/%'
  and exists(select 1 from public.jobs_applications a where a.id=application_id and a.candidate_id=(select auth.uid()))
);

create function public.jobs_candidate_media_enabled() returns boolean
language sql stable security definer set search_path='' as $$
  select coalesce(jobs_private.staff_identity_eligible(auth.uid()) and
    (select enabled from jobs_private.candidate_media_settings where singleton),false)
$$;
revoke all on function public.jobs_candidate_media_enabled() from public,anon,authenticated;
grant execute on function public.jobs_candidate_media_enabled() to authenticated;

-- Apply the same Jobs staff-account hierarchy as staff_profile_visible to
-- service calls, using the Auth-verified actor rather than service-role claims.
create function jobs_private.candidate_media_access(p_actor uuid,p_candidate uuid)
returns boolean language sql stable security definer set search_path='' as $$
  select jobs_private.staff_identity_eligible(p_actor) and (
    p_actor=p_candidate or (
      jobs_private.is_assignable(p_actor) and (
        not exists(select 1 from jobs_private.staff_members where user_id=p_candidate)
        or exists(select 1 from jobs_private.staff_members viewer
          join jobs_private.staff_members target on target.user_id=p_candidate
          where viewer.user_id=p_actor and viewer.role='admin' and viewer.active
            and (viewer.protected or (not target.protected and target.role in ('recruiter','publisher','editor'))))
      )
    )
  )
$$;
revoke all on function jobs_private.candidate_media_access(uuid,uuid) from public,anon,authenticated;

-- Only the authenticated Edge Function can supply the verified actor.
-- This uses the same Jobs recruiter eligibility predicate as recruitment assignment.
create function public.jobs_candidate_media_action(p_actor uuid,p_action text,p_data jsonb)
returns jsonb language plpgsql security definer set search_path='' as $$
declare
  candidate uuid; application uuid; item jobs_private.candidate_media;
  media_id uuid; lease uuid; enabled boolean; result jsonb;
begin
  if not jobs_private.staff_identity_eligible(p_actor) then
    raise exception 'jobs.forbidden' using errcode='42501';
  end if;
  select s.enabled into enabled from jobs_private.candidate_media_settings s where singleton;
  if p_action='portraits' then
    if not jobs_private.is_assignable(p_actor) then raise exception 'jobs.forbidden' using errcode='42501'; end if;
    if jsonb_typeof(p_data->'candidate_ids') is distinct from 'array' or jsonb_array_length(p_data->'candidate_ids')>18 then
      raise exception 'jobs.media_invalid' using errcode='23514';
    end if;
    select coalesce(jsonb_agg(to_jsonb(latest)),'[]'::jsonb) into result
      from (select distinct on(m.candidate_id) m.* from jobs_private.candidate_media m
        where m.kind='portrait' and m.state='ready' and jobs_private.candidate_media_access(p_actor,m.candidate_id) and m.candidate_id in
          (select value::uuid from jsonb_array_elements_text(p_data->'candidate_ids'))
        order by m.candidate_id,m.ready_at desc,m.id desc) latest;
    return result;
  end if;
  if p_action in ('list','reserve') then
    application:=nullif(p_data->>'application_id','')::uuid;
    candidate:=nullif(p_data->>'candidate_id','')::uuid;
    if application is not null then
      select a.candidate_id into candidate from public.jobs_applications a where a.id=application
        and (candidate is null or a.candidate_id=candidate);
    end if;
  else
    media_id:=(p_data->>'id')::uuid;
    select * into item from jobs_private.candidate_media m where m.id=media_id for update;
    candidate:=item.candidate_id;
  end if;
  if candidate is null or not jobs_private.candidate_media_access(p_actor,candidate) then
    raise exception 'jobs.forbidden' using errcode='42501';
  end if;
  if not exists(select 1 from public.jobs_candidates c where c.id=candidate) then
    if p_action='list' and candidate=p_actor then return jsonb_build_object('enabled',false,'items','[]'::jsonb); end if;
    raise exception 'jobs.forbidden' using errcode='42501';
  end if;
  if p_action='list' then
    select coalesce(jsonb_agg(to_jsonb(m)||jsonb_build_object('can_delete',m.uploaded_by=p_actor or jobs_private.is_assignable(p_actor)) order by m.created_at desc,m.id desc),'[]'::jsonb) into result
    from jobs_private.candidate_media m where m.candidate_id=candidate;
    return jsonb_build_object('enabled',enabled,'items',result);
  elsif p_action='reserve' then
    if not enabled then raise exception 'jobs.media_disabled' using errcode='55000'; end if;
    if coalesce(p_data->>'namespace','') !~ '^[a-z0-9-]{1,80}$' then raise exception 'jobs.media_invalid' using errcode='23514'; end if;
    media_id:=gen_random_uuid();
    insert into jobs_private.candidate_media(id,candidate_id,application_id,kind,bucket,object_path,file_name,mime_type,size_bytes,fingerprint,uploaded_by)
    values(media_id,candidate,application,p_data->>'kind',
      case when p_data->>'kind'='portrait' then 'garyjobs-r2-profile-photos' else 'garyjobs-r2-candidate-cvs' end,
      'jobs/'||(p_data->>'namespace')||'/candidates/'||candidate::text||'/'||media_id::text,
      p_data->>'file_name',p_data->>'mime_type',(p_data->>'size_bytes')::integer,p_data->>'fingerprint',p_actor)
    on conflict(candidate_id,application_id,kind,fingerprint) do nothing;
    select * into strict item from jobs_private.candidate_media m where m.candidate_id=candidate
      and m.application_id is not distinct from application and m.kind=p_data->>'kind' and m.fingerprint=p_data->>'fingerprint'
      for update;
    if (item.mime_type,item.size_bytes) is distinct from (p_data->>'mime_type',(p_data->>'size_bytes')::integer) then
      raise exception 'jobs.media_invalid' using errcode='23514';
    end if;
    if item.state='ready' then return to_jsonb(item); end if;
    if (item.uploaded_by<>p_actor and not jobs_private.is_assignable(p_actor)) then raise exception 'jobs.forbidden' using errcode='42501'; end if;
    if item.state<>'pending' or item.lease_until>now() then raise exception 'jobs.media_busy' using errcode='55000'; end if;
    update jobs_private.candidate_media m set lease_id=gen_random_uuid(),lease_until=now()+interval '10 minutes',lease_actor=p_actor
      where m.id=item.id returning * into item;
    return to_jsonb(item);
  elsif p_action='ready' then
    lease:=(p_data->>'lease_id')::uuid;
    if item.state<>'pending' or item.lease_id is distinct from lease or item.lease_actor is distinct from p_actor or item.lease_until<=now()
      then raise exception 'jobs.media_busy' using errcode='55000'; end if;
    update jobs_private.candidate_media m set state='ready',ready_at=now(),lease_id=null,lease_actor=null,lease_until=now()
      where m.id=item.id returning * into item;
    if item.kind='cv' then
      insert into public.jobs_application_documents(application_id,candidate_id,object_path,file_name,mime_type,size_bytes,storage_provider,candidate_media_id)
      values(item.application_id,item.candidate_id,item.object_path,item.file_name,item.mime_type,item.size_bytes,'r2',item.id);
    end if;
    return to_jsonb(item);
  elsif p_action='read' then
    if item.state<>'ready' then raise exception 'jobs.media_unavailable' using errcode='55000'; end if;
    return to_jsonb(item);
  elsif p_action='delete_begin' then
    if item.uploaded_by<>p_actor and not jobs_private.is_assignable(p_actor) then raise exception 'jobs.forbidden' using errcode='42501'; end if;
    if item.state='pending' and item.lease_until>now() then raise exception 'jobs.media_busy' using errcode='55000'; end if;
    update jobs_private.candidate_media m set state='deleting',lease_id=null,lease_actor=null,lease_until=now()
      where m.id=item.id returning * into item;
    return to_jsonb(item);
  elsif p_action='delete_finish' then
    if item.uploaded_by<>p_actor and not jobs_private.is_assignable(p_actor) then raise exception 'jobs.forbidden' using errcode='42501'; end if;
    if item.state<>'deleting' then raise exception 'jobs.media_busy' using errcode='55000'; end if;
    delete from public.jobs_application_documents where candidate_media_id=item.id;
    delete from jobs_private.candidate_media where id=item.id;
    return '{}'::jsonb;
  end if;
  raise exception 'jobs.media_invalid' using errcode='23514';
end;
$$;
revoke all on function public.jobs_candidate_media_action(uuid,text,jsonb) from public,anon,authenticated;
grant execute on function public.jobs_candidate_media_action(uuid,text,jsonb) to service_role;

notify pgrst,'reload schema';
commit;

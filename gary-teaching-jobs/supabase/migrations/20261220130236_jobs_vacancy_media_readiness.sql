begin;

-- The upload identifier belongs to the caller and the exact prepared bytes.
-- Legacy reservations remain valid and retain their original provider.
alter table jobs_private.vacancy_images
  add column upload_request_id uuid,
  add column upload_sha256 text check(upload_sha256 is null or upload_sha256 ~ '^[a-f0-9]{64}$'),
  add column upload_until timestamptz,
  add column storage_ready_at timestamptz;
update jobs_private.vacancy_images set storage_ready_at=created_at where state='ready';
create unique index jobs_vacancy_upload_request on jobs_private.vacancy_images(uploaded_by,upload_request_id)
  where upload_request_id is not null;

-- Keep receipts after confirming provider absence. The immutable locator and
-- request ID prevent late retries from silently creating retired assets again.
create table jobs_private.vacancy_image_removals (
  id uuid primary key,
  vacancy_id uuid,
  provider text not null check(provider in ('supabase','r2')),
  bucket text not null,
  object_key text not null,
  size_bytes integer not null,
  etag text,
  uploaded_by uuid not null,
  upload_request_id uuid,
  claim_token uuid not null,
  kind text not null check(kind in ('cleanup','forget')),
  deleted_at timestamptz not null default now(),
  check(object_key=id::text)
);
alter table jobs_private.vacancy_image_removals enable row level security;
revoke all on jobs_private.vacancy_image_removals from public,anon,authenticated,service_role;
create index jobs_vacancy_removed_request on jobs_private.vacancy_image_removals(uploaded_by,upload_request_id)
  where upload_request_id is not null;

create function public.jobs_vacancy_image_reserve_retry(p_vacancy_id uuid,p_mime text,p_bytes integer,p_width integer,p_height integer,
  p_request_id uuid,p_sha256 text) returns jsonb
language plpgsql security definer set search_path='' as $$
declare actor uuid:=auth.uid(); photo jobs_private.vacancy_images; settings jobs_private.vacancy_image_storage_settings; image_id uuid;
begin
  if not jobs_private.can_edit() then raise exception 'jobs.forbidden' using errcode='42501'; end if;
  if p_request_id is null or p_sha256 is null or p_sha256 !~ '^[a-f0-9]{64}$' then raise exception 'jobs.vacancy_image_invalid' using errcode='22023'; end if;
  perform pg_advisory_xact_lock(hashtextextended(actor::text,918));
  if exists(select 1 from jobs_private.vacancy_image_removals r where r.uploaded_by=actor and r.upload_request_id=p_request_id) then
    raise exception 'jobs.vacancy_image_retired' using errcode='PT409';
  end if;
  select * into photo from jobs_private.vacancy_images i where i.uploaded_by=actor and i.upload_request_id=p_request_id for update;
  if found then
    if photo.vacancy_id is distinct from p_vacancy_id or photo.mime_type is distinct from p_mime or photo.size_bytes is distinct from p_bytes
      or photo.width is distinct from p_width or photo.height is distinct from p_height or photo.upload_sha256 is distinct from p_sha256
      or photo.state='discarding' or photo.delete_token is not null then
      raise exception 'jobs.vacancy_image_conflict' using errcode='PT409';
    end if;
    if photo.state='pending' then
      update jobs_private.vacancy_images set upload_until=now()+interval '5 minutes' where id=photo.id returning * into photo;
    end if;
  else
    select * into strict settings from jobs_private.vacancy_image_storage_settings where singleton;
    image_id:=jobs_private.reserve_vacancy_image_for_storage(p_vacancy_id,p_mime,p_bytes,p_width,p_height,settings.provider,settings.bucket);
    update jobs_private.vacancy_images set upload_request_id=p_request_id,upload_sha256=p_sha256,
      upload_until=now()+interval '5 minutes' where id=image_id returning * into photo;
  end if;
  return jobs_private.vacancy_image_locator(photo)||jsonb_build_object('state',photo.state,'sha256',photo.upload_sha256);
end;
$$;

create or replace function public.jobs_vacancy_image_ready_managed(p_image_id uuid,p_provider text,p_bucket text,p_key text,
 p_mime text,p_bytes integer,p_object_id uuid,p_version text,p_etag text)
returns boolean language sql security definer set search_path='' as $$
 with verified as (
  update jobs_private.vacancy_images i set state='ready',upload_until=null,storage_ready_at=coalesce(storage_ready_at,now()),storage_object_id=p_object_id,
   storage_version=p_version,storage_etag=p_etag
  where i.id=p_image_id and i.state='pending' and i.vacancy_id is not null
   and i.id::text=p_key and i.storage_provider=p_provider and i.storage_bucket=p_bucket
   and i.mime_type=p_mime and i.size_bytes=p_bytes
   and (p_version is null or char_length(p_version) between 1 and 512)
   and (p_etag is null or char_length(p_etag) between 1 and 512)
   and exists(select 1 from jobs_private.staff_members s join auth.users u on u.id=s.user_id
    where s.user_id=i.uploaded_by and s.active and s.role in ('editor','publisher','admin')
     and u.email_confirmed_at is not null and u.deleted_at is null and not coalesce(u.is_anonymous,false)
     and (u.banned_until is null or u.banned_until<=now()))
   and ((i.storage_provider='r2' and p_object_id is null and p_etag is not null) or
        (i.storage_provider='supabase' and exists(select 1 from storage.objects o
          where o.bucket_id=i.storage_bucket and o.name=i.id::text and o.id=p_object_id)))
  returning 1
 ) select exists(select 1 from verified) or exists(
   select 1 from jobs_private.vacancy_images i where i.id=p_image_id and i.state='ready' and i.vacancy_id is not null
    and i.id::text=p_key and i.storage_provider=p_provider and i.storage_bucket=p_bucket
    and i.mime_type=p_mime and i.size_bytes=p_bytes and i.storage_object_id is not distinct from p_object_id
    and i.storage_version is not distinct from p_version and i.storage_etag is not distinct from p_etag
    and exists(select 1 from jobs_private.staff_members s join auth.users u on u.id=s.user_id
     where s.user_id=i.uploaded_by and s.active and s.role in ('editor','publisher','admin')
      and u.email_confirmed_at is not null and u.deleted_at is null and not coalesce(u.is_anonymous,false)
      and (u.banned_until is null or u.banned_until<=now()))
    and (p_provider='r2' or exists(select 1 from storage.objects o where o.bucket_id=p_bucket and o.name=p_key and o.id=p_object_id))
 );
$$;

-- Explicit forget retries must include previously attached photos. Active
-- upload leases and current publication/draft references protect the bytes.
create or replace function public.jobs_vacancy_image_cleanup_claim_managed()
returns setof jsonb language sql security definer set search_path='' as $$
 with candidates as (
  select i.id from jobs_private.vacancy_images i
  where ((i.state='discarding' and i.delete_kind='forget') or
    ((i.attached_at is null or i.vacancy_id is null) and i.created_at<now()-interval '1 day'))
   and (i.delete_until is null or i.delete_until<=now())
   and (i.upload_until is null or i.upload_until<=now())
   and not exists(select 1 from public.jobs_cms_entries d where d.id=i.vacancy_id and jobs_private.vacancy_gallery_has(d.data,i.id))
   and not exists(select 1 from public.jobs_public_content p where p.id=i.vacancy_id and jobs_private.vacancy_gallery_has(p.data,i.id))
  order by (i.delete_kind='forget') desc nulls last,i.created_at,i.id limit 50 for update skip locked
 ), claimed as (
  update jobs_private.vacancy_images i set state='discarding',delete_token=gen_random_uuid(),
   delete_until=clock_timestamp()+interval '15 minutes',delete_kind=coalesce(i.delete_kind,'cleanup')
  where i.id in(select id from candidates) returning i as image
 ) select jobs_private.vacancy_image_locator(c.image)||jsonb_build_object('claim_token',(c.image).delete_token) from claimed c;
$$;

create function public.jobs_vacancy_image_cleanup_allowed(p_image_id uuid,p_claim_token uuid) returns boolean
language sql security definer set search_path='' as $$
 select exists(select 1 from jobs_private.vacancy_images i where i.id=p_image_id and i.state='discarding' and i.delete_token=p_claim_token
   and i.delete_until>now() and coalesce(i.upload_until,'-infinity'::timestamptz)<=now()
   and not exists(select 1 from public.jobs_cms_entries d where d.id=i.vacancy_id and jobs_private.vacancy_gallery_has(d.data,i.id))
   and not exists(select 1 from public.jobs_public_content p where p.id=i.vacancy_id and jobs_private.vacancy_gallery_has(p.data,i.id)));
$$;

create or replace function public.jobs_vacancy_image_cleanup_finish_managed(p_image_id uuid,p_claim_token uuid,p_provider text,p_bucket text,p_key text)
returns boolean language sql security definer set search_path='' as $$
 with removed as (
  delete from jobs_private.vacancy_images i where i.id=p_image_id and i.state='discarding'
   and i.delete_token=p_claim_token and i.storage_provider=p_provider and i.storage_bucket=p_bucket and i.id::text=p_key
   and public.jobs_vacancy_image_cleanup_allowed(p_image_id,p_claim_token)
   and (i.storage_provider='r2' or not exists(select 1 from storage.objects o where o.bucket_id=i.storage_bucket and o.name=i.id::text))
  returning i.*
 ), receipt as (
  insert into jobs_private.vacancy_image_removals(id,vacancy_id,provider,bucket,object_key,size_bytes,etag,uploaded_by,upload_request_id,claim_token,kind)
  select id,vacancy_id,storage_provider,storage_bucket,id::text,size_bytes,storage_etag,uploaded_by,upload_request_id,delete_token,delete_kind from removed
  returning 1
 ) select exists(select 1 from receipt) or exists(select 1 from jobs_private.vacancy_image_removals r
   where r.id=p_image_id and r.claim_token=p_claim_token and r.provider=p_provider and r.bucket=p_bucket and r.object_key=p_key);
$$;

-- An observed object outside the Jobs registry is evidence for review only.
-- A shared R2 account or bucket can contain a different deployment's objects.
create table jobs_private.vacancy_r2_scans (
  bucket text primary key, cycle uuid not null default gen_random_uuid(), cursor text,
  started_at timestamptz not null default now(), completed_at timestamptz,
  last_completed_at timestamptz, last_completed_started_at timestamptz, failed_at timestamptz, failure_code text
);
create table jobs_private.vacancy_r2_inventory (
  bucket text not null, object_key text not null, size_bytes bigint not null check(size_bytes>=0),
  etag text not null, modified_at timestamptz not null, cycle uuid not null,
  seen_at timestamptz not null default now(), missing_at timestamptz,
  primary key(bucket,object_key)
);
alter table jobs_private.vacancy_r2_scans enable row level security;
alter table jobs_private.vacancy_r2_inventory enable row level security;
revoke all on jobs_private.vacancy_r2_scans,jobs_private.vacancy_r2_inventory from public,anon,authenticated,service_role;

create function public.jobs_vacancy_image_inventory_cursor(p_bucket text) returns jsonb
language plpgsql security definer set search_path='' as $$
declare scan jobs_private.vacancy_r2_scans;
begin
  if p_bucket !~ '^[a-z0-9][a-z0-9-]{1,61}[a-z0-9]$' then raise exception 'jobs.invalid_bucket' using errcode='22023'; end if;
  insert into jobs_private.vacancy_r2_scans(bucket) values(p_bucket) on conflict do nothing;
  select * into scan from jobs_private.vacancy_r2_scans where bucket=p_bucket for update;
  if scan.completed_at>now()-interval '30 minutes' then return null; end if;
  if scan.completed_at is not null then
    update jobs_private.vacancy_r2_scans set cycle=gen_random_uuid(),cursor=null,started_at=now(),completed_at=null
    where bucket=p_bucket returning * into scan;
  end if;
  return jsonb_build_object('cycle',scan.cycle,'cursor',scan.cursor);
end;
$$;

create function public.jobs_vacancy_image_inventory_page(p_bucket text,p_cycle uuid,p_cursor text,p_next text,p_items jsonb) returns boolean
language plpgsql security definer set search_path='' as $$
declare scan jobs_private.vacancy_r2_scans;
begin
  if jsonb_typeof(p_items) is distinct from 'array' or jsonb_array_length(p_items)>100 or length(p_next)>8192 then
    raise exception 'jobs.inventory_invalid' using errcode='22023';
  end if;
  select * into scan from jobs_private.vacancy_r2_scans where bucket=p_bucket for update;
  if not found or scan.completed_at is not null or scan.cycle is distinct from p_cycle or scan.cursor is distinct from p_cursor then return false; end if;
  if exists(select 1 from jsonb_array_elements(p_items) o where coalesce(length(o->>'key'),0) not between 1 and 1024
    or coalesce(length(o->>'etag'),0) not between 1 and 128 or coalesce(o->>'sizeBytes','') !~ '^[0-9]+$'
    or o->>'modifiedAt' is null) then raise exception 'jobs.inventory_invalid' using errcode='22023'; end if;
  insert into jobs_private.vacancy_r2_inventory(bucket,object_key,size_bytes,etag,modified_at,cycle)
    select p_bucket,o->>'key',(o->>'sizeBytes')::bigint,o->>'etag',(o->>'modifiedAt')::timestamptz,p_cycle
    from jsonb_array_elements(p_items) o
  on conflict(bucket,object_key) do update set size_bytes=excluded.size_bytes,etag=excluded.etag,modified_at=excluded.modified_at,
    cycle=excluded.cycle,seen_at=now(),missing_at=null;
  if p_next is null then
    update jobs_private.vacancy_r2_inventory set missing_at=coalesce(missing_at,now()) where bucket=p_bucket and cycle<>p_cycle;
  end if;
  update jobs_private.vacancy_r2_scans set cursor=p_next,completed_at=case when p_next is null then now() end,
    last_completed_at=case when p_next is null then now() else last_completed_at end,
    last_completed_started_at=case when p_next is null then started_at else last_completed_started_at end,
    failed_at=null,failure_code=null where bucket=p_bucket;
  return true;
end;
$$;

create function public.jobs_vacancy_image_inventory_failure(p_bucket text,p_cycle uuid,p_cursor text,p_reason text,p_reset boolean)
returns void language sql security definer set search_path='' as $$
  update jobs_private.vacancy_r2_scans set failed_at=now(),failure_code=left(p_reason,80),
    cycle=case when p_reset then gen_random_uuid() else cycle end,
    cursor=case when p_reset then null else cursor end,
    started_at=case when p_reset then now() else started_at end
  where bucket=p_bucket and cycle=p_cycle and cursor is not distinct from p_cursor and completed_at is null;
$$;

-- Protected Jobs administrators can inspect registered media and physical R2
-- observations. No candidate documents or credentials are exposed here.
create function public.jobs_vacancy_media_catalogue(p_view text,p_query text default '',p_offset integer default 0)
returns jsonb language plpgsql security definer set search_path='' as $$
declare result jsonb; cleanup_schedule jsonb;
begin
  if not jobs_private.can_manage_admins() then raise exception 'jobs.forbidden' using errcode='42501'; end if;
  if p_view not in ('inventory','recovery','missing','review','history') or length(coalesce(p_query,''))>200 or p_offset<0 then
    raise exception 'jobs.inventory_invalid' using errcode='22023';
  end if;
  if to_regclass('cron.job') is not null then
    execute 'select jsonb_build_object(''active'',active,''schedule'',schedule) from cron.job where jobname=$1'
      into cleanup_schedule using 'gary-jobs-vacancy-image-cleanup';
  end if;
  with registry as materialized (
    select i.id,i.vacancy_id,i.storage_provider as provider,i.storage_bucket as bucket,i.id::text as object_key,i.size_bytes::bigint,
      i.created_at as timestamp,d.title_en,d.title_vi,
      exists(select 1 from public.jobs_public_content p where p.id=i.vacancy_id and jobs_private.vacancy_gallery_has(p.data,i.id)) as published,
      exists(select 1 from public.jobs_cms_entries e where e.id=i.vacancy_id and jobs_private.vacancy_gallery_has(e.data,i.id)) as draft,
      i.state,
      case when i.state<>'ready' then false
        when i.storage_provider='supabase' then not exists(select 1 from storage.objects o where o.bucket_id=i.storage_bucket and o.name=i.id::text)
        else exists(select 1 from jobs_private.vacancy_r2_scans s where s.bucket=i.storage_bucket and s.last_completed_started_at>=coalesce(i.storage_ready_at,i.created_at)
          and not exists(select 1 from jobs_private.vacancy_r2_inventory o where o.bucket=i.storage_bucket and o.object_key=i.id::text and o.missing_at is null))
      end as missing,
      i.storage_provider='r2' and exists(select 1 from jobs_private.vacancy_r2_inventory o
        where o.bucket=i.storage_bucket and o.object_key=i.id::text and o.missing_at is null
          and (o.size_bytes<>i.size_bytes or i.storage_etag is not null and o.etag<>i.storage_etag)) as mismatch
    from jobs_private.vacancy_images i left join public.jobs_cms_entries d on d.id=i.vacancy_id
  ), classified as (
    select r.*,case when r.missing then 'missing' when r.mismatch then 'identity_review' when r.state='discarding' then 'deleting'
      when r.state='pending' then 'pending' when r.vacancy_id is null then 'abandoned' when r.published then 'published' when r.draft then 'draft' else 'recoverable' end as status
    from registry r
  ), rows as (
    select id,vacancy_id,provider,bucket,object_key,size_bytes,timestamp,title_en,title_vi,status,
      state='ready' and not published and not draft and not missing and not mismatch and vacancy_id is not null as can_forget
    from classified where p_view='inventory' or p_view='recovery' and status in ('recoverable','deleting','pending','abandoned') or p_view='missing' and missing or p_view='review' and mismatch
    union all
    select null::uuid,null::uuid,'r2',o.bucket,o.object_key,o.size_bytes,o.modified_at,null::text,null::text,
      case when exists(select 1 from jobs_private.vacancy_image_removals r where r.bucket=o.bucket and r.object_key=o.object_key and r.provider='r2')
      then 'retired_residue' else 'unregistered' end,false
    from jobs_private.vacancy_r2_inventory o where p_view='review' and o.missing_at is null and not exists(
      select 1 from jobs_private.vacancy_images i where i.storage_provider='r2' and i.storage_bucket=o.bucket and i.id::text=o.object_key)
    union all
    select r.id,r.vacancy_id,r.provider,r.bucket,r.object_key,r.size_bytes::bigint,r.deleted_at,d.title_en,d.title_vi,'deleted',false
      from jobs_private.vacancy_image_removals r left join public.jobs_cms_entries d on d.id=r.vacancy_id where p_view='history'
  ), filtered as materialized (
    select * from rows where coalesce(p_query,'')='' or strpos(lower(concat_ws(' ',object_key,bucket,title_en,title_vi,status)),lower(p_query))>0
  ), page as (select * from filtered order by timestamp desc,bucket,object_key limit 30 offset p_offset)
  select jsonb_build_object('total',(select count(*) from filtered),'items',coalesce((select jsonb_agg(to_jsonb(page)) from page),'[]'::jsonb),
    'buckets',coalesce((select jsonb_agg(to_jsonb(x)) from (
      select provider,bucket,count(*) as registered,sum(size_bytes) as bytes,count(*) filter(where missing) as missing,
        count(*) filter(where status='recoverable') as recovery,count(*) filter(where status='deleting') as deleting
      from classified group by provider,bucket) x),'[]'::jsonb),
    'scans',coalesce((select jsonb_agg(jsonb_build_object('bucket',s.bucket,'completedAt',s.last_completed_at,'scanning',s.completed_at is null,
      'failedAt',s.failed_at,'failureCode',s.failure_code,
      'objects',(select count(*) from jobs_private.vacancy_r2_inventory o where o.bucket=s.bucket and o.missing_at is null),
      'bytes',(select coalesce(sum(size_bytes),0) from jobs_private.vacancy_r2_inventory o where o.bucket=s.bucket and o.missing_at is null)
    )) from jobs_private.vacancy_r2_scans s),'[]'::jsonb),
    'selectedProvider',(select provider from jobs_private.vacancy_image_storage_settings where singleton),
    'selectedBucket',(select bucket from jobs_private.vacancy_image_storage_settings where singleton),
    'deletionCount',(select count(*) from jobs_private.vacancy_image_removals),'schedule',cleanup_schedule) into result;
  return result;
end;
$$;

revoke all on function public.jobs_vacancy_image_reserve_retry(uuid,text,integer,integer,integer,uuid,text),
 public.jobs_vacancy_media_catalogue(text,text,integer) from public,anon,authenticated,service_role;
grant execute on function public.jobs_vacancy_image_reserve_retry(uuid,text,integer,integer,integer,uuid,text),
 public.jobs_vacancy_media_catalogue(text,text,integer) to authenticated;
revoke all on function public.jobs_vacancy_image_cleanup_allowed(uuid,uuid),
 public.jobs_vacancy_image_inventory_cursor(text),public.jobs_vacancy_image_inventory_page(text,uuid,text,text,jsonb),
 public.jobs_vacancy_image_inventory_failure(text,uuid,text,text,boolean) from public,anon,authenticated,service_role;
grant execute on function public.jobs_vacancy_image_cleanup_allowed(uuid,uuid),
 public.jobs_vacancy_image_inventory_cursor(text),public.jobs_vacancy_image_inventory_page(text,uuid,text,text,jsonb),
 public.jobs_vacancy_image_inventory_failure(text,uuid,text,text,boolean) to service_role;

notify pgrst,'reload schema';
commit;

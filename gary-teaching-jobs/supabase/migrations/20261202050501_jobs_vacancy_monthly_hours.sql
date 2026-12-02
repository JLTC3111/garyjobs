begin;

create function jobs_private.normalize_vacancy_hours(data jsonb) returns jsonb
language plpgsql security invoker set search_path = '' as $$
declare
  hours_text text := data->>'hours';
  hours double precision;
  issue_code text := 'cms-hours-invalid';
  issue_field text := 'data.hours';
begin
  if data->'flexible_hours' = 'true'::jsonb then
    return jsonb_set(data, '{hours}', 'null'::jsonb);
  end if;

  if jsonb_typeof(data->'flexible_hours') not in ('boolean', 'null') then
    issue_code := 'cms-option-invalid';
    issue_field := 'data.flexible_hours';
  elsif jsonb_typeof(data->'hours') in ('number', 'string')
    and hours_text ~ '^[[:space:]]*[+-]?([0-9]+(\.[0-9]*)?|\.[0-9]+)([eE][+-]?[0-9]+)?[[:space:]]*$' then
    begin
      hours := hours_text::double precision;
    exception when numeric_value_out_of_range or invalid_text_representation then
      hours := null;
    end;
    if hours > 0 and hours < 'Infinity'::double precision then
      if jsonb_typeof(data->'hours') = 'string' then
        return jsonb_set(data, '{hours}', to_jsonb(hours));
      end if;
      return data;
    end if;
  end if;

  raise exception 'jobs.publication_invalid' using errcode = '23514',
    detail = jsonb_build_object('issues', jsonb_build_array(jsonb_build_object(
      'code', issue_code, 'field', issue_field, 'severity', 'critical'
    )))::text;
end;
$$;
revoke all on function jobs_private.normalize_vacancy_hours(jsonb) from public, anon, authenticated;

-- Keep the existing permission, locking, and revision behavior of both write paths.
CREATE OR REPLACE FUNCTION jobs_private.save_content(p_record jsonb, p_expected_version integer)
 RETURNS jobs_cms_entries
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO ''
AS $function$
declare r public.jobs_cms_entries; v_id uuid; v_existing boolean;
begin
 if not jobs_private.can_edit() then raise exception 'jobs.forbidden' using errcode='42501';end if;
 if jsonb_typeof(p_record)<>'object' or octet_length(p_record::text)>131072 then raise exception 'jobs.invalid_content' using errcode='22023';end if;
 v_id:=coalesce(nullif(p_record->>'id','')::uuid,gen_random_uuid());
 select * into r from public.jobs_cms_entries where id=v_id for update;v_existing:=found;
 if v_existing then
  if p_expected_version is distinct from r.version then raise exception 'jobs.version_conflict' using errcode='PT409';end if;
  if p_record->>'kind' is distinct from r.kind then raise exception 'jobs.kind_immutable' using errcode='23514';end if;
 else
  if p_expected_version is not null and p_expected_version<>0 then raise exception 'jobs.version_conflict' using errcode='PT409';end if;
  r.id:=v_id;r.kind:=p_record->>'kind';r.version:=0;r.created_at:=now();r.created_by:=auth.uid();
 end if;
 r.slug:=trim(p_record->>'slug');r.title_en:=coalesce(p_record->>'title_en','');r.title_vi:=coalesce(p_record->>'title_vi','');
 r.summary_en:=coalesce(p_record->>'summary_en','');r.summary_vi:=coalesce(p_record->>'summary_vi','');
 r.body_en:=coalesce(p_record->>'body_en','');r.body_vi:=coalesce(p_record->>'body_vi','');
 r.seo_title_en:=coalesce(p_record->>'seo_title_en','');r.seo_title_vi:=coalesce(p_record->>'seo_title_vi','');
 r.seo_description_en:=coalesce(p_record->>'seo_description_en','');r.seo_description_vi:=coalesce(p_record->>'seo_description_vi','');
 r.data:=coalesce(p_record->'data','{}');
 if r.kind='vacancy' then r.data:=jobs_private.normalize_vacancy_hours(r.data);end if;
 r.status:='draft';r.version:=r.version+1;r.updated_at:=clock_timestamp();r.updated_by:=auth.uid();
 if v_existing then update public.jobs_cms_entries set slug=r.slug,title_en=r.title_en,title_vi=r.title_vi,summary_en=r.summary_en,summary_vi=r.summary_vi,body_en=r.body_en,body_vi=r.body_vi,seo_title_en=r.seo_title_en,seo_title_vi=r.seo_title_vi,seo_description_en=r.seo_description_en,seo_description_vi=r.seo_description_vi,data=r.data,status=r.status,version=r.version,updated_at=r.updated_at,updated_by=r.updated_by where id=r.id;
 else insert into public.jobs_cms_entries select r.*;end if;
 insert into public.jobs_cms_revisions(entry_id,version,status,snapshot,actor_id) values(r.id,r.version,r.status,to_jsonb(r),auth.uid());return r;
end;$function$;

CREATE OR REPLACE FUNCTION jobs_private.transition_content(p_id uuid, p_status text, p_expected_version integer)
 RETURNS jobs_cms_entries
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO ''
AS $function$
declare r public.jobs_cms_entries;exp date;previous_slug text;vacancy_data jsonb;
begin
 if not jobs_private.can_edit() then raise exception 'jobs.forbidden' using errcode='42501';end if;
 if p_status not in('draft','review','published','archived') then raise exception 'jobs.invalid_status' using errcode='22023';end if;
 if p_status in('published','archived') and not jobs_private.can_publish() then raise exception 'jobs.publisher_required' using errcode='42501';end if;
 select * into r from public.jobs_cms_entries where id=p_id for update;
 if not found then raise exception 'jobs.not_found' using errcode='P0002';end if;
 if r.version is distinct from p_expected_version then raise exception 'jobs.version_conflict' using errcode='PT409';end if;
 if p_status='published' then
  if r.kind<>'vacancy' and r.status<>'review' then raise exception 'jobs.review_required' using errcode='23514';end if;
  if r.kind='vacancy' then vacancy_data:=jobs_private.normalize_vacancy_hours(r.data);end if;
  perform jobs_private.check_publication(r);
  -- Normalize legacy data before the status change so the entry, revision, and public copy agree.
  if r.kind='vacancy' and vacancy_data is distinct from r.data then
   update public.jobs_cms_entries set data=vacancy_data where id=r.id returning data into r.data;
  end if;
  if r.kind in('employer','category','location') then
   select slug into previous_slug from public.jobs_public_content where id=r.id;
   if previous_slug is not null and previous_slug<>r.slug and exists(select 1 from public.jobs_public_content p where p.kind='vacancy' and (p.expires_on is null or p.expires_on>=current_date) and p.data->>(case r.kind when 'employer' then 'employer_slug' when 'category' then 'category_slug' else 'location_slug' end)=previous_slug) then raise exception 'jobs.reference_in_use' using errcode='23514';end if;
  end if;
  r.published_at:=clock_timestamp();
  if r.kind='vacancy' then exp:=(r.data->>'closes_on')::date;end if;
 end if;
 r.status:=p_status;r.version:=r.version+1;r.updated_at:=clock_timestamp();r.updated_by:=auth.uid();
 update public.jobs_cms_entries set status=r.status,version=r.version,updated_at=r.updated_at,updated_by=r.updated_by,published_at=r.published_at where id=r.id;
 if p_status='published' then
  insert into public.jobs_public_content(id,kind,slug,title_en,title_vi,summary_en,summary_vi,body_en,body_vi,seo_title_en,seo_title_vi,seo_description_en,seo_description_vi,data,version,published_at,updated_at,expires_on)
  values(r.id,r.kind,r.slug,r.title_en,r.title_vi,r.summary_en,r.summary_vi,r.body_en,r.body_vi,r.seo_title_en,r.seo_title_vi,r.seo_description_en,r.seo_description_vi,r.data,r.version,r.published_at,r.updated_at,exp)
  on conflict(id) do update set kind=excluded.kind,slug=excluded.slug,title_en=excluded.title_en,title_vi=excluded.title_vi,summary_en=excluded.summary_en,summary_vi=excluded.summary_vi,body_en=excluded.body_en,body_vi=excluded.body_vi,seo_title_en=excluded.seo_title_en,seo_title_vi=excluded.seo_title_vi,seo_description_en=excluded.seo_description_en,seo_description_vi=excluded.seo_description_vi,data=excluded.data,version=excluded.version,published_at=excluded.published_at,updated_at=excluded.updated_at,expires_on=excluded.expires_on;
 elsif p_status='archived' then
  if r.kind in('employer','category','location') then
   -- A working draft may have a different slug from the published snapshot.
   -- Guard the identity being removed, not the unpublished replacement name.
   select slug into previous_slug from public.jobs_public_content where id=r.id;
   previous_slug:=coalesce(previous_slug,r.slug);
   if exists(select 1 from public.jobs_public_content p where p.kind='vacancy' and (p.expires_on is null or p.expires_on>=current_date) and p.data->>(case r.kind when 'employer' then 'employer_slug' when 'category' then 'category_slug' else 'location_slug' end)=previous_slug) then raise exception 'jobs.reference_in_use' using errcode='23514';end if;
  end if;
  delete from public.jobs_public_content where id=r.id;
 end if;
 insert into public.jobs_cms_revisions(entry_id,version,status,snapshot,actor_id) values(r.id,r.version,r.status,to_jsonb(r),auth.uid());return r;
end;$function$;

commit;

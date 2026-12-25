begin;

-- The source write and the delivery intent commit together. The queue contains
-- references and staff IDs only. Resolve staff email and access at delivery.
create table jobs_private.jobs_intake_email_outbox (
 id uuid primary key default gen_random_uuid(),
 kind text not null check(kind in ('application')),
 record_id uuid not null,
 recipient_id uuid not null references auth.users(id) on delete cascade,
 attempts smallint not null default 0,
 due_at timestamptz not null default now(),
 lease uuid,
 sent_at timestamptz,
 skipped_at timestamptz,
 unique(kind,record_id,recipient_id)
);
create index jobs_intake_email_due_idx on jobs_private.jobs_intake_email_outbox(due_at,id)
 where sent_at is null and skipped_at is null and attempts<8;
alter table jobs_private.jobs_intake_email_outbox enable row level security;
revoke all on jobs_private.jobs_intake_email_outbox from public,anon,authenticated,service_role;

create function jobs_private.jobs_intake_email_recipients(p_kind text,p_record_id uuid)
returns table(user_id uuid,email text) language sql stable set search_path='' as $$
 select s.user_id,u.email from jobs_private.staff_members s join auth.users u on u.id=s.user_id
 where p_kind='application' and jobs_private.is_assignable(s.user_id)
  and exists(select 1 from public.jobs_applications a where a.id=p_record_id and a.stage<>'withdrawn');
$$;
revoke all on function jobs_private.jobs_intake_email_recipients(text,uuid) from public,anon,authenticated,service_role;

create function jobs_private.jobs_queue_intake_email() returns trigger
language plpgsql security definer set search_path='' as $$
declare event_kind text := 'application';
begin
 insert into jobs_private.jobs_intake_email_outbox(kind,record_id,recipient_id)
 select event_kind,new.id,r.user_id from jobs_private.jobs_intake_email_recipients(event_kind,new.id) r
 on conflict(kind,record_id,recipient_id) do nothing;
 return new;
end;
$$;
revoke all on function jobs_private.jobs_queue_intake_email() from public,anon,authenticated,service_role;
create trigger jobs_queue_intake_email after insert on public.jobs_applications for each row execute function jobs_private.jobs_queue_intake_email();

create function public.jobs_claim_intake_emails()
returns table(id uuid,kind text,record_id uuid,recipient text,lease uuid)
language sql security definer set search_path='' as $$
 with due as (
  select q.id,q.kind,q.record_id,q.recipient_id from jobs_private.jobs_intake_email_outbox q
  where q.sent_at is null and q.skipped_at is null and q.attempts<8 and q.due_at<=now()
  order by q.due_at,q.id limit 8 for update skip locked
 ), eligible as (
  select d.id,r.email from due d
  left join lateral jobs_private.jobs_intake_email_recipients(d.kind,d.record_id) r on r.user_id=d.recipient_id
 ), claimed as (
  update jobs_private.jobs_intake_email_outbox q set
   lease=case when e.email is not null then gen_random_uuid() end,
   due_at=now()+interval '5 minutes',
   skipped_at=case when e.email is null then now() end,
   attempts=q.attempts+(e.email is not null)::int
  from eligible e where q.id=e.id returning q.id,q.kind,q.record_id,e.email,q.lease
 )
 select c.id,c.kind,c.record_id,c.email,c.lease from claimed c where c.lease is not null;
$$;

create function public.jobs_finish_intake_email(p_id uuid,p_lease uuid,p_sent boolean)
returns boolean language sql security definer set search_path='' as $$
 with finished as (
  update jobs_private.jobs_intake_email_outbox q set
   sent_at=case when p_sent then now() end,
   due_at=now()+least(interval '1 hour',interval '5 minutes' * power(2,greatest(q.attempts-1,0))),
   lease=null
  where q.id=p_id and q.lease=p_lease and q.sent_at is null and q.skipped_at is null
  returning 1
 ) select exists(select 1 from finished);
$$;
revoke all on function public.jobs_claim_intake_emails(),public.jobs_finish_intake_email(uuid,uuid,boolean)
 from public,anon,authenticated,service_role;
grant execute on function public.jobs_claim_intake_emails(),public.jobs_finish_intake_email(uuid,uuid,boolean) to service_role;

notify pgrst,'reload schema';
commit;

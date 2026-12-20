-- Configure the Vault secrets gary_jobs_vacancy_cleanup_url (the full,
-- project-specific https://<ref>.supabase.co/functions/v1/jobs-vacancy-image?cleanup=1
-- endpoint) and gary_jobs_vacancy_cleanup_key (the exact JOBS_VACANCY_IMAGE_CLEANUP_KEY
-- Edge Function secret) in the intended project before running this script.
-- Run only after the two managed vacancy storage migrations and worker deployment.
begin;

do $$
begin
  if to_regclass('cron.job') is null or not exists(select 1 from pg_extension where extname='pg_net') then
    raise exception 'Jobs vacancy cleanup requires Supabase Cron and pg_net';
  end if;
  if not exists(select 1 from vault.decrypted_secrets where name='gary_jobs_vacancy_cleanup_url'
    and decrypted_secret ~ '^https://[a-z0-9]{20}\.supabase\.co/functions/v1/jobs-vacancy-image\?cleanup=1$') then
    raise exception 'Jobs vacancy cleanup endpoint is missing';
  end if;
  if not exists(select 1 from vault.decrypted_secrets where name='gary_jobs_vacancy_cleanup_key' and length(decrypted_secret)>=32) then
    raise exception 'Jobs vacancy cleanup credential is missing';
  end if;
end;
$$;

select cron.schedule('gary-jobs-vacancy-image-cleanup','17 * * * *',$job$
  select net.http_post(
    url := (select decrypted_secret from vault.decrypted_secrets where name='gary_jobs_vacancy_cleanup_url'),
    headers := jsonb_build_object('Content-Type','application/json','x-jobs-cleanup-key',
      (select decrypted_secret from vault.decrypted_secrets where name='gary_jobs_vacancy_cleanup_key')),
    body := '{}'::jsonb,
    timeout_milliseconds := 65000
  )
$job$);

commit;

-- In the intended project, configure matching Vault and Edge Function secrets:
-- gary_jobs_media_cleanup_url = https://<project-ref>.supabase.co/functions/v1/jobs-media?cleanup=1
-- gary_jobs_media_cleanup_key = JOBS_MEDIA_CLEANUP_KEY
-- Run after the media management migration and worker deployment.
begin;
do $$
begin
  if to_regclass('cron.job') is null or not exists(select 1 from pg_extension where extname='pg_net') then
    raise exception 'Jobs media cleanup requires Supabase Cron and pg_net';
  end if;
  if not exists(select 1 from vault.decrypted_secrets where name='gary_jobs_media_cleanup_url'
    and decrypted_secret ~ '^https://[a-z0-9]{20}\.supabase\.co/functions/v1/jobs-media\?cleanup=1$') then
    raise exception 'Jobs media cleanup endpoint is missing';
  end if;
  if not exists(select 1 from vault.decrypted_secrets where name='gary_jobs_media_cleanup_key' and length(decrypted_secret)>=32) then
    raise exception 'Jobs media cleanup credential is missing';
  end if;
end;
$$;

select cron.schedule('gary-jobs-media-cleanup','7,22,37,52 * * * *',$job$
  select net.http_post(
    url := (select decrypted_secret from vault.decrypted_secrets where name='gary_jobs_media_cleanup_url'),
    headers := jsonb_build_object('Content-Type','application/json','x-jobs-cleanup-key',
      (select decrypted_secret from vault.decrypted_secrets where name='gary_jobs_media_cleanup_key')),
    body := '{}'::jsonb,
    timeout_milliseconds := 65000
  )
$job$);
commit;

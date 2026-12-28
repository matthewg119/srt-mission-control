-- 2026-12-28: the sub-daily crons move from Vercel to Supabase pg_cron.
--
-- WHY: the Vercel account is on Hobby, which refuses to deploy any cron that runs more than once
-- a day. These five left vercel.json in the same commit as this file; every daily cron stayed.
-- Supabase pg_cron + pg_net are free on the plan we already have, so the schedule lives here and
-- calls the SAME route with the SAME Bearer CRON_SECRET header Vercel used to send.
--
-- ‼️ __CRON_SECRET__ is a placeholder. Replace it with the value of CRON_SECRET in Vercel
-- Production before running. The secret is never committed. A wrong value fails closed: the
-- routes answer 401 and nothing runs. Check with the last query in this file.
--
-- Times are UTC, same as Vercel's.
-- Idempotent: each job is unscheduled by name before it is created.

create extension if not exists pg_cron;
create extension if not exists pg_net;

do $$
declare
  base   text := 'https://mission.srtagency.com';
  secret text := '__CRON_SECRET__';
  j      record;
begin
  for j in
    select * from (values
      ('srt-scraper-tick',     '*/5 * * * *',      '/api/cron/scraper-tick'),
      ('srt-outreach-sender',  '*/5 * * * *',      '/api/cron/outreach-sender'),
      ('srt-concierge-purge',  '17 * * * *',       '/api/cron/concierge-purge'),
      ('srt-cron-health',      '0 * * * *',        '/api/cron/cron-health'),
      ('srt-nudge-send',       '30 11,12 * * 1-5', '/api/cron/nudge-send')
    ) as t(name, schedule, path)
  loop
    perform cron.unschedule(jobid) from cron.job where jobname = j.name;
    perform cron.schedule(
      j.name,
      j.schedule,
      format(
        $cmd$select net.http_get(url := %L, headers := jsonb_build_object('Authorization', %L), timeout_milliseconds := 300000)$cmd$,
        base || j.path,
        'Bearer ' || secret
      )
    );
  end loop;
end $$;

-- Verify: five rows.
select jobname, schedule, active from cron.job where jobname like 'srt-%' order by jobname;

-- After ~5 minutes, the scraper and outreach calls should show status 200 (401 = wrong secret).
-- select id, status_code, left(content::text, 120) from net._http_response order by id desc limit 10;

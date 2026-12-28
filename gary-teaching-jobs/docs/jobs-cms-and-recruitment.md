# Teaching Jobs CMS and recruitment backend

This release is implemented locally and has not been deployed. The database migration was authorized and applied to the hosted project on 16 November 2026 (version `20261116043122`). Staff-bootstrap and optional draft-content seed SQL remain unapplied.

## Architecture and ownership

The site retains static HTML/ES modules, the existing gallery islands, and its public visual design. `/portal.html` adds a signed-in candidate and Jobs staff workspace. The app-local `cms-foundation/` release supplies presentation/editor conventions only. Its adapter uses Jobs-owned tables and RPCs; it does not obtain universal Gary administration rights.

The configured Supabase origin is the existing Gary project, `duyiihsmaqfgwezmsnjs`. The browser contains only its intentionally public publishable key. Auth credentials identify the same account across Gary apps; Jobs authorization is separately checked against **`jobs_private.staff_members`**. Neither Home nor Agency staff membership grants Jobs access.

Roles:

| Role | Content drafts/revisions/vacancy photos | Publish/archive | Recruitment/candidate data |
|---|---|---|---|
| editor | Yes | No | No |
| publisher | Yes | Yes | No |
| recruiter | No | No | Yes |
| admin | Yes | Yes | Yes |
| candidate | No | No | Own applications/documents only |

Only active Jobs memberships with verified Auth email are accepted. Jobs admins grant, change, suspend and restore memberships in Staff management (below); the operator script bootstraps the first owner. Neither path resets or deletes global Auth credentials.

## Candidate and staff sign-in

The public Sign in menu and mobile navigation offer separate Candidate login and Staff login links. The portal also keeps both choices visible, like Home and Agency:

- `/portal.html?access=candidate` opens candidate sign-in and My applications. An empty account explains where submissions will appear and offers Find vacancies and Introduce yourself actions.
- `/portal.html?access=staff` opens staff sign-in without candidate registration. An assigned editor/publisher opens content management; a recruiter opens Applications; an admin can use both.
- Existing `?view=cms` and `?view=applications` links select staff entry. Explicit `access=candidate` keeps the candidate area and lists only that account's applications, including when its owner also has a staff role.
- Both entries use the same existing Gary Auth credentials. Sign-in accepts existing passwords; the 12-character minimum applies to new candidate passwords and password recovery. Staff entry does not grant membership or reuse another site's roles.
- An account without Jobs membership sees Staff access not assigned. A permission-check failure has its own retry state and never grants access. Session validation has a visible loading state, a 12-second request timeout, and a retry action.
- Role switching preserves the vacancy, other query parameters and fragment. Browser history respects unsaved CMS drafts.
- Auth changes synchronize outside the Supabase callback. Same-user tab-focus/token events preserve the CMS draft; sign-out immediately removes private workspace content and invalidates pending responses.

The English and Vietnamese interface uses the same flow. These UI changes require a frontend deployment. They do not alter database policies or assign any staff accounts. The hosted capability RPC was checked with an unassigned authenticated role and correctly returned no staff permissions; the membership count was zero at verification.

## Staff management

Active Jobs admins see **Administration → Staff management** (`/portal.html?view=staff`). It lists every Jobs membership with name, email, role and access state, explains each role, and shows the latest 50 access changes in English or Vietnamese.

- **Assign:** enter the email of an existing Auth account with a verified email. Unknown, unverified and ambiguous addresses return the same message, so the form cannot be used to discover accounts. It never creates or invites Auth users; existing members are changed in the list instead.
- **Change, suspend, restore:** choose Editor, Publisher, Recruiter, Admin or No access. No access suspends the membership but keeps its role, history and recruitment assignments; suspended staff leave the assignee list. Suspension and any Admin change ask for confirmation. Each save sends the row version, so a stale screen gets a conflict instead of overwriting a newer change.
- **Database guards (checked against current rows, not the browser):** only active verified Jobs admins can call the staff RPCs; nobody can change their own access; **protected** memberships cannot be changed in the app; only a protected admin (a reviewed Jobs owner) can grant, change or remove Admin access; the last active verified admin cannot be suspended or demoted, including by direct SQL updates. Staff changes take a transaction lock so concurrent changes are checked one at a time.
- **Audit:** every membership insert, change and deletion, from the app or SQL, appends to `jobs_private.staff_audit_events` with the actor (none for database operators), a target email snapshot, and the before/after role, access and protection. Audit rows cannot be updated or deleted. Rejected attempts are not recorded.
- **Protected owners** are set by an operator with `supabase/setup-jobs-staff.sql`. Supply the verified Auth UUID, the Jobs Admin role, and `v_protected = true` for a reviewed Jobs owner.

Role changes apply to database permissions immediately. Another person's open portal keeps its previous navigation until they reload or sign in again; their requests already use the new role.

## Implemented content collections

Vacancies generate their URL automatically from the English job title, falling back to the Vietnamese title. There is no Page Address input. Vietnamese accents and punctuation are normalized, and repeated titles receive an automatic numeric suffix. The adapter checks saved drafts and visible published snapshots, then retries the database's specific URL uniqueness conflict if two editors save the same title concurrently. Other errors retain their original permission/version handling.

The assigned URL is fixed after the first save, including subsequent title edits. Published cards link to `/jobs/<saved-title-slug>`, which can be opened directly or refreshed through the Vercel rewrite and local server. Closing the detail view returns to listings; browser back/forward and interface-language changes preserve the vacancy context. Drafts and unavailable vacancies are never substituted with old reference listings at that URL. An unavailable route displays an unavailable/noindex state after its published-data check.

The vacancy handler reads published snapshots and serves vacancy-specific HTML with a title, description, and canonical URL. Missing or expired vacancies return HTTP 404. Backend failures return HTTP 503. The browser rechecks publication when opening a stored listing or returning to the tab.

- Vacancies: bilingual title, summary, body, requirements, benefits, salary; monthly hours, learner ages, recruiter email, source, closing date, employer/category/location references.
- Employer profiles: bilingual profile content and optional website/logo.
- Job categories and locations: independently managed bilingual taxonomy.
- Guides and FAQs: bilingual publishing and public rendering.

Draft save -> review -> publisher publish is enforced in the database, not just the UI. Publishing requires bilingual titles/summaries/body as applicable; vacancies additionally require a valid future/current closing date, contact email, and published employer/category/location references. An open vacancy prevents archiving or renaming a referenced profile.

Working drafts live in `jobs_cms_entries`. Public readers use `jobs_public_content` snapshots, and the database checks each new snapshot against the approved CMS version. Draft edits preserve the current published snapshot. Archive and hard deletion remove it. Every save, transition and restore records a revision. Writes require the expected version, so stale editors receive conflicts. Restoring a revision creates a fresh draft and version.

The Media Library was removed on 28 December 2026, because each section has its own upload. It was empty, and its table, upload code and buckets were deleted from the live server the same day. The `jobs-media` function stays: it serves account photos, the storage report and the cleanup. Employers have a logo link field but no upload.

## Recruitment and candidate flow

- Public page reads published snapshot vacancies and managed employer/category/location/guide/FAQ content.
- Published vacancies expire automatically from anonymous/public reads after their closing date.
- Apply opens `/portal.html?view=apply&vacancy=<uuid>`. The candidate signs in or confirms a new account email before submitting.
- The submission RPC validates the verified identity, explicit consent, published vacancy, daily intake quota, and idempotency key. It creates/updates the candidate profile and returns a durable `GJ-...` receipt.
- Retrying the same request key returns the same application and does not create another event/application.
- Candidate status, receipt and event history appear in My applications.
- Private PDF/DOCX CVs up to 10 MiB use the `jobs-cv` bucket and 60-second signed reads. The upload reservation gives each application and file fingerprint a stable Storage path. Retrying the same file can register an upload that was already stored. The application receipt remains visible and the candidate can retry from its detail panel.
- **Applications** and **Talent Pool** are listed under Recruitment for every staff role. Roles without recruitment access see an explanation instead of the page, and no candidate data is read.
- **Applications** shows the list beside the open application, or one at a time on narrow screens. Recruiters search by candidate name, email, phone, role or receipt code, and filter by stage and person. Names and roles are found with or without accents, from the start of a word; one or two letters have to be a whole word in a role. A phone number is found with or without spaces and whether it starts with 0 or +84. Filters and sorting apply as they change and stay in the browser tab until sign-out.
- The three totals count open applications with nobody assigned, applications from the last 7 days, and open applications that have waited 7 days or more. Choosing one filters the list to exactly those. Days are calendar days on the recruiter's own clock.
- Ticked applications on one page can be assigned to one person together. Closed applications cannot be ticked. What could not be saved stays ticked, with the reason.
- In an open application, the main button moves it to the next stage. Every stage change asks for confirmation first. The person assigned saves as soon as it changes. Notes show who wrote them and when. **History** lists each change of stage or person assigned. **Next application** opens the next one that still needs a decision. While the next page loads, the button says **Loading…**. If that fails, a message and **Try again** take its place and the open application stays.
- The address holds the open application (`?access=staff&view=applications&application=<id>`), so links, reloads and the browser's Back button return to it. On narrow screens Back closes the application and shows the list.
- The candidate profile window in Talent Pool can be resized or opened full screen on larger screens.
- Staff without a **Jobs display name** appear as Recruitment team 1, 2 and so on. An administrator sets the name in Staff management. Own and protected accounts cannot be changed there.
- Allowed progression: submitted -> screening -> shortlisted -> interview -> offer -> hired; rejection/withdrawal are allowed from open stages. Terminal outcomes cannot be arbitrarily rewritten. Assignment-only updates can retain the same stage. All transitions use expected versions and append events.
- In the Talent Pool profile window, **Add photo** or **Change photo** beside the picture uploads a candidate photo in one step (JPG, PNG or WebP, up to 10 MB). It needs a candidate with a Jobs account. Earlier photos stay under **Private candidate files** until someone deletes them.
- Candidate views cannot read recruitment notes or another candidate's records. Independent Home/Agency memberships cannot invoke CMS/recruitment writes.

## Honest unavailable state

The public site shows a loading, empty or unavailable state when it has no current catalogue response. Visitors can prepare an email to the recruitment team during an outage. The portal displays a provisioning message when its database is unavailable.

The homepage, vacancy URLs and sitemap fetch fresh snapshots on each request. Open public pages also refresh when visitors return to them. Optional source seed records remain editorial drafts until a publisher verifies the employer and closing date and publishes them.

## Vacancy rendering remediation (2 December 2026)

The read-only audit found 18 live vacancies with public snapshots matching their last approved revisions, and two archived vacancies with no public snapshot. **Full-Time Hiring Kindergarten Teacher in Ba Dinh, Hanoi** has ID `5a20c188-04f9-4365-9ce0-42967ddd1c20`. Its public copy matches revision 5. Ba Dinh is the only live vacancy with blank benefits in both languages. Its card showed a checkmark for the empty fields. The card now shows the approved summary in the selected language when both benefits fields are blank. Revisions 3 and 5 have the same descriptions in both languages. Revision 3 used blank hours and revision 5 explicitly selected Flexible Hours. Two other live vacancies still use blank or absent hours.

The prior fallback ran only when the catalogue request failed. A successful response that omitted the selected vacancy could show an unavailable page even when its direct endpoint had the full approved copy. The updated page checks the same-origin public endpoint when a selected vacancy is missing, incomplete or the catalogue request fails. Direct URLs keep the server-rendered content during the browser recheck. A confirmed public 404 removes the content and Apply link. Legacy vacancies with unspecified hours display their approved copy with the hours field omitted.

1. From `gary-teaching-jobs`, run `node --test tests/jobs-public.test.mjs tests/jobs-seo.test.mjs`. Run the focused database fixture checks with `node --test --test-name-pattern='vacancy draft revisions|applications are durable|Vacancy RPCs reject invalid hours' tests/jobs-database.test.mjs tests/jobs-vacancy-workflow.test.mjs`.
2. Have the database operator run the read-only preflight below on the shared Jobs Supabase project. Expect zero rows. The audit found exact snapshot matches, so this rollout requires only application changes. If the preflight finds drift, review the last publication action for each returned ID before preparing a separate repair. Any repair must use its last approved published revision and preserve publication identity and dates. A later archive or withdrawal ends eligibility for repair.
3. After release approval, deploy the reviewed application changes to Vercel project `gary-jobs`. Include `api/vacancy.js`, `dist/app.js`, `dist/jobs-public-content.js`, `dist/styles.css` and `dist/jobs-public-theme.css`. The application release restores rendering for already-published vacancies automatically.
4. On `https://jobs.garyhome.vn/`, check that the Ba Dinh card shows its approved summary below Flexible Hours in English and Vietnamese. Confirm that the adjacent cards with approved benefits still display their benefits and checkmarks. Open `/jobs/full-time-hiring-kindergarten-teacher-in-ba-dinh-hanoi` and its `?lang=vi` variant and confirm the complete description and requirements. Refresh each URL and verify Apply points to the existing vacancy ID. Repeat the direct visit signed out and signed in. Also check the legacy blank-hours vacancy at `/jobs/full-time-hiring-english-teacher-in-quang-minh-hanoi`. Its body should appear with the hours field omitted.
5. In a test environment, publish a new bilingual fixture vacancy, verify its card and both detail languages, then save a draft edit with different title and body. Check that anonymous and signed-in public pages and the JSON endpoint still return the approved copy. Verify that a withdrawn test vacancy returns 404. If the application release needs rollback, use the previous approved Vercel deployment.

Read-only preflight for missing or different public snapshots

```sql
begin read only;

with last_action as (
  select distinct on (entry_id) entry_id, version, status, snapshot
  from public.jobs_cms_revisions
  where status in ('published', 'archived')
     or snapshot->>'publication_action' = 'withdrawn'
  order by entry_id, version desc
)
select e.id, p.slug as public_slug, e.status as cms_status,
       r.status as last_action, r.version as revision_version, p.version as public_version
from public.jobs_cms_entries e
left join last_action r on r.entry_id = e.id
left join public.jobs_public_content p on p.id = e.id
where e.kind = 'vacancy' and (
  (p.id is null and (e.status = 'published' or (e.status <> 'archived' and r.status = 'published')))
  or (p.id is not null and (
    e.status = 'archived' or r.status is distinct from 'published'
    or not coalesce(r.snapshot @> (to_jsonb(p) - array['data', 'expires_on', 'published_at', 'updated_at']), false)
    or (r.snapshot->>'published_at')::timestamptz is distinct from p.published_at
    or (r.snapshot->>'updated_at')::timestamptz is distinct from p.updated_at
    or p.expires_on is null or p.expires_on > (r.snapshot->'data'->>'closes_on')::date
    or not coalesce(p.data = r.snapshot->'data' or (
      jsonb_typeof(r.snapshot->'data'->'vacancy_image') = 'object'
      and p.data = ((r.snapshot->'data') - 'vacancy_image') || jsonb_build_object(
        'vacancy_images', jsonb_build_array((r.snapshot->'data'->'vacancy_image') || '{"cover":true}'::jsonb)
      )
    ), false)
  ))
)
order by e.id;

rollback;
```

## Vacancy-image storage pilot (local implementation, 17 December 2026)

The `20261217062539_jobs_vacancy_image_storage_providers.sql` migration adds immutable provider/bucket locators to vacancy images, defaulting historical and legacy reservations to Supabase. New managed reservations read the private `jobs_private.vacancy_image_storage_settings` singleton. The initial setting selects Supabase. The image UUID remains the object key and the published image URL remains addressable by that UUID.

The vacancy-image Edge Function uses the repository-local shared storage adapters and verifies uploaded metadata and storage identity before the service-only readiness transition. Staff previews require the current Jobs editor permission. Supabase preview grants also use the caller's Storage RLS context. R2 preview grants last 120 seconds. Both buckets remain private. For a published R2 photo, the function checks the published snapshot and then sends the browser to a signed R2 link that lasts 10 minutes, and browsers may reuse that answer for 5 minutes. A photo stored in Supabase is still streamed through the function. Permanent deletion retains the protected Jobs administrator check and records a tokenized provider-specific claim. Uncertain deletions stay visible for retry with restoration disabled until the file outcome is reconciled.

For an authorized isolated staging release, use this order:

1. Apply the new migration to the staging database. Provision a dedicated private R2 bucket and bucket-scoped object read/write credentials that permit bucket and object metadata checks.
2. Configure the Edge Function's server-only `JOBS_VACANCY_R2_BUCKET`, `JOBS_VACANCY_R2_ACCOUNT_ID`, `JOBS_VACANCY_R2_ACCESS_KEY_ID` and `JOBS_VACANCY_R2_SECRET_ACCESS_KEY`. The optional `JOBS_VACANCY_R2_JURISDICTION` selects the jurisdiction endpoint; its default is `default`. Keep these credentials in managed function secrets. R2 transfers use the server-mediated image upload and delivery routes.
3. Deploy the compatible Edge Function and portal with the database selection still set to Supabase. Validate existing image previews, publishing, restoration and cleanup. Confirm the previous function's Supabase-only RPCs cannot claim or settle R2 rows.
4. Enable R2 for new managed reservations by updating the private settings singleton to `provider='r2'` and the exact configured bucket through an authorized database operator. Validate a mixed gallery, draft privacy, publisher/owner permissions, role revocation, interrupted uploads and verified deletion. Review actual storage requests and latency using disposable fixture files.
5. For a write-selection rollback, set the singleton back to `provider='supabase', bucket='jobs-vacancy-images'`. Keep the compatible function and R2 credentials available for existing R2 images and cleanup.

Local verification uses the targeted vacancy-image handler, editor and workflow tests with fake Auth/Storage and an ephemeral database. Hosted migration, secrets, Edge Function deployment, live R2 service validation and write-selection activation require separate authorization.

### Moving the existing photos to R2

Done in production on 26 December 2026. All 50 vacancy photos (5.5 MB) were copied to `garyjobs-r2-vacancy-images` under the same UUIDs, and `supabase/ops/move-vacancy-photos-to-r2.sql` then pointed their records to R2 and sent new uploads there. Moving the files alone does not keep the photos out of Supabase's monthly traffic allowance, because everything an Edge Function sends also counts. The function therefore has to answer with an R2 link, not with the photo itself. For that one update, the script turned off the rule that fixes a photo's location, and turned it on again.

- **Key:** `JOBS_VACANCY_R2_ACCESS_KEY_ID` in the Edge Function secrets must be the same Access Key ID as `JOBS_CANDIDATE_R2_ACCESS_KEY_ID`. If it is wrong, R2 refuses the photo function and vacancy photos do not load.
- **Check:** every hour, at 17 minutes past, the function lists the files in R2. This shows its last answer, which must have a file count in `"observed"` and no `"failed"`:

  ```sql
  select created, content from net._http_response where content like '%inventory%' order by created desc limit 1;
  ```

- **Undo:** `supabase/ops/undo-move-vacancy-photos-to-r2.sql` points the photos back to their originals in Supabase and sends new uploads there again. Photos uploaded to R2 after the move stay in R2.
- **Originals:** they are still in the Supabase bucket `jobs-vacancy-images`. Deleting a moved photo in the portal removes the R2 file but not its original, so delete the originals once the undo is no longer needed.
- **Staging** uses the same bucket and lists these photos as unregistered. Its media page cannot delete them.

### Staging validation runner

`scripts/validate-vacancy-storage-staging.mjs` provides separate transport, seed, verification and cleanup commands for the isolated, migrated staging project. It rejects the Jobs production Supabase project, requires the configured staging project reference to match its API origin, checks that the Supabase media bucket is private, and uses only the named vacancy-image R2 bucket. The staging R2 bucket must have public access disabled, including any public development or custom domains.

Configure the following variables securely in the staging command environment. Use current disposable account access tokens, and keep all keys and tokens out of source files and fixture manifests.

| Variable | Staging value |
|---|---|
| `JOBS_STAGE_PROJECT_REF`, `JOBS_STAGE_SUPABASE_URL` | Exact isolated project reference and canonical HTTPS Supabase origin |
| `JOBS_STAGE_SUPABASE_SERVICE_ROLE_KEY`, `JOBS_STAGE_SUPABASE_PUBLISHABLE_KEY` | Project-specific server and public API keys |
| `JOBS_STAGE_R2_ACCOUNT_ID`, `JOBS_STAGE_R2_BUCKET` | R2 account and dedicated private staging bucket |
| `JOBS_STAGE_R2_ACCESS_KEY_ID`, `JOBS_STAGE_R2_SECRET_ACCESS_KEY` | Bucket-scoped S3 credentials |
| `JOBS_STAGE_R2_JURISDICTION` | Optional jurisdiction, default `default` |
| `JOBS_STAGE_OWNER_ACCESS_TOKEN` | Verified protected Jobs admin token for the isolated project (workflow commands) |
| `JOBS_STAGE_DENIED_ACCESS_TOKEN` | Separate authenticated account without CMS edit access (verification command) |

After the staging environment and hosted writes have been authorized, run from the Teaching Jobs repository using its pinned Edge Function import configuration. Keep the fixture manifest in a dedicated temporary directory. For example, define a reusable command in the local shell:

```sh
mkdir -p /private/tmp/jobs-storage-stage
stage_manifest=/private/tmp/jobs-storage-stage/fixture.json
stage_validate() {
  deno run --no-lock --config supabase/functions/jobs-vacancy-image/deno.json \
    --allow-env --allow-net \
    --allow-read=dist/assets,/private/tmp/jobs-storage-stage \
    --allow-write=/private/tmp/jobs-storage-stage \
    scripts/validate-vacancy-storage-staging.mjs "$@"
}
```

1. `stage_validate transport` uploads distinct PNG fixtures to the same generated key in both private buckets, verifies metadata, bytes, signed and unsigned reads, duplicate-write rejection, copying, provider isolation and confirmed removal of its temporary objects.
2. With new image reservation selection set to Supabase, run `stage_validate seed "$stage_manifest"`. This creates a uniquely named disposable draft, uploads and attaches one Supabase image, and checks private staff preview and public denial. The manifest records fixture IDs and provider locations only.
3. After authorized staging selection of R2, run `stage_validate verify "$stage_manifest"`. The runner adds an R2 image, exercises staff preview and denied-account requests, publishes the mixed gallery, verifies public GET/HEAD and revalidation, checks the live snapshot during draft removal, then verifies managed deletion of the R2 image and continuity of the Supabase image. A successful run archives the disposable vacancy, detaches its photographs and verifies both storage removals. The archived fixture retains the CMS audit history.
4. If verification is interrupted, `stage_validate cleanup "$stage_manifest"` reconciles only the recorded fixture. It confirms vacancy identity and checks each image's membership in that vacancy's removed-photo list before invoking the existing protected-owner deletion workflow. A missing or unresolved reservation receipt requires operator review of the recorded fixture marker and the existing abandoned-upload cleanup workflow. Keep the manifest until physical removal is confirmed.

The runner leaves provider selection to the authorized staging operator. Validate write-selection rollback with a retained R2 image in the isolated environment before enabling a production pilot. The real R2 bucket's domain exposure, network latency and provider response compatibility remain staging acceptance checks. The runner's local synthetic tests can be executed without network access using `node --test tests/jobs-vacancy-storage-staging.test.mjs`.

## Rollout (database migration applied; remaining steps pending)

1. Review `supabase/migrations/20261116043122_teaching_jobs_cms_and_recruitment.sql` against the intended shared project. It creates only `jobs_*`/`jobs_private` objects and app bucket guards. No Home/Agency roles are reused.
2. The reviewed migration was applied on 16 November 2026; do not rerun it. Hosted grants/RLS, Storage MIME/size rules and security advisors were checked afterward. No Jobs content or staff membership was seeded automatically.
3. Staff management needs `supabase/migrations/20261117195500_jobs_staff_role_management.sql`, which is **not applied**. Apply it only with approval. It changes only Jobs objects: new `staff_members` columns with safe defaults (existing memberships and assignments are kept), staff triggers, the audit table, the staff RPCs and two new `jobs_capabilities()` keys.
4. For staff bootstrap, apply the Jobs staff-eligibility migration and use the reviewed Auth UUID in `supabase/setup-jobs-staff.sql`. Set the role explicitly. Set `v_protected` to true only for a reviewed Jobs owner.
5. Configure permitted Auth callback/recovery URL `https://jobs.garyhome.vn/portal.html` and any intended localhost test URL. Existing email delivery/confirmation settings belong to the shared Auth project and must be checked before launch.
6. Sign in as a Jobs publisher/admin; create and publish employer/category/location profiles before vacancies. Import draft reference content only if editorial owners want it. Verify current eligibility, terms, closing dates and employer identity before publication.
7. Apply `20261124162809_jobs_cv_upload_recovery.sql` before releasing the updated portal. Deploy the vacancy image Edge Function and the Jobs site with `api/vacancy.js`. In the target environment, verify candidate signup, receipts, CV isolation and retry, publication, recruitment stages, and role revocation.
8. Define retention/deletion, mail notifications, malware scanning, employer portal access, and operational monitoring before broader recruitment rollout. These integrations are not silently claimed by this release.

## Local verification

- `npm run build`: pinned SDK bundle, existing gallery/menu build, asset/syntax checks.
- `npm test`: shared runtime tests, public published-content/fallback/XSS tests, portal role/receipt/signout tests, and isolated in-memory Postgres tests.
- `npm run test:db`: applies the prepared SQL only to an ephemeral PGlite instance, with fake Auth/Storage fixtures. It never contacts hosted Supabase. It includes the staff-management guards, audit trail and operator script.

Database tests cover CMS capabilities, unrelated-app rejection, bilingual validation, review/publish gates, stale-version conflicts, revision restore, live snapshot retention, expiry/reference rules, candidate isolation, idempotent receipts, verified-email gating, stage/assignee enforcement, private notes and restrictive CV policies even when an unrelated permissive storage policy exists.

Final integration regressions also cover browser-history cancellation/confirmed CMS teardown, visible bilingual vacancy salaries, employer profile body/website/logo rendering, unsafe employer URL rejection, and attempts to archive a renamed working employer/category/location while its previous published slug is still referenced. The final local suite passes **22 tests**; the production build and `git diff --check` pass. These are local/mock/in-memory checks, not hosted deployment or real-browser acceptance.

Current limits: recruitment history shows the latest 100 events/documents and 20 notes with explicit labels; content revision/media lists show the latest 100. The first release does not send email to candidates, schedule interviews, run malware scans, expose an employer self-service portal, or implement privacy deletion automation. No live backend/SMTP/storage/browser deployment verification is claimed.

## Vacancy storage readiness hardening

The Jobs production browser configuration previously pointed directly at the shared production Supabase project. The build now generates the public Jobs configuration from the deployment context before packaging either the static portal or the public vacancy functions.

- Netlify's production deployment retains the current production project and public key. For an isolated branch or deploy preview, set `JOBS_SUPABASE_URL` and `JOBS_SUPABASE_PUBLISHABLE_KEY` together in that branch's Builds environment. The build rejects missing values, a production project/key in a branch deployment, and secret API keys. Local Git branch builds enforce the isolated project requirement too. The generated configuration includes public values only. Run the existing `npm run build` as the Netlify build command.
- The production provider migration `20261217062539_jobs_vacancy_image_storage_providers.sql` was absent in the last read-only check. Apply it before `20261220130236_jobs_vacancy_media_readiness.sql` in the intended isolated database. Both start with the Supabase provider selected and preserve existing objects.
- The readiness migration adds idempotent upload request identities and SHA-256 evidence, active write leases, retryable deletion checkpoints, deletion receipts, and private inventory tables. R2 PUT requests sign their fixed content length. The Edge Function verifies R2 read-back bytes before confirming the reserved image, and an interrupted browser retry uses the same request identity and prepared bytes.
- The protected Jobs administrator can open Vacancy Storage & Media Management inside **Administration → Storage & Media Management**. It includes registered media, R2 observations, missing files, removed/abandoned files, review, deletion history, search, pagination, inspection of registered photos, and held confirmation for cleanup or explicit permanent deletion. Photos marked Recoverable were removed before the permanent-deletion workflow below. They cannot be put back and stay until someone deletes them. A failed scan retains the preceding completed observation. Unexpected or retired objects seen in the bucket require review, since the bucket may be reused by a later deployment.
- Deploy the updated `jobs-vacancy-image` Edge Function after the migrations. Configure its existing server-only `JOBS_VACANCY_IMAGE_CLEANUP_KEY` secret, and in the same Supabase project create the matching Vault secret `gary_jobs_vacancy_cleanup_key` and a Vault secret `gary_jobs_vacancy_cleanup_url` containing that project's full `https://<project-ref>.supabase.co/functions/v1/jobs-vacancy-image?cleanup=1` endpoint. Run `supabase/ops/schedule-jobs-vacancy-cleanup.sql` only after the intended project and activation have been authorized. It creates the hourly Jobs-specific cleanup job, including bounded R2 inventory scans when configured. The existing 24-hour abandoned-upload eligibility and protected permanent-deletion checks are preserved.

### Jobs R2 media management

The four R2 buckets serve vacancy images, candidate CVs/documents, account and candidate photos and the private deletion queue. Keep every bucket private. Published vacancy images are delivered through their stable Edge Function URLs. Existing Supabase objects retain their provider, except vacancy photos moved with the steps in "Moving the existing photos to R2". The candidate, avatar and deletion keys include the Supabase project reference, so a shared physical bucket can safely be used by the staging and production databases. Vacancy keys retain their existing immutable UUIDs; unfamiliar UUIDs are retained for review.

Protected Jobs Owners can open **Administration → Storage & Media Management** for registered counts, physical bucket scans, current providers, pending/recoverable files, missing files, review and deletion history. Candidate file names and account identities are omitted from the site-wide inventory. Every other staff role sees the menu item and a message that the section is off-limits. The `jobs-media` function and the database also refuse the report to them, including ordinary administrators. The "How cleanup works" chart in `dist/jobs-media-management.js` repeats the rules and schedules below, so update it when they change. Protected Jobs Owners may run global cleanup and confirm review or deletion actions. Explicit user deletion is permanent. Abandoned uploads and replaced account photos eligible for quarantine enter the private deletion bucket only after the copied bytes are verified. The worker expires a quarantined object seven days after verification and source removal.

Apply `20261221155317_jobs_vacancy_permanent_photo_deletion.sql` and redeploy `jobs-vacancy-image` before releasing the permanent vacancy-photo deletion workflow. Deleting or replacing a vacancy photo updates the draft and the live gallery in a single transaction, preserving all other published fields. Deleting a live photo requires publisher access. The existing provider-specific worker immediately attempts permanent removal of the detached object and retries incomplete work on its existing schedule. Revision restoration preserves historical text while omitting deleted photos. No new secrets are needed.

**Staging setup** (use the staging project ref `bcxhnggfycsjeqcdyysd`):

1. Apply `20261220180150_jobs_candidate_media_r2.sql` if pending, followed by `20261220184826_jobs_media_management.sql` and `20261228055041_jobs_media_library_removal.sql`. Existing vacancy migrations must already be installed.
2. Ensure the previous candidate and vacancy R2 server secrets are configured. The unified worker uses `JOBS_CANDIDATE_R2_ACCOUNT_ID`, `JOBS_CANDIDATE_R2_ACCESS_KEY_ID` and `JOBS_CANDIDATE_R2_SECRET_ACCESS_KEY` with read/write access to the four buckets. The vacancy worker continues using its `JOBS_VACANCY_R2_*` variables and requires access to the vacancy and deletion buckets. Create a new random `JOBS_MEDIA_CLEANUP_KEY` Edge Function secret of at least 32 characters.
3. Deploy `jobs-media` and redeploy `jobs-vacancy-image` from the Teaching Jobs directory. Deploy `jobs-candidate-media` if its previous version is missing. Deploy the existing `jobs-profile-avatar` function if the legacy Supabase avatar route is needed; staging did not have that function deployed at the time of this check.
4. In Supabase Vault add `gary_jobs_media_cleanup_url` with the full staging `/functions/v1/jobs-media?cleanup=1` URL, and `gary_jobs_media_cleanup_key` with the matching cleanup key. Execute `supabase/ops/schedule-jobs-media-cleanup.sql`. Ensure the existing vacancy cleanup job has also been configured using its corresponding Vault secrets and `schedule-jobs-vacancy-cleanup.sql`.
5. In the staging SQL Editor, activate the write providers:

```sql
update jobs_private.vacancy_image_storage_settings
set provider='r2', bucket='garyjobs-r2-vacancy-images' where singleton;
update jobs_private.candidate_media_settings set enabled=true where singleton;
update jobs_private.media_r2_settings set avatar_enabled=true where singleton;
```

6. Commit/push the `R2migration` branch and allow Netlify to redeploy. No additional Netlify variables are required. Validate the branch with separate testing data before merging. The same migrations, workers, cleanup configuration and provider activation will be required in production when its release is authorized.

The deletion queue is intentionally governed by the database worker rather than a bucket-wide lifecycle rule, so retention starts only after a successful copy and source removal. Unregistered objects outside the project namespace, and objects whose stored identity does not match the registry, remain available for review. Physical bucket totals include both projects when the bucket is shared. Unregistered objects above the 10 MB application media limit require manual R2 review.

### Removing the Media Library from another database

The staging project still has its copy. To remove it there:

1. Deploy `jobs-media`. It works before and after the database update.
2. Apply `20261228055041_jobs_media_library_removal.sql`. It changes nothing if the library still holds a record or a file.
3. Check that the Supabase bucket `jobs-media` is empty, then run `supabase storage rm -r ss:///jobs-media --remote=<project-ref> --experimental`. This command also deletes any files in the bucket.

The R2 bucket `garyjobs-r2-jobs-media` was shared by both projects and is already deleted. Two mentions stay on purpose. The `jobs_storage_*_guard` rules still name the old bucket, because the same rules protect CVs. Gary Home's cleanup still lists `jobs_cms_media`, and skips a table that does not exist.

## Email to staff about new applications

Every active recruiter and administrator with a confirmed email address gets one email per new application. The email holds no candidate details, only a link that opens that application in the staff portal after sign-in.

`supabase/migrations/20261224082100_jobs_intake_emails.sql` puts one row per staff member in a private queue in the same transaction that saves the application. `netlify/functions/intake-email.mjs` empties the queue every five minutes and does nothing until `INTAKE_EMAIL_ENABLED` is `true`. Access is checked again just before sending, so somebody who has lost it, or an application that was withdrawn, is skipped. A failed email is tried again after 5, 10, 20, 40 and then 60 minutes, eight attempts in all.

**To switch it on**

1. Run the migration once in the SQL Editor of the Jobs production project. Do this shortly before step 3, because applications that arrive while sending is off wait in the queue and are all emailed later.
2. In Netlify, add these settings to the Jobs project. Mark the key and the password as secret. The others may be marked too: Netlify normally stops a build when a value marked as secret also appears in the site's files, so `netlify.toml` lists them as exceptions.

| Setting | Value |
| --- | --- |
| `INTAKE_EMAIL_SUPABASE_URL` | The address of the Jobs production project, the same as `supabaseUrl` in `dist/jobs-config.js` |
| `INTAKE_EMAIL_SUPABASE_SECRET_KEY` | A secret API key of that same project |
| `INTAKE_SMTP_HOST` | The mail server |
| `INTAKE_SMTP_PORT` | `465`, `587` or `2525` |
| `INTAKE_SMTP_USER` and `INTAKE_SMTP_PASSWORD` | The mail login |
| `INTAKE_SMTP_FROM` | The sender address. The mail login must be allowed to send from it |

3. Add `INTAKE_EMAIL_ENABLED` with the value `true`, then deploy again. New settings only reach the function with a new deploy.
4. Send a test application, then open the `intake-email` function in Netlify and choose **Run now**. If no email arrives, its log shows why:

| Log | Cause |
| --- | --- |
| No message | `INTAKE_EMAIL_ENABLED` is not exactly `true`, or nothing is waiting |
| `Intake email configuration is incomplete` | A setting is missing, or the address, port or sender is not valid |
| `Intake email queue could not be processed` | The Supabase key is wrong, or the migration has not been run |
| `Intake email deliveries not confirmed` | The mail server refused or could not be reached |

**To switch it off**, set `INTAKE_EMAIL_ENABLED` to `false` and deploy again. To drop the emails that are still waiting:

```sql
update jobs_private.jobs_intake_email_outbox set skipped_at=now() where sent_at is null and skipped_at is null;
```

**To remove it completely**, switch it off first, then run:

```sql
begin;
drop trigger jobs_queue_intake_email on public.jobs_applications;
drop function public.jobs_claim_intake_emails(), public.jobs_finish_intake_email(uuid,uuid,boolean),
 jobs_private.jobs_queue_intake_email(), jobs_private.jobs_intake_email_recipients(text,uuid);
drop table jobs_private.jobs_intake_email_outbox;
notify pgrst,'reload schema';
commit;
```

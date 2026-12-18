# Gary Group storage interface v1

This server-side module is shared by Gary Home, Gary Visa and Gary Teaching Jobs. Its canonical source is in Gary Home at `supabase/functions/_shared/storage/`. Each application carries a repository-local copy in the same location, so independent Vercel and Supabase Edge Function deployments can import it locally.

## Object references and routing

Store an explicit `provider`, `bucket` and `key` with each new upload reservation and its completed file record. For an existing record with a known Supabase bucket and raw object key, use `legacySupabaseRef`. Existing persisted URLs continue through their application's current URL resolver until that resolver is adapted. Object keys contain raw path components, including ordinary spaces and Unicode. Ambiguous URL syntax, traversal components and malformed keys fail validation for review.

```js
import {createStorage, createSupabaseAdapter, legacySupabaseRef, storageRef} from './storage/index.mjs';

// Server-side configuration for one application and one authorized workflow.
const storage = createStorage({
  adapters: {supabase: createSupabaseAdapter(supabaseClient)},
  buckets: [
    {provider: 'supabase', bucket: 'jobs-vacancy-images', publicRead: false},
  ],
});

const existing = legacySupabaseRef('jobs-vacancy-images', savedImageId);
const details = await storage.stat(existing);
const stream = await storage.download(existing);

// A new reservation may use this locator once an R2 adapter and bucket are enabled.
const future = storageRef('r2', 'jobs-vacancy-images', reservedImageId);
```

The router dispatches exclusively to the provider of the supplied reference, scoped to the application's configured buckets. Bucket visibility is configured server-side. `publicUrl` is available only for a configured public bucket. An unavailable provider fails explicitly. Provider selection belongs in the application's durable reservation record, including during retries. Configure additional providers only when their adapters and permissions are ready.

## Operations and lifecycle

| Operation | Contract |
| --- | --- |
| `upload(ref, body, options)` | Create-only upload and write receipt, with content type, cache duration and optional metadata. |
| `download(ref, options)` | Readable byte stream, with optional abort signal. |
| `stat(ref)` | Size, content type, and available provider identity/version/ETag. |
| `publicUrl(ref)` | Stable public URL for a configured public bucket. |
| `signUpload(ref, options)` | PUT URL, required request headers and provider-granted validity period. Supabase grants two hours. |
| `signDownload(ref, options)` | Expiring download URL, optionally with a requested attachment filename. |
| `copy(source, destination)` | Copy within the same provider and bucket, consuming a distinct reserved destination key. |
| `remove(ref)` | Single-object removal receipt with an explicit acknowledgement flag. |

The Supabase adapter uses the application's existing SDK client, including its authenticated request context. It creates signed URLs through the provider API. The R2 adapter implements the same `StorageAdapter` interface using signed S3 requests.

## R2 configuration

The application injects a server-side `AwsClient` signer. In a Supabase Edge Function, import `AwsClient` from `npm:aws4fetch@1.0.20`. A Node application can supply the same pinned npm library. The shared module uses dependency injection to support both runtimes.

```js
import {AwsClient} from 'npm:aws4fetch@1.0.20';
import {createR2Adapter} from './storage/r2.mjs';

const r2 = createR2Adapter({
  accountId: r2Config.accountId,
  signer: new AwsClient({
    accessKeyId: r2Config.accessKeyId,
    secretAccessKey: r2Config.secretAccessKey,
    service: 's3', region: 'auto', retries: 0,
  }),
  uploadExpiresInSeconds: 300,
});

const storage = createStorage({
  adapters: {supabase: createSupabaseAdapter(supabaseClient), r2},
  buckets: [
    {provider: 'supabase', bucket: 'jobs-vacancy-images', publicRead: false},
    {provider: 'r2', bucket: r2Config.bucket, publicRead: false},
  ],
});
```

Use bucket-scoped credentials from the application's existing server-only secret configuration. The default S3 endpoint uses the account ID. Optional `jurisdiction` values select `eu`, `us` or `fedramp` endpoints. Provide `publicOrigins` as a bucket-to-HTTPS-custom-domain mapping for approved public buckets.

- R2 direct PUT accepts sized `Blob`, `ArrayBuffer` or `Uint8Array` bodies. Large or unknown-length streaming uploads need the later multipart integration. Downloads return streams.
- Both direct PUT and presigned PUT use signed `If-None-Match: *`. Same-bucket copy uses R2's conditional destination header. Reconcile ambiguous writes before retrying.
- Browser PUT requires every header returned by `signUpload`, including `if-none-match`, `content-type` and `cache-control`, to pass the bucket's CORS policy. Allow the appropriate application origins and expose ETag where necessary.
- The adapter uses RFC 2047 encoded values for Unicode S3 custom metadata, including original filenames. Metadata keys use ASCII header-compatible names.
- Missing object checks verify bucket availability with `HeadBucket`. The maintenance credential needs the corresponding access. ETags remain opaque evidence; verify actual file bytes when a checksum is required.
- Private signed upload grants remain usable until their expiry. Keep reserved keys unique and defer cleanup until outstanding grants and in-flight writes can no longer create the object.

Reference documentation is available for [R2 presigned requests](https://developers.cloudflare.com/r2/api/s3/presigned-urls/), [conditional writes](https://developers.cloudflare.com/r2/api/s3/conditional-operations/) and [Unicode metadata](https://developers.cloudflare.com/r2/api/s3/extensions/).

## Application responsibilities

- Authenticate and authorize each action against the application's current membership, resource ownership and publication rules before invoking storage. Resolve bucket and key from trusted records or server-generated reservations.
- Preserve input validation and media processing. Verify actual stored size, MIME/content integrity and the appropriate checksum before making a reserved file available. Provider ETags are opaque identity evidence, including for multipart objects.
- Persist authorization and upload intent before issuing signed upload grants. Signed URLs are bearer credentials. Keep their desired validity short where the provider permits it and enforce reservation expiry independently. Never log signed URLs.
- Reconcile uncertain write responses against authoritative storage and the reservation before retrying. Application-specific upload recovery, publication, reference checks, leases, trash and retention policies govern lifecycle transitions.
- Before copy or removal, hold the application's durable claim and verify current references, object identity, ownership and applicable recovery rules. Copy and removal receipts require independent verification before replacement or permanent deletion is settled. Confirm physical absence using the application's authorized maintenance context.

## Teaching Jobs vacancy-image pilot

The first application integration involves the private vacancy-image bucket. Before enabling R2 reservations:

1. Persist provider and bucket alongside each image ID in `jobs_private.vacancy_images`, preserving Supabase for historical rows. Retain caller-scoped creation and the existing editor, rate-limit and draft checks.
2. Update the server-side readiness transition to verify the reserved provider's stored object, including size and MIME, and recheck the uploader's current eligibility. Retain compatibility with existing Supabase reservations during rollout.
3. Resolve the existing public image endpoint from a publication-authorized provider reference. Add an authenticated, provider-aware staff preview resolver for draft imagery and retain the publication boundary.
4. Extend the cleanup and forget claims to identify the exact provider and object key. Settle deletion only after the authorized maintenance workflow confirms absence. Keep legacy cleanup restricted to its own provider during a mixed-version rollout.

Local tests exercise the installed Supabase SDK and a real SigV4 signer against isolated, synthetic endpoints. A separately authorized staging environment is required to confirm R2 service responses, CORS, signed attachment filename handling, provider isolation, and mixed-provider database transitions before activating the pilot. Application-specific migrations, handlers and preview integration follow this transport release.

## Independent releases

Run these commands from Gary Home in the workspace containing all three repositories:

```sh
node scripts/sync-storage.mjs
node scripts/sync-storage.mjs --check
node --test tests/shared-storage.test.mjs tests/r2-storage.test.mjs
```

Review the app-local copies and release each repository independently. Sync copies source files only.

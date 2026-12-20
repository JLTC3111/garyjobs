// Storage transport only. Callers must authorize the operation and obtain the
// locator from a trusted application record or a persisted upload reservation.
const providers = new Set(['supabase', 'r2']);
const bucketPattern = /^[a-z0-9][a-z0-9._-]{0,99}$/;

export class StorageOperationError extends Error {
  constructor(code, status) {
    super(`Storage operation failed (${code})`);
    this.name = 'StorageOperationError';
    this.code = code;
    this.status = status;
  }
}

export function storageRef(provider, bucket, key) {
  if (!providers.has(provider) || typeof bucket !== 'string' || !bucketPattern.test(bucket) ||
      typeof key !== 'string' || !key || key !== key.trim() || /[\\%?#\p{Cc}\p{Cf}]/u.test(key) ||
      key.split('/').some(part => !part || part === '.' || part === '..') ||
      new TextEncoder().encode(key).length > 1024) {
    throw new StorageOperationError('invalid_reference');
  }
  // Reject malformed Unicode before a URL is constructed by either provider.
  try { encodeURIComponent(key); } catch { throw new StorageOperationError('invalid_reference'); }
  return Object.freeze({provider, bucket, key});
}

export function legacySupabaseRef(bucket, key) {
  return storageRef('supabase', bucket, key);
}

function validateUploadOptions(options) {
  if (!options || typeof options.contentType !== 'string' ||
      !/^[\w.+-]+\/[\w.+-]+$/.test(options.contentType) ||
      (options.cacheSeconds !== undefined && (!Number.isSafeInteger(options.cacheSeconds) || options.cacheSeconds < 0))) {
    throw new StorageOperationError('invalid_request');
  }
}

// The bucket configuration is owned by each application. Unknown buckets or
// providers fail closed, even when an adapter happens to have broader access.
export function createStorage({adapters, buckets}) {
  const policies = new Map();
  for (const policy of buckets) {
    const {provider, bucket} = storageRef(policy.provider, policy.bucket, 'validation');
    const id = `${provider}/${bucket}`;
    if (typeof policy.publicRead !== 'boolean' || policies.has(id)) throw new StorageOperationError('invalid_configuration');
    policies.set(id, policy.publicRead);
  }
  const configuredAdapters = {...adapters};

  function dispatch(reference, operation, ...args) {
    const ref = storageRef(reference?.provider, reference?.bucket, reference?.key);
    const id = `${ref.provider}/${ref.bucket}`;
    if (!policies.has(id) || (operation === 'publicUrl' && !policies.get(id))) {
      throw new StorageOperationError('forbidden');
    }
    const adapter = Object.hasOwn(configuredAdapters, ref.provider) ? configuredAdapters[ref.provider] : undefined;
    if (!adapter) throw new StorageOperationError('provider_unavailable');
    if (typeof adapter[operation] !== 'function') throw new StorageOperationError('unsupported_operation');
    return adapter[operation](ref, ...args);
  }

  return Object.freeze({
    upload(ref, body, options) {
      validateUploadOptions(options);
      if (body instanceof Blob && body.type !== options.contentType) throw new StorageOperationError('invalid_request');
      return dispatch(ref, 'upload', body, options);
    },
    download: (ref, options) => dispatch(ref, 'download', options),
    stat: ref => dispatch(ref, 'stat'),
    publicUrl: ref => dispatch(ref, 'publicUrl'),
    signUpload(ref, options) {
      validateUploadOptions(options);
      return dispatch(ref, 'signUpload', options);
    },
    signDownload(ref, options) {
      if (!Number.isSafeInteger(options?.expiresInSeconds) || options.expiresInSeconds < 1 || options.expiresInSeconds > 604800 ||
          (options.downloadName !== undefined && (typeof options.downloadName !== 'string' || !options.downloadName || /[\p{Cc}\\/]/u.test(options.downloadName)))) {
        throw new StorageOperationError('invalid_request');
      }
      return dispatch(ref, 'signDownload', options);
    },
    copy(source, destination) {
      const origin = storageRef(source?.provider, source?.bucket, source?.key);
      const target = storageRef(destination?.provider, destination?.bucket, destination?.key);
      if (origin.provider !== target.provider || origin.bucket !== target.bucket || origin.key === target.key) {
        throw new StorageOperationError('invalid_request');
      }
      return dispatch(origin, 'copy', target);
    },
    list(bucket, options = {}) {
      const ref=storageRef('r2',bucket,'validation');
      if (!policies.has(`r2/${ref.bucket}`)) throw new StorageOperationError('forbidden');
      const adapter=configuredAdapters.r2;
      if (!adapter||typeof adapter.list!=='function') throw new StorageOperationError('unsupported_operation');
      return adapter.list(ref.bucket,options);
    },
    remove: ref => dispatch(ref, 'remove'),
  });
}

function normalizeError(error) {
  const status = Number(error?.status ?? error?.statusCode) || undefined;
  const code = error?.code;
  if (error?.name === 'AbortError') return new StorageOperationError('cancelled');
  if (status === 401 || status === 403 || code === 'AccessDenied') return new StorageOperationError('forbidden', status);
  if (code === 'NoSuchKey' || (status === 404 && code !== 'NoSuchBucket') ||
      (status === 400 && String(error?.statusCode) === '404')) return new StorageOperationError('not_found', status);
  if (status === 409 || code === 'ResourceAlreadyExists' || code === 'KeyAlreadyExists') return new StorageOperationError('conflict', status);
  if (status === 413) return new StorageOperationError('file_too_large', status);
  return new StorageOperationError('provider_error', status);
}

// Keep provider error bodies out of the common error contract. A failed or
// interrupted write can have succeeded remotely and requires reconciliation.
async function resultOf(operation) {
  let result;
  try { result = await operation(); } catch (error) { throw normalizeError(error); }
  if (result?.error) throw normalizeError(result.error);
  if (result?.data == null) throw new StorageOperationError('invalid_response');
  return result.data;
}

function requireString(value) {
  if (typeof value !== 'string' || !value) throw new StorageOperationError('invalid_response');
  return value;
}

// Uses the caller-supplied Supabase client (with its existing RLS context).
// This module neither creates an elevated client nor stores credentials.
export function createSupabaseAdapter(client) {
  const bucket = ref => client.storage.from(ref.bucket);
  return {
    async upload(ref, body, {contentType, cacheSeconds = 0, metadata}) {
      const data = await resultOf(() => bucket(ref).upload(ref.key, body, {
        upsert: false, contentType, cacheControl: String(cacheSeconds), metadata,
      }));
      if (data.path !== ref.key) throw new StorageOperationError('invalid_response');
      return {ref, id: requireString(data.id)};
    },
    async download(ref, {signal} = {}) {
      // Stream the object so large downloads do not require a whole-file buffer.
      return resultOf(() => bucket(ref).download(ref.key, {}, {signal}).asStream());
    },
    async stat(ref) {
      const data = await resultOf(() => bucket(ref).info(ref.key));
      const size = data.size ?? data.metadata?.size;
      const sizeBytes = typeof size === 'string' && /^\d+$/.test(size) ? Number(size) : size;
      if (!Number.isSafeInteger(sizeBytes) || sizeBytes < 0) throw new StorageOperationError('invalid_response');
      return {
        ref, sizeBytes,
        contentType: requireString(data.contentType ?? data.metadata?.mimetype),
        id: requireString(data.id), version: data.version ?? null, etag: data.etag ?? data.metadata?.eTag ?? null,
      };
    },
    publicUrl(ref) {
      return requireString(bucket(ref).getPublicUrl(ref.key).data?.publicUrl);
    },
    async signUpload(ref, {contentType, cacheSeconds = 0}) {
      const data = await resultOf(() => bucket(ref).createSignedUploadUrl(ref.key, {upsert: false}));
      if (data.path !== ref.key) throw new StorageOperationError('invalid_response');
      return {
        url: requireString(data.signedUrl), method: 'PUT', expiresInSeconds: 7200,
        headers: {'content-type': contentType, 'cache-control': `max-age=${cacheSeconds}`, 'x-upsert': 'false'},
      };
    },
    async signDownload(ref, {expiresInSeconds, downloadName}) {
      const data = await resultOf(() => bucket(ref).createSignedUrl(ref.key, expiresInSeconds, {download: downloadName}));
      return requireString(data.signedUrl);
    },
    async copy(source, destination) {
      const data = await resultOf(() => bucket(source).copy(source.key, destination.key));
      if (![destination.key, `${destination.bucket}/${destination.key}`].includes(data.path)) {
        throw new StorageOperationError('invalid_response');
      }
      return {ref: destination};
    },
    async remove(ref) {
      const data = await resultOf(() => bucket(ref).remove([ref.key]));
      if (!Array.isArray(data)) throw new StorageOperationError('invalid_response');
      // This receipt is not proof of absence; the application must settle its
      // deletion intent using an authoritative follow-up check.
      return {ref, acknowledged: data.some(item => item?.name === ref.key)};
    },
  };
}

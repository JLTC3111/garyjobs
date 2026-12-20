import {StorageOperationError, storageRef} from './index.mjs';

const bucketPattern = /^[a-z0-9][a-z0-9-]{1,61}[a-z0-9]$/;
const jurisdictions = new Set(['default', 'eu', 'us', 'fedramp']);
const singlePutLimit = 5 * 1024 ** 3;

function encodeSegment(value) {
  return encodeURIComponent(value).replace(/[!'()*]/g, character => `%${character.charCodeAt(0).toString(16).toUpperCase()}`);
}

function objectPath(reference) {
  const ref = storageRef(reference?.provider, reference?.bucket, reference?.key);
  if (ref.provider !== 'r2' || !bucketPattern.test(ref.bucket)) throw new StorageOperationError('invalid_reference');
  return `${ref.bucket}/${ref.key.split('/').map(encodeSegment).join('/')}`;
}

function validateExpiry(seconds) {
  return Number.isSafeInteger(seconds) && seconds >= 1 && seconds <= 604800;
}

function publicOrigin(value) {
  try {
    const url = new URL(value);
    if (url.protocol === 'https:' && !url.username && !url.password && !url.port && !url.search && !url.hash &&
        url.pathname === '/' && !url.hostname.endsWith('.r2.cloudflarestorage.com')) return url.origin;
  } catch { /* Invalid configuration is reported without the original value. */ }
  throw new StorageOperationError('invalid_configuration');
}

function metadataValue(value) {
  if (typeof value !== 'string' || /\p{Cc}/u.test(value)) throw new StorageOperationError('invalid_request');
  try { encodeURIComponent(value); } catch { throw new StorageOperationError('invalid_request'); }
  if (/^[\x20-\x7e]*$/.test(value) && value === value.trim() && !value.includes('=?')) return value;

  // R2 decodes RFC 2047 metadata values. Split at code-point boundaries so
  // each encoded word fits the standard's 75-character limit.
  const encoder = new TextEncoder();
  const words = [];
  let chunk = [];
  for (const character of value) {
    const bytes = encoder.encode(character);
    if (chunk.length + bytes.length > 45) {
      words.push(`=?UTF-8?B?${btoa(String.fromCharCode(...chunk))}?=`);
      chunk = [];
    }
    chunk.push(...bytes);
  }
  words.push(`=?UTF-8?B?${btoa(String.fromCharCode(...chunk))}?=`);
  return words.join(' ');
}

function uploadHeaders({contentType, cacheSeconds = 0, metadata}) {
  const headers = {'content-type': contentType, 'cache-control': `max-age=${cacheSeconds}`, 'if-none-match': '*'};
  for (const [name, value] of Object.entries(metadata ?? {})) {
    const header = `x-amz-meta-${name.toLowerCase()}`;
    if (!/^[a-zA-Z0-9_-]+$/.test(name) || Object.hasOwn(headers, header)) throw new StorageOperationError('invalid_request');
    headers[header] = metadataValue(value);
  }
  return headers;
}

function errorFromStatus(status, xml = '') {
  const code = /<Code>([A-Za-z0-9]+)<\/Code>/.exec(xml)?.[1];
  if (status === 401 || status === 403 || code === 'AccessDenied') return new StorageOperationError('forbidden', status);
  if (code === 'NoSuchBucket') return new StorageOperationError('provider_error', status);
  if (status === 404 || code === 'NoSuchKey') return new StorageOperationError('not_found', status);
  if (status === 409 || status === 412 || code === 'PreconditionFailed') return new StorageOperationError('conflict', status);
  if (status === 413 || code === 'EntityTooLarge') return new StorageOperationError('file_too_large', status);
  return new StorageOperationError('provider_error', status);
}

// Inject an aws4fetch AwsClient from the application's server runtime. The
// adapter pins the service and signing region on every request and sends each
// signed request once, allowing the application to reconcile uncertain writes.
export function createR2Adapter({accountId, signer, fetcher = fetch, publicOrigins = {}, uploadExpiresInSeconds = 300, jurisdiction = 'default'}) {
  if (typeof accountId !== 'string' || !/^[a-f0-9]{32}$/.test(accountId) || !jurisdictions.has(jurisdiction) ||
      typeof signer?.sign !== 'function' || typeof fetcher !== 'function' || !validateExpiry(uploadExpiresInSeconds)) {
    throw new StorageOperationError('invalid_configuration');
  }
  const jurisdictionLabel = jurisdiction === 'default' ? '' : `.${jurisdiction}`;
  const endpoint = `https://${accountId}${jurisdictionLabel}.r2.cloudflarestorage.com`;
  const origins = new Map();
  for (const [bucket, origin] of Object.entries(publicOrigins)) {
    if (!bucketPattern.test(bucket)) throw new StorageOperationError('invalid_configuration');
    origins.set(bucket, publicOrigin(origin));
  }
  const objectUrl = ref => new URL(`${endpoint}/${objectPath(ref)}`);

  async function signedRequest(url, init, signQuery = false) {
    try {
      return await signer.sign(url, {...init, redirect: 'error', aws: {service: 's3', region: 'auto', allHeaders: true, signQuery}});
    } catch (error) {
      throw new StorageOperationError(error?.name === 'AbortError' ? 'cancelled' : 'provider_error');
    }
  }

  async function request(url, init) {
    const signed = await signedRequest(url, init);
    let response;
    try { response = await fetcher(signed); } catch (error) {
      throw new StorageOperationError(error?.name === 'AbortError' || init.signal?.aborted ? 'cancelled' : 'provider_error');
    }
    if (!response.ok) {
      const xml = await response.text().catch(() => '');
      throw errorFromStatus(response.status, xml);
    }
    return response;
  }

  async function signUrl(ref, method, headers, expiresInSeconds, downloadName) {
    if (!validateExpiry(expiresInSeconds)) throw new StorageOperationError('invalid_request');
    const url = objectUrl(ref);
    url.searchParams.set('X-Amz-Expires', String(expiresInSeconds));
    if (downloadName !== undefined) {
      url.searchParams.set('response-content-disposition', `attachment; filename*=UTF-8''${encodeSegment(downloadName)}`);
    }
    const signed = await signedRequest(url, {method, headers}, true);
    return signed.url;
  }

  return {
    async upload(ref, body, options) {
      // Single-part S3 PUTs use a sized body. Multipart transfer will own the
      // resumable/unknown-length stream workflow when those callers adopt R2.
      const size = body instanceof Blob ? body.size : body instanceof ArrayBuffer || ArrayBuffer.isView(body) ? body.byteLength : null;
      if (size === null) throw new StorageOperationError('unsupported_operation');
      if (size > singlePutLimit) throw new StorageOperationError('file_too_large');
      const response = await request(objectUrl(ref), {method: 'PUT', headers: {...uploadHeaders(options),'content-length':String(size)}, body});
      if (response.status !== 200) throw new StorageOperationError('invalid_response');
      const etag = response.headers.get('etag');
      if (!etag) throw new StorageOperationError('invalid_response');
      return {ref, etag};
    },
    async download(ref, {signal} = {}) {
      const response = await request(objectUrl(ref), {method: 'GET', signal});
      if (response.status !== 200) throw new StorageOperationError('invalid_response');
      if (response.body) return response.body;
      if (response.headers.get('content-length') === '0') return new ReadableStream({start(controller) { controller.close(); }});
      throw new StorageOperationError('invalid_response');
    },
    async stat(ref) {
      let response;
      try { response = await request(objectUrl(ref), {method: 'HEAD'}); } catch (error) {
        if (error.code !== 'not_found') throw error;
        // A HEAD 404 can indicate a missing bucket. Verify bucket availability
        // before allowing a maintenance caller to reconcile a missing object.
        try {
          const bucketResponse = await request(new URL(`${endpoint}/${ref.bucket}`), {method: 'HEAD'});
          if (bucketResponse.status !== 200) throw new StorageOperationError('invalid_response');
        } catch (bucketError) {
          if (bucketError.code === 'not_found') throw new StorageOperationError('provider_error', bucketError.status);
          throw bucketError;
        }
        throw error;
      }
      const length = response.headers.get('content-length');
      const sizeBytes = length !== null && /^\d+$/.test(length) ? Number(length) : NaN;
      const contentType = response.headers.get('content-type');
      const etag = response.headers.get('etag');
      if (response.status !== 200 || !Number.isSafeInteger(sizeBytes) || !contentType || !etag) throw new StorageOperationError('invalid_response');
      return {ref, sizeBytes, contentType, id: null, version: response.headers.get('x-amz-version-id'), etag};
    },
    publicUrl(ref) {
      const path = objectPath(ref);
      const origin = origins.get(ref.bucket);
      if (!origin) throw new StorageOperationError('forbidden');
      return `${origin}/${path.slice(ref.bucket.length + 1)}`;
    },
    async signUpload(ref, {contentType, cacheSeconds = 0}) {
      const headers = uploadHeaders({contentType, cacheSeconds});
      const url = await signUrl(ref, 'PUT', headers, uploadExpiresInSeconds);
      return {url, method: 'PUT', headers, expiresInSeconds: uploadExpiresInSeconds};
    },
    signDownload(ref, {expiresInSeconds, downloadName}) {
      return signUrl(ref, 'GET', {}, expiresInSeconds, downloadName);
    },
    async copy(source, destination) {
      const from = objectPath(source);
      const to = objectUrl(destination);
      if (source.bucket !== destination.bucket || source.key === destination.key) throw new StorageOperationError('invalid_request');
      const response = await request(to, {method: 'PUT', headers: {
        'x-amz-copy-source': `/${from}`, 'cf-copy-destination-if-none-match': '*',
      }});
      if (response.status !== 200) throw new StorageOperationError('invalid_response');
      // S3 copy operations can return an error inside a successful HTTP status.
      const xml = (await response.text().catch(() => { throw new StorageOperationError('provider_error'); })).trim().replace(/^<\?xml[^?]*\?>\s*/, '');
      if (/^<Error(?:\s|>)/.test(xml)) throw errorFromStatus(response.status, xml);
      if (!/^<CopyObjectResult(?:\s|>)/.test(xml) || !/<ETag>[^<]+<\/ETag>/.test(xml)) throw new StorageOperationError('invalid_response');
      return {ref: destination};
    },
    async list(bucket, {cursor,limit=100} = {}) {
      if (!bucketPattern.test(bucket) || !Number.isSafeInteger(limit) || limit<1 || limit>1000 ||
          (cursor!==undefined&&(typeof cursor!=='string'||cursor.length>8192))) throw new StorageOperationError('invalid_request');
      const url=new URL(`${endpoint}/${bucket}`);
      url.searchParams.set('list-type','2');url.searchParams.set('max-keys',String(limit));url.searchParams.set('encoding-type','url');
      if(cursor)url.searchParams.set('continuation-token',cursor);
      const response=await request(url,{method:'GET'});
      const xml=await response.text();
      if (!/<ListBucketResult(?:\s|>)/.test(xml)||!/<\/ListBucketResult>\s*$/.test(xml)) throw new StorageOperationError('invalid_response');
      const entity=value=>value.replace(/&(?:amp|lt|gt|quot|apos|#\d+|#x[0-9a-f]+);/gi,match=>{
        const predefined={'&amp;':'&','&lt;':'<','&gt;':'>','&quot;':'"','&apos;':"'"};
        if(Object.hasOwn(predefined,match))return predefined[match];
        return String.fromCodePoint(match.startsWith('&#x')?parseInt(match.slice(3,-1),16):Number(match.slice(2,-1)));
      });
      const field=(document,name)=>{const match=new RegExp(`<${name}>([\\s\\S]*?)</${name}>`).exec(document);return match?entity(match[1]):null;};
      const encoded=field(xml,'EncodingType')==='url';
      const items=Array.from(xml.matchAll(/<Contents>([\s\S]*?)<\/Contents>/g),match=>{
        const raw=field(match[1],'Key'),size=field(match[1],'Size'),sizeBytes=Number(size),etag=field(match[1],'ETag'),modifiedAt=field(match[1],'LastModified');
        if(!raw||size===null||!/^\d+$/.test(size)||!etag||!modifiedAt||!Number.isSafeInteger(sizeBytes)||sizeBytes<0||!Number.isFinite(Date.parse(modifiedAt)))throw new StorageOperationError('invalid_response');
        return {key:encoded?decodeURIComponent(raw):raw,sizeBytes,etag,modifiedAt};
      });
      const truncated=field(xml,'IsTruncated'),next=field(xml,'NextContinuationToken');
      const count=field(xml,'KeyCount');
      if((count!==null&&(!/^\d+$/.test(count)||Number(count)!==items.length))||items.length>limit||!['true','false'].includes(truncated)||truncated==='true'&&!next)throw new StorageOperationError('invalid_response');
      return {items,cursor:truncated==='true'?next:null};
    },
    async remove(ref) {
      const response = await request(objectUrl(ref), {method: 'DELETE'});
      if (response.status !== 204) throw new StorageOperationError('invalid_response');
      return {ref, acknowledged: true};
    },
  };
}

import {boundedImageBody, imageType, maxImageBytes, storedVacancyImage} from './image.mjs';
import {storageRef, StorageOperationError} from '../_shared/storage/index.mjs';

const idPattern = /^[0-9a-f]{8}(-[0-9a-f]{4}){3}-[0-9a-f]{12}$/;
const cors = {
  'access-control-allow-origin': '*',
  'access-control-allow-methods': 'GET, HEAD, POST, OPTIONS',
  'access-control-allow-headers': 'authorization, apikey, content-type, x-jobs-cleanup-key',
};
const json = (body, status = 200) => Response.json(body, {status, headers: {...cors, 'cache-control': 'no-store'}});
const error = (code, status) => json({code}, status);

function assetFrom(value, expectedId) {
  if (!value || typeof value.id !== 'string' || !idPattern.test(value.id) || value.key !== value.id || (expectedId && value.id !== expectedId) ||
      typeof value.mime_type !== 'string' || imageType(value.mime_type) !== value.mime_type ||
      !Number.isInteger(value.size_bytes) || value.size_bytes < 1 || value.size_bytes > maxImageBytes ||
      [value.object_id,value.version,value.etag].some(item => item !== null && typeof item !== 'string')) {
    throw new StorageOperationError('invalid_response');
  }
  return {...value, ref:storageRef(value.provider, value.bucket, value.key)};
}

function sameRef(a, b) {
  return a?.provider === b.provider && a.bucket === b.bucket && a.key === b.key;
}

function matchesStored(asset, info) {
  return sameRef(info?.ref, asset.ref) && info.sizeBytes === asset.size_bytes && imageType(info.contentType) === asset.mime_type &&
    (!asset.object_id || info.id === asset.object_id) && (!asset.version || info.version === asset.version) && (!asset.etag || info.etag === asset.etag);
}

export function vacancyImageHandler({url, publishableKey, serviceKey, cleanupKey, storage, previewStorage, fetcher = fetch, prepareImage = storedVacancyImage}) {
  const system = {apikey: serviceKey, authorization: `Bearer ${serviceKey}`};
  const rpc = (name, payload, headers = system) => fetcher(`${url}/rest/v1/rpc/jobs_vacancy_image_${name}`, {
    method: 'POST', headers: {...headers, 'content-type': 'application/json'}, body: JSON.stringify(payload),
  });

  async function upload(request, parameters) {
    const authorization = request.headers.get('authorization') || '';
    if (!authorization.startsWith('Bearer ')) return error('forbidden', 401);
    const vacancy = parameters.get('vacancy') || '', type = imageType(request.headers.get('content-type'));
    if (!idPattern.test(vacancy)) return error('draft_required', 400);
    if (!type) return error('invalid_file', 415);

    const caller = {apikey: publishableKey, authorization};
    const capability = await fetcher(`${url}/rest/v1/rpc/jobs_capabilities`, {
      method: 'POST', headers: {...caller, 'content-type': 'application/json'}, body: '{}',
    });
    if ([401, 403].includes(capability.status)) return error('forbidden', capability.status);
    if (!capability.ok) return error('unavailable', 503);
    if ((await capability.json())?.edit !== true) return error('forbidden', 403);

    const bytes = await boundedImageBody(request);
    if (!bytes) return error('file_size', 413);
    const prepared = await prepareImage(bytes, type);
    if (prepared?.error === 'file_size') return error('file_size', 413);
    if (!prepared || prepared.error) return error('invalid_file', 422);
    // Reserve under the caller's current role in case access changed during conversion.
    const reservation = await rpc('reserve_managed', {
      p_vacancy_id: vacancy, p_mime: prepared.type, p_bytes: prepared.bytes.length,
      p_width: prepared.width, p_height: prepared.height,
    }, caller);
    if (!reservation.ok) {
      if ([401, 403].includes(reservation.status)) return error('forbidden', reservation.status);
      const result = await reservation.json().catch(() => ({}));
      if (result.message === 'jobs.vacancy_image_limit') return error('upload_limit', 429);
      if (result.message === 'jobs.vacancy_image_draft_required') return error('draft_required', 409);
      return error('upload_failed', 502);
    }
    try {
      const asset = assetFrom(await reservation.json());
      if (asset.mime_type !== prepared.type || asset.size_bytes !== prepared.bytes.length) return error('upload_failed', 502);
      let receipt;
      try {
        receipt = await storage.upload(asset.ref, prepared.bytes, {contentType:prepared.type, cacheSeconds:0});
      } catch (issue) {
        // If the response was lost, reconcile only this immutable reservation.
        if (!['provider_error','conflict','invalid_response'].includes(issue?.code)) throw issue;
      }
      const info = await storage.stat(asset.ref);
      if (!matchesStored(asset, info)) return error('upload_failed', 502);
      if (receipt) {
        if (!sameRef(receipt.ref, asset.ref) || (asset.provider === 'r2' ? !receipt.etag || receipt.etag !== info.etag : !receipt.id || receipt.id !== info.id)) {
          return error('upload_failed', 502);
        }
      } else {
        const stored = await boundedImageBody(new Response(await storage.download(asset.ref)));
        if (!stored || stored.length !== prepared.bytes.length || !stored.every((byte, index) => byte === prepared.bytes[index])) {
          return error('upload_failed', 502);
        }
      }
      const ready = await rpc('ready_managed', {
        p_image_id:asset.id, p_provider:asset.provider, p_bucket:asset.bucket, p_key:asset.key,
        p_mime:asset.mime_type, p_bytes:info.sizeBytes, p_object_id:info.id, p_version:info.version, p_etag:info.etag,
      });
      if (!ready.ok) return error('upload_failed', 502);
      if (await ready.json() !== true) return error('forbidden', 403);
      return json({id:asset.id, width:prepared.width, height:prepared.height}, 201);
    } catch { return error('upload_failed', 502); }
  }

  async function serve(request, parameters) {
    const id = parameters.get('image') || '';
    if (!idPattern.test(id)) return error('not_found', 404);
    const published = await rpc('published_reference', {p_image_id: id});
    if (!published.ok) return error('unavailable', 503);
    if (published.status === 204) return error('not_found', 404);
    const location = await published.json();
    if (!location) return error('not_found', 404);
    const asset = assetFrom(location, id);
    const headers = {...cors, 'content-type': asset.mime_type, 'x-content-type-options': 'nosniff',
      'cache-control': 'public, max-age=0, must-revalidate', etag: `"${id}"`};
    if (request.headers.get('if-none-match') === headers.etag) return new Response(null, {status: 304, headers});
    try {
      if (request.method === 'HEAD') {
        if (!matchesStored(asset, await storage.stat(asset.ref))) return error('unavailable', 503);
        return new Response(null, {headers:{...headers, 'content-length':String(asset.size_bytes)}});
      }
      return new Response(await storage.download(asset.ref, {signal:request.signal}), {headers});
    } catch (issue) { return issue?.code === 'not_found' ? error('not_found', 404) : error('unavailable', 503); }
  }

  async function preview(request, parameters) {
    const authorization = request.headers.get('authorization') || '';
    if (!authorization.startsWith('Bearer ')) return error('forbidden', 401);
    const id = parameters.get('preview') || '';
    if (!idPattern.test(id)) return error('invalid_file', 422);
    const checked = await rpc('preview_reference', {p_image_id:id}, {apikey:publishableKey, authorization});
    if ([401,403].includes(checked.status)) return error('forbidden', checked.status);
    if (!checked.ok) return error('unavailable', 503);
    const location = checked.status === 204 ? null : await checked.json();
    if (!location) return error('not_found', 404);
    const asset = assetFrom(location, id);
    // Supabase previews retain the caller's own Storage RLS context. R2 grants
    // are issued only after the caller-scoped database authorization above.
    try {
      const signed = await previewStorage(authorization).signDownload(asset.ref, {expiresInSeconds:120});
      return json({url:signed});
    } catch (issue) {
      if (issue?.code === 'not_found') return error('not_found',404);
      if (asset.provider === 'supabase' && issue?.code === 'forbidden') return error('forbidden',403);
      return error('unavailable',503);
    }
  }

  function deletionClaim(value, expectedId) {
    const asset = assetFrom(value, expectedId);
    if (!idPattern.test(asset.claim_token || '')) throw new StorageOperationError('invalid_response');
    return asset;
  }

  async function statOrMissing(ref) {
    try { return await storage.stat(ref); } catch (issue) {
      if (issue?.code === 'not_found') return null;
      throw issue;
    }
  }

  async function settleDeletion(asset) {
    const claim = {p_image_id:asset.id, p_claim_token:asset.claim_token};
    let settled = false;
    try {
      const present = await statOrMissing(asset.ref);
      if (present) {
        if (!matchesStored(asset, present)) return false;
        // Even a failed DELETE response may represent a successful removal.
        await storage.remove(asset.ref).catch(() => null);
        if (await statOrMissing(asset.ref)) return false;
      }
      const args = {...claim, p_provider:asset.provider, p_bucket:asset.bucket, p_key:asset.key};
      const finish = async () => {
        const response = await rpc('cleanup_finish_managed', args).catch(() => null);
        return response?.ok ? response.json().catch(() => null) : null;
      };
      const finished = await finish();
      settled = finished === true || (finished === null && await finish() === true);
      return settled;
    } catch { return false; }
    finally {
      // A discarded image cannot be reattached while deletion is uncertain.
      if (!settled) await rpc('cleanup_retry_managed', claim).catch(() => null);
    }
  }

  async function cleanup(request) {
    if (!cleanupKey || request.headers.get('x-jobs-cleanup-key') !== cleanupKey) return error('forbidden', 403);
    const claimed = await rpc('cleanup_claim_managed', {});
    if (!claimed.ok) return error('cleanup_failed', 502);
    const rows = await claimed.json();
    if (!Array.isArray(rows) || rows.length > 50) return error('cleanup_failed', 502);
    const claims = rows.map(row => deletionClaim(row));
    if (new Set(claims.map(row => row.id)).size !== claims.length) return error('cleanup_failed', 502);
    let processed = 0;
    for (const claim of claims) if (await settleDeletion(claim)) processed++;
    return processed === claims.length ? json({processed}) : json({code:'cleanup_failed', processed, pending:claims.length-processed}, 502);
  }

  async function forget(request, parameters) {
    const authorization = request.headers.get('authorization') || '';
    if (!authorization.startsWith('Bearer ')) return error('forbidden', 401);
    const id = parameters.get('forget') || '';
    if (!idPattern.test(id)) return error('invalid_file', 422);
    const claimed = await rpc('forget_managed', {p_image_id:id}, {apikey:publishableKey, authorization});
    if (!claimed.ok) {
      if ([401,403].includes(claimed.status)) return error('forbidden', claimed.status);
      const result = await claimed.json().catch(() => ({}));
      if (result.message === 'jobs.vacancy_image_in_use') return error('in_use', 409);
      return error('delete_failed', 502);
    }
    return await settleDeletion(deletionClaim(await claimed.json(),id)) ? json({id}) : error('delete_failed', 502);
  }

  return async request => {
    if (request.method === 'OPTIONS') return new Response(null, {status: 204, headers: cors});
    try {
      const parameters = new URL(request.url).searchParams;
      if (request.method === 'GET' || request.method === 'HEAD') return await serve(request, parameters);
      if (request.method === 'POST') {
        if (parameters.has('cleanup')) return await cleanup(request);
        if (parameters.has('forget')) return await forget(request, parameters);
        if (parameters.has('preview')) return await preview(request, parameters);
        return await upload(request, parameters);
      }
      return error('method', 405);
    } catch { return error('unavailable', 503); }
  };
}

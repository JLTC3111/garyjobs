import {createClient} from '@supabase/supabase-js';
import {AwsClient} from 'aws4fetch';
import {createStorage, createSupabaseAdapter} from '../_shared/storage/index.mjs';
import type {BucketPolicy, StorageAdapter} from '../_shared/storage/index.d.mts';
import {createR2Adapter} from '../_shared/storage/r2.mjs';
import {settleMediaQueue} from '../_shared/media-quarantine.mjs';
import { vacancyImageHandler } from './handler.mjs';

const url = Deno.env.get('SUPABASE_URL') ?? '';
const publishableKey = Deno.env.get('SUPABASE_ANON_KEY') ?? '';
const serviceKey = Deno.env.get('SUPABASE_SERVICE_ROLE_KEY') ?? '';
const auth = {persistSession:false, autoRefreshToken:false, detectSessionInUrl:false};
const buckets: BucketPolicy[] = [{provider:'supabase', bucket:'jobs-vacancy-images', publicRead:false}];

const r2Bucket = Deno.env.get('JOBS_VACANCY_R2_BUCKET');
const accountId = Deno.env.get('JOBS_VACANCY_R2_ACCOUNT_ID');
const accessKeyId = Deno.env.get('JOBS_VACANCY_R2_ACCESS_KEY_ID');
const secretAccessKey = Deno.env.get('JOBS_VACANCY_R2_SECRET_ACCESS_KEY');
const jurisdiction = Deno.env.get('JOBS_VACANCY_R2_JURISDICTION') ?? 'default';
let r2: StorageAdapter | undefined;

if (r2Bucket && /^[a-z0-9][a-z0-9-]{1,61}[a-z0-9]$/.test(r2Bucket)) {
  buckets.push({provider:'r2', bucket:r2Bucket, publicRead:false},{provider:'r2',bucket:'garyjobs-r2-deletion',publicRead:false});
  if (accountId && accessKeyId && secretAccessKey) {
    try {
      // The JS module's declaration supplies the literal signed PUT contract.
      r2 = createR2Adapter({accountId, jurisdiction:jurisdiction as 'default'|'eu'|'us'|'fedramp',
        signer:new AwsClient({accessKeyId, secretAccessKey, service:'s3', region:'auto', retries:0}),
        fetcher:input=>fetch(input,{signal:AbortSignal.timeout(8000)})}) as StorageAdapter;
    } catch { console.warn('Jobs vacancy R2 adapter configuration is invalid'); }
  }
}

const service=createClient(url,serviceKey,{auth});
const storage = createStorage({buckets, adapters:{
  supabase:createSupabaseAdapter(service), r2,
}});
const previewStorage = (authorization: string) => createStorage({buckets, adapters:{
  supabase:createSupabaseAdapter(createClient(url,publishableKey,{auth,global:{headers:{Authorization:authorization}}})), r2,
}});

Deno.serve(vacancyImageHandler({
  url, publishableKey, serviceKey, storage, previewStorage, r2Bucket,
  cleanupKey: Deno.env.get('JOBS_VACANCY_IMAGE_CLEANUP_KEY') ?? '',
  quarantine:async (asset:{id:string;claim_token:string})=>{
    const {data:queue,error}=await service.rpc('jobs_media_vacancy_quarantine',{
      p_id:asset.id,p_claim:asset.claim_token,p_namespace:new URL(url).hostname.split('.')[0]});
    if(error)throw error;
    return settleMediaQueue({storage,queue,finish:async(id:string,action:string)=>{
      const result=await service.rpc('jobs_media_cleanup_finish',{p_id:id,p_action:action});
      if(result.error)throw result.error;return result.data===true;
    }});
  },
}));

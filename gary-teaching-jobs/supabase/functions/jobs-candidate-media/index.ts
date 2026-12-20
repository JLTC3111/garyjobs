import {createClient} from '@supabase/supabase-js';
import {AwsClient} from 'aws4fetch';
import {createStorage} from '../_shared/storage/index.mjs';
import {createR2Adapter} from '../_shared/storage/r2.mjs';
import {candidateMediaHandler} from './handler.mjs';

const url = Deno.env.get('SUPABASE_URL') ?? '';
const auth = {persistSession:false,autoRefreshToken:false,detectSessionInUrl:false};
const service = createClient(url,Deno.env.get('SUPABASE_SERVICE_ROLE_KEY') ?? '',{auth});
const publicClient = createClient(url,Deno.env.get('SUPABASE_ANON_KEY') ?? '',{auth});
const accountId = Deno.env.get('JOBS_CANDIDATE_R2_ACCOUNT_ID') ?? '';
const accessKeyId = Deno.env.get('JOBS_CANDIDATE_R2_ACCESS_KEY_ID') ?? '';
const secretAccessKey = Deno.env.get('JOBS_CANDIDATE_R2_SECRET_ACCESS_KEY') ?? '';
const namespace = new URL(url).hostname.split('.')[0];
const buckets = ['garyjobs-r2-candidate-cvs','garyjobs-r2-profile-photos'];
const r2 = accountId && accessKeyId && secretAccessKey
  ? createR2Adapter({accountId,signer:new AwsClient({accessKeyId,secretAccessKey,service:'s3',region:'auto',retries:0}),
    fetcher:input=>fetch(input,{signal:AbortSignal.timeout(15000)})})
  : undefined;
const storage = createStorage({buckets:buckets.map(bucket=>({provider:'r2' as const,bucket,publicRead:false})),adapters:{r2}});
Deno.serve(candidateMediaHandler({
  namespace, storage,
  authenticate:async (authorization:string|null) => {
    if(!authorization?.startsWith('Bearer '))return null;
    const {data,error}=await publicClient.auth.getUser(authorization.slice(7));
    return error?null:data.user?.id ?? null;
  },
  action:async (actor:string,operation:string,data:Record<string,unknown>) => {
    const result=await service.rpc('jobs_candidate_media_action',{p_actor:actor,p_action:operation,p_data:data});
    if(result.error)throw result.error;
    return result.data;
  }
}));

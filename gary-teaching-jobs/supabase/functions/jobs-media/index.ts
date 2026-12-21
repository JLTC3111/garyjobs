import {createClient} from '@supabase/supabase-js';
import {AwsClient} from 'aws4fetch';
import {createStorage,createSupabaseAdapter} from '../_shared/storage/index.mjs';
import {createR2Adapter} from '../_shared/storage/r2.mjs';
import {jobsMediaHandler,jobsR2Buckets} from './handler.mjs';

const url=Deno.env.get('SUPABASE_URL')??'';
const auth={persistSession:false,autoRefreshToken:false,detectSessionInUrl:false};
const service=createClient(url,Deno.env.get('SUPABASE_SERVICE_ROLE_KEY')??'',{auth});
const client=createClient(url,Deno.env.get('SUPABASE_ANON_KEY')??'',{auth});
const accountId=Deno.env.get('JOBS_CANDIDATE_R2_ACCOUNT_ID')??'';
const accessKeyId=Deno.env.get('JOBS_CANDIDATE_R2_ACCESS_KEY_ID')??'';
const secretAccessKey=Deno.env.get('JOBS_CANDIDATE_R2_SECRET_ACCESS_KEY')??'';
const r2=accountId&&accessKeyId&&secretAccessKey?createR2Adapter({accountId,
  signer:new AwsClient({accessKeyId,secretAccessKey,service:'s3',region:'auto',retries:0}),
  fetcher:input=>fetch(input,{signal:AbortSignal.timeout(15000)})}):undefined;
const storage=createStorage({buckets:[...jobsR2Buckets.map(bucket=>({provider:'r2' as const,bucket,publicRead:false})),
  {provider:'supabase' as const,bucket:'gary-jobs-profile-photos',publicRead:false}],adapters:{r2,supabase:createSupabaseAdapter(service)}});
const rpc=async(name:string,args:Record<string,unknown>)=>{
 const {data,error}=await service.rpc(name,args);if(error)throw error;return data;
};
Deno.serve(jobsMediaHandler({namespace:new URL(url).hostname.split('.')[0],storage,rpc,
  cleanupKey:Deno.env.get('JOBS_MEDIA_CLEANUP_KEY')??'',
  authenticate:async(header:string|null)=>{
    if(!header?.startsWith('Bearer '))return null;const {data,error}=await client.auth.getUser(header.slice(7));return error?null:data.user?.id??null;
  },
  role:async(actor:string)=>rpc('jobs_media_admin_role',{p_actor:actor}),
}));

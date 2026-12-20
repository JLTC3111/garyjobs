import test from 'node:test';
import assert from 'node:assert/strict';
import {createR2Adapter} from '../supabase/functions/_shared/storage/r2.mjs';
import {createStorage,storageRef,StorageOperationError} from '../supabase/functions/_shared/storage/index.mjs';
import {scanVacancyInventory} from '../supabase/functions/jobs-vacancy-image/inventory.mjs';

const bucket='garyjobs-r2-vacancy-images';
test('R2 PUT signs its fixed length, while inventory rejects truncated pages and unconfigured buckets',async()=>{
 const requests=[];
 let xml='<ListBucketResult><IsTruncated>false</IsTruncated><KeyCount>1</KeyCount><Contents><Key>fixture.png</Key><Size>3</Size><ETag>"fixture"</ETag><LastModified>2020-01-01T00:00:00Z</LastModified></Contents></ListBucketResult>';
 const adapter=createR2Adapter({accountId:'a'.repeat(32),signer:{async sign(url,init){requests.push({url,init});return new Request(url,init);}},
  fetcher:async request=>request.method==='PUT'?new Response(null,{headers:{etag:'"fixture"'}}):new Response(xml)});
 const storage=createStorage({adapters:{r2:adapter},buckets:[{provider:'r2',bucket,publicRead:false}]});
 await storage.upload(storageRef('r2',bucket,'fixture.png'),new Uint8Array([1,2,3]),{contentType:'image/png'});
 assert.equal(requests[0].init.headers['content-length'],'3');
 assert.equal(requests[0].init.headers['if-none-match'],'*');
 assert.equal((await storage.list(bucket)).items[0].sizeBytes,3);
 assert.throws(()=>storage.list('other-bucket'),{code:'forbidden'});
 xml='<ListBucketResult><IsTruncated>false</IsTruncated>';
 await assert.rejects(storage.list(bucket),{code:'invalid_response'});
 xml='<ListBucketResult><IsTruncated>false</IsTruncated><KeyCount>1</KeyCount></ListBucketResult>';
 await assert.rejects(storage.list(bucket),{code:'invalid_response'});
});

test('rejected R2 continuation records a failure with a safe restart',async()=>{
 const calls=[];
 const result=await scanVacancyInventory({bucket,storage:{list(){throw new StorageOperationError('invalid_response',400);}},
  rpc:async(action,args)=>{calls.push({action,args});return Response.json(action==='inventory_cursor'?{cycle:'fixture',cursor:'expired'}:null);}});
 assert.equal(result.failed,'invalid_response');assert.equal(calls[1].action,'inventory_failure');assert.equal(calls[1].args.p_reset,true);
});

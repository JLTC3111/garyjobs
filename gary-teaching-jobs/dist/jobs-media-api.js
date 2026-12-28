export async function jobsMediaConfig(db){
  const {data,error}=await db.rpc('jobs_media_r2_config');
  if(['PGRST202','42883'].includes(error?.code))return {avatar:false};
  if(error)throw error;
  return {avatar:data?.avatar===true};
}
export async function jobsMediaRequest(db,body,options={}){
  const {data,error}=await db.functions.invoke('jobs-media',{body,...options});
  if(error)throw error;
  return data;
}

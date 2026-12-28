import nodemailer from "nodemailer";

const app="jobs";
const brand="Teaching Jobs";
const templates={
 "application": [
  "New teaching job application",
  "Hồ sơ ứng tuyển giảng dạy mới",
  "https://jobs.garyhome.vn/portal.html?access=staff&view=applications"
 ]
};

const mailbox=/^[^\s<>@,]+@[^\s<>@,]+\.[^\s<>@,]+$/;

export async function deliverIntakeEmails({rpc,send,from}){
 const jobs=await rpc(app+'_claim_intake_emails',{});
 if(!Array.isArray(jobs))throw new Error('Invalid queue response');
 const settled=await Promise.allSettled(jobs.map(async job=>{
  const template=templates[job.kind];
  let sent=false;
  if(template&&mailbox.test(job.recipient)){
   const [english,vietnamese,list]=template;
   // Open the application itself. Staff still have to sign in, and the ID says nothing about the candidate.
   const link=/^[0-9a-f-]{36}$/i.test(job.record_id)?list+'&application='+job.record_id:list;
   try{
    const delivery=await send({
     from:{name:brand,address:from},
     to:{address:job.recipient,name:''},
     messageId:'<'+job.id+'@'+from.split('@')[1]+'>',
     subject:brand+' · '+english,
     text:english+'. Open the staff portal to review it.\n\n'+vietnamese+'. Mở cổng nhân viên để xem.\n\n'+link
    });
    sent=delivery.accepted?.length===1;
   }catch{ /* The lease is released below and the queue schedules a retry. */ }
  }
  const acknowledged=await rpc(app+'_finish_intake_email',{p_id:job.id,p_lease:job.lease,p_sent:sent});
  if(acknowledged!==true)throw new Error('Delivery acknowledgement failed');
  return sent;
 }));
 return {sent:settled.filter(result=>result.status==='fulfilled'&&result.value).length,
  pending:settled.filter(result=>result.status!=='fulfilled'||!result.value).length};
}

export default async function intakeEmail(){
 if(process.env.INTAKE_EMAIL_ENABLED!=='true')return new Response(null,{status:204});
 const {
  INTAKE_EMAIL_SUPABASE_URL:url, INTAKE_EMAIL_SUPABASE_SECRET_KEY:key,
  INTAKE_SMTP_HOST:host, INTAKE_SMTP_PORT:configuredPort, INTAKE_SMTP_USER:user,
  INTAKE_SMTP_PASSWORD:pass, INTAKE_SMTP_FROM:from
 }=process.env;
 const port=Number(configuredPort);
 if(!url||!/^https:\/\/[a-z0-9]{20}\.supabase\.co$/.test(url)||!key||!host||!user||!pass
  ||!from||!mailbox.test(from)||![465,587,2525].includes(port)){
  console.error('Intake email configuration is incomplete.');
  return new Response(null,{status:503});
 }
 const rpc=async(name,body)=>{
  const response=await fetch(url+'/rest/v1/rpc/'+name,{
   method:'POST',
   headers:{apikey:key,...(key.startsWith('sb_secret_')?{}:{authorization:'Bearer '+key}),'content-type':'application/json'},
   signal:AbortSignal.timeout(4000),
   body:JSON.stringify(body)
  });
  if(!response.ok)throw new Error('Queue request failed');
  return response.json();
 };
 const smtp=nodemailer.createTransport({
  host,port,secure:port===465,requireTLS:port!==465,auth:{user,pass},
  pool:true,maxConnections:3,connectionTimeout:5000,greetingTimeout:5000,socketTimeout:5000,dnsTimeout:4000
 });
 try{
  const result=await deliverIntakeEmails({rpc,send:message=>smtp.sendMail(message),from});
  if(result.pending)console.warn('Intake email deliveries not confirmed:',result.pending);
  return Response.json(result);
 }catch{
  console.error('Intake email queue could not be processed.');
  return new Response(null,{status:503});
 }finally{smtp.close();}
}

export const config={schedule:"*/5 * * * *"};

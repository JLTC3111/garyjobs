/* What the Applications page in the staff portal reads. A candidate's own list is in jobs-backend.js.
   These functions have their own file because browsers can keep an older jobs-backend.js for hours after an update,
   and the portal does not start when something it imports is missing there. */
import {db,unwrap} from './jobs-backend.js';
const applicationFields='id,candidate_id,receipt_code,vacancy_id,vacancy_title,stage,assigned_staff_id,version,created_at,jobs_candidates(full_name)';
// Values inside a PostgREST list are quoted, after escaping them for LIKE or for a pattern.
const quoted=value=>'"'+value.replace(/[\\"]/g,'\\$&')+'"';
const contains=value=>'ilike.'+quoted('%'+value.replace(/[\\%_]/g,'\\$&')+'%');
const matches=pattern=>'imatch.'+quoted(pattern);
const literal=value=>value.replace(/[\\^$.*+?()[\]{}|]/g,'\\$&');
const plain=value=>value.normalize('NFD').replace(/\p{M}/gu,'').toLowerCase().replaceAll('đ','d');
// Each plain letter with its accented forms, so "Nguyen" and "Nguyễn" find each other.
const accents={a:'À-Åà-åĂăẠ-ặ',c:'Çç',d:'Đđ',e:'È-Ëè-ëẸ-ệ',i:'Ì-Ïì-ïĨĩỈ-ị',n:'Ññ',o:'Ò-Öò-öƠơỌ-ợ',u:'Ù-Üù-üŨũƯưỤ-ự',y:'ÝýÿỲ-ỹ'};
// From the start of a word, so "Duc" finds "Đức" but not "introduction". Names in Chinese and similar scripts have no spaces, so those match anywhere.
const startsWord=value=>(/^[\p{Script=Latin}\d]/u.test(value)?'\\m':'')+[...value].map(char=>{
 const letter=plain(char);
 return accents[letter]?`[${letter}${letter.toUpperCase()}${accents[letter]}][\u0300-\u036f]*`:literal(char);
}).join('');
// "Mai" finds "mai.le@" but not every "@gmail.com": after the @, only a whole word counts. Text with a digit, dot, @ or _ is part of an address and matches anywhere.
const inEmail=value=>/[\d.@_]/.test(value)?contains(value):matches('(^|[^a-z])'+literal(plain(value))+'([^@]*@|[^a-z])');
// The same number can be written 0900 000 002, +84 900 000 002 or 84900000002, so its front may differ and anything may stand between the digits.
// The last nine digits are enough to recognize a full number.
const samePhone=value=>{
 const digits=value.replace(/\D/g,''),number=digits.replace(/^(?:(?:00)?84)?0?(?=\d)/,'');
 return matches((number===digits||number.length>9?'':'(^|0|84)\\D*')+[...number.slice(-9)].join('\\D*'));
};
function applicationQuery(fields,{stage='',assignee='',query='',open=false,since='',before=''}={},options={}){
 const term=String(query).normalize('NFC').replaceAll('*','').trim().slice(0,80);
 // The extra "match" embed only marks rows whose candidate details contain the search text.
 let q=db.from('jobs_applications').select(fields+(term?',match:jobs_candidates(id)':''),{count:'exact',...options});
 if(stage)q=q.eq('stage',stage);if(assignee==='unassigned')q=q.is('assigned_staff_id',null);else if(assignee)q=q.eq('assigned_staff_id',assignee);
 if(open)q=q.not('stage','in','(hired,rejected,withdrawn)');
 if(since)q=q.gte('created_at',since);if(before)q=q.lt('created_at',before);
 if(term){
  const words=startsWord(term),person=['full_name.'+matches(words),'email.'+inEmail(term)];
  if(/\d/.test(term)&&!/\p{L}/u.test(term))person.push('phone.'+samePhone(term));
  // One or two letters are usually a name such as "An": a role has to contain them as a whole word, and any receipt code could contain them by chance.
  const short=/^\p{L}{1,2}$/u.test(term),found=['vacancy_title.'+matches(words+(short?'(?!\\w)':'')),'match.not.is.null'];
  if(!short)found.push('receipt_code.'+contains(term));
  q=q.or(person.join(','),{referencedTable:'match'}).or(found.join(','));
 }
 return q;
}
export async function staffApplicationList({page=1,sort='newest',...filters}={}){
 const r=await applicationQuery(applicationFields,filters).order('created_at',{ascending:sort==='oldest'}).order('id').range((page-1)*20,page*20-1);
 unwrap(r);return {records:r.data,total:r.count||0};
}
export async function applicationCounts(filters={}){
 const r=await applicationQuery('stage',{...filters,stage:''}).limit(1000);unwrap(r);
 // A partial tally would show wrong numbers, so leave them out instead.
 if((r.count||0)>r.data.length)return null;
 const stages={};for(const row of r.data)stages[row.stage]=(stages[row.stage]||0)+1;
 return {total:r.count||0,stages};
}
/** How many applications match, without reading any of them. */
export async function applicationTotal(filters={}){
 const r=await applicationQuery('id',filters,{head:true});unwrap(r);return r.count;
}

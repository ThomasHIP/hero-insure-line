import assert from 'node:assert/strict';
import { webcrypto } from 'node:crypto';
import worker from '../worker.js';
globalThis.crypto ||= webcrypto;
class KV {
  values = new Map(); writes = new Map();
  async get(key) { return this.values.has(key) ? JSON.parse(this.values.get(key)) : null; }
  async put(key,value) { const t = Date.now(); if (t - (this.writes.get(key)||0) < 1000) throw Error('429 Too many writes'); this.writes.set(key,t); this.values.set(key,value); }
  async list({prefix}) { return {keys:[...this.values.keys()].filter(k=>k.startsWith(prefix)).map(name=>({name})),list_complete:true}; }
}
class R2 {
  values = new Map(); fail = false;
  async put(key, value, options={}) { if(key.includes('/files/') && !key.endsWith('.json')) assert.ok(value instanceof ArrayBuffer,'R2 original upload must have a known byte length'); if(this.fail) throw Error('R2 unavailable'); const bytes = new Uint8Array(await new Response(value).arrayBuffer()); this.values.set(key,{bytes,options}); return {size:bytes.length,key}; }
  async get(key) { const value=this.values.get(key); if(!value)return null; return {key,size:value.bytes.length,httpMetadata:value.options.httpMetadata,body:new Response(value.bytes).body,json:async()=>JSON.parse(new TextDecoder().decode(value.bytes)),arrayBuffer:async()=>value.bytes.slice().buffer}; }
  async head(key) { const value=this.values.get(key);return value?{size:value.bytes.length}:null; }
  async list({prefix}) { return {objects:[...this.values.keys()].filter(k=>k.startsWith(prefix)).map(key=>({key})),truncated:false}; }
}
let tokenIssues = 0;
let downloadStatus = 200; const replies=[]; let downloads=0; let ocrCalls=0;
globalThis.fetch = async (url,options={}) => {
  if(String(url).endsWith('/oauth2/v3/token')) {
    tokenIssues++;
    assert.equal(options.body.get('client_id'),'2008306643');
    assert.equal(options.body.get('client_secret'),'test-secret');
    return Response.json({access_token:'test-token',expires_in:899,token_type:'Bearer'});
  }
  if(String(url).includes('api-data.line.me')) { downloads++; assert.match(options.headers.Authorization,/Bearer test-token/); return new Response(downloadStatus===200?new Uint8Array([255,216,255,1,2,3]):'Bad channel',{status:downloadStatus,headers:{'content-type':'image/jpeg'}}); }
  if(String(url).includes('/message/reply')) {replies.push(JSON.parse(options.body));return new Response('{}');}
  if(String(url).includes('hero-insure-read-document')) {ocrCalls++;assert.equal(options.body.get('consent'),'yes');return Response.json({document_type:'registration_book',fields:{registration_number:'ทดสอบ 1234',owner_name:'<script>alert(1)</script>',citizen_id:'must not persist'},warnings:['ต้องตรวจสอบกับต้นฉบับ']});}
  throw Error('Unexpected external call');
};
const env={CASES:new KV(),DOCUMENTS:new R2(),LINE_CHANNEL_SECRET:'test-secret',LINE_CHANNEL_ACCESS_TOKEN:'test-token',ADMIN_DASHBOARD_KEY:'test-admin',ENABLE_LEGACY_LINE_INTAKE:'true'};
const tasks=[];const ctx={waitUntil(promise){tasks.push(promise)}};
let sequence=0;
async function event(message,user='user-1') {
  const body=JSON.stringify({events:[{type:'message',source:{userId:user},replyToken:'test-reply',webhookEventId:'event-'+(++sequence),message}]});
  const key=await crypto.subtle.importKey('raw',new TextEncoder().encode(env.LINE_CHANNEL_SECRET),{name:'HMAC',hash:'SHA-256'},false,['sign']);
  const signature=Buffer.from(await crypto.subtle.sign('HMAC',key,new TextEncoder().encode(body))).toString('base64');
  const start = tasks.length;
  const response = await worker.fetch(new Request('https://worker.test/webhook',{method:'POST',headers:{'x-line-signature':signature},body}),env,ctx);
  for (let index = start; index < tasks.length; index++) await tasks[index];
  return response;
}
const unauth = await worker.fetch(new Request('https://worker.test/webhook',{method:'POST',body:'{}'}),env,ctx);
assert.equal(unauth.status,401);
assert.equal((await event({type:'image',id:'image-1'})).status,200);
const state=JSON.parse(new TextDecoder().decode(env.DOCUMENTS.values.get('user-state/user-1.json').bytes));
const caseId=state.caseId;
assert.ok(env.DOCUMENTS.values.has(`${caseId}/files/image-1.jpg`));
assert.match(replies.at(-1).messages[0].text,/บันทึกอย่างปลอดภัย/);
assert.equal(ocrCalls,0,'no external OCR before customer consent');
await event({type:'image',id:'image-1'});assert.equal(downloads,1,'redelivery must not redownload');
await event({type:'image',id:'image-2'});
assert.equal(downloads,2); // Fast consecutive uploads exceed KV write rate; R2 must retain both.
await event({type:'text',id:'text-1',text:'ยินยอมอ่านเอกสาร'});
await Promise.all(tasks);
assert.equal(ocrCalls,2,'both pending images processed');
const ocr=await (await env.DOCUMENTS.get(`${caseId}/files/image-1.jpg.ocr.json`)).json();
assert.equal(ocr.fields.registration_number,'ทดสอบ 1234');assert.equal(ocr.fields.citizen_id,undefined);
const privateUrl=`https://worker.test/admin/document/${caseId}/image-1`;
assert.equal((await worker.fetch(new Request(privateUrl),env,ctx)).status,401);
const file=await worker.fetch(new Request(privateUrl,{headers:{'x-admin-key':'test-admin'}}),env,ctx);
assert.equal(file.status,200);assert.equal((await file.arrayBuffer()).byteLength,6);assert.equal(file.headers.get('cache-control'),'private, no-store');
const form=new FormData();form.set('reviewStatus','VERIFIED');form.set('registration_number','ทดสอบ 5678');
const review=await worker.fetch(new Request(privateUrl+'/review',{method:'POST',headers:{'x-admin-key':'test-admin',origin:'https://worker.test'},body:form}),env,ctx);
assert.equal(review.status,303);assert.equal((await (await env.DOCUMENTS.get(`${caseId}/files/image-1.jpg.review.json`)).json()).fields.registration_number,'ทดสอบ 5678');
const dashboard=await worker.fetch(new Request('https://worker.test/admin?key=test-admin'),env,ctx);
const markup=await dashboard.text();assert.ok(markup.includes('ทดสอบ 5678'));assert.ok(!markup.includes('<script>alert(1)</script>'));assert.ok(markup.includes('&lt;script&gt;'));
await event({type:'text',id:'done-1',text:'ส่งเอกสารครบแล้ว'});
assert.match(replies.at(-1).messages[0].text,/ยังส่งคำขอไม่ได้/);
downloadStatus=400;
await event({type:'image',id:'failed-1'},'user-2');
assert.match(replies.at(-1).messages[0].text,/ยังบันทึกไฟล์ไม่สำเร็จ/);
await event({type:'text',id:'done-2',text:'ส่งเอกสารครบแล้ว'},'user-2');
assert.match(replies.at(-1).messages[0].text,/ยังมีไฟล์ที่บันทึกไม่สำเร็จ/);
downloadStatus=200;env.DOCUMENTS.fail=true;
const failedStore=await event({type:'image',id:'failed-r2'},'user-3');assert.equal(failedStore.status,503);
assert.equal(tokenIssues,1,'reuse token across uploads without exposing or repeatedly issuing credentials');
const realNow = Date.now;
Date.now = () => realNow() + 16 * 60 * 1000;
env.DOCUMENTS.fail = false;
await event({type:'text',id:'expiry-check',text:'4'});
assert.equal(tokenIssues,2,'renew expired tokens automatically');
Date.now = realNow;
const originalFetch = globalThis.fetch;
globalThis.fetch = async (url,options) => String(url).endsWith('/oauth2/v3/token') ? Response.json({error:'invalid_client'},{status:400}) : originalFetch(url,options);
const isolated = await import('../worker.js?token-rejection-test');
const rejected = await (await isolated.default.fetch(new Request('https://worker.test/health'),{...env,LINE_CHANNEL_SECRET:'invalid-test-secret'},ctx)).json();
assert.equal(rejected.line.reason,'LINE_TOKEN_SECRET_REJECTED');
assert.ok(!JSON.stringify(rejected).includes('invalid-test-secret'));
globalThis.fetch = originalFetch;
console.log('PASS: token renewal; rejected-secret privacy; signatures; image download; verified storage; fast uploads under KV throttling; duplicate delivery; consent; Thai OCR fields; private file access; admin correction; XSS escaping; failed-download reporting; failed-storage retry status.');
await event({type:'image',id:'latest-a'},'latest-user');
await event({type:'image',id:'latest-b'},'latest-user');
const beforeLatest = ocrCalls;
await event({type:'text',id:'latest-command',text:'Read only latest doc.'},'latest-user');
await Promise.all(tasks);
assert.equal(ocrCalls, beforeLatest + 1, 'latest command must OCR only one image');
assert.ok(replies.at(-1).messages[0].quickReply.items.some(i => i.action.text === 'อ่านเฉพาะเอกสารล่าสุด'));
const latestState = await (await env.DOCUMENTS.get('user-state/latest-user.json')).json();
assert.equal(await env.DOCUMENTS.get(`${latestState.caseId}/files/latest-a.jpg.ocr.json`), null);
assert.ok(await env.DOCUMENTS.get(`${latestState.caseId}/files/latest-b.jpg.ocr.json`));
console.log('PASS: English latest-only command, older image excluded, actionable quick replies.');


assert.match(replies.at(-1).messages[0].text, /ทะเบียน: ทดสอบ 1234/, 'return OCR fields in LINE');
const beforeReuse = ocrCalls;
await event({type:'text',id:'reuse-latest',text:'อ่านเฉพาะเอกสารล่าสุด'},'latest-user');
assert.equal(ocrCalls,beforeReuse,'reuse saved OCR without charging again');
await event({type:'text',id:'edit-latest',text:'แก้ไข\nทะเบียน: กข 5678\nจังหวัด: กรุงเทพมหานคร'},'latest-user');
assert.match(replies.at(-1).messages[0].text,/ทะเบียน: กข 5678/);
const customerKey = latestState.caseId + '/files/latest-b.jpg.customer.json';
let customer = await (await env.DOCUMENTS.get(customerKey)).json();
assert.equal(customer.fields.registration_number,'กข 5678');
assert.equal(customer.status,'EDITED');
await event({type:'text',id:'confirm-latest',text:'ยืนยันข้อมูล'},'latest-user');
customer = await (await env.DOCUMENTS.get(customerKey)).json();
assert.equal(customer.status,'CUSTOMER_CONFIRMED');
assert.equal((await (await env.DOCUMENTS.get(latestState.caseId + '/files/latest-b.jpg.ocr.json')).json()).fields.registration_number,'ทดสอบ 1234','retain original OCR');
await event({type:'text',id:'wrong-user-confirm',text:'ยืนยันข้อมูล'},'another-user');
assert.match(replies.at(-1).messages[0].text,/กรุณากด/);
await event({type:'text',id:'invalid-edit',text:'แก้ไข\nเลขบัตร: 1234'},'latest-user');
assert.match(replies.at(-1).messages[0].text,/ยังไม่ได้บันทึก/);
assert.equal((await (await env.DOCUMENTS.get(customerKey)).json()).status,'CUSTOMER_CONFIRMED');
console.log('PASS: LINE OCR result, saved result reuse, corrections, confirmation, original retained, user isolation, invalid edits rejected.');

const afterReview = await worker.fetch(new Request('https://worker.test/admin?key=test-admin'),env,ctx);
const reviewedMarkup = await afterReview.text();
assert.ok(reviewedMarkup.includes('กข 5678'));
assert.ok(reviewedMarkup.includes('CUSTOMER_CONFIRMED'));
await event({type:'image',id:'auto-next'},'latest-user');
assert.match(replies.at(-1).messages[0].text,/ผลอ่านเอกสาร/,'consented uploads return OCR text automatically');
const workingFetch = globalThis.fetch;
globalThis.fetch = async (url, options) => String(url).includes('hero-insure-read-document') ? Response.json({error:'OCR_PROVIDER_FAILED'}, {status:503}) : workingFetch(url, options);
await event({type:'image',id:'ocr-failure'},'failure-user');
await event({type:'text',id:'read-failure',text:'อ่านเฉพาะเอกสารล่าสุด'},'failure-user');
assert.match(replies.at(-1).messages[0].text,/ยังอ่านข้อมูลไม่ได้/);
assert.ok(!replies.at(-1).messages[0].text.includes('OCR_PROVIDER_FAILED'));
globalThis.fetch = workingFetch;
console.log('PASS: admin sees customer corrections, consented uploads return text, provider failure shown clearly.');

await event({type:'text',id:'intake-start',text:'5'},'intake-user');
assert.match(replies.at(-1).messages[0].text,/https:\/\/hero-insure.pages.dev\/upload\/#token=/);
await event({type:'image',id:'intake-reg'},'intake-user');
assert.match(replies.at(-1).messages[0].text,/ขั้นตอน 2\/4/);
await event({type:'text',id:'intake-no-policy',text:'ไม่มีกรมธรรม์เดิม'},'intake-user');
assert.match(replies.at(-1).messages[0].text,/ขั้นตอน 3\/4/);
await event({type:'image',id:'intake-id'},'intake-user');
assert.match(replies.at(-1).messages[0].text,/ขั้นตอน 4\/4/);
await event({type:'text',id:'intake-invalid-contact',text:'ชื่อ: TEST\nที่อยู่: Bangkok\nมือถือ: 123\nอีเมล: bad'},'intake-user');
assert.match(replies.at(-1).messages[0].text,/ไม่ถูกต้อง/);
await event({type:'text',id:'intake-contact',text:'ชื่อ: Thomas Test\nที่อยู่: 123 Bangkok 10900\nมือถือ: 0812345678\nอีเมล: test@example.com'},'intake-user');
assert.match(replies.at(-1).messages[0].text,/ตรวจสอบก่อนส่งคำขอ/);
const intakeState = await (await env.DOCUMENTS.get('user-state/intake-user.json')).json();
let intakeRecord = await (await env.DOCUMENTS.get('case-index/'+intakeState.caseId+'.json')).json();
assert.equal(intakeRecord.documents[0].intakeRole,'REGISTRATION');
assert.equal(intakeRecord.documents[1].intakeRole,'IDENTITY');
assert.ok(!intakeRecord.postalContact.confirmedAt);
await event({type:'text',id:'intake-confirm',text:'ยืนยันส่งคำขอ'},'intake-user');
intakeRecord = await (await env.DOCUMENTS.get('case-index/'+intakeState.caseId+'.json')).json();
assert.equal(intakeRecord.status,'READY_FOR_REVIEW');
assert.ok(intakeRecord.postalContact.confirmedAt);
const callsBeforeId = ocrCalls;
await event({type:'text',id:'intake-read-id',text:'อ่านเฉพาะเอกสารล่าสุด'},'intake-user');
assert.equal(ocrCalls,callsBeforeId,'do not send identity images to vehicle OCR');
assert.match(replies.at(-1).messages[0].text,/รอเจ้าหน้าที่ตรวจสอบ/);
await event({type:'text',id:'intake-contact-edit',text:'ชื่อ: Thomas Test\nที่อยู่: 456 New Address 10900\nมือถือ: 0812345678\nอีเมล: test@example.com'},'intake-user');
intakeRecord = await (await env.DOCUMENTS.get('case-index/'+intakeState.caseId+'.json')).json();
assert.equal(intakeRecord.postalContact.address,'456 New Address 10900');
assert.ok(!intakeRecord.postalContact.confirmedAt);
await event({type:'text',id:'intake-select-policy',text:'ส่งกรมธรรม์'},'intake-user');
await event({type:'image',id:'intake-policy'},'intake-user');
intakeRecord = await (await env.DOCUMENTS.get('case-index/'+intakeState.caseId+'.json')).json();
assert.equal(intakeRecord.documents.at(-1).intakeRole,'POLICY');
assert.equal(intakeRecord.noPreviousPolicy,false);
console.log('PASS: ordered intake, policy absence, identity manual review, validated postal contact, confirmation, editing and explicit category.');

async function webRequest(action, body, token) {
  const headers={origin:'https://hero-insure.pages.dev'};
  if(token)headers.authorization='Bearer '+token;
  const options={method:body===undefined?'GET':'POST',headers};
  if(body instanceof FormData)options.body=body;
  else if(body!==undefined){headers['content-type']='application/json';options.body=JSON.stringify(body);}
  return worker.fetch(new Request('https://worker.test/customer/'+action,options),env,ctx);
}
const guest = await (await webRequest('start',{})).json();
assert.ok(guest.token);
assert.equal((await webRequest('session')).status,401);
assert.equal((await worker.fetch(new Request('https://worker.test/customer/session',{headers:{authorization:'Bearer '+guest.token,origin:'https://evil.test'}}),env,ctx)).status,403);
async function webFile(role,id,token=guest.token,bytes=new Uint8Array([255,216,255,1,2,3])) {
  const form=new FormData();form.set('role',role);form.set('uploadId',id);form.set('file',new Blob([bytes],{type:'image/jpeg'}),'test.jpg');
  return webRequest('upload',form,token);
}
assert.equal((await webFile('REGISTRATION','registration-001')).status,200);
assert.equal((await webFile('REGISTRATION','registration-001')).status,200);
assert.equal((await (await webRequest('session',undefined,guest.token)).json()).documents.length,1,'upload retries idempotent');
assert.equal((await webFile('POLICY','invalid-file-001',guest.token,new TextEncoder().encode('<html>bad</html>'))).status,415);
assert.equal((await webRequest('submit',{confirmed:true},guest.token)).status,400,'incomplete intake blocked');
await webRequest('policy',{noPreviousPolicy:true},guest.token);
await webFile('IDENTITY','identity-001');
assert.equal((await webRequest('details',{contact:{name:'test'}},guest.token)).status,400);
await webRequest('details',{contact:{name:'Test Recipient',address:'123 Test Bangkok 10900',mobile:'0812345678',email:'test@example.com'},noPreviousPolicy:true},guest.token);
assert.equal((await webRequest('ocr',{documentId:'web-registration-001',consent:false},guest.token)).status,400);
const webOcr = await (await webRequest('ocr',{documentId:'web-registration-001',consent:true},guest.token)).json();
assert.equal(webOcr.documents.find(d=>d.role==='REGISTRATION').ocr.fields.registration_number,'ทดสอบ 1234');
const stranger=await (await webRequest('start',{})).json();
assert.equal((await webRequest('review',{documentId:'web-registration-001',fields:{registration_number:'stolen'},confirmed:true},stranger.token)).status,404);
assert.equal((await webRequest('review',{documentId:'web-registration-001',fields:{citizen_id:'123'},confirmed:true},guest.token)).status,400);
await webRequest('review',{documentId:'web-registration-001',fields:{registration_number:'WEB 123'},confirmed:true},guest.token);
const finalWeb = await (await webRequest('submit',{confirmed:true},guest.token)).json();
assert.equal(finalWeb.status,'READY_FOR_REVIEW');
assert.ok(finalWeb.contact.confirmedAt);
assert.equal(finalWeb.documents[0].customerReview.fields.registration_number,'WEB 123');
assert.equal(finalWeb.documents[0].ocr.fields.registration_number,'ทดสอบ 1234');
assert.ok(!JSON.stringify(finalWeb).includes('r2Key'),'do not expose private storage keys');
assert.equal((await webRequest('ocr',{documentId:'web-identity-001',consent:true},guest.token)).status,409);
const lineLink = replies.findLast(r=>r.messages[0].text.includes('/upload/#token=')).messages[0].text.match(/#token=([a-f0-9-]+)/)[1];
const linked=await (await webRequest('session',undefined,lineLink)).json();
assert.equal(linked.caseId,intakeState.caseId,'LINE web link remains attached to existing case');
console.log('PASS: private web sessions, linked LINE case, typed uploads, duplicate retry, file validation, consent, contact validation, cross-case isolation, OCR review and confirmed submission.');


// New production-default web-only routing and all three original documents.
delete env.ENABLE_LEGACY_LINE_INTAKE;
env.RESEND_API_KEY='synthetic-resend-key';
env.RESEND_FROM_EMAIL='HERO Insure <test@example.test>';
const outbound=[];
let resendFail=true;
const upstreamFetch=globalThis.fetch;
globalThis.fetch=async (url,options={})=>{
  if(String(url)==='https://api.resend.com/emails'){
    outbound.push({channel:'email',headers:options.headers,body:JSON.parse(options.body)});
    return Response.json(resendFail?{error:'test failure'}:{id:'test-email-id'},{status:resendFail?503:200});
  }
  if(String(url).endsWith('/message/push')){
    outbound.push({channel:'line',headers:options.headers,body:JSON.parse(options.body)});
    return Response.json({});
  }
  return upstreamFetch(url,options);
};
const beforeDirect=downloads;
await event({type:'image',id:'redirect-only'},'test-web-only');
assert.equal(downloads,beforeDirect,'web-only does not download LINE attachments');
const newToken=replies.at(-1).messages[0].text.match(/#token=([a-f0-9-]+)/)[1];
const newSession=await (await webRequest('session',undefined,newToken)).json();
assert.equal(newSession.documents.length,0);
for(const [role,id] of [['REGISTRATION','new-reg-001'],['POLICY','new-pol-001'],['IDENTITY','new-id-001']]){
  assert.equal((await webFile(role,id,newToken)).status,200);
}
assert.equal((await webRequest('policy',{noPreviousPolicy:true},newToken)).status,409);
await webRequest('details',{contact:{name:'Synthetic',address:'Synthetic address',mobile:'0812345678',email:'test@example.test'},noPreviousPolicy:true},newToken);
let triple=await (await webRequest('session',undefined,newToken)).json();
assert.equal(triple.documents.length,3);
assert.equal(triple.noPreviousPolicy,false);
const ocrBefore=ocrCalls;
assert.equal((await webRequest('ocr',{documentId:'web-new-id-001',consent:true},newToken)).status,400);
assert.equal(ocrCalls,ocrBefore);
for(const id of ['web-new-reg-001','web-new-pol-001']){
  assert.equal((await webRequest('ocr',{documentId:id,consent:true},newToken)).status,200);
}
assert.equal((await webRequest('submit',{confirmed:true},newToken)).status,409,'extracted OCR needs customer confirmation');
for(const id of ['web-new-reg-001','web-new-pol-001']){
  assert.equal((await webRequest('review',{documentId:id,fields:{registration_number:'EDIT 1234'},confirmed:true},newToken)).status,200);
}
triple=await (await webRequest('submit',{confirmed:true},newToken)).json();
assert.equal(triple.status,'READY_FOR_REVIEW');
assert.deepEqual(triple.receipt,{email:'FAILED',line:'ACCEPTED'});
assert.equal(outbound.length,2);
assert.equal(outbound[0].body.to[0],'test@example.test');
assert.match(outbound[0].body.html,/Logo_HERO_Insure_Bold.png/);
assert.match(outbound[0].body.html,/098-929-1598/);
assert.ok(!JSON.stringify(outbound).includes(newToken));
assert.ok(!JSON.stringify(outbound).includes('Synthetic address'));
assert.equal((await webFile('REGISTRATION','after-submit',newToken)).status,409);
assert.equal((await webRequest('details',{contact:{}},newToken)).status,409);
resendFail=false;
const retried=await (await webRequest('submit',{confirmed:true},newToken)).json();
assert.equal(retried.receipt.email,'ACCEPTED');
assert.equal(outbound.length,3,'retry email only, LINE already accepted');
assert.equal(outbound[0].headers['Idempotency-Key'],outbound[2].headers['Idempotency-Key']);
await webRequest('submit',{confirmed:true},newToken);
assert.equal(outbound.length,3,'duplicate submission sends nothing again');
for(const doc of triple.documents){
  const url='https://worker.test/admin/document/'+triple.caseId+'/'+doc.id;
  assert.equal((await worker.fetch(new Request(url),env,ctx)).status,401);
  const file=await worker.fetch(new Request(url,{headers:{'x-admin-key':'test-admin'}}),env,ctx);
  assert.equal(file.status,200);assert.equal((await file.arrayBuffer()).byteLength,6);
  const form=new FormData();form.set('reviewStatus','VERIFIED');
  assert.equal((await worker.fetch(new Request(url+'/review',{method:'POST',headers:{'x-admin-key':'test-admin',origin:'https://worker.test'},body:form}),env,ctx)).status,303);
}
const staff=await (await worker.fetch(new Request('https://worker.test/admin?key=test-admin'),env,ctx)).text();
assert.match(staff,/Receipt email: ACCEPTED/);
assert.match(staff,/EDIT 1234/);
assert.ok(!JSON.stringify(retried).includes('lineRetryKey'));
console.log('PASS: default web-only LINE redirect; all three private documents; OCR consent and confirmation gate; locked submission; staff review; branded Resend and LINE acknowledgement; failure recovery; duplicate suppression.');

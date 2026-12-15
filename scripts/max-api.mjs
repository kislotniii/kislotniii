import { createHash, createCipheriv, createDecipheriv, randomBytes } from 'node:crypto';
import { setTimeout as delay } from 'node:timers/promises';

const endpoint = 'https://platform-api2.max.ru';
// Only the digest of the invite code belongs in this public repository.
const inviteDigest = '72393ae1011d25d768b00fd02e51937546eac625cea947b58f30f212dceb1963';
const sha = value => createHash('sha256').update(value).digest();
const key = () => sha('MAX channel binding/' + process.env.MAX_BOT_TOKEN);

export function seal(id) {
  const iv = randomBytes(12);
  const cipher = createCipheriv('aes-256-gcm',key(),iv);
  const data = Buffer.concat([cipher.update(id,'utf8'),cipher.final()]);
  return Buffer.concat([iv,cipher.getAuthTag(),data]).toString('base64');
}

export function unseal(value) {
  const data = Buffer.from(value,'base64');
  const decipher = createDecipheriv('aes-256-gcm',key(),data.subarray(0,12));
  decipher.setAuthTag(data.subarray(12,28));
  return Buffer.concat([decipher.update(data.subarray(28)),decipher.final()]).toString('utf8');
}

async function request(path, body, file = false) {
  const url = new URL(path,endpoint);
  if (url.protocol !== 'https:' || url.username || url.password ||
      (url.origin !== endpoint && !(file && /^(?:[a-z0-9-]+\.)+(?:max\.ru|oneme\.ru)$/.test(url.hostname)))) {
    throw Error('Unexpected MAX upload host');
  }
  const headers = {Authorization:process.env.MAX_BOT_TOKEN};
  if (body && !file) headers['content-type']='application/json';
  const res = await fetch(url, {
    method:body ? 'POST':'GET', headers, redirect:'error',
    body:file ? body : JSON.stringify(body), signal:AbortSignal.timeout(45000)
  }).catch(()=>{ throw Error('MAX connection failed. Check delivery before retrying.'); });
  const data = await res.json().catch(()=>null);
  if (!res.ok || !data || data.code) {
    const error = Error('MAX request failed, HTTP '+res.status);
    error.rejected = res.status >= 400 && res.status < 500 && Boolean(data?.code);
    error.processing = data?.code === 'attachment.not.ready';
    throw error;
  }
  return data;
}

export function hasWrite(member) {
  return member.is_owner === true || (member.is_admin === true &&
    member.permissions?.some(p=>['write','post_edit_delete_message'].includes(p)) === true);
}

export async function connect(state, call=request) {
  let id = process.env.MAX_CHAT_ID?.trim();
  if (!id && state.binding) id=unseal(state.binding);
  if (!id) {
    // One-time onboarding only: no messages or update payloads are logged or persisted.
    const events=await call('/updates?types=bot_added&timeout=0&limit=100');
    for (const event of events.updates || []) {
      if(event.update_type !== 'bot_added' || !Number.isSafeInteger(event.chat_id)) continue;
      const chat=await call('/chats/'+event.chat_id);
      const code=chat.link?.match(/^https:\/\/max\.ru\/join\/([A-Za-z0-9_-]+)\/?(?:\?.*)?$/)?.[1];
      if (chat.type==='channel' && code && sha(code).toString('hex')===inviteDigest) {
        id=String(event.chat_id);break;
      }
    }
  }
  if (!/^-?[1-9]\d*$/.test(id || '')) throw Error('MAX channel not bound. Set MAX_CHAT_ID to the channel ID or add the bot and repeat setup.');
  if (state.binding && unseal(state.binding)!==id) throw Error('MAX destination changed; check the channel before sending');
  const chat=await call('/chats/'+id);
  if (chat.type!=='channel' || chat.status!=='active' || String(chat.chat_id)!==id) throw Error('Not an active MAX channel');
  const member=await call('/chats/'+id+'/members/me');
  if (!hasWrite(member)) throw Error('MAX bot needs administrator permission to publish posts');
  return id;
}

export async function upload(files) {
  if (!files.length || files.length>12) throw Error('MAX requires 1 to 12 images');
  const attachments=[];
  for (const file of files) {
    const {url}=await request('/uploads?type=image',{});
    if (!url?.startsWith('https://')) throw Error('Missing MAX upload URL');
    const form=new FormData();
    const ext=file.name.split('.').pop();
    form.set('data',new Blob([file.bytes],{type:'image/'+(ext==='jpg'?'jpeg':ext)}),file.name);
    const saved=await request(url,form,true);
    const token=Object.values(saved.photos || {})[0]?.token || saved.token;
    if (!token) throw Error('MAX did not save an image');
    attachments.push({type:'image',payload:{token}});
  }
  return attachments;
}

export async function post(id, text, attachments, call=request, wait=delay) {
  if (!text || text.length>4000 || !attachments.length || attachments.length>12) throw Error('Invalid MAX post');
  for(let attempt=0; ;attempt++) {
    try {
      const result=await call('/messages?chat_id='+id+'&disable_link_preview=true',{text,attachments,notify:true});
      const body=result.message?.body || result.body;
      if(!body?.mid) throw Error('Unconfirmed MAX delivery; inspect channel before retrying');
      return {complete:body.text===text && body.attachments?.filter(a=>a.type==='image').length===attachments.length};
    } catch(error) {
      if(!error.processing || attempt>=4) throw error;
      await wait(1500*2**attempt);
    }
  }
}

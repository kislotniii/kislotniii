import test from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { parseFeed } from '../scripts/publish-vk.mjs';
import { formatMax,prepare } from '../scripts/max-format.mjs';
import { hasWrite,connect,post,seal,unseal,upload } from '../scripts/max-api.mjs';
import { publish, enqueue } from '../scripts/publish-max.mjs';

const article={title:'Заголовок',description:'<p>Абзац 1.</p><p>Абзац 2.</p>',link:'https://dzen.ru/a/test',images:['cover']};
const state={queue:[{url:article.link,ref:'version'}],done:[]};
const make=async()=>({text:'Текст',files:['cover']});
const load=async()=>[{type:'image'}];

test('native MAX text through 4000 characters, no truncation above it',()=>{
  const data={...article,title:'А',description:'Я'.repeat(3997)};
  assert.equal(formatMax(data).text.length,4000);
  assert.equal(formatMax({...data,description:data.description+'Я'}).pages[0].length,3998);
  assert.equal(formatMax(article).text,'Заголовок\n\nАбзац 1.\n\nАбзац 2.');
  assert.throws(()=>formatMax({...article,images:[]}),/cover/);
});

test('new-only and duplicate protection',()=>{
  const start={done:[article.link],queue:[]};
  assert.equal(enqueue(start,article.link,'ref'),start);
  const added=enqueue(start,'other','abc');
  assert.equal(added.queue.length,1);
  assert.equal(enqueue(added,'other','def'),added);
});

test('refuses unknown channels or a bot without posting permission',async()=>{
  assert.ok(!hasWrite({is_admin:true,permissions:['edit']}));
  assert.ok(hasWrite({is_admin:true,permissions:['write']}));
  assert.ok(hasWrite({is_admin:true,permissions:['post_edit_delete_message']}));
  await assert.rejects(connect({},async()=>({updates:[{update_type:'bot_added',chat_id:-1}]})),/not bound/);
});

test('protects private destination binding',()=>{
  process.env.MAX_BOT_TOKEN='mock-only';
  const encrypted=seal('-123456789');
  assert.equal(unseal(encrypted),'-123456789');
  assert.ok(!encrypted.includes('-123456789'));
  process.env.MAX_BOT_TOKEN='other';
  assert.throws(()=>unseal(encrypted));
});

test('retries only explicit processing responses and verifies the accepted post',async()=>{
  let count=0;
  const receipt=await post('-123','Текст',await load(),async(path,data)=>{
    assert.equal(path,'/messages?chat_id=-123&disable_link_preview=true');
    if(++count===1) throw Object.assign(Error(),{processing:true});
    return {message:{body:{mid:'mid.test',...data}}};
  },async()=>{});
  assert.equal(count,2);assert.ok(receipt.complete);
});

test('one media upload for each page and no token in any request URL',async t=>{
  const paths=[];
  t.mock.method(globalThis,'fetch',async(url,opts)=>{
    paths.push(url.pathname);assert.ok(!url.href.includes(process.env.MAX_BOT_TOKEN));
    if(url.pathname==='/uploads') return Response.json({url:'https://iu.oneme.ru/uploadImage'});
    assert.ok(opts.body.get('data'));
    return Response.json({photos:{item:{token:'image-'+paths.length}}});
  });
  const file={name:'cover.png',bytes:new Uint8Array(1500)};
  const result=await upload([file,file]);
  assert.equal(result.length,2);assert.equal(result[1].payload.token,'image-4');
  await assert.rejects(upload(Array(13).fill(file)),/12 images/);
});

test('unknown delivery blocks duplicates, explicit rejection stays queued',async()=>{
  const history=[];
  const save=async s=>history.push(s);
  await assert.rejects(publish(state,'-1',article,save,async()=>{throw Error('timeout')},make,load),/timeout/);
  assert.equal(history.length,1);
  await assert.rejects(publish(history[0],'-1',article,save,assert.fail,make,load),/Unconfirmed/);
  await assert.rejects(publish(state,'-1',article,save,async()=>{throw Object.assign(Error('denied'),{rejected:true})},make,load),/denied/);
  assert.equal(history.at(-1),state);
});

test('Esenin-sized article fits one MAX album, with the original cover',async()=>{
  const data=parseFeed(await readFile(new URL('../feed.xml',import.meta.url),'utf8'));
  const sample={...article,images:['https://raw.githubusercontent.com/kislotniii/kislotniii/main/assets/395e9a343a12c7e7867981f4.png'],
    description:'<p>Введение</p>'+'<p>'+('Слово '.repeat(50)+'</p><p>').repeat(22)+'Финал</p>'};
  const prepared=await prepare(data?.link==='https://dzen.ru/a/ax7_rypwxEarWvVJ'?data:sample);
  assert.ok(prepared.files.length>1 && prepared.files.length<=12);
  assert.ok(prepared.text.length<=4000 && !prepared.text.includes('dzen.ru'));
  assert.ok(prepared.files[0].name.startsWith('395e9a'));
  assert.ok(prepared.files.every(f=>f.bytes.length>1000));
  console.log('MAX sample: '+prepared.files.length+' images in one post');
});

test('photo captions are absent from both short MAX posts and long cards',()=>{
  const description = '<p>Начало.</p><figure><figcaption>Снимок</figcaption></figure><div>Снимок</div><p>Конец.</p>';
  assert.equal(formatMax({...article,description}).text, 'Заголовок\n\nНачало.\n\nКонец.');
  const long = formatMax({...article,description:description+'<p>'+'А'.repeat(4100)+'</p>'});
  assert.ok(long.pages.length);
  assert.ok(!long.pages.join('').includes('Снимок'));
});

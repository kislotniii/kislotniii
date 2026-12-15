import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import { buildRichMessage, buildForm, deliver } from '../scripts/publish-telegram.mjs';
import { discover, delivered, predatesStart } from '../scripts/telegram-queue.mjs';
import { parseFeed } from '../scripts/publish-vk.mjs';

process.env.TELEGRAM_BOT_TOKEN = 'mock-token';
const article = {
  link: 'https://dzen.ru/a/new',
  title: 'Тест',
  description: '<p>' + 'Я'.repeat(7100) + '</p><p>Последняя строка.</p>',
  images: ['https://raw.githubusercontent.com/kislotniii/kislotniii/main/assets/395e9a343a12c7e7867981f4.png']
};
const source = {monitoringSince: '2026-01-20T00:00:00.000Z', items: [{ url:article.link }], seen:[article.link]};
const stub = () => {
  const history = [];
  const save = async s => history.push(s);
  return {history, save};
};

test('keeps current and previously visible content out of Telegram at activation', async () => {
  const first = discover({items:source.items,seen:[]}, [{url:article.link}, {url:'https://dzen.ru/a/old'}]);
  assert.equal(first.pending.length, 0);
  const {history, save} = stub();
  await deliver(article, first, {}, save, assert.fail);
  assert.equal(history.length,0);
  assert.ok(predatesStart({publishedAt:'2025-01-11T00:00:00Z'}, source));
});

test('queues multiple new articles oldest first without adding duplicates', () => {
  const a={url:'https://dzen.ru/a/a'}, b={url:'https://dzen.ru/a/b'}, c={url:'https://dzen.ru/a/c'};
  const first=discover(source, [b,a,b]);
  const next=discover(first,[c,b,a]);
  assert.deepEqual(next.pending,[a,b,c]);
  assert.equal(delivered(article.link,source,{sent:{[article.link]:72}}),true);
});

test('one rich message contains one local photo, a heading, full paragraphs and a channel link', async t => {
  const {history, save}=stub();
  let count=0;
  t.mock.method(globalThis,'fetch', async (url,{body}) => {
    count++;
    assert.equal(url,'https://api.telegram.org/botmock-token/sendRichMessage');
    assert.equal(history[0].inFlight,article.link);
    assert.equal(body.get('chat_id'),'@kontrastyepox');
    assert.ok(body.get('cover').size > 1000);
    const rich=JSON.parse(body.get('rich_message'));
    assert.deepEqual(rich.blocks.map(b=>b.type),['photo','heading','paragraph','paragraph','footer']);
    assert.equal(rich.blocks[0].photo.media,'attach://cover');
    assert.equal(rich.blocks[2].text.length,7100);
    assert.equal(rich.blocks[3].text,'Последняя строка.');
    assert.equal(rich.blocks[4].text.url,'https://t.me/kontrastyepox');
    assert.doesNotMatch(body.get('rich_message'),/dzen\.ru|Продолжение/);
    return Response.json({ok:true,result:{message_id:5, rich_message:rich}});
  });
  await deliver(article,source,{},save);
  assert.equal(history.at(-1).sent[article.link],5);
  await deliver(article,source,history.at(-1),save);
  assert.equal(count,1);
});

test('never splits or truncates an oversized article', () => {
  assert.throws(()=>buildRichMessage({...article,description:'Я'.repeat(32769)}),/limits/);
  assert.throws(()=>buildRichMessage({...article,description:'<p>Текст</p>'.repeat(498)}),/limits/);
});

test('no text-only posts, unrelated files, or stale feeds', async () => {
  await assert.rejects(buildForm({...article,images:[]}),/missing cover/);
  await assert.rejects(buildForm({...article,images:['file:///etc/passwd']}),/not mirrored/);
  await assert.rejects(deliver(article,{...source,items:[]},{},assert.fail,assert.fail),/does not match/);
});

test('keeps the reservation if the Telegram response is lost and stops repeat sends', async () => {
  const {history, save}=stub();
  await assert.rejects(deliver(article,source,{},save,async()=>{throw Error('Timeout')}),/Timeout/);
  await assert.rejects(deliver(article,source,history.at(-1),save,assert.fail),/Unconfirmed/);
  assert.equal(history.length,1);
});

test('an explicit Telegram rejection allows a retry with no publication recorded', async t => {
  const {history, save}=stub();
  t.mock.method(globalThis,'fetch',async()=>Response.json({ok:false},{status:400}));
  await assert.rejects(deliver(article,source,{},save),/HTTP 400/);
  assert.deepEqual(history.at(-1),{});
});

test('excludes recommended stories, all photo captions and repeated title', () => {
  const parsed=parseFeed('<rss><item><title>Тест</title><content:encoded><![CDATA[<p>Тест</p><p>Статья</p><img src="cover"><figcaption>Архив</figcaption><div>Архив</div><a href="https://dzen.ru/a/other">Читать далее</a>]]></content:encoded></item></rss>');
  assert.deepEqual(buildRichMessage(parsed).blocks.slice(1,-1).map(b=>b.text),['Тест','Статья']);
});

test('removes the photo captions and adjacent copies, preserving names in the article and verse', () => {
  const html = `<p>Анна Алексеевна Сардановская родилась в 1896 году.</p>
    <div><div><figure><img src="cover" alt="Анна Алексеевна Сардановская">
    <figcaption class="photo"><span>Анна Алексеевна Сардановская</span></figcaption>
    </figure></div><div>Анна&nbsp;Алексеевна Сардановская </div></div>
    <p>О том, что происходило между ними.</p>
    <div><div><div><figure><figcaption>Анна Сардановская </figcaption></figure></div></div>
    <div><span>Анна Сардановская</span></div></div>
    <p>Зато через четыре года появился текст.</p>
    <figure><figcaption>Архив<br>музея</figcaption></figure>
    <p>Но, значит,</p><p>Любили и нас».</p><p>Анна Сардановская</p>`;
  const parsed = parseFeed(`<rss><item><title>Есенин</title><content:encoded><![CDATA[${html}]]></content:encoded></item></rss>`);
  const blocks = buildRichMessage(parsed).blocks;
  assert.equal(blocks[0].type, 'photo');
  assert.deepEqual(blocks.slice(2,-1).map(b=>b.text), [
    'Анна Алексеевна Сардановская родилась в 1896 году.', 'О том, что происходило между ними.',
    'Зато через четыре года появился текст.', 'Но, значит,', 'Любили и нас».', 'Анна Сардановская'
  ]);
});

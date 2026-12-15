import test from 'node:test';
import assert from 'node:assert/strict';
import { processNext } from '../scripts/vk-queue.mjs';

const url = id => 'https://dzen.ru/a/' + id;
const state = { feedCursor: 'start', initialUrl: url('baseline'), lastPublishedUrl: url('old'), skipUrls: [url('manual')] };
const entry = id => ({ id, article: { link: url(id), title: 'Заголовок', description: '<p>Текст</p>',
  images: ['https://raw.githubusercontent.com/kislotniii/kislotniii/main/assets/395e9a343a12c7e7867981f4.png'] } });
const entries = ['baseline', 'old', 'manual', 'first', 'second'].map(entry);
const never = async () => { throw Error('Unexpected request'); };

test('disabled and paused schedules are inert', async () => {
  for (const s of [{}, { ...state, reviewPostId: 50 }]) assert.equal(await processNext(s, entries, never), s);
});
test('one new article per run, oldest first, no manual or baseline duplicates', async () => {
  const seen = [];
  const post = async a => [seen.push(a.link)];
  const check = async () => 'attached';
  const first = await processNext(state, entries, post, check);
  assert.equal(first.feedCursor, 'first');
  const second = await processNext(first, entries, post, check);
  assert.equal(second.feedCursor, 'second');
  assert.deepEqual(seen, [url('first'), url('second')]);
  assert.equal(second.reviewPostId, undefined);
});
test('a delivery error keeps the pending article, missing images never send', async () => {
  await assert.rejects(processNext(state, entries, async () => { throw Error('VK 27'); }), /VK 27/);
  assert.equal(state.feedCursor, 'start');
  const missing = entry('noPhoto');
  missing.article.images = [];
  await assert.rejects(processNext(state, [missing], never), /mirrored cover/);
});
test('an unconfirmed cover records the post and pauses without retrying', async () => {
  for (const check of [never, async () => 'missing']) {
    const paused = await processNext(state, entries, async () => [999], check);
    assert.equal(paused.reviewPostId, 999);
    assert.equal(paused.lastPostIds[0], 999);
    assert.equal(await processNext(paused, entries, never), paused);
  }
});

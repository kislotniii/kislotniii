import { test } from 'node:test';
import assert from 'node:assert/strict';
import { makeFeed } from '../scripts/vk-rss.mjs';

const image = 'https://raw.githubusercontent.com/kislotniii/kislotniii/main/assets/395e9a343a12c7e7867981f4.png';
const row = id => ({ date: '2026-12-16T05:05:00Z', article: {
  title: 'Анна & Сергей', link: 'https://dzen.ru/a/' + id, images: [image, 'second.jpg'],
  description: '<p>Начало.</p><figure><img src="a"><figcaption>Подпись</figcaption></figure><div>Подпись</div><p>Финал &amp; вывод.</p>',
} });
const mock = () => ({ type: 'image/png', size: 1734771 });
test('initial and previously posted articles never enter the RSS feed', () => {
  const excluded = ['old', 'manual'].map(id => row(id).article.link);
  assert.doesNotMatch(makeFeed([row('old'), row('manual')], excluded), /<item>/);
  assert.doesNotMatch(makeFeed([], []), /<item>/);
});
test('one article, one real cover, full body and no caption or second photo', () => {
  const xml = makeFeed([row('new'), row('new')], [], mock);
  assert.equal(xml.match(/<item>/g).length, 1);
  assert.equal(xml.match(/<img /g).length, 1);
  assert.match(xml, /Анна &amp; Сергей/);
  assert.match(xml, /<p>Начало\.<\/p>\n<p>Финал &amp; вывод\.<\/p>/);
  assert.match(xml, /type="image\/png" length="1734771"/);
  assert.doesNotMatch(xml, /Подпись|second.jpg/);
});
test('invalid or missing cover does not produce an incomplete article', () => {
  const broken = row('no_image');
  broken.article.images = [];
  assert.throws(() => makeFeed([broken], []), /cover/);
});

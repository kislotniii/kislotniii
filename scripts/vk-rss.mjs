import { readFileSync, writeFileSync } from 'node:fs';
import { execFileSync } from 'node:child_process';
import { pathToFileURL } from 'node:url';
import { cleanArticleBody, parseFeed } from './publish-vk.mjs';

// Full article for VK's native RSS reader. This job has no VK or Telegram keys.
// Only feed revisions AFTER the original Telegram/VK setup are eligible.
const baseline = 'fd5dd6001c2815e940099f49d4a461bbf12305b4';
const raw = 'https://raw.githubusercontent.com/kislotniii/kislotniii/main/';
const escape = str => str.replace(/[\u0000-\u0008\u000b\u000c\u000e-\u001f]/g, '')
  .replaceAll('&', '&amp;').replaceAll('<', '&lt;').replaceAll('>', '&gt;');
const git = (...args) => execFileSync('git', args, { encoding: 'utf8', maxBuffer: 8388608 }).trim();

function cover(url) {
  const path = url?.startsWith(raw) && url.slice(raw.length);
  if (!/^assets\/[a-f0-9]{24}\.(png|jpg|gif|webp)$/.test(path)) throw Error('Missing local cover');
  const bytes = readFileSync(path);
  const sig = bytes.subarray(0, 12).toString('hex');
  const type = sig.startsWith('89504e470d0a1a0a') ? 'png' : sig.startsWith('ffd8ff') ? 'jpeg' :
    sig.startsWith('47494638') ? 'gif' : /^52494646.{8}57454250$/.test(sig) ? 'webp' : '';
  if (!type || bytes.length < 1000) throw Error('Unsupported image');
  return { type: 'image/' + type, size: bytes.length };
}

export function makeFeed(records, excluded, getImage = cover) {
  const seen = new Set(excluded);
  const entries = [];
  for (const { article, date } of records) {
    if (!article || seen.has(article.link)) continue;
    if (!/^https:\/\/dzen\.ru\/a\/[A-Za-z0-9_-]+$/.test(article.link)) throw Error('Unexpected source');
    const paragraphs = cleanArticleBody(article).split(/\n{2,}/).map(t => t.trim()).filter(Boolean);
    if (!article.title.trim() || !paragraphs.length || !Number.isFinite(Date.parse(date))) throw Error('Incomplete RSS entry');
    const url = article.images[0];
    const { type, size } = getImage(url);
    const body = [
      '<img src="' + url + '" alt="">',
      ...paragraphs.map(p => '<p>' + escape(p).replaceAll('\n', '<br>') + '</p>'),
      '<p>Подписывайтесь, чтобы не потерять <a href="https://vk.ru/club240532552">КОНТРАСТЫ ЭПОХ</a></p>',
    ].join('\n');
    entries.push(`    <item>
      <title>${escape(article.title)}</title>
      <link>${article.link}</link>
      <guid isPermaLink="true">${article.link}</guid>
      <pubDate>${new Date(date).toUTCString()}</pubDate>
      <description>${escape(paragraphs[0])}</description>
      <content:encoded><![CDATA[${body}]]></content:encoded>
      <enclosure url="${url}" type="${type}" length="${size}" />
      <media:content url="${url}" medium="image" type="${type}" fileSize="${size}" />
    </item>`);
    seen.add(article.link);
    if (entries.length === 10) break;
  }
  return `<?xml version="1.0" encoding="UTF-8"?>
<rss version="2.0" xmlns:content="http://purl.org/rss/1.0/modules/content/" xmlns:media="http://search.yahoo.com/mrss/" xmlns:atom="http://www.w3.org/2005/Atom">
  <channel>
    <title>Контрасты эпох</title>
    <link>https://dzen.ru/kodistori1</link>
    <description>Новые статьи канала «Контрасты эпох» для ВКонтакте</description>
    <language>ru</language>
    <atom:link href="${raw}vk.xml" rel="self" type="application/rss+xml" />
${entries.join('\n')}
  </channel>
</rss>
`;
}

function* history() {
  git('merge-base', '--is-ancestor', baseline, 'HEAD');
  const log = git('log', '--format=%H %cI', baseline + '..HEAD', '--', 'feed.xml');
  if (!log) return;
  for (const row of log.split('\n')) {
    const [hash, date] = row.split(' ');
    yield { article: parseFeed(git('show', hash + ':feed.xml')), date };
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const state = JSON.parse(readFileSync('vk-state.json', 'utf8'));
  if (state.feedCursor) throw Error('Direct VK publishing enabled. Disconnect RSS before switching.');
  const original = parseFeed(git('show', baseline + ':feed.xml'));
  if (!original?.link) throw Error('Missing baseline');
  const xml = makeFeed(history(), [original.link, state.lastPublishedUrl, ...state.skipUrls]);
  writeFileSync('vk.xml', xml);
  console.log('VK RSS items:', xml.split('<item>').length - 1);
}

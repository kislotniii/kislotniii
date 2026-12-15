import fs from 'node:fs/promises';
import path from 'node:path';
import { pathToFileURL } from 'node:url';

const TOKEN = process.env.TELEGRAM_BOT_TOKEN || '';
const CHAT_ID = process.env.TELEGRAM_CHAT_ID || '@kontrastyepox';
const CHANNEL_URL = process.env.TELEGRAM_CHANNEL_URL || 'https://t.me/kontrastyepox';
const FEED_PATH = new URL('../feed.xml', import.meta.url);
const STATE_PATH = new URL('../telegram-state.json', import.meta.url);
const MAX_RICH_TEXT_CHARS = 32768;

function decodeXml(text = '') {
  return String(text)
    .replace(/&quot;/g, '"')
    .replace(/&apos;/g, "'")
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&amp;/g, '&');
}

function decodeHtml(text = '') {
  return String(text)
    .replace(/<br\s*\/?\s*>/gi, '\n')
    .replace(/<\/(p|div|h1|h2|h3|blockquote|figure|figcaption)>/gi, '\n')
    .replace(/<[^>]+>/g, '')
    .replace(/&nbsp;/g, ' ')
    .replace(/&quot;/g, '"')
    .replace(/&#39;|&apos;/g, "'")
    .replace(/&laquo;/g, '«')
    .replace(/&raquo;/g, '»')
    .replace(/&mdash;/g, '—')
    .replace(/&ndash;/g, '–')
    .replace(/&amp;/g, '&')
    .replace(/\n[ \t]+/g, '\n')
    .replace(/[ \t]+\n/g, '\n')
    .replace(/\n{3,}/g, '\n\n')
    .replace(/[ \t]{2,}/g, ' ')
    .trim();
}

function escapeHtml(text = '') {
  return String(text)
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;');
}

function stripDzenRecommendations(html = '') {
  return String(html).replace(
    /<a\b[^>]*href="https:\/\/dzen\.ru\/a\/[^"]+"[^>]*>[\s\S]*?<\/a>/gi,
    ''
  );
}

function extractTag(itemXml, tag) {
  const cdata = itemXml.match(new RegExp(`<${tag}[^>]*><!\\[CDATA\\[([\\s\\S]*?)\\]\\]><\\/${tag}>`, 'i'));
  if (cdata) return cdata[1];
  const plain = itemXml.match(new RegExp(`<${tag}[^>]*>([\\s\\S]*?)<\\/${tag}>`, 'i'));
  return plain ? decodeXml(plain[1].trim()) : '';
}

async function telegram(method, body = {}) {
  const response = await fetch(`https://api.telegram.org/bot${TOKEN}/${method}`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify(body),
    signal: AbortSignal.timeout(15000),
  });
  const data = await response.json().catch(() => ({}));
  if (!response.ok || !data.ok) {
    throw new Error(`Telegram ${method} failed: ${response.status} ${data.error_code ?? 'unknown'}`);
  }
  return data.result;
}

async function verifyTelegramAccess() {
  const me = await telegram('getMe');
  const member = await telegram('getChatMember', { chat_id: CHAT_ID, user_id: me.id });
  const allowedStatus = member?.status === 'administrator' || member?.status === 'creator';
  const canPost = member?.status === 'creator' || member?.can_post_messages !== false;
  if (!allowedStatus || !canPost) {
    throw new Error(`Bot @${me.username || me.id} cannot publish to ${CHAT_ID}. Status: ${member?.status || 'unknown'}, can_post_messages: ${member?.can_post_messages}`);
  }
  console.log(`Telegram access verified: @${me.username || me.id} -> ${CHAT_ID} (${member.status})`);
}

async function loadTelegramState() {
  try {
    return JSON.parse(await fs.readFile(STATE_PATH, 'utf8'));
  } catch (error) {
    throw new Error('Telegram state could not be read.', { cause: error });
  }
}

async function saveTelegramState(url) {
  await fs.writeFile(STATE_PATH, `${JSON.stringify({ lastPublishedUrl: url }, null, 2)}\n`, 'utf8');
}

export function parseFeed(xml, lastPublishedUrl) {
  const items = Array.from(xml.matchAll(/<item>([\s\S]*?)<\/item>/gi), (match) => match[1]);
  let item = items[0];
  if (lastPublishedUrl !== undefined) {
    const queue = items.filter((candidate) => candidate.includes('<dzen:queued>true</dzen:queued>')).reverse();
    const last = queue.findIndex((candidate) => extractTag(candidate, 'link') === lastPublishedUrl);
    item = queue[last + 1];
  }
  if (!item) return null;

  const title = extractTag(item, 'title');
  const link = extractTag(item, 'link');
  const description = extractTag(item, 'content:encoded') || extractTag(item, 'description');
  const image = item.match(/<media:content[^>]*url="([^"]+)"/i)?.[1]
    || item.match(/<media:thumbnail[^>]*url="([^"]+)"/i)?.[1]
    || item.match(/<enclosure[^>]*url="([^"]+)"/i)?.[1]
    || description.match(/<img[^>]*src="([^"]+)"/i)?.[1]
    || '';

  return { title, link, description, image: decodeXml(image) };
}

export function buildRichMessage(article, media) {
  if (!article.image) throw new Error(`Telegram cover missing: ${article.link}`);
  const title = article.title.trim();
  let source = stripDzenRecommendations(article.description)
    .replace(/^\s*(?:<figure\b[^>]*>\s*<img\b[^>]*>\s*<\/figure>\s*)?/i, '');
  source = source.replace(/^\s*<h1\b[^>]*>([\s\S]*?)<\/h1>/i,
    (heading, text) => decodeHtml(text) === title ? '' : heading);
  const cta = 'Подписывайтесь, чтобы не потерять ';
  const channel = 'КОНТРАСТЫ ЭПОХ';
  const plain = decodeHtml(source);
  if (!title || !plain) throw new Error(`Telegram article text incomplete: ${article.link}`);
  if (Array.from(title + plain + cta + channel).length > MAX_RICH_TEXT_CHARS) {
    throw new Error(`Telegram rich message text exceeds ${MAX_RICH_TEXT_CHARS} characters: ${article.link}`);
  }

  let quote = false;
  let html = '';
  let position = 0;
  for (const match of source.matchAll(/<\/?blockquote\b[^>]*>/gi)) {
    html += formatParagraphs(source.slice(position, match.index));
    if (match[0].startsWith('</') && quote) html += '</blockquote>';
    if (!match[0].startsWith('</') && !quote) html += '<blockquote>';
    quote = !match[0].startsWith('</');
    position = match.index + match[0].length;
  }
  html += formatParagraphs(source.slice(position));
  if (quote) html += '</blockquote>';
  const url = escapeHtml(new URL(CHANNEL_URL).href).replace(/"/g, '&quot;');

  return {
    html: `<img src="tg://photo?id=cover"><h1>${escapeHtml(title)}</h1>${html}<p>${cta}<a href="${url}">${channel}</a></p>`,
    media: [{ id: 'cover', media: { type: 'photo', media } }],
    skip_entity_detection: true,
  };
}

function formatParagraphs(html) {
  return decodeHtml(html).split(/\n{2,}/).filter(Boolean)
    .map((paragraph) => `<p>${escapeHtml(paragraph).replace(/\n/g, '<br>')}</p>`).join('');
}

export async function sendFullArticle(article) {
  const form = new FormData();
  form.append('chat_id', CHAT_ID);
  const prefix = 'https://raw.githubusercontent.com/kislotniii/kislotniii/main/assets/';
  let media = article.image ?? '';
  if (media.startsWith(prefix)) {
    const filename = path.posix.basename(new URL(media).pathname);
    const bytes = await fs.readFile(new URL(`../assets/${filename}`, import.meta.url));
    form.append('cover', new Blob([bytes]), filename);
    media = 'attach://cover';
  }
  form.append('rich_message', JSON.stringify(buildRichMessage(article, media)));
  let response;
  try {
    response = await fetch(`https://api.telegram.org/bot${TOKEN}/sendRichMessage`, {
      method: 'POST', body: form, signal: AbortSignal.timeout(45000),
    });
  } catch {
    throw new Error('Telegram sendRichMessage returned no response; delivery is uncertain.');
  }
  const data = await response.json().catch(() => null);
  if (!response.ok || !data?.ok) {
    throw new Error(`Telegram sendRichMessage failed (HTTP ${response.status}, API code ${data?.error_code ?? 'unknown'}).`);
  }
  if (!data.result?.message_id || !data.result.rich_message?.blocks?.some((block) => block.type === 'photo' && block.photo?.length)) {
    throw new Error('Telegram response did not confirm a rich message with a photo.');
  }
  return data.result.message_id;
}

async function main() {
  if (!TOKEN) throw new Error('TELEGRAM_BOT_TOKEN is not configured in GitHub Actions secrets.');

  await verifyTelegramAccess();

  const xml = await fs.readFile(FEED_PATH, 'utf8');
  const state = await loadTelegramState();
  const article = parseFeed(xml, state.lastPublishedUrl ?? '');
  if (!article?.link) {
    console.log('No RSS item available for Telegram.');
    return;
  }


  await sendFullArticle(article);

  await saveTelegramState(article.link);
  console.log(`Published full article to Telegram ${CHAT_ID}: ${article.title}`);
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  main().catch((error) => {
    console.error(error.message);
    process.exitCode = 1;
  });
}


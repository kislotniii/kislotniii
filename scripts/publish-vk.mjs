import fs from 'node:fs/promises';
import path from 'node:path';
import crypto from 'node:crypto';
import { pathToFileURL } from 'node:url';

const TOKEN = process.env.VK_ACCESS_TOKEN || '';
const PHOTO_TOKEN = process.env.VK_USER_ACCESS_TOKEN || '';
const GROUP_ID = String(process.env.VK_GROUP_ID || '240532552').replace(/^-/,'');
const API_VERSION = process.env.VK_API_VERSION || '5.199';
const FEED_PATH = new URL('../feed.xml', import.meta.url);
const STATE_PATH = new URL('../vk-state.json', import.meta.url);
const MAX_POST_CHARS = 16384;
const CTA = 'Подписывайтесь, чтобы не потерять [club240532552|КОНТРАСТЫ ЭПОХ]';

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
    .replace(/<\/(p|div|h1|h2|h3|blockquote|figure|figcaption)>/gi, '\n\n')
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

function extractTag(itemXml, tag) {
  const cdata = itemXml.match(new RegExp(`<${tag}[^>]*><!\\[CDATA\\[([\\s\\S]*?)\\]\\]><\\/${tag}>`, 'i'));
  if (cdata) return cdata[1];
  const plain = itemXml.match(new RegExp(`<${tag}[^>]*>([\\s\\S]*?)<\\/${tag}>`, 'i'));
  return plain ? decodeXml(plain[1].trim()) : '';
}

function parseFeed(xml, lastPublishedUrl) {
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

  const media = item.match(/<media:content[^>]*url="([^"]+)"/i)?.[1]
    || item.match(/<media:thumbnail[^>]*url="([^"]+)"/i)?.[1]
    || item.match(/<enclosure[^>]*url="([^"]+)"/i)?.[1]
    || '';

  const images = [];
  if (media) images.push(decodeXml(media));
  for (const match of description.matchAll(/<img[^>]*src="([^"]+)"/gi)) {
    const url = decodeXml(match[1]);
    if (url && !images.includes(url)) images.push(url);
  }

  return { title, link, description, images };
}

function stripDzenRecommendations(html = '') {
  return String(html).replace(
    /<a\b[^>]*href="https:\/\/dzen\.ru\/a\/[^"]+"[^>]*>[\s\S]*?<\/a>/gi,
    ''
  );
}

function cleanArticleBody(article) {
  let body = decodeHtml(stripDzenRecommendations(article.description)).trim();
  if (body.startsWith(article.title)) {
    body = body.slice(article.title.length).trim();
  }
  return body;
}

export function buildMessage(article) {
  const body = cleanArticleBody(article);
  const message = [article.title.trim(), body, CTA].filter(Boolean).join('\n\n');

  if (message.length > MAX_POST_CHARS) {
    throw new Error(`VK article is too long for one post: ${message.length}/${MAX_POST_CHARS} chars. Article was not split, truncated or marked as published: ${article.link}`);
  }
  return message;
}

async function loadState() {
  try { return JSON.parse(await fs.readFile(STATE_PATH, 'utf8')); }
  catch (error) { throw new Error('VK state could not be read.', { cause: error }); }
}

async function saveState(url, postIds = []) {
  await fs.writeFile(
    STATE_PATH,
    `${JSON.stringify({ lastPublishedUrl: url, lastPostIds: postIds }, null, 2)}\n`,
    'utf8'
  );
}

async function vk(method, params = {}, accessToken = TOKEN) {
  const body = new URLSearchParams({
    ...Object.fromEntries(Object.entries(params).map(([k,v]) => [k, String(v)])),
    access_token: accessToken,
    v: API_VERSION,
  });

  const response = await fetch(`https://api.vk.com/method/${method}`, {
    method: 'POST',
    headers: { 'content-type': 'application/x-www-form-urlencoded' },
    body,
  });

  const data = await response.json().catch(() => ({}));
  if (!response.ok || data.error) {
    const error = new Error(`${method} failed: ${response.status} ${data.error?.error_code ?? 'unknown'}`);
    error.vkError = data.error || null;
    throw error;
  }
  return data.response;
}

async function imageBytes(imageUrl) {
  const rawPrefix = 'https://raw.githubusercontent.com/kislotniii/kislotniii/main/';
  if (imageUrl.startsWith(rawPrefix)) {
    const relative = imageUrl.slice(rawPrefix.length);
    try {
      const bytes = await fs.readFile(new URL(`../${relative}`, import.meta.url));
      const ext = path.extname(relative).toLowerCase();
      const type = ext === '.png' ? 'image/png' : ext === '.webp' ? 'image/webp' : ext === '.gif' ? 'image/gif' : 'image/jpeg';
      return { bytes, type, name: path.basename(relative) || 'image.jpg' };
    } catch {}
  }

  const response = await fetch(imageUrl, { redirect: 'follow' });
  if (!response.ok) throw new Error(`Image download failed: ${response.status}`);

  const bytes = Buffer.from(await response.arrayBuffer());
  const type = response.headers.get('content-type') || 'image/jpeg';
  const ext = /png/i.test(type) ? '.png' : /webp/i.test(type) ? '.webp' : /gif/i.test(type) ? '.gif' : '.jpg';
  return { bytes, type, name: `image${ext}` };
}

async function uploadToServer(uploadUrl, imageUrl) {
  const image = await imageBytes(imageUrl);
  const form = new FormData();
  form.append('photo', new Blob([image.bytes], { type: image.type }), image.name);

  const response = await fetch(uploadUrl, { method: 'POST', body: form });
  const uploaded = await response.json().catch(() => ({}));

  if (!response.ok || !uploaded.server || !uploaded.photo || !uploaded.hash) {
    throw new Error(`VK image upload failed: ${response.status} ${'invalid upload response'}`);
  }
  return uploaded;
}

function photoAttachment(photo) {
  if (!photo?.owner_id || !photo?.id) {
    throw new Error(`VK did not return a saved photo: ${JSON.stringify(photo)}`);
  }
  return `photo${photo.owner_id}_${photo.id}${photo.access_key ? `_${photo.access_key}` : ''}`;
}

async function uploadWallPhoto(imageUrl) {
  const upload = await vk('photos.getWallUploadServer', { group_id: GROUP_ID }, PHOTO_TOKEN);
  if (!upload?.upload_url) throw new Error('VK did not return wall upload URL');

  const uploaded = await uploadToServer(upload.upload_url, imageUrl);
  const saved = await vk('photos.saveWallPhoto', {
    group_id: GROUP_ID,
    server: uploaded.server,
    photo: uploaded.photo,
    hash: uploaded.hash,
  }, PHOTO_TOKEN);

  return photoAttachment(Array.isArray(saved) ? saved[0] : null);
}

async function imageAttachment(imageUrl) {
  if (!PHOTO_TOKEN) {
    throw new Error('VK_USER_ACCESS_TOKEN is not configured; refusing to publish VK without visible wall photos.');
  }
  const attachment = await uploadWallPhoto(imageUrl);
  console.log('VK image attached via wall photo upload using user token.');
  return attachment;
}

export async function publishArticle(article) {
  // Validate the complete text before uploading photos or creating a wall post.
  const message = buildMessage(article);
  const cover = article.images[0];
  if (!cover) throw new Error('VK article has no cover photo.');
  const attachment = await imageAttachment(cover);
  // Preserve the first-post GUID used by the old publisher for retry protection.
  const guid = crypto.createHash('sha256')
    .update(`dzen-vk-full:${article.link}:0`).digest('hex').slice(0, 32);
  const result = await vk('wall.post', {
    owner_id: `-${GROUP_ID}`,
    from_group: 1,
    message,
    attachments: attachment,
    guid,
  });
  if (!result?.post_id) throw new Error('VK did not return a published post ID; article state was not advanced.');
  const posts = await vk('wall.getById', { posts: `-${GROUP_ID}_${result.post_id}` });
  const post = (Array.isArray(posts) ? posts : posts?.items)?.[0];
  const photos = post?.attachments?.filter((item) => item.type === 'photo') ?? [];
  const attached = photos[0]?.photo;
  if (photos.length !== 1 || !attached || !attachment.startsWith(`photo${attached.owner_id}_${attached.id}_`) && attachment !== `photo${attached.owner_id}_${attached.id}`) {
    throw new Error(`VK wall post ${result.post_id} did not confirm the cover photo.`);
  }
  return [result.post_id];
}

async function main() {
  if (!TOKEN) {
    console.log('VK_ACCESS_TOKEN is not configured; VK direct publishing skipped.');
    return;
  }
  if (!PHOTO_TOKEN) {
    throw new Error('VK_USER_ACCESS_TOKEN is not configured; refusing to publish VK without visible photos.');
  }

  const xml = await fs.readFile(FEED_PATH, 'utf8');
  const state = await loadState();
  const article = parseFeed(xml, state.lastPublishedUrl ?? '');
  if (!article?.link) {
    console.log('No RSS item available for VK direct publishing.');
    return;
  }


  const postIds = await publishArticle(article);
  await saveState(article.link, postIds);
  console.log(`Published one standalone VK post with article photos and subscription CTA: ${article.title}`);
}

export { parseFeed };

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  main().catch((error) => {
    console.error(error?.stack || error);
    process.exit(1);
  });
}

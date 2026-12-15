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

function parseFeed(xml) {
  const item = xml.match(/<item>([\s\S]*?)<\/item>/i)?.[1] || '';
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
  for (const match of stripDzenRecommendations(description).matchAll(/<img[^>]*src="([^"]+)"/gi)) {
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

function stripPhotoCaptions(html) {
  // Dzen often mirrors a figcaption in a sibling div outside several wrappers.
  // Compare only that adjacent block, never filter matching names globally.
  const normalize = value => decodeHtml(value).replace(/\s+/g, ' ').trim();
  const pieces = html.split(/<figcaption\b[^>]*>([\s\S]*?)<\/figcaption\s*>/gi);
  for (let i = 1; i < pieces.length; i += 2) {
    const caption = normalize(pieces[i]);
    pieces[i] = '\n\n';
    // Keep surrounding wrappers and any real paragraph that follows the photo.
    pieces[i + 1] = pieces[i + 1].replace(
      /^((?:\s*<\/(?:figure|div|picture|a)>)*\s*)<(div|p)\b[^>]*>((?:(?!<\/?(?:div|p|figure|figcaption)\b)[\s\S])*?)<\/\2\s*>/i,
      (block, wrappers, tag, text) => normalize(text) === caption ? wrappers : block
    );
  }
  return pieces.join('');
}

function cleanArticleBody(article) {
  const html = stripPhotoCaptions(stripDzenRecommendations(article.description));
  let body = decodeHtml(html);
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
  // Missing or malformed state must not cause an old RSS item to be reposted.
  return JSON.parse(await fs.readFile(STATE_PATH, 'utf8'));
}

export function nextState(state, url, postIds) {
  const skipUrls = [...new Set([...(state.skipUrls || []), state.lastPublishedUrl].filter(Boolean))];
  return { ...state, lastPublishedUrl: url, lastPostIds: postIds, skipUrls };
}

async function saveState(state, url, postIds) {
  await fs.writeFile(
    STATE_PATH,
    `${JSON.stringify(nextState(state, url, postIds), null, 2)}\n`,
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
    const error = new Error(`${method} failed: HTTP ${response.status}, VK error ${Number(data.error?.error_code)}`);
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

  if (!response.ok || uploaded.server == null || !uploaded.photo || uploaded.photo === '[]' || !uploaded.hash) {
    throw new Error(`VK image upload failed: HTTP ${response.status}`);
  }
  return uploaded;
}

function photoAttachment(photo) {
  if (!photo?.owner_id || !photo?.id) {
    throw new Error('VK did not return a saved photo ID');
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

export async function checkWallCover(postId) {
  // A successful upload and a post ID do not prove that VK kept the attachment.
  try {
    const response = await vk('wall.getById', { posts: `-${GROUP_ID}_${postId}` }, PHOTO_TOKEN);
    const posts = Array.isArray(response) ? response : response?.items;
    const post = posts?.find(p => p.id === postId && p.owner_id === -Number(GROUP_ID));
    if (!post) return 'unknown';
    return post.attachments?.some(a => a.type === 'photo' && a.photo?.id) ? 'attached' : 'missing';
  } catch {
    return 'unknown';
  }
}

export async function publishArticle(article) {
  const message = buildMessage(article);
  const cover = article.images?.find(Boolean);
  if (!cover) throw new Error('No cover in the article; VK post was not sent.');
  if (!PHOTO_TOKEN) throw new Error('VK_USER_ACCESS_TOKEN is missing. A user token is required to upload a public wall photo.');
  // Message photos can be silently dropped by wall.post. Use only a saved wall photo.
  const attachment = await uploadWallPhoto(cover);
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
  return [result.post_id];
}

async function main() {
  if (!TOKEN) {
    console.log('VK_ACCESS_TOKEN is not configured; VK direct publishing skipped.');
    return;
  }

  const xml = await fs.readFile(FEED_PATH, 'utf8');
  const article = parseFeed(xml);
  if (!article?.link) {
    console.log('No RSS item available for VK direct publishing.');
    return;
  }

  const state = await loadState();
  if (state.lastPublishedUrl === article.link) {
    console.log(`VK already published: ${article.link}`);
    return;
  }

  if (state.skipUrls?.includes(article.link)) {
    console.log('Skipping an earlier or manually published article.');
    return;
  }

  const postIds = await publishArticle(article);
  // Save the ID before reading the post. A read failure must never cause a second post.
  await saveState(state, article.link, postIds);
  const url = `https://vk.ru/wall-${GROUP_ID}_${postIds[0]}`;
  const status = await checkWallCover(postIds[0]);
  if (status === 'attached') console.log(`VK returned a photo attachment for ${url}`);
  else if (status === 'missing') console.warn(`::warning::VK returned a post without a photo. Check ${url}`);
  else console.warn(`::warning::Could not confirm VK photo attachment. Check ${url}`);
}

export { parseFeed, cleanArticleBody };

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  main().catch((error) => {
    console.error(error?.stack || error);
    process.exit(1);
  });
}

import fs from 'node:fs/promises';
import { execFileSync } from 'node:child_process';
import { pathToFileURL } from 'node:url';
import { parseFeed, cleanArticleBody } from './publish-vk.mjs';
import { delivered } from './telegram-queue.mjs';

const channel = '@kontrastyepox';
const statePath = new URL('../telegram-state.json', import.meta.url);
const cta = 'Подписывайтесь на «Контрасты эпох»';

export function buildRichMessage(article) {
  const title = article.title.trim();
  const paragraphs = cleanArticleBody(article).split(/\n{2,}/).map(p => p.trim()).filter(Boolean);
  if (!title || !paragraphs.length || !article.images?.[0]) throw Error('Incomplete article or missing cover');
  const blocks = [
    { type: 'photo', photo: { type: 'photo', media: 'attach://cover' } },
    { type: 'heading', size: 2, text: title },
    ...paragraphs.map(text => ({ type: 'paragraph', text })),
    { type: 'footer', text: { type: 'url', text: cta, url: 'https://t.me/kontrastyepox' } },
  ];
  const length = [title, ...paragraphs, cta].reduce((sum, s) => sum + Array.from(s).length, 0);
  if (length > 32768 || blocks.length > 500) {
    throw Error('Article exceeds Telegram rich message limits, stopped without splitting or truncating.');
  }
  return { blocks, skip_entity_detection: true };
}

export async function buildForm(article) {
  const rich = buildRichMessage(article);
  // Only load an asset from the mirror. Never attach an arbitrary file from the runner.
  const match = article.images[0].match(/^https:\/\/raw\.githubusercontent\.com\/kislotniii\/kislotniii\/main\/assets\/([a-f0-9]{24}\.(jpg|png|webp|gif))$/);
  if (!match) throw Error('The article cover was not mirrored. Retry on the next run.');
  const bytes = await fs.readFile(new URL('../assets/' + match[1], import.meta.url));
  if (bytes.length < 1000 || bytes.length > 10 * 1024 * 1024) throw Error('Invalid Telegram cover size');
  const form = new FormData();
  form.set('chat_id', channel);
  form.set('rich_message', JSON.stringify(rich));
  const mime = match[2] === 'jpg' ? 'jpeg' : match[2];
  form.set('cover', new Blob([bytes], { type: 'image/' + mime }), match[1]);
  return form;
}

async function send(form) {
  const token = process.env.TELEGRAM_BOT_TOKEN;
  const res = await fetch('https://api.telegram.org/bot' + token + '/sendRichMessage', {
    method: 'POST', body: form, redirect: 'error', signal: AbortSignal.timeout(90000)
  }).catch(() => { throw Error('Telegram delivery status unknown. Check the channel before any retry.'); });
  const data = await res.json().catch(() => ({}));
  if (!res.ok || !data.ok || !Number.isSafeInteger(data.result?.message_id) || data.result.message_id < 1) {
    const error = new Error('Telegram sendRichMessage failed, HTTP ' + res.status + ': ' +
      String(data.description || 'unconfirmed response').replaceAll(token, '[redacted]').slice(0, 180));
    error.rejected = data.ok === false && res.status >= 400 && res.status < 500;
    throw error;
  }
  return data.result;
}

async function persist(state, message) {
  await fs.writeFile(statePath, JSON.stringify(state, null, 2)+'\n');
  for (const args of [['add', 'telegram-state.json'], ['commit', '-m', message], ['push', 'origin', 'HEAD:main']]) {
    execFileSync('git', args, { stdio: 'inherit' });
  }
}

export async function deliver(article, source, state, save = persist, post = send) {
  if (!source.monitoringSince) throw Error('Dzen baseline not initialized');
  if (state.inFlight) throw Error('Unconfirmed Telegram delivery. Check channel before retrying ' + state.inFlight);
  if (delivered(article?.link, source, state)) {
    console.log('Telegram skipped an existing or already sent article.');
    return;
  }
  if (source.items[0]?.url !== article.link || !source.seen.includes(article.link)) throw Error('RSS does not match Dzen queue');
  if (!process.env.TELEGRAM_BOT_TOKEN) throw Error('Missing TELEGRAM_BOT_TOKEN');
  const form = await buildForm(article);
  // The Bot API has no idempotency key. Record intent first and fail closed on a lost response.
  await save({ ...state, inFlight: article.link }, 'Reserve new Telegram article before sending');
  let message;
  try {
    message = await post(form);
  } catch (error) {
    if (error.rejected) await save(state, 'Release article rejected by Telegram for retry');
    throw error;
  }
  const sent = { ...state.sent, [article.link]: message.message_id };
  await save({ lastPublishedUrl: article.link, sent }, 'Record Telegram channel message ID');
  console.log('Telegram published https://t.me/kontrastyepox/' + message.message_id);
  if (!message.rich_message?.blocks?.some(b => b.type === 'photo')) {
    console.warn('::warning::Telegram response did not confirm a cover. No duplicate will be sent.');
  }
}

async function main() {
  const xml = await fs.readFile(new URL('../feed.xml', import.meta.url), 'utf8');
  const source = JSON.parse(await fs.readFile(new URL('../state.json', import.meta.url), 'utf8'));
  const state = JSON.parse(await fs.readFile(statePath, 'utf8'));
  await deliver(parseFeed(xml), source, state);
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  main().catch(error => { console.error(error.message); process.exitCode = 1; });
}

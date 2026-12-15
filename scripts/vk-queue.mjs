import fs from 'node:fs/promises';
import { execFileSync } from 'node:child_process';
import { pathToFileURL } from 'node:url';
import { parseFeed, cleanArticleBody, publishArticle, nextState, checkWallCover } from './publish-vk.mjs';

const git = (...args) => execFileSync('git', args, { encoding: 'utf8', maxBuffer: 8 * 1024 * 1024 }).trim();
const sha = /^[a-f0-9]{40}$/;

async function requireUploadAccess() {
  const check = JSON.parse(await fs.readFile('vk-check.json', 'utf8'));
  if (check.groupId !== '240532552' || !check.groupReadable || !check.userWallPhoto) {
    throw Error('Нет доступа к группе или загрузке фото на стену. Проверьте ключи в Verify VK Only.');
  }
}

// feed.xml contains one article. Read successive snapshots so a delayed run
// or an unavailable VK server cannot silently drop an article from the queue.
export function* snapshots(cursor) {
  if (!sha.test(cursor)) throw Error('Invalid VK feed cursor');
  git('merge-base', '--is-ancestor', cursor, 'HEAD');
  for (const id of git('rev-list', '--reverse', cursor + '..HEAD', '--', 'feed.xml').split('\n')) {
    if (sha.test(id)) yield { id, article: parseFeed(git('show', id + ':feed.xml')) };
  }
}

export async function processNext(state, entries, post = publishArticle, check = checkWallCover) {
  if (!state.feedCursor || state.reviewPostId) return state;
  for (const { id, article } of entries) {
    if (!article?.link?.match(/^https:\/\/dzen\.ru\/a\/[\w-]+$/)) throw Error('Invalid Dzen feed item');
    if ([state.lastPublishedUrl, state.initialUrl, ...(state.skipUrls || [])].includes(article.link)) {
      state = { ...state, feedCursor: id };
      continue;
    }
    if (!article.title.trim() || !cleanArticleBody(article)) throw Error('Incomplete article');
    if (!/^https:\/\/raw\.githubusercontent\.com\/kislotniii\/kislotniii\/main\/assets\/[a-f0-9]{24}\.(jpg|png|webp|gif)$/.test(article.images[0])) {
      throw Error('Missing mirrored cover');
    }
    const ids = await post(article);
    const updated = { ...nextState(state, article.link, ids), feedCursor: id };
    const status = await check(ids[0]).catch(() => 'unknown');
    console.log('https://vk.ru/wall-240532552_' + ids[0] + ' (' + status + ')');
    if (status !== 'attached') updated.reviewPostId = ids[0];
    return updated;
  }
  return state;
}

async function main() {
  const mode = process.argv[2];
  const state = JSON.parse(await fs.readFile('vk-state.json', 'utf8'));
  let result;
  if (mode === 'enable') {
    await requireUploadAccess();
    if (state.feedCursor) throw Error('Already enabled. Existing queue preserved.');
    const feedCursor = git('log', '-1', '--format=%H', '--', 'feed.xml');
    const initialUrl = parseFeed(await fs.readFile('feed.xml', 'utf8'))?.link;
    if (!initialUrl || !sha.test(feedCursor)) throw Error('No baseline');
    result = { ...state, feedCursor, initialUrl };
    console.log('Включено для будущих статей. Текущая статья пропущена.');
  } else if (mode === 'disable') {
    result = { ...state };
    delete result.feedCursor;
    delete result.initialUrl;
  } else if (mode === 'resume') {
    await requireUploadAccess();
    if (!state.reviewPostId || !state.feedCursor) throw Error('No pending cover check');
    result = { ...state };
    delete result.reviewPostId;
  } else if (mode === 'run') {
    if (!state.feedCursor) return;
    if (state.reviewPostId) throw Error('Check VK post ' + state.reviewPostId + ' before resuming');
    result = await processNext(state, snapshots(state.feedCursor));
  } else throw Error('Invalid mode');
  if (result !== state) await fs.writeFile('vk-state.json', JSON.stringify(result, null, 2) + '\n');
  if (result.reviewPostId && mode === 'run') console.warn('::warning::Проверьте обложку в ВК. Публикации приостановлены.');
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  main().catch(error => { console.error(error.message); process.exitCode = 1; });
}

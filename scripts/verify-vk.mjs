import fs from 'node:fs/promises';

const group = process.env.VK_ACCESS_TOKEN;
const user = process.env.VK_USER_ACCESS_TOKEN;
const group_id = '240532552';
const errors = [];

// These calls only request metadata. No files, posts or messages are sent.
async function check(method, token, label, validate) {
  if (!token) return false;
  try {
    const response = await fetch('https://api.vk.com/method/' + method, {
      method: 'POST', redirect: 'error', signal: AbortSignal.timeout(15000),
      body: new URLSearchParams({ group_id, access_token: token, v: '5.199' }),
    });
    const data = await response.json();
    if (response.ok && validate(data.response)) return true;
    // Never log the full response, request parameters or temporary upload URLs.
    errors.push(label + ': HTTP ' + response.status + ', VK ' + (Number(data.error?.error_code) || 'invalid response'));
  } catch {
    errors.push(label + ': network or response error');
  }
  return false;
}

const server = result => Boolean(result?.upload_url);
if (!group) errors.push('VK_ACCESS_TOKEN is missing');
const groupReadable = await check('groups.getById', group, 'group', data =>
  (data?.groups || data || []).some(item => String(item.id) === group_id));
const groupWallPhoto = await check('photos.getWallUploadServer', group, 'group photo', server);
const groupWallDocument = await check('docs.getWallUploadServer', group, 'group document', server);
if (!user) errors.push('VK_USER_ACCESS_TOKEN is missing');
const userWallPhoto = await check('photos.getWallUploadServer', user, 'user photo', server);
const result = {
  checkedAt: new Date().toISOString(), groupId: group_id, tokenConfigured: Boolean(group),
  userTokenConfigured: Boolean(user), groupReadable, groupWallPhoto, groupWallDocument,
  userWallPhoto, wallPhotoUploadAvailable: groupWallPhoto || userWallPhoto, errors,
};
await fs.writeFile(new URL('../vk-check.json', import.meta.url), JSON.stringify(result, null, 2) + '\n');
console.log(JSON.stringify(result));

import { setTimeout as delay } from 'node:timers/promises';

const API = 'https://api.postmypost.io/v4.1';

export async function createPostmypostDraft({ token, projectId, accountId, content, coverUrl }) {
  if (!token || !Number.isSafeInteger(projectId) || projectId <= 0 ||
      !Number.isSafeInteger(accountId) || accountId <= 0) {
    throw new Error('Postmypost API token, project ID and account ID are required.');
  }
  if (!content?.trim() || new URL(coverUrl).protocol !== 'https:') {
    throw new Error('A draft requires text and one HTTPS cover URL.');
  }

  async function request(endpoint, body) {
    const response = await fetch(API + endpoint, {
      method: body ? 'POST' : 'GET',
      headers: {
        'authorization': `Bearer ${token}`,
        'accept': 'application/json',
        ...(body && { 'content-type': 'application/json' }),
      },
      body: body ? JSON.stringify(body) : undefined,
      redirect: 'error',
      signal: AbortSignal.timeout(15000),
    });
    if (!response.ok) {
      throw new Error(`Postmypost ${endpoint.split('?')[0]} returned HTTP ${response.status}.`);
    }
    return response.json();
  }

  const accounts = await request(`/accounts?project_id=${projectId}&per_page=50`);
  const account = accounts.data?.find(({ id }) => id === accountId);
  if (String(account?.external_id).replace(/^-/, '') !== '240532552') {
    throw new Error('The configured Postmypost account does not match VK community 240532552.');
  }

  const upload = await request('/upload/init', { project_id: projectId, url: coverUrl });
  if (!Number.isSafeInteger(upload.id) || upload.id <= 0) {
    throw new Error('Postmypost did not return an upload ID.');
  }

  let fileId;
  for (let attempt = 0; attempt < 8; attempt++) {
    if (attempt > 0) await delay(7000);
    const uploadStatus = await request(`/upload/status?id=${upload.id}`);
    if (uploadStatus.status === 2) throw new Error('Postmypost could not process the cover.');
    if (uploadStatus.status === 1) {
      fileId = uploadStatus.file_id;
      break;
    }
  }
  if (!Number.isSafeInteger(fileId) || fileId <= 0) {
    throw new Error('Postmypost did not confirm the cover upload.');
  }

  const draft = await request('/publications', {
    project_id: projectId,
    account_ids: [accountId],
    post_at: new Date().toISOString(),
    publication_status: 4,
    details: [{ account_id: accountId, publication_type: 1, content, file_ids: [fileId] }],
  });
  if (!Number.isSafeInteger(draft.id) || draft.id <= 0) {
    throw new Error('Postmypost did not return a draft ID.');
  }

  const saved = await request(`/publications/${draft.id}`);
  const detail = saved.details?.find(({ account_id }) => account_id === accountId);
  if (saved.publication_status !== 4 || saved.account_ids?.length !== 1 ||
      saved.account_ids[0] !== accountId || detail?.publication_type !== 1 ||
      detail.content !== content || detail.files?.length !== 1 || detail.files[0].id !== fileId) {
    throw new Error(`Postmypost draft ${draft.id} did not confirm the intended account, text and cover.`);
  }
  return draft.id;
}

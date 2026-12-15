import fs from 'node:fs/promises';
import { execFileSync } from 'node:child_process';
import { pathToFileURL } from 'node:url';
import { parseFeed } from './publish-vk.mjs';
import { prepare } from './max-format.mjs';
import { connect, seal, upload, post } from './max-api.mjs';

export async function save(state) {
  await fs.writeFile('max-state.json', JSON.stringify(state,null,2)+'\n');
  for (const args of [['add','max-state.json'],['commit','-m','Persist MAX delivery state [skip ci]'],['push','origin','HEAD:main']]) {
    execFileSync('git',args,{stdio:'inherit'});
  }
}

export async function publish(state, id, article, persist=save, send=post, make=prepare, load=upload) {
  if (state.inFlight) throw Error('Unconfirmed MAX delivery. Inspect the channel before retrying.');
  if (!state.queue.length || state.queue[0].url!==article.link || state.done.includes(article.link)) throw Error('Unexpected MAX queue head');
  const {text,files}=await make(article);
  const attachments=await load(files);
  await persist({...state,inFlight:article.link});
  let receipt;
  try {
    receipt=await send(id,text,attachments);
  } catch(error) {
    // A network timeout may follow a successful post. Never blindly post it again.
    if (error.rejected || error.processing) await persist(state);
    throw error;
  }
  await persist({...state,queue:state.queue.slice(1),done:[...state.done,article.link]});
  if (!receipt.complete) throw Error('MAX accepted this article but did not confirm all its contents. Check the channel. Do not resend.');
  console.log('MAX confirmed one post with '+files.length+' image(s)');
}

export function enqueue(state,url,ref) {
  if (!url || state.done.includes(url) || state.queue.some(item=>item.url===url)) return state;
  return {...state,queue:[...state.queue,{url,ref}]};
}

async function main() {
  if (!process.env.MAX_BOT_TOKEN) return console.log('MAX not connected. No messages sent.');
  const state=await fs.readFile('max-state.json','utf8').then(JSON.parse).catch(e=>{
    if(e.code==='ENOENT') return {};
    throw e;
  });
  const id=await connect(state);
  console.log('MAX channel and posting permission verified.');
  const article=parseFeed(await fs.readFile('feed.xml','utf8'));
  const source=JSON.parse(await fs.readFile('state.json','utf8'));
  if(!state.binding) {
    // Skip everything already on Dzen at activation, including pending Telegram articles.
    await save({binding:seal(id),done:[...new Set([...source.seen,article?.link].filter(Boolean))],queue:[]});
    console.log('MAX initialized. Existing articles excluded.');
    return;
  }
  if (process.env.MAX_CHECK_ONLY==='true') return;
  const ref=execFileSync('git',['rev-parse','HEAD'],{encoding:'utf8'}).trim();
  if (article?.link && article.link!==source.items[0]?.url) throw Error('Dzen feed mismatch');
  const next=enqueue(state,article?.link,ref);
  if (next!==state) await save(next);
  if (!next.queue.length) return console.log('No new MAX articles.');
  const first=next.queue[0];
  let target=article;
  if (first.url!==article?.link) {
    if(!/^[a-f0-9]{40}$/.test(first.ref)) throw Error('Invalid RSS revision');
    const older=await fetch('https://raw.githubusercontent.com/kislotniii/kislotniii/'+first.ref+'/feed.xml',{signal:AbortSignal.timeout(20000)});
    if(!older.ok) throw Error('Could not read queued Dzen article');
    target=parseFeed(await older.text());
  }
  await publish(next,id,target);
}

if (process.argv[1] && import.meta.url===pathToFileURL(process.argv[1]).href) {
  main().catch(error=>{console.error(error.message);process.exitCode=1;});
}

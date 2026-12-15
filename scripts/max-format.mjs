import fs from 'node:fs/promises';
import { cleanArticleBody } from './publish-vk.mjs';

export function formatMax(article) {
  const title = article.title.trim();
  const body = cleanArticleBody(article);
  if (!title || !body || !article.images?.length) throw Error('Missing title, article or cover');
  const full = title + '\n\n' + body;
  if (full.length <= 4000) return { text: full, pages: [] };
  const paragraphs = body.split(/\n\n+/);
  const lead = paragraphs[0].length < 720 && paragraphs.length > 1 ? paragraphs.shift() : '';
  const text = [title, lead, 'Вся статья на карточках. Листайте фотографии →'].filter(Boolean).join('\n\n');
  if (text.length > 4000) throw Error('MAX title is too long');
  return { text, pages: paragraphs };
}

export async function prepare(article) {
  const { text, pages } = formatMax(article);
  const name = article.images[0].match(/^https:\/\/raw\.githubusercontent\.com\/kislotniii\/kislotniii\/main\/assets\/([a-f0-9]{24}\.(?:jpg|png|gif))$/)?.[1];
  if (!name) throw Error('No compatible local cover in the Dzen mirror');
  const cover = await fs.readFile(new URL('../assets/' + name, import.meta.url));
  if (cover.length < 1000 || cover.length > 50 * 1024 * 1024) throw Error('Invalid MAX cover');
  const files = [{ name, bytes:cover }];
  if (pages.length) files.push(...await renderPages(pages));
  return { text, files };
}

// Measure Cyrillic text in the same browser and fonts used to draw the cards.
export async function renderPages(paragraphs) {
  const { default: puppeteer } = await import('puppeteer-core');
  const browser = await puppeteer.launch({
    executablePath:process.env.CHROME_BIN || '/usr/bin/google-chrome',
    headless:true, args:['--no-sandbox','--disable-dev-shm-usage']
  });
  try {
    const page = await browser.newPage();
    await page.setViewport({width:1080,height:1620});
    await page.setContent('<style>body{margin:0}</style><canvas width="1080" height="1620"></canvas>');
    const count = await page.evaluate(paragraphs => {
      const ctx = document.querySelector('canvas').getContext('2d');
      const serif = '"Liberation Serif", "Times New Roman", serif';
      function layout(size) {
        ctx.font = size+'px '+serif;
        const lines = [];
        for (const [index,p] of paragraphs.entries()) {
          let line = '';
          for (const word of p.split(/\s+/)) {
            if (ctx.measureText(word).width > 932) return null;
            const joined = line ? line+' '+word : word;
            if (ctx.measureText(joined).width > 932) {
              lines.push({line,index}); line = word;
            } else line = joined;
          }
          if (line) lines.push({line,index});
        }
        const height = Math.round(size*1.28), gap = Math.round(size*.48);
        function pack(max) {
          const cards = [[]];
          let top = 0;
          for (let i=0;i<lines.length;i++) {
            const {line,index} = lines[i];
            const space = i && lines[i-1].index !== index ? gap : 0;
            const orphan = space && lines[i+1]?.index === index && top+space+2*height>max;
            if (top+space+height>max || orphan) {cards.push([]);top=0;}
            else top+=space;
            cards.at(-1).push({text:line,y:top});
            top+=height;
          }
          return cards;
        }
        let cards = pack(1340);
        if (cards.length>11) return null;
        for(let h=1320;h>=1040;h-=20) {
          const balanced=pack(h);
          if(balanced.length>cards.length) break;
          cards=balanced;
        }
        return {cards,size};
      }
      for(let size=51;size>=36;size--) {
        const data=layout(size);
        if (!data) continue;
        const {cards}=data;
        const reconstructed=cards.flat().map(line=>line.text).join(' ');
        if(reconstructed!==paragraphs.join(' ').trim().replace(/\s+/g,' ')) throw Error('Text mismatch');
        window.draw = i => {
          ctx.fillStyle='#faf6ed';ctx.fillRect(0,0,1080,1620);
          ctx.textAlign='left';ctx.fillStyle='#833b30';
          ctx.font='bold 29px "Liberation Sans", sans-serif';
          ctx.fillText('К О Н Т Р А С Т Ы   Э П О Х',74,79);
          ctx.textAlign='right';ctx.fillText((i+1)+'  /  '+cards.length,1006,79);
          ctx.fillStyle='#c4ac91';ctx.fillRect(74,112,932,2);ctx.fillRect(74,1514,932,2);
          ctx.fillStyle='#272520';ctx.textAlign='left';ctx.font=size+'px '+serif;
          for(const row of cards[i]) ctx.fillText(row.text,74,155+size+row.y);
          ctx.fillStyle='#833b30';ctx.font='italic 33px '+serif;
          ctx.fillText('История и культура',74,1576);
          ctx.textAlign='right';ctx.fillText(i+1===cards.length?'Конец':'Далее  →',1006,1576);
        };
        return cards.length;
      }
      throw Error('Article cannot fit in eleven legible MAX cards');
    }, paragraphs);
    const cards = [];
    for(let i=0;i<count;i++) {
      await page.evaluate(i=>window.draw(i), i);
      cards.push({name:'page-'+(i+1)+'.png',bytes:await page.screenshot({type:'png'})});
    }
    return cards;
  } finally { await browser.close(); }
}

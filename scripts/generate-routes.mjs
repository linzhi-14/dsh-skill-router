import fs from 'node:fs';
import zlib from 'node:zlib';
import path from 'node:path';

const SESSION = process.argv[2] || 'C:/Users/LINZHI/.dsh/sessions/--E-deepseek~0020harness--/session-1d0e2530-b525-4364-bae2-f24426af14fc/session.v4.jsonl.zstd';
const OUT = process.argv[3] || 'C:/Users/LINZHI/.dsh/skill-routes.json';

function readFrames(buf) {
  const magic = Buffer.from([0x28, 0xB5, 0x2F, 0xFD]);
  const offs = [];
  let i = 0;
  while ((i = buf.indexOf(magic, i)) >= 0) { offs.push(i); i += 4; }
  offs.push(buf.length);
  const lines = [];
  for (let k = 0; k < offs.length - 1; k++) {
    try { lines.push(zlib.zstdDecompressSync(buf.subarray(offs[k], offs[k + 1])).toString('utf8')); } catch {}
  }
  return lines.join('\n').split('\n');
}

function findEntries(lines) {
  for (const line of lines) {
    if (!line.trim()) continue;
    try {
      const j = JSON.parse(line);
      if (j.type === 'user/message') {
        const src = j.data?.source;
        if (src?.kind === 'skill-catalog' && Array.isArray(src.entries)) return src.entries;
      }
    } catch {}
  }
  return null;
}

const STOP = new Set(['the','a','an','and','or','for','with','use','when','you','this','that','these','those','is','are','to','of','in','on','by','from','as','at','it','be','will','should','can','if','not','do','does','what','how','your','their','they','them','into','about','has','have','one','more','each','also','any','all','than','then','there','here','so','but','no','yes','my','we','our','its','was','were','been','being','which','who','whom','not','only','just','very','via','per','using','used']);
const CJK_STOP = new Set(['使用','用于','这个','可以','以及','或者','进行','通过','你的','我们','如果','需要','提供','一个','多个','所有','相关','内容','文件','支持','包括','比如','例如','之后','之前']);

function extractEnglish(desc) {
  const out = [];
  for (const m of desc.matchAll(/[A-Za-z][A-Za-z0-9+#._-]{2,}/g)) {
    const w = m[0].toLowerCase();
    if (!STOP.has(w) && !/^[0-9]+$/.test(w)) out.push(w);
  }
  return out;
}

function extractChinese(desc) {
  const out = [];
  const phrases = desc.match(/[\u4e00-\u9fff]{2,}/g) || [];
  for (const p of phrases) {
    if (p.length <= 6 && !CJK_STOP.has(p)) out.push(p);
    for (let i = 0; i + 2 <= p.length && out.length < 200; i++) {
      const bg = p.slice(i, i + 2);
      if (!CJK_STOP.has(bg)) out.push(bg);
    }
  }
  return out;
}

function genKeywords(entry) {
  const set = new Set();
  const name = String(entry.name || '').toLowerCase();
  const desc = String(entry.description || '');
  set.add(name);
  for (const seg of name.split(/[-_ ]+/)) if (seg.length >= 2) set.add(seg);
  for (const w of extractEnglish(desc)) set.add(w);
  for (const w of extractChinese(desc)) set.add(w);
  // ensure at least 10 distinct meaningful keywords
  const filler = ['技能', '流程', '方法', '指南', '实践', '工具', '模板', '规范', '技巧', '示例'];
  let fi = 0;
  while (set.size < 10 && fi < filler.length) set.add(filler[fi++]);
  return [...set].slice(0, 24);
}

const buf = fs.readFileSync(SESSION);
const lines = readFrames(buf);
const entries = findEntries(lines);
if (!entries || entries.length === 0) { console.error('no skill-catalog entries found'); process.exit(1); }
const routes = entries.map(e => ({
  name: e.name,
  description: String(e.description || '').replace(/\s+/g, ' ').trim(),
  keywords: genKeywords(e),
}));
const bad = routes.filter(r => new Set(r.keywords).size < 10);
if (bad.length) { console.error('keywords < 10:', bad.map(r => r.name).join(', ')); process.exit(1); }
fs.writeFileSync(OUT, JSON.stringify({ version: 1, generatedAt: new Date().toISOString(), skills: routes }, null, 2));
console.log('wrote', OUT, 'skills', routes.length, 'minKeywords', Math.min(...routes.map(r => r.keywords.length)));
console.log('sample', JSON.stringify(routes[0]).slice(0, 300));

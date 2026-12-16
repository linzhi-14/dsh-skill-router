import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';

const STOP = new Set(['the','a','an','and','or','for','with','use','when','you','this','that','these','those','is','are','to','of','in','on','by','from','as','at','it','be','will','should','can','if','not','do','does','what','how','your','their','they','them','into','about','has','have','one','more','each','also','any','all','than','then','there','here','so','but','no','yes','my','we','our','its','was','were','been','being','which','who','whom','only','just','very','via','per','using','used','skill','skills','task','tasks','tool','tools','workflow','workflows']);
const CJK_STOP = new Set(['使用','用于','这个','可以','以及','或者','进行','通过','你的','我们','如果','需要','提供','一个','多个','所有','相关','内容','文件','支持','包括','比如','例如','之后','之前','技能','流程','方法','指南','实践','工具','模板','规范','技巧','示例']);

/** 读取 JSON 文件；失败时返回 fallback。 */
function readJson(file, fallback) {
  try { return JSON.parse(fs.readFileSync(file, 'utf8')); } catch { return fallback; }
}

/** 先写临时文件再重命名覆盖，降低并发读写导致 JSON 损坏的风险。 */
function writeJsonAtomic(file, data) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const tmp = file + '.tmp-' + process.pid + '-' + Date.now();
  fs.writeFileSync(tmp, JSON.stringify(data, null, 2) + '\n', 'utf8');
  fs.renameSync(tmp, file);
}

/** 若 skill-routes.json 不存在则创建空骨架 { version, updatedAt, skills: [] }。 */
export function ensureSkillRoutes(routesPath) {
  if (fs.existsSync(routesPath)) return;
  writeJsonAtomic(routesPath, { version: 1, updatedAt: new Date().toISOString(), skills: [] });
}

/** 读取 routes 文档并统一为对象格式；文件损坏或结构非法时返回 null。 */
export function loadSkillRoutesDoc(routesPath) {
  if (!fs.existsSync(routesPath)) ensureSkillRoutes(routesPath);
  try {
    const doc = JSON.parse(fs.readFileSync(routesPath, 'utf8'));
    if (Array.isArray(doc)) return { version: 1, skills: doc };
    if (doc && Array.isArray(doc.skills)) return doc;
    return null;
  } catch {
    return null;
  }
}

/** 从技能名称与描述中提取本地兜底关键词（无需模型即可立即用于兜底路由）。 */
export function fallbackKeywords(name, description) {
  const out = [];
  /** 把规范化后的关键词去重加入结果数组。 */
  const add = (v) => {
    const k = String(v || '').trim().toLowerCase();
    if (k.length >= 2 && k.length <= 40 && !out.includes(k)) out.push(k);
  };
  const rawName = String(name || '').toLowerCase();
  add(rawName);
  for (const seg of rawName.split(/[^a-z0-9\u4e00-\u9fff]+/)) add(seg);
  const text = String(description || '');
  for (const m of text.matchAll(/[A-Za-z][A-Za-z0-9+#._-]{1,}/g)) {
    const w = m[0].toLowerCase().replace(/^[-_]+|[-_]+$/g, '');
    if (!STOP.has(w) && !/^[0-9]+$/.test(w)) add(w);
  }
  for (const p of text.match(/[\u4e00-\u9fff]{2,}/g) || []) {
    if (p.length <= 6 && !CJK_STOP.has(p)) add(p);
    for (let i = 0; i + 2 <= p.length && out.length < 32; i++) {
      const bg = p.slice(i, i + 2);
      if (!CJK_STOP.has(bg)) add(bg);
    }
  }
  return out.slice(0, 32);
}

/** 合并模型生成词与兜底词，按忽略大小写去重并限制数量。 */
function mergeKeywords(generated, fallback) {
  const out = [];
  /** 把规范化后的关键词去重加入结果数组。 */
  const add = (v) => {
    const k = String(v || '').trim();
    if (k.length < 2 || k.length > 60) return;
    if (!out.some(x => x.toLowerCase() === k.toLowerCase())) out.push(k);
  };
  for (const k of generated || []) add(k);
  for (const k of fallback || []) add(k);
  return out.slice(0, 32);
}

/** 调用流式 LLM 收集关键词生成结果文本；超时中止，finish 为 error/aborted 时抛错。 */
async function streamText(llm, opts, timeoutMs) {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(new Error('keyword timeout')), timeoutMs);
  try {
    let text = '';
    for await (const chunk of llm.stream({ ...opts, signal: controller.signal })) {
      if (!chunk) continue;
      if (chunk.type === 'text-delta') text += chunk.text || '';
      const kind = chunk.type === 'finish' ? chunk.reason?.kind : null;
      if (kind === 'error' || kind === 'aborted') throw new Error('keyword llm finish ' + kind);
    }
    return text;
  } finally {
    clearTimeout(timer);
  }
}

/** 解析关键词模型输出的 JSON 对象/数组，返回 { description, keywords } 或 null。 */
function parseKeywordJson(text) {
  if (!text) return null;
  let raw = null;
  const m = String(text).match(/\{[\s\S]*\}/);
  if (m) { try { raw = JSON.parse(m[0]); } catch {} }
  if (!raw) {
    const a = String(text).match(/\[[\s\S]*?\]/);
    if (a) { try { const arr = JSON.parse(a[0]); if (Array.isArray(arr)) raw = { keywords: arr }; } catch {} }
  }
  if (!raw || typeof raw !== 'object') return null;
  const keywords = Array.isArray(raw.keywords) ? raw.keywords.filter(x => typeof x === 'string').map(x => x.trim()).filter(Boolean) : [];
  return { description: typeof raw.description === 'string' ? raw.description.trim() : '', keywords };
}

const SYSTEM = '你是技能关键词生成器。根据技能名称和描述，生成用于判断用户任务是否与该技能相关的关键词。要求：只输出 JSON 对象，格式为 {"description":"一句简短中文描述","keywords":["关键词1","关键词2"]}；keywords 10-18 个，中英文关键术语混合，避免过于宽泛的词（如技能、工具、任务、流程）；不要解释，不要 markdown 代码块。';

/**
 * 创建技能关键词同步器：确保 routes 文件存在，为新出现的技能（或描述变化）
 * 立即写入兜底词，再后台调用模型生成关键词并原子写回；手写条目不会被覆盖。
 */
export function createSkillKeywordSyncer(ctx, cfg, routesPath) {
  const pending = new Set();
  const failedUntil = new Map();
  ensureSkillRoutes(routesPath);

  /** 把单个技能的关键词生成加入后台队列；同一技能去重，失败后 5 分钟内不重试。 */
  function schedule(item) {
    if (!cfg.autoGenerateKeywords) return;
    if (pending.has(item.name)) return;
    const until = failedUntil.get(item.name);
    if (until && Date.now() < until) return;
    pending.add(item.name);
    Promise.resolve().then(async () => {
      try {
        const prompt = '技能名称：' + item.name + '\n技能描述：\n' + String(item.description || '').slice(0, 2000);
        const out = await streamText(ctx.llm, {
          provider: cfg.provider,
          model: cfg.model,
          system: SYSTEM,
          messages: [{ role: 'user', content: [{ type: 'text', text: prompt }] }],
          maxTokens: 300,
          temperature: 0.2,
        }, cfg.keywordTimeoutMs || cfg.routerTimeoutMs);
        const parsed = parseKeywordJson(out);
        if (!parsed || parsed.keywords.length === 0) throw new Error('invalid keyword JSON');
        const keywords = mergeKeywords(parsed.keywords, fallbackKeywords(item.name, item.description));
        const doc = loadSkillRoutesDoc(routesPath);
        if (!doc) return;
        const list = Array.isArray(doc.skills) ? doc.skills : (doc.skills = []);
        const idx = list.findIndex(r => r && r.name === item.name);
        const generated = {
          name: item.name,
          description: parsed.description || (idx >= 0 ? list[idx].description : '') || String(item.description || ''),
          keywords,
          source: 'auto',
          metaHash: item.hash,
          generatedAt: new Date().toISOString(),
        };
        if (idx >= 0) {
          const cur = list[idx];
          if (cur.source !== 'auto' && cur.source !== 'heuristic') return;
          list[idx] = { ...cur, ...generated };
        } else {
          list.push(generated);
        }
        writeJsonAtomic(routesPath, { ...doc, version: doc.version || 1, updatedAt: new Date().toISOString(), skills: list });
        ctx.logger?.info?.('dsh-skill-router: auto-generated keywords for ' + item.name + ' (' + keywords.length + ')');
      } catch (err) {
        failedUntil.set(item.name, Date.now() + 5 * 60 * 1000);
        ctx.logger?.warn?.('dsh-skill-router: keyword generation failed for ' + item.name + ': ' + (err && err.message || err));
      } finally {
        pending.delete(item.name);
      }
    });
  }

  /** 同步当前技能列表：补齐缺失/变化的 routes，必要时触发后台关键词生成。 */
  function sync(skills) {
    try {
      ensureSkillRoutes(routesPath);
      const doc = loadSkillRoutesDoc(routesPath);
      if (!doc) return;
      const list = Array.isArray(doc.skills) ? doc.skills : (doc.skills = []);
      const byName = new Map(list.filter(r => r && typeof r.name === 'string').map(r => [r.name, r]));
      let dirty = false;
      const work = [];
      for (const s of skills || []) {
        const name = String(s && s.name || '');
        if (!name) continue;
        const description = String(s.description || '').replace(/\s+/g, ' ').trim();
        const hash = crypto.createHash('sha1').update(name + '\n' + description).digest('hex').slice(0, 12);
        const existing = byName.get(name);
        if (existing && existing.source !== 'auto' && existing.source !== 'heuristic') continue;
        if (!existing) {
          const entry = { name, description, keywords: fallbackKeywords(name, description), source: 'heuristic', metaHash: hash };
          list.push(entry); byName.set(name, entry); dirty = true;
        }
        if (!existing || existing.source !== 'auto' || existing.metaHash !== hash) {
          if (existing && existing.source === 'heuristic' && existing.metaHash !== hash) {
            existing.description = description;
            existing.keywords = fallbackKeywords(name, description);
            existing.metaHash = hash;
            dirty = true;
          }
          work.push({ name, description, hash });
        }
      }
      if (dirty) writeJsonAtomic(routesPath, { ...doc, version: doc.version || 1, updatedAt: new Date().toISOString(), skills: list });
      for (const item of work) schedule(item);
    } catch (err) {
      ctx.logger?.warn?.('dsh-skill-router: route sync failed: ' + (err && err.message || err));
    }
  }

  return { sync };
}

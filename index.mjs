/**
 * dsh-skill-router — 场景化技能路由插件（A 方案）
 *
 * 机制：
 *  - 在 agent 作用域内注册同名 `skill` 工具，遮蔽 core 的 skill 工具
 *    → core 的全量 <available_skills> 目录不再注入（dsh-tool-skill 的
 *      toolVisible 判定：ctx.tools.get('skill', agent) === 原定义）。
 *  - 自己实现 skill 加载：ctx.skills.get(name, {cwd, signal, scope: agent})，
 *    绕过 core tool 的 modelInvocable 检查（技能本身保持 modelInvocable）。
 *  - 每个会话只在第一条非问候用户消息调用一次 deepseek-flash 路由，从压缩目录中选最多 3 个技能；
 *    之后每条用户消息只注入一句主动搜索提醒，不调用路由模型；闲聊/问候直接跳过。
 *  - 兜底：LLM 失败时退回关键词匹配（skill-routes.json，每个技能 ≥10 关键词）；
 *    另提供 skill_search 工具做主动检索。
 *
 * 零外部依赖（node 内置 only）。
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import { ensureSkillRoutes, createSkillKeywordSyncer } from './lib/auto-routes.mjs';
import { streamWithFallback, takeFallbackNotice } from './lib/model.mjs';
import { registerModelRoutes } from './lib/model-http.mjs';

export const name = 'dsh-skill-router';
export const inject = ['tools', 'skills', 'workingDirectory', 'llm', 'webServer'];

const DEFAULT_CONFIG = {
  enabled: true,
  provider: 'deepseek-account',
  model: 'deepseek-flash',
  maxSkills: 3,
  routerTimeoutMs: 15000,
  autoGenerateKeywords: true,
  keywordTimeoutMs: 15000,
  routesPath: path.join(process.env.DSH_HOME || path.join(os.homedir(), '.dsh'), 'skill-routes.json'),
  maxCatalogDesc: 80,
};

const GREETING_RE = /^(你好|您好|嗨|哈喽|哈喽呀|在吗|在不在|嗯+|哦+|好的|好|谢谢|多谢|ok|okay|thanks|thank you|hi|hello|hey|早|早上好|晚上好|晚安)[啊呀呢吧哦喔~～!！。.,，?？\s]*$/i;

/** 判断消息是否为纯问候/短寒暄（用于跳过路由模型调用）。 */
export function isGreeting(text) {
  const t = String(text || '').trim();
  if (!t) return true;
  if (t.length > 24) return false;
  return GREETING_RE.test(t);
}

/** 压缩空白并截断到指定长度，用于技能描述的单行展示。 */
function oneLine(s, max) {
  const t = String(s || '').replace(/\s+/g, ' ').trim();
  return t.length > max ? t.slice(0, max) + '…' : t;
}

/** 读取 skill-routes.json，返回 Map<技能名, {description, keywords}>；不存在或损坏时返回空 Map。 */
export function loadRoutes(routesPath) {
  try {
    const raw = JSON.parse(fs.readFileSync(routesPath, 'utf8'));
    const arr = Array.isArray(raw) ? raw : raw.skills;
    if (!Array.isArray(arr)) return new Map();
    const map = new Map();
    for (const r of arr) {
      if (r && typeof r.name === 'string') {
        map.set(r.name, {
          description: String(r.description || ''),
          keywords: Array.isArray(r.keywords) ? r.keywords.map(String) : [],
          source: String(r.source || ''),
        });
      }
    }
    return map;
  } catch {
    return new Map();
  }
}

/** 把 skill 正文与其资源提示渲染成 <skill_content> 文本，供 skill 工具返回给模型。 */
function renderSkillContent(skill) {
  const base = skill.resourceBase;
  let resourceHint = [];
  if (base && base.kind === 'directory') resourceHint = ['- [skills:directory] ' + base.path];
  else if (base && base.kind === 'url') resourceHint = ['- [skills:url] ' + base.url];
  else if (base && base.kind === 'opaque') resourceHint = ['- ' + base.description];
  return [
    '<skill_content name="' + String(skill.name).replace(/&/g, '&amp;').replace(/"/g, '&quot;').replace(/</g, '&lt;').replace(/>/g, '&gt;') + '">',
    '<skill_resources>',
    ...resourceHint,
    '</skill_resources>',
    '',
    '<skill_instructions>',
    skill.content,
    '</skill_instructions>',
    '</skill_content>',
  ].join('\n');
}

/** 提取用户消息文本；兼容 source.kind 为 user、agent-message 或缺失的旧消息。 */
function extractTextFromUserMessages(messages) {
  const userMsgs = (messages || []).filter(m =>
    m && m.role === 'user' && (m.source?.kind === 'user' || m.source?.kind === 'agent-message' || m.source?.kind === undefined));
  return userMsgs.map(m => (m.content || []).map(b => (b && b.type === 'text' && typeof b.text === 'string') ? b.text : '').join('')).join('\n').trim();
}

/** 调用流式 LLM 收集文本；超时中止，finish 为 error/aborted 时抛错。 */
async function streamText(llm, opts, timeoutMs) {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(new Error('router timeout')), timeoutMs);
  try {
    let text = '';
    const stream = llm.stream({ ...opts, signal: controller.signal });
    for await (const chunk of stream) {
      if (!chunk) continue;
      if (chunk.type === 'text-delta') text += chunk.text || '';
      if (chunk.type === 'reasoning-delta') { /* ignore */ }
      if (chunk.type === 'finish') {
        const kind = chunk.reason?.kind;
        if (kind === 'error' || kind === 'aborted') {
          const msg = chunk.reason?.failure?.message || kind;
          throw new Error('router llm finish ' + kind + ': ' + msg);
        }
      }
    }
    return text;
  } finally {
    clearTimeout(timer);
  }
}

/**
 * 解析路由模型输出的技能名数组，只保留合法技能名并去重、限制数量；
 * 解析失败返回 null（由调用方降级到关键词匹配）。
 */
export function parseSkillNames(text, validNames, maxSkills) {
  if (!text) return [];
  let raw = null;
  const m = String(text).match(/\[[\s\S]*?\]/);
  if (m) { try { raw = JSON.parse(m[0]); } catch {} }
  if (!Array.isArray(raw)) {
    const m2 = String(text).match(/\{[\s\S]*?\}/);
    if (m2) {
      try {
        const obj = JSON.parse(m2[0]);
        if (Array.isArray(obj.skills)) raw = obj.skills;
      } catch {}
    }
  }
  if (!Array.isArray(raw)) return null;
  const out = [];
  for (const item of raw) {
    const n = typeof item === 'string' ? item : (item && typeof item.name === 'string' ? item.name : '');
    if (!n) continue;
    if (!validNames.has(n)) continue;
    if (!out.includes(n)) out.push(n);
    if (out.length >= maxSkills) break;
  }
  return out;
}

/** 关键词兜底路由：按 routes 关键词命中打分（技能名命中额外加分），返回得分最高的技能名。 */
export function keywordFallback(text, summaries, routes, maxSkills) {
  const lower = String(text || '').toLowerCase();
  if (!lower) return [];
  const scored = [];
  for (const s of summaries) {
    let score = 0;
    const route = routes.get(s.name);
    const kws = route ? route.keywords : [];
    for (const kw of kws) {
      const k = kw.toLowerCase();
      if (k.length >= 2 && lower.includes(k)) score += k.length >= 3 ? 2 : 1;
    }
    if (lower.includes(s.name.toLowerCase())) score += 5;
    if (score > 0) scored.push({ name: s.name, score });
  }
  scored.sort((a, b) => b.score - a.score);
  return scored.slice(0, maxSkills).map(x => x.name);
}

const MATCH_STOP_BG = new Set(['什么','怎么','这个','那个','一个','可以','我们','是否','以及','或者','进行','通过','需要','如果','因为','所以','但是','然后','已经','问题','回答','时候']);
const MATCH_STOP_EN = new Set(['your','that','this','with','from','when','when','have','been','will','would','should','could','about','which','there','their','them','they','what','does','into','more','most','some','such','than','then','also','only','very','just','like','using','used','make','makes','made','work','works','need','needs','want','wants','user','users','session','sessions','task','tasks','tool','tools','skill','skills','plan','plans','file','files','code','current','available','through','between','other','another','each','where','while','because','before','after','under','over','again','still','online','include','includes','result','results','evidence','answer','message','notice','parent','final','delivered','automatically','reasoning','output','transcript','relevant','completion','action','last','full','receive','does','did','not','are','was','were','has','had','for','and','the']);
/** 提取中文双字片段集合（过滤常见停用词），用于本地技能描述匹配。 */
function cjkBigrams(s) {
  const set = new Set();
  for (const p of String(s || '').match(/[\u4e00-\u9fff]{2,}/g) || []) {
    for (let i = 0; i + 2 <= p.length; i++) {
      const bg = p.slice(i, i + 2);
      if (!MATCH_STOP_BG.has(bg)) set.add(bg);
    }
  }
  return set;
}

/**
 * 本地预筛（不调用模型）：用技能名、描述的中文双字重叠和模型生成的关键词
 * （忽略启发式兜底关键词）匹配用户消息，返回最多 maxSkills 个候选技能名。
 */
export function matchSkillsLocally(text, summaries, routes, maxSkills) {
  const lower = String(text || '').toLowerCase();
  const textBigrams = cjkBigrams(lower);
  const textWords = new Set((lower.match(/[a-z][a-z0-9+#._-]{3,}/g) || []).map(w => w.replace(/[._-]+$/g, '')));
  const scored = [];
  for (const s of summaries) {
    let score = 0;
    if (s.name && lower.includes(String(s.name).toLowerCase())) score += 10;
    const route = routes.get(s.name);
    if (route && route.source === 'auto') {
      for (const kw of route.keywords || []) {
        const k = String(kw).toLowerCase();
        if (k.length < 2) continue;
        if (/^[a-z0-9]+$/i.test(k)) {
          if (new RegExp('\\b' + k + '\\b').test(lower)) score += 2;
        } else if (lower.includes(k)) score += 2;
      }
    }
    const desc = String(s.description || '');
    const descBigrams = cjkBigrams(desc);
    let shared = 0;
    for (const b of descBigrams) if (textBigrams.has(b)) shared++;
    if (shared >= 2) score += shared;
    const descWords = new Set((desc.toLowerCase().match(/[a-z][a-z0-9+#._-]{3,}/g) || []).map(w => w.replace(/[._-]+$/g, '')));
    let sharedWords = 0;
    for (const w of descWords) if (textWords.has(w) && !MATCH_STOP_EN.has(w)) sharedWords++;
    if (sharedWords >= 2) score += sharedWords * 2;
    if (score >= 4) scored.push({ name: s.name, score });
  }
  scored.sort((a, b) => b.score - a.score);
  return scored.slice(0, maxSkills).map(x => x.name);
}

/**
 * 插件入口：初始化 routes 与关键词同步器，注册 skill_search 工具、
 * 监听 agent/created 遮蔽 skill 工具，并挂载 agent/pre-step 路由注入。
 */
export function apply(ctx, config = {}) {
  const cfg = { ...DEFAULT_CONFIG, ...config };
  if (!cfg.enabled) return;
  try { registerModelRoutes(ctx, 'dsh-skill-router', cfg); } catch (err) { ctx.logger?.warn?.('dsh-skill-router: model route failed: ' + (err && err.message || err)); }
  ctx.logger?.info?.('dsh-skill-router: loaded (provider=' + cfg.provider + ', model=' + cfg.model + ', maxSkills=' + cfg.maxSkills + ')');
  try { ensureSkillRoutes(cfg.routesPath); } catch (err) { ctx.logger?.warn?.('dsh-skill-router: ensure routes failed: ' + (err && err.message || err)); }
  const keywordSyncer = createSkillKeywordSyncer(ctx, cfg, cfg.routesPath);

  const lastRouted = new Map(); // agentId -> { text, ts }
  const routedOnce = new Map(); // agentId -> ts：会话首轮已路由标记

  // ── scoped skill tool: shadow core skill tool per agent ────────────────
/** 为指定 agent 生成 scoped 的 skill 工具，代替 core 工具按名称加载技能正文。 */
  function makeSkillTool(agent) {
    return {
      name: 'skill',
      description: 'Load the full instructions for a skill by exact name. Relevant skills are announced per turn; use skill_search to discover others.',
      parameters: {
        type: 'object',
        properties: {
          name: { type: 'string', description: 'Exact skill name' },
        },
        required: ['name'],
      },
      output: {
        schema: { type: 'string' },
        render: (_args, value) => [{ type: 'text', text: value }],
      },
      /** 工具实现：校验技能名并按名称加载技能正文（仍检查 modelInvocable）。 */
      async execute(args, exec) {
        const skillName = String(args && args.name || '');
        if (!/^[a-z0-9][a-z0-9_-]*$/i.test(skillName)) throw new Error('invalid skill name "' + skillName + '"');
        const cwd = await ctx.workingDirectory.ensure(agent, exec.signal);
        const skill = await ctx.skills.get(skillName, { cwd, signal: exec.signal, scope: agent });
        if (!skill) throw new Error('skill "' + skillName + '" is unknown or no longer available');
        if (skill.invocation && skill.invocation.modelInvocable === false) {
          throw new Error('skill "' + skillName + '" is not available for model invocation');
        }
        return renderSkillContent(skill);
      },
    };
  }

  // ── global skill_search tool ───────────────────────────────────────────
  ctx.effect(() => ctx.tools.register({
    name: 'skill_search',
    description: 'Search installed skills by keyword. Returns matching skill names and short descriptions; then call the skill tool with an exact name to load one.',
    parameters: {
      type: 'object',
      properties: {
        query: { type: 'string', description: 'Keyword(s) describing the task or skill' },
        limit: { type: 'number', description: 'Max results (default 8)' },
      },
      required: ['query'],
    },
    output: {
      schema: { type: 'string' },
      render: (_args, value) => [{ type: 'text', text: value }],
    },
    /** 工具实现：按关键词搜索实时技能快照（含 routes 关键词），返回匹配技能名与描述。 */
    async execute(args, exec) {
      const q = String(args && args.query || '').toLowerCase().trim();
      const limit = Math.max(1, Math.min(20, Number(args && args.limit) || 8));
      if (!q) return 'skill_search: query 不能为空';
      const agent = exec.agent;
      const cwd = agent ? await ctx.workingDirectory.ensure(agent, exec.signal) : undefined;
      const snapshot = await ctx.skills.snapshot({ cwd, signal: exec.signal, scope: agent });
      try { keywordSyncer.sync(snapshot.skills); } catch {}
      const routes = loadRoutes(cfg.routesPath);
      const terms = q.split(/[\s,，]+/).filter(Boolean);
      const scored = [];
      for (const s of snapshot.skills) {
        if (s.invocation && s.invocation.modelInvocable === false) continue;
        const route = routes.get(s.name);
        const hay = (s.name + ' ' + String(s.description || '') + ' ' + (route ? route.keywords.join(' ') : '')).toLowerCase();
        let score = 0;
        for (const t of terms) if (hay.includes(t)) score += t.length >= 3 ? 2 : 1;
        if (s.name.toLowerCase().includes(q)) score += 5;
        if (score > 0) scored.push({ s, score });
      }
      scored.sort((a, b) => b.score - a.score);
      if (scored.length === 0) return 'skill_search: 未找到匹配 "' + q + '" 的技能';
      return scored.slice(0, limit).map(({ s }) => '- ' + s.name + ': ' + oneLine(s.description, 160)).join('\n');
    },
  }), 'skill-router: skill_search tool');

  // ── per-agent scoped skill tool ────────────────────────────────────────
  /** agent 创建时在 agent 作用域注册同名 skill 工具，从而隐藏 core 的全量技能目录。 */
  ctx.on('agent/created', ({ agent }) => {
    try {
      if (!agent || !agent.ctx || !agent.ctx.tools || typeof agent.ctx.tools.register !== 'function') {
        ctx.logger?.warn?.('dsh-skill-router: agent/created without scoped ctx.tools; skip shadow');
        return;
      }
      agent.ctx.effect(() => agent.ctx.tools.register(makeSkillTool(agent)), 'skill-router: scoped skill tool');
      ctx.logger?.info?.('dsh-skill-router: scoped skill tool registered for agent ' + (agent.id || '?'));
    } catch (err) {
      ctx.logger?.warn?.('dsh-skill-router: failed to register scoped skill tool: ' + (err && err.message || err));
    }
  });

  // ── per-turn reminder + session-first routing ─────────────────────────
  /**
   * 每轮 agent/pre-step：跳过问候/重复消息 → 每个新用户消息注入一句主动搜索提醒；
   * 每个会话仅在第一条非问候用户消息调用一次路由模型，之后由模型按需使用
   * skill_search / skill 工具查询与加载技能。
   */
  ctx.on('agent/pre-step', async (payload, next) => {
    const decision = await next();
    if (!decision || decision.kind !== 'enter') return decision;
    const agent = payload && payload.agent;
    if (!agent) return decision;
    const text = extractTextFromUserMessages(decision.messages);
    if (!text || isGreeting(text)) return decision;
    const prev = lastRouted.get(agent.id);
    if (prev && prev.text === text) return decision;
    lastRouted.set(agent.id, { text, ts: Date.now() });
    const extra = [];
    try {
      const signal = payload.signal;
      const cwd = await ctx.workingDirectory.ensure(agent, signal);
      const snapshot = await ctx.skills.snapshot({ cwd, signal, scope: agent });
      const summaries = snapshot.skills.filter(s => !(s.invocation && s.invocation.modelInvocable === false));
      if (summaries.length > 0) {
        try { keywordSyncer.sync(summaries); } catch (err) { ctx.logger?.warn?.('dsh-skill-router: keyword sync failed: ' + (err && err.message || err)); }
        const routes = loadRoutes(cfg.routesPath);
        let chosen = [];
        if (!routedOnce.has(agent.id)) {
          routedOnce.set(agent.id, Date.now());
          const validNames = new Set(summaries.map(s => s.name));
          try {
            const catalog = summaries.map(s => '- ' + s.name + ': ' + oneLine(s.description, cfg.maxCatalogDesc)).join('\n');
            const system = '你是技能路由器。根据用户消息（以及工作区路径）从技能目录中选出最多 ' + cfg.maxSkills + ' 个最相关的技能名。只输出 JSON 数组，例如 ["skill-name"]；没有明显相关的技能（问候、闲聊、通用问题）就输出 []。只选确实相关的，不要凑数，不要输出任何解释或 markdown 代码块。';
            const userPrompt = '技能目录：\n' + catalog + '\n\n工作区：' + cwd + '\n用户消息：\n' + text.slice(0, 2000);
            const out = await streamWithFallback(ctx.llm, cfg, 'dsh-skill-router', {
              system,
              messages: [{ role: 'user', content: [{ type: 'text', text: userPrompt }] }],
              maxTokens: 120,
              temperature: 0,
            }, cfg.routerTimeoutMs, streamText);
            const parsed = parseSkillNames(out, validNames, cfg.maxSkills);
            chosen = parsed === null ? keywordFallback(text, summaries, routes, cfg.maxSkills) : parsed;
          } catch (err) {
            ctx.logger?.warn?.('dsh-skill-router: llm route failed, fallback to keywords: ' + (err && err.message || err));
            chosen = keywordFallback(text, summaries, routes, cfg.maxSkills);
          }
        }
        if (chosen.length) {
          ctx.logger?.info?.('dsh-skill-router: routed [' + chosen.join(', ') + ']');
          extra.push({
            id: randomUUID(),
            role: 'user',
            content: [{ type: 'text', text: '<system-reminder>本轮相关技能：' + chosen.map(n => '`' + n + '`').join('、') + '。按需先用 skill 工具加载对应技能再按其中步骤执行。</system-reminder>' }],
            source: { kind: 'plugin:dsh-skill-router' },
          });
        } else {
          const local = matchSkillsLocally(text, summaries, routes, cfg.maxSkills);
          if (local.length) {
            ctx.logger?.info?.('dsh-skill-router: local candidate [' + local.join(', ') + ']');
            extra.push({
              id: randomUUID(),
              role: 'user',
              content: [{ type: 'text', text: '<system-reminder>本轮可能相关技能：' + local.map(n => '`' + n + '`').join('、') + '。若与当前问题相关，请先用 skill 工具加载正文再回答；不相关则忽略。</system-reminder>' }],
              source: { kind: 'plugin:dsh-skill-router' },
            });
          }
        }
      }
    } catch (err) {
      ctx.logger?.warn?.('dsh-skill-router: pre-step route error: ' + (err && err.message || err));
    }
    const modelNotice = takeFallbackNotice('dsh-skill-router');
    if (modelNotice) {
      extra.push({ id: randomUUID(), role: 'user', content: [{ type: 'text', text: '<system-reminder>' + modelNotice + '</system-reminder>' }], source: { kind: 'plugin:dsh-skill-router-model' } });
    }
    if (extra.length === 0) return decision;
    return { ...decision, messages: [...decision.messages, ...extra] };
  });

  ctx.effect(() => {
    const timer = setInterval(() => {
      const cutoff = Date.now() - 6 * 60 * 60 * 1000;
      for (const [id, entry] of lastRouted) if (!entry || entry.ts < cutoff) { lastRouted.delete(id); routedOnce.delete(id); }
    }, 60 * 60 * 1000);
    if (typeof timer.unref === 'function') timer.unref();
    return () => clearInterval(timer);
  }, 'skill-router: cleanup');
}

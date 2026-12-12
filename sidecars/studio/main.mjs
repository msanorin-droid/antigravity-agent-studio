import { existsSync, mkdirSync, readFileSync, readdirSync, rmSync, statSync, unlinkSync, watchFile, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { basename, dirname, isAbsolute, join, resolve as resolvePath } from 'node:path';
import { fileURLToPath } from 'node:url';
import { SidecarApp } from 'sidecar_sdk';

const __filename = fileURLToPath(import.meta.url);
const __dirname = dirname(__filename);

// Auto-restart sidecar when main.mjs is updated on disk (restart_policy: "always" respawns it immediately)
watchFile(__filename, { interval: 1000 }, () => {
  process.exit(0);
});

const HOME = homedir();
const GEMINI_DIR = join(HOME, '.gemini');
const CONFIG_DIR = join(GEMINI_DIR, 'config');
const STUDIO_DIR = join(CONFIG_DIR, 'plugins', 'agent-studio');
const STUDIO_AGENTS_DIR = join(STUDIO_DIR, 'agents');
const HIDDEN_AGENTS_FILE = join(STUDIO_DIR, 'hidden_agents.json');
const PRESETS_FILE = join(STUDIO_DIR, 'presets.json');
const SETTINGS_FILE = join(STUDIO_DIR, 'settings.json');
const GLOBAL_SKILLS_DIR = join(CONFIG_DIR, 'skills');

const KNOWN_TOOL_IDS = ['read_file', 'write_file', 'edit_file', 'run_command', 'manage_task', 'search_web'];
const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const CONV_ID_RE = /^[0-9a-f-]{8,}$/i;

const CYR_MAP = {
  а: 'a', б: 'b', в: 'v', г: 'g', д: 'd', е: 'e', ё: 'yo', ж: 'zh', з: 'z', и: 'i', й: 'y',
  к: 'k', л: 'l', м: 'm', н: 'n', о: 'o', п: 'p', р: 'r', с: 's', т: 't', у: 'u', ф: 'f',
  х: 'kh', ц: 'ts', ч: 'ch', ш: 'sh', щ: 'shch', ъ: '', ы: 'y', ь: '', э: 'e', ю: 'yu', я: 'ya',
  ў: 'o', қ: 'q', ғ: 'g', ҳ: 'h',
};

function slugify(input, fallback = 'agent') {
  const lower = String(input || '').toLowerCase();
  let out = '';
  for (const ch of lower) {
    if (CYR_MAP[ch] !== undefined) out += CYR_MAP[ch];
    else if (/[a-z0-9_-]/.test(ch)) out += ch;
    else out += '-';
  }
  return out.replace(/-+/g, '-').replace(/^-+|-+$/g, '').slice(0, 48) || fallback;
}

const DEFAULT_PRESETS = [
  {
    id: 'preset-qa',
    label: '🎯 Строгий QA',
    roleTitle: 'Строгий QA-инженер и специалист по автотестам',
    persona:
      'Ты — въедливый и строгий QA-инженер. Проверяй все граничные случаи и обработку ошибок. Никогда не редактируй чужой код сам — возвращай баг-репорт разработчику.',
  },
  {
    id: 'preset-coder',
    label: '⚡ Senior Coder',
    roleTitle: 'Ведущий разработчик архитектуры и чистого кода',
    persona:
      'Ты — лаконичный Senior-разработчик. Пиши чистый, модульный код без лишних зависимостей. Отвечай коротко и только по делу.',
  },
  {
    id: 'preset-sec',
    label: '🛡️ Security & Review',
    roleTitle: 'Архитектор и аудитор информационной безопасности',
    persona:
      'Ты — архитектор и ревьюер безопасности. Проверяй код на утечки, ошибки доступа, читаемость и соответствие лучшим практикам.',
  },
  {
    id: 'preset-mentor',
    label: '🎓 Наставник',
    roleTitle: 'Технический наставник и архитектор решений',
    persona:
      'Ты — терпеливый технический наставник. Объясняй каждое решение простыми словами и приводи наглядные примеры.',
  },
];

function safeReaddir(dir) {
  try {
    return readdirSync(dir);
  } catch {
    return [];
  }
}

function safeRead(file) {
  try {
    return readFileSync(file, 'utf-8');
  } catch {
    return null;
  }
}

function safeStat(file) {
  try {
    return statSync(file);
  } catch {
    return null;
  }
}

// Resolve all active Antigravity appData directories (Antigravity 2.0 & Antigravity IDE)
function findAppDataDirs() {
  const results = [];
  const addIfBrain = (dir) => {
    if (dir && isAbsolute(dir) && existsSync(join(dir, 'brain')) && !results.includes(dir)) {
      results.push(dir);
    }
  };

  const override = process.env.ANTIGRAVITY_SIDECAR_APP_DATA_DIR;
  if (override) addIfBrain(resolvePath(override));

  const execData = process.env.ANTIGRAVITY_EXECUTABLE_DATA_DIR;
  if (execData) {
    for (let d = execData; d !== dirname(d); d = dirname(d)) {
      if (basename(d) === 'sidecar_data') {
        addIfBrain(dirname(d));
        break;
      }
    }
  }

  addIfBrain(join(GEMINI_DIR, 'antigravity'));
  for (const sub of safeReaddir(GEMINI_DIR)) {
    addIfBrain(join(GEMINI_DIR, sub));
  }
  return results;
}

function locateConvBrainDir(convId) {
  if (!convId || !CONV_ID_RE.test(convId)) return null;
  for (const appData of findAppDataDirs()) {
    const candidate = join(appData, 'brain', convId);
    if (existsSync(candidate)) return { appData, convDir: candidate };
  }
  return null;
}

function unwrapArg(val) {
  if (val == null) return '';
  if (typeof val !== 'string') return val;
  let s = val;
  if ((s.startsWith('"') && s.endsWith('"')) || (s.startsWith('[') && s.endsWith(']')) || (s.startsWith('{') && s.endsWith('}'))) {
    try {
      const parsed = JSON.parse(s);
      if (typeof parsed === 'string') s = parsed;
      else return parsed;
    } catch {
      if (s.startsWith('"') && s.endsWith('"') && s.length >= 2) {
        s = s.slice(1, -1).replace(/\\n/g, '\n').replace(/\\"/g, '"').replace(/\\\\/g, '\\');
      }
    }
  }
  return String(s).replace(/\n?<truncated \d+ bytes>$/, '').trim();
}

function unwrapBoolArg(val, defaultVal = false) {
  if (typeof val === 'boolean') return val;
  if (typeof val === 'string') {
    const clean = val.replace(/^"|"$/g, '').trim().toLowerCase();
    if (clean === 'true') return true;
    if (clean === 'false') return false;
  }
  return defaultVal;
}

function decodeFileUri(uri) {
  if (typeof uri !== 'string' || !uri.startsWith('file://')) return '';
  try {
    return decodeURIComponent(new URL(uri).pathname);
  } catch {
    return uri.replace(/^file:\/\//, '');
  }
}

function defaultToolsForType(typeName, definedType) {
  if (definedType) {
    return definedType.enableWriteTools
      ? ['read_file', 'write_file', 'edit_file', 'run_command', 'manage_task', 'search_web']
      : ['read_file', 'search_web'];
  }
  const t = String(typeName || '').toLowerCase();
  if (t === 'research') return ['read_file', 'run_command', 'search_web'];
  if (t === 'browser') return ['read_file'];
  if (t === 'image-generator') return ['read_file', 'write_file'];
  return ['read_file', 'write_file', 'edit_file', 'run_command', 'manage_task', 'search_web'];
}

// Cache parsed transcripts by file path + mtime + size so repeated polls stay < 5ms
const transcriptParseCache = new Map();

function inspectChildSubagentTranscript(appData, subConvId) {
  const txPath = join(appData, 'brain', subConvId, '.system_generated', 'logs', 'transcript.jsonl');
  const st = safeStat(txPath);
  if (!st) return null;

  const cacheKey = `child:${txPath}`;
  const sig = `${st.mtimeMs}:${st.size}`;
  const cached = transcriptParseCache.get(cacheKey);
  if (cached && cached.sig === sig) return cached.value;

  const raw = safeRead(txPath);
  if (!raw) return null;

  const lines = raw.split('\n').filter((l) => l.trim());
  let initialPrompt = '';
  let parentSender = '';
  let actualModel = '';
  const usedTools = new Set();
  const usedSkills = new Set();
  let stepsCount = lines.length;
  let lastPlannerCalls = 0;
  let sentFinalMessage = false;
  let hasErrorLast = false;

  for (let i = 0; i < lines.length; i++) {
    let step;
    try {
      step = JSON.parse(lines[i]);
    } catch {
      continue;
    }
    if (!step || typeof step !== 'object') continue;

    if (i === 0 && step.type === 'SYSTEM_MESSAGE' && typeof step.content === 'string') {
      const senderMatch = /sender=([0-9a-f-]{8,})/i.exec(step.content);
      if (senderMatch) parentSender = senderMatch[1];
      const msgMatch = /<SYSTEM_MESSAGE>\s*\[Message\][^\n]*?content=([\s\S]*?)<\/SYSTEM_MESSAGE>/i.exec(step.content);
      if (msgMatch && !Array.isArray(step.truncated_fields)) {
        initialPrompt = msgMatch[1].trim();
      }
    }

    if (step.type === 'PLANNER_RESPONSE') {
      if (typeof step.model === 'string' && step.model) actualModel = step.model;
      const calls = Array.isArray(step.tool_calls) ? step.tool_calls : [];
      lastPlannerCalls = calls.length;
      hasErrorLast = false;
      for (const tc of calls) {
        if (!tc || typeof tc.name !== 'string') continue;
        if (KNOWN_TOOL_IDS.includes(tc.name)) usedTools.add(tc.name);
        if (tc.name === 'send_message') sentFinalMessage = true;
        if (tc.name === 'read_file' && tc.args?.Path) {
          const p = String(unwrapArg(tc.args.Path));
          const skMatch = /\/skills\/([^/]+)\/SKILL\.md$/i.exec(p);
          if (skMatch) usedSkills.add(skMatch[1]);
        }
      }
    } else if (step.type === 'GENERIC' && step.status === 'ERROR') {
      hasErrorLast = true;
    }
  }

  // Determine whether the subagent finished its turn or is actively working
  let status = 'working';
  let lastStep = null;
  try {
    lastStep = lines.length ? JSON.parse(lines[lines.length - 1]) : null;
  } catch {}
  if (lastStep) {
    const lastCalls = Array.isArray(lastStep.tool_calls) ? lastStep.tool_calls : [];
    if (lastStep.type === 'PLANNER_RESPONSE' && lastCalls.length === 0) {
      status = 'done';
    } else if (sentFinalMessage && (Date.now() - st.mtimeMs > 4000)) {
      status = 'done';
    } else if (Date.now() - st.mtimeMs > 120000 && lastStep.status === 'DONE') {
      // Inactive for >2 minutes after DONE step (e.g. finished or stopped session)
      status = 'done';
    }
  }
  if (hasErrorLast && Date.now() - st.mtimeMs > 30000) status = 'error';

  const value = {
    parentSender,
    initialPrompt,
    actualModel,
    usedTools: [...usedTools],
    usedSkills: [...usedSkills],
    stepsCount,
    status,
    mtimeMs: st.mtimeMs,
  };
  transcriptParseCache.set(cacheKey, { sig, value });
  return value;
}

function extractUserTitleFromInput(content) {
  if (typeof content !== 'string') return '';
  const m = /<USER_REQUEST>\s*([\s\S]*?)\s*<\/USER_REQUEST>/i.exec(content);
  const body = (m ? m[1] : content).trim();
  const firstLine = body.split(/\r?\n/).map((l) => l.trim()).find(Boolean) || '';
  return firstLine.length > 64 ? firstLine.slice(0, 61) + '…' : firstLine;
}

function parseConversationAgentsData(appData, convId) {
  const txPath = join(appData, 'brain', convId, '.system_generated', 'logs', 'transcript.jsonl');
  const fullTxPath = join(appData, 'brain', convId, '.system_generated', 'logs', 'transcript_full.jsonl');
  const st = safeStat(txPath);
  if (!st) return null;

  const raw = safeRead(txPath);
  if (!raw) return null;
  const lines = raw.split('\n').filter((l) => l.trim());

  let parentRedirectId = '';
  if (lines.length > 0) {
    try {
      const first = JSON.parse(lines[0]);
      if (first?.type === 'SYSTEM_MESSAGE' && typeof first.content === 'string') {
        const sm = /sender=([0-9a-f-]{8,})/i.exec(first.content);
        if (sm && UUID_RE.test(sm[1]) && existsSync(join(appData, 'brain', sm[1], '.system_generated', 'logs', 'transcript.jsonl'))) {
          parentRedirectId = sm[1];
        }
      }
    } catch {}
  }

  let chatTitle = '';
  let orchestratorModel = '';
  const workspaceDirs = new Set();
  const definedTypes = new Map();
  const pendingInvocations = [];
  const messageCountByRecipient = new Map();
  const mainTools = new Set();
  const mainSkills = new Set();
  let mainSteps = 0;

  // Lazy loader for specific line in transcript_full.jsonl ONLY when tool_calls were truncated
  let fullLinesCache = null;
  const getFullStepAt = (lineIdx, targetStepIndex) => {
    if (fullLinesCache === null) {
      const fRaw = safeRead(fullTxPath);
      fullLinesCache = fRaw ? fRaw.split('\n').filter((l) => l.trim()) : [];
    }
    if (!fullLinesCache.length) return null;
    if (fullLinesCache[lineIdx]) {
      try {
        const cand = JSON.parse(fullLinesCache[lineIdx]);
        if (cand?.step_index === targetStepIndex) return cand;
      } catch {}
    }
    for (const fl of fullLinesCache) {
      try {
        const cand = JSON.parse(fl);
        if (cand?.step_index === targetStepIndex) return cand;
      } catch {}
    }
    return null;
  };

  for (let i = 0; i < lines.length; i++) {
    let step;
    try {
      step = JSON.parse(lines[i]);
    } catch {
      continue;
    }
    if (!step || typeof step !== 'object') continue;

    if (!chatTitle && step.type === 'USER_INPUT' && typeof step.content === 'string') {
      chatTitle = extractUserTitleFromInput(step.content);
    }

    // Extract workspace directories strictly from workspaceUris array
    if (typeof step.content === 'string' && step.content.includes('"workspaceUris"')) {
      const wsBlock = /"workspaceUris"\s*:\s*\[([\s\S]*?)\]/.exec(step.content);
      if (wsBlock) {
        for (const m of wsBlock[1].matchAll(/"(file:\/\/[^"]+)"/g)) {
          const decoded = decodeFileUri(m[1]);
          if (decoded && !decoded.startsWith(GEMINI_DIR) && safeStat(decoded)?.isDirectory()) {
            workspaceDirs.add(decoded);
          }
        }
      }
    }

    if (step.type !== 'PLANNER_RESPONSE') continue;
    if (typeof step.model === 'string' && step.model) orchestratorModel = step.model;

    let calls = Array.isArray(step.tool_calls) ? step.tool_calls : [];
    mainSteps++;
    for (const tc of calls) {
      if (!tc || typeof tc.name !== 'string') continue;
      if (KNOWN_TOOL_IDS.includes(tc.name)) mainTools.add(tc.name);
      if (tc.name === 'read_file' && tc.args?.Path) {
        const sm = /\/skills\/([^/]+)\/SKILL\.md$/i.exec(String(unwrapArg(tc.args.Path)));
        if (sm) mainSkills.add(sm[1]);
      }
    }
    if (!calls.length) continue;

    // Inspect write/edit file paths in tool calls to detect project roots with .agents/
    for (const tc of calls) {
      if ((tc?.name === 'write_file' || tc?.name === 'edit_file') && tc?.args?.Path) {
        const cleanP = String(unwrapArg(tc.args.Path));
        const agIdx = cleanP.indexOf('/.agents/');
        if (agIdx > 0) {
          const wsRoot = cleanP.slice(0, agIdx);
          if (!wsRoot.startsWith(GEMINI_DIR) && safeStat(wsRoot)?.isDirectory()) {
            workspaceDirs.add(wsRoot);
          }
        }
      }
      if (tc?.name === 'send_message' && tc?.args?.Recipient) {
        const rec = String(unwrapArg(tc.args.Recipient));
        messageCountByRecipient.set(rec, (messageCountByRecipient.get(rec) || 0) + 1);
      }
    }

    const hasSubagentTool = calls.some((tc) => tc?.name === 'invoke_subagent' || tc?.name === 'define_subagent');
    if (!hasSubagentTool) continue;

    const isTruncated = Array.isArray(step.truncated_fields) && step.truncated_fields.includes('tool_calls');

    // Collect GENERIC tool results belonging to this PLANNER_RESPONSE batch
    const genericResults = [];
    for (let j = i + 1; j < lines.length; j++) {
      let nextStep;
      try {
        nextStep = JSON.parse(lines[j]);
      } catch {
        continue;
      }
      if (!nextStep) continue;
      if (nextStep.type === 'PLANNER_RESPONSE' || nextStep.type === 'USER_INPUT') break;
      if (nextStep.type === 'GENERIC') genericResults.push(nextStep);
    }

    const subagentResultMatches = genericResults
      .map((gr) => {
        const txt = String(gr.content || '');
        if (!txt.includes('Created the following subagent')) return null;
        const idM = /"conversationId"\s*:\s*"([0-9a-f-]{8,})"/i.exec(txt);
        return idM ? idM[1] : null;
      })
      .filter(Boolean);

    let fullCalls = null;
    let invokeOrdinal = 0;

    for (let cIdx = 0; cIdx < calls.length; cIdx++) {
      const tc = calls[cIdx];
      if (!tc) continue;

      if (tc.name === 'define_subagent') {
        let srcTc = tc;
        if (isTruncated) {
          if (!fullCalls) fullCalls = getFullStepAt(i, step.step_index)?.tool_calls || calls;
          if (fullCalls[cIdx]?.name === 'define_subagent') srcTc = fullCalls[cIdx];
        }
        const tName = String(unwrapArg(srcTc.args?.Name));
        if (tName) {
          definedTypes.set(tName, {
            name: tName,
            description: String(unwrapArg(srcTc.args?.Description)),
            systemPrompt: String(unwrapArg(srcTc.args?.SystemPrompt)),
            enableWriteTools: unwrapBoolArg(srcTc.args?.EnableWriteTools, false),
          });
        }
      } else if (tc.name === 'invoke_subagent') {
        // Match returned conversationId from direct GENERIC slot or sequential subagent result
        let subConvId = '';
        const directGeneric = genericResults[cIdx];
        if (directGeneric && typeof directGeneric.content === 'string') {
          const dm = /"conversationId"\s*:\s*"([0-9a-f-]{8,})"/i.exec(directGeneric.content);
          if (dm) subConvId = dm[1];
        }
        if (!subConvId && subagentResultMatches[invokeOrdinal]) {
          subConvId = subagentResultMatches[invokeOrdinal];
        }
        invokeOrdinal++;

        const role = String(unwrapArg(tc.args?.Role) || unwrapArg(tc.args?.TypeName) || `Subagent ${invokeOrdinal}`);
        const typeName = String(unwrapArg(tc.args?.TypeName) || 'subagent');
        const requestedModel = String(unwrapArg(tc.args?.Model) || '');
        let prompt = String(unwrapArg(tc.args?.Prompt) || '');

        // Prefer child transcript's untruncated SYSTEM_MESSAGE prompt first; only open transcript_full.jsonl if still truncated
        const childInfo = subConvId ? inspectChildSubagentTranscript(appData, subConvId) : null;
        if (childInfo?.initialPrompt) {
          prompt = childInfo.initialPrompt;
        } else if (isTruncated) {
          if (!fullCalls) fullCalls = getFullStepAt(i, step.step_index)?.tool_calls || calls;
          if (fullCalls[cIdx]?.name === 'invoke_subagent') {
            prompt = String(unwrapArg(fullCalls[cIdx].args?.Prompt) || prompt);
          }
        }

        pendingInvocations.push({
          subConvId: subConvId || `step-${step.step_index}-${invokeOrdinal}`,
          role,
          typeName,
          requestedModel,
          orchestratorModel: step.model || orchestratorModel,
          prompt,
          createdAt: step.created_at || '',
          childInfo,
        });
      }
    }
  }

  // Build deduplicated subagent entries (keyed by subConvId)
  const subagentsMap = new Map();
  const usedSlugs = new Set();

  for (const inv of pendingInvocations) {
    const defType = definedTypes.get(inv.typeName) || null;
    const child = inv.childInfo;
    const resolvedModel =
      child?.actualModel ||
      (inv.requestedModel && inv.requestedModel !== 'inherit' ? inv.requestedModel : '') ||
      inv.orchestratorModel ||
      'gemini-3.8-flash-medium';

    const baseTools = defaultToolsForType(inv.typeName, defType);
    const mergedTools = [...new Set([...baseTools, ...(child?.usedTools || [])])].filter((t) =>
      KNOWN_TOOL_IDS.includes(t)
    );

    let baseSlug = slugify(inv.role, slugify(inv.typeName, 'subagent'));
    if (usedSlugs.has(baseSlug)) {
      let n = 2;
      while (usedSlugs.has(`${baseSlug}-${n}`)) n++;
      baseSlug = `${baseSlug}-${n}`;
    }
    usedSlugs.add(baseSlug);

    const personaParts = [];
    if (defType?.systemPrompt) {
      personaParts.push(defType.systemPrompt.trim());
    }
    if (inv.prompt) {
      personaParts.push(inv.prompt.trim());
    }

    const followUps = messageCountByRecipient.get(inv.subConvId) || 0;

    subagentsMap.set(inv.subConvId, {
      id: `subagent:${inv.subConvId}`,
      slug: baseSlug,
      displayName: inv.role,
      name: inv.typeName,
      roleTitle: defType?.description || `${inv.role} (${inv.typeName})`,
      model: resolvedModel,
      tools: mergedTools,
      skills: child?.usedSkills || [],
      persona: personaParts.join('\n\n---\n\n'),
      source: `🤖 Subagent (${inv.typeName})`,
      scopeType: 'chat_subagent',
      isChatAgent: true,
      canDelete: false,
      path: join(STUDIO_AGENTS_DIR, `${baseSlug}.md`),
      swarmStatus: null,
      subagentInfo: {
        conversationId: inv.subConvId,
        parentConversationId: convId,
        typeName: inv.typeName,
        role: inv.role,
        status: child?.status || 'done',
        stepsCount: child?.stepsCount || 0,
        followUps,
        createdAt: inv.createdAt,
      },
    });
  }

  // Fallback: detect project roots from any absolute path mentioning /.agents/ or workspaceUris anywhere in the transcript
  for (const m of raw.matchAll(/(\/(?:Users|home)\/[^"\s\\`']+?)\/\.agents\//g)) {
    const root = m[1];
    if (!root.startsWith(GEMINI_DIR) && safeStat(root)?.isDirectory()) workspaceDirs.add(root);
  }
  for (const m of raw.matchAll(/file:\/\/(\/[^"\s\\]+)/g)) {
    if (!/workspace/i.test(raw.slice(Math.max(0, m.index - 60), m.index))) continue;
    let p = '';
    try { p = decodeURIComponent(m[1]); } catch { continue; }
    if (!p.startsWith(GEMINI_DIR) && safeStat(p)?.isDirectory()) workspaceDirs.add(p);
  }

  const wsList = [...workspaceDirs];
  const projectName = wsList.length > 0 ? basename(wsList[0]) : '';

  return {
    convId,
    parentRedirectId,
    chatTitle,
    projectName,
    workspaceDirs: wsList,
    orchestratorModel,
    mainTools: [...mainTools],
    mainSkills: [...mainSkills],
    mainSteps,
    subagents: [...subagentsMap.values()],
    mtimeMs: st.mtimeMs,
  };
}

function resolveConversationContext(rawConvId) {
  if (!rawConvId || !CONV_ID_RE.test(rawConvId)) return null;
  const loc = locateConvBrainDir(rawConvId);
  if (!loc) return null;

  const parsed = parseConversationAgentsData(loc.appData, rawConvId);
  if (parsed?.parentRedirectId) {
    const parentParsed = parseConversationAgentsData(loc.appData, parsed.parentRedirectId);
    if (parentParsed && parentParsed.subagents.length > 0) {
      return {
        ...parentParsed,
        appData: loc.appData,
        focusedSubagentId: `subagent:${rawConvId}`,
      };
    }
  }
  return parsed ? { ...parsed, appData: loc.appData, focusedSubagentId: '' } : null;
}

let recentChatsCache = { at: 0, list: [] };
function listRecentMultiAgentConversations() {
  const now = Date.now();
  if (now - recentChatsCache.at < 3000 && recentChatsCache.list.length > 0) {
    return recentChatsCache.list;
  }

  const candidates = [];
  for (const appData of findAppDataDirs()) {
    const brainRoot = join(appData, 'brain');
    for (const entry of safeReaddir(brainRoot)) {
      if (!CONV_ID_RE.test(entry)) continue;
      const txPath = join(brainRoot, entry, '.system_generated', 'logs', 'transcript.jsonl');
      const swarmPath = join(brainRoot, entry, '.system_generated', 'swarm', 'members.json');
      const st = safeStat(txPath) || safeStat(swarmPath);
      if (st) candidates.push({ appData, convId: entry, mtimeMs: st.mtimeMs });
    }
  }

  candidates.sort((a, b) => b.mtimeMs - a.mtimeMs);
  const out = [];

  for (const cand of candidates.slice(0, 30)) {
    const parsed = parseConversationAgentsData(cand.appData, cand.convId);
    // Skip child subagent transcripts so only top-level orchestrator/user chats are listed
    if (parsed?.parentRedirectId) continue;

    const swarm = readSwarmAt(cand.appData, cand.convId);
    const liveWorkers = swarm ? swarm.members.filter((m) => m.role !== 'coordinator' && !m.killed) : [];
    const activeSwarmCount = liveWorkers.length > 0 ? swarm.members.filter((m) => !m.killed).length : 0;
    const subCount = parsed?.subagents?.length || 0;

    if (subCount > 0 || activeSwarmCount > 0) {
      const labelBase = parsed?.projectName
        ? `${parsed.projectName}${parsed.chatTitle ? ' · ' + parsed.chatTitle : ''}`
        : swarm?.title || parsed?.chatTitle || cand.convId.slice(0, 8);
      out.push({
        conversationId: cand.convId,
        projectName: parsed?.projectName || '',
        title: labelBase,
        subagentCount: subCount,
        swarmCount: activeSwarmCount,
        mtimeMs: cand.mtimeMs,
      });
    }
    if (out.length >= 12) break;
  }

  recentChatsCache = { at: now, list: out };
  return out;
}

function getSettings() {
  try {
    const raw = safeRead(SETTINGS_FILE);
    const parsed = raw ? JSON.parse(raw) : {};
    return {
      lang: ['ru', 'en', 'uz'].includes(parsed?.lang) ? parsed.lang : 'ru',
    };
  } catch {
    return { lang: 'ru' };
  }
}

function saveSettings(obj) {
  mkdirSync(STUDIO_DIR, { recursive: true });
  const current = getSettings();
  const next = { ...current, ...obj };
  writeFileSync(SETTINGS_FILE, JSON.stringify(next, null, 2), 'utf-8');
  return next;
}

function getPresets() {
  try {
    const raw = safeRead(PRESETS_FILE);
    if (!raw) return DEFAULT_PRESETS;
    const parsed = JSON.parse(raw);
    return Array.isArray(parsed) && parsed.length > 0 ? parsed : DEFAULT_PRESETS;
  } catch {
    return DEFAULT_PRESETS;
  }
}

function savePresets(list) {
  mkdirSync(STUDIO_DIR, { recursive: true });
  writeFileSync(PRESETS_FILE, JSON.stringify(list, null, 2), 'utf-8');
}

function getHiddenAgents() {
  try {
    const raw = safeRead(HIDDEN_AGENTS_FILE);
    const arr = raw ? JSON.parse(raw) : [];
    return new Set(Array.isArray(arr) ? arr : []);
  } catch {
    return new Set();
  }
}

function saveHiddenAgents(set) {
  try {
    mkdirSync(STUDIO_DIR, { recursive: true });
    writeFileSync(HIDDEN_AGENTS_FILE, JSON.stringify([...set], null, 2), 'utf-8');
  } catch {}
}

function parseFrontmatter(raw) {
  if (!raw) return { meta: {}, body: '' };
  const match = /^---\r?\n([\s\S]*?)\r?\n---\r?\n?([\s\S]*)$/.exec(raw);
  if (!match) return { meta: {}, body: raw.trim() };
  const yaml = match[1];
  const body = match[2].trim();
  const meta = {};
  let currentKey = null;
  for (const line of yaml.split(/\r?\n/)) {
    const kv = /^([a-zA-Z0-9_-]+):\s*(.*)$/.exec(line);
    if (kv) {
      const k = kv[1];
      const v = kv[2].trim();
      if (v === '>-' || v === '|' || v === '') {
        currentKey = k;
        meta[k] = '';
      } else if (v.startsWith('[') && v.endsWith(']')) {
        meta[k] = v
          .slice(1, -1)
          .split(',')
          .map((s) => s.trim().replace(/^['"]|['"]$/g, ''))
          .filter(Boolean);
        currentKey = null;
      } else {
        meta[k] = v.replace(/^['"]|['"]$/g, '');
        currentKey = null;
      }
    } else if (currentKey && (line.startsWith('  ') || line.startsWith('\t'))) {
      meta[currentKey] = (meta[currentKey] ? meta[currentKey] + ' ' : '') + line.trim();
    }
  }
  return { meta, body };
}

function discoverSkills(activeWorkspaceDirs = []) {
  const skillsMap = new Map();

  const scanSkillsRoot = (rootDir, sourceLabel, category) => {
    for (const folder of safeReaddir(rootDir)) {
      const skillFile = join(rootDir, folder, 'SKILL.md');
      const raw = safeRead(skillFile);
      if (!raw) continue;
      const { meta, body } = parseFrontmatter(raw);
      const name = meta.name || folder;
      if (!skillsMap.has(name)) {
        skillsMap.set(name, {
          name,
          folder,
          description: meta.description || body.slice(0, 180) || 'Antigravity Skill',
          body: body || '',
          source: sourceLabel,
          category,
          path: skillFile,
          canDelete: category === 'global',
        });
      }
    }
  };

  // 1. Active conversation's project workspaces (.agents/skills & .agents/plugins/*/skills)
  for (const ws of activeWorkspaceDirs) {
    const projLabel = basename(ws);
    scanSkillsRoot(join(ws, '.agents', 'skills'), `Project: ${projLabel}`, 'project');
    const wsPluginsDir = join(ws, '.agents', 'plugins');
    for (const plug of safeReaddir(wsPluginsDir)) {
      scanSkillsRoot(join(wsPluginsDir, plug, 'skills'), `Project (${projLabel}/${plug})`, 'project');
    }
  }

  // 2. Global user skills
  scanSkillsRoot(GLOBAL_SKILLS_DIR, 'Global (~/.gemini/config/skills)', 'global');

  // 3. Scratch projects
  const scratchRoot = join(GEMINI_DIR, 'antigravity', 'scratch');
  for (const proj of safeReaddir(scratchRoot)) {
    scanSkillsRoot(join(scratchRoot, proj, '.agents', 'skills'), `Project: ${proj}`, 'project');
    const spRoot = join(scratchRoot, proj, '.agents', 'plugins');
    for (const plug of safeReaddir(spRoot)) {
      scanSkillsRoot(join(spRoot, plug, 'skills'), `Project (${proj}/${plug})`, 'project');
    }
  }

  // 4. Global plugins
  const pluginsRoot = join(CONFIG_DIR, 'plugins');
  for (const plug of safeReaddir(pluginsRoot)) {
    scanSkillsRoot(join(pluginsRoot, plug, 'skills'), `Plugin: ${plug}`, 'plugin');
  }

  // 5. Built-in skills
  scanSkillsRoot(join(GEMINI_DIR, 'antigravity', 'builtin', 'skills'), 'Built-in', 'builtin');

  return [...skillsMap.values()];
}

function readSwarmAt(appData, cId) {
  const swarmDir = join(appData, 'brain', cId, '.system_generated', 'swarm');
  const membersRaw = safeRead(join(swarmDir, 'members.json'));
  if (!membersRaw) return null;
  try {
    const parsed = JSON.parse(membersRaw);
    const boardRaw = safeRead(join(swarmDir, 'board.jsonl')) || '';
    const boardLines = boardRaw
      .split('\n')
      .filter(Boolean)
      .map((l) => {
        try {
          return JSON.parse(l);
        } catch {
          return null;
        }
      })
      .filter(Boolean);

    const memberEntries = Object.entries(parsed.members || {});
    return {
      convId: cId,
      title: parsed.title || `Swarm ${cId.slice(0, 8)}`,
      members: memberEntries.map(([mName, mObj]) => {
        const briefMsg = boardLines.find(
          (msg) => msg.agent === 'coordinator' && String(msg.text || '').includes(`@${mName}`)
        );
        return {
          name: mName,
          role: mObj.role || 'worker',
          model: mObj.model || '',
          conversation_id: mObj.conversation_id || '',
          killed: Boolean(mObj.killed),
          brief: briefMsg ? briefMsg.text : '',
        };
      }),
    };
  } catch {
    return null;
  }
}

function readSwarmForConversation(convId) {
  if (!convId || !CONV_ID_RE.test(convId)) return null;
  for (const appData of findAppDataDirs()) {
    const direct = readSwarmAt(appData, convId);
    if (direct) return direct;

    const brainRoot = join(appData, 'brain');
    for (const cand of safeReaddir(brainRoot)) {
      const sw = readSwarmAt(appData, cand);
      if (sw && sw.members.some((m) => m.conversation_id === convId)) {
        return sw;
      }
    }
  }
  return null;
}

function loadMarkdownAgentsFromDir(agentsDir, sourceLabel, scopeType, isChatAgent = false) {
  const list = [];
  for (const file of safeReaddir(agentsDir)) {
    if (!file.endsWith('.md')) continue;
    const fullPath = join(agentsDir, file);
    const raw = safeRead(fullPath);
    if (!raw) continue;
    const { meta, body } = parseFrontmatter(raw);
    const cleanBody = body.replace(/\n*## Назначенные скиллы[\s\S]*$/, '').trim();
    const slug = basename(file, '.md');
    list.push({
      id: scopeType === 'project_agent' ? `project:${slug}` : slug,
      slug,
      displayName: `@${slug}`,
      name: meta.name || slug,
      roleTitle: meta.description || 'Agent Template',
      model: meta.studio_model || meta.model || 'gemini-3.8-flash-medium',
      tools: Array.isArray(meta.tools)
        ? meta.tools
        : ['read_file', 'edit_file', 'write_file', 'run_command', 'manage_task'],
      skills: Array.isArray(meta.skills) ? meta.skills : [],
      persona: cleanBody,
      source: sourceLabel,
      scopeType,
      isChatAgent,
      canDelete: scopeType === 'global_template',
      path: fullPath,
      swarmStatus: null,
      subagentInfo: null,
    });
  }
  return list;
}

function discoverAgentsAndSwarms(currentConvId) {
  const hidden = getHiddenAgents();
  const convCtx = resolveConversationContext(currentConvId);
  const effectiveConvId = convCtx?.convId || currentConvId || '';
  const workspaceDirs = convCtx?.workspaceDirs || [];

  const chatAgents = [];
  const templateAgents = [];

  // 0. Main (orchestrator) agent of this conversation
  if (convCtx) {
    let persona = '';
    const projSkillNames = [];
    for (const ws of workspaceDirs) {
      for (const f of ['GEMINI.md', 'AGENTS.md']) {
        const raw = safeRead(join(ws, f));
        if (raw) persona += (persona ? '\n\n---\n\n' : '') + `# ${f}\n` + raw.trim().slice(0, 6000);
      }
      for (const folder of safeReaddir(join(ws, '.agents', 'skills'))) {
        if (existsSync(join(ws, '.agents', 'skills', folder, 'SKILL.md'))) projSkillNames.push(folder);
      }
      for (const plug of safeReaddir(join(ws, '.agents', 'plugins'))) {
        for (const folder of safeReaddir(join(ws, '.agents', 'plugins', plug, 'skills'))) {
          if (existsSync(join(ws, '.agents', 'plugins', plug, 'skills', folder, 'SKILL.md'))) projSkillNames.push(folder);
        }
      }
    }
    chatAgents.push({
      id: 'main:' + convCtx.convId,
      slug: 'main',
      displayName: '👑 ' + (convCtx.projectName || 'Main agent'),
      name: 'main',
      roleTitle: convCtx.projectName ? `Основной агент (оркестратор) проекта ${convCtx.projectName}` : 'Основной агент (оркестратор) этого чата',
      model: convCtx.orchestratorModel || 'gemini-3.8-flash-medium',
      tools: convCtx.mainTools.length ? convCtx.mainTools : ['read_file', 'write_file', 'edit_file', 'run_command', 'manage_task', 'search_web'],
      skills: [...new Set([...convCtx.mainSkills, ...projSkillNames])],
      persona: persona || 'Основной агент (оркестратор) этого чата. Правила проекта (GEMINI.md / AGENTS.md) не найдены.',
      source: '👑 Main agent',
      scopeType: 'chat_main',
      isChatAgent: true,
      canDelete: false,
      path: join(STUDIO_AGENTS_DIR, 'main.md'),
      swarmStatus: null,
      subagentInfo: null,
    });
  }

  // 1. Subagents spawned by Orchestrator / invoke_subagent in this conversation
  if (convCtx && convCtx.subagents.length > 0) {
    for (const sub of convCtx.subagents) {
      chatAgents.push(sub);
    }
  }

  // 2. Global saved templates (~/.gemini/config/plugins/*/agents/*.md)
  const pluginsRoot = join(CONFIG_DIR, 'plugins');
  for (const plug of safeReaddir(pluginsRoot)) {
    const loaded = loadMarkdownAgentsFromDir(
      join(pluginsRoot, plug, 'agents'),
      plug === 'agent-studio' ? '🌍 Template' : `Plugin: ${plug}`,
      'global_template',
      false
    );
    templateAgents.push(...loaded);
  }

  // 3. Project-scoped markdown agents (.agents/agents/*.md & .agents/plugins/*/agents/*.md)
  for (const ws of workspaceDirs) {
    const projName = basename(ws);
    chatAgents.push(
      ...loadMarkdownAgentsFromDir(join(ws, '.agents', 'agents'), `📁 ${projName}`, 'project_agent', true)
    );
    const wsPlugs = join(ws, '.agents', 'plugins');
    for (const plug of safeReaddir(wsPlugs)) {
      chatAgents.push(
        ...loadMarkdownAgentsFromDir(
          join(wsPlugs, plug, 'agents'),
          `📁 ${projName}/${plug}`,
          'project_agent',
          true
        )
      );
    }
  }

  // 4. Active Swarm members in this conversation (only if at least one worker is still alive)
  const rawSwarm = readSwarmForConversation(effectiveConvId);
  const hasLiveSwarmWorkers = rawSwarm
    ? rawSwarm.members.some((m) => m.role !== 'coordinator' && !m.killed)
    : false;
  const currentSwarm = hasLiveSwarmWorkers ? rawSwarm : null;
  if (currentSwarm) {
    for (const sm of currentSwarm.members) {
      if (sm.killed || hidden.has(sm.name)) continue;
      const matchingTpl = templateAgents.find(
        (a) => a.slug === sm.name || a.name === sm.name || a.name === `studio-${sm.name}`
      );
      chatAgents.push({
        id: `swarm:${sm.name}`,
        slug: sm.name,
        displayName: `@${sm.name}`,
        name: sm.name,
        roleTitle:
          matchingTpl?.roleTitle || (sm.role === 'coordinator' ? 'Swarm Coordinator' : 'Swarm Worker'),
        model: sm.model || matchingTpl?.model || 'gemini-3.8-flash-medium',
        tools:
          matchingTpl?.tools || [
            'read_file',
            'edit_file',
            'write_file',
            'run_command',
            'manage_task',
            'search_web',
          ],
        skills: matchingTpl?.skills ? [...matchingTpl.skills] : [],
        persona: sm.brief || matchingTpl?.persona || `Swarm member "${currentSwarm.title}" (${sm.name}).`,
        source: '🐝 Chat Swarm',
        scopeType: 'chat_swarm',
        isChatAgent: true,
        canDelete: false,
        path: join(STUDIO_AGENTS_DIR, `${sm.name}.md`),
        swarmStatus: {
          swarmTitle: currentSwarm.title,
          role: sm.role,
          liveModel: sm.model,
          brief: sm.brief,
        },
        subagentInfo: null,
      });
    }
  }

  const agents = [...chatAgents, ...templateAgents];
  const activeChatMeta = {
    requestedConversationId: currentConvId || '',
    resolvedConversationId: effectiveConvId,
    focusedSubagentId: convCtx?.focusedSubagentId || '',
    projectName: convCtx?.projectName || '',
    chatTitle: convCtx?.chatTitle || '',
    orchestratorModel: convCtx?.orchestratorModel || '',
    subagentCount: convCtx?.subagents?.length || 0,
    swarmCount: currentSwarm ? currentSwarm.members.filter((m) => !m.killed).length : 0,
    chatAgentsCount: chatAgents.length,
    templateAgentsCount: templateAgents.length,
    workspaceDirs,
  };

  return { agents, latestSwarm: currentSwarm, activeChatMeta };
}

function decodePayload(data) {
  if (!data || !data.payload) return null;
  try {
    const jsonStr = Buffer.from(String(data.payload), 'base64').toString('utf-8');
    return JSON.parse(jsonStr);
  } catch {
    return null;
  }
}

const app = new SidecarApp();

app.page('/', () => readFileSync(join(__dirname, 'index.html'), 'utf-8'));

app.api(
  '/api/state',
  (data) => {
    const convId = (data && data.conversationId) || app.config?.conversationId || '';
    const { agents, latestSwarm, activeChatMeta } = discoverAgentsAndSwarms(convId);
    const skills = discoverSkills(activeChatMeta.workspaceDirs);
    const presets = getPresets();
    const settings = getSettings();
    const recentChats = listRecentMultiAgentConversations();
    return {
      ok: true,
      conversationId: convId,
      activeChatMeta,
      recentChats,
      skills,
      agents,
      latestSwarm,
      presets,
      settings,
    };
  },
  'GET'
);

app.api(
  '/api/save-settings',
  (data) => {
    const p = decodePayload(data);
    if (!p) return { ok: false };
    const next = saveSettings(p);
    return { ok: true, settings: next };
  },
  'GET'
);

app.api(
  '/api/save-presets',
  (data) => {
    const p = decodePayload(data);
    if (!p || !Array.isArray(p.presets)) return { ok: false, error: 'Invalid presets list' };
    const clean = p.presets
      .map((item, idx) => ({
        id: String(item.id || `preset-${idx + 1}`),
        label: String(item.label || 'Preset').trim(),
        roleTitle: String(item.roleTitle || '').trim(),
        persona: String(item.persona || '').trim(),
      }))
      .filter((item) => item.label);
    savePresets(clean);
    return {
      ok: true,
      presets: clean,
    };
  },
  'GET'
);

app.api(
  '/api/save-agent',
  (data) => {
    const p = decodePayload(data);
    if (!p || (!p.slug && !p.id)) return { ok: false, error: 'Invalid agent data' };
    const rawSlug = String(p.slug || p.id).replace(/^(subagent|swarm|project):/, '');
    const slug = slugify(rawSlug, 'custom-agent');

    const hidden = getHiddenAgents();
    if (hidden.has(slug)) {
      hidden.delete(slug);
      saveHiddenAgents(hidden);
    }

    mkdirSync(STUDIO_AGENTS_DIR, { recursive: true });
    const agentName = slug.startsWith('studio-') ? slug : `studio-${slug}`;
    const toolsList = Array.isArray(p.tools) && p.tools.length > 0 ? p.tools : ['read_file'];
    const skillsList = Array.isArray(p.skills) ? p.skills : [];
    const desc = String(p.roleTitle || p.displayName || 'Custom Agent').replace(/\r?\n/g, ' ').trim();
    const model = String(p.model || 'gemini-3.8-flash-medium').trim();
    const persona = String(p.persona || '').trim();

    let skillsBlock = '';
    if (skillsList.length > 0) {
      skillsBlock =
        '\n\n## Назначенные скиллы\nПри выполнении задач своей роли обязательно используй следующие скиллы:\n' +
        skillsList.map((s) => `- \`${s}\``).join('\n') +
        '\n';
    }

    const content = [
      '---',
      `name: ${agentName}`,
      `description: ${desc}`,
      'subagent: true',
      'mainAgent: false',
      `tools: [${toolsList.join(', ')}]`,
      `skills: [${skillsList.join(', ')}]`,
      `studio_model: ${model}`,
      '---',
      '',
      persona + skillsBlock,
    ].join('\n');

    const targetPath = join(STUDIO_AGENTS_DIR, `${slug}.md`);
    writeFileSync(targetPath, content, 'utf-8');

    return {
      ok: true,
      savedPath: targetPath,
      id: slug,
    };
  },
  'GET'
);

app.api(
  '/api/delete-agent',
  (data) => {
    const p = decodePayload(data);
    if (!p || (!p.slug && !p.id)) return { ok: false, error: 'Missing agent ID' };
    const rawSlug = String(p.slug || p.id).replace(/^(subagent|swarm|project):/, '');
    const slug = slugify(rawSlug, '');

    const candidates = [p.path, slug ? join(STUDIO_AGENTS_DIR, `${slug}.md`) : ''].filter(Boolean);
    let deletedFile = false;
    for (const file of candidates) {
      try {
        if (existsSync(file) && String(file).startsWith(CONFIG_DIR)) {
          unlinkSync(file);
          deletedFile = true;
        }
      } catch {}
    }

    if (slug) {
      const hidden = getHiddenAgents();
      hidden.add(slug);
      saveHiddenAgents(hidden);
    }

    return {
      ok: true,
      deleted: deletedFile,
      id: slug,
    };
  },
  'GET'
);

app.api(
  '/api/create-skill',
  (data) => {
    const p = decodePayload(data);
    if (!p || !p.name) return { ok: false, error: 'Missing skill name' };
    const slug = slugify(p.name, '');
    if (!slug) return { ok: false, error: 'Invalid skill name' };

    const skillDir = join(GLOBAL_SKILLS_DIR, slug);
    mkdirSync(skillDir, { recursive: true });
    const desc = String(p.description || 'Custom skill').replace(/\r?\n/g, ' ').trim();
    const body = String(p.instructions || '# Instructions\nDescribe the workflow steps.').trim();

    const content = ['---', `name: ${slug}`, 'description: >-', `  ${desc}`, '---', '', body, ''].join('\n');
    const skillPath = join(skillDir, 'SKILL.md');
    writeFileSync(skillPath, content, 'utf-8');

    return {
      ok: true,
      name: slug,
      savedPath: skillPath,
    };
  },
  'GET'
);

app.api(
  '/api/save-skill',
  (data) => {
    const p = decodePayload(data);
    if (!p || !p.name) return { ok: false, error: 'Missing skill name' };
    const slug = slugify(p.folder || p.name, 'custom-skill');
    const desc = String(p.description || 'Antigravity Skill').replace(/\r?\n/g, ' ').trim();
    const body = String(p.body || '').trim();

    const content = ['---', `name: ${p.name}`, 'description: >-', `  ${desc}`, '---', '', body, ''].join('\n');

    let targetPath = p.path;
    let isOverride = false;
    if (!targetPath || p.category === 'builtin' || String(targetPath).includes('/builtin/skills/')) {
      const overrideDir = join(GLOBAL_SKILLS_DIR, slug);
      mkdirSync(overrideDir, { recursive: true });
      targetPath = join(overrideDir, 'SKILL.md');
      isOverride = true;
    } else {
      mkdirSync(dirname(targetPath), { recursive: true });
    }

    writeFileSync(targetPath, content, 'utf-8');
    return {
      ok: true,
      name: p.name,
      savedPath: targetPath,
      isOverride,
    };
  },
  'GET'
);

app.api(
  '/api/delete-skill',
  (data) => {
    const p = decodePayload(data);
    if (!p || !p.folder) return { ok: false, error: 'Missing skill folder' };
    const slug = slugify(p.folder, '');
    const targetDir = join(GLOBAL_SKILLS_DIR, slug);
    if (slug && existsSync(targetDir)) {
      rmSync(targetDir, { recursive: true, force: true });
      return { ok: true, deleted: true };
    }
    return { ok: false, error: 'Only custom global skills can be deleted' };
  },
  'GET'
);

app.run();

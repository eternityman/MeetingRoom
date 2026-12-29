import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import {
  CHAT_ENGINE_PRESETS,
  CHAT_PROVIDERS,
  DEFAULT_MODELS,
  PROVIDER_LABELS,
} from './config.mjs';
import { detectLocalProviderModels, extractSource, findAgyBin } from './idesources.mjs';
import { createLLM } from './llm.mjs';
import { createMockLLM } from './mock.mjs';
import { getMeetingSkill, listMeetingSkills } from './skills.mjs';

const execFileAsync = promisify(execFile);
const VALID_STATUSES = new Set(['discussing', 'spec_ready', 'implementing', 'verified']);
const VALID_TASK_STATUSES = new Set(['todo', 'running', 'reviewing', 'done']);
const TARGETS = new Set(['primary', 'peer', 'both', 'judge']);
const MAX_TEXT = 24000;
const MAX_MESSAGES = 300;
const now = () => new Date().toISOString();
const str = v => String(v ?? '').trim();

const DEFAULT_PRIMARY_ROLE = {
  roleName: '主方案架构师',
  rolePrompt: '负责给出清晰、可落地、结构化的技术或产品方案，明确取舍、改动范围与实施步骤。',
};
const DEFAULT_PEER_ROLE = {
  roleName: '风险与漏洞审查官',
  rolePrompt: '负责从真实代码与业务逻辑出发做风险把控与漏洞排查，重点关注：逻辑漏洞、边界条件、并发与状态一致性、安全及回归风险，以及与目标工作区源码不符的假设。不要为了挑刺而挑刺——若主方案合理且无阻塞隐患，应直接明确「无阻塞漏洞，可放行」；发现问题时按「阻塞漏洞 / 边界风险 / 可选建议」分级列出。',
};
const DEFAULT_JUDGE_ROLE = {
  roleName: '中立裁判与总结者',
  rolePrompt: '以中立视角帮人类决策者快速梳理双方讨论，用极简中文输出关键结论、已达成共识、核心分歧与待拍板选项，绝不重复长篇大论。',
};

function mergeModelList(primary = [], fallback = []) {
  const seen = new Set();
  const out = [];
  for (const item of [...primary, ...fallback]) {
    const entry = typeof item === 'string' ? { id: item, label: item } : item;
    if (!entry?.id || seen.has(entry.id)) continue;
    seen.add(entry.id);
    out.push({ id: entry.id, label: entry.label || entry.id });
  }
  return out;
}

let agyModelsCache = { at: 0, list: [] };

async function detectAntigravityModels(cfg) {
  if (cfg?.mock) return [];
  if (Date.now() - agyModelsCache.at < 300_000 && agyModelsCache.list.length) return agyModelsCache.list;
  const bin = cfg?.agyBin || findAgyBin({ env: cfg?.env || process.env });
  if (!bin) return [];
  try {
    const useShell = process.platform === 'win32' && /\.(cmd|bat|ps1)$/i.test(bin);
    const { stdout } = await execFileAsync(bin, ['models'], { timeout: 6000, windowsHide: true, shell: useShell });
    const list = [];
    for (const raw of String(stdout || '').split(/\r?\n/)) {
      const m = raw.match(/^([a-z0-9._-]+)\t+(.+)$/i);
      if (m) list.push({ id: m[1].trim(), label: `${m[2].trim()} (${m[1].trim()})` });
    }
    if (list.length) agyModelsCache = { at: Date.now(), list };
    return list;
  } catch {
    return agyModelsCache.list;
  }
}

export async function modelOptionsFor(cfg) {
  const local = detectLocalProviderModels(cfg?.env?.MR_HOME ? { home: cfg.env.MR_HOME } : {});
  const agyLive = await detectAntigravityModels(cfg);
  return {
    antigravity: mergeModelList(agyLive, CHAT_ENGINE_PRESETS.antigravity),
    kimicode: mergeModelList(local.kimicode, CHAT_ENGINE_PRESETS.kimicode),
    'claude-cli': mergeModelList(CHAT_ENGINE_PRESETS['claude-cli']),
    codex: mergeModelList(CHAT_ENGINE_PRESETS.codex),
    workbuddy: mergeModelList(local.workbuddy, CHAT_ENGINE_PRESETS.workbuddy),
    anthropic: mergeModelList(CHAT_ENGINE_PRESETS.anthropic),
    openai: mergeModelList(CHAT_ENGINE_PRESETS.openai),
    ollama: mergeModelList(CHAT_ENGINE_PRESETS.ollama),
  };
}

function normalizeParticipant(input = {}, fallback = {}) {
  const provider = CHAT_PROVIDERS.includes(str(input.provider)) ? str(input.provider) : (fallback.provider || 'antigravity');
  const model = str(input.model) || (input.provider && input.provider !== fallback.provider ? DEFAULT_MODELS[provider] : (fallback.model || DEFAULT_MODELS[provider]));
  return {
    provider,
    model,
    baseUrl: str(input.baseUrl ?? fallback.baseUrl ?? ''),
    roleName: str(input.roleName ?? fallback.roleName ?? '').slice(0, 40) || fallback.roleName || '评审专家',
    rolePrompt: str(input.rolePrompt ?? fallback.rolePrompt ?? '').slice(0, 1000) || fallback.rolePrompt || '',
    cliSessionId: str(input.cliSessionId ?? fallback.cliSessionId ?? ''),
  };
}

function responseText(res) {
  return (res?.content || []).filter(b => b?.type === 'text').map(b => b.text).join('\n').trim();
}

export async function inspectWorkspaceGit(workspace) {
  const ws = str(workspace);
  if (!ws) return { configured: false, exists: false, isGit: false };
  const exists = fs.existsSync(ws) && fs.statSync(ws).isDirectory();
  if (!exists) return { configured: true, exists: false, isGit: false, path: ws };
  const opts = { cwd: ws, timeout: 4000, windowsHide: true };
  try {
    await execFileAsync('git', ['rev-parse', '--git-dir'], opts);
  } catch {
    return { configured: true, exists: true, isGit: false, path: ws };
  }
  try {
    const [{ stdout: statusOut }, { stdout: logOut }] = await Promise.all([
      execFileAsync('git', ['status', '--short'], opts),
      execFileAsync('git', ['log', '-1', '--pretty=format:%h %s (%cr)'], opts).catch(() => ({ stdout: '' })),
    ]);
    let branchOut = '';
    try {
      ({ stdout: branchOut } = await execFileAsync('git', ['symbolic-ref', '--short', '-q', 'HEAD'], opts));
    } catch {
      ({ stdout: branchOut } = await execFileAsync('git', ['rev-parse', '--short', 'HEAD'], opts).catch(() => ({ stdout: '未知分支' })));
    }
    const dirtyLines = statusOut.split(/\r?\n/).map(l => l.trim()).filter(Boolean);
    return {
      configured: true,
      exists: true,
      isGit: true,
      path: ws,
      branch: branchOut.trim() || '未知分支',
      dirtyCount: dirtyLines.length,
      dirtyFiles: dirtyLines.slice(0, 12),
      lastCommit: logOut.trim(),
    };
  } catch {
    return { configured: true, exists: true, isGit: false, path: ws };
  }
}

export function buildHandoffPrompt(room, savedPath = '') {
  const ws = room.workspace || '（未绑定本地工作区，请先确认目标仓库）';
  const loc = savedPath
    ? `请阅读已落盘的执行规格文档：\`${savedPath}\``
    : '请按以下已确认的执行规格（Consensus Spec）实施修改：';
  return [
    `目标工作区：\`${ws}\``,
    loc,
    '',
    '执行要求：',
    '1. 严格在目标工作区范围内修改代码，不修改规格之外的无关模块。',
    '2. 实施完成后运行规格中要求的所有测试与验证。',
    '3. 汇报实际修改的文件列表、关键 diff 摘要与测试结果；如果某项未完成或受阻，请如实说明，不要把方案文档当成已实施。',
    ...(savedPath ? [] : ['', '---', '', room.spec?.markdown || '']),
  ].join('\n');
}

function slugifyTitle(title) {
  const date = new Date().toISOString().slice(0, 10);
  const clean = str(title).replace(/[\\/:*?"<>|\s]+/g, '-').replace(/^-+|-+$/g, '').slice(0, 40) || 'consensus';
  return `${date}-${clean}.md`;
}

export function createRoomRoutes({ store, cfg, httpErr, readJson, llmFactory }) {
  const running = new Set();

  function defaultJudgeConfig() {
    return normalizeParticipant({}, {
      provider: cfg.defaultJudgeProvider || 'antigravity',
      model: cfg.defaultJudgeModel || DEFAULT_MODELS.antigravity,
      ...DEFAULT_JUDGE_ROLE,
    });
  }

  function withJudge(room) {
    if (!room) return room;
    if (!room.judge) room.judge = defaultJudgeConfig();
    if (!room.skillId) room.skillId = 'general';
    if (!Array.isArray(room.tasks)) {
      room.tasks = [];
      if (str(room.spec?.markdown)) {
        const tId = `t_${Date.now().toString(36)}_${crypto.randomBytes(2).toString('hex')}`;
        room.tasks.push({
          id: tId,
          title: 'Task #1 · 主规格实施',
          status: room.status === 'verified' ? 'done' : room.status === 'implementing' ? 'running' : 'todo',
          specMarkdown: room.spec.markdown || '',
          savedPath: room.spec.savedPath || '',
          handoffPrompt: room.spec.handoffPrompt || '',
          sourceMessageIds: Array.isArray(room.spec.sourceMessageIds) ? [...room.spec.sourceMessageIds] : [],
          executor: 'primary',
          createdAt: room.spec.updatedAt || room.createdAt || now(),
          updatedAt: room.spec.updatedAt || now(),
        });
        room.activeTaskId = tId;
      } else {
        room.activeTaskId = '';
      }
    }
    if (room.activeTaskId && !room.tasks.some(t => t.id === room.activeTaskId)) {
      room.activeTaskId = room.tasks[room.tasks.length - 1]?.id || '';
    }
    for (const t of room.tasks) {
      if (!Array.isArray(t.selectedMessageIds)) {
        t.selectedMessageIds = Array.isArray(t.sourceMessageIds) ? [...t.sourceMessageIds] : [];
      }
    }
    return room;
  }

  function syncDecisionsFromTask(room, task) {
    const idSet = new Set(Array.isArray(task?.selectedMessageIds) ? task.selectedMessageIds : []);
    for (const m of room.messages || []) {
      if (!['primary', 'peer', 'judge'].includes(m.role)) continue;
      const on = idSet.has(m.id);
      m.decision = on;
      if (!on) m.decisionAt = null;
      else if (!m.decisionAt) m.decisionAt = now();
    }
  }

  function ensureActiveTask(room, { taskId = '', defaultTitle = '' } = {}) {
    withJudge(room);
    let task = taskId ? room.tasks.find(t => t.id === taskId) : room.tasks.find(t => t.id === room.activeTaskId);
    if (!task) {
      const idx = room.tasks.length + 1;
      const tId = `t_${Date.now().toString(36)}_${crypto.randomBytes(2).toString('hex')}`;
      task = {
        id: tId,
        title: str(defaultTitle).slice(0, 80) || `Task #${idx} · ${idx === 1 ? '主规格实施' : '增量任务'}`,
        status: 'todo',
        specMarkdown: '',
        savedPath: '',
        handoffPrompt: '',
        sourceMessageIds: [],
        selectedMessageIds: (room.messages || []).filter(m => m.decision && !m.error).map(m => m.id),
        executor: 'primary',
        createdAt: now(),
        updatedAt: now(),
      };
      room.tasks.push(task);
    }
    room.activeTaskId = task.id;
    return task;
  }

  function mirrorTaskToSpec(room, task) {
    if (!task) return;
    room.spec = {
      markdown: task.specMarkdown || '',
      updatedAt: task.updatedAt || now(),
      savedPath: task.savedPath || '',
      handoffPrompt: task.handoffPrompt || '',
      sourceMessageIds: Array.isArray(task.sourceMessageIds) ? [...task.sourceMessageIds] : [],
    };
  }

  function clientFor(participant) {
    if (llmFactory) return llmFactory(participant);
    if (cfg.mock) return createMockLLM(`${participant.roleName} · ${PROVIDER_LABELS[participant.provider] || participant.provider}`);
    const { provider, model, baseUrl } = participant;
    if (['antigravity', 'kimicode', 'claude-cli', 'codex'].includes(provider)) {
      return createLLM({ ...cfg, chatProvider: provider, chatModel: model });
    }
    if (provider === 'workbuddy') {
      const source = extractSource('workbuddy', { home: cfg.env?.MR_HOME, env: cfg.env || process.env });
      const base = baseUrl || source?.baseUrl;
      if (!base) throw httpErr('请先配置 WorkBuddy 接口地址，或填写该参会者的 Base URL', 400);
      if (!model) throw httpErr('请填写 WorkBuddy 模型 ID', 400);
      return createLLM({ ...cfg, chatProvider: 'openai', chatBaseUrl: base, chatApiKey: source?.apiKey || cfg.chatApiKey || cfg.apiKey || '', chatModel: model });
    }
    if (provider === 'ollama') {
      return createLLM({ ...cfg, chatProvider: 'openai', chatBaseUrl: baseUrl || 'http://127.0.0.1:11434', chatApiKey: '', chatModel: model });
    }
    if (provider === 'openai') {
      const base = baseUrl || cfg.chatBaseUrl;
      if (!base) throw httpErr('请填写 OpenAI 兼容接口的 Base URL（或在全局配置中设置）', 400);
      return createLLM({ ...cfg, chatProvider: 'openai', chatBaseUrl: base, chatApiKey: cfg.chatApiKey || cfg.apiKey || '', chatModel: model });
    }
    if (!cfg.baseUrl || !cfg.apiKey) throw httpErr('使用 Anthropic API 需要在设置中配置 baseUrl 与 apiKey', 400);
    return createLLM({ ...cfg, chatProvider: 'anthropic', chatModel: model });
  }

  function buildHistoryMessages(room, selfRole, onlyIds = null) {
    let msgs = (room.messages || []).filter(m => !m.error && (m.text || m.images?.length));
    if (Array.isArray(onlyIds) && onlyIds.length) {
      const idSet = new Set(onlyIds);
      msgs = msgs.filter(m => idSet.has(m.id));
    } else {
      msgs = msgs.slice(-24);
    }
    return msgs.map(m => {
      const isSelf = m.role === selfRole;
      const prefix = m.role === 'user'
        ? ''
        : m.role === 'system'
          ? '[研讨室系统记录]\n'
          : isSelf
            ? ''
            : `[${m.label || (m.role === 'primary' ? room.primary.roleName : m.role === 'peer' ? room.peer.roleName : (room.judge?.roleName || '裁判'))}的发言]\n`;
      if (m.role === 'user' && m.images?.length) {
        const blocks = [];
        if (m.text) blocks.push({ type: 'text', text: m.text });
        for (const img of m.images) {
          let data = '';
          try {
            if (img.localPath && fs.existsSync(img.localPath)) {
              data = fs.readFileSync(img.localPath).toString('base64');
            }
          } catch { /* ignore */ }
          blocks.push({
            type: 'image',
            localPath: img.localPath || '',
            source: { type: 'base64', media_type: img.mime || 'image/png', data },
          });
        }
        return { role: 'user', content: blocks };
      }
      return {
        role: isSelf ? 'assistant' : 'user',
        content: `${prefix}${m.text}`,
      };
    });
  }

  async function askParticipant(room, roleKey, { judgeBrief = false, briefScope = 'all', briefMessageIds = null } = {}) {
    withJudge(room);
    const p = room[roleKey];
    const llm = clientFor(p);
    const label = `${p.roleName}（${PROVIDER_LABELS[p.provider] || p.provider}）`;
    const workspaceHint = room.workspace
      ? `本次议题绑定的目标本地工作区：${room.workspace}（你的只读工作目录已指向该路径，需要核实代码时请直接读取真实文件，不要猜测）。`
      : '本次议题未绑定本地代码目录，属于纯方案/产品讨论。';
    const isJudgeBrief = roleKey === 'judge' && judgeBrief;
    const scopeDesc = briefScope === 'latest'
      ? '本次只需聚焦**最新一条 AI 发言**，帮决策者快速提炼它的核心结论、关键问题与建议动作。'
      : briefScope === 'picked'
        ? '本次只需聚焦**用户手动挑选的这几条发言**，帮决策者对比核心观点、提炼共同结论与分歧。'
        : '本次需要通览**当前会话的全部讨论**，帮决策者梳理整体进展、共识、分歧与待拍板项。';
    const system = isJudgeBrief
      ? [
          'MODE:meetingroom-judge-brief',
          `你是独立研讨室 MeetingRoom 中的「${p.roleName}」（引擎：${PROVIDER_LABELS[p.provider] || p.provider}，模型：${p.model || 'default'}）。`,
          `当前议题：《${room.title}》${room.description ? `\n议题背景：${room.description}` : ''}`,
          `你的职责定位：${p.rolePrompt || DEFAULT_JUDGE_ROLE.rolePrompt}`,
          scopeDesc,
          '请输出一份**专门给人看的极简决策简报**：',
          '1. 严格控制总字数在 **300~550 字**以内，绝不要复述大段技术细节或贴代码块。',
          '2. 必须严格按以下 4 个小节输出：',
          '   - **一句话结论**：核心结论或当前状态（1~2 句话）。',
          '   - **核心要点 / 已达成共识**：3~5 条短句（每条不超过 1 行）。',
          '   - **关键分歧 / 阻断风险**：只列真正影响决策的冲突或问题（若无直接写「无重大风险」）。',
          '   - **建议下一步 / 需要你拍板**：列出 1~3 个清晰选项并给出你的中立推荐。',
          '3. 处于只读模式，不要修改代码、不要假装跑过测试。',
        ].join('\n')
      : [
          'MODE:meetingroom',
          `你是独立研讨室 MeetingRoom 中的「${p.roleName}」（引擎：${PROVIDER_LABELS[p.provider] || p.provider}，模型：${p.model || 'default'}）。`,
          `当前议题：《${room.title}》${room.description ? `\n议题背景：${room.description}` : ''}`,
          workspaceHint,
          `你的职责定位：${p.rolePrompt || '给出客观、有证据的分析与建议。'}`,
          getMeetingSkill(room.skillId).prompt || '',
          '你处于严格只读研讨模式：绝对不要修改代码、不要假装已经实施或跑过测试。用中文简洁回答，明确赞同点、异议、风险与可验证的下一步。',
        ].filter(Boolean).join('\n');

    const historyMsgs = isJudgeBrief && Array.isArray(briefMessageIds) && briefMessageIds.length
      ? buildHistoryMessages(room, roleKey, briefMessageIds)
      : buildHistoryMessages(room, roleKey);
    const res = await llm.chat({
      system,
      messages: historyMsgs,
      conversationId: !isJudgeBrief && ['antigravity', 'kimicode'].includes(p.provider) ? (p.cliSessionId || '') : '',
      mode: ['antigravity', 'kimicode'].includes(p.provider) ? 'plan' : '',
      cwd: room.workspace || '',
    });
    const text = responseText(res);
    if (!text) throw new Error(`${label} 未返回文字内容`);
    const briefTag = briefScope === 'latest' ? '最近一条简报' : briefScope === 'picked' ? '精选发言简报' : '全局决策简报';
    return {
      text,
      provider: p.provider,
      model: res?.model || p.model,
      label: isJudgeBrief ? `${p.roleName} · ${briefTag}（${PROVIDER_LABELS[p.provider] || p.provider}）` : label,
      cliSessionId: !isJudgeBrief && ['antigravity', 'kimicode'].includes(p.provider) ? (res?.conversationId || p.cliSessionId || '') : '',
    };
  }

  return [
    ['GET', /^\/api\/meta$/, async () => {
      const spritesDir = path.join(cfg.root, 'public', 'sprites');
      const availableSprites = {};
      try {
        if (fs.existsSync(spritesDir)) {
          for (const f of fs.readdirSync(spritesDir).filter(x => x.endsWith('.png'))) {
            const id = f.replace(/\.png$/i, '').toLowerCase();
            let cols = 4;
            const rows = 5;
            try {
              const fd = fs.openSync(path.join(spritesDir, f), 'r');
              const hdr = Buffer.alloc(24);
              fs.readSync(fd, hdr, 0, 24, 0);
              fs.closeSync(fd);
              if (hdr.toString('ascii', 1, 4) === 'PNG') {
                const w = hdr.readUInt32BE(16);
                const h = hdr.readUInt32BE(20);
                if (w > 0 && h > 0) cols = Math.max(2, Math.round(w / (h / rows)));
              }
            } catch { /* fallback 4 */ }
            availableSprites[id] = { cols, rows };
          }
        }
      } catch { /* ignore */ }
      return {
        mock: cfg.mock,
        availableSprites,
        providers: CHAT_PROVIDERS.map(id => ({ id, label: PROVIDER_LABELS[id] })),
        skills: listMeetingSkills().map(({ id, name, icon, description }) => ({ id, name, icon, description })),
        modelOptions: await modelOptionsFor(cfg),
        defaults: {
          primary: { provider: cfg.defaultPrimaryProvider, model: cfg.defaultPrimaryModel, ...DEFAULT_PRIMARY_ROLE },
          peer: { provider: cfg.defaultPeerProvider, model: cfg.defaultPeerModel, ...DEFAULT_PEER_ROLE },
          judge: defaultJudgeConfig(),
        },
      };
    }],

    ['GET', /^\/api\/rooms$/, async () => ({ rooms: store.list() })],

    ['POST', /^\/api\/rooms$/, async ({ req }) => {
      const b = await readJson(req);
      const title = str(b.title).slice(0, 120) || `未命名议题 ${new Date().toISOString().slice(5, 16).replace('T', ' ')}`;
      const workspace = str(b.workspace);
      const id = `rm_${Date.now().toString(36)}_${crypto.randomBytes(3).toString('hex')}`;
      const room = {
        id,
        title,
        description: str(b.description).slice(0, 2000),
        workspace,
        status: 'discussing',
        skillId: getMeetingSkill(str(b.skillId) || 'general').id,
        category: str(b.category).slice(0, 30),
        archived: false,
        pinned: false,
        primary: normalizeParticipant(b.primary, { provider: cfg.defaultPrimaryProvider, model: cfg.defaultPrimaryModel, ...DEFAULT_PRIMARY_ROLE }),
        peer: normalizeParticipant(b.peer, { provider: cfg.defaultPeerProvider, model: cfg.defaultPeerModel, ...DEFAULT_PEER_ROLE }),
        judge: normalizeParticipant(b.judge, defaultJudgeConfig()),
        messages: [],
        tasks: [],
        activeTaskId: '',
        spec: { markdown: '', updatedAt: '', savedPath: '', handoffPrompt: '', sourceMessageIds: [] },
        createdAt: now(),
        updatedAt: now(),
      };
      await store.mutate(s => { s.rooms.unshift(room); });
      const git = await inspectWorkspaceGit(room.workspace);
      return { room, git };
    }],

    ['GET', /^\/api\/rooms\/([^/]+)$/, async ({ m }) => {
      const room = withJudge(store.get(m[1]));
      if (!room) throw httpErr('研讨室不存在', 404);
      const git = await inspectWorkspaceGit(room.workspace);
      return { room, git, busy: running.has(room.id) };
    }],

    ['PATCH', /^\/api\/rooms\/([^/]+)$/, async ({ req, m }) => {
      const b = await readJson(req);
      const room = await store.updateRoom(m[1], r => {
        if (b.title !== undefined) r.title = str(b.title).slice(0, 120) || r.title;
        if (b.description !== undefined) r.description = str(b.description).slice(0, 2000);
        if (b.workspace !== undefined) {
          const nextWs = str(b.workspace);
          if (nextWs !== r.workspace) {
            r.workspace = nextWs;
            // 切换工作区时重置 CLI 会话，避免旧工作区上下文污染
            r.primary.cliSessionId = '';
            r.peer.cliSessionId = '';
            if (r.judge) r.judge.cliSessionId = '';
          }
        }
        if (b.status !== undefined) {
          if (!VALID_STATUSES.has(b.status)) throw httpErr('无效的研讨室状态', 400);
          r.status = b.status;
        }
        if (b.skillId !== undefined) r.skillId = getMeetingSkill(str(b.skillId) || 'general').id;
        if (b.activeTaskId !== undefined) {
          withJudge(r);
          const found = r.tasks.find(t => t.id === str(b.activeTaskId));
          if (found) {
            r.activeTaskId = found.id;
            mirrorTaskToSpec(r, found);
            syncDecisionsFromTask(r, found);
          }
        }
        if (b.category !== undefined) r.category = str(b.category).slice(0, 30);
        if (b.archived !== undefined) r.archived = !!b.archived;
        if (b.pinned !== undefined) r.pinned = !!b.pinned;
        if (b.primary && typeof b.primary === 'object') {
          const prev = r.primary;
          const next = normalizeParticipant(b.primary, prev);
          if (next.provider !== prev.provider || next.model !== prev.model) next.cliSessionId = '';
          r.primary = next;
        }
        if (b.peer && typeof b.peer === 'object') {
          const prev = r.peer;
          const next = normalizeParticipant(b.peer, prev);
          if (next.provider !== prev.provider || next.model !== prev.model) next.cliSessionId = '';
          r.peer = next;
        }
        if (b.judge && typeof b.judge === 'object') {
          const prev = r.judge || defaultJudgeConfig();
          const next = normalizeParticipant(b.judge, prev);
          if (next.provider !== prev.provider || next.model !== prev.model) next.cliSessionId = '';
          r.judge = next;
        } else if (!r.judge) {
          r.judge = defaultJudgeConfig();
        }
      });
      const git = await inspectWorkspaceGit(room.workspace);
      return { room, git };
    }],

    ['DELETE', /^\/api\/rooms\/([^/]+)$/, async ({ m }) => {
      await store.mutate(s => {
        const idx = s.rooms.findIndex(r => r.id === m[1]);
        if (idx < 0) throw httpErr('研讨室不存在', 404);
        s.rooms.splice(idx, 1);
      });
      return { ok: true };
    }],

    ['POST', /^\/api\/rooms\/([^/]+)\/uploads$/, async ({ req, m }) => {
      const room = store.get(m[1]);
      if (!room) throw httpErr('研讨室不存在', 404);
      const b = await readJson(req, 15 * 1024 * 1024);
      const dataUrl = str(b.dataUrl);
      const match = dataUrl.match(/^data:(image\/(?:png|jpeg|jpg|webp|gif));base64,(.+)$/i);
      if (!match) throw httpErr('仅支持 PNG/JPG/WEBP/GIF 图片的 base64 上传', 400);
      const mime = match[1].toLowerCase() === 'image/jpg' ? 'image/jpeg' : match[1].toLowerCase();
      const ext = mime.split('/')[1] === 'jpeg' ? 'jpg' : mime.split('/')[1];
      const buf = Buffer.from(match[2], 'base64');
      if (buf.length > 10 * 1024 * 1024) throw httpErr('单张图片不能超过 10MB', 400);
      const fileId = `img_${Date.now().toString(36)}_${crypto.randomBytes(3).toString('hex')}.${ext}`;
      const localPath = path.join(store.uploadsDir, fileId);
      fs.writeFileSync(localPath, buf);
      return {
        image: {
          id: fileId,
          name: str(b.name).slice(0, 80) || fileId,
          mime,
          url: `/api/uploads/${fileId}`,
          localPath,
        },
      };
    }],

    ['POST', /^\/api\/rooms\/([^/]+)\/messages$/, async ({ req, m }) => {
      const id = m[1];
      if (running.has(id)) throw httpErr('当前研讨室正在等待 AI 回复，请稍候', 409);
      const b = await readJson(req);
      const text = str(b.text).slice(0, MAX_TEXT);
      const images = Array.isArray(b.images) ? b.images.slice(0, 4) : [];
      const target = TARGETS.has(str(b.target)) ? str(b.target) : 'both';
      if (!text && !images.length) throw httpErr('请输入发言内容或附带截图', 400);

      running.add(id);
      try {
        const userMsg = {
          id: `m_${Date.now().toString(36)}_${crypto.randomBytes(3).toString('hex')}`,
          role: 'user',
          text,
          images,
          at: now(),
        };
        let room = await store.updateRoom(id, r => {
          r.messages.push(userMsg);
          if (r.messages.length > MAX_MESSAGES) r.messages.splice(0, r.messages.length - MAX_MESSAGES);
        });

        const errors = [];
        const sequence = target === 'both' ? ['primary', 'peer'] : [target];
        for (const roleKey of sequence) {
          try {
            const reply = await askParticipant(room, roleKey);
            room = await store.updateRoom(id, r => {
              if (reply.cliSessionId) r[roleKey].cliSessionId = reply.cliSessionId;
              r.messages.push({
                id: `m_${Date.now().toString(36)}_${crypto.randomBytes(3).toString('hex')}`,
                role: roleKey,
                text: reply.text,
                provider: reply.provider,
                model: reply.model,
                label: reply.label,
                decision: false,
                at: now(),
              });
              if (r.messages.length > MAX_MESSAGES) r.messages.splice(0, r.messages.length - MAX_MESSAGES);
            });
          } catch (e) {
            errors.push({ role: roleKey, message: e.message });
            room = await store.updateRoom(id, r => {
              r.messages.push({
                id: `m_${Date.now().toString(36)}_${crypto.randomBytes(3).toString('hex')}`,
                role: 'system',
                text: `${r[roleKey].roleName} 调用失败：${e.message}`,
                error: true,
                at: now(),
              });
            });
          }
        }
        return { room, errors };
      } finally {
        running.delete(id);
      }
    }],

    ['POST', /^\/api\/rooms\/([^/]+)\/messages\/stream$/, async ({ req, res, m }) => {
      const id = m[1];
      if (running.has(id)) throw httpErr('当前研讨室正在等待 AI 回复，请稍候', 409);
      const b = await readJson(req);
      const continueDebate = b.continueDebate === true;
      const judgeBrief = b.judgeBrief === true;
      const briefScope = ['latest', 'picked', 'all'].includes(str(b.briefScope)) ? str(b.briefScope) : 'all';
      const rawBriefIds = Array.isArray(b.briefMessageIds) ? b.briefMessageIds.map(str).filter(Boolean) : [];
      const existing = withJudge(store.get(id));
      if (!existing) throw httpErr('研讨室不存在', 404);

      let briefMessageIds = null;
      if (judgeBrief) {
        const aiMsgs = (existing.messages || []).filter(x => ['primary', 'peer', 'judge'].includes(x.role) && !x.error && x.text);
        if (!aiMsgs.length) throw httpErr('还没有 AI 发言记录，请先发起讨论', 400);
        if (briefScope === 'latest') {
          briefMessageIds = [aiMsgs[aiMsgs.length - 1].id];
        } else if (briefScope === 'picked') {
          const validIds = new Set(aiMsgs.map(x => x.id));
          briefMessageIds = rawBriefIds.filter(mid => validIds.has(mid));
          if (!briefMessageIds.length) throw httpErr('请至少挑选一条 AI 发言再总结', 400);
        }
      }
      if (continueDebate && !(existing.messages || []).some(x => x.role === 'primary' || x.role === 'peer')) {
        throw httpErr('还没有 AI 发言记录，请先发起首轮讨论', 400);
      }

      const briefDefaultText = briefScope === 'latest'
        ? '请提炼最近一条 AI 发言的核心结论、关键问题与建议动作（300~550 字）。'
        : briefScope === 'picked'
          ? `请对比并总结我挑选的 ${briefMessageIds.length} 条发言的核心结论、分歧与建议（300~550 字）。`
          : '请基于以上全部讨论，输出一份 300~550 字的全局决策简报（一句话结论 / 已达成共识 / 核心分歧与风险 / 需要我拍板的选择）。';
      const text = judgeBrief
        ? (str(b.text) || briefDefaultText)
        : continueDebate
          ? (str(b.text) || '请基于上一轮的讨论与异议，继续深入对撞 1 轮：明确回应对方提出的风险点、收敛分歧，并给出更具体的可执行结论。')
          : str(b.text).slice(0, MAX_TEXT);
      const images = Array.isArray(b.images) ? b.images.slice(0, 4) : [];
      const target = judgeBrief ? 'judge' : (TARGETS.has(str(b.target)) ? str(b.target) : 'both');
      if (!text && !images.length) throw httpErr('请输入发言内容或附带截图', 400);

      res.writeHead(200, {
        'content-type': 'text/event-stream; charset=utf-8',
        'cache-control': 'no-cache, no-transform',
        connection: 'keep-alive',
      });
      const emit = (event, payload) => {
        if (!res.writableEnded) {
          res.write(`event: ${event}\ndata: ${JSON.stringify(payload)}\n\n`);
        }
      };

      running.add(id);
      try {
        const userMsg = {
          id: `m_${Date.now().toString(36)}_${crypto.randomBytes(3).toString('hex')}`,
          role: 'user',
          text: judgeBrief ? `【⚖️ 召唤裁判总结】${text}` : (continueDebate ? `【继续对撞 1 轮】${text}` : text),
          images,
          at: now(),
        };
        let room = await store.updateRoom(id, r => {
          withJudge(r);
          r.messages.push(userMsg);
          if (r.messages.length > MAX_MESSAGES) r.messages.splice(0, r.messages.length - MAX_MESSAGES);
        });
        emit('room', { room });

        const errors = [];
        const sequence = target === 'both' ? ['primary', 'peer'] : [target];
        for (const roleKey of sequence) {
          const p = room[roleKey];
          const label = `${p.roleName}（${PROVIDER_LABELS[p.provider] || p.provider}）`;
          emit('thinking', {
            role: roleKey,
            label,
            model: p.model,
            message: judgeBrief
              ? `${label} 正在提炼精简决策简报…`
              : `${label} 正在${room.workspace ? '结合工作区代码' : ''}思考中…`,
          });
          try {
            const reply = await askParticipant(room, roleKey, { judgeBrief, briefScope, briefMessageIds });
            room = await store.updateRoom(id, r => {
              if (reply.cliSessionId) r[roleKey].cliSessionId = reply.cliSessionId;
              r.messages.push({
                id: `m_${Date.now().toString(36)}_${crypto.randomBytes(3).toString('hex')}`,
                role: roleKey,
                text: reply.text,
                provider: reply.provider,
                model: reply.model,
                label: reply.label,
                decision: false,
                at: now(),
              });
              if (r.messages.length > MAX_MESSAGES) r.messages.splice(0, r.messages.length - MAX_MESSAGES);
            });
            emit('room', { room });
          } catch (e) {
            errors.push({ role: roleKey, message: e.message });
            room = await store.updateRoom(id, r => {
              r.messages.push({
                id: `m_${Date.now().toString(36)}_${crypto.randomBytes(3).toString('hex')}`,
                role: 'system',
                text: `${r[roleKey].roleName} 调用失败：${e.message}`,
                error: true,
                at: now(),
              });
            });
            emit('room', { room });
          }
        }
        emit('done', { room, errors });
      } catch (e) {
        emit('error', { error: e.message || '执行失败' });
      } finally {
        running.delete(id);
        if (!res.writableEnded) res.end();
      }
    }],

    ['POST', /^\/api\/rooms\/([^/]+)\/messages\/([^/]+)\/decision$/, async ({ req, m }) => {
      const b = await readJson(req);
      const room = await store.updateRoom(m[1], r => {
        withJudge(r);
        const msg = r.messages.find(x => x.id === m[2]);
        if (!msg) throw httpErr('消息不存在', 404);
        if (!['primary', 'peer', 'judge'].includes(msg.role)) throw httpErr('只有 AI 回复可标记为共识', 400);
        msg.decision = b.decision === true;
        msg.decisionAt = msg.decision ? now() : null;
        const activeTask = r.tasks.find(t => t.id === r.activeTaskId);
        if (activeTask) {
          const set = new Set(Array.isArray(activeTask.selectedMessageIds) ? activeTask.selectedMessageIds : []);
          if (msg.decision) set.add(msg.id);
          else set.delete(msg.id);
          activeTask.selectedMessageIds = [...set];
          activeTask.updatedAt = now();
        }
      });
      return { room };
    }],

    ['POST', /^\/api\/rooms\/([^/]+)\/decisions\/clear$/, async ({ m }) => {
      const room = await store.updateRoom(m[1], r => {
        withJudge(r);
        for (const msg of r.messages || []) {
          if (msg.decision) {
            msg.decision = false;
            msg.decisionAt = null;
          }
        }
        const activeTask = r.tasks.find(t => t.id === r.activeTaskId);
        if (activeTask) {
          activeTask.selectedMessageIds = [];
          activeTask.updatedAt = now();
        }
      });
      return { room };
    }],

    ['POST', /^\/api\/rooms\/([^/]+)\/spec\/synthesize$/, async ({ req, m }) => {
      const id = m[1];
      if (running.has(id)) throw httpErr('当前研讨室正忙，请稍候', 409);
      const b = await readJson(req).catch(() => ({}));
      const room = withJudge(store.get(id));
      if (!room) throw httpErr('研讨室不存在', 404);

      const aiMsgs = (room.messages || []).filter(x => ['primary', 'peer', 'judge'].includes(x.role) && !x.error && x.text);
      let sourceMode = 'selected';
      let decisions = [];

      const specifiedIds = Array.isArray(b.messageIds) ? b.messageIds.map(str).filter(Boolean) : [];
      if (specifiedIds.length) {
        const idSet = new Set(specifiedIds);
        decisions = aiMsgs.filter(x => idSet.has(x.id));
        sourceMode = 'specified';
      } else {
        decisions = aiMsgs.filter(x => x.decision);
        if (!decisions.length) {
          // 智能自动选取：优先最近一条裁判简报及其之后的 AI 发言；否则取最近 6 条 AI 发言
          let lastJudgeIdx = -1;
          for (let i = aiMsgs.length - 1; i >= 0; i--) {
            if (aiMsgs[i].role === 'judge') { lastJudgeIdx = i; break; }
          }
          decisions = lastJudgeIdx >= 0 ? aiMsgs.slice(lastJudgeIdx) : aiMsgs.slice(-6);
          sourceMode = 'auto';
        }
      }
      if (!decisions.length) throw httpErr('当前还没有 AI 发言，请先展开讨论再提炼执行规格', 400);

      running.add(id);
      try {
        const useBy = ['primary', 'peer', 'judge'].includes(b.by) ? b.by : 'judge';
        const participant = room[useBy] || room.primary;
        const llm = clientFor(participant);
        const sourceIntro = sourceMode === 'specified'
          ? '以下是用户指定的讨论结论/裁判简报，请将其整合成一份清晰、无歧义、可直接交给 Coding Agent 实施的标准 Markdown 执行规格（Spec）：'
          : sourceMode === 'auto'
            ? '以下是系统自动选取的最近一轮讨论/裁判简报（按时间顺序）。请以**最新达成的最终结论**为准，自动忽略早期已被推翻或否决的旧方案，整合成一份清晰、无歧义、可直接交给 Coding Agent 实施的标准 Markdown 执行规格（Spec）：'
            : '以下是用户在研讨室中已确认勾选的共识条目，请整合成一份清晰、无歧义、可直接交给 Coding Agent 实施的标准 Markdown 执行规格（Spec）：';
        const prompt = [
          `议题：《${room.title}》`,
          `目标工作区：${room.workspace || '（未绑定本地工作区）'}`,
          room.description ? `议题背景：${room.description}` : '',
          '',
          sourceIntro,
          '',
          ...decisions.map((d, i) => `### 来源条目 ${i + 1}（${d.label || d.role}）\n${d.text.slice(0, 6000)}`),
        ].filter(Boolean).join('\n');

        const res = await llm.chat({
          system: [
            'MODE:synthesize-spec',
            '你是技术规格整理专家。把多条已确认共识整合成一份结构化 Markdown 执行规格，必须包含以下章节：',
            '1. 目标仓库与生效边界（明确目标路径、改什么、不改什么）',
            '2. 核心设计决策与技术方案',
            '3. 建议改动文件与职责划分',
            '4. 验收标准（具体测试命令、可验证行为）',
            '5. 风险与未决项',
            '只输出干净的 Markdown 正文，不要寒暄，不要编造未在共识中出现的要求。',
          ].join('\n'),
          messages: [{ role: 'user', content: prompt }],
          cwd: room.workspace || '',
        });
        const markdown = responseText(res);
        if (!markdown) throw httpErr('提炼执行规格失败：模型未返回内容', 502);

        const updated = await store.updateRoom(id, r => {
          const task = ensureActiveTask(r, { taskId: str(b.taskId), defaultTitle: str(b.taskTitle) });
          task.specMarkdown = markdown;
          task.sourceMessageIds = decisions.map(d => d.id);
          if (sourceMode === 'specified') {
            task.selectedMessageIds = decisions.map(d => d.id);
            syncDecisionsFromTask(r, task);
          }
          task.updatedAt = now();
          task.handoffPrompt = buildHandoffPrompt({ ...r, spec: { markdown } }, task.savedPath || '');
          mirrorTaskToSpec(r, task);
          if (r.status === 'discussing') r.status = 'spec_ready';
        });
        return { room: updated, sourceMode, usedCount: decisions.length };
      } finally {
        running.delete(id);
      }
    }],

    ['POST', /^\/api\/rooms\/([^/]+)\/tasks$/, async ({ req, m }) => {
      const b = await readJson(req).catch(() => ({}));
      const room = await store.updateRoom(m[1], r => {
        withJudge(r);
        const idx = r.tasks.length + 1;
        const tId = `t_${Date.now().toString(36)}_${crypto.randomBytes(2).toString('hex')}`;
        const title = str(b.title).slice(0, 80) || `Task #${idx} · 增量任务`;
        const selectedIds = Array.isArray(b.selectedMessageIds) ? b.selectedMessageIds.map(str).filter(Boolean) : [];
        const task = {
          id: tId,
          title,
          status: 'todo',
          specMarkdown: str(b.specMarkdown),
          savedPath: '',
          handoffPrompt: '',
          sourceMessageIds: Array.isArray(b.sourceMessageIds) ? b.sourceMessageIds.map(str).filter(Boolean) : [],
          selectedMessageIds: selectedIds,
          executor: b.executor === 'peer' ? 'peer' : 'primary',
          createdAt: now(),
          updatedAt: now(),
        };
        if (task.specMarkdown) task.handoffPrompt = buildHandoffPrompt({ ...r, spec: { markdown: task.specMarkdown } }, '');
        r.tasks.push(task);
        r.activeTaskId = tId;
        mirrorTaskToSpec(r, task);
        syncDecisionsFromTask(r, task);
      });
      return { room };
    }],

    ['PATCH', /^\/api\/rooms\/([^/]+)\/tasks\/([^/]+)$/, async ({ req, m }) => {
      const b = await readJson(req).catch(() => ({}));
      const room = await store.updateRoom(m[1], r => {
        withJudge(r);
        const task = r.tasks.find(t => t.id === m[2]);
        if (!task) throw httpErr('任务单不存在', 404);
        if (b.title !== undefined) task.title = str(b.title).slice(0, 80) || task.title;
        if (b.status !== undefined) {
          if (!VALID_TASK_STATUSES.has(b.status)) throw httpErr('无效的任务单状态', 400);
          task.status = b.status;
        }
        if (b.executor === 'primary' || b.executor === 'peer') task.executor = b.executor;
        if (b.specMarkdown !== undefined) {
          task.specMarkdown = String(b.specMarkdown);
          task.handoffPrompt = buildHandoffPrompt({ ...r, spec: { markdown: task.specMarkdown } }, task.savedPath || '');
        }
        task.updatedAt = now();
        if (b.activate === true || r.activeTaskId === task.id) {
          r.activeTaskId = task.id;
          mirrorTaskToSpec(r, task);
        }
      });
      return { room };
    }],

    ['DELETE', /^\/api\/rooms\/([^/]+)\/tasks\/([^/]+)$/, async ({ m }) => {
      const room = await store.updateRoom(m[1], r => {
        withJudge(r);
        const idx = r.tasks.findIndex(t => t.id === m[2]);
        if (idx < 0) throw httpErr('任务单不存在', 404);
        r.tasks.splice(idx, 1);
        if (r.activeTaskId === m[2]) {
          const next = r.tasks[Math.max(0, idx - 1)] || r.tasks[0] || null;
          r.activeTaskId = next ? next.id : '';
          if (next) {
            mirrorTaskToSpec(r, next);
            syncDecisionsFromTask(r, next);
          } else {
            r.spec = { markdown: '', updatedAt: '', savedPath: '', handoffPrompt: '', sourceMessageIds: [] };
            syncDecisionsFromTask(r, null);
          }
        }
      });
      return { room };
    }],

    ['PATCH', /^\/api\/rooms\/([^/]+)\/spec$/, async ({ req, m }) => {
      const b = await readJson(req);
      const room = await store.updateRoom(m[1], r => {
        const task = ensureActiveTask(r, { taskId: str(b.taskId) });
        if (b.markdown !== undefined) {
          task.specMarkdown = String(b.markdown);
          task.updatedAt = now();
          task.handoffPrompt = buildHandoffPrompt({ ...r, spec: { markdown: task.specMarkdown } }, task.savedPath || '');
          mirrorTaskToSpec(r, task);
        }
      });
      return { room };
    }],

    ['POST', /^\/api\/rooms\/([^/]+)\/spec\/save$/, async ({ req, m }) => {
      const b = await readJson(req).catch(() => ({}));
      const room = withJudge(store.get(m[1]));
      if (!room) throw httpErr('研讨室不存在', 404);
      if (!str(room.workspace)) throw httpErr('该研讨室未绑定本地工作区，无法直接落盘，请先绑定目录或直接复制规格文本', 400);
      if (!fs.existsSync(room.workspace) || !fs.statSync(room.workspace).isDirectory()) {
        throw httpErr(`目标工作区目录不存在：${room.workspace}`, 400);
      }
      const targetTask = (str(b.taskId) ? room.tasks.find(t => t.id === str(b.taskId)) : room.tasks.find(t => t.id === room.activeTaskId)) || null;
      const mdToSave = str(targetTask?.specMarkdown) || str(room.spec?.markdown);
      if (!mdToSave) throw httpErr('尚未生成执行规格内容', 400);

      const relPath = str(b.relativePath) || path.join('docs', 'specs', slugifyTitle(targetTask ? `${room.title}-${targetTask.title}` : room.title));
      const resolved = path.resolve(room.workspace, relPath);
      const wsRoot = path.resolve(room.workspace);
      if (!resolved.toLowerCase().startsWith(wsRoot.toLowerCase())) {
        throw httpErr('保存路径必须位于绑定的工作区目录内', 400);
      }
      fs.mkdirSync(path.dirname(resolved), { recursive: true });
      fs.writeFileSync(resolved, mdToSave, 'utf8');

      const updated = await store.updateRoom(m[1], r => {
        const task = ensureActiveTask(r, { taskId: targetTask?.id || str(b.taskId) });
        task.specMarkdown = mdToSave;
        task.savedPath = resolved;
        task.updatedAt = now();
        task.handoffPrompt = buildHandoffPrompt({ ...r, spec: { markdown: mdToSave } }, resolved);
        mirrorTaskToSpec(r, task);
        if (r.status === 'discussing') r.status = 'spec_ready';
      });
      const git = await inspectWorkspaceGit(updated.workspace);
      return { room: updated, savedPath: resolved, handoffPrompt: updated.spec.handoffPrompt, git };
    }],

    ['POST', /^\/api\/rooms\/([^/]+)\/spec\/dispatch$/, async ({ req, res, m }) => {
      const id = m[1];
      if (running.has(id)) throw httpErr('当前研讨室正忙，请稍候', 409);
      const b = await readJson(req).catch(() => ({}));
      let room = store.get(id);
      if (!room) throw httpErr('研讨室不存在', 404);
      if (!str(room.workspace)) throw httpErr('请先绑定目标本地工作区目录，才能派发 AI 实施代码', 400);
      if (!fs.existsSync(room.workspace) || !fs.statSync(room.workspace).isDirectory()) {
        throw httpErr(`目标工作区目录不存在：${room.workspace}`, 400);
      }

      const executor = b.executor === 'peer' ? 'peer' : 'primary';
      const participant = room[executor];
      const CLI_PROVIDERS = new Set(['antigravity', 'kimicode', 'claude-cli', 'codex']);
      if (!cfg.mock && !llmFactory && !CLI_PROVIDERS.has(participant.provider)) {
        throw httpErr(
          `「${participant.roleName}」当前为 ${PROVIDER_LABELS[participant.provider] || participant.provider}（纯对话 API，无本地写文件能力）。请在「参会 AI」中切换为本机 CLI（Antigravity / Kimi Code / Claude Code / Codex）后再派发实施`,
          400,
        );
      }

      // 如果前端传了最新编辑中的 specMarkdown，先同步保存
      const incomingMd = b.markdown !== undefined ? String(b.markdown).trim() : '';
      const decisions = (room.messages || []).filter(x => x.decision && !x.error && x.text);
      let specMarkdown = incomingMd || str(room.spec?.markdown);
      if (!specMarkdown && !decisions.length) {
        throw httpErr('请先勾选至少一条「共识」或编写执行规格，再派发 AI 实施', 400);
      }
      if (!specMarkdown) {
        specMarkdown = [
          `# ${room.title}`,
          '',
          `> 由已勾选的 ${decisions.length} 条共识直接派发实施`,
          '',
          ...decisions.map((d, i) => `## 共识 ${i + 1}（${d.label || d.role}）\n\n${d.text}`),
        ].join('\n');
      }

      // 自动落盘到目标工作区 docs/specs/
      withJudge(room);
      const activeTaskBefore = (str(b.taskId) ? room.tasks.find(t => t.id === str(b.taskId)) : room.tasks.find(t => t.id === room.activeTaskId)) || null;
      const existingSaved = activeTaskBefore?.savedPath || room.spec?.savedPath || '';
      const targetSpecPath = existingSaved && existingSaved.toLowerCase().startsWith(path.resolve(room.workspace).toLowerCase())
        ? existingSaved
        : path.resolve(room.workspace, 'docs', 'specs', slugifyTitle(activeTaskBefore ? `${room.title}-${activeTaskBefore.title}` : room.title));
      fs.mkdirSync(path.dirname(targetSpecPath), { recursive: true });
      fs.writeFileSync(targetSpecPath, specMarkdown, 'utf8');

      const extraNote = str(b.extraNote).slice(0, 2000);
      const label = `${participant.roleName}（${PROVIDER_LABELS[participant.provider] || participant.provider}）`;

      res.writeHead(200, {
        'content-type': 'text/event-stream; charset=utf-8',
        'cache-control': 'no-cache, no-transform',
        connection: 'keep-alive',
      });
      const emit = (event, data) => {
        if (!res.writableEnded) res.write(`event: ${event}\ndata: ${JSON.stringify(data)}\n\n`);
      };

      const ac = new AbortController();
      req.on('close', () => {
        if (!res.writableEnded) ac.abort();
      });

      let dispatchedTaskId = activeTaskBefore?.id || '';
      running.add(id);
      try {
        room = await store.updateRoom(id, r => {
          const task = ensureActiveTask(r, { taskId: dispatchedTaskId });
          dispatchedTaskId = task.id;
          task.specMarkdown = specMarkdown;
          task.savedPath = targetSpecPath;
          task.executor = executor;
          task.status = 'running';
          task.updatedAt = now();
          task.handoffPrompt = buildHandoffPrompt({ ...r, spec: { markdown: specMarkdown } }, targetSpecPath);
          mirrorTaskToSpec(r, task);
          r.status = 'implementing';
          r.messages.push({
            id: `m_${Date.now().toString(36)}_${crypto.randomBytes(3).toString('hex')}`,
            role: 'system',
            text: `🚀 已派发 ${label} 实施「${task.title}」（规格已落盘：${targetSpecPath}）${extraNote ? `\n补充指令：${extraNote}` : ''}`,
            error: false,
            at: now(),
          });
          if (r.messages.length > MAX_MESSAGES) r.messages.splice(0, r.messages.length - MAX_MESSAGES);
        });
        emit('room', { room });
        emit('thinking', {
          role: executor,
          label: `${label} · 实施中`,
          model: participant.model,
          message: `正在目标工作区实施规格并验证测试…`,
        });

        const preGit = await inspectWorkspaceGit(room.workspace);
        const gitSummary = preGit?.isGit && preGit.dirtyCount > 0
          ? `当前工作区已有 ${preGit.dirtyCount} 处未提交改动（含：${(preGit.dirtyFiles || []).slice(0, 10).join(', ')}）。`
          : '当前工作区暂无未提交改动。';
        const llm = clientFor(participant);
        const implSystem = [
          'MODE:implement-spec',
          `你是 MeetingRoom 派发的实施工程师「${participant.roleName}」，现在进入**可写实施模式**。`,
          `目标工作区：${room.workspace}`,
          `已落盘的执行规格：${targetSpecPath}`,
          gitSummary,
          '要求：',
          '1. **先做增量现状核对**：动手修改前先检查目标工作区现有代码与未提交改动。Spec 中已经正确落地并通过验证的部分**严禁重复改写或回退**，只聚焦尚未落地、存在缺陷或本轮新增的增量要求。',
          '2. 严格按照执行规格完成剩余/增量修改，不要偏离共识边界。',
          '3. 改动完成后运行相关测试或语法检查，确认通过。',
          '4. 最后用简洁中文汇报：① 本轮实际改动文件清单（区分跳过已落地项） ② 关键实现摘要 ③ 测试/验证命令与结果 ④ 遗留风险或需人工确认项。',
        ].join('\n');

        const implPrompt = [
          room.spec.handoffPrompt || buildHandoffPrompt(room, targetSpecPath),
          extraNote ? `\n---\n用户本次补充实施要求：\n${extraNote}` : '',
          '\n请立即开始在目标工作区实施上述规格，完成后给出结构化实施汇报。',
        ].filter(Boolean).join('\n');

        const reply = await llm.chat({
          system: implSystem,
          messages: [{ role: 'user', content: implPrompt }],
          cwd: room.workspace,
          writable: true,
          signal: ac.signal,
          onProgress(msg) {
            emit('thinking', {
              role: executor,
              label: `${label} · 实施中`,
              model: participant.model,
              message: msg,
              keepTimer: true,
            });
          },
        });
        const text = responseText(reply) || '实施已完成（模型未返回文字摘要）。';
        room = await store.updateRoom(id, r => {
          const t = (r.tasks || []).find(x => x.id === dispatchedTaskId);
          if (t) {
            t.status = 'reviewing';
            t.updatedAt = now();
          }
          r.messages.push({
            id: `m_${Date.now().toString(36)}_${crypto.randomBytes(3).toString('hex')}`,
            role: executor,
            text,
            provider: participant.provider,
            model: reply?.model || participant.model,
            label: `${participant.roleName} · 实施汇报（${PROVIDER_LABELS[participant.provider] || participant.provider}）`,
            decision: false,
            at: now(),
          });
          if (r.messages.length > MAX_MESSAGES) r.messages.splice(0, r.messages.length - MAX_MESSAGES);
        });
        const git = await inspectWorkspaceGit(room.workspace);
        emit('room', { room, git });
        emit('done', { room, git, savedPath: targetSpecPath });
      } catch (e) {
        room = await store.updateRoom(id, r => {
          r.messages.push({
            id: `m_${Date.now().toString(36)}_${crypto.randomBytes(3).toString('hex')}`,
            role: 'system',
            text: `派发实施失败（${label}）：${e.message}`,
            error: true,
            at: now(),
          });
        });
        const git = await inspectWorkspaceGit(room.workspace);
        emit('room', { room, git });
        emit('error', { error: e.message || '派发实施失败' });
      } finally {
        running.delete(id);
        if (!res.writableEnded) res.end();
      }
    }],

    ['GET', /^\/api\/rooms\/([^/]+)\/git$/, async ({ m }) => {
      const room = store.get(m[1]);
      if (!room) throw httpErr('研讨室不存在', 404);
      return { git: await inspectWorkspaceGit(room.workspace) };
    }],
  ];
}

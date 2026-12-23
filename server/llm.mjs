// 多后端对话 LLM 客户端：支持 Anthropic API、OpenAI 兼容 API（含 DeepSeek/千问/智谱/Kimi/Ollama）、
// 以及本机免 API Key CLI（Antigravity agy / Kimi Code kimi / Claude Code claude / Codex CLI）
// 关键升级：CLI 引擎支持传入 cwd（房间绑定的本地工作区目录），实现按议题隔离的只读代码审查。
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { spawn } from 'node:child_process';
import { effectiveChatProvider } from './config.mjs';
import { findAgyBin, findCliBin } from './idesources.mjs';

const REVIEWER_AGENT = fileURLToPath(new URL('../templates/reviewer.md', import.meta.url));
const fail = (msg, status = 502) => Object.assign(new Error(msg), { status });

export function toOpenAIMessages(system, messages = []) {
  const out = [];
  if (system) out.push({ role: 'system', content: String(system) });
  for (const m of messages || []) {
    if (typeof m.content === 'string') {
      out.push({ role: m.role, content: m.content });
      continue;
    }
    const blocks = Array.isArray(m.content) ? m.content : [];
    if (m.role === 'assistant') {
      const textParts = blocks.filter(b => b.type === 'text').map(b => b.text).join('\n');
      out.push({ role: 'assistant', content: textParts || '' });
      continue;
    }
    const hasImg = blocks.some(b => b.type === 'image');
    if (!hasImg) {
      out.push({ role: 'user', content: blocks.map(b => b.text || '').join('\n') });
    } else {
      const parts = [];
      for (const b of blocks) {
        if (b.type === 'text' && b.text) parts.push({ type: 'text', text: b.text });
        else if (b.type === 'image' && b.source?.data) {
          const mt = b.source.media_type || 'image/png';
          parts.push({ type: 'image_url', image_url: { url: `data:${mt};base64,${b.source.data}` } });
        }
      }
      if (parts.length) out.push({ role: 'user', content: parts });
    }
  }
  return out;
}

function buildCliPrompt({ system, messages }) {
  const lines = [];
  if (system) lines.push(`# SYSTEM INSTRUCTIONS\n${system}`);
  lines.push('# CONVERSATION');
  for (const m of messages || []) {
    const role = m.role === 'assistant' ? 'ASSISTANT' : 'USER';
    if (typeof m.content === 'string') {
      lines.push(`[${role}]\n${m.content}`);
      continue;
    }
    const parts = [];
    for (const b of Array.isArray(m.content) ? m.content : []) {
      if (b.type === 'text' && b.text) parts.push(b.text);
      else if (b.type === 'image') parts.push(b.localPath ? `[用户附带了图片，本地路径：${b.localPath}]` : '[用户附带了一张图片]');
    }
    if (parts.length) lines.push(`[${role}]\n${parts.join('\n')}`);
  }
  lines.push('# YOUR NEXT RESPONSE\nRespond now as ASSISTANT.');
  return lines.join('\n\n');
}

function extractCliResponseText(stdout) {
  const raw = String(stdout || '').trim();
  if (!raw) return '';
  try {
    const j = JSON.parse(raw);
    if (j?.status === 'ERROR' || j?.error) throw fail(`CLI 返回错误：${j?.error || j?.response || '未知错误'}`);
    if (typeof j === 'string') return j;
    if (typeof j?.result === 'string') return j.result;
    if (typeof j?.result?.response === 'string') return j.result.response;
    if (typeof j?.response === 'string') return j.response;
    if (typeof j?.text === 'string') return j.text;
    if (Array.isArray(j?.content)) return j.content.filter(x => x?.type === 'text').map(x => x.text).join('\n');
  } catch (e) { if (e?.status) throw e; }

  let lastText = '';
  let deltaText = '';
  let sawJsonEvent = false;
  let deniedActions = [];
  for (const line of raw.split(/\r?\n/)) {
    const t = line.trim();
    if (!t.startsWith('{')) continue;
    try {
      const ev = JSON.parse(t);
      sawJsonEvent = true;
      if (ev?.status === 'ERROR' || ev?.result?.status === 'ERROR' || ev?.error) {
        throw fail(`CLI 返回错误：${ev?.error || ev?.result?.error || ev?.result?.response || '未知错误'}`);
      }
      if (Array.isArray(ev?.result?.denied_actions) && ev.result.denied_actions.length) {
        deniedActions = ev.result.denied_actions;
      }
      if (typeof ev?.step_update?.text_delta === 'string') deltaText += ev.step_update.text_delta;
      if (typeof ev?.result === 'string' && ev.result.trim()) lastText = ev.result;
      else if (typeof ev?.result?.response === 'string' && ev.result.response.trim()) lastText = ev.result.response;
      else if (typeof ev?.message?.content === 'string' && ev.message.content.trim()) lastText = ev.message.content;
      else if (ev?.role === 'assistant' && typeof ev?.content === 'string' && !ev?.tool_calls && ev.content.trim()) lastText = ev.content;
      else if (typeof ev?.text === 'string' && ev.text.trim()) lastText = ev.text;
    } catch (e) { if (e?.status) throw e; }
  }
  const finalText = (lastText || deltaText).trim();
  if (finalText) return finalText;
  if (sawJsonEvent) {
    if (deniedActions.length) {
      const names = deniedActions.map(a => a?.display_name || a?.action || 'unknown').join(', ');
      throw fail(`CLI 工具调用被权限拦截（${names}），未生成回复`);
    }
    return '';
  }
  return raw;
}

function extractCliConversationId(stdout) {
  for (const line of String(stdout || '').trim().split(/\r?\n/)) {
    try {
      const j = JSON.parse(line);
      const id = j?.conversation_id || j?.conversationId || j?.session_id || j?.result?.conversation_id || j?.result?.conversationId;
      if (id) return String(id);
    } catch { /* ignore */ }
  }
  return '';
}

export function createLLM(cfg, { fetchImpl = fetch, spawnImpl = spawn } = {}) {
  const provider = effectiveChatProvider(cfg);

  async function chatAnthropic({ system, messages, maxTokens = 16000 }) {
    if (!cfg.baseUrl || !cfg.apiKey) throw fail('Anthropic API 需要配置 baseUrl 和 apiKey', 400);
    const body = { model: cfg.chatModel, max_tokens: maxTokens, system, messages };
    let res;
    try {
      res = await fetchImpl(`${cfg.baseUrl}/v1/messages`, {
        method: 'POST',
        headers: { 'x-api-key': cfg.apiKey, 'anthropic-version': '2023-06-01', 'content-type': 'application/json' },
        body: JSON.stringify(body),
        signal: AbortSignal.timeout(300_000),
      });
    } catch (e) {
      throw fail(`Anthropic 调用失败：${e.name === 'TimeoutError' ? '超时（300s）' : e.message}`);
    }
    const text = await res.text();
    if (!res.ok) throw fail(`Anthropic 调用失败 ${res.status}: ${text.slice(0, 300)}`);
    let data;
    try { data = JSON.parse(text); } catch { throw fail(`Anthropic 返回不是 JSON: ${text.slice(0, 300)}`); }
    return {
      content: Array.isArray(data.content) ? data.content : [],
      stop_reason: data.stop_reason,
      usage: data.usage || null,
      model: data.model || cfg.chatModel,
    };
  }

  async function chatOpenAI({ system, messages, maxTokens = 16000 }) {
    const rawBase = String(cfg.chatBaseUrl || cfg.baseUrl || '').replace(/\/+$/, '');
    if (!rawBase) throw fail('缺少 OpenAI 兼容接口地址（baseUrl）', 400);
    const endpoint = /\/chat\/completions$/i.test(rawBase)
      ? rawBase
      : /\/v\d+$/i.test(rawBase)
        ? `${rawBase}/chat/completions`
        : `${rawBase}/v1/chat/completions`;
    const key = cfg.chatApiKey || cfg.apiKey || '';
    const body = {
      model: cfg.chatModel,
      messages: toOpenAIMessages(system, messages),
      max_tokens: Math.min(Number(maxTokens) || 8192, 16384),
    };
    const headers = { 'content-type': 'application/json' };
    if (key) headers.authorization = `Bearer ${key}`;
    let res;
    try {
      res = await fetchImpl(endpoint, {
        method: 'POST',
        headers,
        body: JSON.stringify(body),
        signal: AbortSignal.timeout(300_000),
      });
    } catch (e) {
      throw fail(`OpenAI 兼容接口调用失败：${e.name === 'TimeoutError' ? '超时（300s）' : e.message}`);
    }
    const text = await res.text();
    if (!res.ok) throw fail(`OpenAI 兼容接口失败 ${res.status}: ${text.slice(0, 300)}`);
    let data;
    try { data = JSON.parse(text); } catch { throw fail(`OpenAI 接口返回不是 JSON: ${text.slice(0, 300)}`); }
    const choice = data.choices?.[0];
    const msg = choice?.message || {};
    const content = [];
    if (typeof msg.content === 'string' && msg.content) content.push({ type: 'text', text: msg.content });
    const usage = data.usage ? { input_tokens: data.usage.prompt_tokens || 0, output_tokens: data.usage.completion_tokens || 0 } : null;
    return { content, stop_reason: choice?.finish_reason || 'end_turn', usage, model: data.model || cfg.chatModel };
  }

  async function chatViaCli({ system, messages, conversationId = '', mode = '', cwd = '', writable = false, onProgress = null, signal = null }) {
    let bin = null;
    let args = [];
    if (provider === 'antigravity') {
      bin = cfg.agyBin || findAgyBin({ env: cfg.env || process.env });
      if (!bin) throw fail('未检测到本机 Antigravity CLI（agy），请确认已安装或切换其他参会引擎', 400);
      args = ['-p', '--output-format', 'stream-json', '--disable-slash-commands'];
      if (conversationId) args.push('--conversation', conversationId);
      if (writable) args.push('--dangerously-skip-permissions');
      else if (mode) args.push('--mode', mode);
      if (cfg.chatModel && !/^glm-|^deepseek-|^kimi-|^qwen/i.test(cfg.chatModel)) args.push('--model', cfg.chatModel);
    } else if (provider === 'kimicode') {
      bin = cfg.kimiBin || findCliBin('kimi', {
        env: cfg.env || process.env,
        extra: [
          cfg.env?.MR_KIMI_BIN,
          cfg.env?.GS_KIMI_BIN,
          path.join(cfg.env?.USERPROFILE || '', '.kimi-code', 'bin', 'kimi.exe'),
          path.join(cfg.env?.HOME || '', '.kimi-code', 'bin', 'kimi'),
          path.join(cfg.env?.USERPROFILE || '', '.local', 'bin', 'kimi.exe'),
          path.join(cfg.env?.APPDATA || '', 'npm', 'kimi.cmd'),
        ].filter(Boolean),
      });
      if (!bin) throw fail('未检测到 Kimi Code CLI（kimi），请先安装并登录 Kimi Code', 400);
      args = [];
      if (!writable) {
        if (conversationId) args.push('--session', conversationId);
        else if (mode) args.push('--agent-file', REVIEWER_AGENT);
      }
      if (cfg.chatModel) args.push('--model', cfg.chatModel);
      args.push('--output-format', 'stream-json');
    } else if (provider === 'claude-cli') {
      bin = cfg.claudeBin || findCliBin('claude', { env: cfg.env || process.env });
      if (!bin) throw fail('未检测到本机 Claude Code CLI（claude）', 400);
      args = writable
        ? ['-p', '--output-format', 'json', '--dangerously-skip-permissions', '--no-session-persistence']
        : ['-p', '--output-format', 'json', '--tools', '', '--no-session-persistence'];
      if (cfg.chatModel && /^(sonnet|opus|haiku|claude-)/i.test(cfg.chatModel)) args.push('--model', cfg.chatModel);
    } else if (provider === 'codex') {
      bin = cfg.codexBin || findCliBin('codex', { env: cfg.env || process.env });
      if (!bin) throw fail('未检测到本机 Codex CLI（codex）', 400);
      args = writable
        ? ['exec', '--full-auto', '--skip-git-repo-check', '--color', 'never', '-']
        : ['exec', '--skip-git-repo-check', '--color', 'never', '-'];
      if (cfg.chatModel && /^(gpt-|o\d|codex)/i.test(cfg.chatModel)) args.splice(1, 0, '-m', cfg.chatModel);
    } else {
      throw fail(`不支持的 CLI 引擎：${provider}`, 400);
    }

    const promptText = buildCliPrompt({ system, messages });
    let tempPromptFile = '';
    const CLI_ARG_SAFE_LIMIT = Number(cfg.cliArgSafeLimit || 12_000);
    let cliArgPrompt = promptText;
    // 若消息中附带本地截图，将截图目录加入 --add-dir，避免只读模式拦截读图
    if (provider === 'antigravity' || provider === 'kimicode') {
      const imgDirs = new Set();
      for (const m of messages || []) {
        if (!Array.isArray(m.content)) continue;
        for (const b of m.content) {
          if (b?.type === 'image' && b.localPath) imgDirs.add(path.dirname(b.localPath));
        }
      }
      for (const d of imgDirs) {
        if (fs.existsSync(d)) args.push('--add-dir', d);
      }
    }
    if ((provider === 'antigravity' || provider === 'kimicode') && promptText.length > CLI_ARG_SAFE_LIMIT) {
      // 写到目标工作区根目录（不可写进 .git/，agy 会把 .git 当敏感目录拦截 ReadFile），执行完立即删除
      let promptDir = '';
      if (cwd && fs.existsSync(cwd)) {
        promptDir = cwd;
      } else {
        promptDir = path.join(os.tmpdir(), 'meetingroom-prompts');
        fs.mkdirSync(promptDir, { recursive: true });
        args.push('--add-dir', promptDir);
      }
      tempPromptFile = path.join(promptDir, `.meetingroom-prompt-${Date.now().toString(36)}-${crypto.randomBytes(4).toString('hex')}.md`);
      fs.writeFileSync(tempPromptFile, promptText, 'utf8');
      cliArgPrompt = `本次任务上下文较长（共 ${promptText.length} 字符），已完整保存到本地文件：${tempPromptFile}\n请先直接读取该文件的全部内容，然后严格遵循其中的 # SYSTEM INSTRUCTIONS 与 # CONVERSATION 要求完成任务并回复。不要提及临时文件本身。`;
    }
    if (provider === 'antigravity') {
      args = args.map(a => a === '-p' ? `-p=${cliArgPrompt}` : a);
      if (mode || writable) args = args.filter(a => a !== '--disable-slash-commands');
    } else if (provider === 'kimicode') {
      args.unshift('--prompt', cliArgPrompt);
    }

    const spawnOpts = {
      shell: process.platform === 'win32' && /\.(cmd|bat|ps1)$/i.test(bin),
      windowsHide: true,
      stdio: ['pipe', 'pipe', 'pipe'],
    };
    if (cwd && fs.existsSync(cwd)) spawnOpts.cwd = cwd;

    const idleTimeoutMs = Math.max(
      50,
      Number(cfg.cliIdleTimeoutMs ?? cfg.env?.MR_CLI_IDLE_TIMEOUT_MS ?? 300_000) || 300_000,
    );
    const explicitMax = cfg.cliMaxTimeoutMs ?? cfg.env?.MR_CLI_MAX_TIMEOUT_MS;
    const rawMaxMs = explicitMax !== undefined && explicitMax !== ''
      ? Number(explicitMax)
      : (writable ? 0 : 600_000);
    const maxTimeoutMs = rawMaxMs > 0 ? Math.max(idleTimeoutMs, rawMaxMs) : 0;

    let stdout, stderr, code;
    try {
      ({ stdout, stderr, code } = await new Promise((resolve, reject) => {
        const child = spawnImpl(bin, args, spawnOpts);
        let out = '', err = '', settled = false, lineBuf = '', stepCount = 0, lastProgressAt = 0;
        let idleTimer = null;
        let maxTimer = null;
        const cleanup = () => {
          clearTimeout(idleTimer);
          if (maxTimer) clearTimeout(maxTimer);
          if (signal) signal.removeEventListener('abort', onAbort);
        };
        const failTimeout = (reason) => {
          if (settled) return;
          settled = true;
          cleanup();
          try { child.kill(); } catch { /* ignore */ }
          reject(fail(reason));
        };
        const onAbort = () => failTimeout(`${provider} CLI 已被用户中止`);
        if (signal) {
          if (signal.aborted) return onAbort();
          signal.addEventListener('abort', onAbort, { once: true });
        }
        const resetIdleTimer = () => {
          clearTimeout(idleTimer);
          idleTimer = setTimeout(
            () => failTimeout(`${provider} CLI 无响应超时（${Math.round(idleTimeoutMs / 1000)}s 无输出）`),
            idleTimeoutMs,
          );
        };
        if (maxTimeoutMs > 0) {
          maxTimer = setTimeout(
            () => failTimeout(`${provider} CLI 总耗时超时（${Math.round(maxTimeoutMs / 1000)}s）`),
            maxTimeoutMs,
          );
        }
        const emitProgress = (chunk) => {
          if (!onProgress) return;
          lineBuf += String(chunk);
          const lines = lineBuf.split(/\r?\n/);
          lineBuf = lines.pop() || '';
          for (const line of lines) {
            const t = line.trim();
            if (!t.startsWith('{')) continue;
            try {
              const ev = JSON.parse(t);
              let msg = '';
              if (ev?.event === 'step_update' && ev?.step_update) {
                stepCount = Math.max(stepCount, (ev.step_update.step_index || 0) + 1);
                const st = ev.step_update.step_type || 'working';
                msg = `正在执行第 ${stepCount} 步（${st}）…`;
              } else if (Array.isArray(ev?.tool_calls) && ev.tool_calls[0]?.function?.name) {
                stepCount += 1;
                msg = `正在执行第 ${stepCount} 步 · 调用 ${ev.tool_calls[0].function.name}…`;
              } else if (ev?.role === 'tool') {
                msg = `已完成第 ${Math.max(1, stepCount)} 步工具调用，继续推进中…`;
              }
              if (msg && Date.now() - lastProgressAt >= 1200) {
                lastProgressAt = Date.now();
                try { onProgress(msg); } catch { /* ignore */ }
              }
            } catch { /* ignore */ }
          }
        };
        resetIdleTimer();
        child.stdout?.on('data', d => { out += d; resetIdleTimer(); emitProgress(d); });
        child.stderr?.on('data', d => { err += d; resetIdleTimer(); });
        child.on('error', e => {
          if (settled) return;
          settled = true;
          cleanup();
          reject(fail(`启动 ${provider} CLI 失败：${e.message}`));
        });
        child.on('close', c => {
          if (settled) return;
          settled = true;
          cleanup();
          resolve({ stdout: out, stderr: err, code: c });
        });
        try {
          if (provider === 'kimicode' || provider === 'antigravity') child.stdin?.end();
          else child.stdin?.end(promptText);
        } catch { /* ignore */ }
      }));
    } finally {
      if (tempPromptFile) {
        try { fs.unlinkSync(tempPromptFile); } catch { /* ignore */ }
      }
    }

    if (code !== 0) {
      throw fail(`${provider} CLI 退出码 ${code}：${(stderr || stdout || '无输出').slice(0, 400)}`);
    }
    const text = extractCliResponseText(stdout);
    const convId = extractCliConversationId(stdout) || conversationId || '';
    const content = text ? [{ type: 'text', text }] : [];
    return { content, stop_reason: 'end_turn', usage: null, model: cfg.chatModel || provider, conversationId: convId };
  }

  return {
    provider,
    chat(params) {
      if (provider === 'openai' || provider === 'ollama' || provider === 'workbuddy') return chatOpenAI(params);
      if (['antigravity', 'kimicode', 'claude-cli', 'codex'].includes(provider)) return chatViaCli(params);
      return chatAnthropic(params);
    },
  };
}

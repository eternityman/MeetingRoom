import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
export const DEFAULT_CLAUDE_SETTINGS = path.join(os.homedir(), '.claude', 'settings.json');
export const LOCAL_CONFIG_NAME = 'meetingroom.local.json';
export const localConfigPath = (env = process.env) => env.MR_LOCAL_CONFIG || path.join(ROOT, LOCAL_CONFIG_NAME);

export const CHAT_PROVIDERS = ['antigravity', 'kimicode', 'claude-cli', 'codex', 'workbuddy', 'anthropic', 'openai', 'ollama'];

export const PROVIDER_LABELS = {
  antigravity: 'Antigravity',
  kimicode: 'Kimi Code',
  'claude-cli': 'Claude Code',
  codex: 'Codex',
  workbuddy: 'WorkBuddy',
  anthropic: 'Anthropic API',
  openai: 'OpenAI 兼容 API',
  ollama: 'Ollama',
};

export const DEFAULT_MODELS = {
  antigravity: 'gemini-4-neon-medium',
  kimicode: 'kimi-code/k3.1-pro',
  'claude-cli': 'sonnet',
  codex: 'gpt-5-codex',
  workbuddy: '',
  anthropic: 'claude-sonnet-4-6',
  openai: 'deepseek-chat',
  ollama: 'qwen2.5:14b',
};

export const CHAT_ENGINE_PRESETS = {
  antigravity: [
    { id: 'gemini-4-neon-medium', label: 'Gemini Neon (Medium)' },
    { id: 'gemini-4-neon-high', label: 'Gemini Neon (High)' },
    { id: 'gemini-4-neon-xhigh', label: 'Gemini Neon (XHigh)' },
    { id: 'gemini-4-neon-low', label: 'Gemini Neon (Low)' },
    { id: 'gemini-4-carbon-medium', label: 'Gemini Carbon (Medium)' },
    { id: 'gemini-4-carbon-high', label: 'Gemini Carbon (High)' },
    { id: 'gemini-4-carbon-low', label: 'Gemini Carbon (Low)' },
    { id: 'gemini-helium-medium', label: 'Gemini Helium (Medium)' },
    { id: 'gemini-helium-high', label: 'Gemini Helium (High)' },
    { id: 'gemini-helium-xhigh', label: 'Gemini Helium (XHigh)' },
    { id: 'gemini-helium-low', label: 'Gemini Helium (Low)' },
    { id: 'gemini-4-hydrogen-medium', label: 'Gemini Hydrogen (Medium)' },
    { id: 'gemini-4-hydrogen-high', label: 'Gemini Hydrogen (High)' },
    { id: 'gemini-4-hydrogen-xhigh', label: 'Gemini Hydrogen (XHigh)' },
    { id: 'gemini-4-hydrogen-low', label: 'Gemini Hydrogen (Low)' },
    { id: 'gemini-pro-orchestrator-neon', label: 'Orchestrator (Neon)' },
    { id: 'gemini-pro-orchestrator', label: 'Orchestrator (Carbon)' },
    { id: 'claude-opus-5-5-high', label: 'Claude Opus 5.5 (High)' },
    { id: 'claude-opus-5-5-medium', label: 'Claude Opus 5.5 (Medium)' },
    { id: 'claude-opus-5-5-low', label: 'Claude Opus 5.5 (Low)' },
    { id: 'claude-sonnet-5-5-high', label: 'Claude Sonnet 5.5 (High)' },
    { id: 'claude-sonnet-5-5-medium', label: 'Claude Sonnet 5.5 (Medium)' },
    { id: 'claude-sonnet-5-5-low', label: 'Claude Sonnet 5.5 (Low)' },
  ],
  kimicode: [
    { id: 'kimi-code/k3.2-flash', label: 'K3.2 Flash (kimi-code/k3.2-flash)' },
    { id: 'kimi-code/k3.1-pro', label: 'K3.1 Pro (kimi-code/k3.1-pro)' },
    { id: 'kimi-code/k3.1-pro-highspeed', label: 'K3.1 Pro Highspeed (kimi-code/k3.1-pro-highspeed)' },
    { id: 'kimi-code/k3', label: 'K3 (kimi-code/k3)' },
    { id: 'kimi-code/k3-256k', label: 'K3-256k (kimi-code/k3-256k)' },
    { id: 'kimi-code/kimi-for-coding', label: 'K2.8 Preview (kimi-code/kimi-for-coding)' },
    { id: 'kimi-code/kimi-for-coding-highspeed', label: 'K2.7 Code Highspeed (kimi-code/kimi-for-coding-highspeed)' },
  ],
  'claude-cli': ['sonnet', 'opus', 'haiku'],
  codex: ['gpt-5-codex', 'o4-mini'],
  workbuddy: [],
  anthropic: ['claude-sonnet-4-6', 'glm-5.4', 'kimi-k3.1-pro-highspeed', 'deepseek-v4-pro', 'qwen4-max'],
  openai: ['deepseek-chat', 'deepseek-reasoner', 'kimi-k2-0711-preview', 'qwen-max', 'glm-4-plus', 'qwen2.5:14b'],
  ollama: ['qwen2.5:14b', 'deepseek-r1:14b', 'qwen2.5-coder:14b', 'llama3.3:70b'],
};

const LOCAL_STR_KEYS = ['baseUrl', 'apiKey', 'chatBaseUrl', 'chatApiKey', 'defaultPrimaryProvider', 'defaultPrimaryModel', 'defaultPeerProvider', 'defaultPeerModel', 'defaultJudgeProvider', 'defaultJudgeModel'];
const stripUrl = u => (typeof u === 'string' ? u.trim().replace(/[\\/]+$/, '') : '');

function readSettingsEnv(file) {
  try { return JSON.parse(fs.readFileSync(file, 'utf8')).env || {}; } catch { return {}; }
}

export function readLocalConfig(file) {
  const empty = Object.fromEntries(LOCAL_STR_KEYS.map(k => [k, '']));
  try {
    const d = JSON.parse(fs.readFileSync(file, 'utf8'));
    for (const k of LOCAL_STR_KEYS) empty[k] = typeof d[k] === 'string' ? d[k] : '';
    return empty;
  } catch { return empty; }
}

export function writeLocalConfig(file, data = {}) {
  const prev = fs.existsSync(file) ? readLocalConfig(file) : {};
  const next = { ...prev };
  for (const k of LOCAL_STR_KEYS) {
    if (data[k] !== undefined) {
      const val = String(data[k] ?? '');
      next[k] = /Url$/.test(k) ? stripUrl(val) : val.trim();
    }
  }
  const clean = Object.fromEntries(Object.entries(next).filter(([, v]) => v !== ''));
  const tmp = `${file}.tmp.${process.pid}`;
  fs.writeFileSync(tmp, JSON.stringify({ ...clean, updatedAt: new Date().toISOString() }, null, 2), { mode: 0o600 });
  fs.renameSync(tmp, file);
}

export function effectiveChatProvider(cfg) {
  const p = String(cfg?.chatProvider || '').trim();
  if (CHAT_PROVIDERS.includes(p)) return p;
  if (cfg?.chatBaseUrl) return 'openai';
  if (cfg?.baseUrl && cfg?.apiKey) return 'anthropic';
  return 'antigravity';
}

export function loadConfig(env = process.env, settingsPath = DEFAULT_CLAUDE_SETTINGS) {
  const s = readSettingsEnv(settingsPath);
  const local = readLocalConfig(localConfigPath(env));
  const baseUrl = stripUrl(env.MR_BASE_URL || local.baseUrl || s.ANTHROPIC_BASE_URL || '');
  const apiKey = String(env.MR_API_KEY || local.apiKey || s.ANTHROPIC_AUTH_TOKEN || '').trim();
  const chatBaseUrl = stripUrl(env.MR_CHAT_BASE_URL || local.chatBaseUrl || '');
  const chatApiKey = String(env.MR_CHAT_API_KEY || local.chatApiKey || '').trim();
  const mock = env.MR_MOCK === '1';
  const port = Number(env.MR_PORT) || 5188;
  const dataDir = env.MR_DATA_DIR ? path.resolve(env.MR_DATA_DIR) : path.join(ROOT, 'data');
  return {
    root: ROOT,
    port,
    dataDir,
    mock,
    baseUrl,
    apiKey,
    chatBaseUrl,
    chatApiKey,
    defaultPrimaryProvider: local.defaultPrimaryProvider || 'antigravity',
    defaultPrimaryModel: local.defaultPrimaryModel || DEFAULT_MODELS.antigravity,
    defaultPeerProvider: local.defaultPeerProvider || 'kimicode',
    defaultPeerModel: local.defaultPeerModel || DEFAULT_MODELS.kimicode,
    defaultJudgeProvider: local.defaultJudgeProvider || 'antigravity',
    defaultJudgeModel: local.defaultJudgeModel || DEFAULT_MODELS.antigravity,
    env,
  };
}

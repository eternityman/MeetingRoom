// 本机 AI IDE/CLI 配置探测与导入（注册式：新增一家 = 加一个 detector）
// 安全约定：detectSources 只回元数据（含 baseUrl，不含任何 key）；key 的提取只发生在服务端 extractSource，
//           由 POST /api/setup {source} 触发后直接落本地文件，永不经过前端响应体。
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

function readJsonSafe(f) {
  try { return JSON.parse(fs.readFileSync(f, 'utf8')); } catch { return null; }
}

// JSONC（带 // 注释）容错读：copilot 的 config.json 是这种格式；行内注释按引号外判定，避免吃掉 https:// 里的 //
function readJsoncSafe(f) {
  try {
    const t = fs.readFileSync(f, 'utf8')
      .split(/\r?\n/)
      .map(l => {
        let inStr = false;
        let q = '';
        for (let i = 0; i < l.length; i++) {
          const c = l[i];
          if (inStr) {
            if (c === '\\') i++;
            else if (c === q) inStr = false;
            continue;
          }
          if (c === '"' || c === "'") { inStr = true; q = c; continue; }
          if (c === '/' && l[i + 1] === '/') return l.slice(0, i);
        }
        return l;
      })
      .join('\n');
    return JSON.parse(t || '{}');
  } catch { return null; }
}

// 最小 TOML 子集解析：[section]（含 a.b 形式）+ key = "字符串"；够读 codex config.toml，不做完整规范
export function parseTomlSubset(text) {
  const out = {};
  let sec = out;
  for (const raw of String(text).split(/\r?\n/)) {
    const line = raw.trim();
    if (!line || line.startsWith('#')) continue;
    const mSec = line.match(/^\[([^\]]+)\]$/);
    if (mSec) { sec = out[mSec[1]] ||= {}; continue; }
    const mKv = line.match(/^([A-Za-z0-9_.-]+)\s*=\s*(.*)$/);
    if (!mKv) continue;
    let v = mKv[2].trim();
    const q = v[0];
    if (q === '"' || q === "'") {
      const end = v.indexOf(q, 1);
      v = end > 0 ? v.slice(1, end) : v.slice(1);
    }
    sec[mKv[1]] = v;
  }
  return out;
}

function codexInfo(home, env) {
  const cfgPath = path.join(home, '.codex', 'config.toml');
  if (!fs.existsSync(cfgPath)) return { present: false };
  let text = '';
  try { text = fs.readFileSync(cfgPath, 'utf8'); } catch { return { present: false }; }
  const t = parseTomlSubset(text);
  const ids = Object.keys(t).filter(k => k.startsWith('model_providers.'));
  const activeId = t.model_provider && ids.includes(`model_providers.${t.model_provider}`) ? `model_providers.${t.model_provider}` : ids[0];
  const prov = activeId ? t[activeId] : {};
  const baseUrl = String(prov.base_url || '').trim();
  const keyName = String(prov.env_key || '').trim();
  const apiKey = keyName ? String(env[keyName] || '').trim() : '';
  const hasOauth = !!readJsonSafe(path.join(home, '.codex', 'auth.json'));
  return { present: true, baseUrl, keyName, apiKey, hasOauth, provider: activeId ? activeId.replace('model_providers.', '') : '' };
}

// 通用明文预留扫描：目录下的 settings/config/models.json（含一层嵌套）里找 baseUrl+apiKey 明文对；
// 各家 IDE 今天多为登录态/加密存储，扫不到就诚实标「不可导入」，将来写盘了自动升级可一键应用
const PLAIN_FILES = ['settings.json', 'config.json', 'models.json'];
function findPlainEndpoint(dirs) {
  for (const d of dirs) {
    if (!d || !fs.existsSync(d)) continue;
    for (const f of PLAIN_FILES) {
      const o = readJsoncSafe(path.join(d, f));
      if (!o || typeof o !== 'object') continue;
      const cands = [o, ...Object.values(o).filter(v => v && typeof v === 'object' && !Array.isArray(v))];
      for (const c of cands) {
        const baseUrl = String(c.baseUrl || c.base_url || c.url || '').trim();
        const apiKey = String(c.apiKey || c.api_key || '').trim();
        if (baseUrl && apiKey) return { baseUrl, apiKey, file: path.join(d, f) };
      }
    }
  }
  return null;
}

const plainDetector = (id, label, dirsOf, noPlainNote) => ({
  id,
  label,
  pathOf: ({ home, env }) => dirsOf({ home, env })[0] || '',
  detect: ({ home, env }) => {
    const dirs = dirsOf({ home, env }).filter(d => d && fs.existsSync(d));
    if (!dirs.length) return { present: false, note: `未检测到 ${label} 配置目录` };
    const got = findPlainEndpoint(dirs);
    if (got) return { present: true, usable: true, baseUrl: normBase(got.baseUrl), note: `${path.basename(got.file)} 读到明文 baseUrl + apiKey，可一键应用（协议兼容性未验证，应用后请试连）` };
    return { present: true, usable: false, note: noPlainNote };
  },
  extract: ({ home, env }) => {
    const got = findPlainEndpoint(dirsOf({ home, env }));
    return got ? { baseUrl: normBase(got.baseUrl), apiKey: got.apiKey } : null;
  },
});

// 探测器注册表：每项给出列表元数据；extract 返回 {baseUrl, apiKey} 或 null
// OpenAI 式 /v1 挂载不能直接当 baseUrl（本站自拼 /v1/messages 会叠成 /v1/v1/…，实测 404）；去尾后根挂载实测可用
const normBase = u => String(u || '').trim().replace(/\/+$/, '').replace(/\/v1$/, '');

const DETECTORS = [
  {
    id: 'env',
    label: '环境变量 GS_BASE_URL / GS_API_KEY',
    pathOf: () => '(process env)',
    detect: ({ env }) => {
      const baseUrl = String(env.GS_BASE_URL || '').trim();
      const apiKey = String(env.GS_API_KEY || '').trim();
      const present = !!(baseUrl || apiKey);
      return {
        present, baseUrl, usable: !!(baseUrl && apiKey),
        note: present ? '生效时优先级最高；选它 = 清除本地文件、跟随环境变量' : '未设置',
      };
    },
    extract: ({ env }) => {
      const baseUrl = String(env.GS_BASE_URL || '').trim();
      const apiKey = String(env.GS_API_KEY || '').trim();
      return baseUrl && apiKey ? { baseUrl, apiKey } : null;
    },
  },
  {
    id: 'claude',
    label: 'Claude Code',
    pathOf: ({ home }) => path.join(home, '.claude', 'settings.json'),
    detect: ({ home }) => {
      const s = (readJsonSafe(path.join(home, '.claude', 'settings.json')) || {}).env || {};
      const baseUrl = String(s.ANTHROPIC_BASE_URL || '').trim();
      const apiKey = String(s.ANTHROPIC_AUTH_TOKEN || '').trim();
      const present = !!(baseUrl || apiKey);
      return {
        present, baseUrl, usable: !!(baseUrl && apiKey),
        note: present
          ? (baseUrl && apiKey ? '读到 env.ANTHROPIC_BASE_URL / AUTH_TOKEN，可一键应用' : '配置不完整（缺 base 或 key）')
          : '未检测到 settings.json 或其 env 块',
      };
    },
    extract: ({ home }) => {
      const s = (readJsonSafe(path.join(home, '.claude', 'settings.json')) || {}).env || {};
      const baseUrl = String(s.ANTHROPIC_BASE_URL || '').trim();
      const apiKey = String(s.ANTHROPIC_AUTH_TOKEN || '').trim();
      return baseUrl && apiKey ? { baseUrl, apiKey } : null;
    },
  },
  {
    id: 'codex',
    label: 'Codex CLI',
    pathOf: ({ home }) => path.join(home, '.codex', 'config.toml'),
    detect: ({ home, env }) => {
      const c = codexInfo(home, env);
      if (!c.present) return { present: false, note: '未检测到 ~/.codex/config.toml' };
      const notes = [];
      if (c.baseUrl && c.apiKey) notes.push(`provider「${c.provider}」base_url + env_key(${c.keyName}) 均可读，可一键应用（协议兼容性未验证，应用后请试连）`);
      else if (c.baseUrl) notes.push(`provider「${c.provider}」有 base_url；key 在环境变量 ${c.keyName || '(未声明 env_key)'}，本进程读不到，选中后需手贴 key`);
      else notes.push('config.toml 里没有可用的 model_providers base_url');
      if (c.hasOauth && !c.apiKey) notes.push('另检测到 OpenAI OAuth 登录态（协议不兼容，本站用不了）');
      return { present: true, baseUrl: normBase(c.baseUrl), usable: !!(c.baseUrl && c.apiKey), note: notes.join('；') };
    },
    extract: ({ home, env }) => {
      const c = codexInfo(home, env);
      return c.present && c.baseUrl && c.apiKey ? { baseUrl: normBase(c.baseUrl), apiKey: c.apiKey } : null;
    },
  },
  {
    id: 'codebuddy',
    label: 'CodeBuddy',
    pathOf: ({ home }) => path.join(home, '.codebuddy', 'models.json'),
    detect: ({ home }) => {
      const d = readJsonSafe(path.join(home, '.codebuddy', 'models.json'));
      const list = Array.isArray(d && d.models) ? d.models : [];
      const m = list.find(x => x && typeof x.url === 'string' && x.url && typeof x.apiKey === 'string' && x.apiKey) || null;
      if (!m) return { present: !!d, usable: false, note: d ? 'models.json 存在但没有含 url + apiKey 的模型条目' : '未检测到 ~/.codebuddy/models.json' };
      const raw = String(m.url).trim().replace(/\/+$/, '');
      const stripped = raw.endsWith('/v1');
      return {
        present: true, usable: true, baseUrl: normBase(raw),
        note: `模型「${m.id || m.name || '?'}」url + apiKey 可读${stripped ? '；已去掉 OpenAI 式 /v1 尾缀（本站自拼 /v1/messages）' : ''}；协议兼容性未验证，应用后请试连`,
      };
    },
    extract: ({ home }) => {
      const d = readJsonSafe(path.join(home, '.codebuddy', 'models.json'));
      const list = Array.isArray(d && d.models) ? d.models : [];
      const m = list.find(x => x && typeof x.url === 'string' && x.url && typeof x.apiKey === 'string' && x.apiKey) || null;
      return m ? { baseUrl: normBase(m.url), apiKey: String(m.apiKey) } : null;
    },
  },
  {
    // 实测：~/.copilot/config.json 只有启动元数据，凭据在 OS keychain / GitHub 登录态，磁盘无明文可导入
    id: 'copilot',
    label: 'GitHub Copilot',
    pathOf: ({ home }) => path.join(home, '.copilot'),
    detect: ({ home }) => {
      const dir = path.join(home, '.copilot');
      if (!fs.existsSync(dir)) return { present: false, note: '未检测到 ~/.copilot' };
      const got = findPlainEndpoint([dir]);
      if (got) return { present: true, usable: true, baseUrl: normBase(got.baseUrl), note: `${path.basename(got.file)} 读到明文 baseUrl + apiKey，可一键应用（协议兼容性未验证，应用后请试连）` };
      return { present: true, usable: false, note: '检测到 ~/.copilot 但无可导入的明文 endpoint+key（凭据在 OS keychain / GitHub 登录态）；有 GitHub PAT 可手填 GitHub Models 端点' };
    },
    extract: ({ home }) => {
      const got = findPlainEndpoint([path.join(home, '.copilot')]);
      return got ? { baseUrl: normBase(got.baseUrl), apiKey: got.apiKey } : null;
    },
  },
  plainDetector('trae', 'Trae', ({ home }) => [path.join(home, '.trae')],
    '检测到 ~/.trae 但无可导入的明文 endpoint+key（凭据在 Trae 登录态/云端）；请手填'),
  plainDetector('cursor', 'Cursor', ({ home, env }) => [path.join(home, '.cursor'), env.APPDATA && path.join(env.APPDATA, 'Cursor', 'User')],
    '检测到 Cursor 目录但无可导入的明文 endpoint+key（API key 在加密存储 state.vscdb / 登录态）；请手填'),
  plainDetector('kling', 'Kling', ({ home }) => [path.join(home, '.kling')],
    '检测到 ~/.kling 但无可读取的 endpoint+key（凭据在登录态）；请手填'),
  {
    id: 'gemini',
    label: 'Gemini / CLI',
    pathOf: ({ home }) => path.join(home, '.gemini'),
    detect: ({ home, env }) => {
      const dir = path.join(home, '.gemini');
      const hasEnvKey = !!(env.GS_GEMINI_API_KEY || env.GEMINI_API_KEY);
      const present = hasEnvKey || fs.existsSync(dir);
      if (!present) return { present: false, note: '未检测到 ~/.gemini 或 GEMINI_API_KEY' };
      return {
        present: true,
        usable: false,
        note: hasEnvKey
          ? '检测到环境变量 GEMINI_API_KEY；可在生图引擎切换为「Gemini 原生 API」，或直接使用「外部协作模式」导入网页版 Gemini 下载图'
          : '检测到 ~/.gemini；生图可在模型弹窗切到「外部协作模式」，复制 Prompt 去网页版 Gemini 生成后直接拖入或去背导入',
      };
    },
    extract: () => null,
  },
  {
    id: 'antigravity',
    label: 'Antigravity',
    pathOf: ({ home }) => path.join(home, '.gemini', 'antigravity'),
    detect: ({ home }) => {
      const dir = path.join(home, '.gemini', 'antigravity');
      if (!fs.existsSync(dir)) return { present: false, note: '未检测到 ~/.gemini/antigravity' };
      return {
        present: true,
        usable: false,
        note: '检测到 Antigravity 工作环境；切到「外部协作模式」后，可一键复制清单让 Antigravity 生图并保存至项目 inbox/ 自动导入',
      };
    },
    extract: () => null,
  },
  {
    id: 'workbuddy',
    label: 'WorkBuddy',
    pathOf: ({ home }) => path.join(home, '.workbuddy'),
    detect: ({ home }) => {
      const dir = path.join(home, '.workbuddy');
      if (!fs.existsSync(dir)) return { present: false, note: '未检测到 ~/.workbuddy' };
      const d = readJsonSafe(path.join(dir, 'models.json'));
      const list = Array.isArray(d) ? d : (Array.isArray(d?.models) ? d.models : []);
      const m = list.find(x => x && typeof x.url === 'string' && x.url && typeof x.apiKey === 'string' && x.apiKey) || null;
      if (m) {
        return {
          present: true,
          usable: true,
          baseUrl: normBase(m.url),
          note: `WorkBuddy models.json 可读取端点（${m.id || m.name || '?'}），或切到「外部协作模式」协同出图`,
        };
      }
      return {
        present: true,
        usable: false,
        note: '检测到 WorkBuddy（~/.workbuddy）；生图推荐切到「外部协作模式」，生成后拖入/扫描 inbox 自动入库质检',
      };
    },
    extract: ({ home }) => {
      const d = readJsonSafe(path.join(home, '.workbuddy', 'models.json'));
      const list = Array.isArray(d) ? d : (Array.isArray(d?.models) ? d.models : []);
      const m = list.find(x => x && typeof x.url === 'string' && x.url && typeof x.apiKey === 'string' && x.apiKey) || null;
      return m ? { baseUrl: normBase(m.url), apiKey: String(m.apiKey) } : null;
    },
  },
  // 新增 IDE 照此加一项：pathOf/detect 只给元数据，extract 在服务端取 key；格式未知就先 detect 标 present+usable:false 引导手填
];

export function detectSources({ home, env = process.env } = {}) {
  const h = home || env.GS_HOME || os.homedir();
  const ctx = { home: h, env };
  return DETECTORS.map(d => {
    const r = d.detect(ctx) || {};
    return { id: d.id, label: d.label, path: d.pathOf(ctx), present: !!r.present, usable: !!r.usable, baseUrl: r.baseUrl || '', note: r.note || '' };
  });
}

export function extractSource(id, { home, env = process.env } = {}) {
  const h = home || env.GS_HOME || os.homedir();
  const d = DETECTORS.find(x => x.id === id);
  return d ? d.extract({ home: h, env }) : null;
}

async function fetchJsonQuick(fetchImpl, url, timeoutMs) {
  const ac = new AbortController();
  const timer = setTimeout(() => ac.abort(), timeoutMs);
  try {
    const r = await fetchImpl(url, { method: 'GET', signal: ac.signal });
    if (!r.ok) return null;
    return await r.json().catch(() => null);
  } catch {
    return null;
  } finally {
    clearTimeout(timer);
  }
}

function findInstalledDirs(candidates, markerFiles, fsImpl) {
  const found = [];
  const seen = new Set();
  for (const raw of candidates.filter(Boolean)) {
    const dir = path.resolve(raw);
    if (seen.has(dir)) continue;
    seen.add(dir);
    try {
      if (!fsImpl.existsSync(dir)) continue;
      if (markerFiles.some(m => fsImpl.existsSync(path.join(dir, m)))) found.push(dir);
    } catch { /* ignore */ }
  }
  return found;
}

export function findAgyBin({ home, env = process.env, fsImpl = fs } = {}) {
  const h = home || env.GS_HOME || os.homedir();
  const candidates = [
    env.GS_AGY_BIN,
    path.join(h, 'AppData', 'Local', 'agy', 'bin', 'agy.exe'),
    path.join(h, '.local', 'bin', 'agy'),
    '/usr/local/bin/agy',
  ];
  const pathParts = String(env.PATH || env.Path || '').split(path.delimiter).filter(Boolean);
  for (const dir of pathParts) {
    candidates.push(path.join(dir, process.platform === 'win32' ? 'agy.exe' : 'agy'));
  }
  for (const c of candidates.filter(Boolean)) {
    try { if (fsImpl.existsSync(c)) return path.resolve(c); } catch { /* ignore */ }
  }
  return '';
}

// 本地生图工具安全探测（Antigravity CLI + SD WebUI / ComfyUI 目录与端口快检）
export async function detectLocalSdTools({ home, env = process.env, sdUrl = '', probeHttp = true, timeoutMs = 800, fsImpl = fs, fetchImpl = fetch } = {}) {
  const h = home || env.GS_HOME || os.homedir();
  const agyBin = findAgyBin({ home: h, env, fsImpl });
  const roots = [h, 'C:\\', 'D:\\', 'E:\\', 'C:\\AI', 'D:\\AI', 'E:\\AI', path.join(h, 'AI')];
  const webuiDirs = findInstalledDirs([
    env.SD_WEBUI_HOME,
    ...roots.flatMap(r => ['stable-diffusion-webui', 'stable-diffusion-webui-forge', 'sd-webui-aki', 'sd-webui-aki-v4'].map(n => path.join(r, n))),
  ], ['webui-user.bat', 'webui.bat', 'webui.sh', 'launch.py'], fsImpl);

  const comfyDirs = findInstalledDirs([
    env.COMFYUI_HOME,
    ...roots.flatMap(r => [
      path.join(r, 'ComfyUI'),
      path.join(r, 'ComfyUI_windows_portable'),
      path.join(r, 'ComfyUI_windows_portable', 'ComfyUI'),
    ]),
  ], ['main.py', 'run_nvidia_gpu.bat', 'run_cpu.bat'], fsImpl);

  const uniqUrls = arr => [...new Set(arr.map(u => String(u || '').trim().replace(/\/+$/, '')).filter(Boolean))];
  const cleanCustom = String(sdUrl || '').trim().replace(/\/+$/, '');
  const webuiUrls = uniqUrls([env.SD_WEBUI_URL, cleanCustom, 'http://127.0.0.1:7860', 'http://127.0.0.1:7861']);
  const comfyUrls = uniqUrls([env.COMFYUI_URL, cleanCustom, 'http://127.0.0.1:8188']);

  let webuiRun = null;
  let comfyRun = null;
  if (probeHttp) {
    const [wRes, cRes] = await Promise.all([
      Promise.all(webuiUrls.map(async u => {
        const d = await fetchJsonQuick(fetchImpl, `${u}/sdapi/v1/sd-models`, timeoutMs);
        if (!Array.isArray(d)) return null;
        return { url: u, models: d.map(m => m?.model_name || m?.title).filter(Boolean).slice(0, 60) };
      })),
      Promise.all(comfyUrls.map(async u => {
        const stats = await fetchJsonQuick(fetchImpl, `${u}/system_stats`, timeoutMs);
        if (!stats || typeof stats !== 'object' || (!stats.system && !stats.devices)) return null;
        const ckptInfo = await fetchJsonQuick(fetchImpl, `${u}/object_info/CheckpointLoaderSimple`, timeoutMs);
        const ckpts = ckptInfo?.CheckpointLoaderSimple?.input?.required?.ckpt_name?.[0];
        return { url: u, models: Array.isArray(ckpts) ? ckpts.filter(x => typeof x === 'string').slice(0, 60) : [] };
      })),
    ]);
    webuiRun = wRes.find(Boolean) || null;
    comfyRun = cRes.find(Boolean) || null;
  }

  const tools = [
    {
      id: 'sd-webui',
      label: 'SD WebUI / Forge',
      running: !!webuiRun,
      url: webuiRun?.url || env.SD_WEBUI_URL || 'http://127.0.0.1:7860',
      defaultUrl: 'http://127.0.0.1:7860',
      installedPaths: webuiDirs,
      models: webuiRun?.models || [],
      note: webuiRun
        ? `运行中（${webuiRun.url}，${webuiRun.models.length} 个模型）`
        : webuiDirs.length
          ? `检测到本地目录：${webuiDirs[0]}（服务未启动；启动时加 --api 参数即可直连出图）`
          : '未检测到本地 WebUI 服务或安装目录（默认端口 7860）',
    },
    {
      id: 'comfyui',
      label: 'ComfyUI',
      running: !!comfyRun,
      url: comfyRun?.url || env.COMFYUI_URL || 'http://127.0.0.1:8188',
      defaultUrl: 'http://127.0.0.1:8188',
      installedPaths: comfyDirs,
      models: comfyRun?.models || [],
      note: comfyRun
        ? `运行中（${comfyRun.url}，${comfyRun.models.length} 个 Checkpoint）`
        : comfyDirs.length
          ? `检测到本地目录：${comfyDirs[0]}（服务未启动；运行后可直接在端口 8188 出图）`
          : '未检测到本地 ComfyUI 服务或安装目录（默认端口 8188）',
    },
  ];
  return {
    detectedAny: !!agyBin || tools.some(t => t.running || t.installedPaths.length > 0),
    runningCount: (agyBin ? 1 : 0) + tools.filter(t => t.running).length,
    agyReady: !!agyBin,
    agyBin,
    tools,
  };
}

// 通用本机 CLI 可执行文件查找（用于 claude / codex / agy 等免 Key 对话驱动）
export function findCliBin(name, { env = process.env, extra = [] } = {}) {
  const isWin = process.platform === 'win32';
  const exts = isWin ? ['.exe', '.cmd', '.bat', ''] : [''];
  for (const p of extra) {
    if (p && fs.existsSync(p)) return p;
  }
  const pathDirs = String(env.PATH || env.Path || '').split(path.delimiter).filter(Boolean);
  for (const dir of pathDirs) {
    for (const ext of exts) {
      const cand = path.join(dir, name.endsWith(ext) ? name : `${name}${ext}`);
      if (fs.existsSync(cand)) return cand;
    }
  }
  return null;
}

export function detectLocalChatClients({ env = process.env, home = os.homedir() } = {}) {
  const localApp = env.LOCALAPPDATA || path.join(home, 'AppData', 'Local');
  const appData = env.APPDATA || path.join(home, 'AppData', 'Roaming');
  const agyBin = findAgyBin({ env, home });
  const claudeBin = findCliBin('claude', {
    env,
    extra: [
      path.join(home, '.local', 'bin', 'claude.exe'),
      path.join(home, '.local', 'bin', 'claude'),
      path.join(appData, 'npm', 'claude.cmd'),
    ],
  });
  const codexBin = findCliBin('codex', {
    env,
    extra: [
      path.join(appData, 'npm', 'codex.cmd'),
      path.join(localApp, 'Programs', 'codex', 'codex.exe'),
    ],
  });
  const kimiBin = findCliBin('kimi', {
    env,
    extra: [
      env.GS_KIMI_BIN,
      path.join(home, '.kimi-code', 'bin', 'kimi.exe'),
      path.join(home, '.kimi-code', 'bin', 'kimi'),
      path.join(home, '.local', 'bin', 'kimi.exe'),
      path.join(appData, 'npm', 'kimi.cmd'),
    ],
  });
  const ollamaBin = findCliBin('ollama', {
    env,
    extra: [path.join(localApp, 'Programs', 'Ollama', 'ollama.exe')],
  });
  const hasWorkbuddy = fs.existsSync(path.join(home, '.workbuddy'));
  const workbuddySource = hasWorkbuddy ? extractSource('workbuddy', { home, env }) : null;
  return {
    antigravity: { ready: !!agyBin, bin: agyBin, label: 'Antigravity CLI (agy)' },
    'claude-cli': { ready: !!claudeBin, bin: claudeBin, label: 'Claude Code CLI (claude)' },
    codex: { ready: !!codexBin, bin: codexBin, label: 'Codex CLI (codex)' },
    kimicode: { ready: !!kimiBin, bin: kimiBin, label: 'Kimi Code CLI (kimi)' },
    ollama: { ready: !!ollamaBin, bin: ollamaBin, label: 'Ollama 本地模型' },
    workbuddy: {
      ready: !!workbuddySource,
      present: hasWorkbuddy,
      label: 'WorkBuddy（模型 API）',
      note: workbuddySource
        ? '已检测到 WorkBuddy 模型端点，可作为协作室 API 伙伴'
        : '检测到 WorkBuddy 桌面端；协作调用需在 models.json 配置模型 url / apiKey，也可使用其他 CLI 或 API 伙伴',
    },
  };
}

// 从本机工具配置（~/.kimi-code/config.toml、~/.workbuddy/models.json）读取可用模型列表
export function detectLocalProviderModels({ home = os.homedir() } = {}) {
  const out = { kimicode: [], workbuddy: [] };
  try {
    const raw = fs.readFileSync(path.join(home, '.kimi-code', 'config.toml'), 'utf8');
    let defaultModel = '';
    let currentId = '';
    const byId = new Map();
    for (const line of raw.split(/\r?\n/)) {
      const t = line.trim();
      if (!t || t.startsWith('#')) continue;
      const def = !currentId && t.match(/^default_model\s*=\s*["']([^"']+)["']/);
      if (def) { defaultModel = def[1].trim(); continue; }
      const sec = t.match(/^\[(.+)\]$/);
      if (sec) {
        const m = sec[1].trim().match(/^models\.(?:"([^"]+)"|'([^']+)'|([^\s.\]]+))$/);
        currentId = m ? (m[1] || m[2] || m[3] || '').trim() : '';
        if (currentId && !byId.has(currentId)) byId.set(currentId, { id: currentId, label: currentId });
        continue;
      }
      if (currentId) {
        const dn = t.match(/^display_name\s*=\s*["']([^"']+)["']/);
        if (dn) byId.set(currentId, { id: currentId, label: `${dn[1].trim()} (${currentId})` });
      }
    }
    const list = [...byId.values()];
    if (defaultModel && byId.has(defaultModel)) {
      list.sort((a, b) => (a.id === defaultModel ? -1 : b.id === defaultModel ? 1 : 0));
    }
    out.kimicode = list;
  } catch { /* ignore */ }

  try {
    const d = readJsonSafe(path.join(home, '.workbuddy', 'models.json'));
    const list = Array.isArray(d) ? d : (Array.isArray(d?.models) ? d.models : []);
    const seen = new Set();
    for (const m of list) {
      const id = String(m?.id || m?.model || '').trim();
      if (!id || seen.has(id)) continue;
      seen.add(id);
      const name = String(m?.name || '').trim();
      out.workbuddy.push({ id, label: name && name !== id ? `${name} (${id})` : id });
    }
  } catch { /* ignore */ }

  return out;
}

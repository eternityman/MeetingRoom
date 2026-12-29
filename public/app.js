const $ = id => document.getElementById(id);

const STATUS_LABELS = {
  discussing: '讨论中',
  spec_ready: '共识已定稿',
  implementing: '实施中',
  verified: '已验收',
};

const CHARACTERS = {
  gemini:   { id: 'gemini',   name: 'Gemini',   title: '偶像',     avatar: '/avatars/gemini.png',   color: '#a78bfa' },
  kimi:     { id: 'kimi',     name: 'Kimi',     title: '言之少女', avatar: '/avatars/kimi.png',     color: '#93c5fd' },
  claude:   { id: 'claude',   name: 'Claude',   title: '学者',     avatar: '/avatars/claude.png',   color: '#fb923c' },
  gpt:      { id: 'gpt',      name: 'GPT',      title: '守护龙女', avatar: '/avatars/gpt.png',      color: '#cbd5e1' },
  deepseek: { id: 'deepseek', name: 'DeepSeek', title: '小助手',   avatar: '/avatars/deepseek.png', color: '#38bdf8' },
  qwen:     { id: 'qwen',     name: 'Qwen',     title: '雅致',     avatar: '/avatars/qwen.png',     color: '#60a5fa' },
  zai:      { id: 'zai',      name: 'Z.AI',     title: '记录员',   avatar: '/avatars/zai.png',      color: '#94a3b8' },
  mistral:  { id: 'mistral',  name: 'Mistral',  title: '魔女',     avatar: '/avatars/mistral.png',  color: '#f97316' },
  grok:     { id: 'grok',     name: 'Grok',     title: '小恶魔',   avatar: '/avatars/grok.png',     color: '#facc15' },
};

function getCharacter(provider = '', model = '') {
  const m = String(model || '').toLowerCase();
  const p = String(provider || '').toLowerCase();
  if (m.includes('kimi') || p === 'kimicode') return CHARACTERS.kimi;
  if (m.includes('claude') || p === 'claude-cli') return CHARACTERS.claude;
  if (m.includes('deepseek')) return CHARACTERS.deepseek;
  if (m.includes('qwen')) return CHARACTERS.qwen;
  if (m.includes('glm') || m.includes('zhipu')) return CHARACTERS.zai;
  if (m.includes('mistral') || m.includes('mixtral')) return CHARACTERS.mistral;
  if (m.includes('grok')) return CHARACTERS.grok;
  if (m.includes('gpt') || /^o\d/.test(m) || p === 'codex') return CHARACTERS.gpt;
  if (m.includes('gemini') || p === 'antigravity') return CHARACTERS.gemini;
  if (p === 'anthropic') return CHARACTERS.claude;
  return CHARACTERS.gpt;
}

const ANIM_ROWS = {
  lonely: 0,    // 寂寞 / 待机
  curious: 1,   // 疑问 / 思考
  happy: 2,     // 开心 / 发言
  serious: 3,   // 认真 / 挑刺
  celebrate: 4, // 庆祝 / 共识达成
};

function renderCharAvatar(ch, { mood = 'lonely', size = 'msg', imgClass = 'msg-avatar', bobbing = false, withStageGlow = false } = {}) {
  const spritesMap = state.meta?.availableSprites || {};
  const meta = Array.isArray(spritesMap)
    ? (spritesMap.includes(ch.id) ? { cols: 8, rows: 5 } : null)
    : spritesMap[ch.id];
  const titleAttr = `${escapeHtml(ch.name)} · ${escapeHtml(ch.title)}`;
  const bobClass = bobbing ? 'is-bobbing' : '';
  let inner;
  if (meta) {
    const cols = meta.cols || 8;
    const rows = meta.rows || 5;
    const row = ANIM_ROWS[mood] ?? 0;
    const endX = ((cols * 100) / Math.max(1, cols - 1)).toFixed(4);
    const dur = (cols >= 12 ? cols * 0.095 : cols * 0.13).toFixed(2);
    const sizeClass = size === 'stage' ? 'stage-size' : size === 'large' ? 'large' : 'msg-size';
    inner = `<div class="sprite-avatar mood-${mood} ${sizeClass} ${bobClass}" style="--anim-cols:${cols};--anim-rows:${rows};--anim-row:${row};--anim-end-x:${endX}%;--anim-dur:${dur}s;--char-color:${ch.color};background-image:url('/sprites/${ch.id}.png');" title="${titleAttr}"></div>`;
  } else {
    inner = `<img class="${imgClass} ${bobClass}" src="${ch.avatar}" alt="${escapeHtml(ch.name)}" title="${titleAttr}" />`;
  }
  return withStageGlow ? `<div class="avatar-stage-wrap" style="--char-color:${ch.color}">${inner}</div>` : inner;
}

const MAX_IMAGES = 4;
const SCROLL_BOTTOM_THRESHOLD = 80;

const state = {
  meta: null,
  rooms: [],
  activeId: '',
  room: null,
  git: null,
  pendingImages: [],
  pendingUploads: 0,
  specOpen: true,
  participantsDirty: false,
  categoryFilter: '', // '' = 全部, '__uncategorized__' = 未分类, 其他 = 具体分类名
  showArchived: false,
  ctxRoomId: '',
  decisionListMode: 'selected', // 'selected' | 'all'
  decisionListCollapsed: true,
  specViewMode: 'preview', // 'preview' | 'edit'
  roomTasks: new Map(), // roomId -> { busy, kind, thinking, celebrateUntil, participants }
  specDrafts: new Map(), // roomId -> 未保存的 Spec 文本
};

let thinkingTicker = null;
let selectRoomSeq = 0;
let creatingRoom = false;
let unseenBelowCount = 0;
let prevRenderedMsgCount = 0;
let prevLastRenderedMsgId = '';
const pollingRemoteRooms = new Set();

function getRoomTask(roomId) {
  if (!roomId) return null;
  if (!state.roomTasks.has(roomId)) {
    state.roomTasks.set(roomId, { busy: false, kind: '', thinking: null, celebrateUntil: 0 });
  }
  return state.roomTasks.get(roomId);
}

function activeRoomTask() {
  return state.activeId ? state.roomTasks.get(state.activeId) || null : null;
}

async function api(url, opts = {}) {
  const res = await fetch(url, {
    headers: { 'content-type': 'application/json', ...(opts.headers || {}) },
    ...opts,
  });
  const data = await res.json().catch(() => ({}));
  if (!res.ok) throw new Error(data.error || `请求失败 (${res.status})`);
  return data;
}

let toastTimer = null;
function toast(msg) {
  const el = $('toast');
  el.textContent = msg;
  clearTimeout(toastTimer);
  el.style.display = '';
  if (typeof el.showPopover === 'function') {
    try { if (!el.matches(':popover-open')) el.showPopover(); } catch { el.style.display = 'block'; }
  } else {
    el.style.display = 'block';
  }
  toastTimer = setTimeout(() => {
    if (typeof el.hidePopover === 'function') {
      try { if (el.matches(':popover-open')) el.hidePopover(); } catch { /* ignore */ }
    }
    el.style.display = '';
  }, 3200);
}

function openDialog(idOrEl) {
  const d = typeof idOrEl === 'string' ? $(idOrEl) : idOrEl;
  if (d && !d.open && typeof d.showModal === 'function') d.showModal();
}

function closeDialog(idOrEl) {
  const d = typeof idOrEl === 'string' ? $(idOrEl) : idOrEl;
  if (d && d.open && typeof d.close === 'function') d.close();
}

function setupDialogLightDismissFallback() {
  if (!('HTMLDialogElement' in window) || 'closedBy' in HTMLDialogElement.prototype) return;
  for (const dialog of document.querySelectorAll('dialog[closedby="any"]')) {
    let pressedOutside = false;
    const outside = e => {
      const r = dialog.getBoundingClientRect();
      return e.clientX < r.left || e.clientX > r.right || e.clientY < r.top || e.clientY > r.bottom;
    };
    dialog.addEventListener('pointerdown', e => { pressedOutside = outside(e); });
    dialog.addEventListener('pointerup', e => {
      if (pressedOutside && outside(e)) dialog.close();
      pressedOutside = false;
    });
  }
}

function escapeHtml(s) {
  return String(s ?? '').replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
}

// 轻量安全 Markdown 渲染器（支持标题、粗体/斜体、行内代码、代码块+复制、表格、列表、引用、分隔线）
function renderInlineMd(raw) {
  let s = escapeHtml(raw);
  s = s.replace(/`([^`\n]+)`/g, '<code>$1</code>');
  s = s.replace(/\*\*([^*]+)\*\*/g, '<strong>$1</strong>');
  s = s.replace(/\*([^*\n]+)\*/g, '<em>$1</em>');
  return s;
}

function renderMarkdown(text) {
  const src = String(text ?? '').replace(/\r\n/g, '\n');
  const codeBlocks = [];
  const placeholdered = src.replace(/```([A-Za-z0-9_+-]*)\n([\s\S]*?)```/g, (_m, lang, code) => {
    const idx = codeBlocks.length;
    codeBlocks.push({ lang: lang || 'text', code: code.replace(/\n$/, '') });
    return `\n@@CODEBLOCK_${idx}@@\n`;
  });

  const lines = placeholdered.split('\n');
  const out = [];
  let i = 0;

  while (i < lines.length) {
    const line = lines[i];
    const trimmed = line.trim();

    if (!trimmed) { i++; continue; }

    const cbMatch = trimmed.match(/^@@CODEBLOCK_(\d+)@@$/);
    if (cbMatch) {
      const cb = codeBlocks[Number(cbMatch[1])];
      out.push(
        `<div class="code-wrap"><div class="code-head"><span>${escapeHtml(cb.lang)}</span><button class="code-copy" type="button" data-code="${escapeHtml(cb.code)}">复制</button></div><pre><code>${escapeHtml(cb.code)}</code></pre></div>`
      );
      i++;
      continue;
    }

    if (/^---+$|^\*\*\*+$/.test(trimmed)) {
      out.push('<hr/>');
      i++;
      continue;
    }

    const hMatch = trimmed.match(/^(#{1,4})\s+(.+)$/);
    if (hMatch) {
      const lvl = hMatch[1].length;
      out.push(`<h${lvl}>${renderInlineMd(hMatch[2])}</h${lvl}>`);
      i++;
      continue;
    }

    // Markdown table
    if (trimmed.includes('|') && i + 1 < lines.length && /^\s*\|?[\s:-]+\|[\s|:-]+\s*$/.test(lines[i + 1])) {
      const parseRow = r => r.trim().replace(/^\||\|$/g, '').split('|').map(c => renderInlineMd(c.trim()));
      const headers = parseRow(trimmed);
      i += 2;
      const rows = [];
      while (i < lines.length && lines[i].trim().includes('|')) {
        rows.push(parseRow(lines[i]));
        i++;
      }
      out.push(`<table><thead><tr>${headers.map(h => `<th>${h}</th>`).join('')}</tr></thead><tbody>${rows.map(r => `<tr>${r.map(c => `<td>${c}</td>`).join('')}</tr>`).join('')}</tbody></table>`);
      continue;
    }

    // Blockquote
    if (trimmed.startsWith('>')) {
      const qLines = [];
      while (i < lines.length && lines[i].trim().startsWith('>')) {
        qLines.push(renderInlineMd(lines[i].trim().replace(/^>\s?/, '')));
        i++;
      }
      out.push(`<blockquote>${qLines.join('<br/>')}</blockquote>`);
      continue;
    }

    // Unordered list
    if (/^[-*+]\s+/.test(trimmed)) {
      const items = [];
      while (i < lines.length && /^\s*[-*+]\s+/.test(lines[i])) {
        items.push(`<li>${renderInlineMd(lines[i].replace(/^\s*[-*+]\s+/, ''))}</li>`);
        i++;
      }
      out.push(`<ul>${items.join('')}</ul>`);
      continue;
    }

    // Ordered list
    if (/^\d+\.\s+/.test(trimmed)) {
      const items = [];
      while (i < lines.length && /^\s*\d+\.\s+/.test(lines[i])) {
        items.push(`<li>${renderInlineMd(lines[i].replace(/^\s*\d+\.\s+/, ''))}</li>`);
        i++;
      }
      out.push(`<ol>${items.join('')}</ol>`);
      continue;
    }

    // Paragraph
    const pLines = [];
    while (
      i < lines.length &&
      lines[i].trim() &&
      !/^(#{1,4}\s+|[-*+]\s+|\d+\.\s+|>|---+$|\*\*\*+$|@@CODEBLOCK_\d+@@$)/.test(lines[i].trim())
    ) {
      pLines.push(renderInlineMd(lines[i]));
      i++;
    }
    out.push(`<p>${pLines.join('<br/>')}</p>`);
  }

  return out.join('');
}

function shortWs(ws) {
  if (!ws) return '纯方案讨论';
  const parts = ws.replace(/[\\/]+$/, '').split(/[\\/]/);
  return parts[parts.length - 1] || ws;
}

function populateProviderSelects() {
  if (!state.meta) return;
  for (const selId of ['p1Provider', 'p2Provider', 'p3Provider']) {
    const sel = $(selId);
    if (sel) sel.innerHTML = state.meta.providers.map(p => `<option value="${p.id}">${escapeHtml(p.label)}</option>`).join('');
  }
  const skillSel = $('roomSkill');
  if (skillSel && Array.isArray(state.meta.skills)) {
    skillSel.innerHTML = state.meta.skills.map(s => `<option value="${escapeHtml(s.id)}" title="${escapeHtml(s.description || '')}">${escapeHtml(s.icon || '✨')} ${escapeHtml(s.name)}</option>`).join('');
  }
}

const CUSTOM_MODEL_VALUE = '__custom__';

function populateModelSelect(provider, selectId, customInputId, currentModel = '') {
  const sel = $(selectId);
  const customInput = $(customInputId);
  const list = state.meta?.modelOptions?.[provider] || [];
  const options = list.map(m => `<option value="${escapeHtml(m.id)}">${escapeHtml(m.label || m.id)}</option>`);
  options.push(`<option value="${CUSTOM_MODEL_VALUE}">自定义模型 ID…</option>`);
  sel.innerHTML = options.join('');

  const match = list.find(m => m.id === currentModel);
  if (match) {
    sel.value = match.id;
    customInput.value = '';
    customInput.classList.add('hidden');
  } else if (currentModel) {
    sel.value = CUSTOM_MODEL_VALUE;
    customInput.value = currentModel;
    customInput.classList.remove('hidden');
  } else if (list.length) {
    sel.value = list[0].id;
    customInput.value = '';
    customInput.classList.add('hidden');
  } else {
    sel.value = CUSTOM_MODEL_VALUE;
    customInput.value = '';
    customInput.classList.remove('hidden');
  }
}

function getSelectedModel(selectId, customInputId) {
  const val = $(selectId).value;
  return val === CUSTOM_MODEL_VALUE ? $(customInputId).value.trim() : val;
}

function setSpecOpen(open) {
  state.specOpen = open;
  $('specPane').classList.toggle('hidden', !open);
  $('specResizer').classList.toggle('hidden', !open);
}

function allCategories() {
  const counts = new Map();
  let uncategorized = 0;
  for (const r of state.rooms) {
    if (r.archived) continue;
    const cat = String(r.category || '').trim();
    if (cat) counts.set(cat, (counts.get(cat) || 0) + 1);
    else uncategorized += 1;
  }
  return { counts, uncategorized };
}

function renderCategoryBar() {
  const bar = $('categoryBar');
  if (!bar) return;
  const { counts, uncategorized } = allCategories();
  if (counts.size === 0) {
    if (state.categoryFilter) state.categoryFilter = '';
    bar.classList.add('hidden');
    bar.innerHTML = '';
    return;
  }
  if (state.categoryFilter && state.categoryFilter !== '__uncategorized__' && !counts.has(state.categoryFilter)) {
    state.categoryFilter = '';
  }
  bar.classList.remove('hidden');
  const activeCount = state.rooms.filter(r => !r.archived).length;
  const items = [
    { key: '', label: `全部 (${activeCount})` },
    ...[...counts.entries()].map(([name, n]) => ({ key: name, label: `${name} (${n})` })),
  ];
  if (uncategorized > 0) items.push({ key: '__uncategorized__', label: `未分类 (${uncategorized})` });
  bar.innerHTML = items.map(it => `
    <button type="button" class="cat-filter-btn ${state.categoryFilter === it.key ? 'active' : ''}" data-cat="${escapeHtml(it.key)}" title="${escapeHtml(it.label)}">${escapeHtml(it.label)}</button>
  `).join('');
  bar.querySelectorAll('.cat-filter-btn').forEach(btn => {
    btn.addEventListener('click', () => {
      state.categoryFilter = btn.dataset.cat || '';
      renderRoomList();
    });
  });
}

function renderRoomItemHtml(r) {
  const cat = String(r.category || '').trim();
  const isBusy = !!state.roomTasks.get(r.id)?.busy;
  const tagsHtml = (cat || r.archived)
    ? `<div class="room-cat-row">${cat ? `<span class="room-cat-tag" title="${escapeHtml(cat)}">${escapeHtml(cat)}</span>` : ''}${r.archived ? '<span class="room-archived-tag">已归档</span>' : ''}</div>`
    : '';
  return `
    <div class="room-item ${r.id === state.activeId ? 'active' : ''} ${r.archived ? 'archived' : ''}" data-id="${r.id}">
      <div class="room-item-head">
        ${r.pinned ? '<span class="room-pin-ico" title="已置顶">📌</span>' : ''}
        <div class="room-item-title">${escapeHtml(r.title)}</div>
      </div>
      ${tagsHtml}
      <div class="room-item-meta">
        <span class="room-item-ws" title="${escapeHtml(r.workspace || '纯方案讨论')}">${escapeHtml(shortWs(r.workspace))}</span>
        <div class="room-item-badges">
          ${isBusy ? `<span class="room-busy-tag">${state.roomTasks.get(r.id)?.kind === 'dispatch' ? '实施中…' : '生成中…'}</span>` : ''}
          <span class="pill pill-${r.status}">${STATUS_LABELS[r.status] || r.status}</span>
        </div>
      </div>
    </div>
  `;
}

function renderRoomList() {
  renderCategoryBar();
  const el = $('roomList');
  if (!state.rooms.length) {
    el.innerHTML = '<div style="padding:12px;color:#8c95ab;font-size:12px;">暂无研讨议题</div>';
    return;
  }

  const activeRooms = state.rooms.filter(r => {
    if (r.archived) return false;
    if (!state.categoryFilter) return true;
    if (state.categoryFilter === '__uncategorized__') return !String(r.category || '').trim();
    return String(r.category || '').trim() === state.categoryFilter;
  });
  const archivedRooms = state.rooms.filter(r => r.archived);

  let html = activeRooms.length
    ? activeRooms.map(renderRoomItemHtml).join('')
    : '<div style="padding:10px 12px;color:#8c95ab;font-size:12px;">当前分类下暂无活跃议题</div>';

  if (archivedRooms.length) {
    html += `
      <div class="archive-divider">
        <button type="button" class="archive-toggle" id="btnToggleArchived">
          <span>📦 已归档 (${archivedRooms.length})</span>
          <span>${state.showArchived ? '▾' : '▸'}</span>
        </button>
        <div class="archive-list ${state.showArchived ? '' : 'hidden'}">
          ${archivedRooms.map(renderRoomItemHtml).join('')}
        </div>
      </div>
    `;
  }

  el.innerHTML = html;
  el.querySelectorAll('.room-item').forEach(node => {
    node.addEventListener('click', () => selectRoom(node.dataset.id));
    node.addEventListener('contextmenu', e => {
      e.preventDefault();
      e.stopPropagation();
      openRoomContextMenu(node.dataset.id, e.clientX, e.clientY);
    });
  });
  const toggleBtn = $('btnToggleArchived');
  if (toggleBtn) {
    toggleBtn.addEventListener('click', () => {
      state.showArchived = !state.showArchived;
      renderRoomList();
    });
  }
}

function closeRoomContextMenu() {
  const menu = $('roomContextMenu');
  if (menu) menu.classList.add('hidden');
  state.ctxRoomId = '';
}

function openRoomContextMenu(roomId, x, y) {
  const room = state.rooms.find(r => r.id === roomId);
  const menu = $('roomContextMenu');
  if (!room || !menu) return;
  state.ctxRoomId = roomId;
  $('ctxPinLabel').textContent = room.pinned ? '取消置顶' : '置顶会话';
  $('ctxArchiveLabel').textContent = room.archived ? '取消归档' : '归档会话';
  menu.classList.remove('hidden');
  const mw = menu.offsetWidth || 170;
  const mh = menu.offsetHeight || 190;
  const left = Math.min(x, window.innerWidth - mw - 8);
  const top = Math.min(y, window.innerHeight - mh - 8);
  menu.style.left = `${Math.max(8, left)}px`;
  menu.style.top = `${Math.max(8, top)}px`;
}

async function patchRoomMeta(roomId, payload, okMsg) {
  const { room } = await api(`/api/rooms/${roomId}`, {
    method: 'PATCH',
    body: JSON.stringify(payload),
  });
  if (state.activeId === roomId) {
    state.room = room;
    $('roomTitle').value = room.title || '';
    $('titlebarRoom').textContent = `${room.title}${room.workspace ? ` · ${shortWs(room.workspace)}` : ''}`;
  }
  await refreshRooms();
  if (okMsg) toast(okMsg);
  return room;
}

let renameTargetId = '';
function openRenameModal(roomId) {
  const room = state.rooms.find(r => r.id === roomId);
  if (!room) return;
  renameTargetId = roomId;
  const input = $('renameInput');
  input.value = room.title || '';
  openDialog('renameModal');
  setTimeout(() => { input.focus(); input.select(); }, 0);
}

async function submitRenameModal() {
  const title = $('renameInput').value.trim();
  if (!title) return toast('请输入会话名称');
  const id = renameTargetId;
  closeDialog('renameModal');
  try {
    await patchRoomMeta(id, { title }, '已重命名');
  } catch (e) { toast(e.message); }
}

let categoryTargetId = '';
function openCategoryModal(roomId) {
  const room = state.rooms.find(r => r.id === roomId);
  if (!room) return;
  categoryTargetId = roomId;
  const input = $('categoryInput');
  input.value = room.category || '';
  const existing = [...new Set(state.rooms.map(r => String(r.category || '').trim()).filter(Boolean))];
  const wrap = $('catChipsWrap');
  const chips = $('catChips');
  if (existing.length) {
    wrap.classList.remove('hidden');
    chips.innerHTML = existing.map(c => `
      <button type="button" class="cat-chip ${c === input.value ? 'active' : ''}" data-val="${escapeHtml(c)}">${escapeHtml(c)}</button>
    `).join('');
    chips.querySelectorAll('.cat-chip').forEach(btn => {
      btn.addEventListener('click', () => {
        input.value = btn.dataset.val || '';
        chips.querySelectorAll('.cat-chip').forEach(b => b.classList.toggle('active', b === btn));
        input.focus();
      });
    });
  } else {
    wrap.classList.add('hidden');
    chips.innerHTML = '';
  }
  openDialog('categoryModal');
  setTimeout(() => { input.focus(); input.select(); }, 0);
}

async function submitCategoryModal(val) {
  const category = String(val ?? $('categoryInput').value).trim();
  const id = categoryTargetId;
  closeDialog('categoryModal');
  try {
    await patchRoomMeta(id, { category }, category ? `已归类到「${category}」` : '已清除分类');
  } catch (e) { toast(e.message); }
}

function showConfirmModal({ title = '确认操作', desc = '', icon = '⚠️', tone = 'primary', okText = '确定', cancelText = '取消', meta = [] } = {}) {
  return new Promise(resolve => {
    const modal = $('confirmModal');
    const iconEl = $('confirmModalIcon');
    const titleEl = $('confirmModalTitle');
    const descEl = $('confirmModalDesc');
    const metaEl = $('confirmModalMeta');
    const okBtn = $('btnConfirmOk');
    const cancelBtn = $('btnConfirmCancel');

    iconEl.textContent = icon;
    iconEl.className = `confirm-icon ${tone === 'dispatch' ? 'tone-dispatch' : tone === 'danger' ? 'tone-danger' : ''}`;
    titleEl.textContent = title;
    descEl.textContent = desc;
    if (meta.length) {
      metaEl.classList.remove('hidden');
      metaEl.innerHTML = meta.map(([k, v]) => `
        <div class="confirm-meta-row">
          <span class="confirm-meta-key">${escapeHtml(k)}</span>
          <span class="confirm-meta-val">${escapeHtml(v)}</span>
        </div>
      `).join('');
    } else {
      metaEl.classList.add('hidden');
      metaEl.innerHTML = '';
    }
    okBtn.textContent = okText;
    okBtn.className = `btn ${tone === 'dispatch' ? 'dispatch' : tone === 'danger' ? 'danger' : 'primary'}`;
    cancelBtn.textContent = cancelText;

    let done = false;
    const finish = val => {
      if (done) return;
      done = true;
      okBtn.onclick = null;
      cancelBtn.onclick = null;
      modal.removeEventListener('close', onClose);
      closeDialog(modal);
      resolve(val);
    };
    const onClose = () => finish(false);
    okBtn.onclick = () => finish(true);
    cancelBtn.onclick = () => finish(false);
    modal.addEventListener('close', onClose, { once: true });
    openDialog(modal);
    setTimeout(() => okBtn.focus(), 0);
  });
}

async function deleteRoomById(roomId) {
  const target = state.rooms.find(r => r.id === roomId);
  if (!roomId) return;
  const ok = await showConfirmModal({
    title: '删除研讨会话',
    icon: '🗑️',
    tone: 'danger',
    desc: '删除后该会话的讨论记录和规格草稿将无法恢复，确定继续吗？',
    meta: [['会话标题', target?.title || '当前研讨议题']],
    okText: '确认删除',
  });
  if (!ok) return;
  try {
    await api(`/api/rooms/${roomId}`, { method: 'DELETE' });
    state.roomTasks.delete(roomId);
    state.specDrafts.delete(roomId);
    const wasActive = state.activeId === roomId;
    if (wasActive) {
      state.activeId = '';
      state.room = null;
    }
    await refreshRooms();
    if (wasActive) {
      const next = state.rooms.find(r => !r.archived) || state.rooms[0];
      if (next) await selectRoom(next.id);
      else renderActiveRoom();
    }
    toast('已删除');
  } catch (e) { toast(e.message); }
}

function renderGitBadge() {
  const badge = $('gitBadge');
  const g = state.git;
  badge.className = 'git-badge';
  badge.title = '';
  if (!g || !g.configured) {
    badge.textContent = '未绑定目录（纯方案模式）';
    return;
  }
  if (!g.exists) {
    badge.classList.add('err');
    badge.textContent = '目录不存在';
    return;
  }
  if (!g.isGit) {
    badge.textContent = '目录有效（非 Git 仓库）';
    return;
  }
  if (g.dirtyCount > 0) {
    badge.classList.add('warn');
    badge.textContent = `Git: ${g.branch} · ${g.dirtyCount} 处未提交改动`;
    badge.title = (g.dirtyFiles || []).join('\n') || g.lastCommit || '暂无提交记录';
  } else {
    badge.classList.add('ok');
    badge.textContent = `Git: ${g.branch} · 工作区干净`;
    badge.title = g.lastCommit || '暂无提交记录';
  }
}

function readParticipantsFormPayload() {
  return {
    primary: {
      provider: $('p1Provider').value,
      model: getSelectedModel('p1ModelSelect', 'p1ModelCustom'),
      roleName: $('p1RoleName').value.trim(),
      baseUrl: $('p1BaseUrl').value.trim(),
      rolePrompt: $('p1RolePrompt').value.trim(),
    },
    peer: {
      provider: $('p2Provider').value,
      model: getSelectedModel('p2ModelSelect', 'p2ModelCustom'),
      roleName: $('p2RoleName').value.trim(),
      baseUrl: $('p2BaseUrl').value.trim(),
      rolePrompt: $('p2RolePrompt').value.trim(),
    },
    judge: {
      provider: $('p3Provider').value,
      model: getSelectedModel('p3ModelSelect', 'p3ModelCustom'),
      roleName: $('p3RoleName').value.trim(),
      baseUrl: $('p3BaseUrl').value.trim(),
      rolePrompt: $('p3RolePrompt').value.trim(),
    },
  };
}

function checkParticipantsDirty() {
  const r = state.room;
  if (!r) { setParticipantsDirty(false); return false; }
  const cur = readParticipantsFormPayload();
  const same = (a = {}, b = {}) =>
    (a.provider || '') === (b.provider || '') &&
    (a.model || '') === (b.model || '') &&
    (a.roleName || '') === (b.roleName || '') &&
    (a.baseUrl || '') === (b.baseUrl || '') &&
    (a.rolePrompt || '') === (b.rolePrompt || '');
  const judgeRef = r.judge || state.meta?.defaults?.judge || {};
  const dirty = !same(cur.primary, r.primary) || !same(cur.peer, r.peer) || !same(cur.judge, judgeRef);
  setParticipantsDirty(dirty);
  return dirty;
}

function setParticipantsDirty(dirty) {
  state.participantsDirty = !!dirty;
  const saveBtn = $('btnSaveParticipants');
  const toggleBtn = $('btnToggleParticipants');
  const hint = $('participantsDirtyHint');
  saveBtn.classList.toggle('save-dirty', state.participantsDirty);
  saveBtn.textContent = state.participantsDirty ? '● 应用并保存最新配置' : '保存参会配置';
  toggleBtn.classList.toggle('has-dirty-dot', state.participantsDirty);
  toggleBtn.textContent = state.participantsDirty ? '参会 AI ●' : '参会 AI';
  hint.classList.toggle('hidden', !state.participantsDirty);
}

async function saveParticipantsConfig({ closePanel = true } = {}) {
  const roomId = state.activeId;
  if (!roomId) return false;
  const payload = readParticipantsFormPayload();
  const { room } = await api(`/api/rooms/${roomId}`, {
    method: 'PATCH',
    body: JSON.stringify(payload),
  });
  if (state.activeId === roomId) {
    state.room = room;
    setParticipantsDirty(false);
    if (closePanel) $('participantsPanel').classList.add('hidden');
    renderStageBar();
    renderMessages();
    renderSpecPane();
  }
  toast('参会 AI 配置已应用并保存');
  return true;
}

function promptUnsavedParticipants(actionLabel = '继续操作') {
  return new Promise(resolve => {
    const modal = $('unsavedModal');
    let settled = false;
    const cleanup = choice => {
      if (settled) return;
      settled = true;
      $('btnUnsavedApply').onclick = null;
      $('btnUnsavedDiscard').onclick = null;
      $('btnUnsavedCancel').onclick = null;
      closeDialog(modal);
      resolve(choice);
    };
    $('unsavedModalDesc').textContent = `你修改了参会 AI 配置但尚未保存，${actionLabel}前是否立即应用最新配置？`;
    modal.addEventListener('close', () => cleanup('cancel'), { once: true });
    $('btnUnsavedApply').onclick = () => cleanup('apply');
    $('btnUnsavedDiscard').onclick = () => cleanup('discard');
    $('btnUnsavedCancel').onclick = () => cleanup('cancel');
    openDialog(modal);
  });
}

async function ensureParticipantsSavedBefore(actionLabel, { closePanelOnApply = false } = {}) {
  if (!checkParticipantsDirty()) return true;
  const choice = await promptUnsavedParticipants(actionLabel);
  if (choice === 'cancel') return false;
  if (choice === 'apply') {
    try {
      await saveParticipantsConfig({ closePanel: closePanelOnApply });
      return true;
    } catch (e) {
      toast(e.message);
      return false;
    }
  }
  // discard
  renderParticipantsForm();
  setParticipantsDirty(false);
  return true;
}

async function toggleParticipantsPanel() {
  const panel = $('participantsPanel');
  const isOpen = !panel.classList.contains('hidden');
  if (isOpen) {
    const ok = await ensureParticipantsSavedBefore('收起配置', { closePanelOnApply: true });
    if (!ok) return;
    panel.classList.add('hidden');
  } else {
    panel.classList.remove('hidden');
  }
}

function renderParticipantsForm() {
  const r = state.room;
  if (!r) return;
  $('p1Provider').value = r.primary.provider;
  populateModelSelect(r.primary.provider, 'p1ModelSelect', 'p1ModelCustom', r.primary.model || '');
  $('p1RoleName').value = r.primary.roleName || '';
  $('p1BaseUrl').value = r.primary.baseUrl || '';
  $('p1RolePrompt').value = r.primary.rolePrompt || '';

  $('p2Provider').value = r.peer.provider;
  populateModelSelect(r.peer.provider, 'p2ModelSelect', 'p2ModelCustom', r.peer.model || '');
  $('p2RoleName').value = r.peer.roleName || '';
  $('p2BaseUrl').value = r.peer.baseUrl || '';
  $('p2RolePrompt').value = r.peer.rolePrompt || '';

  const j = r.judge || state.meta?.defaults?.judge || { provider: 'antigravity', model: 'gemini-4-neon-medium', roleName: '中立裁判与总结者', rolePrompt: '' };
  $('p3Provider').value = j.provider || 'antigravity';
  populateModelSelect($('p3Provider').value, 'p3ModelSelect', 'p3ModelCustom', j.model || '');
  $('p3RoleName').value = j.roleName || '';
  $('p3BaseUrl').value = j.baseUrl || '';
  $('p3RolePrompt').value = j.rolePrompt || '';
  setParticipantsDirty(false);
}

function renderStageBar() {
  const r = state.room;
  const bar = $('stageBar');
  if (!r || !bar) return;
  const task = activeRoomTask();
  const thinking = task?.thinking?.roomId === r.id ? task.thinking : null;
  const celebrating = Date.now() < (task?.celebrateUntil || 0);
  const lastAi = [...(r.messages || [])].reverse().find(m => m.role === 'primary' || m.role === 'peer');
  const cards = ['primary', 'peer'].map(roleKey => {
    const p = r[roleKey];
    const ch = getCharacter(p.provider, p.model);
    const isThinking = thinking?.role === roleKey;
    const elapsed = isThinking ? `${Math.max(1, Math.floor((Date.now() - thinking.startedAt) / 1000))}s` : '';
    let mood = 'lonely';
    let statusText = '待命中';
    if (isThinking) {
      mood = 'curious';
      statusText = `思考中 ${elapsed}`;
    } else if (task?.busy && !thinking) {
      statusText = task.kind === 'dispatch' ? '实施中…' : '处理中…';
    } else if (celebrating) {
      mood = 'celebrate';
      statusText = '共识达成 ✨';
    } else if (lastAi?.role === roleKey) {
      mood = roleKey === 'peer' ? 'serious' : 'happy';
      statusText = '刚发言';
    }
    const isSpeaking = !isThinking && !task?.busy && lastAi?.role === roleKey;
    const avatarHtml = renderCharAvatar(ch, { mood, size: 'stage', imgClass: 'stage-avatar', bobbing: isThinking, withStageGlow: true });
    return `
      <div class="stage-card ${isThinking ? 'is-thinking' : ''} ${isSpeaking ? 'is-speaking' : ''}" style="--char-color:${ch.color}" data-stage-role="${roleKey}" title="点击配置参会 AI">
        ${avatarHtml}
        <div class="stage-info">
          <div class="stage-top">
            <span class="stage-role">${escapeHtml(p.roleName || (roleKey === 'primary' ? '主方案 AI' : '审查 AI'))}</span>
            <span class="char-tag">${escapeHtml(ch.name)} · ${escapeHtml(ch.title)}</span>
          </div>
          <div class="stage-sub">${escapeHtml(p.model || p.provider)}</div>
        </div>
        <div class="stage-status"><span class="stage-status-dot"></span><span id="stageStatus_${roleKey}">${statusText}</span></div>
      </div>
    `;
  });
  const isJudgeThinking = thinking?.role === 'judge';
  bar.innerHTML = `${cards[0]}<div class="stage-vs ${thinking || task?.busy ? 'is-live' : ''}" title="${isJudgeThinking ? '裁判 AI 正在提炼精简决策简报…' : '双 AI 联合对撞'}">${isJudgeThinking ? '⚖️' : 'VS'}</div>${cards[1]}`;
  bar.querySelectorAll('.stage-card').forEach(card => {
    card.onclick = () => toggleParticipantsPanel();
  });
}

function updateScrollBottomBtn() {
  const box = $('messages');
  const btn = $('btnScrollBottom');
  if (!box || !btn) return;
  const canScroll = box.scrollHeight - box.clientHeight > 24;
  const nearBottom = box.scrollHeight - box.scrollTop - box.clientHeight < SCROLL_BOTTOM_THRESHOLD;
  btn.classList.toggle('hidden', !(canScroll && !nearBottom));
  btn.textContent = unseenBelowCount > 0 ? `↓ ${unseenBelowCount} 条新回复，回到底部` : '↓ 回到底部';
}

function scrollMessagesToBottom(behavior = 'auto') {
  const box = $('messages');
  box.scrollTo({ top: box.scrollHeight, behavior });
  unseenBelowCount = 0;
  updateScrollBottomBtn();
}

function renderMessages({ forceScroll = false } = {}) {
  const r = state.room;
  const box = $('messages');
  const nearBottom = box.scrollHeight - box.scrollTop - box.clientHeight < SCROLL_BOTTOM_THRESHOLD;
  const prevTop = box.scrollTop;
  const task = r ? state.roomTasks.get(r.id) : null;
  const thinking = task?.thinking?.roomId === r?.id ? task.thinking : null;

  if (!r || (!r.messages?.length && !thinking)) {
    box.innerHTML = `<div style="margin:auto;color:#8c95ab;text-align:center;line-height:1.9;">
      <div style="font-size:15px;color:#e6e9f2;font-weight:600;margin-bottom:4px;">两位参会 AI 已就位</div>
      <div style="font-size:12.5px;">在下方输入问题或 Ctrl+V 粘贴截图，开始多 AI 联合研讨</div>
    </div>`;
    prevRenderedMsgCount = 0;
    prevLastRenderedMsgId = '';
    unseenBelowCount = 0;
    updateScrollBottomBtn();
    return;
  }

  const parts = (r.messages || []).map(m => {
    const isAi = m.role === 'primary' || m.role === 'peer' || m.role === 'judge';
    const author = m.role === 'user' ? '你' : m.role === 'system' ? '系统提示' : (m.label || m.role);
    const meta = isAi ? `${m.model || ''} · ${(m.at || '').slice(11, 19)}` : (m.at || '').slice(11, 19);
    const imgs = (m.images || []).map(img => `<button type="button" class="msg-img-btn" data-img-url="${escapeHtml(img.url)}" data-img-name="${escapeHtml(img.name)}" title="点击放大查看"><img src="${escapeHtml(img.url)}" alt="${escapeHtml(img.name)}" loading="lazy" /></button>`).join('');
    const bodyHtml = isAi ? `<div class="msg-body md">${renderMarkdown(m.text)}</div>` : `<div class="msg-body" style="white-space:pre-wrap;">${escapeHtml(m.text)}</div>`;

    if (isAi) {
      const pConf = r[m.role] || {};
      const ch = getCharacter(m.provider || pConf.provider, m.model || pConf.model);
      const msgMood = m.decision ? 'celebrate' : (m.role === 'peer' ? 'serious' : 'happy');
      const avatarHtml = renderCharAvatar(ch, { mood: msgMood, size: 'msg', imgClass: 'msg-avatar' });
      const judgeTag = m.role === 'judge' ? '<span class="judge-badge">⚖️ 决策简报</span>' : '';
      return `
        <div class="msg-row ai-row" data-msg-row-id="${m.id}" style="--char-color:${m.role === 'judge' ? '#f59e0b' : ch.color}">
          ${avatarHtml}
          <div class="msg ${m.role} ${m.decision ? 'is-decision' : ''}">
            <div class="msg-head">
              <div>
                <span class="msg-author">${escapeHtml(author)}</span>
                ${judgeTag}
                <span class="char-tag">${escapeHtml(ch.name)} · ${escapeHtml(ch.title)}</span>
                <span class="msg-meta-text">${escapeHtml(meta)}</span>
              </div>
              ${!m.error ? `<div class="msg-head-actions">${m.role === 'judge' ? `<button class="quick-spec-btn" data-quick-spec-id="${m.id}" title="直接以这条裁判简报生成右侧当前任务的执行规格">📋 生成任务规格</button>` : ''}<button class="decision-btn ${m.decision ? 'active' : ''}" data-msg-id="${m.id}" data-val="${m.decision ? '0' : '1'}">${m.decision ? '✓ 已选共识' : '+ 标为共识'}</button></div>` : ''}
            </div>
            ${bodyHtml}
            ${imgs ? `<div class="msg-images">${imgs}</div>` : ''}
          </div>
        </div>
      `;
    }

    if (m.role === 'system') {
      return `<div class="msg-row system-row"><div class="msg system ${m.error ? '' : 'system-info'}">${bodyHtml}</div></div>`;
    }

    return `
      <div class="msg-row user-row">
        <div class="msg user">
          <div class="msg-head">
            <div><span class="msg-author">${escapeHtml(author)}</span> <span style="margin-left:6px;font-size:11px;">${escapeHtml(meta)}</span></div>
          </div>
          ${bodyHtml}
          ${imgs ? `<div class="msg-images">${imgs}</div>` : ''}
        </div>
      </div>
    `;
  });

  if (thinking) {
    const t = thinking;
    const pConf = r[t.role] || {};
    const ch = getCharacter(t.provider || pConf.provider, t.model || pConf.model);
    const elapsed = Math.max(0, Math.floor((Date.now() - t.startedAt) / 1000));
    const thinkAvatar = renderCharAvatar(ch, { mood: 'curious', size: 'large', imgClass: 'msg-avatar', bobbing: true, withStageGlow: true });
    parts.push(`
      <div class="msg-row ai-row" id="thinkingRow" style="--char-color:${ch.color}">
        ${thinkAvatar}
        <div class="msg ${t.role} thinking-bubble">
          <div class="msg-head" style="margin-bottom:6px;">
            <div>
              <span class="msg-author">${escapeHtml(t.label || pConf.roleName || 'AI')}</span>
              <span class="char-tag">${escapeHtml(ch.name)} · ${escapeHtml(ch.title)}</span>
            </div>
            <span class="thinking-timer" id="thinkingTimer">${elapsed}s</span>
          </div>
          <div class="thinking-line">
            <span class="typing-dots"><span></span><span></span><span></span></span>
            <span>${escapeHtml(t.message || '正在思考中…')}</span>
          </div>
        </div>
      </div>
    `);
  }

  box.innerHTML = parts.join('');

  box.querySelectorAll('.decision-btn').forEach(btn => {
    btn.addEventListener('click', () => toggleDecision(btn.dataset.msgId, btn.dataset.val === '1'));
  });
  box.querySelectorAll('.quick-spec-btn').forEach(btn => {
    btn.addEventListener('click', () => synthesizeSpec({ messageIds: [btn.dataset.quickSpecId], triggerBtn: btn }));
  });
  box.querySelectorAll('.code-copy').forEach(btn => {
    btn.addEventListener('click', async () => {
      try {
        await navigator.clipboard.writeText(btn.dataset.code || '');
        btn.textContent = '已复制';
        setTimeout(() => { btn.textContent = '复制'; }, 1500);
      } catch { toast('复制失败'); }
    });
  });
  box.querySelectorAll('.msg-img-btn').forEach(btn => {
    btn.addEventListener('click', () => {
      const allImgs = (r.messages || []).flatMap(m => (m.images || []).map(x => ({ url: x.url, name: x.name })));
      const idx = Math.max(0, allImgs.findIndex(x => x.url === btn.dataset.imgUrl));
      openLightbox(allImgs, idx);
    });
  });

  const curCount = r.messages?.length || 0;
  const lastMsgId = r.messages?.[curCount - 1]?.id || '';
  if (forceScroll || nearBottom) {
    box.scrollTop = box.scrollHeight;
    unseenBelowCount = 0;
  } else {
    box.scrollTop = prevTop;
    if (lastMsgId !== prevLastRenderedMsgId && curCount > prevRenderedMsgCount) {
      unseenBelowCount += (curCount - prevRenderedMsgCount);
    }
  }
  prevRenderedMsgCount = curCount;
  prevLastRenderedMsgId = lastMsgId;
  updateScrollBottomBtn();
}

function updateSpecDirtyUi() {
  const r = state.room;
  const dirty = !!(r && state.specDrafts.get(r.id) !== undefined);
  $('specDirtyTag')?.classList.toggle('hidden', !dirty);
  const saveBtn = $('btnSaveSpecDraft');
  if (saveBtn) {
    saveBtn.classList.toggle('spec-dirty-btn', dirty);
    saveBtn.textContent = dirty ? '● 保存' : '保存';
  }
}

function summarizeMsgText(text) {
  const clean = String(text || '')
    .replace(/```[\s\S]*?```/g, '[代码]')
    .replace(/\[([^\]]+)\]\([^)]+\)/g, '$1')
    .replace(/[#>*`~_-]+/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
  return clean.slice(0, 80) || '（无文字内容）';
}

function renderDecisionList() {
  const r = state.room;
  const listEl = $('decisionList');
  if (!r || !listEl) return;
  const aiMsgs = (r.messages || []).filter(m => (m.role === 'primary' || m.role === 'peer' || m.role === 'judge') && !m.error);
  const selected = aiMsgs.filter(m => m.decision);
  if ($('tabDecSelectedNum')) $('tabDecSelectedNum').textContent = String(selected.length);
  if ($('tabDecAllNum')) $('tabDecAllNum').textContent = String(aiMsgs.length);
  $('tabDecSelected')?.classList.toggle('active', state.decisionListMode === 'selected');
  $('tabDecAll')?.classList.toggle('active', state.decisionListMode === 'all');
  if ($('btnToggleDecisionList')) {
    $('btnToggleDecisionList').textContent = state.decisionListCollapsed ? '展开 ▸' : '收起 ▾';
  }
  if ($('btnClearDecisions')) {
    $('btnClearDecisions').classList.toggle('hidden', selected.length === 0);
  }
  listEl.classList.toggle('hidden', state.decisionListCollapsed);
  if (state.decisionListCollapsed) return;

  const items = state.decisionListMode === 'all' ? aiMsgs : selected;
  if (!items.length) {
    listEl.innerHTML = state.decisionListMode === 'all'
      ? '<div class="decision-empty">暂无 AI 发言</div>'
      : '<div class="decision-empty">未手动勾选（点「提炼执行规格」将自动取最新讨论，或切到「全部发言」精确挑选）</div>';
    return;
  }

  listEl.innerHTML = items.map(m => {
    const pConf = r[m.role] || {};
    const ch = getCharacter(m.provider || pConf.provider, m.model || pConf.model);
    const author = m.label || pConf.roleName || m.role;
    const time = (m.at || '').slice(11, 19);
    const snippet = summarizeMsgText(m.text);
    return `
      <div class="decision-item ${m.decision ? 'checked' : ''}" style="--char-color:${ch.color}">
        <input type="checkbox" class="dec-chk" data-msg-id="${m.id}" ${m.decision ? 'checked' : ''} title="勾选/取消标记为共识" />
        <div class="decision-item-body" data-jump-id="${m.id}" title="点击定位到原消息">
          <div class="decision-item-top">
            <span class="decision-dot"></span>
            <span class="decision-author">${escapeHtml(author)}</span>
            <span class="decision-time">${escapeHtml(time)}</span>
          </div>
          <div class="decision-snippet">${escapeHtml(snippet)}</div>
        </div>
      </div>
    `;
  }).join('');

  listEl.querySelectorAll('.dec-chk').forEach(chk => {
    chk.addEventListener('change', () => toggleDecision(chk.dataset.msgId, chk.checked));
  });
  listEl.querySelectorAll('.decision-item-body').forEach(body => {
    body.addEventListener('click', () => {
      const target = document.querySelector(`.msg-row[data-msg-row-id="${CSS.escape(body.dataset.jumpId)}"]`);
      if (!target) return;
      target.scrollIntoView({ behavior: 'smooth', block: 'center' });
      target.classList.remove('msg-flash');
      void target.offsetWidth;
      target.classList.add('msg-flash');
    });
  });
}

function renderTaskStrip() {
  const r = state.room;
  const tabsEl = $('taskTabs');
  const barEl = $('activeTaskBar');
  if (!r || !tabsEl || !barEl) return;
  const tasks = Array.isArray(r.tasks) ? r.tasks : [];
  if (!tasks.length) {
    tabsEl.innerHTML = '<span style="font-size:11px;color:var(--muted);">暂无任务单（提炼或点右侧 + 新任务）</span>';
    barEl.classList.add('hidden');
    return;
  }
  const activeId = r.activeTaskId || tasks[tasks.length - 1].id;
  const activeTask = tasks.find(t => t.id === activeId) || tasks[0];
  tabsEl.innerHTML = tasks.map(t => `
    <button type="button" class="task-tab ${t.id === activeTask.id ? 'active' : ''}" data-task-id="${t.id}" title="${escapeHtml(t.title)}">
      <span class="task-dot task-dot-${escapeHtml(t.status || 'todo')}"></span>
      <span class="task-tab-label">${escapeHtml(t.title)}</span>
    </button>
  `).join('');
  tabsEl.querySelectorAll('.task-tab').forEach(btn => {
    btn.addEventListener('click', async () => {
      const tid = btn.dataset.taskId;
      if (!tid || tid === state.room?.activeTaskId) return;
      try {
        state.specDrafts.delete(state.activeId);
        const { room } = await api(`/api/rooms/${state.activeId}`, {
          method: 'PATCH',
          body: JSON.stringify({ activeTaskId: tid }),
        });
        state.room = room;
        renderMessages();
        renderSpecPane();
      } catch (e) { toast(e.message); }
    });
  });
  barEl.classList.remove('hidden');
  $('activeTaskName').textContent = activeTask.title;
  $('activeTaskStatus').value = activeTask.status || 'todo';
}

function setSpecViewMode(mode) {
  state.specViewMode = mode === 'edit' ? 'edit' : 'preview';
  $('btnSpecModePreview')?.classList.toggle('active', state.specViewMode === 'preview');
  $('btnSpecModeEdit')?.classList.toggle('active', state.specViewMode === 'edit');
  $('specPreview')?.classList.toggle('hidden', state.specViewMode !== 'preview');
  $('specEditor')?.classList.toggle('hidden', state.specViewMode !== 'edit');
  if (state.specViewMode === 'preview') renderSpecPreview();
}

function renderSpecPreview() {
  const preview = $('specPreview');
  const editor = $('specEditor');
  if (!preview || !editor) return;
  const md = String(editor.value || '').trim();
  if (!md) {
    preview.innerHTML = `
      <div class="spec-preview-empty">
        <div>当前任务还没有执行规格</div>
        <div>可直接点右上角 <b>「提炼执行规格」</b>（免勾选，自动取最新讨论）<br/>或在裁判简报卡片上点 <b>「📋 生成任务规格」</b></div>
      </div>
    `;
    return;
  }
  preview.innerHTML = renderMarkdown(md);
}

function renderSpecPane() {
  const r = state.room;
  if (!r) return;
  const decisions = (r.messages || []).filter(m => m.decision && !m.error);
  $('decisionSummary').textContent = decisions.length
    ? `已手动指定 ${decisions.length} 条共识`
    : '自动取最新讨论（免勾选）';
  $('specBadge').textContent = String(decisions.length);
  renderTaskStrip();
  renderDecisionList();
  const draft = state.specDrafts.get(r.id);
  const nextValue = draft !== undefined ? draft : (r.spec?.markdown || '');
  const editor = $('specEditor');
  if (editor.value !== nextValue) editor.value = nextValue;
  setSpecViewMode(state.specViewMode);
  updateSpecDirtyUi();
  const metaLines = [];
  if (r.spec?.updatedAt) metaLines.push(`最近提炼/保存：${r.spec.updatedAt.replace('T', ' ').slice(0, 19)}`);
  if (r.spec?.savedPath) metaLines.push(`已落盘路径：${r.spec.savedPath}`);
  $('specMeta').innerHTML = metaLines.map(escapeHtml).join('<br/>');
  if (window.meetingRoomDesktop?.isDesktop) {
    $('btnRevealSpec').classList.toggle('hidden', !r.spec?.savedPath);
  }
  const execSel = $('dispatchExecutor');
  if (execSel) {
    const prevVal = execSel.value || 'primary';
    const cliSet = new Set(['antigravity', 'kimicode', 'claude-cli', 'codex']);
    const optFor = (roleKey, fallback) => {
      const p = r[roleKey] || {};
      const provLabel = (state.meta?.providers || []).find(x => x.id === p.provider)?.label || p.provider || '';
      const suffix = (!state.meta?.mock && !cliSet.has(p.provider)) ? ' [非CLI·不可写]' : '';
      return `<option value="${roleKey}">${escapeHtml(p.roleName || fallback)} · ${escapeHtml(provLabel)} (${escapeHtml(p.model || 'default')})${suffix}</option>`;
    };
    execSel.innerHTML = optFor('primary', '主方案 AI') + optFor('peer', '审查 AI');
    execSel.value = prevVal === 'peer' ? 'peer' : 'primary';
  }
}

function renderPendingImages() {
  const box = $('pendingImages');
  box.innerHTML = state.pendingImages.map((img, i) => `
    <div class="pending-thumb">
      <img src="${escapeHtml(img.url)}" alt="${escapeHtml(img.name)}" data-idx="${i}" title="点击预览" />
      <button type="button" data-idx="${i}" title="移除">×</button>
    </div>
  `).join('');
  box.querySelectorAll('button').forEach(b => {
    b.addEventListener('click', () => {
      state.pendingImages.splice(Number(b.dataset.idx), 1);
      renderPendingImages();
    });
  });
  box.querySelectorAll('img').forEach(imgEl => {
    imgEl.addEventListener('click', () => {
      const idx = Number(imgEl.dataset.idx) || 0;
      openLightbox(state.pendingImages.map(x => ({ url: x.url, name: x.name })), idx);
    });
  });

  const count = state.pendingImages.length + state.pendingUploads;
  const hint = $('imageCountHint');
  if (hint) {
    hint.classList.toggle('hidden', count === 0);
    hint.classList.toggle('at-limit', state.pendingImages.length >= MAX_IMAGES);
    hint.textContent = state.pendingUploads
      ? `截图 ${count}/${MAX_IMAGES}（上传中…）`
      : `截图 ${count}/${MAX_IMAGES}`;
  }
  document.querySelector('.upload-btn')?.classList.toggle('at-limit', state.pendingImages.length >= MAX_IMAGES);
  requestAnimationFrame(() => window.dispatchEvent(new Event('mr:composer-layout')));
}

function renderActiveRoom({ forceScroll = false } = {}) {
  const r = state.room;
  $('emptyState').classList.toggle('hidden', !!r);
  $('roomView').classList.toggle('hidden', !r);
  $('titlebarRoom').textContent = r ? `${r.title}${r.workspace ? ` · ${shortWs(r.workspace)}` : ''}` : '独立多 AI 研讨室';
  if (!r) {
    renderMessages({ forceScroll: true });
    syncBusyUI();
    return;
  }
  $('roomTitle').value = r.title || '';
  $('roomWorkspace').value = r.workspace || '';
  $('roomStatus').value = r.status || 'discussing';
  if ($('roomSkill')) $('roomSkill').value = r.skillId || 'general';
  renderGitBadge();
  renderParticipantsForm();
  renderStageBar();
  renderMessages({ forceScroll });
  renderSpecPane();
  renderPendingImages();
  syncBusyUI();
}

async function refreshRooms() {
  const { rooms } = await api('/api/rooms');
  state.rooms = rooms;
  renderRoomList();
}

async function selectRoom(id) {
  if (!id) return;
  const seq = ++selectRoomSeq;
  state.activeId = id;
  state.pendingImages = [];
  state.pendingUploads = 0;
  unseenBelowCount = 0;
  prevLastRenderedMsgId = '';
  prevRenderedMsgCount = 0;
  renderPendingImages();
  const data = await api(`/api/rooms/${id}`);
  if (state.activeId !== id || seq !== selectRoomSeq) return;
  state.room = data.room;
  state.git = data.git;
  const hasSpecOrDecision = !!(data.room.spec?.markdown || (data.room.messages || []).some(m => m.decision));
  setSpecOpen(hasSpecOrDecision);
  renderRoomList();
  renderActiveRoom({ forceScroll: true });
  if (data.busy && !getRoomTask(id).busy) watchRemoteBusyRoom(id);
}

function watchRemoteBusyRoom(roomId) {
  if (pollingRemoteRooms.has(roomId)) return;
  pollingRemoteRooms.add(roomId);
  const task = getRoomTask(roomId);
  if (!task.busy) {
    task.busy = true;
    task.kind = 'remote';
    task.thinking = null;
  }
  syncBusyUI();
  if (state.activeId === roomId) renderStageBar();

  const poll = async () => {
    if (state.roomTasks.get(roomId)?.kind !== 'remote') {
      pollingRemoteRooms.delete(roomId);
      return;
    }
    try {
      const data = await api(`/api/rooms/${roomId}`);
      if (data.busy) {
        setTimeout(poll, 2500);
        return;
      }
      pollingRemoteRooms.delete(roomId);
      const t = state.roomTasks.get(roomId);
      if (t?.kind === 'remote') {
        t.busy = false;
        t.kind = '';
        t.thinking = null;
      }
      if (state.activeId === roomId) {
        state.room = data.room;
        state.git = data.git;
        renderActiveRoom();
      }
      syncBusyUI();
      await refreshRooms();
    } catch {
      pollingRemoteRooms.delete(roomId);
      const t = state.roomTasks.get(roomId);
      if (t?.kind === 'remote') {
        t.busy = false;
        t.kind = '';
        syncBusyUI();
      }
    }
  };
  setTimeout(poll, 2500);
}

async function clearDecisions() {
  const roomId = state.activeId;
  if (!roomId) return;
  try {
    const { room } = await api(`/api/rooms/${roomId}/decisions/clear`, { method: 'POST', body: JSON.stringify({}) });
    if (state.activeId === roomId) {
      state.room = room;
      renderMessages();
      renderSpecPane();
    }
    await refreshRooms();
    toast('已清空当前任务勾选的共识');
  } catch (e) {
    toast(e.message);
  }
}

async function synthesizeSpec({ messageIds = null, triggerBtn = null } = {}) {
  const roomId = state.activeId;
  const synthBtn = $('btnSynthesize');
  if (!roomId || synthBtn?.disabled) return;
  if (getRoomTask(roomId)?.busy) return toast('当前研讨室正忙，请稍后再提炼');
  if (synthBtn) {
    synthBtn.disabled = true;
    synthBtn.textContent = '提炼中...';
  }
  const origTriggerText = triggerBtn ? triggerBtn.textContent : '';
  if (triggerBtn) {
    triggerBtn.disabled = true;
    triggerBtn.textContent = '生成中…';
  }
  try {
    const payload = Array.isArray(messageIds) && messageIds.length ? { messageIds } : {};
    const { room, sourceMode, usedCount } = await api(`/api/rooms/${roomId}/spec/synthesize`, {
      method: 'POST',
      body: JSON.stringify(payload),
    });
    state.specDrafts.delete(roomId);
    if (state.activeId === roomId) {
      state.room = room;
      state.specViewMode = 'preview';
      setSpecOpen(true);
      renderActiveRoom();
    }
    await refreshRooms();
    const tip = sourceMode === 'specified'
      ? '已基于该裁判简报生成执行规格'
      : sourceMode === 'auto'
        ? `已自动基于最近 ${usedCount || 1} 条讨论提炼执行规格`
        : `已基于勾选的 ${usedCount || 1} 条共识提炼执行规格`;
    toast(tip);
  } catch (e) {
    toast(e.message);
  } finally {
    if (synthBtn) {
      synthBtn.disabled = false;
      synthBtn.textContent = '提炼执行规格';
    }
    if (triggerBtn) {
      triggerBtn.disabled = false;
      triggerBtn.textContent = origTriggerText;
    }
  }
}

async function toggleDecision(msgId, decision) {
  const roomId = state.activeId;
  if (!roomId) return;
  try {
    const { room } = await api(`/api/rooms/${roomId}/messages/${msgId}/decision`, {
      method: 'POST',
      body: JSON.stringify({ decision }),
    });
    if (decision) {
      getRoomTask(roomId).celebrateUntil = Date.now() + 4000;
      setTimeout(() => { if (state.activeId === roomId) renderStageBar(); }, 4100);
    }
    if (state.activeId === roomId) {
      state.room = room;
      if (decision && !state.specOpen) setSpecOpen(true);
      renderStageBar();
      renderMessages();
      renderSpecPane();
    }
    await refreshRooms();
  } catch (e) {
    toast(e.message);
  }
}

async function uploadImageFile(file, preReadDataUrl = '') {
  const roomId = state.activeId;
  if (!roomId) return false;
  if (state.pendingImages.length + state.pendingUploads >= MAX_IMAGES) {
    toast(`每条消息最多附带 ${MAX_IMAGES} 张截图，超出的图片未添加`);
    return 'limit';
  }
  state.pendingUploads++;
  renderPendingImages();
  try {
    const dataUrl = preReadDataUrl || await new Promise((resolve, reject) => {
      const reader = new FileReader();
      reader.onload = () => resolve(reader.result);
      reader.onerror = reject;
      reader.readAsDataURL(file);
    });
    const { image } = await api(`/api/rooms/${roomId}/uploads`, {
      method: 'POST',
      body: JSON.stringify({ name: file.name || 'clipboard.png', dataUrl }),
    });
    if (state.activeId === roomId) state.pendingImages.push(image);
    return true;
  } finally {
    state.pendingUploads = Math.max(0, state.pendingUploads - 1);
    renderPendingImages();
  }
}

function ensureThinkingTicker() {
  if (thinkingTicker) return;
  thinkingTicker = setInterval(() => {
    const t = activeRoomTask()?.thinking;
    if (!t) return;
    const secs = Math.max(0, Math.floor((Date.now() - t.startedAt) / 1000));
    const el = $('thinkingTimer');
    if (el) el.textContent = `${secs}s`;
    const st = $(`stageStatus_${t.role}`);
    if (st) st.textContent = `思考中 ${secs}s`;
  }, 1000);
}

function setRoomThinking(roomId, next) {
  const task = getRoomTask(roomId);
  if (!task) return;
  const startedAt = next?.keepTimer && task.thinking && task.thinking.role === next.role
    ? task.thinking.startedAt
    : Date.now();
  task.thinking = next ? { ...next, roomId, startedAt } : null;
  if (next) ensureThinkingTicker();
  if (state.activeId === roomId) {
    renderStageBar();
    renderMessages();
  }
}

function syncBusyUI() {
  const task = activeRoomTask();
  const busy = !!task?.busy;
  const isDispatching = busy && task.kind === 'dispatch';
  if ($('btnSend')) $('btnSend').disabled = busy;
  if ($('btnDebateRound')) $('btnDebateRound').disabled = busy;
  if ($('btnJudgeBrief')) $('btnJudgeBrief').disabled = busy;
  if ($('btnDispatchSpec')) {
    $('btnDispatchSpec').disabled = busy && !isDispatching;
    $('btnDispatchSpec').textContent = isDispatching
      ? '⏹ 停止当前实施'
      : '🚀 立即派发给选中 AI 实施';
  }
  renderRoomList();
}

async function readSseStream(res, onEvent) {
  const reader = res.body.getReader();
  const decoder = new TextDecoder();
  let buf = '';
  while (true) {
    const { value, done } = await reader.read();
    if (done) break;
    buf += decoder.decode(value, { stream: true });
    const parts = buf.split('\n\n');
    buf = parts.pop() || '';
    for (const chunk of parts) {
      let evName = 'message';
      const dataLines = [];
      for (const line of chunk.split('\n')) {
        if (line.startsWith('event:')) evName = line.slice(6).trim();
        else if (line.startsWith('data:')) dataLines.push(line.slice(5).replace(/^ /, ''));
      }
      if (!dataLines.length) continue;
      let payload = {};
      try { payload = JSON.parse(dataLines.join('\n')); } catch { continue; }
      onEvent(evName, payload);
    }
  }
}

async function sendStreamMessage({ text = '', continueDebate = false, judgeBrief = false, briefScope = 'all', briefMessageIds = [] } = {}) {
  const roomId = state.activeId;
  if (!roomId || getRoomTask(roomId).busy) return;
  const bodyText = (continueDebate || judgeBrief) ? '' : text.trim();
  const sentImages = (continueDebate || judgeBrief) ? [] : [...state.pendingImages];
  if (!continueDebate && !judgeBrief && !bodyText && !sentImages.length) return;
  const savedOk = await ensureParticipantsSavedBefore(judgeBrief ? '召唤裁判总结' : '发送发言', { closePanelOnApply: true });
  if (!savedOk || state.activeId !== roomId || getRoomTask(roomId).busy) return;

  const roomAtStart = state.room || {};
  const target = judgeBrief ? 'judge' : (continueDebate ? 'both' : $('targetSelect').value);
  const firstRole = target === 'both' ? 'primary' : target;
  const task = getRoomTask(roomId);
  task.busy = true;
  task.kind = 'chat';
  task.participants = {
    primary: roomAtStart.primary,
    peer: roomAtStart.peer,
    judge: roomAtStart.judge || state.meta?.defaults?.judge || {},
  };

  if (!continueDebate && !judgeBrief) {
    $('msgInput').value = '';
    state.pendingImages = [];
    renderPendingImages();
  }

  let acceptedByServer = false;
  let lastErrors = [];
  const briefThinkingMsg = briefScope === 'latest'
    ? '裁判正在提炼最近一条发言的核心要点…'
    : briefScope === 'picked'
      ? `裁判正在对比总结选中的 ${briefMessageIds.length} 条发言…`
      : '裁判正在通览全局提炼精简决策简报…';
  setRoomThinking(roomId, {
    role: firstRole,
    label: task.participants[firstRole]?.roleName || 'AI',
    provider: task.participants[firstRole]?.provider || '',
    model: task.participants[firstRole]?.model || '',
    message: judgeBrief ? briefThinkingMsg : '正在准备思考…',
  });
  syncBusyUI();

  try {
    const res = await fetch(`/api/rooms/${roomId}/messages/stream`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ text: bodyText, target, images: sentImages, continueDebate, judgeBrief, briefScope, briefMessageIds }),
    });
    if (!res.ok) {
      const err = await res.json().catch(() => ({}));
      throw new Error(err.error || `请求失败 (${res.status})`);
    }
    acceptedByServer = true;

    await readSseStream(res, (evName, payload) => {
      const viewing = state.activeId === roomId;
      if (evName === 'thinking') {
        const roleConf = task.participants?.[payload.role] || {};
        setRoomThinking(roomId, {
          role: payload.role,
          label: payload.label,
          provider: roleConf.provider || '',
          model: payload.model || roleConf.model || '',
          message: payload.message || '正在思考中…',
        });
      } else if (evName === 'room' && payload.room && payload.room.id === roomId) {
        if (viewing) {
          state.room = payload.room;
          renderMessages();
          renderSpecPane();
        }
      } else if (evName === 'done') {
        task.thinking = null;
        if (payload.room?.id === roomId && viewing) state.room = payload.room;
        lastErrors = payload.errors || [];
        if (viewing) {
          if (state.room) $('roomStatus').value = state.room.status;
          renderStageBar();
          renderMessages();
          renderSpecPane();
        }
      } else if (evName === 'error') {
        lastErrors.push({ message: payload.error || '执行失败' });
        toast(payload.error || '执行失败');
      }
    });

    await refreshRooms();
    if (lastErrors.length) toast(`部分 AI 调用失败：${lastErrors[0].message}`);
  } catch (e) {
    if (!acceptedByServer && !continueDebate && state.activeId === roomId) {
      if (!$('msgInput').value) $('msgInput').value = bodyText;
      if (!state.pendingImages.length && sentImages.length) {
        state.pendingImages = sentImages;
        renderPendingImages();
      }
    }
    toast(e.message);
  } finally {
    task.busy = false;
    task.kind = '';
    task.thinking = null;
    syncBusyUI();
    if (state.activeId === roomId) {
      renderStageBar();
      renderMessages();
    }
  }
}

function setupSidebarResizer() {
  const resizer = $('sidebarResizer');
  const sidebar = $('sidebar');
  if (!resizer || !sidebar) return;
  const saved = Number(localStorage.getItem('mr_sidebar_width'));
  if (saved >= 190 && saved <= 480) sidebar.style.width = `${saved}px`;

  let dragging = false;
  resizer.addEventListener('mousedown', e => {
    dragging = true;
    resizer.classList.add('dragging');
    document.body.style.cursor = 'col-resize';
    e.preventDefault();
  });
  resizer.addEventListener('dblclick', () => {
    sidebar.style.width = '272px';
    localStorage.setItem('mr_sidebar_width', '272');
  });
  window.addEventListener('mousemove', e => {
    if (!dragging) return;
    const maxW = Math.min(480, Math.max(240, window.innerWidth - 520));
    const width = Math.max(190, Math.min(maxW, e.clientX));
    sidebar.style.width = `${width}px`;
  });
  window.addEventListener('mouseup', () => {
    if (!dragging) return;
    dragging = false;
    resizer.classList.remove('dragging');
    document.body.style.cursor = '';
    const w = Math.round(sidebar.getBoundingClientRect().width);
    if (w >= 190 && w <= 480) localStorage.setItem('mr_sidebar_width', String(w));
  });
}

function setupSpecResizer() {
  const resizer = $('specResizer');
  const pane = $('specPane');
  if (!resizer || !pane) return;
  const saved = Number(localStorage.getItem('mr_spec_width'));
  if (saved >= 280 && saved <= 680) pane.style.width = `${saved}px`;

  let dragging = false;
  resizer.addEventListener('mousedown', e => {
    dragging = true;
    resizer.classList.add('dragging');
    document.body.style.cursor = 'col-resize';
    e.preventDefault();
  });
  resizer.addEventListener('dblclick', () => {
    pane.style.width = '420px';
    localStorage.setItem('mr_spec_width', '420');
  });
  window.addEventListener('mousemove', e => {
    if (!dragging) return;
    const width = Math.max(280, Math.min(680, window.innerWidth - e.clientX));
    pane.style.width = `${width}px`;
  });
  window.addEventListener('mouseup', () => {
    if (!dragging) return;
    dragging = false;
    resizer.classList.remove('dragging');
    document.body.style.cursor = '';
    const w = Math.round(pane.getBoundingClientRect().width);
    if (w >= 280 && w <= 680) localStorage.setItem('mr_spec_width', String(w));
  });
}

const lightboxState = { images: [], index: 0 };

function openLightbox(images, startIndex = 0) {
  if (!images?.length) return;
  lightboxState.images = images;
  lightboxState.index = Math.min(Math.max(0, startIndex), images.length - 1);
  renderLightbox();
  openDialog('lightboxModal');
}

function renderLightbox() {
  const { images, index } = lightboxState;
  const cur = images[index];
  if (!cur) return;
  $('lightboxImg').src = cur.url;
  $('lightboxImg').alt = cur.name || '大图预览';
  $('lightboxCaption').textContent = images.length > 1
    ? `${cur.name || '截图'}（${index + 1} / ${images.length}，← → 切换）`
    : (cur.name || '');
  $('btnLightboxPrev').classList.toggle('hidden', images.length <= 1);
  $('btnLightboxNext').classList.toggle('hidden', images.length <= 1);
}

function stepLightbox(delta) {
  const total = lightboxState.images.length;
  if (total <= 1) return;
  lightboxState.index = (lightboxState.index + delta + total) % total;
  renderLightbox();
}

function setupComposerFx() {
  const canvas = $('composerFxCanvas');
  const box = $('composerBox');
  const input = $('msgInput');
  const sel = $('composerFxSelect');
  if (!canvas || !box || !sel) return;

  const ctx = canvas.getContext('2d');
  const validModes = new Set(['snow', 'petals', 'rain', 'stardust', 'none']);
  let mode = localStorage.getItem('mr_composer_fx') || 'snow';
  if (!validModes.has(mode)) mode = 'snow';
  sel.value = mode;

  let width = 0, height = 79, dpr = 1, rafId = 0, particles = [], splashes = [], lastTs = 0;
  let pile = [];
  const PILE_STEP = 4;
  const GROUND_Y = 78; // 紧贴 textarea 顶部边框线

  const syncPosition = () => {
    if (!input) return;
    const topOffset = input.offsetTop - GROUND_Y;
    canvas.style.top = `${topOffset}px`;
  };

  const initPile = () => {
    const n = Math.max(8, Math.ceil((width || 600) / PILE_STEP) + 1);
    pile = new Array(n).fill(0);
    if (mode === 'snow' || mode === 'petals') {
      const baseH = mode === 'snow' ? 2.6 : 1.6;
      for (let i = 0; i < n; i++) {
        const edge = Math.min(1, i / 5, (n - 1 - i) / 5);
        pile[i] = (baseH + Math.sin(i * 0.45) * 0.7 + Math.sin(i * 0.17) * 0.6) * edge;
      }
    }
  };

  const addToPile = (x, amount, maxH) => {
    if (!pile.length) return;
    const center = Math.round(x / PILE_STEP);
    const radius = 5;
    for (let dx = -radius; dx <= radius; dx++) {
      const idx = center + dx;
      if (idx <= 1 || idx >= pile.length - 2) continue;
      const w = Math.exp(-(dx * dx) / 7);
      const edge = Math.min(1, idx / 5, (pile.length - 1 - idx) / 5);
      pile[idx] = Math.min(maxH * edge, pile[idx] + amount * w);
    }
  };

  const smoothPile = () => {
    if (pile.length < 4) return;
    for (let i = 1; i < pile.length - 1; i++) {
      pile[i] = pile[i] * 0.96 + (pile[i - 1] + pile[i + 1]) * 0.02;
    }
  };

  const drawPile = (isSnow) => {
    if (!pile.length || width <= 0) return;
    ctx.save();
    ctx.beginPath();
    ctx.moveTo(8, GROUND_Y + 1);
    for (let i = 0; i < pile.length; i++) {
      const x = Math.min(width - 8, Math.max(8, i * PILE_STEP));
      const y = GROUND_Y - pile[i];
      if (i === 0) ctx.lineTo(x, y);
      else {
        const prevX = Math.min(width - 8, Math.max(8, (i - 1) * PILE_STEP));
        const prevY = GROUND_Y - pile[i - 1];
        ctx.quadraticCurveTo(prevX, prevY, (prevX + x) / 2, (prevY + y) / 2);
      }
    }
    ctx.lineTo(width - 8, GROUND_Y + 1);
    ctx.closePath();

    const grad = ctx.createLinearGradient(0, GROUND_Y - 10, 0, GROUND_Y + 1);
    if (isSnow) {
      grad.addColorStop(0, 'rgba(241, 247, 255, 0.96)');
      grad.addColorStop(0.55, 'rgba(219, 234, 254, 0.92)');
      grad.addColorStop(1, 'rgba(191, 219, 254, 0.85)');
    } else {
      grad.addColorStop(0, 'rgba(251, 207, 232, 0.9)');
      grad.addColorStop(0.6, 'rgba(244, 114, 182, 0.72)');
      grad.addColorStop(1, 'rgba(196, 181, 253, 0.65)');
    }
    ctx.fillStyle = grad;
    ctx.shadowColor = isSnow ? 'rgba(224, 242, 254, 0.45)' : 'rgba(244, 114, 182, 0.35)';
    ctx.shadowBlur = 6;
    ctx.fill();
    ctx.restore();
  };

  const resize = () => {
    syncPosition();
    const rect = canvas.getBoundingClientRect();
    if (!rect.width || !rect.height) return;
    dpr = Math.min(window.devicePixelRatio || 1, 2);
    const prevW = width;
    width = rect.width;
    height = rect.height;
    canvas.width = Math.round(width * dpr);
    canvas.height = Math.round(height * dpr);
    ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
    if (Math.abs(width - prevW) > 12 || !pile.length) initPile();
  };

  const spawnParticle = (kind, randomY = false) => {
    const x = 10 + Math.random() * Math.max(20, (width || 600) - 20);
    const y = randomY ? Math.random() * (GROUND_Y - 4) : -4 - Math.random() * 14;
    if (kind === 'snow') {
      return {
        x, y,
        r: 0.9 + Math.random() * 1.45,
        vy: 12 + Math.random() * 18,
        vx: -6 + Math.random() * 12,
        phase: Math.random() * Math.PI * 2,
        amp: 6 + Math.random() * 10,
        alpha: 0.45 + Math.random() * 0.5,
      };
    }
    if (kind === 'petals') {
      const colors = ['#f9a8d4', '#fbcfe8', '#c4b5fd', '#f472b6', '#e9d5ff'];
      return {
        x, y,
        rx: 2.6 + Math.random() * 2.2,
        ry: 1.4 + Math.random() * 1.2,
        vy: 14 + Math.random() * 16,
        vx: -8 + Math.random() * 16,
        rot: Math.random() * Math.PI * 2,
        vrot: -1.6 + Math.random() * 3.2,
        phase: Math.random() * Math.PI * 2,
        color: colors[Math.floor(Math.random() * colors.length)],
        alpha: 0.45 + Math.random() * 0.45,
      };
    }
    if (kind === 'rain') {
      return {
        x, y,
        len: 7 + Math.random() * 9,
        vy: 190 + Math.random() * 120,
        vx: -20 - Math.random() * 14,
        alpha: 0.28 + Math.random() * 0.35,
      };
    }
    const colors = ['#a5b4fc', '#fde68a', '#93c5fd', '#e9d5ff'];
    return {
      x, y: randomY ? Math.random() * GROUND_Y : GROUND_Y - 2,
      r: 0.8 + Math.random() * 1.5,
      vy: -8 - Math.random() * 14,
      vx: -6 + Math.random() * 12,
      phase: Math.random() * Math.PI * 2,
      color: colors[Math.floor(Math.random() * colors.length)],
      alpha: 0.3 + Math.random() * 0.6,
    };
  };

  const resetParticles = () => {
    particles = [];
    splashes = [];
    if (mode === 'none') {
      ctx.clearRect(0, 0, width, height);
      canvas.classList.add('hidden');
      return;
    }
    canvas.classList.remove('hidden');
    initPile();
    const count = mode === 'rain' ? 28 : mode === 'petals' ? 20 : mode === 'stardust' ? 26 : 38;
    for (let i = 0; i < count; i++) particles.push(spawnParticle(mode, true));
  };

  const tick = (ts) => {
    if (mode === 'none') {
      ctx.clearRect(0, 0, width, height);
      canvas.classList.add('hidden');
      rafId = 0;
      return;
    }
    if (document.hidden) { lastTs = ts; rafId = requestAnimationFrame(tick); return; }
    const dt = Math.min(0.05, lastTs ? (ts - lastTs) / 1000 : 0.016);
    lastTs = ts;
    if (!width) resize();
    ctx.clearRect(0, 0, width, height);

    for (let i = 0; i < particles.length; i++) {
      const p = particles[i];
      if (mode === 'snow') {
        p.phase += dt * 1.4;
        p.x += (p.vx + Math.sin(p.phase) * p.amp) * dt;
        p.y += p.vy * dt;
        if (p.y >= GROUND_Y - 2) {
          addToPile(p.x, 0.32, 9.5);
          particles[i] = spawnParticle('snow', false);
          continue;
        }
        if (p.x < 4 || p.x > width - 4) {
          particles[i] = spawnParticle('snow', false);
          continue;
        }
        ctx.beginPath();
        ctx.arc(p.x, p.y, p.r, 0, Math.PI * 2);
        ctx.fillStyle = `rgba(241, 245, 249, ${p.alpha})`;
        ctx.fill();
      } else if (mode === 'petals') {
        p.phase += dt * 1.7;
        p.rot += p.vrot * dt;
        p.x += (p.vx + Math.sin(p.phase) * 14) * dt;
        p.y += p.vy * dt;
        if (p.y >= GROUND_Y - 1) {
          addToPile(p.x, 0.24, 6.5);
          particles[i] = spawnParticle('petals', false);
          continue;
        }
        if (p.x < 4 || p.x > width - 4) {
          particles[i] = spawnParticle('petals', false);
          continue;
        }
        ctx.save();
        ctx.translate(p.x, p.y);
        ctx.rotate(p.rot);
        ctx.globalAlpha = p.alpha;
        ctx.fillStyle = p.color;
        ctx.beginPath();
        ctx.ellipse(0, 0, p.rx, p.ry, 0, 0, Math.PI * 2);
        ctx.fill();
        ctx.restore();
      } else if (mode === 'rain') {
        p.x += p.vx * dt;
        p.y += p.vy * dt;
        if (p.y >= GROUND_Y) {
          if (p.x > 10 && p.x < width - 10 && splashes.length < 36) {
            for (let k = 0; k < 2; k++) {
              splashes.push({
                x: p.x,
                y: GROUND_Y,
                vx: (-22 + Math.random() * 44),
                vy: -(24 + Math.random() * 28),
                life: 0.28 + Math.random() * 0.16,
                maxLife: 0.44,
              });
            }
          }
          particles[i] = spawnParticle('rain', false);
          particles[i].x = Math.random() * (width + 24);
          continue;
        }
        ctx.beginPath();
        ctx.moveTo(p.x, p.y);
        ctx.lineTo(p.x + p.vx * 0.035, p.y + p.len);
        ctx.strokeStyle = `rgba(147, 197, 253, ${p.alpha})`;
        ctx.lineWidth = 1;
        ctx.stroke();
      } else if (mode === 'stardust') {
        p.phase += dt * 2.4;
        p.x += p.vx * dt;
        p.y += p.vy * dt;
        if (p.y < 2 || p.x < 4 || p.x > width - 4) {
          particles[i] = spawnParticle('stardust', false);
          continue;
        }
        const twinkle = 0.4 + 0.6 * Math.sin(p.phase);
        ctx.beginPath();
        ctx.arc(p.x, p.y, p.r, 0, Math.PI * 2);
        ctx.globalAlpha = p.alpha * twinkle;
        ctx.fillStyle = p.color;
        ctx.fill();
        ctx.globalAlpha = 1;
      }
    }

    if (mode === 'snow' || mode === 'petals') {
      smoothPile();
      drawPile(mode === 'snow');
    } else if (mode === 'rain') {
      // 湿润顶沿微光 + 溅起小水珠
      ctx.fillStyle = 'rgba(147, 197, 253, 0.26)';
      ctx.fillRect(10, GROUND_Y - 1, Math.max(0, width - 20), 1.5);
      for (let i = splashes.length - 1; i >= 0; i--) {
        const s = splashes[i];
        s.vy += 180 * dt;
        s.x += s.vx * dt;
        s.y += s.vy * dt;
        s.life -= dt;
        if (s.life <= 0 || s.y > GROUND_Y + 2) { splashes.splice(i, 1); continue; }
        ctx.beginPath();
        ctx.arc(s.x, s.y, 1.1, 0, Math.PI * 2);
        ctx.fillStyle = `rgba(186, 230, 253, ${(s.life / s.maxLife) * 0.7})`;
        ctx.fill();
      }
    }

    rafId = requestAnimationFrame(tick);
  };

  const start = () => {
    cancelAnimationFrame(rafId);
    rafId = 0;
    if (mode === 'none') {
      ctx.clearRect(0, 0, width, height);
      canvas.classList.add('hidden');
      return;
    }
    canvas.classList.remove('hidden');
    resize();
    resetParticles();
    lastTs = 0;
    rafId = requestAnimationFrame(tick);
  };

  if (typeof ResizeObserver !== 'undefined') {
    const ro = new ResizeObserver(() => { if (mode !== 'none') resize(); });
    ro.observe(box);
    if (input) ro.observe(input);
    const pendingEl = $('pendingImages');
    if (pendingEl) ro.observe(pendingEl);
  }
  window.addEventListener('resize', () => { if (mode !== 'none') resize(); });
  window.addEventListener('mr:composer-layout', () => { if (mode !== 'none') syncPosition(); });
  sel.onchange = () => {
    mode = validModes.has(sel.value) ? sel.value : 'none';
    localStorage.setItem('mr_composer_fx', mode);
    start();
  };
  start();
}

let eventsBound = false;
function bindEvents() {
  if (eventsBound) return;
  eventsBound = true;
  setupSidebarResizer();
  setupSpecResizer();
  setupComposerFx();
  setupDialogLightDismissFallback();

  const openNew = () => {
    $('newTitle').value = '';
    $('newWorkspace').value = '';
    $('newDesc').value = '';
    openDialog('newRoomModal');
    $('newTitle').focus();
  };
  $('btnNewRoom').onclick = openNew;
  $('btnEmptyNew').onclick = openNew;
  $('btnCancelNew').onclick = () => closeDialog('newRoomModal');

  const submitNewRoom = async () => {
    if (creatingRoom) return;
    creatingRoom = true;
    $('btnConfirmNew').disabled = true;
    try {
      const { room, git } = await api('/api/rooms', {
        method: 'POST',
        body: JSON.stringify({
          title: $('newTitle').value,
          workspace: $('newWorkspace').value,
          description: $('newDesc').value,
        }),
      });
      closeDialog('newRoomModal');
      state.activeId = room.id;
      state.room = room;
      state.git = git;
      state.pendingImages = [];
      state.pendingUploads = 0;
      unseenBelowCount = 0;
      prevLastRenderedMsgId = '';
      prevRenderedMsgCount = 0;
      setSpecOpen(false);
      await refreshRooms();
      renderActiveRoom({ forceScroll: true });
      $('msgInput').focus();
      toast('研讨室已创建');
    } catch (e) {
      toast(e.message);
    } finally {
      creatingRoom = false;
      $('btnConfirmNew').disabled = false;
    }
  };
  $('btnConfirmNew').onclick = submitNewRoom;
  for (const id of ['newTitle', 'newWorkspace']) {
    $(id).addEventListener('keydown', e => {
      if (e.key === 'Enter' && !e.isComposing) {
        e.preventDefault();
        submitNewRoom();
      }
    });
  }

  $('roomTitle').onchange = async () => {
    const roomId = state.activeId;
    if (!roomId) return;
    try {
      const { room } = await api(`/api/rooms/${roomId}`, { method: 'PATCH', body: JSON.stringify({ title: $('roomTitle').value }) });
      if (state.activeId !== roomId) return;
      state.room = room;
      $('titlebarRoom').textContent = `${room.title}${room.workspace ? ` · ${shortWs(room.workspace)}` : ''}`;
      await refreshRooms();
    } catch (e) { toast(e.message); }
  };

  $('roomSkill').onchange = async () => {
    if (!state.activeId) return;
    try {
      const { room } = await api(`/api/rooms/${state.activeId}`, { method: 'PATCH', body: JSON.stringify({ skillId: $('roomSkill').value }) });
      state.room = room;
      const sk = (state.meta?.skills || []).find(x => x.id === room.skillId);
      toast(`已切换研讨 Skill：${sk ? `${sk.icon} ${sk.name}` : room.skillId}`);
    } catch (e) { toast(e.message); }
  };

  $('btnNewTask').onclick = () => {
    if (!state.activeId || !state.room) return;
    const nextNum = (state.room.tasks || []).length + 1;
    $('newTaskTitle').value = `Task #${nextNum} · `;
    openDialog('newTaskModal');
    setTimeout(() => {
      const inp = $('newTaskTitle');
      inp.focus();
      inp.setSelectionRange(inp.value.length, inp.value.length);
    }, 0);
  };
  $('btnCancelNewTask').onclick = () => closeDialog('newTaskModal');
  const submitNewTask = async () => {
    if (!state.activeId) return;
    const title = $('newTaskTitle').value.trim();
    closeDialog('newTaskModal');
    try {
      state.specDrafts.delete(state.activeId);
      const { room } = await api(`/api/rooms/${state.activeId}/tasks`, {
        method: 'POST',
        body: JSON.stringify({ title }),
      });
      state.room = room;
      renderMessages();
      renderSpecPane();
      await refreshRooms();
      toast('已创建新任务单（已自动清空旧勾选），可直接提炼规格或挑选共识');
    } catch (e) { toast(e.message); }
  };
  $('btnConfirmNewTask').onclick = submitNewTask;
  $('newTaskTitle').addEventListener('keydown', e => {
    if (e.key === 'Enter') { e.preventDefault(); submitNewTask(); }
  });

  $('activeTaskStatus').onchange = async () => {
    const tid = state.room?.activeTaskId;
    if (!state.activeId || !tid) return;
    try {
      const { room } = await api(`/api/rooms/${state.activeId}/tasks/${tid}`, {
        method: 'PATCH',
        body: JSON.stringify({ status: $('activeTaskStatus').value }),
      });
      state.room = room;
      renderSpecPane();
      await refreshRooms();
      toast('任务单状态已更新');
    } catch (e) { toast(e.message); }
  };

  $('btnDeleteTask').onclick = async () => {
    const tid = state.room?.activeTaskId;
    const task = (state.room?.tasks || []).find(t => t.id === tid);
    if (!state.activeId || !tid) return;
    const ok = await showConfirmModal({
      title: '删除任务单',
      icon: '🗑️',
      tone: 'danger',
      desc: '删除后该任务单的规格草稿将从当前议题移除（已落盘到目标工作区的文件不受影响）。',
      meta: [['任务标题', task?.title || tid]],
      okText: '确认删除',
    });
    if (!ok) return;
    try {
      state.specDrafts.delete(state.activeId);
      const { room } = await api(`/api/rooms/${state.activeId}/tasks/${tid}`, { method: 'DELETE' });
      state.room = room;
      renderMessages();
      renderSpecPane();
      await refreshRooms();
      toast('任务单已删除');
    } catch (e) { toast(e.message); }
  };

  $('roomStatus').onchange = async () => {
    const roomId = state.activeId;
    if (!roomId) return;
    try {
      const { room } = await api(`/api/rooms/${roomId}`, { method: 'PATCH', body: JSON.stringify({ status: $('roomStatus').value }) });
      if (state.activeId !== roomId) return;
      state.room = room;
      await refreshRooms();
      toast(`状态已更新：${STATUS_LABELS[room.status]}`);
    } catch (e) { toast(e.message); }
  };

  $('btnSaveWorkspace').onclick = async () => {
    const roomId = state.activeId;
    if (!roomId) return;
    try {
      const { room, git } = await api(`/api/rooms/${roomId}`, { method: 'PATCH', body: JSON.stringify({ workspace: $('roomWorkspace').value }) });
      if (state.activeId !== roomId) return;
      state.room = room;
      state.git = git;
      renderGitBadge();
      $('titlebarRoom').textContent = `${room.title}${room.workspace ? ` · ${shortWs(room.workspace)}` : ''}`;
      await refreshRooms();
      toast('目标工作区已更新');
    } catch (e) { toast(e.message); }
  };

  $('btnRefreshGit').onclick = async () => {
    const roomId = state.activeId;
    if (!roomId) return;
    try {
      const { git } = await api(`/api/rooms/${roomId}/git`);
      if (state.activeId !== roomId) return;
      state.git = git;
      renderGitBadge();
      toast('Git 状态已刷新');
    } catch (e) { toast(e.message); }
  };

  $('btnToggleParticipants').onclick = () => toggleParticipantsPanel();
  $('btnToggleSpec').onclick = () => setSpecOpen(!state.specOpen);
  $('p1Provider').onchange = () => { populateModelSelect($('p1Provider').value, 'p1ModelSelect', 'p1ModelCustom', ''); checkParticipantsDirty(); };
  $('p2Provider').onchange = () => { populateModelSelect($('p2Provider').value, 'p2ModelSelect', 'p2ModelCustom', ''); checkParticipantsDirty(); };
  $('p3Provider').onchange = () => { populateModelSelect($('p3Provider').value, 'p3ModelSelect', 'p3ModelCustom', ''); checkParticipantsDirty(); };
  $('p1ModelSelect').onchange = () => {
    const isCustom = $('p1ModelSelect').value === CUSTOM_MODEL_VALUE;
    $('p1ModelCustom').classList.toggle('hidden', !isCustom);
    if (isCustom) $('p1ModelCustom').focus();
    checkParticipantsDirty();
  };
  $('p2ModelSelect').onchange = () => {
    const isCustom = $('p2ModelSelect').value === CUSTOM_MODEL_VALUE;
    $('p2ModelCustom').classList.toggle('hidden', !isCustom);
    if (isCustom) $('p2ModelCustom').focus();
    checkParticipantsDirty();
  };
  $('p3ModelSelect').onchange = () => {
    const isCustom = $('p3ModelSelect').value === CUSTOM_MODEL_VALUE;
    $('p3ModelCustom').classList.toggle('hidden', !isCustom);
    if (isCustom) $('p3ModelCustom').focus();
    checkParticipantsDirty();
  };
  for (const fieldId of [
    'p1ModelCustom', 'p1RoleName', 'p1BaseUrl', 'p1RolePrompt',
    'p2ModelCustom', 'p2RoleName', 'p2BaseUrl', 'p2RolePrompt',
    'p3ModelCustom', 'p3RoleName', 'p3BaseUrl', 'p3RolePrompt',
  ]) {
    $(fieldId).addEventListener('input', checkParticipantsDirty);
  }

  $('btnResetRoleDefaults').onclick = () => {
    const defs = state.meta?.defaults;
    if (!defs) return;
    if (defs.primary) {
      $('p1RoleName').value = defs.primary.roleName || '';
      $('p1RolePrompt').value = defs.primary.rolePrompt || '';
    }
    if (defs.peer) {
      $('p2RoleName').value = defs.peer.roleName || '';
      $('p2RolePrompt').value = defs.peer.rolePrompt || '';
    }
    if (defs.judge) {
      $('p3RoleName').value = defs.judge.roleName || '';
      $('p3RolePrompt').value = defs.judge.rolePrompt || '';
    }
    checkParticipantsDirty();
    toast('已填入推荐默认职责，点击「保存参会配置」生效');
  };

  $('btnSaveParticipants').onclick = async () => {
    try {
      await saveParticipantsConfig({ closePanel: true });
    } catch (e) { toast(e.message); }
  };

  $('btnDeleteRoom').onclick = () => deleteRoomById(state.activeId);

  $('roomContextMenu').addEventListener('click', async e => {
    const btn = e.target.closest('.ctx-item');
    if (!btn) return;
    const roomId = state.ctxRoomId;
    const action = btn.dataset.action;
    closeRoomContextMenu();
    if (!roomId) return;
    const room = state.rooms.find(r => r.id === roomId);
    if (!room) return;
    if (action === 'rename') openRenameModal(roomId);
    else if (action === 'category') openCategoryModal(roomId);
    else if (action === 'pin') {
      try { await patchRoomMeta(roomId, { pinned: !room.pinned }, room.pinned ? '已取消置顶' : '已置顶会话'); }
      catch (err) { toast(err.message); }
    } else if (action === 'archive') {
      const nextArchived = !room.archived;
      try {
        await patchRoomMeta(roomId, { archived: nextArchived }, nextArchived ? '已归档会话' : '已恢复到活跃列表');
        if (nextArchived && state.activeId === roomId) {
          const fallback = state.rooms.find(r => !r.archived);
          if (fallback) await selectRoom(fallback.id);
        }
      } catch (err) { toast(err.message); }
    } else if (action === 'delete') {
      await deleteRoomById(roomId);
    }
  });
  document.addEventListener('click', e => {
    if (!e.target.closest('#roomContextMenu')) closeRoomContextMenu();
  });
  document.addEventListener('keydown', e => {
    if (e.key === 'Escape') closeRoomContextMenu();
    if ($('lightboxModal')?.open) {
      if (e.key === 'ArrowLeft') { e.preventDefault(); stepLightbox(-1); }
      else if (e.key === 'ArrowRight') { e.preventDefault(); stepLightbox(1); }
    }
  });
  $('roomList').addEventListener('scroll', closeRoomContextMenu);

  $('btnCancelRename').onclick = () => closeDialog('renameModal');
  $('btnConfirmRename').onclick = submitRenameModal;
  $('renameInput').addEventListener('keydown', e => {
    if (e.key === 'Enter' && !e.isComposing) { e.preventDefault(); submitRenameModal(); }
  });

  $('btnCancelCategory').onclick = () => closeDialog('categoryModal');
  $('btnClearCategory').onclick = () => submitCategoryModal('');
  $('btnConfirmCategory').onclick = () => submitCategoryModal();
  $('categoryInput').addEventListener('keydown', e => {
    if (e.key === 'Enter' && !e.isComposing) { e.preventDefault(); submitCategoryModal(); }
  });

  $('btnSend').onclick = () => sendStreamMessage({ text: $('msgInput').value });
  $('btnDebateRound').onclick = () => sendStreamMessage({ continueDebate: true });

  const closeJudgeMenu = () => $('judgeMenu')?.classList.add('hidden');
  const openPickBriefModal = () => {
    const r = state.room;
    if (!r) return;
    const aiMsgs = (r.messages || []).filter(m => ['primary', 'peer', 'judge'].includes(m.role) && !m.error && m.text);
    if (!aiMsgs.length) return toast('还没有 AI 发言记录');
    const listEl = $('pickBriefList');
    const defaultIds = new Set(aiMsgs.slice(-2).map(m => m.id));
    const updateCount = () => {
      const n = listEl.querySelectorAll('.pick-brief-chk:checked').length;
      $('pickBriefCount').textContent = `已选 ${n} / ${aiMsgs.length} 条`;
      $('btnConfirmPickBrief').disabled = n === 0;
    };
    listEl.innerHTML = aiMsgs.map(m => {
      const pConf = r[m.role] || {};
      const ch = getCharacter(m.provider || pConf.provider, m.model || pConf.model);
      const author = m.label || pConf.roleName || m.role;
      const time = (m.at || '').slice(11, 19);
      const checked = defaultIds.has(m.id);
      return `
        <label class="decision-item ${checked ? 'checked' : ''}" style="--char-color:${m.role === 'judge' ? '#f59e0b' : ch.color};cursor:pointer;">
          <input type="checkbox" class="pick-brief-chk" value="${m.id}" ${checked ? 'checked' : ''} />
          <div class="decision-item-body">
            <div class="decision-item-top">
              <span class="decision-dot"></span>
              <span class="decision-author">${escapeHtml(author)}</span>
              <span class="decision-time">${escapeHtml(time)}</span>
            </div>
            <div class="decision-snippet">${escapeHtml(summarizeMsgText(m.text))}</div>
          </div>
        </label>
      `;
    }).join('');
    listEl.querySelectorAll('.pick-brief-chk').forEach(chk => {
      chk.addEventListener('change', () => {
        chk.closest('.decision-item')?.classList.toggle('checked', chk.checked);
        updateCount();
      });
    });
    updateCount();
    openDialog('pickBriefModal');
  };

  $('btnJudgeBrief').onclick = e => {
    e.stopPropagation();
    $('judgeMenu').classList.toggle('hidden');
  };
  $('judgeMenu').addEventListener('click', e => {
    const btn = e.target.closest('[data-brief-scope]');
    if (!btn) return;
    const scope = btn.dataset.briefScope;
    closeJudgeMenu();
    if (scope === 'picked') openPickBriefModal();
    else sendStreamMessage({ judgeBrief: true, briefScope: scope });
  });
  document.addEventListener('click', e => {
    if (!e.target.closest('.judge-menu-wrap')) closeJudgeMenu();
  });
  $('btnCancelPickBrief').onclick = () => closeDialog('pickBriefModal');
  $('btnPickBriefAll').onclick = () => {
    $('pickBriefList').querySelectorAll('.pick-brief-chk').forEach(c => {
      c.checked = true;
      c.closest('.decision-item')?.classList.add('checked');
    });
    const total = $('pickBriefList').querySelectorAll('.pick-brief-chk').length;
    $('pickBriefCount').textContent = `已选 ${total} / ${total} 条`;
    $('btnConfirmPickBrief').disabled = total === 0;
  };
  $('btnPickBriefNone').onclick = () => {
    $('pickBriefList').querySelectorAll('.pick-brief-chk').forEach(c => {
      c.checked = false;
      c.closest('.decision-item')?.classList.remove('checked');
    });
    const total = $('pickBriefList').querySelectorAll('.pick-brief-chk').length;
    $('pickBriefCount').textContent = `已选 0 / ${total} 条`;
    $('btnConfirmPickBrief').disabled = true;
  };
  $('btnConfirmPickBrief').onclick = () => {
    const ids = [...$('pickBriefList').querySelectorAll('.pick-brief-chk:checked')].map(c => c.value);
    if (!ids.length) return toast('请至少选择一条发言');
    closeDialog('pickBriefModal');
    sendStreamMessage({ judgeBrief: true, briefScope: 'picked', briefMessageIds: ids });
  };
  $('msgInput').addEventListener('keydown', e => {
    if ((e.ctrlKey || e.metaKey) && e.key === 'Enter' && !e.isComposing) {
      e.preventDefault();
      sendStreamMessage({ text: $('msgInput').value });
    }
  });
  let lastPasteContentSigs = [];
  let lastPasteAt = 0;
  let isPastingImages = false;
  const readFileAsDataUrl = file => new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = () => resolve(String(reader.result || ''));
    reader.onerror = reject;
    reader.readAsDataURL(file);
  });
  const isGenericClipName = name => !name || /^(image|clipboard|blob|pasted|screenshot)(\.\w+)?$/i.test(String(name).trim());

  $('msgInput').addEventListener('paste', async e => {
    const rawFiles = e.clipboardData?.files?.length
      ? [...e.clipboardData.files].filter(f => String(f.type || '').startsWith('image/'))
      : [...(e.clipboardData?.items || [])]
          .filter(item => item.kind === 'file' && item.type.startsWith('image/'))
          .map(item => item.getAsFile())
          .filter(Boolean);
    if (!rawFiles.length) return;
    e.preventDefault();
    if (isPastingImages) return;
    isPastingImages = true;

    try {
      // Windows 剪贴板复制单张截图时，常同时提供多种 MIME 副本（如 image/png + image/jpeg 或 image/bmp）
      // 若全部是通用剪贴板文件名（image.png / clipboard.png / 空），仅保留 1 张（优先 png）
      let candidates = rawFiles;
      if (rawFiles.length > 1 && rawFiles.every(f => isGenericClipName(f.name))) {
        const preferred = rawFiles.find(f => f.type === 'image/png') || rawFiles[0];
        candidates = [preferred];
      }

      // 元数据初筛
      const seenMeta = new Set();
      const files = [];
      for (const f of candidates) {
        const sig = `${f.name || 'clip'}:${f.size}:${f.type}`;
        if (seenMeta.has(sig)) continue;
        seenMeta.add(sig);
        files.push(f);
      }

      // 内容级去重（防止不同格式/短时间双触发 paste 粘贴两张相同图片）
      const nowTs = Date.now();
      const recentSet = nowTs - lastPasteAt < 1500 ? new Set(lastPasteContentSigs) : new Set();
      const batchContentSet = new Set();
      const nextRecentSigs = [];
      let added = 0;

      for (const file of files) {
        try {
          const dataUrl = await readFileAsDataUrl(file);
          if (!dataUrl) continue;
          const contentSig = `${dataUrl.length}:${dataUrl.slice(0, 96)}:${dataUrl.slice(-96)}`;
          if (batchContentSet.has(contentSig) || recentSet.has(contentSig)) continue;
          batchContentSet.add(contentSig);
          nextRecentSigs.push(contentSig);
          const res = await uploadImageFile(file, dataUrl);
          if (res === 'limit') break;
          if (res) added++;
        } catch (err) {
          toast(err.message);
          break;
        }
      }
      if (nextRecentSigs.length) {
        lastPasteContentSigs = nextRecentSigs;
        lastPasteAt = Date.now();
      }
      if (added) toast(added > 1 ? `已粘贴 ${added} 张截图` : '已粘贴截图');
    } finally {
      isPastingImages = false;
    }
  });
  $('fileInput').onchange = async e => {
    for (const file of [...(e.target.files || [])]) {
      try {
        const res = await uploadImageFile(file);
        if (res === 'limit') break;
      } catch (err) {
        toast(err.message);
      }
    }
    e.target.value = '';
  };

  const saveSpecDraftToServer = async (roomId, markdown) => {
    const { room } = await api(`/api/rooms/${roomId}/spec`, {
      method: 'PATCH',
      body: JSON.stringify({ markdown }),
    });
    if (state.specDrafts.get(roomId) === markdown) state.specDrafts.delete(roomId);
    if (state.activeId === roomId) {
      state.room = room;
      renderSpecPane();
    }
    return room;
  };

  $('specEditor').addEventListener('input', () => {
    const r = state.room;
    if (!r) return;
    const val = $('specEditor').value;
    if (val !== (r.spec?.markdown || '')) state.specDrafts.set(r.id, val);
    else state.specDrafts.delete(r.id);
    updateSpecDirtyUi();
  });

  $('tabDecSelected').onclick = () => {
    state.decisionListMode = 'selected';
    state.decisionListCollapsed = false;
    renderDecisionList();
  };
  $('tabDecAll').onclick = () => {
    state.decisionListMode = 'all';
    state.decisionListCollapsed = false;
    renderDecisionList();
  };
  $('btnToggleDecisionList').onclick = () => { state.decisionListCollapsed = !state.decisionListCollapsed; renderDecisionList(); };
  $('btnClearDecisions').onclick = () => clearDecisions();
  $('btnSpecModePreview').onclick = () => setSpecViewMode('preview');
  $('btnSpecModeEdit').onclick = () => { setSpecViewMode('edit'); $('specEditor')?.focus(); };

  $('btnSynthesize').onclick = () => synthesizeSpec();

  $('btnSaveSpecDraft').onclick = async () => {
    const roomId = state.activeId;
    if (!roomId) return;
    try {
      await saveSpecDraftToServer(roomId, $('specEditor').value);
      toast('规格草稿已保存');
    } catch (e) { toast(e.message); }
  };

  $('btnSaveSpecDisk').onclick = async () => {
    const roomId = state.activeId;
    if (!roomId) return;
    try {
      const md = $('specEditor').value;
      await saveSpecDraftToServer(roomId, md);
      const { room, savedPath, git } = await api(`/api/rooms/${roomId}/spec/save`, {
        method: 'POST',
        body: JSON.stringify({}),
      });
      if (state.activeId === roomId) {
        state.room = room;
        state.git = git;
        renderGitBadge();
        renderSpecPane();
      }
      await refreshRooms();
      toast(`已落盘：${savedPath}`);
    } catch (e) { toast(e.message); }
  };

  $('btnCopyHandoff').onclick = async () => {
    const md = $('specEditor').value.trim();
    if (!md) return toast('请先提炼或填写执行规格');
    const ws = state.room?.workspace || '（未绑定本地工作区，请先确认目标仓库）';
    const prompt = [
      `目标工作区：\`${ws}\``,
      '请按以下已确认的执行规格（Consensus Spec）实施修改：',
      '',
      '执行要求：',
      '1. 严格在目标工作区范围内修改代码，不修改规格之外的无关模块。',
      '2. 实施完成后运行规格中要求的所有测试与验证。',
      '3. 汇报实际修改的文件列表、关键 diff 摘要与测试结果；如果某项未完成或受阻，请如实说明，不要把方案文档当成已实施。',
      '',
      '---',
      '',
      md,
    ].join('\n');
    try {
      await navigator.clipboard.writeText(prompt);
      toast('已复制交接 Prompt（基于当前编辑器内容），可直接粘贴给 Coding Agent');
    } catch {
      toast('剪贴板写入失败，请手动复制');
    }
  };

  $('btnDispatchSpec').onclick = async () => {
    const roomId = state.activeId;
    if (!roomId || !state.room) return;
    const existingTask = getRoomTask(roomId);
    if (existingTask.busy && existingTask.kind === 'dispatch' && existingTask.abortController) {
      existingTask.abortController.abort();
      toast('正在中止实施进程…');
      return;
    }
    if (existingTask.busy) return;
    const savedOk = await ensureParticipantsSavedBefore('派发实施', { closePanelOnApply: true });
    if (!savedOk || state.activeId !== roomId || getRoomTask(roomId).busy) return;

    const executor = $('dispatchExecutor').value === 'peer' ? 'peer' : 'primary';
    const roomAtStart = state.room;
    const p = roomAtStart[executor] || {};
    const ws = roomAtStart.workspace || '';
    if (!ws) return toast('请先在顶部绑定目标本地工作区目录，才能派发 AI 实施');
    const md = $('specEditor').value.trim();
    const hasDecisions = (roomAtStart.messages || []).some(m => m.decision && !m.error);
    if (!md && !hasDecisions) return toast('请先勾选至少一条「共识」或提炼执行规格');

    const ok = await showConfirmModal({
      title: '派发 AI 直接实施规格',
      icon: '🚀',
      tone: 'dispatch',
      desc: '该 AI 将在目标工作区以可写模式自动落盘 Spec、修改代码并运行测试。\n活跃执行期间不限总时长，可随时点击「停止当前实施」。',
      meta: [
        ['执行角色', `${p.roleName || executor} (${p.model || p.provider})`],
        ['目标目录', ws],
      ],
      okText: '🚀 确认派发实施',
    });
    if (!ok) return;

    const extraNote = $('dispatchNote').value.trim();
    const task = getRoomTask(roomId);
    task.busy = true;
    task.kind = 'dispatch';
    task.abortController = new AbortController();
    task.participants = { primary: roomAtStart.primary, peer: roomAtStart.peer };

    let acceptedByServer = false;
    let hadError = false;
    setRoomThinking(roomId, {
      role: executor,
      label: `${p.roleName || 'AI'} · 实施中`,
      provider: p.provider,
      model: p.model,
      message: '正在目标工作区按规格修改代码并验证测试…',
    });
    syncBusyUI();

    try {
      const res = await fetch(`/api/rooms/${roomId}/spec/dispatch`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ executor, markdown: md, extraNote }),
        signal: task.abortController.signal,
      });
      if (!res.ok) {
        const err = await res.json().catch(() => ({}));
        throw new Error(err.error || `派发失败 (${res.status})`);
      }
      acceptedByServer = true;
      if (state.activeId === roomId) $('dispatchNote').value = '';

      await readSseStream(res, (evName, payload) => {
        const viewing = state.activeId === roomId;
        if (evName === 'thinking') {
          const roleConf = task.participants?.[payload.role] || {};
          setRoomThinking(roomId, {
            role: payload.role,
            label: payload.label,
            provider: roleConf.provider || '',
            model: payload.model || roleConf.model || '',
            message: payload.message || '正在实施中…',
            keepTimer: !!payload.keepTimer,
          });
        } else if (evName === 'room' && payload.room && payload.room.id === roomId) {
          if (state.specDrafts.get(roomId) !== undefined && state.specDrafts.get(roomId) === payload.room.spec?.markdown) {
            state.specDrafts.delete(roomId);
          }
          if (viewing) {
            state.room = payload.room;
            if (payload.git) state.git = payload.git;
            $('roomStatus').value = state.room.status;
            renderGitBadge();
            renderMessages();
            renderSpecPane();
          }
        } else if (evName === 'done') {
          task.thinking = null;
          if (payload.room?.id === roomId && viewing) {
            state.room = payload.room;
            if (payload.git) state.git = payload.git;
            task.celebrateUntil = Date.now() + 4500;
            setTimeout(() => { if (state.activeId === roomId) renderStageBar(); }, 4600);
            $('roomStatus').value = state.room.status;
            renderGitBadge();
            renderSpecPane();
            renderStageBar();
          }
        } else if (evName === 'error') {
          hadError = true;
          task.thinking = null;
          toast(payload.error || '派发实施失败');
        }
      });

      await refreshRooms();
      if (!hadError) toast('实施已完成！已自动刷新 Git 状态，可让另一位 AI 验收');
    } catch (e) {
      if (e.name === 'AbortError') toast('已中止实施');
      else toast(e.message);
    } finally {
      task.busy = false;
      task.kind = '';
      task.thinking = null;
      task.abortController = null;
      syncBusyUI();
      if (state.activeId === roomId) {
        if (acceptedByServer) $('dispatchNote').value = '';
        renderStageBar();
        renderMessages();
        renderSpecPane();
      }
    }
  };

  $('messages').addEventListener('scroll', () => {
    const box = $('messages');
    if (box.scrollHeight - box.scrollTop - box.clientHeight < SCROLL_BOTTOM_THRESHOLD) unseenBelowCount = 0;
    updateScrollBottomBtn();
  });
  $('btnScrollBottom').onclick = () => scrollMessagesToBottom('smooth');

  $('btnCloseLightbox').onclick = () => closeDialog('lightboxModal');
  $('btnLightboxPrev').onclick = () => stepLightbox(-1);
  $('btnLightboxNext').onclick = () => stepLightbox(1);
  $('lightboxModal').addEventListener('click', e => {
    if (e.target === $('lightboxModal')) closeDialog('lightboxModal');
  });

  $('btnOpenSettings').onclick = async () => {
    try {
      const c = await api('/api/config');
      $('cfgBaseUrl').value = c.baseUrl || '';
      $('cfgApiKey').value = '';
      $('cfgChatBaseUrl').value = c.chatBaseUrl || '';
      $('cfgChatApiKey').value = '';
      openDialog('settingsModal');
      $('cfgBaseUrl').focus();
    } catch (e) { toast(e.message); }
  };
  $('btnCancelSettings').onclick = () => closeDialog('settingsModal');
  const saveSettings = async () => {
    const payload = {
      baseUrl: $('cfgBaseUrl').value,
      chatBaseUrl: $('cfgChatBaseUrl').value,
    };
    if ($('cfgApiKey').value.trim()) payload.apiKey = $('cfgApiKey').value.trim();
    if ($('cfgChatApiKey').value.trim()) payload.chatApiKey = $('cfgChatApiKey').value.trim();
    try {
      await api('/api/config', { method: 'POST', body: JSON.stringify(payload) });
      closeDialog('settingsModal');
      toast('全局 API 设置已保存');
    } catch (e) { toast(e.message); }
  };
  $('btnSaveSettings').onclick = saveSettings;
  for (const id of ['cfgBaseUrl', 'cfgApiKey', 'cfgChatBaseUrl', 'cfgChatApiKey']) {
    $(id).addEventListener('keydown', e => {
      if (e.key === 'Enter' && !e.isComposing) { e.preventDefault(); saveSettings(); }
    });
  }
}

async function init() {
  bindEvents();
  if (window.meetingRoomDesktop?.isDesktop) {
    $('desktopTitlebar').classList.remove('hidden');
    $('btnPickWorkspace').classList.remove('hidden');
    $('btnPickNewWorkspace').classList.remove('hidden');
    $('btnPickWorkspace').onclick = async () => {
      const picked = await window.meetingRoomDesktop.pickFolder($('roomWorkspace').value);
      if (picked) {
        $('roomWorkspace').value = picked;
        $('btnSaveWorkspace').click();
      }
    };
    $('btnPickNewWorkspace').onclick = async () => {
      const picked = await window.meetingRoomDesktop.pickFolder($('newWorkspace').value);
      if (picked) $('newWorkspace').value = picked;
    };
    $('btnRevealSpec').onclick = () => {
      if (state.room?.spec?.savedPath) window.meetingRoomDesktop.revealInFolder(state.room.spec.savedPath);
    };
  }
  state.meta = await api('/api/meta');
  if (state.meta.mock) {
    $('modeBadge').classList.add('is-mock');
    $('modeBadge').textContent = '演示模式（MOCK）';
  }
  populateProviderSelects();
  await refreshRooms();
  const initialRoom = state.rooms.find(r => !r.archived) || state.rooms[0];
  if (initialRoom) await selectRoom(initialRoom.id);
  else renderActiveRoom();
}

init().catch(e => toast(`初始化失败：${e.message}`));

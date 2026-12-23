import fs from 'node:fs';
import path from 'node:path';

export function createStore(dataDir) {
  fs.mkdirSync(dataDir, { recursive: true });
  const dbPath = path.join(dataDir, 'rooms.json');
  const uploadsDir = path.join(dataDir, 'uploads');
  fs.mkdirSync(uploadsDir, { recursive: true });

  let state = { rooms: [] };
  if (fs.existsSync(dbPath)) {
    try {
      const parsed = JSON.parse(fs.readFileSync(dbPath, 'utf8'));
      if (parsed && Array.isArray(parsed.rooms)) state = parsed;
    } catch {
      state = { rooms: [] };
    }
  }

  let writeChain = Promise.resolve();

  function persist() {
    const tmp = `${dbPath}.tmp.${process.pid}.${Date.now()}`;
    fs.writeFileSync(tmp, JSON.stringify(state, null, 2), 'utf8');
    fs.renameSync(tmp, dbPath);
  }

  function list() {
    return state.rooms.map(r => ({
      id: r.id,
      title: r.title,
      description: r.description || '',
      workspace: r.workspace || '',
      status: r.status || 'discussing',
      skillId: r.skillId || 'general',
      category: r.category || '',
      archived: !!r.archived,
      pinned: !!r.pinned,
      messageCount: (r.messages || []).length,
      decisionCount: (r.messages || []).filter(m => m.decision && !m.error).length,
      taskCount: (r.tasks || []).length,
      doneTaskCount: (r.tasks || []).filter(t => t.status === 'done').length,
      hasSpec: !!(r.spec?.markdown) || (r.tasks || []).some(t => !!t.specMarkdown),
      savedSpecPath: r.spec?.savedPath || '',
      primary: r.primary,
      peer: r.peer,
      judge: r.judge || null,
      createdAt: r.createdAt,
      updatedAt: r.updatedAt,
    })).sort((a, b) => {
      if (a.archived !== b.archived) return a.archived ? 1 : -1;
      if (a.pinned !== b.pinned) return a.pinned ? -1 : 1;
      return String(b.updatedAt || '').localeCompare(String(a.updatedAt || ''));
    });
  }

  function get(id) {
    const found = state.rooms.find(r => r.id === id);
    return found ? structuredClone(found) : null;
  }

  function mutate(fn) {
    const run = writeChain.then(() => {
      const result = fn(state);
      persist();
      return result;
    });
    writeChain = run.catch(() => {});
    return run;
  }

  function updateRoom(id, fn) {
    return mutate(s => {
      const idx = s.rooms.findIndex(r => r.id === id);
      if (idx < 0) {
        const err = new Error('研讨室不存在');
        err.status = 404;
        throw err;
      }
      const room = s.rooms[idx];
      fn(room);
      room.updatedAt = new Date().toISOString();
      return structuredClone(room);
    });
  }

  return {
    dataDir,
    uploadsDir,
    list,
    get,
    mutate,
    updateRoom,
  };
}

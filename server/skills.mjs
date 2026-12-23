import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const SKILLS_DIR = fileURLToPath(new URL('../templates/skills', import.meta.url));
const ORDER = ['general', 'code-review', 'debug', 'arch-rfc'];

function parseSkillFile(raw, fallbackId) {
  const src = String(raw || '').replace(/\r\n/g, '\n');
  const m = src.match(/^---\n([\s\S]*?)\n---\n?([\s\S]*)$/);
  const meta = {};
  let prompt = src.trim();
  if (m) {
    for (const line of m[1].split('\n')) {
      const kv = line.match(/^([A-Za-z0-9_-]+)\s*:\s*(.+)$/);
      if (kv) meta[kv[1].trim()] = kv[2].trim();
    }
    prompt = m[2].trim();
  }
  const id = meta.id || fallbackId;
  return {
    id,
    name: meta.name || id,
    icon: meta.icon || '✨',
    description: meta.description || '',
    prompt,
  };
}

let cache = null;

export function listMeetingSkills({ reload = false } = {}) {
  if (cache && !reload) return cache;
  const list = [];
  try {
    if (fs.existsSync(SKILLS_DIR)) {
      for (const f of fs.readdirSync(SKILLS_DIR).filter(x => x.endsWith('.md'))) {
        const raw = fs.readFileSync(path.join(SKILLS_DIR, f), 'utf8');
        list.push(parseSkillFile(raw, f.replace(/\.md$/i, '')));
      }
    }
  } catch { /* ignore */ }
  list.sort((a, b) => {
    const ia = ORDER.indexOf(a.id);
    const ib = ORDER.indexOf(b.id);
    if (ia >= 0 && ib >= 0) return ia - ib;
    if (ia >= 0) return -1;
    if (ib >= 0) return 1;
    return a.id.localeCompare(b.id);
  });
  cache = list;
  return list;
}

export function getMeetingSkill(id = 'general') {
  const all = listMeetingSkills();
  return all.find(s => s.id === id) || all[0] || { id: 'general', name: '通用联合评审', icon: '💬', description: '', prompt: '' };
}

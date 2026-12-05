import { existsSync, readFileSync } from 'node:fs';
import { atomicWriteFile } from './atomic-fs.mjs';
import { THREAD_ID_RE, isInside, isPlainObject } from './util.mjs';

// Antigravity chat ids as the agy-powertools plugin accepts them.
export const CHAT_ID_RE = /^[a-zA-Z0-9][a-zA-Z0-9_-]{0,127}$/;
export const LINK_LIMITS = Object.freeze({ projectDirsPerLink: 5, threadsPerLink: 5, titleChars: 120 });
// agent: the chat messaged Claude through tether; claude: Claude created it (the only origin Claude may archive);
// user: the user linked it by id in an interactive session.
export const LINK_ORIGINS = Object.freeze(['agent', 'claude', 'user']);

export const normalizeChatId = raw => (typeof raw === 'string' && CHAT_ID_RE.test(raw.trim()) ? raw.trim() : '');

// Chats Claude may see and control. A chat is linked when it messaged Claude through tether (origin "agent"), when
// Claude created it (origin "claude"; only those may be archived by Claude), or when the user linked it by id in an
// interactive session (origin "user"). Persisted as JSONL, one link per
// line, rewritten atomically on every change and bounded to maxLinks (archived, then least recently active, go first).
export function openLinkRegistry(file, { maxLinks = 200, now = Date.now } = {}) {
  const links = new Map();

  function sanitize(raw) {
    if (!isPlainObject(raw)) return null;
    const chatId = normalizeChatId(raw.chatId);
    const origin = LINK_ORIGINS.includes(raw.origin) ? raw.origin : null;
    const projectDirs = Array.isArray(raw.projectDirs) ? raw.projectDirs.filter(d => typeof d === 'string' && d).slice(0, LINK_LIMITS.projectDirsPerLink) : [];
    if (!chatId || !origin || !projectDirs.length) return null;
    const num = v => (Number.isFinite(v) ? v : 0);
    return {
      chatId,
      origin,
      createdByClaude: origin === 'claude',
      projectDirs,
      title: typeof raw.title === 'string' ? raw.title.slice(0, LINK_LIMITS.titleChars) : '',
      source: typeof raw.source === 'string' ? raw.source.slice(0, 40) : '',
      threadIds: Array.isArray(raw.threadIds) ? raw.threadIds.filter(id => THREAD_ID_RE.test(id)).slice(0, LINK_LIMITS.threadsPerLink) : [],
      relayChatId: normalizeChatId(raw.relayChatId),
      linkedAt: num(raw.linkedAt),
      lastActivityAt: num(raw.lastActivityAt),
      archivedAt: num(raw.archivedAt)
    };
  }

  if (existsSync(file)) {
    for (const line of readFileSync(file, 'utf8').split('\n')) {
      if (!line.trim()) continue;
      let link = null;
      try { link = sanitize(JSON.parse(line)); } catch {}
      if (link) links.set(link.chatId, link);
    }
  }

  function evict() {
    if (links.size <= maxLinks) return;
    const order = [...links.values()].sort((a, b) => (Number(Boolean(b.archivedAt)) - Number(Boolean(a.archivedAt))) || (a.lastActivityAt - b.lastActivityAt));
    for (const link of order.slice(0, links.size - maxLinks)) links.delete(link.chatId);
  }

  function save() {
    evict();
    const lines = [...links.values()].map(link => JSON.stringify(link));
    atomicWriteFile(file, lines.length ? lines.join('\n') + '\n' : '');
  }

  const front = (list, value, max) => [value, ...list.filter(v => v !== value)].slice(0, max);

  function upsert(chatId, build) {
    const id = normalizeChatId(chatId);
    if (!id) throw Object.assign(new Error('Invalid chat id.'), { code: 'invalid-chat-id' });
    const next = sanitize(build(links.get(id) || null, id));
    if (!next) throw Object.assign(new Error('Invalid link record.'), { code: 'invalid-link' });
    links.delete(id);
    links.set(id, next);
    save();
    return { ...next };
  }

  return {
    file,
    get: chatId => { const link = links.get(normalizeChatId(chatId)); return link ? { ...link } : null; },
    // An agent chat messaged Claude. A chat Claude created stays "claude" even when it later messages Claude.
    linkAgent({ chatId, projectDir, threadId, source }) {
      return upsert(chatId, (prev, id) => ({
        ...(prev || { chatId: id, origin: 'agent', linkedAt: now(), title: '', relayChatId: '', archivedAt: 0 }),
        projectDirs: front(prev?.projectDirs || [], projectDir, LINK_LIMITS.projectDirsPerLink),
        threadIds: threadId ? front(prev?.threadIds || [], threadId, LINK_LIMITS.threadsPerLink) : prev?.threadIds || [],
        source: prev && prev.origin !== 'agent' ? prev.source : source,
        lastActivityAt: now()
      }));
    },
    linkCreated({ chatId, projectDir, title = '', relayChatId = '' }) {
      return upsert(chatId, (prev, id) => ({
        chatId: id,
        origin: 'claude',
        projectDirs: front(prev?.projectDirs || [], projectDir, LINK_LIMITS.projectDirsPerLink),
        threadIds: prev?.threadIds || [],
        title,
        source: 'created',
        relayChatId,
        linkedAt: prev?.linkedAt || now(),
        lastActivityAt: now(),
        archivedAt: 0
      }));
    },
    // An existing link keeps its origin (so a chat Claude created stays archivable); a new one gets origin "user".
    linkUser({ chatId, projectDir, title = '' }) {
      return upsert(chatId, (prev, id) => ({
        ...(prev || { chatId: id, origin: 'user', linkedAt: now(), threadIds: [], relayChatId: '', source: 'user', archivedAt: 0 }),
        projectDirs: front(prev?.projectDirs || [], projectDir, LINK_LIMITS.projectDirsPerLink),
        title: title || prev?.title || '',
        lastActivityAt: now()
      }));
    },
    remove(chatId) {
      const id = normalizeChatId(chatId);
      if (!links.delete(id)) return false;
      save();
      return true;
    },
    touch(chatId, patch = {}, { activity = true } = {}) {
      const prev = links.get(normalizeChatId(chatId));
      if (!prev) return null;
      if (!activity && Object.entries(patch).every(([k, v]) => prev[k] === v)) return { ...prev };
      return upsert(chatId, p => ({ ...p, ...patch, ...(activity ? { lastActivityAt: now() } : {}) }));
    },
    markArchived(chatId) {
      if (!links.has(normalizeChatId(chatId))) return null;
      return upsert(chatId, prev => ({ ...prev, archivedAt: now(), lastActivityAt: now() }));
    },
    // Links that belong to a project: any of the link's directories is the project directory or inside it.
    visibleTo(projectDir) {
      return [...links.values()]
        .filter(link => link.projectDirs.some(dir => isInside(dir, projectDir)))
        .sort((a, b) => b.lastActivityAt - a.lastActivityAt)
        .map(link => ({ ...link }));
    },
    all: () => [...links.values()].map(link => ({ ...link })),
    size: () => links.size
  };
}

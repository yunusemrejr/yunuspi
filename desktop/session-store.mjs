import fs from 'node:fs';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import { renameReplacing } from '../core/coding-agent/src/utils/platform-fs.js';

const UUID = /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/;
const STATES = new Set(['open', 'closed', 'archived']);
const TURN_STATES = new Set(['running', 'interrupted']);
// Why a turn is marked interrupted: the user stopped it, the worker or app went away, or it ended on an error.
// A state stored before the reason existed has none and reads as the worker going away.
const TURN_REASONS = new Set(['stopped', 'worker', 'failed']);
const validVersion = value => typeof value === 'string' && value.length <= 80 && /^[0-9]+[.][0-9]+[.][0-9]+(?:[-+][A-Za-z0-9.+-]+)?$/.test(value);
const validTransition = value => record(value) && validVersion(value.from) && validVersion(value.to) && value.from !== value.to;
const THINKING_LEVELS = new Set(['off', 'minimal', 'low', 'medium', 'high', 'xhigh', 'max', 'ultra']);
const DELETING = /^\.deleting-([a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12})-([a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12})$/;
const label = (value, fallback) => typeof value === 'string' ? value.trim().slice(0, 120) || fallback : fallback;
const record = value => value !== null && typeof value === 'object' && !Array.isArray(value);
const validModel = value => record(value) && typeof value.provider === 'string' && value.provider.length > 0 && value.provider.length <= 120
  && typeof value.id === 'string' && value.id.length > 0 && value.id.length <= 240;

function validWorkspace(saved) {
  if (!record(saved) || saved.version !== 1 || !Array.isArray(saved.projects) || !Array.isArray(saved.sessions)) return false;
  const projectIds = new Set();
  for (const project of saved.projects) {
    if (!record(project) || typeof project.id !== 'string' || !UUID.test(project.id) || projectIds.has(project.id)
      || typeof project.path !== 'string' || !path.isAbsolute(project.path) || typeof project.name !== 'string'
      || typeof project.trusted !== 'boolean' || project.archived !== undefined && project.archived !== true) return false;
    projectIds.add(project.id);
  }
  const sessionIds = new Set();
  for (const session of saved.sessions) {
    if (!record(session) || typeof session.id !== 'string' || !UUID.test(session.id) || sessionIds.has(session.id)
      || !STATES.has(session.state) || !projectIds.has(session.projectId)
      || typeof session.title !== 'string' || session.title.length > 120
      || typeof session.draft !== 'string' || session.draft.length > 100_000
      || !Number.isFinite(session.createdAt) || !Number.isFinite(session.updatedAt)
      || session.turnState !== undefined && !TURN_STATES.has(session.turnState)
      || session.turnReason !== undefined && (session.turnState !== 'interrupted' || !TURN_REASONS.has(session.turnReason))
      || session.turnNote !== undefined && (session.turnState !== 'interrupted' || typeof session.turnNote !== 'string' || session.turnNote.length > 300)
      || session.harnessVersion !== undefined && !validVersion(session.harnessVersion)
      || session.versionTransition !== undefined && !validTransition(session.versionTransition)
      || session.model !== undefined && !validModel(session.model)
      || session.thinkingLevel !== undefined && !THINKING_LEVELS.has(session.thinkingLevel)) return false;
    sessionIds.add(session.id);
  }
  return (saved.activeId === null || saved.sessions.some(s => s.id === saved.activeId && s.state === 'open'))
    && (saved.window === undefined || record(saved.window));
}

/** The thinking level a core event asks the index to remember, if any. Only the user's own choices count: a change the
 *  harness makes on its own (economy, adaptive effort, a retry after an overrun) is marked `automatic` and stays out, so
 *  the next start passes `--thinking` with the user's level, not the harness's. */
export function rememberedThinkingLevel(event) {
  return event?.type === 'thinking_level_changed' && event.automatic !== true && THINKING_LEVELS.has(event.level) ? event.level : undefined;
}

// One desktop instance owns this small index. Core JSONL remains the transcript
// authority; project memories and their vector index stay owned by the harness.
export class SessionStore {
  constructor(directory, { onSaveError = () => {}, harnessVersion } = {}) {
    if (harnessVersion !== undefined && !validVersion(harnessVersion)) throw Error('Invalid harness version.');
    this.harnessVersion = harnessVersion;
    this.onSaveError = onSaveError;
    this.dirtyDrafts = new Set();
    this.directory = path.resolve(directory);
    fs.mkdirSync(this.directory, { recursive: true, mode: 0o700 });
    if (fs.lstatSync(this.directory).isSymbolicLink()) throw Error('Unsafe desktop workspace directory.');
    this.file = path.join(this.directory, 'workspace.json');
    this.data = { version: 1, projects: [], sessions: [], activeId: null, window: {} };
    if (fs.existsSync(this.file)) {
      try {
        if (!fs.lstatSync(this.file).isFile() || fs.lstatSync(this.file).isSymbolicLink()) throw Error('Unsafe workspace index.');
        const saved = JSON.parse(fs.readFileSync(this.file, 'utf8'));
        if (Number.isSafeInteger(saved?.version) && saved.version > 1) throw Error(`This workspace uses format ${saved.version}. Update YunusPi to reopen it.`);
        if (!validWorkspace(saved)) throw Error('Invalid workspace records.');
        this.data = saved;
      } catch (cause) { throw Error(`The desktop workspace index is invalid. Your transcripts were retained. ${cause.message}`, { cause }); }
    }
    this.recoverDeletions();
    // No worker survives a restart, so a turn still recorded as running was cut short.
    if (this.data.sessions.some(s => s.turnState === 'running' || harnessVersion && s.state === 'open' && (s.harnessVersion !== harnessVersion || s.versionTransition !== undefined))) {
      this.commit(() => {
        for (const session of this.data.sessions) {
          if (session.turnState === 'running') { session.turnState = 'interrupted'; session.turnReason = 'worker'; }
          if (session.state === 'open') this.recordVersion(session);
        }
      });
    }
  }

  // Build changes in a candidate snapshot. A rejected patch or failed save must
  // never become visible in the running app while the disk still has old data.
  commit(change) {
    const previous = this.data;
    this.data = structuredClone(previous);
    try { const result = change(); this.save(); return result; }
    catch (error) { this.data = previous; throw error; }
  }

  save() {
    if (!validWorkspace(this.data)) throw Error('Invalid desktop workspace data.');
    const temporary = `${this.file}.${randomUUID()}.tmp`;
    let descriptor, temporaryExists = false;
    try {
      descriptor = fs.openSync(temporary, 'wx', 0o600);
      temporaryExists = true;
      fs.writeFileSync(descriptor, JSON.stringify(this.data, null, 2) + '\n');
      fs.fsyncSync(descriptor);
      fs.closeSync(descriptor);
      descriptor = undefined;
      renameReplacing(temporary, this.file);
      temporaryExists = false;
      clearTimeout(this.draftTimer);
      this.draftTimer = undefined;
      this.draftDirtySince = undefined;
      this.dirtyDrafts.clear();
    } finally {
      if (descriptor !== undefined) fs.closeSync(descriptor);
      if (temporaryExists) fs.rmSync(temporary, { force: true });
    }
  }

  // Typing updates the live draft immediately, but coalesces disk writes. Other
  // successful mutations save staged drafts too; quit must flush before closing.
  // The wait restarts on each keystroke yet never passes two seconds from the
  // first unsaved edit, so a crash during steady typing loses little.
  setDraft(id, draft) {
    if (typeof draft !== 'string' || draft.length > 100_000) throw Error('Draft is too large.');
    const session = this.session(id);
    if (session.draft !== draft) {
      session.draft = draft;
      session.updatedAt = Date.now();
      this.dirtyDrafts.add(id);
    }
    if (this.dirtyDrafts.size) {
      const now = Date.now();
      this.draftDirtySince ??= now;
      clearTimeout(this.draftTimer);
      this.draftTimer = setTimeout(() => {
        this.draftTimer = undefined;
        try { this.flush(); } catch (error) { this.onSaveError(error); }
      }, Math.max(0, Math.min(300, this.draftDirtySince + 2000 - now)));
      this.draftTimer.unref();
    }
    return session;
  }

  flush() { if (this.dirtyDrafts.size) this.save(); }

  snapshot() { return structuredClone(this.data); }
  project(id) {
    const project = this.data.projects.find(p => p.id === id);
    if (!project) throw Error('Project no longer exists.');
    return project;
  }
  session(id) {
    if (!UUID.test(id ?? '')) throw Error('Invalid session.');
    const session = this.data.sessions.find(s => s.id === id);
    if (!session) throw Error('Session no longer exists.');
    return session;
  }
  addProject(directory) {
    const canonical = fs.realpathSync(directory);
    if (!fs.statSync(canonical).isDirectory()) throw Error('Choose a project folder.');
    const existing = this.data.projects.find(p => p.path === canonical);
    // Opening an archived project's folder again is a clear wish to use it.
    if (existing?.archived) return this.setProjectArchived(existing.id, false);
    if (existing) return existing;
    const project = { id: randomUUID(), path: canonical, name: path.basename(canonical) || canonical, trusted: false };
    return this.commit(() => { this.data.projects.push(project); return project; });
  }
  create(projectId) {
    if (this.project(projectId).archived) throw Error('Restore this project before starting a session in it.');
    if (this.data.sessions.length >= 2000) throw Error('The workspace contains 2,000 sessions. Delete unneeded sessions first.');
    const now = Date.now();
    const session = { id: randomUUID(), projectId, title: 'New session', state: 'open', createdAt: now, updatedAt: now, draft: '' };
    this.recordVersion(session);
    return this.commit(() => { this.data.sessions.push(session); this.data.activeId = session.id; return session; });
  }
  update(id, patch) {
    if (!record(patch) || Object.keys(patch).some(k => !['title', 'draft', 'model', 'thinkingLevel', 'state'].includes(k))) throw Error('Invalid session update.');
    const current = this.session(id), changes = {};
    if (patch.title !== undefined) changes.title = label(patch.title, 'New session');
    if (patch.draft !== undefined) {
      if (typeof patch.draft !== 'string' || patch.draft.length > 100_000) throw Error('Draft is too large.');
      changes.draft = patch.draft;
    }
    if (patch.model !== undefined) {
      if (!validModel(patch.model)) throw Error('Invalid model.');
      changes.model = { provider: patch.model.provider, id: patch.model.id };
    }
    if (patch.thinkingLevel !== undefined) {
      if (!THINKING_LEVELS.has(patch.thinkingLevel)) throw Error('Invalid thinking level.');
      changes.thinkingLevel = patch.thinkingLevel;
    }
    if (patch.state !== undefined) {
      if (!STATES.has(patch.state)) throw Error('Invalid session state.');
      changes.state = patch.state;
    }
    if (Object.entries(changes).every(([k, v]) => k === 'model' ? v.provider === current.model?.provider && v.id === current.model?.id : v === current[k])) return current;
    return this.commit(() => {
      const session = this.session(id);
      Object.assign(session, changes, { updatedAt: Date.now() });
      if (session.state !== 'open' && this.data.activeId === id) this.data.activeId = null;
      return session;
    });
  }
  recordVersion(session) {
    if (!this.harnessVersion) return;
    if (this.harnessVersion === session.harnessVersion) { delete session.versionTransition; return; }
    if (session.harnessVersion) session.versionTransition = { from: session.harnessVersion, to: this.harnessVersion };
    session.harnessVersion = this.harnessVersion;
  }
  // `reason` and `note` say why an interrupted turn stopped; they leave with the state.
  setTurnState(id, state, reason, note) {
    if (state !== undefined && !TURN_STATES.has(state)) throw Error('Invalid turn state.');
    if (reason !== undefined && (state !== 'interrupted' || !TURN_REASONS.has(reason))) throw Error('Invalid turn reason.');
    const detail = typeof note === 'string' && note.trim() ? note.replace(/\s+/g, ' ').trim().slice(0, 300) : undefined;
    const current = this.session(id);
    if (current.turnState === state && current.turnReason === reason && current.turnNote === detail && (state !== 'running' || current.versionTransition === undefined)) return;
    this.commit(() => {
      const session = this.session(id);
      delete session.turnReason; delete session.turnNote;
      if (state === undefined) delete session.turnState; else session.turnState = state;
      if (reason !== undefined) session.turnReason = reason;
      if (detail !== undefined && state === 'interrupted') session.turnNote = detail;
      if (state === 'running') delete session.versionTransition;
    });
  }
  activate(id) {
    const session = this.session(id);
    if (session.state === 'archived') throw Error('Restore this session before opening it.');
    if (this.project(session.projectId).archived) throw Error('Restore this project before opening its sessions.');
    if (session.state === 'open' && this.data.activeId === id) return session;
    return this.commit(() => { const opened = this.session(id); opened.state = 'open'; this.recordVersion(opened); this.data.activeId = id; return opened; });
  }
  // An archived project leaves the sidebar with all its sessions; each session
  // keeps its own state, so restoring the project brings back exactly what was
  // there. Open sessions close: the caller stops their runtimes first.
  setProjectArchived(id, archived) {
    if (Boolean(this.project(id).archived) === archived) return this.project(id);
    return this.commit(() => {
      const project = this.project(id);
      if (archived) project.archived = true; else delete project.archived;
      if (archived) for (const session of this.data.sessions) {
        if (session.projectId !== id) continue;
        if (session.state === 'open') session.state = 'closed';
        if (this.data.activeId === session.id) this.data.activeId = null;
      }
      return project;
    });
  }
  transcriptDirectory(id, create = true) {
    this.session(id);
    const directory = path.join(this.directory, 'transcripts', id);
    // Paths are derived from validated IDs, never from renderer-supplied paths.
    for (const part of [this.directory, path.join(this.directory, 'transcripts'), directory]) {
      if (fs.existsSync(part) && (fs.lstatSync(part).isSymbolicLink() || !fs.lstatSync(part).isDirectory())) throw Error('Unsafe transcript directory.');
    }
    if (create) fs.mkdirSync(directory, { recursive: true, mode: 0o700 });
    return directory;
  }
  delete(id) {
    const directory = this.transcriptDirectory(id, false);
    const pending = fs.existsSync(directory) ? path.join(path.dirname(directory), `.deleting-${id}-${randomUUID()}`) : null;
    // Rename first so a failed index save can restore the entire transcript.
    // Startup finishes or rolls back this same operation after a process crash.
    if (pending) fs.renameSync(directory, pending);
    try {
      this.commit(() => {
        this.data.sessions = this.data.sessions.filter(s => s.id !== id);
        if (this.data.activeId === id) this.data.activeId = null;
      });
    } catch (error) {
      if (pending) {
        try { fs.renameSync(pending, directory); }
        catch (cause) { throw new AggregateError([error, cause], `Session was retained. Its transcript will be restored when YunusPi restarts: ${pending}`); }
      }
      throw error;
    }
    if (pending) {
      try { fs.rmSync(pending, { recursive: true, force: true }); }
      catch (cause) { throw Error('Session removed, but transcript cleanup failed. Restart YunusPi to retry cleanup.', { cause }); }
    }
  }

  recoverDeletions() {
    const transcripts = path.join(this.directory, 'transcripts');
    if (!fs.existsSync(transcripts)) return;
    if (fs.lstatSync(transcripts).isSymbolicLink() || !fs.lstatSync(transcripts).isDirectory()) throw Error('Unsafe transcript directory.');
    for (const name of fs.readdirSync(transcripts)) {
      const match = DELETING.exec(name);
      if (!match) continue;
      if (!fs.existsSync(this.file)) throw Error('The workspace index is missing. Pending transcripts were retained.');
      const pending = path.join(transcripts, name);
      if (fs.lstatSync(pending).isSymbolicLink() || !fs.lstatSync(pending).isDirectory()) throw Error('Unsafe pending transcript directory.');
      if (this.data.sessions.some(s => s.id === match[1])) {
        const directory = this.transcriptDirectory(match[1], false);
        if (fs.existsSync(directory)) throw Error('Conflicting transcript recovery folders. Both histories were retained.');
        fs.renameSync(pending, directory);
      } else fs.rmSync(pending, { recursive: true, force: true });
    }
  }
}

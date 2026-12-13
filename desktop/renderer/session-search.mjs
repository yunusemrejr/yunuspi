// Rebuild on a workspace snapshot, never on a keystroke. Keep references to
// sessions so edits to drafts don't require copying or indexing their contents.
const fold = value => value.normalize('NFKC').toLocaleLowerCase().replace(/\s+/g, ' ').trim();
export function indexWorkspace({ projects, sessions, runtime }) {
  const groups = new Map(projects.map(project => [project.id, { project, name: fold(project.name), rows: [] }]));
  const byId = new Map(), workers = new Map(runtime.map(worker => [worker.id, worker]));
  let archiveCount = projects.filter(project => project.archived).length;
  const recent = [];
  for (const session of sessions) {
    byId.set(session.id, session);
    const group = groups.get(session.projectId);
    if (!group) continue;
    group.rows.push({ session, title: fold(session.title) });
    if (group.project.archived) continue;
    if (session.state === 'archived') { archiveCount++; continue; }
    // The welcome view needs three sessions after excluding the active one.
    const position = recent.findIndex(item => item.updatedAt < session.updatedAt);
    if (position >= 0) recent.splice(position, 0, session);
    else if (recent.length < 4) recent.push(session);
    if (recent.length > 4) recent.pop();
  }
  for (const { rows } of groups.values()) rows.sort((a, b) => b.session.updatedAt - a.session.updatedAt);
  return { groups, byId, workers, archiveCount, recent };
}

export function sidebarGroups(index, query, archived, mark) {
  // Filter keywords are ASCII even where I lowercases to a dotless ı.
  const tokens = fold(query.replace(/(^|\s)(is|id|project):/gi, text => text.toLowerCase())).match(/(?:[^\s"]*"[^"]*"|[^\s]+)/g) ?? [];
  const checks = tokens.map(token => {
    const word = token.replaceAll('"', '');
    if (word.startsWith('project:') && word.length > 8) return name => name.includes(word.slice(8));
    if (word.startsWith('id:') && word.length > 3) return (_, row) => row.session.id.toLowerCase().startsWith(word.slice(3));
    if (word === 'is:working') return (_, row) => index.workers.get(row.session.id)?.busy;
    if (word === 'is:attention') return (_, row) => mark(row.session) === 'attention';
    if (word === 'is:finished') return (_, row) => mark(row.session) === 'unseen';
    if (word === 'is:closed' || word === 'is:open') return (_, row) => row.session.state === word.slice(3);
    return (name, row) => row.title.includes(word) || name.includes(word);
  });
  const matches = [];
  for (const { project, name, rows } of index.groups.values()) {
    if (!archived && project.archived) continue;
    const sessions = [];
    for (const row of rows) {
      if (!project.archived && archived !== (row.session.state === 'archived')) continue;
      if (checks.every(check => check(name, row))) sessions.push(row.session);
    }
    // Empty projects still have a New session or Restore action.
    if (sessions.length || (!tokens.length && (!archived || project.archived))) matches.push({ project, sessions });
  }
  return matches;
}

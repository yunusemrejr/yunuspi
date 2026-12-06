// What the Refresh catalogs button says once the providers have been asked again.

const NAMES_SHOWN = 3;
const plural = (count, one, many) => `${count} ${count === 1 ? one : many}`;
const some = (names, shown = NAMES_SHOWN) => names.length > shown ? `${names.slice(0, shown).join(', ')} and ${names.length - shown} more` : names.join(', ');

/**
 * `added` are the models the picker did not list before (null when there was no earlier list to
 * compare), `errors` the providers whose refresh failed. A model several providers serve counts once.
 * Returns { text, tone } where tone is 'warn' when part of the pass did not complete.
 */
export function refreshSummary({ total = 0, added = null, errors = [], aborted = false } = {}) {
  const parts = [];
  if (Array.isArray(added)) {
    const fresh = new Map();
    for (const model of added) if (!fresh.has(model.id)) fresh.set(model.id, model.name || model.id);
    parts.push(fresh.size ? `${plural(fresh.size, 'new model', 'new models')}: ${some([...fresh.values()])}.` : `No new models (${total} listed).`);
  } else parts.push(`${plural(total, 'model', 'models')} listed.`);
  const failed = [...new Set(errors.map(error => error.provider))].sort();
  if (failed.length) parts.push(failed.length > NAMES_SHOWN ? `${failed.length} providers could not be reached.` : `Could not reach ${some(failed)}.`);
  if (aborted) parts.push('Stopped after 90 seconds; the lists that arrived are kept.');
  return { text: parts.join(' '), tone: failed.length || aborted ? 'warn' : 'ok' };
}

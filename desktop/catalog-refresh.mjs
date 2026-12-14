// "Refresh catalogs", main-process side. One session worker asks every provider for its model
// list again; the other live workers then re-read what it saved, so a model chosen in any open
// session is known to the runtime that has to switch to it. Free of Electron for node --test.

const FETCH_TIMEOUT_MS = 120_000;
const REREAD_TIMEOUT_MS = 30_000;
const LIST_TIMEOUT_MS = 30_000;

/**
 * `workers` are the session workers (dead ones are skipped); `withTemporaryWorker(run)` starts a
 * short-lived worker for `run` when none is resident. Resolves { total, errors, aborted, models } of
 * the pass that went to the providers; `models` is that same worker's list afterwards, so the list
 * shown matches what was fetched even when the worker was a temporary one. A worker that only
 * re-reads never makes the pass fail.
 */
export async function refreshWorkerCatalogs({ workers, withTemporaryWorker }) {
  const live = [...workers].filter(worker => !worker.dead);
  const lead = live.find(worker => !worker.busy) ?? live[0];
  const fetchAndList = async worker => ({
    ...(await worker.request('refresh_models', {}, FETCH_TIMEOUT_MS)),
    models: (await worker.request('get_available_models', {}, LIST_TIMEOUT_MS)).models,
  });
  const pass = lead ? await fetchAndList(lead) : await withTemporaryWorker(fetchAndList);
  await Promise.allSettled(live.filter(worker => worker !== lead).map(worker => worker.request('refresh_models', { cachedOnly: true }, REREAD_TIMEOUT_MS)));
  return { total: pass.total, errors: Array.isArray(pass.errors) ? pass.errors : [], aborted: pass.aborted === true, models: pass.models };
}

// A login can change while several Rust sessions hold the previous catalog.
// Discover once per transition, then reread the saved list in each worker on use.
export function accountCatalogGuard(signature, discover) {
  let current;
  return async worker => {
    const key = signature();
    if (worker.accountSignature === key) return;
    if (current?.key !== key) {
      const pending = { key, ready: discover() };
      current = pending;
      pending.ready.catch(() => { if (current === pending) current = undefined; });
    }
    const pass = current;
    await pass.ready;
    await worker.request('refresh_models', { cachedOnly: true });
    if (signature() !== key || pass !== current) throw Error('Login changed while listing models. Reopen the picker.');
    worker.accountSignature = key;
  };
}

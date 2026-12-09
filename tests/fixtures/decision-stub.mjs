// A decision client with scripted answers for tests of the "evidence-declined" question. It records every question
// asked, so a test can count them, and puts the environment back when the test ends.
const KEYS = ['PI_JEV', 'OPENROUTER_API_KEY', 'PI_SUBAGENT_CHILD', 'PI_DECISIONS_SENSITIVE'];
const jsonOk = (body) => ({ ok: true, status: 200, json: async () => body, text: async () => JSON.stringify(body) });

/** `answer(question)` returns the probabilities of the stances, or an HTTP status number for a failing transport.
 * `enabled: false` leaves the decision model switched off, as it is without a key. */
export function stubDecisions(t, jev, answer, { enabled = true } = {}) {
  const saved = Object.fromEntries(KEYS.map((key) => [key, process.env[key]]));
  process.env.PI_JEV = enabled ? 'on' : 'off';
  process.env.OPENROUTER_API_KEY = ['sk', 'or', 'test'].join('-');
  delete process.env.PI_SUBAGENT_CHILD;
  delete process.env.PI_DECISIONS_SENSITIVE;
  const asked = [];
  jev.resetJevClient();
  jev.configureJevClient({
    fetchImpl: async (url, options) => {
      if (String(url).includes('/api/v1/models')) return jsonOk({ data: [] });
      const body = JSON.parse(options.body);
      asked.push(body);
      const probabilities = answer(body);
      if (typeof probabilities === 'number') return { ok: false, status: probabilities, json: async () => ({}), text: async () => '' };
      const choice = Object.entries(probabilities).sort((a, b) => b[1] - a[1])[0][0];
      return jsonOk({ answers: { stance: { type: 'choice', choice, probabilities } }, usage: { input_tokens: 100 } });
    },
    now: () => Date.now(),
    openMs: 50,
    requestTimeoutMs: 5_000,
  });
  t.after(() => {
    for (const key of KEYS) { if (saved[key] === undefined) delete process.env[key]; else process.env[key] = saved[key]; }
    jev.resetJevClient();
  });
  return asked;
}

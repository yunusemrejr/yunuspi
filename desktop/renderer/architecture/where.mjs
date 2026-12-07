// "Where it runs": the processes, a rat carrying one round trip between them, and the two installs.
import { el, svg, ease, reducedMotion } from './dom.mjs';

const NODES = {
  launcher: { x: 100, y: 52, label: 'Launcher' },
  terminal: { x: 378, y: 52, label: 'Command-line run', note: 'same core, no window' },
  renderer: { x: 100, y: 200, label: 'Window page', note: 'sandboxed, no Node' },
  main: { x: 378, y: 200, label: 'Main process', note: 'sessions and storage' },
  historyReader: { x: 378, y: 350, label: 'History reader' },
  sessionWorker: { x: 642, y: 200, label: 'Session worker', note: 'Rust core per session', stacked: true },
  extensionHost: { x: 642, y: 52, label: 'Extension host', note: 'Node, one per core' },
  providers: { x: 900, y: 62, label: 'Model providers', kind: 'model' },
  tools: { x: 900, y: 200, label: 'Files and shell' },
  subagent: { x: 900, y: 342, label: 'Subagent process' },
};
const WIDTH = 176;
const HEIGHT = 64;

const LINKS = {
  shell: { d: 'M188 52H290', label: ['-p, --mode rpc', 239, 42] },
  start: { d: 'M150 84C190 134 300 120 344 168', label: ['yunuspi', 262, 108] },
  ask: { d: 'M188 188H290', label: ['request', 265, 178] },
  show: { d: 'M290 214H188', label: ['events', 265, 236] },
  send: { d: 'M466 188H554', label: ['JSON in', 510, 178] },
  back: { d: 'M554 214H466', label: ['JSON out', 510, 236] },
  history: { d: 'M378 232V318', label: ['worker thread', 438, 282] },
  hooks: { d: 'M610 156V84', label: ['hooks', 578, 124] },
  models: { d: 'M730 52H812', label: ['sign-in', 771, 42], kind: 'model' },
  call: { d: 'M730 172C780 172 815 140 828 94', label: ['API call', 768, 128], kind: 'model' },
  stream: { d: 'M868 94C858 140 810 188 730 188', label: ['stream', 852, 128], kind: 'model' },
  tool: { d: 'M730 214H812', label: ['tool call', 771, 232] },
  child: { d: 'M656 232C676 300 740 342 812 342', label: ['child process', 704, 330] },
};

// One request and its answer, leg by leg.
const TRIP = [
  ['ask', 'The page sends your prompt through the preload bridge.'],
  ['send', 'The main process writes it to the session worker as one line of JSON.'],
  ['hooks', 'The core asks its extension host to run input hooks and build the system prompt.'],
  ['call', 'The core calls the model provider.'],
  ['stream', 'The reply streams back, with any tool calls in it.'],
  ['tool', 'Built-in tools run in the core and extension tools in the extension host, under their limits.'],
  ['back', 'Events return to the main process, line by line.'],
  ['show', 'The page draws them into the conversation.'],
];
const LEG_MS = 1900;

export function createWhere(data) {
  const info = new Map(data.platforms.processes.nodes.map(node => [node.id, node]));
  const picture = svg('svg', { class: 'arch-processes', viewBox: '0 0 1000 396', role: 'img', 'aria-label': 'The window page talks to the main process through a preload bridge. The main process talks to one worker per session. Each worker is a Rust core with its own extension host; it calls model providers, runs tools and starts subagents.' });
  const paths = {};
  for (const [id, link] of Object.entries(LINKS)) {
    paths[id] = svg('path', { class: 'arch-flow', d: link.d });
    picture.append(svg('g', { class: `arch-edge kind-${link.kind || 'process'}`, 'data-link': id },
      svg('path', { class: 'arch-track', d: link.d }), paths[id],
      svg('text', { class: 'arch-edge-name', x: link.label[1], y: link.label[2], text: link.label[0] })));
  }
  picture.append(svg('g', { class: 'arch-preload' },
    svg('rect', { x: 226, y: 160, width: 16, height: 82, rx: 8 }),
    svg('text', { x: 234, y: 262, text: 'preload' })));
  for (const [id, node] of Object.entries(NODES)) {
    const left = node.x - WIDTH / 2;
    const top = node.y - HEIGHT / 2;
    const rect = offset => svg('rect', { class: offset ? 'arch-behind' : null, x: left + offset, y: top - offset, width: WIDTH, height: HEIGHT, rx: 12 });
    picture.append(svg('g', { class: `arch-box kind-${node.kind || 'process'}` },
      node.stacked && rect(12), node.stacked && rect(6), rect(0),
      svg('title', { text: info.get(id)?.detail || node.label }),
      svg('text', { x: node.x, y: node.note ? node.y - 3 : node.y + 6, text: node.label }),
      node.note && svg('text', { class: 'arch-note', x: node.x, y: node.y + 18, text: node.note })));
  }
  const rat = svg('image', { class: 'arch-rat', href: 'assets/rat-small.svg', width: 42, height: 37, x: 167, y: 150, 'aria-hidden': 'true' });
  picture.append(rat);

  const caption = el('p', { class: 'arch-caption', text: TRIP[0][1] });
  let leg = 0;
  let started = 0;
  let frame = 0;
  let paused = false;
  const tick = now => {
    if (!started) started = now;
    const t = (now - started) / LEG_MS;
    if (t >= 1) {
      leg = (leg + 1) % TRIP.length;
      started = now;
      caption.textContent = TRIP[leg][1];
    }
    const path = paths[TRIP[leg][0]];
    // Travel for most of the leg, then rest so the caption can be read.
    const point = path.getPointAtLength(path.getTotalLength() * ease(Math.min(1, ((now - started) / LEG_MS) / .65)));
    rat.setAttribute('x', point.x - 21);
    rat.setAttribute('y', point.y - 36);
    for (const group of picture.querySelectorAll('[data-link]')) group.classList.toggle('is-on', group.dataset.link === TRIP[leg][0]);
    frame = requestAnimationFrame(tick);
  };

  const platformList = el('ul');
  const platformName = el('h4');
  const buttons = ['linux', 'windows'].map(id => el('button', {
    type: 'button', 'data-platform': id, text: id === 'linux' ? 'Linux' : 'Windows', onclick: () => setPlatform(id),
  }));
  const facts = items => items.map(item => el('li', { text: item.text, title: item.files.join('\n') }));
  function setPlatform(id) {
    for (const button of buttons) button.setAttribute('aria-pressed', String(button.dataset.platform === id));
    platformName.textContent = id === 'linux' ? 'On Linux' : 'On Windows';
    platformList.replaceChildren(...facts(data.platforms.install[id]));
  }

  const run = () => { if (!frame && !paused && !reducedMotion()) { started = 0; frame = requestAnimationFrame(tick); } };
  const halt = () => { cancelAnimationFrame(frame); frame = 0; };
  const pause = el('button', {
    type: 'button', class: 'arch-pause', text: 'Pause',
    onclick: () => { paused = !paused; pause.textContent = paused ? 'Play' : 'Pause'; if (paused) halt(); else run(); },
  });
  // Without motion the whole round trip is written out instead of played.
  const story = reducedMotion()
    ? el('ol', { class: 'arch-trip' }, TRIP.map(([, text]) => el('li', { text })))
    : el('div', { class: 'arch-telling' }, caption, pause);

  const element = el('div', { class: 'arch-where' },
    el('section', { class: 'arch-run' }, picture, story),
    el('section', { class: 'arch-install' },
      el('header', {}, el('h3', { text: 'Installed' }), el('div', { class: 'arch-switch', role: 'group', 'aria-label': 'Operating system' }, buttons)),
      el('div', { class: 'arch-columns' },
        el('div', {}, platformName, platformList),
        el('div', {}, el('h4', { text: 'On both' }), el('ul', {}, facts(data.platforms.install.shared))))));
  setPlatform(navigator.userAgent.includes('Windows') ? 'windows' : 'linux');

  return {
    element,
    start: run,
    stop: halt,
  };
}

// "Layers": two front ends over one core, and what each package under them does.
import { el, svg } from './dom.mjs';

const FRONT = ['terminal', 'desktop'];

// Two dashed lines between layers: the ask going down, events coming back up.
const link = kind => svg('svg', { class: 'arch-link-down', viewBox: '0 0 40 34', 'aria-hidden': 'true' },
  svg('g', { class: `arch-edge kind-${kind}` }, svg('path', { class: 'arch-flow', d: 'M13 1V33' })),
  svg('g', { class: 'arch-edge' }, svg('path', { class: 'arch-flow', d: 'M27 33V1' })));

export function createLayers(data, { onPick }) {
  const info = Object.fromEntries(data.layers.map(layer => [layer.id, layer]));
  const buttons = [];
  const layer = (id, extra) => {
    const item = info[id];
    const button = el('button', { type: 'button', class: `arch-layer is-${id}`, 'data-layer': id, onclick: () => onPick(id) },
      el('span', { class: 'arch-layer-name', text: item.label }),
      item.package && el('span', { class: 'arch-layer-package', text: item.package }),
      extra);
    buttons.push(button);
    return button;
  };
  const plugs = el('span', { class: 'arch-plugs' }, info.host.plugs.map(text => el('span', { text })));
  const element = el('div', { class: 'arch-layers' },
    el('div', { class: 'arch-stack' },
      el('div', { class: 'arch-fronts' }, FRONT.map(id => el('div', {}, layer(id), link('ask')))),
      layer('core'),
      link('ask'),
      layer('host', plugs),
      link('ask'),
      layer('ai'),
      link('model'),
      layer('providers'),
      layer('foundations')));
  return {
    element,
    show(selected) {
      for (const button of buttons) button.setAttribute('aria-pressed', String(button.dataset.layer === selected));
    },
  };
}

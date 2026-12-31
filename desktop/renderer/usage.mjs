export function costText(stats) {
  if (!stats?.costLabel) return '';
  if (stats.accountingIncomplete) return 'cost unknown';
  const rawLabel = String(stats.costLabel);
  const label = /^\$~?-/.test(rawLabel) || Number(stats.cost) < 0 || Number(stats.cost?.total) < 0 || Number(stats.totalCost) < 0 ? '$0.00' : rawLabel;
  if (label.startsWith('sub')) return `subscription${label.includes('+?') ? ', some cost unknown' : ''}`;
  if (label === '$?') return 'cost unknown';
  const figure = label.replace(/^\$(~?)(\d+)\.(\d+)/, (_, tilde, whole, decimals) => `${tilde}$${decimals.length > 4 && Number(`${whole}.${decimals}`) >= 0.0001 ? Number(`${whole}.${decimals}`).toFixed(4) : `${whole}.${decimals}`}`);
  return `${figure.replace(' (sub)', ' incl. subscription').replace('+?', ' + unknown')} total`;
}

export function formatCostAmount(cost) {
  return `$${cost < 0.000001 ? cost.toExponential(3) : cost < 1 ? cost.toFixed(6) : cost.toFixed(3)}`;
}

export function costRouteLines(stats) {
  if (!Array.isArray(stats?.costRoutes)) return [];
  return stats.costRoutes.filter(row => typeof row?.route === 'string' && row.route && Number.isFinite(row.cost) && row.cost > 0)
    .map(({ route, cost }) => `${route}: ${formatCostAmount(cost)}`);
}

export function activityLines(stats) {
  const activity = stats?.activity;
  if (!activity) return [];
  const lines = [];
  if (Number.isSafeInteger(activity.auxiliaryRequests)) lines.push(`Recorded auxiliary provider requests: ${activity.auxiliaryRequests}`);
  if (Number.isSafeInteger(activity.decisionResponses)) lines.push(`Recorded decision responses: ${activity.decisionResponses}${activity.cachedDecisionResponses ? ` (${activity.cachedDecisionResponses} cached)` : ''}`);
  if (Number.isSafeInteger(activity.decisionRequests)) lines.push(`Recorded decision attempts: ${activity.decisionRequests}`);
  return lines;
}

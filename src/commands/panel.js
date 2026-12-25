'use strict';

/**
 * /panel — Pterodactyl panel status + nodes summary.
 * Aliases: +status, +health. Admin only.
 */

const { panel, errorPanel, truncate } = require('../components/ui');
const { assertAdmin } = require('../utils/permissions');

/** MiB value from the panel -> human readable (0 / missing = unlimited). */
function formatMiB(mib) {
  const value = Number(mib);
  if (!Number.isFinite(value) || value <= 0) return 'Unlimited';
  if (value >= 1024) return `${(value / 1024).toFixed(value % 1024 === 0 ? 0 : 1)} GiB`;
  return `${value} MiB`;
}

function count(value) {
  return typeof value === 'number' ? String(value) : 'Unknown';
}

module.exports = {
  name: 'panel',
  aliases: ['status', 'health'],
  description: 'Show Pterodactyl panel status and nodes summary',
  options: [],

  async execute(ctx) {
    if (!await assertAdmin(ctx)) return;
    try {
      await ctx.defer();

      const [status, nodesRes] = await Promise.all([
        ctx.ptero.getPanelStatus(),
        ctx.ptero.listNodes(1, 50).catch(() => null),
      ]);

      const nodes = nodesRes && Array.isArray(nodesRes.data) ? nodesRes.data : [];
      const nodeLines = nodes.map((node) => {
        const a = (node && node.attributes) || {};
        const allocated = a.allocated_resources || {};
        const maintenance = a.maintenance_mode ? ' · maintenance' : '';
        return (
          `**#${a.id} ${truncate(a.name || 'Unnamed node', 60)}**${maintenance}\n` +
          `-# ${truncate(a.fqdn || 'unknown host', 80)} · ` +
          `RAM ${formatMiB(allocated.memory)} / ${formatMiB(a.memory)} allocated · ` +
          `Disk ${formatMiB(allocated.disk)} / ${formatMiB(a.disk)} allocated`
        );
      });

      const panelUrl = status.panelUrl || (ctx.config && ctx.config.panelUrl) || 'Not configured';

      await ctx.reply(panel({
        title: 'Panel Status',
        body: status.ok
          ? 'Panel API is reachable.'
          : 'Panel API could not be reached — counts below may be unavailable. Check the panel URL and API keys.',
        fields: [
          { name: 'Panel URL', value: truncate(panelUrl, 200) },
          {
            name: 'Totals',
            value:
              `Servers: **${count(status.serversCount)}** · ` +
              `Users: **${count(status.usersCount)}** · ` +
              `Nodes: **${count(status.nodesCount)}**`,
          },
          {
            name: `Nodes (${nodes.length})`,
            value: nodeLines.length > 0 ? truncate(nodeLines.join('\n'), 3000) : 'No nodes found.',
          },
        ],
        buttons: [
          { id: 'act:panel', label: 'Refresh', style: 'primary' },
          { id: 'act:nodes:1', label: 'Nodes', style: 'secondary' },
          { id: 'act:servers:1', label: 'Servers', style: 'secondary' },
        ],
        footer: 'Pterodactyl Panel Manager · admin only',
      }));
    } catch (err) {
      await ctx.reply(errorPanel(truncate(`Failed to load panel status: ${err.message}`, 500)));
    }
  },
};

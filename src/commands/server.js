'use strict';

/**
 * /server <id> [action] [command] — manage one server by application ID.
 * Aliases: +info, +srv. Admin only.
 *
 * action: info (default) | start | stop | restart | kill | console | resources
 * Power actions ask for confirmation first (do:power:<appId>:<signal>);
 * the info panel buttons use act:power:<appId>:<signal> so the component
 * handler shows the same confirmation.
 */

const { panel, errorPanel, successPanel, confirmPanel, truncate, codeBlock } = require('../components/ui');
const { assertAdmin } = require('../utils/permissions');
const { fetchConsoleLines } = require('../ptero/console');

const POWER_SIGNALS = ['start', 'stop', 'restart', 'kill'];
const ACTIONS = ['info', ...POWER_SIGNALS, 'console', 'resources'];

/** Bytes -> human readable. */
function formatBytes(bytes) {
  const value = Number(bytes);
  if (!Number.isFinite(value) || value < 0) return 'Unknown';
  if (value === 0) return '0 B';
  const units = ['B', 'KiB', 'MiB', 'GiB', 'TiB'];
  const i = Math.min(Math.floor(Math.log(value) / Math.log(1024)), units.length - 1);
  const amount = value / 1024 ** i;
  const shown = amount >= 100 || i === 0 || Number.isInteger(amount)
    ? Math.round(amount)
    : amount.toFixed(1);
  return `${shown} ${units[i]}`;
}

/** Panel limit in MiB (0 = unlimited) -> human readable. */
function formatMiBLimit(mib) {
  const value = Number(mib);
  if (!Number.isFinite(value) || value <= 0) return 'Unlimited';
  return formatBytes(value * 1024 * 1024);
}

/** Uptime in milliseconds -> "2d 3h 4m" style. */
function formatUptime(ms) {
  const totalSeconds = Math.floor(Number(ms) / 1000);
  if (!Number.isFinite(totalSeconds) || totalSeconds < 0) return 'Unknown';
  const days = Math.floor(totalSeconds / 86400);
  const hours = Math.floor((totalSeconds % 86400) / 3600);
  const minutes = Math.floor((totalSeconds % 3600) / 60);
  const seconds = totalSeconds % 60;
  const parts = [];
  if (days) parts.push(`${days}d`);
  if (hours) parts.push(`${hours}h`);
  if (minutes) parts.push(`${minutes}m`);
  if (!parts.length || (!days && !hours)) parts.push(`${seconds}s`);
  return parts.join(' ');
}

function capitalize(word) {
  return word.charAt(0).toUpperCase() + word.slice(1);
}

/** Short resources summary lines from a getResources() response. */
function resourceLines(res) {
  const a = (res && res.attributes) || {};
  const r = a.resources || {};
  return [
    `State: **${truncate(a.current_state || 'unknown', 40)}** · Uptime: ${formatUptime(r.uptime)}`,
    `Memory: ${formatBytes(r.memory_bytes)} · CPU: ${Number.isFinite(Number(r.cpu_absolute)) ? `${Number(r.cpu_absolute).toFixed(1)}%` : 'Unknown'}`,
    `Disk: ${formatBytes(r.disk_bytes)} · Network: ↓ ${formatBytes(r.network_rx_bytes)} / ↑ ${formatBytes(r.network_tx_bytes)}`,
  ];
}

async function showInfo(ctx, appId, attributes) {
  const a = attributes;
  const rel = a.relationships || {};
  const owner = (rel.user && rel.user.attributes) || {};
  const node = (rel.node && rel.node.attributes) || {};
  const allocations = rel.allocations && Array.isArray(rel.allocations.data)
    ? rel.allocations.data.map((entry) => entry.attributes || {})
    : [];
  const primary = allocations.find((alloc) => alloc.is_default) || allocations[0];
  const limits = a.limits || {};
  const featureLimits = a.feature_limits || {};

  let resourcesValue;
  try {
    const resources = await ctx.ptero.getResources(a.identifier);
    resourcesValue = resourceLines(resources).join('\n');
  } catch {
    resourcesValue = 'State: **unknown** (resources unavailable)';
  }

  const status = a.suspended ? 'Suspended' : (a.status || 'Active');

  await ctx.reply(panel({
    title: truncate(`Server #${a.id} — ${a.name || 'Unnamed server'}`, 120),
    body: a.description ? truncate(a.description, 500) : undefined,
    fields: [
      {
        name: 'Server',
        value:
          `ID: **${a.id}** · Identifier: \`${truncate(a.identifier || 'unknown', 40)}\`\n` +
          `Status: **${truncate(status, 40)}**${a.suspended ? ' (suspended)' : ''}`,
      },
      {
        name: 'Owner / Node',
        value:
          `Owner: ${truncate(owner.username || 'Unknown', 60)}` +
          `${owner.email ? ` (${truncate(owner.email, 80)})` : ''}\n` +
          `Node: ${truncate(node.name || 'Unknown', 60)}`,
      },
      {
        name: 'Address',
        value: primary
          ? `\`${truncate(primary.ip || '?', 60)}:${primary.port}\`` +
            (allocations.length > 1 ? ` (+${allocations.length - 1} more allocation${allocations.length > 2 ? 's' : ''})` : '')
          : 'No allocation assigned',
      },
      {
        name: 'Limits',
        value:
          `Memory: ${formatMiBLimit(limits.memory)} · Disk: ${formatMiBLimit(limits.disk)} · ` +
          `CPU: ${Number(limits.cpu) > 0 ? `${limits.cpu}%` : 'Unlimited'} · Swap: ${formatMiBLimit(limits.swap)}`,
      },
      {
        name: 'Feature limits',
        value:
          `Databases: ${featureLimits.databases ?? '—'} · ` +
          `Backups: ${featureLimits.backups ?? '—'} · ` +
          `Allocations: ${featureLimits.allocations ?? '—'}`,
      },
      { name: 'Resources', value: resourcesValue },
    ],
    buttons: [
      { id: `act:power:${appId}:start`, label: 'Start', style: 'success' },
      { id: `act:power:${appId}:stop`, label: 'Stop', style: 'danger' },
      { id: `act:power:${appId}:restart`, label: 'Restart', style: 'primary' },
      { id: `act:power:${appId}:kill`, label: 'Kill', style: 'danger' },
      { id: `act:resources:${appId}`, label: 'Resources', style: 'secondary' },
      { id: `act:console:${appId}`, label: 'Console', style: 'secondary' },
      { id: `act:backups:${appId}`, label: 'Backups', style: 'secondary' },
      { id: `act:databases:${appId}`, label: 'Databases', style: 'secondary' },
      a.suspended
        ? { id: `act:unsuspend:${appId}`, label: 'Unsuspend', style: 'success' }
        : { id: `act:suspend:${appId}`, label: 'Suspend', style: 'danger' },
      { id: `act:delete:${appId}`, label: 'Delete', style: 'danger' },
    ],
    footer: 'Power actions ask for confirmation first',
  }));
}

module.exports = {
  name: 'server',
  aliases: ['info', 'srv'],
  description: 'Manage one server: info, power, console and resources',
  options: [
    { name: 'id', type: 'integer', description: 'Server application ID (see /servers)', required: true },
    { name: 'action', type: 'string', description: 'info | start | stop | restart | kill | console | resources', required: false },
    { name: 'command', type: 'string', description: 'Console command to send (with action: console)', required: false },
  ],

  async execute(ctx) {
    if (!await assertAdmin(ctx)) return;
    try {
      const appId = ctx.options.getInteger('id');
      if (!Number.isInteger(appId) || appId <= 0) {
        await ctx.reply(errorPanel('Give a valid server application ID, e.g. `/server id:5` or `+server 5`. Use `/servers` to find IDs.'));
        return;
      }

      const action = String(ctx.options.getString('action') || 'info').trim().toLowerCase();
      if (!ACTIONS.includes(action)) {
        await ctx.reply(errorPanel(
          `Unknown action \`${truncate(action, 40)}\`. Use one of: ${ACTIONS.map((a) => `\`${a}\``).join(', ')}.`,
        ));
        return;
      }

      await ctx.defer();
      const serverRes = await ctx.ptero.getServer(appId);
      const a = (serverRes && serverRes.attributes) || {};
      if (!a.identifier) {
        await ctx.reply(errorPanel(`Server #${appId} was not found on this panel.`));
        return;
      }
      const serverName = truncate(a.name || 'Unnamed server', 80);

      if (POWER_SIGNALS.includes(action)) {
        await ctx.reply(confirmPanel({
          title: `${capitalize(action)} server?`,
          body:
            `Send the **${action}** power signal to **#${appId} ${serverName}** ` +
            `(\`${truncate(a.identifier, 40)}\`)?` +
            (action === 'kill' ? '\nKill force-stops the server immediately — unsaved data may be lost.' : ''),
          confirmId: `do:power:${appId}:${action}`,
          cancelId: `act:server:${appId}`,
          confirmLabel: `${capitalize(action)} server`,
          cancelLabel: 'Cancel',
        }));
        return;
      }

      if (action === 'console') {
        const command = ctx.options.getString('command');
        if (command && String(command).trim()) {
          const cmd = String(command).trim();
          await ctx.ptero.sendCommand(a.identifier, cmd);
          await ctx.reply(successPanel(
            `Command sent to **#${appId} ${serverName}**:\n${codeBlock(truncate(cmd, 500))}`,
            'Console command sent',
          ));
          return;
        }

        const lines = await fetchConsoleLines(ctx.ptero, a.identifier);
        await ctx.reply(panel({
          title: truncate(`Console — #${appId} ${serverName}`, 120),
          body: codeBlock(lines.length > 0 ? lines.join('\n') : '(no console output yet)'),
          buttons: [
            { id: `act:console:${appId}`, label: 'Refresh', style: 'primary' },
            { id: `act:server:${appId}`, label: 'Back to server', style: 'secondary' },
          ],
          footer: `Last ${lines.length} line${lines.length === 1 ? '' : 's'}`,
        }));
        return;
      }

      if (action === 'resources') {
        const resources = await ctx.ptero.getResources(a.identifier);
        await ctx.reply(panel({
          title: truncate(`Resources — #${appId} ${serverName}`, 120),
          body: resourceLines(resources).join('\n'),
          buttons: [
            { id: `act:resources:${appId}`, label: 'Refresh', style: 'primary' },
            { id: `act:server:${appId}`, label: 'Back to server', style: 'secondary' },
          ],
        }));
        return;
      }

      // Default: info
      await showInfo(ctx, appId, a);
    } catch (err) {
      await ctx.reply(errorPanel(truncate(`Server action failed: ${err.message}`, 500)));
    }
  },
};

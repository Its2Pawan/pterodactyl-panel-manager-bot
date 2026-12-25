'use strict';

/**
 * Button / select / modal interactions (admin-only).
 *
 * Custom ID map:
 *   act:panel                         refresh panel status
 *   act:nodes:<page>                  node list (paginated)
 *   act:servers:<page>                server list (paginated)
 *   act:server:<appId>                server info + actions
 *   act:resources:<appId>             live resource usage
 *   act:console:<appId>               recent console output
 *   act:power:<appId>:<signal>        → confirm → do:power:<appId>:<signal>
 *   act:delete:<appId>                → confirm → do:delete:<appId>
 *   act:suspend:<appId>               → confirm → do:suspend:<appId>
 *   act:unsuspend:<appId>             → confirm → do:unsuspend:<appId>
 *   act:backups:<appId>               backups of a server
 *   act:databases:<appId>             databases of a server
 *   act:createbackup:<identifier>     create a backup now
 *   act:createdb:<identifier>         create a database now
 *   act:downloadbackup:<id>:<uuid>    signed download link
 *   sel:server / sel:node / sel:user / sel:nest
 *   sel:backup:<identifier>           backup actions
 *   do:restorebackup:<id>:<uuid>      restore (button press = confirmation)
 *   do:deletebackup:<id>:<uuid>       delete (button press = confirmation)
 *   wiz:node → wiz:allocation → wiz:nest → wiz:egg → wiz:user → wiz:modal
 *
 * Credit: Its2Pawan
 */

const {
  ActionRowBuilder,
  MessageFlags,
  ModalBuilder,
  TextInputBuilder,
  TextInputStyle,
} = require('discord.js');

const {
  panel,
  errorPanel,
  confirmPanel,
  truncate,
  codeBlock,
} = require('../components/ui');
const { assertAdmin } = require('../utils/permissions');
const { wizardSessions } = require('../utils/state');
const { fetchConsoleLines } = require('../ptero/console');

const POWER_SIGNALS = ['start', 'restart', 'stop', 'kill'];
const WIZARD_TTL_MS = 15 * 60 * 1000;

// ------------------------------------------------------------------ helpers

function attrs(obj) {
  if (!obj || typeof obj !== 'object') return {};
  return obj.attributes && typeof obj.attributes === 'object'
    ? obj.attributes
    : obj;
}

function listOf(res) {
  return res && Array.isArray(res.data) ? res.data : [];
}

function paginationOf(res) {
  return (res && res.meta && res.meta.pagination) || {};
}

function esc(value) {
  return String(value === null || value === undefined ? '' : value).replace(
    /([\\`*_~|>])/g,
    '\\$1',
  );
}

function fmtBytes(bytes) {
  const n = Number(bytes);
  if (!Number.isFinite(n) || n < 0) return '—';
  if (n === 0) return '0 B';
  const units = ['B', 'KB', 'MB', 'GB', 'TB'];
  const i = Math.min(Math.floor(Math.log(n) / Math.log(1024)), units.length - 1);
  return `${(n / 1024 ** i).toFixed(i === 0 ? 0 : 2)} ${units[i]}`;
}

function fmtUptime(ms) {
  const totalSeconds = Math.floor(Number(ms) / 1000);
  if (!Number.isFinite(totalSeconds) || totalSeconds < 0) return '—';
  const days = Math.floor(totalSeconds / 86400);
  const hours = Math.floor((totalSeconds % 86400) / 3600);
  const minutes = Math.floor((totalSeconds % 3600) / 60);
  const seconds = totalSeconds % 60;
  if (days) return `${days}d ${hours}h ${minutes}m`;
  if (hours) return `${hours}h ${minutes}m`;
  if (minutes) return `${minutes}m ${seconds}s`;
  return `${seconds}s`;
}

function fmtDate(value) {
  if (!value) return '—';
  const date = new Date(value);
  return Number.isNaN(date.getTime()) ? String(value) : date.toISOString().slice(0, 10);
}

/** Ephemeral error reply (used for denials / unknown IDs, never update). */
async function replyEphemeral(interaction, payload) {
  return interaction.reply({
    ...payload,
    flags: MessageFlags.IsComponentsV2 | MessageFlags.Ephemeral,
  });
}

/**
 * Permission gate. assertAdmin replies through ctx.reply, so wire that
 * to an ephemeral interaction reply — a component update cannot be
 * ephemeral, and a denial must not overwrite the panel for everyone.
 */
function checkAdmin(interaction, base) {
  return assertAdmin({
    config: base.config,
    user: interaction.user,
    member: interaction.member,
    reply: (payload) => replyEphemeral(interaction, payload),
  });
}

/**
 * Acknowledge a component interaction before slow API work, then edit
 * the original message. Falls back to interaction.update() when the
 * defer/edit pair is unavailable.
 */
async function beginUpdate(interaction) {
  if (
    typeof interaction.deferUpdate === 'function' &&
    typeof interaction.editReply === 'function'
  ) {
    await interaction.deferUpdate();
    return (payload) => interaction.editReply(payload);
  }
  return (payload) => interaction.update(payload);
}

/** Send an error through the already-chosen responder, best effort. */
async function sendError(interaction, respond, err, context) {
  const payload = errorPanel(
    `${context ? `${context}: ` : ''}${(err && err.message) || err}`,
  );
  try {
    if (respond) await respond(payload);
    else if (interaction.deferred || interaction.replied) {
      await interaction.followUp({
        ...payload,
        flags: MessageFlags.IsComponentsV2 | MessageFlags.Ephemeral,
      });
    } else {
      await replyEphemeral(interaction, payload);
    }
  } catch (_) {
    // Interaction expired; nothing more we can do.
  }
}

// ------------------------------------------------------------- panel builders

async function panelStatusPanel(ptero, config) {
  const status = await ptero.getPanelStatus();
  return panel({
    title: 'Pterodactyl Panel',
    body: status.ok
      ? 'Panel is reachable.'
      : 'Panel did not answer any status check — check the panel URL and API keys.',
    fields: [
      { name: 'Panel URL', value: esc(status.panelUrl || config.panelUrl || '—') },
      {
        name: 'Servers',
        value: status.serversCount === null ? '—' : String(status.serversCount),
      },
      {
        name: 'Users',
        value: status.usersCount === null ? '—' : String(status.usersCount),
      },
      {
        name: 'Nodes',
        value: status.nodesCount === null ? '—' : String(status.nodesCount),
      },
    ],
    buttons: [
      { id: 'act:servers:1', label: 'Servers', style: 'primary' },
      { id: 'act:nodes:1', label: 'Nodes', style: 'secondary' },
      { id: 'act:panel', label: 'Refresh', style: 'secondary' },
    ],
  });
}

function nodesPanel(res, page) {
  const nodes = listOf(res).map(attrs);
  const meta = paginationOf(res);
  const totalPages = meta.total_pages || page;
  const lines = nodes.map((node) =>
    [
      `**#${node.id} ${esc(node.name || 'Unnamed node')}**`,
      node.fqdn ? `\`${esc(node.fqdn)}\`` : null,
      node.maintenance_mode ? 'maintenance' : 'online',
      node.memory ? `RAM ${node.memory} MB` : null,
      node.disk ? `Disk ${node.disk} MB` : null,
    ]
      .filter(Boolean)
      .join(' · '),
  );
  const buttons = [];
  if (page > 1) {
    buttons.push({ id: `act:nodes:${page - 1}`, label: 'Previous', style: 'secondary' });
  }
  if (page < totalPages) {
    buttons.push({ id: `act:nodes:${page + 1}`, label: 'Next', style: 'secondary' });
  }
  buttons.push({ id: 'act:panel', label: 'Panel', style: 'secondary' });

  return panel({
    title: `Nodes (page ${page}/${totalPages})`,
    body: lines.length
      ? `${lines.join('\n')}\n\nSelect a node below to view its allocations.`
      : 'No nodes found on this panel.',
    selects: nodes.length
      ? [
          {
            id: 'sel:node',
            placeholder: 'Select a node to view allocations',
            options: nodes.slice(0, 25).map((node) => ({
              label: truncate(`#${node.id} ${node.name || 'Node'}`, 100),
              value: String(node.id),
              description: truncate(node.fqdn || '', 100) || undefined,
            })),
          },
        ]
      : [],
    buttons,
    footer: meta.total !== undefined ? `${meta.total} node(s) total` : undefined,
  });
}

function serversPanel(res, page) {
  const servers = listOf(res).map(attrs);
  const meta = paginationOf(res);
  const totalPages = meta.total_pages || page;
  const lines = servers.map((server) =>
    [
      `**#${server.id} ${esc(server.name || 'Unnamed server')}**`,
      server.identifier ? `\`${esc(server.identifier)}\`` : null,
      server.suspended ? 'suspended' : null,
      server.status ? esc(server.status) : null,
      server.limits
        ? `RAM ${server.limits.memory || 0} MB · Disk ${server.limits.disk || 0} MB · CPU ${server.limits.cpu || 0}%`
        : null,
    ]
      .filter(Boolean)
      .join(' · '),
  );
  const buttons = [];
  if (page > 1) {
    buttons.push({
      id: `act:servers:${page - 1}`,
      label: 'Previous',
      style: 'secondary',
    });
  }
  if (page < totalPages) {
    buttons.push({
      id: `act:servers:${page + 1}`,
      label: 'Next',
      style: 'secondary',
    });
  }
  buttons.push({ id: 'act:panel', label: 'Panel', style: 'secondary' });

  return panel({
    title: `Servers (page ${page}/${totalPages})`,
    body: lines.length
      ? `${lines.join('\n')}\n\nSelect a server below to manage it.`
      : 'No servers found.',
    selects: servers.length
      ? [
          {
            id: 'sel:server',
            placeholder: 'Select a server',
            options: servers.slice(0, 25).map((server) => ({
              label: truncate(`#${server.id} ${server.name || 'Server'}`, 100),
              value: String(server.id),
              description:
                truncate(
                  [server.identifier, server.suspended ? 'suspended' : null]
                    .filter(Boolean)
                    .join(' · '),
                  100,
                ) || undefined,
            })),
          },
        ]
      : [],
    buttons,
    footer:
      meta.total !== undefined ? `${meta.total} server(s) total` : undefined,
  });
}

/** Server summary + action buttons (same shape the server command uses). */
async function serverPanel(ptero, appId) {
  const res = await ptero.getServer(appId);
  const server = attrs(res);
  const rel = server.relationships || {};
  const owner = rel.user ? attrs(rel.user) : null;
  const node = rel.node ? attrs(rel.node) : null;
  const allocations =
    rel.allocations && Array.isArray(rel.allocations.data)
      ? rel.allocations.data.map(attrs)
      : [];
  const primary = allocations[0] || null;
  const limits = server.limits || {};
  const features = server.feature_limits || {};

  let state = server.suspended ? 'suspended' : server.status || 'unknown';
  let usage = null;
  if (server.identifier && !server.suspended) {
    try {
      const resources = attrs(await ptero.getResources(server.identifier));
      if (resources.current_state) state = resources.current_state;
      usage = resources.resources || null;
    } catch (_) {
      // Resources are best-effort; the summary still renders without them.
    }
  }

  const fields = [
    { name: 'Identifier', value: `\`${esc(server.identifier || '—')}\`` },
    { name: 'State', value: esc(state) },
    {
      name: 'Owner',
      value: owner
        ? `${esc(owner.username || '—')} (#${owner.id})`
        : `#${server.user !== undefined ? server.user : '—'}`,
    },
    {
      name: 'Node',
      value: node
        ? `${esc(node.name || '—')} (#${node.id})`
        : `#${server.node !== undefined ? server.node : '—'}`,
    },
    {
      name: 'Address',
      value: primary
        ? `\`${esc(primary.ip_alias || primary.ip || '?')}:${primary.port || '?'}\``
        : '—',
    },
    {
      name: 'Limits',
      value: `RAM ${limits.memory || 0} MB · Disk ${limits.disk || 0} MB · CPU ${limits.cpu || 0}% · Swap ${limits.swap || 0} MB`,
    },
    {
      name: 'Feature limits',
      value: `Databases ${features.databases || 0} · Allocations ${features.allocations || 0} · Backups ${features.backups || 0}`,
    },
  ];
  if (usage) {
    fields.push({
      name: 'Usage now',
      value: `CPU ${Number(usage.cpu_absolute || 0).toFixed(1)}% · RAM ${fmtBytes(usage.memory_bytes)} · Disk ${fmtBytes(usage.disk_bytes)} · Uptime ${fmtUptime(usage.uptime)}`,
    });
  }
  if (server.description) {
    fields.push({ name: 'Description', value: esc(truncate(server.description, 200)) });
  }

  const id = server.id !== undefined ? server.id : appId;
  return panel({
    title: `Server #${id} — ${truncate(server.name || 'Unnamed server', 60)}`,
    fields,
    buttons: [
      { id: `act:power:${id}:start`, label: 'Start', style: 'success' },
      { id: `act:power:${id}:restart`, label: 'Restart', style: 'primary' },
      { id: `act:power:${id}:stop`, label: 'Stop', style: 'secondary' },
      { id: `act:power:${id}:kill`, label: 'Kill', style: 'danger' },
      { id: `act:resources:${id}`, label: 'Resources', style: 'secondary' },
      { id: `act:console:${id}`, label: 'Console', style: 'secondary' },
      { id: `act:backups:${id}`, label: 'Backups', style: 'secondary' },
      { id: `act:databases:${id}`, label: 'Databases', style: 'secondary' },
      server.suspended
        ? { id: `act:unsuspend:${id}`, label: 'Unsuspend', style: 'success' }
        : { id: `act:suspend:${id}`, label: 'Suspend', style: 'secondary' },
      { id: `act:delete:${id}`, label: 'Delete', style: 'danger' },
      { id: 'act:servers:1', label: 'Servers', style: 'secondary' },
      { id: 'act:panel', label: 'Panel', style: 'secondary' },
    ],
  });
}

async function resourcesPanel(ptero, appId) {
  const server = attrs(await ptero.getServer(appId));
  const res = attrs(await ptero.getResources(server.identifier));
  const usage = res.resources || {};
  const limits = server.limits || {};
  return panel({
    title: `Resources — ${truncate(server.name || `#${appId}`, 60)}`,
    fields: [
      { name: 'State', value: esc(res.current_state || 'unknown') },
      {
        name: 'CPU',
        value: `${Number(usage.cpu_absolute || 0).toFixed(2)}% (limit ${limits.cpu || 0}%)`,
      },
      {
        name: 'Memory',
        value: `${fmtBytes(usage.memory_bytes)} (limit ${limits.memory || 0} MB)`,
      },
      {
        name: 'Disk',
        value: `${fmtBytes(usage.disk_bytes)} (limit ${limits.disk || 0} MB)`,
      },
      {
        name: 'Network',
        value: `↓ ${fmtBytes(usage.network_rx_bytes)} · ↑ ${fmtBytes(usage.network_tx_bytes)}`,
      },
      { name: 'Uptime', value: fmtUptime(usage.uptime) },
      { name: 'Suspended', value: res.is_suspended ? 'Yes' : 'No' },
    ],
    buttons: [
      { id: `act:resources:${appId}`, label: 'Refresh', style: 'secondary' },
      { id: `act:console:${appId}`, label: 'Console', style: 'secondary' },
      { id: `act:server:${appId}`, label: 'Back', style: 'secondary' },
    ],
  });
}

async function consolePanel(ptero, appId) {
  const server = attrs(await ptero.getServer(appId));
  const lines = await fetchConsoleLines(ptero, server.identifier, {
    timeoutMs: 4000,
    maxLines: 30,
  });
  return panel({
    title: `Console — ${truncate(server.name || `#${appId}`, 60)}`,
    body: codeBlock(lines.length ? lines.join('\n') : '(no console output)'),
    buttons: [
      { id: `act:console:${appId}`, label: 'Refresh', style: 'secondary' },
      { id: `act:resources:${appId}`, label: 'Resources', style: 'secondary' },
      { id: `act:server:${appId}`, label: 'Back', style: 'secondary' },
    ],
    footer: 'Latest console lines from Wings.',
  });
}

function allocationsPanel(res, nodeId) {
  const allocations = listOf(res).map(attrs);
  const lines = allocations.map((alloc) =>
    [
      `**#${alloc.id}** \`${esc(alloc.ip_alias || alloc.ip || '?')}:${alloc.port || '?'}\``,
      alloc.assigned
        ? `assigned${alloc.server_id ? ` to server #${alloc.server_id}` : ''}`
        : 'free',
      alloc.notes ? esc(truncate(alloc.notes, 50)) : null,
    ]
      .filter(Boolean)
      .join(' · '),
  );
  const free = allocations.filter((alloc) => !alloc.assigned).length;
  return panel({
    title: `Allocations — node #${nodeId}`,
    body: lines.length ? lines.join('\n') : 'No allocations on this node.',
    buttons: [
      { id: 'act:nodes:1', label: 'Nodes', style: 'secondary' },
      { id: 'act:panel', label: 'Panel', style: 'secondary' },
    ],
    footer: allocations.length
      ? `${free} free / ${allocations.length} total (first page)`
      : undefined,
  });
}

function userPanel(user) {
  const fullName = [user.first_name, user.last_name].filter(Boolean).join(' ');
  return panel({
    title: `User #${user.id}`,
    fields: [
      { name: 'Username', value: esc(user.username || '—') },
      { name: 'Email', value: esc(user.email || '—') },
      { name: 'Name', value: esc(fullName || '—') },
      { name: 'Root admin', value: user.root_admin ? 'Yes' : 'No' },
      { name: '2FA', value: user['2fa'] ? 'Enabled' : 'Disabled' },
      { name: 'Language', value: esc(user.language || '—') },
      { name: 'Created', value: fmtDate(user.created_at) },
    ],
    buttons: [{ id: 'act:panel', label: 'Panel', style: 'secondary' }],
  });
}

function eggsPanel(res, nestId) {
  const eggs = listOf(res).map(attrs);
  const lines = eggs.map((egg) => {
    const images = egg.docker_images
      ? Object.keys(egg.docker_images).length
      : egg.docker_image
        ? 1
        : 0;
    return [
      `**#${egg.id} ${esc(egg.name || 'Unnamed egg')}**`,
      egg.description ? esc(truncate(egg.description, 70)) : null,
      images ? `${images} docker image(s)` : null,
    ]
      .filter(Boolean)
      .join(' · ');
  });
  return panel({
    title: `Eggs in nest #${nestId}`,
    body: lines.length ? lines.join('\n') : 'No eggs found in this nest.',
    buttons: [{ id: 'act:panel', label: 'Panel', style: 'secondary' }],
  });
}

function databasesPanel(res, identifier, note) {
  const databases = listOf(res).map(attrs);
  const lines = databases.map((db) => {
    const host = db.host ? `${db.host.address || '?'}:${db.host.port || '?'}` : '—';
    return [
      `**${esc(db.name || db.database || `Database #${db.id}`)}**`,
      db.username ? `user \`${esc(db.username)}\`` : null,
      `host \`${esc(host)}\``,
      db.connections_from ? `from \`${esc(db.connections_from)}\`` : null,
    ]
      .filter(Boolean)
      .join(' · ');
  });
  return panel({
    title: `Databases — ${identifier}`,
    body: [note, lines.length ? lines.join('\n') : 'No databases on this server.']
      .filter(Boolean)
      .join('\n\n'),
    buttons: [
      { id: `act:createdb:${identifier}`, label: 'Create database', style: 'success' },
      { id: 'act:panel', label: 'Panel', style: 'secondary' },
    ],
  });
}

function backupsPanel(res, identifier, note) {
  const backups = listOf(res).map(attrs);
  const lines = backups.map((backup) =>
    [
      `**${esc(backup.name || 'Unnamed backup')}**`,
      fmtBytes(backup.bytes),
      backup.is_successful === false ? 'failed' : 'ok',
      backup.is_locked ? 'locked' : null,
      fmtDate(backup.created_at),
    ]
      .filter(Boolean)
      .join(' · '),
  );
  return panel({
    title: `Backups — ${identifier}`,
    body: [
      note,
      lines.length
        ? `${lines.join('\n')}\n\nSelect a backup below to restore, download or delete it.`
        : 'No backups on this server.',
    ]
      .filter(Boolean)
      .join('\n\n'),
    selects: backups.length
      ? [
          {
            id: `sel:backup:${identifier}`,
            placeholder: 'Select a backup',
            options: backups.slice(0, 25).map((backup) => ({
              label: truncate(backup.name || backup.uuid || 'Backup', 100),
              value: String(backup.uuid),
              description:
                truncate(
                  `${fmtBytes(backup.bytes)} · ${fmtDate(backup.created_at)}`,
                  100,
                ) || undefined,
            })),
          },
        ]
      : [],
    buttons: [
      {
        id: `act:createbackup:${identifier}`,
        label: 'Create backup',
        style: 'success',
      },
      { id: 'act:panel', label: 'Panel', style: 'secondary' },
    ],
  });
}

/** Success panel that keeps navigation buttons (same look as successPanel). */
function successWithButtons(message, buttons, title = 'Success') {
  return panel({ title, body: message, buttons });
}

// -------------------------------------------------------------------- wizard

function getSession(interaction) {
  const key = String(interaction.user.id);
  const session = wizardSessions.get(key);
  if (!session) return null;
  if (session.startedAt && Date.now() - session.startedAt > WIZARD_TTL_MS) {
    wizardSessions.delete(key);
    return null;
  }
  if (!session.data) session.data = {};
  return session;
}

function expiredPanel() {
  return errorPanel(
    'This create-server wizard session has expired. Run the create command again to start over.',
    'Wizard Expired',
  );
}

function wizardSelectPanel({ step, title, body, selectId, placeholder, options }) {
  return panel({
    title: `Create Server — Step ${step}/6: ${title}`,
    body,
    selects: [{ id: selectId, placeholder, options }],
    buttons: [{ id: 'act:panel', label: 'Cancel', style: 'secondary' }],
    footer: 'Wizard session expires after 15 minutes.',
  });
}

async function handleWizardSelect(interaction, base, respond, kind) {
  const { ptero } = base;
  const session = getSession(interaction);
  if (!session) {
    await respond(expiredPanel());
    return;
  }
  const value = interaction.values && interaction.values[0];
  session.startedAt = Date.now();

  if (kind === 'node') {
    session.data.nodeId = value;
    session.step = 'allocation';
    const res = await ptero.listAllocations(value);
    const free = listOf(res)
      .map(attrs)
      .filter((alloc) => !alloc.assigned);
    if (free.length === 0) {
      session.step = 'node';
      await respond(
        errorPanel(
          `Node #${value} has no free allocations (first page checked). Pick another node or add allocations on the panel, then run create again.`,
          'No Free Allocations',
        ),
      );
      return;
    }
    await respond(
      wizardSelectPanel({
        step: 2,
        title: 'Allocation',
        body: `Node **#${value}** selected. Pick a free allocation (IP:port) for the server:`,
        selectId: 'wiz:allocation',
        placeholder: 'Select an allocation',
        options: free.slice(0, 25).map((alloc) => ({
          label: truncate(
            `${alloc.ip_alias || alloc.ip || '?'}:${alloc.port || '?'}`,
            100,
          ),
          value: String(alloc.id),
          description: truncate(`Allocation #${alloc.id}`, 100),
        })),
      }),
    );
    return;
  }

  if (kind === 'allocation') {
    session.data.allocationId = value;
    session.step = 'nest';
    const res = await ptero.listNests();
    const nests = listOf(res).map(attrs);
    if (nests.length === 0) {
      await respond(errorPanel('No nests found on this panel.', 'No Nests'));
      return;
    }
    await respond(
      wizardSelectPanel({
        step: 3,
        title: 'Nest',
        body: 'Pick the nest (server type family):',
        selectId: 'wiz:nest',
        placeholder: 'Select a nest',
        options: nests.slice(0, 25).map((nest) => ({
          label: truncate(`#${nest.id} ${nest.name || 'Nest'}`, 100),
          value: String(nest.id),
          description: truncate(nest.description || '', 100) || undefined,
        })),
      }),
    );
    return;
  }

  if (kind === 'nest') {
    session.data.nestId = value;
    session.step = 'egg';
    const res = await ptero.listEggs(value);
    const eggs = listOf(res).map(attrs);
    if (eggs.length === 0) {
      await respond(
        errorPanel(`Nest #${value} has no eggs. Run create again and pick another nest.`, 'No Eggs'),
      );
      return;
    }
    await respond(
      wizardSelectPanel({
        step: 4,
        title: 'Egg',
        body: 'Pick the egg (server software):',
        selectId: 'wiz:egg',
        placeholder: 'Select an egg',
        options: eggs.slice(0, 25).map((egg) => ({
          label: truncate(`#${egg.id} ${egg.name || 'Egg'}`, 100),
          value: `${value}:${egg.id}`,
          description: truncate(egg.description || '', 100) || undefined,
        })),
      }),
    );
    return;
  }

  if (kind === 'egg') {
    const [nestId, eggId] = String(value || '').split(':');
    session.data.nestId = nestId || session.data.nestId;
    session.data.eggId = eggId;
    session.step = 'user';
    const res = await ptero.listUsers(1, 25);
    const users = listOf(res).map(attrs);
    if (users.length === 0) {
      await respond(errorPanel('No panel users found to own the server.', 'No Users'));
      return;
    }
    await respond(
      wizardSelectPanel({
        step: 5,
        title: 'Owner',
        body: 'Pick the panel user who will own this server:',
        selectId: 'wiz:user',
        placeholder: 'Select the owner user',
        options: users.slice(0, 25).map((user) => ({
          label: truncate(`#${user.id} ${user.username || 'user'}`, 100),
          value: String(user.id),
          description: truncate(user.email || '', 100) || undefined,
        })),
      }),
    );
  }
}

/** wiz:user → limits modal. Must run before any defer (showModal). */
async function handleWizardUser(interaction, base) {
  const session = getSession(interaction);
  if (!session) {
    await replyEphemeral(interaction, expiredPanel());
    return;
  }
  const value = interaction.values && interaction.values[0];
  session.data.userId = value;
  session.step = 'modal';
  session.startedAt = Date.now();

  const field = (id, label, { value: preset, placeholder, required = true, maxLength } = {}) => {
    const input = new TextInputBuilder()
      .setCustomId(id)
      .setLabel(label)
      .setStyle(TextInputStyle.Short)
      .setRequired(required);
    if (preset) input.setValue(truncate(String(preset), maxLength || 100));
    if (placeholder) input.setPlaceholder(placeholder);
    if (maxLength) input.setMaxLength(maxLength);
    return new ActionRowBuilder().addComponents(input);
  };

  const modal = new ModalBuilder()
    .setCustomId('wiz:modal')
    .setTitle('Create Server — Step 6/6: Limits')
    .addComponents(
      field('name', 'Server name', {
        value: session.data.name || 'My Server',
        maxLength: 100,
      }),
      field('memory', 'Memory (MB)', { value: '1024', placeholder: '1024' }),
      field('disk', 'Disk (MB)', { value: '5120', placeholder: '5120' }),
      field('cpu', 'CPU (%)', { value: '100', placeholder: '100' }),
      field('docker_image', 'Docker image (optional)', {
        placeholder: 'Leave empty for the egg default',
        required: false,
        maxLength: 200,
      }),
    );

  await interaction.showModal(modal);
}

// -------------------------------------------------------------- main handlers

const KNOWN_PREFIXES = ['act:', 'do:', 'sel:', 'wiz:'];

async function handleComponent(interaction, base) {
  const customId = String(interaction.customId || '');

  if (!checkAdmin(interaction, base)) return;

  if (!KNOWN_PREFIXES.some((prefix) => customId.startsWith(prefix))) {
    await replyEphemeral(
      interaction,
      errorPanel(`Unknown action: \`${truncate(customId, 60)}\``, 'Unknown Action'),
    );
    return;
  }

  // Showing a modal must be the first response — no defer before it.
  if (customId === 'wiz:user') {
    try {
      await handleWizardUser(interaction, base);
    } catch (err) {
      await sendError(interaction, null, err, 'Wizard step failed');
    }
    return;
  }

  let respond;
  try {
    respond = await beginUpdate(interaction);
    const { ptero, config } = base;
    const parts = customId.split(':');
    const [kind, action] = parts;
    const value = interaction.values && interaction.values[0];

    // ------------------------------------------------------------ wizard
    if (kind === 'wiz') {
      await handleWizardSelect(interaction, base, respond, action);
      return;
    }

    // ------------------------------------------------------------ selects
    if (kind === 'sel') {
      if (action === 'server') {
        await respond(await serverPanel(ptero, value));
      } else if (action === 'node') {
        await respond(allocationsPanel(await ptero.listAllocations(value), value));
      } else if (action === 'user') {
        await respond(userPanel(attrs(await ptero.getUser(value))));
      } else if (action === 'nest') {
        await respond(eggsPanel(await ptero.listEggs(value), value));
      } else if (action === 'backup') {
        const identifier = parts[2];
        const uuid = value;
        let backup = {};
        try {
          const found = listOf(await ptero.listBackups(identifier))
            .map(attrs)
            .find((item) => String(item.uuid) === String(uuid));
          if (found) backup = found;
        } catch (_) {
          // Details are optional; the action buttons still work.
        }
        await respond(
          panel({
            title: `Backup — ${truncate(backup.name || uuid, 60)}`,
            body: [
              backup.name ? `**${esc(backup.name)}**` : null,
              `UUID: \`${esc(uuid)}\``,
              backup.bytes !== undefined ? `Size: ${fmtBytes(backup.bytes)}` : null,
              backup.created_at ? `Created: ${fmtDate(backup.created_at)}` : null,
              backup.is_locked ? 'This backup is locked.' : null,
              '',
              'Pressing Restore or Delete below runs it immediately — the button press is the confirmation.',
            ]
              .filter(Boolean)
              .join('\n'),
            buttons: [
              {
                id: `do:restorebackup:${identifier}:${uuid}`,
                label: 'Restore backup',
                style: 'danger',
              },
              {
                id: `act:downloadbackup:${identifier}:${uuid}`,
                label: 'Download',
                style: 'primary',
              },
              {
                id: `do:deletebackup:${identifier}:${uuid}`,
                label: 'Delete backup',
                style: 'danger',
              },
              { id: 'act:panel', label: 'Panel', style: 'secondary' },
            ],
          }),
        );
      } else {
        await respond(errorPanel(`Unknown select: \`${truncate(customId, 60)}\``));
      }
      return;
    }

    // ------------------------------------------------------- confirmations
    if (kind === 'act' && action === 'power') {
      const appId = parts[2];
      const signal = parts[3];
      if (!POWER_SIGNALS.includes(signal)) {
        await respond(errorPanel(`Invalid power signal: \`${esc(signal || '')}\``));
        return;
      }
      await respond(
        confirmPanel({
          title: `Confirm ${signal}`,
          body:
            signal === 'kill'
              ? `Force-kill server **#${appId}**? Unsaved data will be lost.`
              : signal === 'stop'
                ? `Stop server **#${appId}**? Players/users will be disconnected.`
                : `Send **${signal}** to server **#${appId}**?`,
          confirmId: `do:power:${appId}:${signal}`,
          cancelId: `act:server:${appId}`,
          confirmLabel: signal[0].toUpperCase() + signal.slice(1),
        }),
      );
      return;
    }

    if (kind === 'act' && action === 'delete') {
      const appId = parts[2];
      await respond(
        confirmPanel({
          title: 'Confirm Delete',
          body: `Permanently delete server **#${appId}**? This removes the server and its files and cannot be undone.`,
          confirmId: `do:delete:${appId}`,
          cancelId: `act:server:${appId}`,
          confirmLabel: 'Delete server',
        }),
      );
      return;
    }

    if (kind === 'act' && (action === 'suspend' || action === 'unsuspend')) {
      const appId = parts[2];
      await respond(
        confirmPanel({
          title: `Confirm ${action}`,
          body:
            action === 'suspend'
              ? `Suspend server **#${appId}**? It will be stopped and locked until unsuspended.`
              : `Unsuspend server **#${appId}**? The owner will be able to start it again.`,
          confirmId: `do:${action}:${appId}`,
          cancelId: `act:server:${appId}`,
          confirmLabel: action === 'suspend' ? 'Suspend' : 'Unsuspend',
        }),
      );
      return;
    }

    // ------------------------------------------------------------ executes
    if (kind === 'do') {
      if (action === 'power') {
        const appId = parts[2];
        const signal = parts[3];
        if (!POWER_SIGNALS.includes(signal)) {
          await respond(errorPanel(`Invalid power signal: \`${esc(signal || '')}\``));
          return;
        }
        const server = attrs(await ptero.getServer(appId));
        await ptero.power(server.identifier, signal);
        await respond(
          successWithButtons(
            `Power signal **${signal}** sent to **${esc(server.name || `#${appId}`)}** (\`${esc(server.identifier)}\`).`,
            [
              { id: `act:server:${appId}`, label: 'Server', style: 'primary' },
              { id: `act:console:${appId}`, label: 'Console', style: 'secondary' },
              { id: 'act:servers:1', label: 'Servers', style: 'secondary' },
            ],
            'Power Signal Sent',
          ),
        );
      } else if (action === 'delete') {
        const appId = parts[2];
        await ptero.deleteServer(appId);
        await respond(
          successWithButtons(
            `Server **#${appId}** has been deleted.`,
            [
              { id: 'act:servers:1', label: 'Servers', style: 'primary' },
              { id: 'act:panel', label: 'Panel', style: 'secondary' },
            ],
            'Server Deleted',
          ),
        );
      } else if (action === 'suspend' || action === 'unsuspend') {
        const appId = parts[2];
        if (action === 'suspend') await ptero.suspendServer(appId);
        else await ptero.unsuspendServer(appId);
        await respond(
          successWithButtons(
            `Server **#${appId}** has been ${action === 'suspend' ? 'suspended' : 'unsuspended'}.`,
            [
              { id: `act:server:${appId}`, label: 'Server', style: 'primary' },
              { id: 'act:servers:1', label: 'Servers', style: 'secondary' },
            ],
            action === 'suspend' ? 'Server Suspended' : 'Server Unsuspended',
          ),
        );
      } else if (action === 'restorebackup') {
        const identifier = parts[2];
        const uuid = parts[3];
        await ptero.restoreBackup(identifier, uuid);
        await respond(
          successWithButtons(
            `Backup restore started for server \`${esc(identifier)}\`. The server will be unavailable while files are restored.`,
            [{ id: 'act:panel', label: 'Panel', style: 'primary' }],
            'Restore Started',
          ),
        );
      } else if (action === 'deletebackup') {
        const identifier = parts[2];
        const uuid = parts[3];
        await ptero.deleteBackup(identifier, uuid);
        await respond(
          backupsPanel(
            await ptero.listBackups(identifier),
            identifier,
            'Backup deleted.',
          ),
        );
      } else {
        await respond(errorPanel(`Unknown action: \`${truncate(customId, 60)}\``));
      }
      return;
    }

    // -------------------------------------------------------------- actions
    if (kind === 'act') {
      if (action === 'panel') {
        await respond(await panelStatusPanel(ptero, config));
      } else if (action === 'nodes') {
        const page = Math.max(1, parseInt(parts[2], 10) || 1);
        await respond(nodesPanel(await ptero.listNodes(page, 10), page));
      } else if (action === 'servers') {
        const page = Math.max(1, parseInt(parts[2], 10) || 1);
        await respond(serversPanel(await ptero.listServers(page, 10), page));
      } else if (action === 'server') {
        await respond(await serverPanel(ptero, parts[2]));
      } else if (action === 'resources') {
        await respond(await resourcesPanel(ptero, parts[2]));
      } else if (action === 'console') {
        await respond(await consolePanel(ptero, parts[2]));
      } else if (action === 'backups') {
        const server = attrs(await ptero.getServer(parts[2]));
        await respond(
          backupsPanel(
            await ptero.listBackups(server.identifier),
            server.identifier,
          ),
        );
      } else if (action === 'databases') {
        const server = attrs(await ptero.getServer(parts[2]));
        await respond(
          databasesPanel(
            await ptero.listDatabases(server.identifier),
            server.identifier,
          ),
        );
      } else if (action === 'createbackup') {
        const identifier = parts[2];
        await ptero.createBackup(identifier);
        await respond(
          backupsPanel(
            await ptero.listBackups(identifier),
            identifier,
            'Backup creation started. It may take a while to finish.',
          ),
        );
      } else if (action === 'createdb') {
        const identifier = parts[2];
        const database = `db_${Math.floor(Date.now() / 1000)}`;
        const created = attrs(
          await ptero.createDatabase(identifier, { database, remote: '%' }),
        );
        await respond(
          databasesPanel(
            await ptero.listDatabases(identifier),
            identifier,
            `Database **${esc(created.name || database)}** created (remote \`%\`). Credentials are on the panel — they are not shown here.`,
          ),
        );
      } else if (action === 'downloadbackup') {
        const identifier = parts[2];
        const uuid = parts[3];
        const res = await ptero.downloadBackup(identifier, uuid);
        const data = attrs(res);
        const url =
          data.url ||
          data.signed_url ||
          (res && res.signed_url) ||
          (res && res.data && res.data.url) ||
          null;
        if (!url) {
          await respond(
            errorPanel('The panel did not return a download URL for this backup.'),
          );
          return;
        }
        await respond(
          panel({
            title: 'Backup Download',
            body: [
              `[Download backup](${url})`,
              '',
              codeBlock(url),
              'This signed link expires soon — use it right away and do not share it.',
            ].join('\n'),
            buttons: [{ id: 'act:panel', label: 'Panel', style: 'secondary' }],
          }),
        );
      } else {
        await respond(errorPanel(`Unknown action: \`${truncate(customId, 60)}\``));
      }
      return;
    }

    await respond(errorPanel(`Unknown action: \`${truncate(customId, 60)}\``));
  } catch (err) {
    await sendError(interaction, respond, err, 'Action failed');
  }
}

async function handleModal(interaction, base) {
  const customId = String(interaction.customId || '');

  if (!checkAdmin(interaction, base)) return;

  if (customId !== 'wiz:modal') {
    await replyEphemeral(
      interaction,
      errorPanel(`Unknown modal: \`${truncate(customId, 60)}\``, 'Unknown Modal'),
    );
    return;
  }

  const session = getSession(interaction);
  if (!session) {
    await replyEphemeral(interaction, expiredPanel());
    return;
  }

  const getField = (id) => {
    try {
      return String(interaction.fields.getTextInputValue(id) || '').trim();
    } catch (_) {
      return '';
    }
  };

  const name = getField('name') || session.data.name || 'My Server';
  const memory = parseInt(getField('memory'), 10);
  const disk = parseInt(getField('disk'), 10);
  const cpu = parseInt(getField('cpu'), 10);
  const dockerImageInput = getField('docker_image');

  const invalid = [];
  if (!Number.isInteger(memory) || memory <= 0) invalid.push('memory (MB)');
  if (!Number.isInteger(disk) || disk <= 0) invalid.push('disk (MB)');
  if (!Number.isInteger(cpu) || cpu <= 0) invalid.push('CPU (%)');
  if (invalid.length) {
    // Keep the session so the owner select can reopen the modal.
    await replyEphemeral(
      interaction,
      errorPanel(
        `Enter a positive whole number for: ${invalid.join(', ')}. Select the owner again to reopen the form.`,
        'Invalid Limits',
      ),
    );
    return;
  }

  // Modal submitted from the wizard message → update it; otherwise reply.
  let respond;
  try {
    const fromMessage =
      typeof interaction.isFromMessage === 'function' &&
      interaction.isFromMessage();
    if (fromMessage && typeof interaction.deferUpdate === 'function') {
      await interaction.deferUpdate();
      respond = (payload) => interaction.editReply(payload);
    } else if (typeof interaction.deferReply === 'function') {
      await interaction.deferReply();
      respond = (payload) => interaction.editReply(payload);
    } else {
      respond = (payload) => interaction.reply(payload);
    }

    const { ptero } = base;
    const { nestId, eggId, userId, allocationId } = session.data;
    if (!nestId || !eggId || !userId || !allocationId) {
      await respond(expiredPanel());
      return;
    }

    const egg = attrs(await ptero.getEgg(nestId, eggId));

    let dockerImage = dockerImageInput || null;
    if (!dockerImage) {
      if (egg.docker_images && typeof egg.docker_images === 'object') {
        const images = Array.isArray(egg.docker_images)
          ? egg.docker_images
          : Object.values(egg.docker_images);
        dockerImage = images[0] || null;
      }
      if (!dockerImage && egg.docker_image) dockerImage = egg.docker_image;
    }
    if (!dockerImage) {
      await respond(
        errorPanel(
          'This egg has no default docker image. Run create again and type a docker image in the final step.',
          'No Docker Image',
        ),
      );
      return;
    }
    if (!egg.startup) {
      await respond(
        errorPanel('This egg has no startup command on the panel.', 'No Startup Command'),
      );
      return;
    }

    const environment = {};
    const variables =
      egg.relationships &&
      egg.relationships.variables &&
      Array.isArray(egg.relationships.variables.data)
        ? egg.relationships.variables.data
        : [];
    for (const variable of variables) {
      const variableAttrs = attrs(variable);
      if (variableAttrs.env_variable) {
        environment[variableAttrs.env_variable] =
          variableAttrs.default_value === null ||
          variableAttrs.default_value === undefined
            ? ''
            : String(variableAttrs.default_value);
      }
    }

    const created = attrs(
      await ptero.createServer({
        name,
        user: Number(userId),
        egg: Number(eggId),
        docker_image: dockerImage,
        startup: egg.startup,
        environment,
        limits: { memory, swap: 0, disk, io: 500, cpu },
        feature_limits: { databases: 1, allocations: 1, backups: 1 },
        allocation: { default: Number(allocationId) },
      }),
    );

    wizardSessions.delete(String(interaction.user.id));

    await respond(
      successWithButtons(
        [
          `Server **${esc(created.name || name)}** created.`,
          `ID: \`${created.id !== undefined ? created.id : '—'}\``,
          created.identifier ? `Identifier: \`${esc(created.identifier)}\`` : null,
          `Limits: RAM ${memory} MB · Disk ${disk} MB · CPU ${cpu}%`,
          'It may take a moment to finish installing on the node.',
        ]
          .filter(Boolean)
          .join('\n'),
        [
          ...(created.id !== undefined
            ? [{ id: `act:server:${created.id}`, label: 'Open server', style: 'primary' }]
            : []),
          { id: 'act:servers:1', label: 'Servers', style: 'secondary' },
          { id: 'act:panel', label: 'Panel', style: 'secondary' },
        ],
        'Server Created',
      ),
    );
  } catch (err) {
    await sendError(interaction, respond, err, 'Server creation failed');
  }
}

module.exports = { handleComponent, handleModal };

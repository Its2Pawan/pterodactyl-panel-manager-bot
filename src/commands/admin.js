'use strict';

/**
 * /admin — Pterodactyl administration sections (admin-only).
 *
 *   /admin section:nodes
 *   /admin section:users [extra:search]
 *   /admin section:user id:<userId>
 *   /admin section:createuser extra:username|email|first|last|password
 *   /admin section:nests
 *   /admin section:eggs id:<nestId>
 *   /admin section:allocations id:<nodeId>
 *   /admin section:databases id:<server identifier>
 *   /admin section:backups id:<server identifier>
 *   /admin section:schedules id:<server identifier>
 *
 * Credit: Its2Pawan
 */

const {
  panel,
  errorPanel,
  successPanel,
  truncate,
  codeBlock,
} = require('../components/ui');
const { assertAdmin } = require('../utils/permissions');

const SECTIONS = [
  'nodes',
  'users',
  'user',
  'createuser',
  'nests',
  'eggs',
  'allocations',
  'databases',
  'backups',
  'schedules',
];

/** Raw panel objects wrap fields in `.attributes`; unwrap defensively. */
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

/** Escape the markdown characters that would break panel formatting. */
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

function fmtDate(value) {
  if (!value) return '—';
  const date = new Date(value);
  return Number.isNaN(date.getTime()) ? String(value) : date.toISOString().slice(0, 10);
}

function usagePanel() {
  return errorPanel(
    [
      'Pick a section:',
      codeBlock(
        [
          'admin nodes',
          'admin users [search]',
          'admin user <userId>',
          'admin createuser username|email|first|last|password',
          'admin nests',
          'admin eggs <nestId>',
          'admin allocations <nodeId>',
          'admin databases <server identifier>',
          'admin backups <server identifier>',
          'admin schedules <server identifier>',
        ].join('\n'),
      ),
    ].join('\n'),
    'Admin — Usage',
  );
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

function usersPanel(res, search) {
  const users = listOf(res).map(attrs);
  const meta = paginationOf(res);
  const lines = users.map((user) =>
    [
      `**#${user.id} ${esc(user.username || 'unknown')}**`,
      user.email ? esc(user.email) : null,
      user.root_admin ? 'root admin' : null,
    ]
      .filter(Boolean)
      .join(' · '),
  );

  return panel({
    title: search ? `Users matching "${truncate(search, 40)}"` : 'Users',
    body: lines.length
      ? `${lines.join('\n')}\n\nSelect a user below for details.`
      : 'No users found.',
    selects: users.length
      ? [
          {
            id: 'sel:user',
            placeholder: 'Select a user',
            options: users.slice(0, 25).map((user) => ({
              label: truncate(`#${user.id} ${user.username || 'user'}`, 100),
              value: String(user.id),
              description: truncate(user.email || '', 100) || undefined,
            })),
          },
        ]
      : [],
    buttons: [{ id: 'act:panel', label: 'Panel', style: 'secondary' }],
    footer:
      meta.total !== undefined
        ? `Showing ${users.length} of ${meta.total} user(s)`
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

function nestsPanel(res) {
  const nests = listOf(res).map(attrs);
  const lines = nests.map(
    (nest) =>
      `**#${nest.id} ${esc(nest.name || 'Unnamed nest')}**${
        nest.description ? ` — ${esc(truncate(nest.description, 80))}` : ''
      }`,
  );
  return panel({
    title: 'Nests',
    body: lines.length
      ? `${lines.join('\n')}\n\nSelect a nest below to view its eggs.`
      : 'No nests found.',
    selects: nests.length
      ? [
          {
            id: 'sel:nest',
            placeholder: 'Select a nest to view eggs',
            options: nests.slice(0, 25).map((nest) => ({
              label: truncate(`#${nest.id} ${nest.name || 'Nest'}`, 100),
              value: String(nest.id),
              description: truncate(nest.description || '', 100) || undefined,
            })),
          },
        ]
      : [],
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

function databasesPanel(res, identifier) {
  const databases = listOf(res).map(attrs);
  const lines = databases.map((db) => {
    const host = db.host
      ? `${db.host.address || '?'}:${db.host.port || '?'}`
      : '—';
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
    body: lines.length ? lines.join('\n') : 'No databases on this server.',
    buttons: [
      {
        id: `act:createdb:${identifier}`,
        label: 'Create database',
        style: 'success',
      },
      { id: 'act:panel', label: 'Panel', style: 'secondary' },
    ],
  });
}

function backupsPanel(res, identifier) {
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
    body: lines.length
      ? `${lines.join('\n')}\n\nSelect a backup below to restore, download or delete it.`
      : 'No backups on this server.',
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

function schedulesPanel(res, identifier) {
  const schedules = listOf(res).map(attrs);
  const lines = schedules.map((schedule) => {
    const cron = schedule.cron || {};
    const cronText = [
      cron.minute,
      cron.hour,
      cron.day_of_month,
      cron.month,
      cron.day_of_week,
    ]
      .map((part) => (part === undefined || part === null ? '*' : part))
      .join(' ');
    return [
      `**#${schedule.id} ${esc(schedule.name || 'Unnamed schedule')}**`,
      schedule.is_active ? 'active' : 'inactive',
      `cron \`${esc(cronText)}\``,
      schedule.next_run_at ? `next ${fmtDate(schedule.next_run_at)}` : null,
    ]
      .filter(Boolean)
      .join(' · ');
  });
  return panel({
    title: `Schedules — ${identifier}`,
    body: lines.length ? lines.join('\n') : 'No schedules on this server.',
    buttons: [{ id: 'act:panel', label: 'Panel', style: 'secondary' }],
  });
}

module.exports = {
  name: 'admin',
  aliases: [],
  description:
    'Admin sections: nodes, users, nests, eggs, allocations, databases, backups, schedules',
  options: [
    {
      name: 'section',
      type: 'string',
      description: `Section: ${SECTIONS.join(' | ')}`,
      required: true,
    },
    {
      name: 'id',
      type: 'string',
      description:
        'User / nest / node ID, or server identifier (databases, backups, schedules)',
      required: false,
    },
    {
      name: 'extra',
      type: 'string',
      description:
        'Search text (users) or username|email|first|last|password (createuser)',
      required: false,
    },
  ],

  async execute(ctx) {
    if (!assertAdmin(ctx)) return;

    const section = String(ctx.options.getString('section') || '')
      .trim()
      .toLowerCase();
    const id = ctx.options.getString('id');
    const extra = ctx.options.getString('extra');

    if (!SECTIONS.includes(section)) {
      await ctx.reply(usagePanel());
      return;
    }

    const needId = (what) => {
      if (id) return true;
      ctx.reply(errorPanel(`This section needs an id: ${what}.`, 'Missing ID'));
      return false;
    };

    try {
      await ctx.defer();

      switch (section) {
        case 'nodes': {
          const res = await ctx.ptero.listNodes(1, 10);
          await ctx.reply(nodesPanel(res, 1));
          return;
        }

        case 'users': {
          const res = await ctx.ptero.listUsers(1, 10, extra || '');
          await ctx.reply(usersPanel(res, extra || ''));
          return;
        }

        case 'user': {
          if (!needId('admin user <userId>')) return;
          const res = await ctx.ptero.getUser(id);
          await ctx.reply(userPanel(attrs(res)));
          return;
        }

        case 'createuser': {
          if (!extra) {
            await ctx.reply(
              errorPanel(
                'Format: `username|email|first|last|password`',
                'Missing Details',
              ),
            );
            return;
          }
          // Password may itself contain '|', so only split the first 4.
          const parts = String(extra).split('|');
          if (parts.length < 5) {
            await ctx.reply(
              errorPanel(
                'Format: `username|email|first|last|password` — all five parts are required.',
                'Invalid Format',
              ),
            );
            return;
          }
          const [username, email, firstName, lastName] = parts
            .slice(0, 4)
            .map((part) => part.trim());
          const password = parts.slice(4).join('|');
          if (!username || !email.includes('@') || !firstName || !lastName) {
            await ctx.reply(
              errorPanel(
                'Username, a valid email, first name and last name are all required.',
                'Invalid Details',
              ),
            );
            return;
          }
          if (password.length < 8) {
            await ctx.reply(
              errorPanel(
                'Password must be at least 8 characters (panel requirement).',
                'Weak Password',
              ),
            );
            return;
          }
          const res = await ctx.ptero.createUser({
            username,
            email,
            first_name: firstName,
            last_name: lastName,
            password,
            root_admin: false,
            language: 'en',
          });
          const created = attrs(res);
          // Never echo the password back into Discord.
          await ctx.reply(
            successPanel(
              [
                `User **${esc(created.username || username)}** created.`,
                `ID: \`${created.id !== undefined ? created.id : '—'}\``,
                `Email: ${esc(created.email || email)}`,
                '',
                'The password was not shown here. If you used the prefix command, delete your message so the password does not stay in chat.',
              ].join('\n'),
              'User Created',
            ),
          );
          return;
        }

        case 'nests': {
          const res = await ctx.ptero.listNests();
          await ctx.reply(nestsPanel(res));
          return;
        }

        case 'eggs': {
          if (!needId('admin eggs <nestId>')) return;
          const res = await ctx.ptero.listEggs(id);
          await ctx.reply(eggsPanel(res, id));
          return;
        }

        case 'allocations': {
          if (!needId('admin allocations <nodeId>')) return;
          const res = await ctx.ptero.listAllocations(id);
          await ctx.reply(allocationsPanel(res, id));
          return;
        }

        case 'databases': {
          if (!needId('admin databases <server identifier>')) return;
          const res = await ctx.ptero.listDatabases(id);
          await ctx.reply(databasesPanel(res, id));
          return;
        }

        case 'backups': {
          if (!needId('admin backups <server identifier>')) return;
          const res = await ctx.ptero.listBackups(id);
          await ctx.reply(backupsPanel(res, id));
          return;
        }

        case 'schedules': {
          if (!needId('admin schedules <server identifier>')) return;
          const res = await ctx.ptero.listSchedules(id);
          await ctx.reply(schedulesPanel(res, id));
          return;
        }

        default:
          await ctx.reply(usagePanel());
      }
    } catch (err) {
      await ctx.reply(
        errorPanel(`Admin ${section} failed: ${err.message || err}`),
      );
    }
  },
};

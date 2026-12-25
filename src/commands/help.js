'use strict';

/**
 * /help — Components V2 command menu.
 *
 * Visible to everyone (no admin check here), but panel-management commands
 * themselves are admin-only — the panel says so up front.
 */

const fs = require('node:fs');
const path = require('node:path');
const { panel } = require('../components/ui');

/** Fallback list, used only if the commands folder cannot be read. */
const FALLBACK_COMMANDS = [
  { name: 'help', description: 'Show this command menu', aliases: ['menu', 'commands'] },
  { name: 'panel', description: 'Show Pterodactyl panel status and nodes summary', aliases: ['status', 'health'] },
  { name: 'servers', description: 'List Pterodactyl servers (paginated, optional name search)', aliases: ['list'] },
  { name: 'server', description: 'Manage one server: info, power, console and resources', aliases: ['info', 'srv'] },
  { name: 'create', description: 'Create a new server with the guided wizard', aliases: ['createserver', 'newserver'] },
  {
    name: 'admin',
    description: 'Admin sections: nodes, users, nests, eggs, allocations, databases, backups, schedules',
  },
];

/** Collect { name, description, aliases } from ctx or from src/commands/*.js. */
function collectCommands(ctx) {
  const fromCtx = ctx && (ctx.commands || (ctx.client && ctx.client.commands));
  if (fromCtx) {
    const list = typeof fromCtx.values === 'function' ? [...fromCtx.values()] : fromCtx;
    if (Array.isArray(list) && list.length > 0) {
      const seen = new Set();
      const commands = [];
      for (const command of list) {
        if (command && command.name && !seen.has(command.name)) {
          seen.add(command.name);
          commands.push(command);
        }
      }
      if (commands.length > 0) return commands;
    }
  }

  try {
    const files = fs
      .readdirSync(__dirname)
      .filter((file) => file.endsWith('.js'))
      .sort();
    const commands = [];
    for (const file of files) {
      try {
        // eslint-disable-next-line global-require, import/no-dynamic-require
        const mod = require(path.join(__dirname, file));
        // A command file may export one command or an array of commands.
        for (const command of Array.isArray(mod) ? mod : [mod]) {
          if (command && command.name) commands.push(command);
        }
      } catch {
        // Skip a broken command file instead of breaking /help.
      }
    }
    if (commands.length > 0) return commands;
  } catch {
    // Fall through to the static list.
  }

  return FALLBACK_COMMANDS;
}

function resolvePrefix(ctx) {
  return (
    (ctx && ctx.config && ctx.config.prefix) ||
    (ctx && ctx.prefix) ||
    process.env.PREFIX ||
    '+'
  );
}

/** Build the Components V2 help panel payload. */
function buildHelpPayload(ctx) {
  const prefix = resolvePrefix(ctx);
  const commands = collectCommands(ctx).sort((a, b) =>
    a.name === 'help' ? -1 : b.name === 'help' ? 1 : a.name.localeCompare(b.name)
  );

  const lines = commands.map((command) => {
    const aliases =
      command.aliases && command.aliases.length > 0
        ? ` (aliases: ${command.aliases.map((alias) => `\`${prefix}${alias}\``).join(', ')})`
        : '';
    const description = command.description ? ` — ${command.description}` : '';
    return `**\`${prefix}${command.name}\`** / **\`/${command.name}\`**${description}${aliases}`;
  });

  return panel({
    title: 'Pterodactyl Panel Manager',
    body:
      'Manage your Pterodactyl servers, nodes, users and backups right from Discord.\n\n' +
      `**Commands** — every command works as a prefix command (\`${prefix}command\`) ` +
      `and as a slash command (\`/command\`):\n\n${lines.join('\n')}`,
    buttons: [
      { id: 'act:panel', label: 'Panel', style: 'primary' },
      { id: 'act:servers:1', label: 'Servers', style: 'secondary' },
      { id: 'act:nodes:1', label: 'Nodes', style: 'secondary' },
    ],
    footer:
      'Panel-management commands are admin-only (bot owners and configured admin roles).',
  });
}

/** Reply through whichever channel ctx provides (slash, prefix, or custom). */
async function sendReply(ctx, payload) {
  if (ctx && typeof ctx.reply === 'function') return ctx.reply(payload);

  const interaction = ctx && ctx.interaction;
  if (interaction) {
    if (interaction.deferred || interaction.replied) {
      return interaction.editReply(payload);
    }
    return interaction.reply(payload);
  }

  const message = ctx && ctx.message;
  if (message && typeof message.reply === 'function') return message.reply(payload);
  if (message && message.channel) return message.channel.send(payload);

  return payload;
}

module.exports = {
  name: 'help',
  description: 'Show all commands and open the panel manager menu',
  aliases: ['menu', 'commands'],
  options: [],
  buildHelpPayload,
  async execute(ctx) {
    const payload = buildHelpPayload(ctx || {});
    return sendReply(ctx || {}, payload);
  },
};

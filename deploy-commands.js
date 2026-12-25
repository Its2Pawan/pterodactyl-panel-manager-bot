'use strict';

/**
 * Registers slash commands with Discord.
 *
 * Loads every module in src/commands/*.js. Command contract:
 *   module.exports = {
 *     name: 'servers',
 *     description: 'List Pterodactyl servers',
 *     options: [ // optional
 *       { name: 'page', type: 'integer', description: 'Page number', required: false },
 *     ],
 *     execute(ctx) { ... },
 *   }
 *
 * If GUILD_ID is set, commands are registered to that guild only (instant,
 * best for development). Otherwise they are registered globally.
 *
 * Usage: npm run deploy   (or: node deploy-commands.js)
 */

const fs = require('node:fs');
const path = require('node:path');
const { REST, Routes, ApplicationCommandOptionType } = require('discord.js');

const OPTION_TYPES = {
  string: ApplicationCommandOptionType.String,
  integer: ApplicationCommandOptionType.Integer,
  boolean: ApplicationCommandOptionType.Boolean,
};

/** Load config via src/config.js (loadConfig) when available, else from env. */
function getConfig() {
  // Load .env first: src/config.js reads process.env at require time.
  require('dotenv').config();

  const fromEnv = () => ({
    token: (process.env.DISCORD_TOKEN || '').trim(),
    clientId: (process.env.CLIENT_ID || '').trim(),
    guildId: (process.env.GUILD_ID || '').trim() || null,
  });

  try {
    // eslint-disable-next-line global-require
    const configModule = require('./src/config');
    const loadConfig =
      typeof configModule === 'function' ? configModule : configModule.loadConfig;
    if (typeof loadConfig === 'function') {
      const cfg = loadConfig() || {};
      const env = fromEnv();
      return {
        token: cfg.token || env.token,
        clientId: cfg.clientId || env.clientId,
        guildId: cfg.guildId || env.guildId,
      };
    }
  } catch (err) {
    if (err.code === 'MODULE_NOT_FOUND') return fromEnv();
    // loadConfig() also requires the Pterodactyl keys, which deploying
    // slash commands does not need. If the Discord values are present,
    // warn and continue; otherwise surface the clear config error.
    const env = fromEnv();
    if (env.token && env.clientId) {
      console.warn(`[deploy] Warning: ${err.message}`);
      console.warn('[deploy] Continuing: only DISCORD_TOKEN and CLIENT_ID are needed to deploy.');
      return env;
    }
    console.error(`[deploy] ERROR: ${err.message}`);
    process.exit(1);
  }

  return fromEnv();
}

/** Read src/commands/*.js and build the slash-command payload. */
function buildCommands() {
  const commandsDir = path.join(__dirname, 'src', 'commands');
  const files = fs
    .readdirSync(commandsDir)
    .filter((file) => file.endsWith('.js'))
    .sort();

  const commands = [];

  for (const file of files) {
    // eslint-disable-next-line global-require, import/no-dynamic-require
    const mod = require(path.join(commandsDir, file));
    // A command file may export one command or an array of commands.
    const list = Array.isArray(mod) ? mod : [mod];

    for (const command of list) {
    if (!command || !command.name || !command.description) {
      console.warn(`[deploy] Skipping ${file}: missing "name" or "description".`);
      continue;
    }

    const options = (command.options || []).map((option) => {
      const type = OPTION_TYPES[String(option.type || 'string').toLowerCase()];
      if (type === undefined) {
        throw new Error(
          `[deploy] ${file}: unsupported option type "${option.type}" ` +
            `(option "${option.name}"). Supported types: string, integer, boolean.`
        );
      }
      return {
        name: option.name,
        description: option.description || option.name,
        type,
        required: Boolean(option.required),
      };
    });

    commands.push({
      name: command.name,
      description: command.description,
      options,
    });
    }
  }

  return commands;
}

async function main() {
  const { token, clientId, guildId } = getConfig();

  if (!token) {
    console.error(
      '[deploy] ERROR: DISCORD_TOKEN is missing.\n' +
        'Copy .env.example to .env and set DISCORD_TOKEN ' +
        '(Discord Developer Portal -> your app -> Bot -> Reset Token).'
    );
    process.exit(1);
  }

  if (!clientId) {
    console.error(
      '[deploy] ERROR: CLIENT_ID is missing.\n' +
        'Set CLIENT_ID in .env (Discord Developer Portal -> your app -> ' +
        'General Information -> Application ID).'
    );
    process.exit(1);
  }

  const commands = buildCommands();
  if (commands.length === 0) {
    console.error('[deploy] ERROR: No valid commands found in src/commands/.');
    process.exit(1);
  }

  const rest = new REST({ version: '10' }).setToken(token);
  const route = guildId
    ? Routes.applicationGuildCommands(clientId, guildId)
    : Routes.applicationCommands(clientId);

  console.log(
    `[deploy] Registering ${commands.length} slash command(s) ` +
      (guildId ? `to guild ${guildId}...` : 'globally...')
  );

  const data = await rest.put(route, { body: commands });

  console.log(
    `[deploy] Done. Registered ${data.length} command(s): ` +
      commands.map((c) => `/${c.name}`).join(', ')
  );
  if (!guildId) {
    console.log('[deploy] Note: global commands can take up to ~1 hour to appear.');
  }
}

if (require.main === module) {
  main().catch((err) => {
    console.error('[deploy] Failed to register slash commands:', err);
    process.exit(1);
  });
}

module.exports = { buildCommands, getConfig, OPTION_TYPES };

'use strict';

/**
 * /help — Components V2 command menu.
 *
 * Visible to everyone (no admin check here). Panel-management and
 * billing-admin commands are admin-only; billing commands
 * (register/verify/wallet/shop/orders/invoices/services) are open to
 * everyone with a verified account — the panel says so up front.
 *
 * Credit: Its2Pawan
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
  { name: 'register', description: 'Create your panel + billing account', aliases: ['signup', 'join'] },
  { name: 'verify', description: 'Verify your account with the OTP code', aliases: ['otp'] },
  { name: 'account', description: 'Show your account, verification status and wallet balance', aliases: ['profile', 'me'] },
  { name: 'wallet', description: 'Wallet: balance, gateway top-up, currency and redeem codes', aliases: ['bal', 'balance'] },
  { name: 'shop', description: 'Browse server plans and buy one with your wallet balance', aliases: ['store'] },
  { name: 'orders', description: 'View your orders (add an id for order details)', aliases: ['order'] },
  { name: 'invoices', description: 'View your invoices (add an id for invoice details)', aliases: ['invoice', 'bills'] },
  { name: 'services', description: 'View your services, expiry dates and renew buttons', aliases: ['myservers', 'myservices'] },
  { name: 'plan', description: 'Admin: create, list, edit, toggle and delete billing plans', aliases: ['plans'] },
  {
    name: 'billing',
    description: 'Admin: billing dashboard, balances, gateways, currencies, top-ups',
    aliases: ['dashboard', 'badmin'],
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
      'Manage your Pterodactyl servers, nodes, users and backups right from Discord — ' +
      'with Paymenter-style billing built in: register an account, verify it with a ' +
      'Discord DM / email OTP, top up your wallet (Razorpay / Stripe / Adyen / FamGateway / manual UPI), buy a plan from the ' +
      'shop and your server is provisioned automatically.\n\n' +
      `**Getting started:** \`${prefix}register\` → \`${prefix}verify\` → ` +
      `\`${prefix}wallet\` (top up) → \`${prefix}shop\` (buy a plan) → ` +
      `\`${prefix}services\` (your servers + renewals). ` +
      `\`${prefix}orders\` and \`${prefix}invoices\` show your billing history.\n\n` +
      `**Commands** — every command works as a prefix command (\`${prefix}command\`) ` +
      `and as a slash command (\`/command\`):\n\n${lines.join('\n')}`,
    buttons: [
      { id: 'bill:shop', label: 'Shop', style: 'primary' },
      { id: 'bill:wallet', label: 'Wallet', style: 'secondary' },
      { id: 'bill:services', label: 'My Services', style: 'secondary' },
      { id: 'act:panel', label: 'Panel', style: 'secondary' },
      { id: 'act:servers:1', label: 'Servers', style: 'secondary' },
    ],
    footer:
      'Billing commands are open to everyone (verified account required). ' +
      'Panel-management, plan and billing-admin commands are admin-only ' +
      '(bot owners and configured admin roles). Credit: Its2Pawan',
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

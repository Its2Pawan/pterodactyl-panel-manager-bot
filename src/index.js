'use strict';
/**
 * Pterodactyl Panel Manager — Discord bot (Components V2)
 * Hybrid slash + "+" prefix commands. Credit: Its2Pawan
 */
require('dotenv').config();
const fs = require('fs');
const path = require('path');
const { Client, GatewayIntentBits, Partials, MessageFlags } = require('discord.js');
const { loadConfig } = require('./config');
const logger = require('./utils/logger');
const { PteroClient } = require('./ptero/client');
const { errorPanel } = require('./components/ui');
const { handleComponent, handleModal } = require('./handlers/interactions');
const store = require('./billing/store');
const currencyMod = require('./billing/currency');
const paymentsMod = require('./billing/payments');
const { startWebhookServer } = require('./billing/webhook');
const paymentPanels = require('./billing/payment-panels');
const paymentFlow = require('./billing/payment-flow');
const {
  handleBillingComponent,
  handleBillingModal,
} = require('./handlers/billing-interactions');

function loadCommands() {
  const dir = path.join(__dirname, 'commands');
  const commands = new Map();
  for (const file of fs.readdirSync(dir).filter((f) => f.endsWith('.js'))) {
    const mod = require(path.join(dir, file));
    const list = Array.isArray(mod) ? mod : [mod];
    for (const cmd of list) {
      if (!cmd || !cmd.name || typeof cmd.execute !== 'function') {
        logger.warn(`Skipping invalid command module: ${file}`);
        continue;
      }
      commands.set(cmd.name.toLowerCase(), cmd);
      for (const alias of cmd.aliases || []) commands.set(alias.toLowerCase(), cmd);
    }
  }
  return commands;
}

function makeCtx({ base, user, member, args, optionValues, reply, defer, source, interaction, message }) {
  return {
    ...base,
    user,
    member,
    args: args || [],
    source,
    interaction: interaction || null,
    message: message || null,
    channel: (interaction && interaction.channel) || (message && message.channel) || null,
    guild: (interaction && interaction.guild) || (message && message.guild) || null,
    options: {
      getString: (n) => (optionValues && optionValues[n] != null ? String(optionValues[n]) : null),
      getInteger: (n) => (optionValues && optionValues[n] != null ? parseInt(optionValues[n], 10) : null),
      getBoolean: (n) => {
        if (!optionValues || optionValues[n] == null) return null;
        if (typeof optionValues[n] === 'boolean') return optionValues[n];
        return ['true', '1', 'yes', 'on'].includes(String(optionValues[n]).toLowerCase());
      },
    },
    reply,
    defer,
  };
}

async function main() {
  let config;
  try {
    config = loadConfig();
  } catch (err) {
    logger.error(err.message);
    logger.error('Copy .env.example to .env and fill every required value, then run: npm start');
    process.exitCode = 1;
    return;
  }

  const ptero = new PteroClient(config);
  store.initStore(config.dbPath);
  currencyMod.ensureCurrencies();
  paymentsMod.ensurePayments();
  logger.info(`Billing database ready (${config.dbPath || 'data/billing.db'}). Default currency INR | ₹ unless admin changed it.`);
  const base = { config, ptero, store };
  const commands = loadCommands();
  logger.info(`Loaded ${new Set(commands.values()).size} commands.`);

  const client = new Client({
    intents: [
      GatewayIntentBits.Guilds,
      GatewayIntentBits.GuildMessages,
      GatewayIntentBits.MessageContent,
      GatewayIntentBits.DirectMessages,
    ],
    partials: [Partials.Channel],
  });
  base.client = client;

  // Optional payment webhook listener (polling via Check Payment
  // works without it when the host keeps ports closed).
  if (config.webhookPort) {
    const webhookServer = startWebhookServer({
      port: config.webhookPort,
      logger,
      onCredited: async (payment) => {
        try {
          const owner = store.getUserById(payment.userId ?? payment.user_id);
          if (!owner || !owner.discordId) return;
          const discordUser = await client.users.fetch(String(owner.discordId));
          if (!discordUser) return;
          await discordUser.send(paymentPanels.buildPaymentReceiptPanel({
            payment,
            amountDisplay: paymentFlow.fmt(
              payment.amountMinor ?? payment.amount_minor,
              payment.currency || 'INR',
            ),
            creditDisplay: paymentFlow.fmt(
              payment.creditMinor ?? payment.credit_minor,
              'INR',
            ),
            balanceDisplay: paymentFlow.balanceDisplay(owner.id),
          }));
        } catch (_) { /* DMs closed */ }
      },
    });
    if (webhookServer) {
      logger.info(`Payment webhook listener on port ${config.webhookPort} (/webhooks/razorpay|stripe|adyen|famgateway).`);
    }
  }

  client.once('ready', () => {
    logger.info(`Logged in as ${client.user.tag} — prefix "${config.prefix}", panel ${config.panelUrl}`);
    // Billing: suspend/expire services past their expiry (hourly).
    const checkExpiry = async () => {
      try {
        const expired = store.listExpiredServices(new Date().toISOString());
        for (const service of expired) {
          if (config.suspendOnExpiry && service.pteroServerId) {
            try { await ptero.suspendServer(service.pteroServerId); } catch (e) {
              logger.warn(`Expiry suspend failed for service ${service.id}: ${e.message}`);
            }
          }
          store.updateService(service.id, {
            status: config.suspendOnExpiry ? 'suspended' : 'expired',
          });
          try {
            const owner = store.getUserById(service.userId);
            if (owner) {
              const discordUser = await client.users.fetch(owner.discordId);
              await discordUser.send(
                `Your service **${service.serverName || service.id}** has expired. ` +
                `Use ${config.prefix}services to renew it with your wallet balance.`,
              );
            }
          } catch (_) { /* DMs closed */ }
        }
        if (expired.length) logger.info(`Expiry check: ${expired.length} service(s) expired.`);
      } catch (err) {
        logger.error('Expiry check error:', err);
      }
    };
    checkExpiry();
    setInterval(checkExpiry, 60 * 60 * 1000).unref();
  });

  client.on('interactionCreate', async (interaction) => {
    try {
      if (interaction.isChatInputCommand()) {
        const cmd = commands.get(interaction.commandName.toLowerCase());
        if (!cmd) return;
        const optionValues = {};
        for (const opt of cmd.options || []) {
          const v = interaction.options.get(opt.name)?.value;
          if (v != null) optionValues[opt.name] = v;
        }
        let deferred = false;
        const ctx = makeCtx({
          base,
          user: interaction.user,
          member: interaction.member,
          args: [],
          optionValues,
          source: 'slash',
          interaction,
          defer: async () => {
            if (!deferred && !interaction.replied) {
              deferred = true;
              await interaction.deferReply();
            }
          },
          reply: async (payload) => {
            if (interaction.deferred || interaction.replied) return interaction.editReply(payload);
            return interaction.reply(payload);
          },
        });
        await cmd.execute(ctx);
      } else if (interaction.isButton() || interaction.isStringSelectMenu()) {
        if ((interaction.customId || '').startsWith('bill:')) {
          await handleBillingComponent(interaction, base);
        } else {
          await handleComponent(interaction, base);
        }
      } else if (interaction.isModalSubmit()) {
        if ((interaction.customId || '').startsWith('bill:')) {
          await handleBillingModal(interaction, base);
        } else {
          await handleModal(interaction, base);
        }
      }
    } catch (err) {
      logger.error('Interaction error:', err);
      const payload = { ...errorPanel(`Something went wrong: ${err.message}`), flags: MessageFlags.IsComponentsV2 | MessageFlags.Ephemeral };
      try {
        if (interaction.deferred || interaction.replied) await interaction.followUp(payload);
        else await interaction.reply(payload);
      } catch (_) { /* interaction expired */ }
    }
  });

  client.on('messageCreate', async (message) => {
    try {
      if (message.author.bot) return;
      const prefix = config.prefix || '+';
      if (!message.content.startsWith(prefix)) return;
      const raw = message.content.slice(prefix.length).trim();
      if (!raw) return;
      const parts = raw.match(/(?:[^\s"]+|"[^"]*")+/g)?.map((p) => p.replace(/^"|"$/g, '')) || [];
      const name = (parts.shift() || '').toLowerCase();
      const cmd = commands.get(name);
      if (!cmd) return;
      const optionValues = {};
      (cmd.options || []).forEach((opt, i) => {
        if (parts[i] != null) {
          // Last string option swallows the rest (e.g. console command).
          optionValues[opt.name] = opt.type === 'string' && i === (cmd.options.length - 1)
            ? parts.slice(i).join(' ')
            : parts[i];
        }
      });
      const ctx = makeCtx({
        base,
        user: message.author,
        member: message.member,
        args: parts,
        optionValues,
        source: 'prefix',
        message,
        defer: async () => { try { await message.channel.sendTyping(); } catch (_) {} },
        reply: async (payload) => message.reply(payload),
      });
      await cmd.execute(ctx);
    } catch (err) {
      logger.error('Prefix command error:', err);
      try { await message.reply(errorPanel(`Something went wrong: ${err.message}`)); } catch (_) {}
    }
  });

  process.on('unhandledRejection', (err) => logger.error('Unhandled rejection:', err));
  await client.login(config.token);
}

if (require.main === module) {
  main().catch((err) => {
    logger.error('Fatal:', err);
    process.exitCode = 1;
  });
}

module.exports = { loadCommands, makeCtx, main };

'use strict';

/**
 * /plan — admin plan management (admin-only).
 *
 *   /plan action:list
 *   /plan action:create
 *   /plan action:edit   id:<planId>
 *   /plan action:toggle id:<planId>
 *   /plan action:delete id:<planId>
 *   +plan list | +plan create | +plan edit 3 | +plan toggle 3 | +plan delete 3
 *
 * Create/edit runs a 3-step modal wizard (Discord allows max 5 fields
 * per modal):
 *   step 1  bill:planModal[:<id>]    name, price, duration_days, description
 *   step 2  bill:planModal2[:<id>]   memory_mb, cpu_percent, disk_mb,
 *                                    databases, backups
 *   step 3  bill:planModal3[:<id>]   egg_id, nest_id, node_id,
 *                                    allocations, stock
 * Between steps the admin presses a Continue button
 * (bill:planstep2 / bill:planstep3) because a modal cannot open
 * another modal directly. Wizard state lives in the in-memory
 * `planSessions` Map keyed by admin Discord ID (15 minute TTL).
 *
 * Exports for the billing-interactions handler:
 *   planSessions, buildPlanModal(step, session), showPlanStep(interaction, step, ctxBase),
 *   handlePlanModal(interaction, ctxBase), handlePlanButton(interaction, ctxBase)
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

const { panel, errorPanel, successPanel, confirmPanel, truncate } = require('../components/ui');
const { assertAdmin } = require('../utils/permissions');
const {
  buildPlansAdminPanel,
  getStore,
  money,
  parseAmount,
  esc,
  pick,
  truthy,
  audit,
} = require('../billing/admin-panels');

const ACTIONS = ['create', 'list', 'edit', 'delete', 'toggle'];
const SESSION_TTL_MS = 15 * 60 * 1000;

/** In-memory wizard sessions: adminDiscordId -> {mode, planId, data, step, updatedAt} */
const planSessions = new Map();

function getSession(userId) {
  const session = planSessions.get(String(userId));
  if (!session) return null;
  if (Date.now() - session.updatedAt > SESSION_TTL_MS) {
    planSessions.delete(String(userId));
    return null;
  }
  return session;
}

function setSession(userId, session) {
  session.updatedAt = Date.now();
  planSessions.set(String(userId), session);
  return session;
}

// ------------------------------------------------------------ modal builders

function field(id, label, { value, placeholder, required = true, maxLength, paragraph = false } = {}) {
  const input = new TextInputBuilder()
    .setCustomId(id)
    .setLabel(truncate(label, 45))
    .setStyle(paragraph ? TextInputStyle.Paragraph : TextInputStyle.Short)
    .setRequired(required);
  if (value !== undefined && value !== null && String(value) !== '') {
    input.setValue(truncate(String(value), maxLength || 4000));
  }
  if (placeholder) input.setPlaceholder(truncate(placeholder, 100));
  if (maxLength) input.setMaxLength(maxLength);
  return new ActionRowBuilder().addComponents(input);
}

/** Minor units -> plain decimal string for the price field prefill. */
function priceText(minor) {
  if (minor === undefined || minor === null) return undefined;
  const value = Number(minor) / 100;
  return Number.isInteger(value) ? String(value) : value.toFixed(2);
}

/**
 * Build one wizard modal.
 * @param {1|2|3} step
 * @param {{mode?: string, planId?: number, data?: object}} session
 *        data holds camelCase plan fields collected so far / prefilled
 *        from the existing plan when editing.
 */
function buildPlanModal(step, session = {}) {
  const data = session.data || {};
  const planId = session.planId || null;
  const suffix = planId ? `:${planId}` : '';
  const verb = planId ? 'Edit Plan' : 'Create Plan';

  if (step === 1) {
    return new ModalBuilder()
      .setCustomId(`bill:planModal${suffix}`)
      .setTitle(`${verb} — Step 1/3: Basic`)
      .addComponents(
        field('name', 'Plan name', { value: data.name, placeholder: 'Starter', maxLength: 100 }),
        field('price', 'Price (e.g. 99 or 99.50)', {
          value: priceText(data.priceMinor),
          placeholder: '99',
          maxLength: 20,
        }),
        field('duration_days', 'Duration (days)', {
          value: data.durationDays ?? 30,
          placeholder: '30',
          maxLength: 10,
        }),
        field('description', 'Description (optional)', {
          value: data.description,
          placeholder: 'Perfect for small servers',
          required: false,
          maxLength: 500,
          paragraph: true,
        }),
      );
  }

  if (step === 2) {
    return new ModalBuilder()
      .setCustomId(`bill:planModal2${suffix}`)
      .setTitle(`${verb} — Step 2/3: Specs`)
      .addComponents(
        field('memory_mb', 'Memory (MB, 0 = unlimited)', { value: data.memoryMb ?? 1024, maxLength: 10 }),
        field('cpu_percent', 'CPU (%, 0 = unlimited)', { value: data.cpuPercent ?? 100, maxLength: 10 }),
        field('disk_mb', 'Disk (MB, 0 = unlimited)', { value: data.diskMb ?? 5120, maxLength: 10 }),
        field('databases', 'Databases', { value: data.databases ?? 0, maxLength: 10 }),
        field('backups', 'Backups', { value: data.backups ?? 0, maxLength: 10 }),
      );
  }

  return new ModalBuilder()
    .setCustomId(`bill:planModal3${suffix}`)
    .setTitle(`${verb} — Step 3/3: Infra`)
    .addComponents(
      field('egg_id', 'Egg ID', { value: data.eggId, placeholder: '1', maxLength: 10 }),
      field('nest_id', 'Nest ID', { value: data.nestId, placeholder: '1', maxLength: 10 }),
      field('node_id', 'Node ID', { value: data.nodeId, placeholder: '1', maxLength: 10 }),
      field('allocations', 'Allocations', { value: data.allocations ?? 1, maxLength: 10 }),
      field('stock', 'Stock (-1 = unlimited)', { value: data.stock ?? -1, maxLength: 10 }),
    );
}

/** Prefill wizard data from an existing plan row. */
function sessionDataFromPlan(plan) {
  return {
    name: pick(plan, 'name'),
    description: pick(plan, 'description') || '',
    priceMinor: pick(plan, 'priceMinor', 'price_minor'),
    durationDays: pick(plan, 'durationDays', 'duration_days'),
    memoryMb: pick(plan, 'memoryMb', 'memory_mb'),
    cpuPercent: pick(plan, 'cpuPercent', 'cpu_percent'),
    diskMb: pick(plan, 'diskMb', 'disk_mb'),
    databases: pick(plan, 'databases'),
    backups: pick(plan, 'backups'),
    allocations: pick(plan, 'allocations'),
    eggId: pick(plan, 'eggId', 'egg_id'),
    nestId: pick(plan, 'nestId', 'nest_id'),
    nodeId: pick(plan, 'nodeId', 'node_id'),
    stock: pick(plan, 'stock'),
  };
}

// --------------------------------------------------------------- validation

function parseIntField(raw, label, { min, required = true } = {}) {
  const text = String(raw ?? '').trim();
  if (text === '') {
    if (required) throw new Error(`${label} is required.`);
    return undefined;
  }
  if (!/^-?\d+$/.test(text)) throw new Error(`${label} must be a whole number.`);
  const value = parseInt(text, 10);
  if (min !== undefined && value < min) {
    throw new Error(`${label} must be ${min} or more.`);
  }
  return value;
}

function validateStep1(values) {
  const name = String(values.name || '').trim();
  if (!name) throw new Error('Plan name is required.');
  const priceMinor = parseAmount(values.price);
  if (priceMinor === null || priceMinor <= 0) {
    throw new Error('Price must be more than 0 (e.g. 99 or 99.50).');
  }
  const durationDays = parseIntField(values.duration_days, 'Duration (days)', { min: 1 });
  return {
    name: truncate(name, 100),
    priceMinor,
    durationDays,
    description: String(values.description || '').trim() || null,
  };
}

function validateStep2(values) {
  return {
    memoryMb: parseIntField(values.memory_mb, 'Memory (MB)', { min: 0 }),
    cpuPercent: parseIntField(values.cpu_percent, 'CPU (%)', { min: 0 }),
    diskMb: parseIntField(values.disk_mb, 'Disk (MB)', { min: 0 }),
    databases: parseIntField(values.databases, 'Databases', { min: 0 }),
    backups: parseIntField(values.backups, 'Backups', { min: 0 }),
  };
}

function validateStep3(values) {
  return {
    eggId: parseIntField(values.egg_id, 'Egg ID', { min: 1 }),
    nestId: parseIntField(values.nest_id, 'Nest ID', { min: 1 }),
    nodeId: parseIntField(values.node_id, 'Node ID', { min: 1 }),
    allocations: parseIntField(values.allocations, 'Allocations', { min: 0 }),
    // -1 means unlimited stock; 0 means sold out.
    stock: parseIntField(values.stock, 'Stock', { min: -1 }),
  };
}

// ------------------------------------------------------------------ replies

function ephemeral(payload) {
  return { ...payload, flags: (payload.flags || 0) | MessageFlags.Ephemeral };
}

async function replyInteraction(interaction, payload) {
  if (interaction.deferred || interaction.replied) return interaction.editReply(payload);
  return interaction.reply(payload);
}

function ctxFromInteraction(interaction, ctxBase = {}) {
  return {
    ...ctxBase,
    user: interaction.user,
    member: interaction.member,
    interaction,
    source: 'component',
    reply: (payload) => replyInteraction(interaction, payload),
    defer: async () => {
      if (!interaction.deferred && !interaction.replied) {
        await interaction.deferReply({ flags: MessageFlags.Ephemeral });
      }
    },
  };
}

function summaryText(data, config) {
  return [
    `**${esc(data.name || 'Plan')}** — ${money(data.priceMinor || 0, config)} / ${data.durationDays || '?'} days`,
    data.memoryMb !== undefined
      ? `RAM ${data.memoryMb} MB · CPU ${data.cpuPercent}% · Disk ${data.diskMb} MB · DB ${data.databases} · Backups ${data.backups}`
      : null,
    data.eggId !== undefined
      ? `Egg ${data.eggId} · Nest ${data.nestId} · Node ${data.nodeId} · Allocations ${data.allocations} · Stock ${data.stock < 0 ? 'unlimited' : data.stock}`
      : null,
  ].filter(Boolean).join('\n');
}

// -------------------------------------------------------- wizard entry points

/**
 * Show a wizard step modal on an interaction (button press).
 * Used for bill:plancreate, bill:planedit:<id>, bill:planstep2,
 * bill:planstep3. Must be the first response to the interaction.
 */
async function showPlanStep(interaction, step, ctxBase = {}, planId = null) {
  const ctx = ctxFromInteraction(interaction, ctxBase);
  if (!assertAdmin(ctx)) return false;
  const userId = interaction.user.id;
  let session = getSession(userId);

  if (step === 1) {
    // Fresh wizard: create, or edit prefilled from the existing plan.
    let data = {};
    if (planId) {
      const store = getStore(ctx);
      const plan = await store.getPlan(planId);
      if (!plan) {
        await replyInteraction(interaction, ephemeral(errorPanel(`Plan #${planId} was not found.`)));
        return false;
      }
      data = sessionDataFromPlan(plan);
    }
    session = setSession(userId, {
      mode: planId ? 'edit' : 'create',
      planId: planId || null,
      data,
      step: 1,
    });
  } else if (!session) {
    await replyInteraction(
      interaction,
      ephemeral(errorPanel('This plan wizard expired. Start again with `+plan create`.', 'Wizard Expired')),
    );
    return false;
  }

  session.step = step;
  setSession(userId, session);
  await interaction.showModal(buildPlanModal(step, session));
  return true;
}

/**
 * Handle a wizard modal submit:
 *   bill:planModal[:<id>] / bill:planModal2[:<id>] / bill:planModal3[:<id>]
 * Called by the billing-interactions handler.
 */
async function handlePlanModal(interaction, ctxBase = {}) {
  const ctx = ctxFromInteraction(interaction, ctxBase);
  if (!assertAdmin(ctx)) return false;

  const customId = String(interaction.customId || '');
  const match = customId.match(/^bill:planModal(2|3)?(?::(\d+))?$/);
  if (!match) return false;
  const step = match[1] ? parseInt(match[1], 10) : 1;
  const planId = match[2] ? parseInt(match[2], 10) : null;
  const userId = interaction.user.id;

  const value = (id) => {
    try {
      return String(interaction.fields.getTextInputValue(id) || '').trim();
    } catch {
      return '';
    }
  };

  let session = getSession(userId);
  if (!session || (planId && session.planId !== planId)) {
    session = setSession(userId, {
      mode: planId ? 'edit' : 'create',
      planId,
      data: {},
      step,
    });
  }

  try {
    if (step === 1) {
      Object.assign(session.data, validateStep1({
        name: value('name'),
        price: value('price'),
        duration_days: value('duration_days'),
        description: value('description'),
      }));
      session.step = 2;
      setSession(userId, session);
      await replyInteraction(interaction, ephemeral(panel({
        title: 'Plan Wizard — Step 1 Saved',
        body: `${summaryText(session.data, ctx.config)}\n\nNext: server specs.`,
        buttons: [
          { id: 'bill:planstep2', label: 'Continue: Specs', style: 'primary' },
          { id: 'bill:plancancel', label: 'Cancel', style: 'secondary' },
        ],
        footer: 'Step 1 of 3 done',
      })));
      return true;
    }

    if (step === 2) {
      Object.assign(session.data, validateStep2({
        memory_mb: value('memory_mb'),
        cpu_percent: value('cpu_percent'),
        disk_mb: value('disk_mb'),
        databases: value('databases'),
        backups: value('backups'),
      }));
      session.step = 3;
      setSession(userId, session);
      await replyInteraction(interaction, ephemeral(panel({
        title: 'Plan Wizard — Step 2 Saved',
        body: `${summaryText(session.data, ctx.config)}\n\nNext: egg / nest / node and stock.`,
        buttons: [
          { id: 'bill:planstep3', label: 'Continue: Infra', style: 'primary' },
          { id: 'bill:plancancel', label: 'Cancel', style: 'secondary' },
        ],
        footer: 'Step 2 of 3 done',
      })));
      return true;
    }

    // Step 3: validate everything, then create / update.
    Object.assign(session.data, validateStep3({
      egg_id: value('egg_id'),
      nest_id: value('nest_id'),
      node_id: value('node_id'),
      allocations: value('allocations'),
      stock: value('stock'),
    }));
    // Re-validate earlier steps in case the session was rebuilt.
    if (!session.data.name || !(session.data.priceMinor > 0) || !(session.data.durationDays > 0)) {
      throw new Error('Basic plan details are missing. Start again with `+plan create`.');
    }
    if (session.data.memoryMb === undefined) {
      throw new Error('Plan specs are missing. Start again with `+plan create`.');
    }

    const store = getStore(ctx);
    const data = { ...session.data };
    let saved;
    if (session.planId) {
      saved = await store.updatePlan(session.planId, data);
      if (!saved) saved = await store.getPlan(session.planId);
    } else {
      saved = await store.createPlan(data);
    }
    planSessions.delete(String(userId));

    const savedId = (saved && pick(saved, 'id')) || session.planId;
    await audit(
      ctx,
      session.planId
        ? `Plan #${savedId} "${data.name}" updated by <@${userId}>`
        : `Plan #${savedId} "${data.name}" created by <@${userId}> (${money(data.priceMinor, ctx.config)}/${data.durationDays}d)`,
    );
    await replyInteraction(interaction, ephemeral(successPanel(
      `Plan **#${savedId} ${esc(data.name)}** ${session.planId ? 'updated' : 'created'}.\n\n${summaryText(data, ctx.config)}`,
      session.planId ? 'Plan Updated' : 'Plan Created',
    )));
    return true;
  } catch (err) {
    await replyInteraction(interaction, ephemeral(errorPanel(err.message, 'Plan Wizard')));
    return true;
  }
}

/**
 * Handle plan buttons:
 *   bill:plancreate, bill:planlist, bill:planedit:<id>,
 *   bill:plantoggle:<id>, bill:plandelete:<id>,
 *   bill:plandeleteconfirm:<id>, bill:planstep2, bill:planstep3,
 *   bill:plancancel
 * Returns true when the custom ID belonged to this module.
 */
async function handlePlanButton(interaction, ctxBase = {}) {
  const customId = String(interaction.customId || '');
  if (!customId.startsWith('bill:plan')) return false;

  const ctx = ctxFromInteraction(interaction, ctxBase);
  if (!assertAdmin(ctx)) return true;
  const store = getStore(ctx);

  try {
    if (customId === 'bill:plancreate') {
      await showPlanStep(interaction, 1, ctxBase, null);
      return true;
    }
    if (customId === 'bill:planstep2') {
      await showPlanStep(interaction, 2, ctxBase);
      return true;
    }
    if (customId === 'bill:planstep3') {
      await showPlanStep(interaction, 3, ctxBase);
      return true;
    }
    if (customId === 'bill:plancancel') {
      planSessions.delete(String(interaction.user.id));
      await replyInteraction(interaction, ephemeral(successPanel('Plan wizard cancelled.', 'Cancelled')));
      return true;
    }
    if (customId === 'bill:planlist') {
      const plans = await store.listPlans({});
      await replyInteraction(interaction, ephemeral(buildPlansAdminPanel(plans, ctx.config)));
      return true;
    }

    const match = customId.match(/^bill:plan(edit|toggle|delete|deleteconfirm):(\d+)$/);
    if (!match) return false;
    const [, action, idText] = match;
    const planId = parseInt(idText, 10);

    if (action === 'edit') {
      await showPlanStep(interaction, 1, ctxBase, planId);
      return true;
    }

    const plan = await store.getPlan(planId);
    if (!plan) {
      await replyInteraction(interaction, ephemeral(errorPanel(`Plan #${planId} was not found.`)));
      return true;
    }
    const name = pick(plan, 'name') || 'Unnamed plan';

    if (action === 'toggle') {
      const active = truthy(pick(plan, 'active', 'isActive') ?? 1);
      await store.updatePlan(planId, { active: !active });
      await audit(ctx, `Plan #${planId} "${name}" ${active ? 'disabled' : 'enabled'} by <@${interaction.user.id}>`);
      const plans = await store.listPlans({});
      await replyInteraction(interaction, ephemeral(buildPlansAdminPanel(plans, ctx.config)));
      return true;
    }

    if (action === 'delete') {
      await replyInteraction(interaction, ephemeral(confirmPanel({
        title: 'Delete Plan?',
        body: `Delete plan **#${planId} ${esc(name)}** (${money(pick(plan, 'priceMinor', 'price_minor') || 0, ctx.config)})?\nExisting services on this plan are not deleted, but nobody will be able to buy it again.`,
        confirmId: `bill:plandeleteconfirm:${planId}`,
        cancelId: 'bill:planlist',
        confirmLabel: 'Delete plan',
        cancelLabel: 'Cancel',
      })));
      return true;
    }

    // deleteconfirm
    await store.deletePlan(planId);
    await audit(ctx, `Plan #${planId} "${name}" deleted by <@${interaction.user.id}>`);
    const plans = await store.listPlans({});
    await replyInteraction(interaction, ephemeral(buildPlansAdminPanel(plans, ctx.config)));
    return true;
  } catch (err) {
    await replyInteraction(interaction, ephemeral(errorPanel(err.message, 'Plans')));
    return true;
  }
}

// ------------------------------------------------------------------- command

module.exports = {
  name: 'plan',
  description: 'Admin: create, list, edit, toggle and delete billing plans',
  aliases: ['planadmin'],
  options: [
    { name: 'action', type: 'string', description: 'create | list | edit | delete | toggle', required: false },
    { name: 'id', type: 'integer', description: 'Plan ID (edit / delete / toggle)', required: false },
  ],
  // Exports for the billing-interactions handler.
  planSessions,
  buildPlanModal,
  showPlanStep,
  handlePlanModal,
  handlePlanButton,

  async execute(ctx) {
    if (!assertAdmin(ctx)) return;
    const store = getStore(ctx);

    const args = Array.isArray(ctx.args) ? ctx.args : [];
    const action = String(
      (args[0] || ctx.options.getString('action') || 'list'),
    ).trim().toLowerCase();
    const idFromArgs = args[1] !== undefined ? parseInt(args[1], 10) : null;
    const planId = Number.isInteger(idFromArgs) && idFromArgs > 0
      ? idFromArgs
      : ctx.options.getInteger('id');

    if (!ACTIONS.includes(action)) {
      await ctx.reply(errorPanel(
        `Unknown action \`${truncate(action, 40)}\`. Use one of: ${ACTIONS.map((a) => `\`${a}\``).join(', ')}.\nExample: \`+plan list\`, \`+plan create\`, \`+plan edit 3\`.`,
        'Plans — Usage',
      ));
      return;
    }

    try {
      if (action === 'list') {
        if (ctx.defer) await ctx.defer();
        const plans = await store.listPlans({});
        await ctx.reply(buildPlansAdminPanel(plans, ctx.config));
        return;
      }

      if (action === 'create' || action === 'edit') {
        if (action === 'edit' && (!Number.isInteger(planId) || planId <= 0)) {
          await ctx.reply(errorPanel('Give a plan ID, e.g. `+plan edit 3` or `/plan action:edit id:3`. See `+plan list`.'));
          return;
        }
        // Slash interactions can open the modal directly; prefix
        // messages cannot, so send a button that opens it.
        if (ctx.interaction && typeof ctx.interaction.showModal === 'function'
          && !ctx.interaction.replied && !ctx.interaction.deferred) {
          await showPlanStep(ctx.interaction, 1, ctx, action === 'edit' ? planId : null);
          return;
        }
        await ctx.reply(panel({
          title: action === 'edit' ? `Edit Plan #${planId}` : 'Create Plan',
          body: 'The plan wizard opens in a form (3 short steps: basic, specs, infra). Press the button to start.',
          buttons: [{
            id: action === 'edit' ? `bill:planedit:${planId}` : 'bill:plancreate',
            label: action === 'edit' ? 'Open edit form' : 'Open create form',
            style: 'primary',
          }],
          footer: 'Admin only',
        }));
        return;
      }

      // toggle / delete need a plan ID.
      if (!Number.isInteger(planId) || planId <= 0) {
        await ctx.reply(errorPanel(`Give a plan ID, e.g. \`+plan ${action} 3\`. See \`+plan list\`.`));
        return;
      }
      if (ctx.defer) await ctx.defer();
      const plan = await store.getPlan(planId);
      if (!plan) {
        await ctx.reply(errorPanel(`Plan #${planId} was not found. See \`+plan list\`.`));
        return;
      }
      const name = pick(plan, 'name') || 'Unnamed plan';

      if (action === 'toggle') {
        const active = truthy(pick(plan, 'active', 'isActive') ?? 1);
        await store.updatePlan(planId, { active: !active });
        await audit(ctx, `Plan #${planId} "${name}" ${active ? 'disabled' : 'enabled'} by <@${ctx.user.id}>`);
        const plans = await store.listPlans({});
        await ctx.reply(buildPlansAdminPanel(plans, ctx.config));
        return;
      }

      // delete: confirm first.
      await ctx.reply(confirmPanel({
        title: 'Delete Plan?',
        body: `Delete plan **#${planId} ${esc(name)}** (${money(pick(plan, 'priceMinor', 'price_minor') || 0, ctx.config)})?\nExisting services on this plan are not deleted, but nobody will be able to buy it again.`,
        confirmId: `bill:plandeleteconfirm:${planId}`,
        cancelId: 'bill:planlist',
        confirmLabel: 'Delete plan',
        cancelLabel: 'Cancel',
      }));
    } catch (err) {
      await ctx.reply(errorPanel(err.message, 'Plans'));
    }
  },
};

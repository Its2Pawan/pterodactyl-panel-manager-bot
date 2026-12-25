'use strict';

/**
 * Discord Components V2 UI helpers (discord.js v14).
 *
 * Every panel is a single Container with a black-and-white premium
 * look: a "## ⚫ Title" heading, a separator, body/field text
 * displays, optional media gallery, then select menus and button
 * rows (including link buttons). No accent colour is ever set on
 * the container, and no ANSI colour blocks are used — plain
 * Discord markdown only (headings, bold, inline code, blockquote,
 * separators, "-#" footer).
 *
 * Panels return a ready-to-send payload:
 *   { components: [ContainerBuilder], flags: MessageFlags.IsComponentsV2 }
 * so they can be passed straight to reply()/editReply()/send().
 */

const {
  ActionRowBuilder,
  ButtonBuilder,
  ButtonStyle,
  ContainerBuilder,
  MediaGalleryBuilder,
  MediaGalleryItemBuilder,
  MessageFlags,
  SeparatorBuilder,
  SeparatorSpacingSize,
  StringSelectMenuBuilder,
  TextDisplayBuilder,
} = require('discord.js');

/** Discord limits worth respecting so the API never rejects a panel. */
const LIMITS = {
  textDisplay: 4000,
  customId: 100,
  buttonLabel: 80,
  selectPlaceholder: 150,
  selectOption: 100,
  selectOptions: 25,
  buttonsPerRow: 5,
  codeBlock: 1800,
  mediaItems: 10,
  mediaDescription: 1024,
  url: 512,
};

const BUTTON_STYLES = {
  primary: ButtonStyle.Primary,
  secondary: ButtonStyle.Secondary,
  success: ButtonStyle.Success,
  danger: ButtonStyle.Danger,
};

/**
 * Truncate a string to at most `max` characters, ending with an
 * ellipsis when anything was cut. Null/undefined become ''.
 */
function truncate(str, max) {
  const text = str === null || str === undefined ? '' : String(str);
  if (!max || max <= 0) return '';
  if (text.length <= max) return text;
  if (max === 1) return '…';
  return text.slice(0, max - 1) + '…';
}

/**
 * Wrap text in a fenced code block. Backticks inside the text are
 * neutralised with a zero-width space so they cannot break out of
 * the fence, and the whole block is capped at 1800 characters.
 */
function codeBlock(str, lang = '') {
  const language = String(lang || '').replace(/[^a-zA-Z0-9_+-]/g, '');
  const safe = (str === null || str === undefined ? '' : String(str)).replace(
    /`/g,
    '`\u200b',
  );
  const overhead = language.length + 8; // ``` + lang + \n + \n + ```
  const body = truncate(safe, LIMITS.codeBlock - overhead);
  return '```' + language + '\n' + body + '\n```';
}

/** Resolve a style name ('primary' etc.) or pass a ButtonStyle through. */
function resolveButtonStyle(style) {
  if (typeof style === 'number') return style;
  const key = String(style || 'secondary').toLowerCase();
  return BUTTON_STYLES[key] !== undefined
    ? BUTTON_STYLES[key]
    : ButtonStyle.Secondary;
}

/**
 * Build a button.
 * @param {{id: string, label: string, style?: string, disabled?: boolean}} opts
 * @returns {ButtonBuilder}
 */
function btn({ id, customId, label, style, disabled } = {}) {
  return new ButtonBuilder()
    .setCustomId(truncate(id || customId || 'button', LIMITS.customId))
    .setLabel(truncate(label || 'Button', LIMITS.buttonLabel))
    .setStyle(resolveButtonStyle(style))
    .setDisabled(Boolean(disabled));
}

/** Only http(s) URLs may become link buttons / gallery media. */
function isHttpUrl(url) {
  if (!url || typeof url !== 'string') return false;
  if (url.length > LIMITS.url) return false;
  try {
    const parsed = new URL(url);
    return parsed.protocol === 'http:' || parsed.protocol === 'https:';
  } catch {
    return false;
  }
}

/**
 * Build a link button (ButtonStyle.Link, no customId).
 * Returns null for a missing/non-http(s) URL so callers can filter
 * it out instead of sending a payload Discord would reject.
 * @param {{label: string, url: string, disabled?: boolean}} opts
 * @returns {ButtonBuilder|null}
 */
function linkBtn({ label, url, disabled } = {}) {
  if (!isHttpUrl(url)) return null;
  return new ButtonBuilder()
    .setLabel(truncate(label || 'Open Link', LIMITS.buttonLabel))
    .setStyle(ButtonStyle.Link)
    .setURL(url)
    .setDisabled(Boolean(disabled));
}

/**
 * Build a media gallery from [{ url, description?, spoiler? }]
 * (plain URL strings are accepted too). Invalid entries are
 * dropped and the gallery is capped at 10 items.
 * Returns null when nothing valid remains.
 * @param {Array<{url: string, description?: string, spoiler?: boolean}|string>} media
 * @returns {MediaGalleryBuilder|null}
 */
function mediaGallery(media) {
  if (!Array.isArray(media)) return null;
  const items = [];
  for (const entry of media) {
    if (items.length >= LIMITS.mediaItems) break;
    const url = typeof entry === 'string' ? entry : entry && entry.url;
    if (!isHttpUrl(url)) continue;
    const item = new MediaGalleryItemBuilder().setURL(url);
    const description =
      entry && typeof entry === 'object' ? entry.description : null;
    if (description) {
      item.setDescription(truncate(description, LIMITS.mediaDescription));
    }
    if (entry && typeof entry === 'object' && entry.spoiler) {
      item.setSpoiler(true);
    }
    items.push(item);
  }
  if (items.length === 0) return null;
  return new MediaGalleryBuilder().addItems(items);
}

/**
 * Build a string select menu. Options are capped at 25 and every
 * label/value/description is truncated to Discord's 100-char limit.
 * @param {{id: string, placeholder?: string,
 *          options: Array<{label: string, value: string,
 *                          description?: string, default?: boolean}>}} opts
 * @returns {StringSelectMenuBuilder}
 */
function selectMenu({ id, customId, placeholder, options } = {}) {
  const menu = new StringSelectMenuBuilder().setCustomId(
    truncate(id || customId || 'select', LIMITS.customId),
  );

  if (placeholder) {
    menu.setPlaceholder(truncate(placeholder, LIMITS.selectPlaceholder));
  }

  const safeOptions = (Array.isArray(options) ? options : [])
    .slice(0, LIMITS.selectOptions)
    .map((option) => {
      const built = {
        label: truncate(option.label, LIMITS.selectOption) || 'Option',
        value: truncate(option.value, LIMITS.selectOption) || 'option',
      };
      if (option.description) {
        built.description = truncate(option.description, LIMITS.selectOption);
      }
      if (option.default) built.default = true;
      return built;
    });

  if (safeOptions.length > 0) menu.addOptions(safeOptions);
  return menu;
}

function textDisplay(content) {
  return new TextDisplayBuilder().setContent(
    truncate(content, LIMITS.textDisplay),
  );
}

/**
 * Build a Components V2 panel payload.
 *
 * @param {object} opts
 * @param {string} [opts.title]   Heading, rendered as "## ⚫ <title>".
 * @param {string} [opts.body]    Main body text (markdown).
 * @param {Array<{name: string, value: string}>} [opts.fields]
 * @param {Array<{id: string, label: string, style?: string, disabled?: boolean}>} [opts.buttons]
 * @param {Array<{label: string, url: string, disabled?: boolean}>} [opts.linkButtons]
 *        Link buttons (ButtonStyle.Link), rendered as their own
 *        row(s) before the normal buttons. Invalid URLs are skipped.
 * @param {Array<{url: string, description?: string, spoiler?: boolean}|string>} [opts.media]
 *        Media gallery inside the container, after body/fields.
 * @param {Array<{id: string, placeholder?: string, options: Array}>} [opts.selects]
 * @param {string} [opts.footer]  Small muted footer line.
 * @returns {{components: ContainerBuilder[], flags: number}}
 */
function panel({
  title,
  body,
  fields,
  buttons,
  linkButtons,
  media,
  selects,
  footer,
} = {}) {
  const container = new ContainerBuilder();
  // Intentionally no setAccentColor(): black-and-white premium look.

  if (title) {
    container.addTextDisplayComponents(textDisplay(`## ⚫ ${title}`));
    container.addSeparatorComponents(
      new SeparatorBuilder()
        .setDivider(true)
        .setSpacing(SeparatorSpacingSize.Small),
    );
  }

  if (body) {
    container.addTextDisplayComponents(textDisplay(body));
  }

  if (Array.isArray(fields)) {
    for (const field of fields) {
      if (!field) continue;
      const name = field.name ? `**${field.name}**` : '';
      const value =
        field.value === null || field.value === undefined
          ? ''
          : String(field.value);
      const content = [name, value].filter(Boolean).join('\n');
      if (content) container.addTextDisplayComponents(textDisplay(content));
    }
  }

  const gallery = mediaGallery(media);
  if (gallery) container.addMediaGalleryComponents(gallery);

  if (Array.isArray(selects)) {
    for (const select of selects) {
      if (!select) continue;
      container.addActionRowComponents(
        new ActionRowBuilder().addComponents(selectMenu(select)),
      );
    }
  }

  if (Array.isArray(linkButtons) && linkButtons.length > 0) {
    const valid = linkButtons.map((button) => linkBtn(button || {})).filter(Boolean);
    for (let i = 0; i < valid.length; i += LIMITS.buttonsPerRow) {
      container.addActionRowComponents(
        new ActionRowBuilder().addComponents(
          valid.slice(i, i + LIMITS.buttonsPerRow),
        ),
      );
    }
  }

  if (Array.isArray(buttons) && buttons.length > 0) {
    const valid = buttons.filter(Boolean);
    for (let i = 0; i < valid.length; i += LIMITS.buttonsPerRow) {
      const row = new ActionRowBuilder().addComponents(
        valid.slice(i, i + LIMITS.buttonsPerRow).map((button) => btn(button)),
      );
      container.addActionRowComponents(row);
    }
  }

  if (footer) {
    container.addTextDisplayComponents(textDisplay(`-# ${footer}`));
  }

  return {
    components: [container],
    flags: MessageFlags.IsComponentsV2,
  };
}

/** Error panel payload. */
function errorPanel(message, title = 'Error') {
  return panel({ title, body: message });
}

/** Success panel payload. */
function successPanel(message, title = 'Success') {
  return panel({ title, body: message });
}

/**
 * Confirmation panel with a danger confirm button and a secondary
 * cancel button.
 *
 * @param {{title?: string, body?: string, confirmId: string,
 *          cancelId: string, confirmLabel?: string, cancelLabel?: string}} opts
 */
function confirmPanel({
  title = 'Confirm',
  body,
  confirmId,
  cancelId,
  confirmLabel = 'Confirm',
  cancelLabel = 'Cancel',
} = {}) {
  return panel({
    title,
    body,
    buttons: [
      { id: confirmId, label: confirmLabel, style: 'danger' },
      { id: cancelId, label: cancelLabel, style: 'secondary' },
    ],
  });
}

module.exports = {
  panel,
  errorPanel,
  successPanel,
  confirmPanel,
  btn,
  linkBtn,
  linkButton: linkBtn,
  mediaGallery,
  selectMenu,
  truncate,
  codeBlock,
};

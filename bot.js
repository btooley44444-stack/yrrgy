/*
 * Forge — Discord server cloner, screenshot-to-server AI builder, template library
 * and management suite. Single-file discord.js v14 bot (Node 22.13+).
 *
 * Local:   npm install && npm start
 * Fly.io:  fly launch --no-deploy
 *          fly volumes create forge_data --size 1
 *          fly secrets set DISCORD_TOKEN=... ANTHROPIC_API_KEY=...
 *          (in fly.toml: mount forge_data at /data, set DATA_DIR=/data, auto_stop_machines = 'off',
 *           min_machines_running = 1, internal_port = 8080)  →  fly deploy
 *
 * Required Discord setup: enable the SERVER MEMBERS and MESSAGE CONTENT privileged intents
 * (Developer Portal → Bot), invite with Administrator, and drag the bot's role to the top.
 *
 * Env: DISCORD_TOKEN (required), DATA_DIR (default ./data), PORT (health check, default 8080).
 * Screenshot AI (pick one, set VISION_PROVIDER accordingly — default "anthropic"):
 *      VISION_PROVIDER=anthropic + ANTHROPIC_API_KEY   (console.anthropic.com)
 *      VISION_PROVIDER=openai    + OPENAI_API_KEY      (platform.openai.com)
 *      VISION_PROVIDER=gemini    + GEMINI_API_KEY      (aistudio.google.com — has a free tier)
 * See CONFIG below for the rest (model overrides, base URLs, etc).
 */
'use strict';

const fs = require('node:fs');
const path = require('node:path');
const http = require('node:http');
const crypto = require('node:crypto');
const { DatabaseSync } = require('node:sqlite');
const {
  Client, GatewayIntentBits, Partials, Events, REST, Routes, EmbedBuilder, ActionRowBuilder, ButtonBuilder,
  ButtonStyle, StringSelectMenuBuilder, ChannelSelectMenuBuilder, ModalBuilder, TextInputBuilder, TextInputStyle,
  ChannelType, PermissionsBitField, PermissionFlagsBits, MessageFlags, AttachmentBuilder, DiscordAPIError,
  GuildVerificationLevel, GuildDefaultMessageNotifications, GuildExplicitContentFilter, AuditLogEvent, OverwriteType,
} = require('discord.js');

// ============================================================================ CONFIG
const env = (k, d = '') => (process.env[k] ?? '').trim() || d;
const CONFIG = {
  token: env('DISCORD_TOKEN'),
  dataDir: env('DATA_DIR', path.join(__dirname, 'data')),
  visionProvider: env('VISION_PROVIDER', 'anthropic').toLowerCase(),
  anthropicKey: env('ANTHROPIC_API_KEY'),
  anthropicModel: env('ANTHROPIC_MODEL', 'claude-sonnet-5-5'),
  anthropicBase: env('ANTHROPIC_BASE_URL', 'https://api.anthropic.com'),
  openaiKey: env('OPENAI_API_KEY'),
  openaiModel: env('OPENAI_MODEL', 'gpt-4o'),
  openaiBase: env('OPENAI_BASE_URL', 'https://api.openai.com/v1'),
  geminiKey: env('GEMINI_API_KEY'),
  geminiModel: env('GEMINI_MODEL', 'gemini-2.0-flash'),
  geminiBase: env('GEMINI_BASE_URL', 'https://generativelanguage.googleapis.com/v1beta'),
  devGuildIds: env('DEV_GUILD_IDS').split(',').map((s) => s.trim()).filter((s) => /^\d+$/.test(s)),
  syncCommands: !['0', 'false', 'no', 'off'].includes(env('SYNC_COMMANDS', 'true').toLowerCase()),
  maxScreenshots: parseInt(env('MAX_SCREENSHOTS', '10'), 10) || 10,
  dbBackupHours: parseFloat(env('DB_BACKUP_INTERVAL_HOURS', '12')) || 0,
  dbBackupKeep: parseInt(env('DB_BACKUP_KEEP', '10'), 10) || 10,
  port: parseInt(env('PORT', '8080'), 10) || 8080,
  logLevel: env('LOG_LEVEL', 'info').toLowerCase(),
};
CONFIG.visionConfigured = () => {
  if (CONFIG.visionProvider === 'openai') return !!CONFIG.openaiKey;
  if (CONFIG.visionProvider === 'gemini') return !!CONFIG.geminiKey;
  return !!CONFIG.anthropicKey;
};

// ============================================================================ LOGGING
const SECRETS = () => [CONFIG.token, CONFIG.anthropicKey, CONFIG.openaiKey, CONFIG.geminiKey].filter((s) => s && s.length >= 8);
const TOKEN_RE = /[MN][A-Za-z\d_-]{23,25}\.[A-Za-z\d_-]{6}\.[A-Za-z\d_-]{27,40}/g;
function redact(text) {
  let out = String(text);
  for (const s of SECRETS()) out = out.split(s).join('[REDACTED]');
  return out.replace(TOKEN_RE, '[REDACTED-TOKEN]');
}
const LEVELS = { debug: 10, info: 20, warn: 30, error: 40 };
function logAt(level, scope, ...args) {
  if (LEVELS[level] < (LEVELS[CONFIG.logLevel] ?? 20)) return;
  const msg = args.map((a) => (a instanceof Error ? `${a.message}\n${a.stack}` : typeof a === 'string' ? a : JSON.stringify(a))).join(' ');
  const line = `${new Date().toISOString()} ${level.toUpperCase().padEnd(5)} ${scope.padEnd(12)} ${redact(msg)}`;
  (level === 'error' || level === 'warn' ? console.error : console.log)(line);
}
const log = {
  debug: (s, ...a) => logAt('debug', s, ...a), info: (s, ...a) => logAt('info', s, ...a),
  warn: (s, ...a) => logAt('warn', s, ...a), error: (s, ...a) => logAt('error', s, ...a),
};

// ============================================================================ DATABASE
const SCHEMA = `
CREATE TABLE IF NOT EXISTS guild_config (guild_id TEXT PRIMARY KEY, data TEXT NOT NULL, updated_at REAL NOT NULL);
CREATE TABLE IF NOT EXISTS user_prefs (user_id TEXT PRIMARY KEY, data TEXT NOT NULL);
CREATE TABLE IF NOT EXISTS mod_cases (id INTEGER PRIMARY KEY AUTOINCREMENT, guild_id TEXT NOT NULL, action TEXT NOT NULL,
  user_id TEXT NOT NULL, moderator_id TEXT NOT NULL, reason TEXT, duration_seconds INTEGER, created_at REAL NOT NULL);
CREATE INDEX IF NOT EXISTS idx_cases ON mod_cases (guild_id, user_id);
CREATE TABLE IF NOT EXISTS warnings (id INTEGER PRIMARY KEY AUTOINCREMENT, guild_id TEXT NOT NULL, user_id TEXT NOT NULL,
  moderator_id TEXT NOT NULL, reason TEXT, created_at REAL NOT NULL);
CREATE INDEX IF NOT EXISTS idx_warn ON warnings (guild_id, user_id);
CREATE TABLE IF NOT EXISTS backups (id INTEGER PRIMARY KEY AUTOINCREMENT, guild_id TEXT NOT NULL, name TEXT NOT NULL,
  created_by TEXT NOT NULL, created_at REAL NOT NULL, automatic INTEGER NOT NULL DEFAULT 0, blueprint TEXT NOT NULL);
CREATE TABLE IF NOT EXISTS templates (id INTEGER PRIMARY KEY AUTOINCREMENT, guild_id TEXT NOT NULL, name TEXT NOT NULL,
  description TEXT, created_by TEXT NOT NULL, created_at REAL NOT NULL, share_code TEXT UNIQUE, blueprint TEXT NOT NULL);
CREATE TABLE IF NOT EXISTS clone_jobs (id INTEGER PRIMARY KEY AUTOINCREMENT, guild_id TEXT NOT NULL, source TEXT NOT NULL,
  user_id TEXT NOT NULL, status TEXT NOT NULL, blueprint TEXT NOT NULL, options TEXT NOT NULL, state TEXT NOT NULL,
  error TEXT, progress_channel_id TEXT, progress_message_id TEXT, created_at REAL NOT NULL, updated_at REAL NOT NULL);
CREATE TABLE IF NOT EXISTS ic_sessions (guild_id TEXT NOT NULL, user_id TEXT NOT NULL, blueprint TEXT, questions TEXT,
  updated_at REAL NOT NULL, PRIMARY KEY (guild_id, user_id));
CREATE TABLE IF NOT EXISTS ic_images (id INTEGER PRIMARY KEY AUTOINCREMENT, guild_id TEXT NOT NULL, user_id TEXT NOT NULL,
  sha256 TEXT NOT NULL, dhash TEXT NOT NULL, filename TEXT NOT NULL, media_type TEXT NOT NULL, data BLOB NOT NULL, created_at REAL NOT NULL);
CREATE TABLE IF NOT EXISTS ticket_panels (id INTEGER PRIMARY KEY AUTOINCREMENT, guild_id TEXT NOT NULL, channel_id TEXT,
  message_id TEXT, data TEXT NOT NULL);
CREATE TABLE IF NOT EXISTS tickets (id INTEGER PRIMARY KEY AUTOINCREMENT, guild_id TEXT NOT NULL, number INTEGER NOT NULL,
  channel_id TEXT NOT NULL, owner_id TEXT NOT NULL, panel_id INTEGER, type_name TEXT, status TEXT NOT NULL, claimed_by TEXT,
  created_at REAL NOT NULL, closed_at REAL, close_reason TEXT);
CREATE INDEX IF NOT EXISTS idx_tickets ON tickets (channel_id);
CREATE TABLE IF NOT EXISTS embed_drafts (guild_id TEXT NOT NULL, user_id TEXT NOT NULL, name TEXT NOT NULL, data TEXT NOT NULL,
  updated_at REAL NOT NULL, PRIMARY KEY (guild_id, user_id, name));
CREATE TABLE IF NOT EXISTS custom_commands (guild_id TEXT NOT NULL, name TEXT NOT NULL, response TEXT NOT NULL,
  as_embed INTEGER NOT NULL DEFAULT 0, uses INTEGER NOT NULL DEFAULT 0, created_by TEXT NOT NULL, PRIMARY KEY (guild_id, name));
CREATE TABLE IF NOT EXISTS reaction_roles (guild_id TEXT NOT NULL, channel_id TEXT NOT NULL, message_id TEXT NOT NULL,
  emoji TEXT NOT NULL, role_id TEXT NOT NULL, PRIMARY KEY (message_id, emoji));
CREATE TABLE IF NOT EXISTS button_role_panels (id INTEGER PRIMARY KEY AUTOINCREMENT, guild_id TEXT NOT NULL, channel_id TEXT,
  message_id TEXT, data TEXT NOT NULL);
CREATE TABLE IF NOT EXISTS levels (guild_id TEXT NOT NULL, user_id TEXT NOT NULL, xp INTEGER NOT NULL DEFAULT 0,
  level INTEGER NOT NULL DEFAULT 0, messages INTEGER NOT NULL DEFAULT 0, last_xp_at REAL NOT NULL DEFAULT 0, PRIMARY KEY (guild_id, user_id));
CREATE TABLE IF NOT EXISTS level_rewards (guild_id TEXT NOT NULL, level INTEGER NOT NULL, role_id TEXT NOT NULL,
  PRIMARY KEY (guild_id, level, role_id));
CREATE TABLE IF NOT EXISTS reminders (id INTEGER PRIMARY KEY AUTOINCREMENT, user_id TEXT NOT NULL, guild_id TEXT, channel_id TEXT,
  message TEXT NOT NULL, due_at REAL NOT NULL, created_at REAL NOT NULL);
CREATE TABLE IF NOT EXISTS schedules (id INTEGER PRIMARY KEY AUTOINCREMENT, guild_id TEXT NOT NULL, channel_id TEXT NOT NULL,
  content TEXT NOT NULL, as_embed INTEGER NOT NULL DEFAULT 1, next_run REAL NOT NULL, interval_seconds INTEGER NOT NULL DEFAULT 0,
  created_by TEXT NOT NULL, enabled INTEGER NOT NULL DEFAULT 1);
CREATE TABLE IF NOT EXISTS polls (id INTEGER PRIMARY KEY AUTOINCREMENT, guild_id TEXT NOT NULL, channel_id TEXT NOT NULL,
  message_id TEXT, author_id TEXT NOT NULL, question TEXT NOT NULL, options TEXT NOT NULL, ends_at REAL, closed INTEGER NOT NULL DEFAULT 0);
CREATE TABLE IF NOT EXISTS poll_votes (poll_id INTEGER NOT NULL, user_id TEXT NOT NULL, option_index INTEGER NOT NULL,
  PRIMARY KEY (poll_id, user_id));
`;

const DEFAULT_CONFIG = {
  welcome: { enabled: false, channel_id: null, message: 'Welcome {mention} to **{server}**! You are member #{count}.', embed: true, image: true, dm: false },
  goodbye: { enabled: false, channel_id: null, message: '**{user}** has left **{server}**. We now have {count} members.', embed: true },
  autoroles: { humans: [], bots: [] },
  logs: {
    channel_id: null,
    events: {
      member_join: true, member_leave: true, message_edit: true, message_delete: true, role_changes: true, member_roles: true,
      channel_changes: true, bans: true, kicks: true, moderation: true, server_changes: true,
    },
  },
  automod: {
    enabled: false, log_channel_id: null, exempt_roles: [], exempt_channels: [],
    antispam: { enabled: false, max_messages: 6, per_seconds: 5, action: 'timeout', timeout_minutes: 5 },
    antilink: { enabled: false, allow_domains: [], action: 'delete', timeout_minutes: 5 },
    antiinvite: { enabled: false, action: 'delete', timeout_minutes: 5 },
    badwords: { enabled: false, words: [], action: 'delete', timeout_minutes: 5 },
    mentions: { enabled: false, max_mentions: 6, action: 'timeout', timeout_minutes: 10 },
    caps: { enabled: false, min_length: 12, max_percent: 75, action: 'delete', timeout_minutes: 5 },
  },
  antiraid: { enabled: false, joins: 8, per_seconds: 15, action: 'lockdown', min_account_age_days: 0, alert_channel_id: null, active_until: 0, prev: null },
  levels: {
    enabled: false, xp_min: 15, xp_max: 25, cooldown_seconds: 60, multiplier: 1, announce: true, announce_channel_id: null,
    message: '{mention} reached **level {level}**!', no_xp_channels: [], stack_rewards: true,
  },
  tickets: { log_channel_id: null, transcript_channel_id: null, max_open_per_user: 1, counter: 0, dm_transcript: true },
  custom_commands: { prefix: '!', enabled: true },
  backups: { auto_enabled: false, interval_hours: 24, keep: 7, last_run: 0 },
  moderation: { dm_on_action: true },
};
const DEFAULT_PREFS = { levelup_ping: true, dm_transcripts: true, dm_mod_notices: true };

const clone = (o) => JSON.parse(JSON.stringify(o));
function deepMerge(base, over) {
  const out = clone(base);
  for (const [k, v] of Object.entries(over || {})) {
    if (v && typeof v === 'object' && !Array.isArray(v) && out[k] && typeof out[k] === 'object' && !Array.isArray(out[k])) out[k] = deepMerge(out[k], v);
    else out[k] = v;
  }
  return out;
}
const now = () => Date.now() / 1000;

class Store {
  constructor(file) {
    this.file = file;
    if (file !== ':memory:') fs.mkdirSync(path.dirname(file), { recursive: true });
    this.db = new DatabaseSync(file);
    this.db.exec('PRAGMA journal_mode=WAL; PRAGMA busy_timeout=5000;');
    this.db.exec(SCHEMA);
    this.stmts = new Map();
    this.cfgCache = new Map();
  }
  st(sql) {
    let s = this.stmts.get(sql);
    if (!s) { s = this.db.prepare(sql); this.stmts.set(sql, s); }
    return s;
  }
  run(sql, ...p) { return this.st(sql).run(...p); }
  insert(sql, ...p) { return Number(this.st(sql).run(...p).lastInsertRowid); }
  get(sql, ...p) { const r = this.st(sql).get(...p); return r ? { ...r } : null; }
  all(sql, ...p) { return this.st(sql).all(...p).map((r) => ({ ...r })); }
  val(sql, ...p) { const r = this.get(sql, ...p); return r ? Object.values(r)[0] : null; }
  config(gid) {
    if (!this.cfgCache.has(gid)) {
      const row = this.get('SELECT data FROM guild_config WHERE guild_id = ?', gid);
      this.cfgCache.set(gid, deepMerge(DEFAULT_CONFIG, row ? JSON.parse(row.data) : {}));
    }
    return clone(this.cfgCache.get(gid));
  }
  saveConfig(gid, data) {
    this.cfgCache.set(gid, clone(data));
    this.run('INSERT INTO guild_config (guild_id, data, updated_at) VALUES (?, ?, ?) ON CONFLICT (guild_id) DO UPDATE SET data = excluded.data, updated_at = excluded.updated_at',
      gid, JSON.stringify(data), now());
  }
  updateConfig(gid, section, values) {
    const cfg = this.config(gid);
    for (const [k, v] of Object.entries(values)) if (v !== undefined && v !== null) cfg[section][k] = v;
    this.saveConfig(gid, cfg);
    return cfg;
  }
  prefs(uid) {
    const row = this.get('SELECT data FROM user_prefs WHERE user_id = ?', uid);
    return deepMerge(DEFAULT_PREFS, row ? JSON.parse(row.data) : {});
  }
  savePrefs(uid, data) {
    this.run('INSERT INTO user_prefs (user_id, data) VALUES (?, ?) ON CONFLICT (user_id) DO UPDATE SET data = excluded.data', uid, JSON.stringify(data));
  }
  backupFile(dir, keep) {
    if (this.file === ':memory:') return null;
    fs.mkdirSync(dir, { recursive: true });
    const stamp = new Date().toISOString().replace(/[-:]/g, '').replace(/\..+/, '').replace('T', '-');
    const dest = path.join(dir, `forge-${stamp}.db`);
    if (fs.existsSync(dest)) fs.unlinkSync(dest);
    this.db.exec(`VACUUM INTO '${dest.replace(/'/g, "''")}'`);
    const files = fs.readdirSync(dir).filter((f) => /^forge-\d{8}-\d{6}\.db$/.test(f)).sort();
    for (const f of files.slice(0, Math.max(0, files.length - keep))) { try { fs.unlinkSync(path.join(dir, f)); } catch { /* ignore */ } }
    return dest;
  }
  close() { try { this.db.close(); } catch { /* ignore */ } }
}

// ============================================================================ THEME
const T = {
  BRAND: 'Forge', ACCENT: 0x5b8def, CHARCOAL: 0x2b2d31, BLACK: 0x111214, WHITE: 0xf2f3f5,
  SUCCESS: 0x3ba55d, WARNING: 0xe0a93b, ERROR: 0xe5484d, ON: '🟢', OFF: '⚫', WARN: '🟡', ERR: '🔴',
};
function trunc(s, n) { s = String(s ?? ''); return s.length <= n ? s : `${s.slice(0, n - 1)}…`; }
function panel(title, desc, color = T.ACCENT) {
  const e = new EmbedBuilder().setColor(color);
  if (title) e.setTitle(trunc(title, 256));
  if (desc) e.setDescription(trunc(desc, 4096));
  return e;
}
const okEmbed = (d, t) => panel(t, `**✓**  ${d}`, T.SUCCESS);
const errEmbed = (d, t) => panel(t, `**✕**  ${d}`, T.ERROR);
const warnEmbed = (d, t) => panel(t, `**!**  ${d}`, T.WARNING);
function foot(e, text) { e.setFooter({ text: T.BRAND + (text ? `  •  ${text}` : '') }).setTimestamp(new Date()); return e; }
function field(e, name, value, inline = true) {
  if ((e.data.fields?.length ?? 0) >= 25) return e;
  e.addFields({ name: trunc(name || '​', 256), value: trunc(value || '—', 1024), inline });
  return e;
}
function bar(done, total, width = 18) {
  total = Math.max(total, 1);
  const r = Math.min(Math.max(done / total, 0), 1);
  const f = Math.round(r * width);
  return `\`${'█'.repeat(f)}${'░'.repeat(width - f)}\` **${(r * 100).toFixed(1)}%**`;
}
const status = (on) => (on ? `${T.ON} On` : `${T.OFF} Off`);
function chunk(lines, limit = 1000) {
  const out = []; let cur = '';
  for (let l of lines) {
    l = trunc(l, limit);
    if (cur.length + l.length + 1 > limit) { out.push(cur); cur = l; } else cur = cur ? `${cur}\n${l}` : l;
  }
  if (cur) out.push(cur);
  return out.length ? out : ['—'];
}

// ============================================================================ UTILS
class UserError extends Error {}
function parseDuration(text) {
  text = String(text || '').trim().toLowerCase();
  if (!text) throw new UserError('Please give a duration such as `10m`, `2h` or `1d12h`.');
  if (/^\d+$/.test(text)) return parseInt(text, 10) * 60;
  const units = { w: 604800, d: 86400, h: 3600, m: 60, s: 1 };
  let total = 0; let consumed = 0;
  for (const m of text.matchAll(/(\d+)\s*([wdhms])/g)) { total += parseInt(m[1], 10) * units[m[2]]; consumed += m[0].replace(/\s/g, '').length; }
  if (total <= 0 || consumed < text.replace(/\s/g, '').length) throw new UserError(`\`${text}\` isn't a valid duration. Try \`10m\`, \`2h\`, \`1d12h\` or \`1w\`.`);
  return total;
}
function fmtDuration(sec) {
  sec = Math.floor(sec); if (sec <= 0) return '0s';
  const parts = [];
  for (const [u, s] of [['w', 604800], ['d', 86400], ['h', 3600], ['m', 60], ['s', 1]]) if (sec >= s) { parts.push(`${Math.floor(sec / s)}${u}`); sec %= s; }
  return parts.slice(0, 3).join(' ');
}
function parseColor(text, def = null) {
  if (!text) return def;
  let raw = String(text).trim().toLowerCase().replace(/^#/, '').replace(/^0x/, '');
  const named = { blue: 0x5b8def, black: 0x111214, charcoal: 0x2b2d31, white: 0xf2f3f5, red: 0xe5484d, green: 0x3ba55d,
    yellow: 0xe0a93b, purple: 0x8b5cf6, pink: 0xec4899, orange: 0xf97316, gray: 0x6b7280, grey: 0x6b7280 };
  if (named[raw] !== undefined) return named[raw];
  if (/^[0-9a-f]{3}$/.test(raw)) raw = raw.split('').map((c) => c + c).join('');
  if (/^[0-9a-f]{6}$/.test(raw)) return parseInt(raw, 16);
  throw new UserError(`\`${text}\` isn't a valid colour. Use a hex code like \`#5B8DEF\` or a name like \`blue\`.`);
}
function parseMessageLink(link) {
  const m = /channels\/(\d+)\/(\d+)\/(\d+)/.exec(link || '');
  if (!m) throw new UserError("That isn't a valid server message link. Right-click a message → **Copy Message Link**.");
  return { guildId: m[1], channelId: m[2], messageId: m[3] };
}
function fill(tpl, user, guild, extra = {}) {
  const vals = {
    user: user.displayName ?? user.globalName ?? user.username, username: user.username ?? user.user?.username,
    mention: `<@${user.id}>`, user_id: user.id, server: guild?.name ?? '', count: guild?.memberCount ?? 0, ...extra,
  };
  return String(tpl || '').replace(/\{(\w+)\}/g, (m, k) => (k in vals ? String(vals[k]) : m));
}
function canModerate(actor, target) {
  const g = actor.guild;
  if (target.id === g.ownerId) return "You can't take action against the server owner.";
  if (actor.id === target.id) return "You can't use this on yourself.";
  if (actor.id !== g.ownerId && actor.roles.highest.comparePositionTo(target.roles.highest) <= 0) return `${target} has a role equal to or higher than yours.`;
  if (g.members.me.roles.highest.comparePositionTo(target.roles.highest) <= 0) return `My highest role must be above ${target}'s highest role.`;
  return null;
}
function botCanManageRole(guild, role) {
  if (role.id === guild.id || role.managed) return `${role} is managed by Discord or an integration and can't be assigned.`;
  if (guild.members.me.roles.highest.comparePositionTo(role) <= 0) return `${role} is above my highest role. Move my role higher in **Server Settings → Roles**.`;
  return null;
}
function describeApiError(e) {
  if (e instanceof DiscordAPIError) {
    if (e.status === 403) return "I'm missing the Discord permission needed for this (or the target is above my highest role).";
    if (e.status === 404) return 'That item no longer exists — it may have been deleted.';
    return `Discord rejected the request (${e.status}): ${trunc(e.message, 300)}`;
  }
  return `Unexpected error (${e?.name || 'Error'}).`;
}
async function safeCall(fn, label = 'API call', retries = 3) {
  let delay = 1500;
  for (let attempt = 1; ; attempt++) {
    try { return await fn(); } catch (e) {
      const transient = (e instanceof DiscordAPIError && e.status >= 500) || ['ECONNRESET', 'ETIMEDOUT', 'UND_ERR_SOCKET'].includes(e?.code) || e?.name === 'AbortError';
      if (!transient || attempt >= retries) throw e;
      log.warn('api', `${label} failed (${e.status || e.code || e.name}), retry ${attempt}/${retries}`);
      await sleep(delay); delay *= 2;
    }
  }
}
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const ts = (sec, style = 'R') => `<t:${Math.floor(sec)}:${style}>`;
const PERM = PermissionFlagsBits;
const hasPerm = (member, ...perms) => !!member?.permissions && perms.every((p) => member.permissions.has(p));
function requirePerm(ix, perm, label) {
  if (!hasPerm(ix.member, perm)) throw new UserError(`You need the **${label}** permission to use this.`);
}
function requireAdmin(ix) {
  if (!(ix.member && (ix.member.permissions.has(PERM.Administrator) || ix.user.id === ix.guild.ownerId)))
    throw new UserError('You need the **Administrator** permission in this server to build or restore its layout.');
}
function requireBotPerm(guild, perm, label) {
  if (!guild.members.me.permissions.has(perm)) throw new UserError(`I need the **${label}** permission to do that.`);
}

// ============================================================================ UI SESSIONS
// Ephemeral interactive panels keep their state here. Component custom IDs look like
// "s:<sessionId>:<action>"; persistent components (tickets, polls, role buttons) use their own prefixes.
const sessions = new Map();
const SESSION_TTL = 30 * 60 * 1000;
function newSession(ownerId, data) {
  const id = crypto.randomBytes(5).toString('hex');
  sessions.set(id, { id, ownerId, created: Date.now(), ...data });
  for (const [k, s] of sessions) if (Date.now() - s.created > SESSION_TTL) sessions.delete(k);
  return sessions.get(id);
}
const sid = (s, action) => `s:${s.id}:${action}`;
const ephemeral = { flags: MessageFlags.Ephemeral };
async function respond(ix, payload, { ephemeralReply = true } = {}) {
  const p = { ...payload };
  if (ephemeralReply) p.flags = MessageFlags.Ephemeral;
  if (ix.deferred || ix.replied) return ix.followUp(p);
  return ix.reply(p);
}
const ok = (ix, text, eph = true) => respond(ix, { embeds: [okEmbed(text)] }, { ephemeralReply: eph });
const fail = (ix, text) => respond(ix, { embeds: [errEmbed(text)] });
function btn(customId, label, style = ButtonStyle.Secondary, { emoji, disabled } = {}) {
  const b = new ButtonBuilder().setCustomId(customId).setLabel(trunc(label, 80)).setStyle(style).setDisabled(!!disabled);
  if (emoji) b.setEmoji(emoji);
  return b;
}
const row = (...items) => new ActionRowBuilder().addComponents(...items);
function modal(customId, title, inputs) {
  const m = new ModalBuilder().setCustomId(customId).setTitle(trunc(title, 45));
  for (const i of inputs) {
    const t = new TextInputBuilder().setCustomId(i.id).setLabel(trunc(i.label, 45))
      .setStyle(i.long ? TextInputStyle.Paragraph : TextInputStyle.Short).setRequired(!!i.required).setMaxLength(i.max || 100);
    if (i.value) t.setValue(trunc(String(i.value), i.max || 100));
    m.addComponents(row(t));
  }
  return m;
}
// Confirmation flow: returns via callback when the user presses Confirm.
async function confirmFlow(ix, embed, onConfirm, { label = 'Confirm', danger = false } = {}) {
  const s = newSession(ix.user.id, { kind: 'confirm', onConfirm });
  const comps = [row(btn(sid(s, 'yes'), label, danger ? ButtonStyle.Danger : ButtonStyle.Primary), btn(sid(s, 'no'), 'Cancel'))];
  return respond(ix, { embeds: [embed], components: comps });
}
// Paginated embeds
async function paginate(ix, pages, { eph = true } = {}) {
  if (pages.length <= 1) return respond(ix, { embeds: [pages[0] || panel(null, 'Nothing to show.', T.CHARCOAL)] }, { ephemeralReply: eph });
  const s = newSession(ix.user.id, { kind: 'pager', pages, index: 0 });
  return respond(ix, { embeds: [pages[0]], components: pagerRow(s) }, { ephemeralReply: eph });
}
function pagerRow(s) {
  const last = s.pages.length - 1;
  return [row(btn(sid(s, 'first'), '«', ButtonStyle.Secondary, { disabled: s.index === 0 }),
    btn(sid(s, 'prev'), '‹', ButtonStyle.Secondary, { disabled: s.index === 0 }),
    btn(sid(s, 'noop'), `${s.index + 1} / ${s.pages.length}`, ButtonStyle.Primary, { disabled: true }),
    btn(sid(s, 'next'), '›', ButtonStyle.Secondary, { disabled: s.index >= last }),
    btn(sid(s, 'last'), '»', ButtonStyle.Secondary, { disabled: s.index >= last }))];
}

// ============================================================================ BLUEPRINT
// A blueprint is a JSON description of a server's structure. Roles/channels reference each
// other through stable string keys, never Discord IDs. Permission bitfields are decimal strings.
const CHANNEL_TYPES = ['text', 'voice', 'announcement', 'forum', 'stage'];
const TYPE_ICONS = { text: '#', voice: '🔊', announcement: '📢', forum: '💬', stage: '🎙️' };
const EVERYONE = '@everyone';
const VIEW = PERM.ViewChannel;
const LIMITS = { roles: 250, channels: 500, perCategory: 50 };

const normName = (s) => String(s ?? '').normalize('NFKC').toLowerCase().trim();
function slug(s) {
  const a = String(s ?? '').normalize('NFKD').replace(/[^\x00-\x7f]/g, '').toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '');
  return a.slice(0, 40) || 'item';
}
const bigStr = (v) => { try { return BigInt(v ?? 0).toString(); } catch { return '0'; } };
const familyOf = (t) => ({ voice: 'voice', stage: 'voice', forum: 'forum' }[t] || 'text');

function* iterChannels(bp) {
  for (const ch of bp.uncategorized) yield [null, ch];
  for (const cat of bp.categories) for (const ch of cat.channels) yield [cat, ch];
}
function findChannel(bp, key) { for (const [cat, ch] of iterChannels(bp)) if (ch.key === key) return [cat, ch]; return null; }
const findCategory = (bp, key) => bp.categories.find((c) => c.key === key) || null;
const roleByKey = (bp, key) => bp.roles.find((r) => r.key === key) || null;

function normOverwrites(list) {
  return (Array.isArray(list) ? list : []).filter((o) => o && o.target).map((o) => ({ target: String(o.target), allow: bigStr(o.allow), deny: bigStr(o.deny) }));
}
function normChannel(raw) {
  if (!raw || !String(raw.name ?? '').trim()) throw new UserError('Every channel in a blueprint needs a name.');
  let type = String(raw.type || 'text').toLowerCase();
  if (!CHANNEL_TYPES.includes(type)) type = { news: 'announcement', media: 'forum' }[type] || 'text';
  return {
    key: String(raw.key || ''), name: String(raw.name).slice(0, 100), type,
    topic: raw.topic ? String(raw.topic).slice(0, 1024) : null, nsfw: !!raw.nsfw,
    slowmode: Math.max(0, Math.min(21600, parseInt(raw.slowmode, 10) || 0)),
    bitrate: raw.bitrate ? parseInt(raw.bitrate, 10) : null, user_limit: Math.max(0, Math.min(99, parseInt(raw.user_limit, 10) || 0)),
    rtc_region: raw.rtc_region || null, synced: raw.synced !== false, overwrites: normOverwrites(raw.overwrites),
    forum_tags: (raw.forum_tags || []).filter((t) => t && t.name).slice(0, 20).map((t) => ({ name: String(t.name).slice(0, 20), emoji: t.emoji || null, moderated: !!t.moderated })),
    default_reaction: raw.default_reaction || null,
  };
}
function normalizeBlueprint(data) {
  if (!data || typeof data !== 'object') throw new UserError('Blueprint must be a JSON object.');
  const bp = {
    version: 1, name: String(data.name || 'Untitled server').slice(0, 100), icon_url: data.icon_url || null,
    roles: (data.roles || []).filter((r) => r && String(r.name ?? '').trim()).map((r) => ({
      key: String(r.key || ''), name: String(r.name).slice(0, 100), color: (parseInt(r.color, 10) || 0) & 0xffffff, hoist: !!r.hoist,
      mentionable: !!r.mentionable, permissions: bigStr(r.permissions), is_default: !!r.is_default,
    })),
    categories: (data.categories || []).map((c) => {
      if (!c || !String(c.name ?? '').trim()) throw new UserError('Every category in a blueprint needs a name.');
      return { key: String(c.key || ''), name: String(c.name).slice(0, 100), overwrites: normOverwrites(c.overwrites), channels: (c.channels || []).map(normChannel) };
    }),
    uncategorized: (data.uncategorized || []).map(normChannel),
    emojis: (data.emojis || []).filter((e) => e && e.name && e.url).map((e) => ({ name: String(e.name).slice(0, 32), url: String(e.url), animated: !!e.animated })),
    stickers: (data.stickers || []).filter((s) => s && s.name && s.url).map((s) => ({ name: String(s.name).slice(0, 30), url: String(s.url),
      emoji: s.emoji || '⭐', description: String(s.description || '').slice(0, 100), format: s.format || 'png' })),
    settings: { ...(data.settings || {}) }, meta: { ...(data.meta || {}) },
  };
  ensureKeys(bp);
  validateBlueprint(bp);
  return bp;
}
function ensureKeys(bp) {
  const seen = new Set([EVERYONE]);
  const unique = (base) => { let k = base; let i = 2; while (seen.has(k)) k = `${base}-${i++}`; seen.add(k); return k; };
  for (const r of bp.roles) r.key = r.is_default ? EVERYONE : unique(r.key && r.key !== EVERYONE ? r.key : `role-${slug(r.name)}`);
  for (const c of bp.categories) c.key = unique(c.key || `cat-${slug(c.name)}`);
  for (const [, ch] of iterChannels(bp)) ch.key = unique(ch.key || `ch-${slug(ch.name)}`);
}
function counts(bp) {
  const c = { roles: bp.roles.filter((r) => !r.is_default).length, categories: bp.categories.length, channels: 0,
    text: 0, voice: 0, announcement: 0, forum: 0, stage: 0, emojis: bp.emojis.length, stickers: bp.stickers.length, overwrites: 0 };
  for (const cat of bp.categories) c.overwrites += cat.overwrites.length;
  for (const [, ch] of iterChannels(bp)) { c.channels++; c[ch.type]++; c.overwrites += ch.overwrites.length; }
  return c;
}
function validateBlueprint(bp) {
  const c = counts(bp);
  if (c.channels + c.categories > LIMITS.channels) throw new UserError(`Discord allows at most ${LIMITS.channels} channels and categories per server.`);
  if (c.roles > LIMITS.roles) throw new UserError(`Discord allows at most ${LIMITS.roles} roles per server.`);
  for (const cat of bp.categories) if (cat.channels.length > LIMITS.perCategory) throw new UserError(`Category **${cat.name}** has more than ${LIMITS.perCategory} channels.`);
  const keys = new Set([...bp.roles.map((r) => r.key), EVERYONE]);
  const warnings = [];
  for (const owner of [...bp.categories, ...[...iterChannels(bp)].map(([, ch]) => ch)]) {
    for (const o of owner.overwrites) if (!keys.has(o.target)) warnings.push(`An overwrite on **${owner.name}** references an unknown role and will be skipped.`);
  }
  return warnings;
}
function treeLines(bp) {
  const lines = bp.uncategorized.map((ch) => `${TYPE_ICONS[ch.type]} ${ch.name}`);
  for (const cat of bp.categories) {
    lines.push(`**${cat.name}**`);
    for (const ch of cat.channels) lines.push(`　${TYPE_ICONS[ch.type]} ${ch.name}`);
  }
  return lines;
}
const roleLines = (bp) => bp.roles.filter((r) => !r.is_default).map((r) => `\`#${r.color.toString(16).padStart(6, '0').toUpperCase()}\` ${r.name}${r.hoist ? '  · hoisted' : ''}`);
const newMeta = (source, extra = {}) => ({ source, created_at: now(), ...extra });

function compareBlueprints(a, b) {
  const res = { roles_added: [], roles_removed: [], roles_changed: [], categories_added: [], categories_removed: [],
    channels_added: [], channels_removed: [], channels_changed: [] };
  const ar = new Map(a.roles.filter((r) => !r.is_default).map((r) => [normName(r.name), r]));
  const br = new Map(b.roles.filter((r) => !r.is_default).map((r) => [normName(r.name), r]));
  for (const [k, r] of br) {
    if (!ar.has(k)) { res.roles_added.push(r.name); continue; }
    const o = ar.get(k); const d = [];
    if (o.color !== r.color) d.push('color');
    if (o.permissions !== r.permissions) d.push('permissions');
    if (o.hoist !== r.hoist) d.push('hoist');
    if (d.length) res.roles_changed.push(`${r.name} (${d.join(', ')})`);
  }
  for (const [k, r] of ar) if (!br.has(k)) res.roles_removed.push(r.name);
  const ac = new Set(a.categories.map((c) => normName(c.name)));
  const bc = new Set(b.categories.map((c) => normName(c.name)));
  res.categories_added = b.categories.filter((c) => !ac.has(normName(c.name))).map((c) => c.name);
  res.categories_removed = a.categories.filter((c) => !bc.has(normName(c.name))).map((c) => c.name);
  const index = (bp) => {
    const out = new Map(); const seen = new Map();
    for (const [cat, ch] of iterChannels(bp)) {
      const base = `${cat ? normName(cat.name) : ''}|${normName(ch.name)}|${ch.type}`;
      const n = seen.get(base) || 0; seen.set(base, n + 1);
      const eff = ch.synced && cat ? cat.overwrites.length : ch.overwrites.length;
      out.set(n ? `${base}#${n + 1}` : base, { ch, eff });
    }
    return out;
  };
  const ai = index(a); const bi = index(b);
  for (const [k, { ch, eff }] of bi) {
    if (!ai.has(k)) { res.channels_added.push(`${TYPE_ICONS[ch.type]} ${ch.name}`); continue; }
    const o = ai.get(k); const d = [];
    if ((o.ch.topic || '') !== (ch.topic || '')) d.push('topic');
    if (o.ch.slowmode !== ch.slowmode) d.push('slowmode');
    if (o.ch.nsfw !== ch.nsfw) d.push('nsfw');
    if (o.eff !== eff) d.push('permissions');
    if (d.length) res.channels_changed.push(`${ch.name} (${d.join(', ')})`);
  }
  for (const [k, { ch }] of ai) if (!bi.has(k)) res.channels_removed.push(`${TYPE_ICONS[ch.type]} ${ch.name}`);
  return res;
}

// ============================================================================ CAPTURE
const DJS_TYPE = { text: ChannelType.GuildText, voice: ChannelType.GuildVoice, announcement: ChannelType.GuildAnnouncement,
  forum: ChannelType.GuildForum, stage: ChannelType.GuildStageVoice };
function typeName(ch) {
  switch (ch.type) {
    case ChannelType.GuildText: return 'text';
    case ChannelType.GuildAnnouncement: return 'announcement';
    case ChannelType.GuildVoice: return 'voice';
    case ChannelType.GuildStageVoice: return 'stage';
    case ChannelType.GuildForum: case ChannelType.GuildMedia: return 'forum';
    default: return null;
  }
}
const roleColor = (r) => (r.colors?.primaryColor ?? r.color ?? 0);
const isVoiceLike = (ch) => ch.type === ChannelType.GuildVoice || ch.type === ChannelType.GuildStageVoice;
function sortedChannels(list) {
  return [...list].sort((x, y) => (isVoiceLike(x) - isVoiceLike(y)) || (x.rawPosition - y.rawPosition) || (BigInt(x.id) < BigInt(y.id) ? -1 : 1));
}
function captureGuild(guild, { emojis = true, stickers = true, source = 'server' } = {}) {
  const roleKey = (r) => (r.id === guild.id ? EVERYONE : `r${r.id}`);
  const roles = [...guild.roles.cache.values()].filter((r) => r.id === guild.id || !r.managed)
    .sort((a, b) => b.position - a.position || (BigInt(a.id) < BigInt(b.id) ? -1 : 1))
    .map((r) => ({ key: roleKey(r), name: r.name, color: roleColor(r), hoist: r.hoist, mentionable: r.mentionable,
      permissions: r.permissions.bitfield.toString(), is_default: r.id === guild.id }));
  const allowed = new Set(roles.map((r) => r.key));
  const ows = (ch) => [...(ch.permissionOverwrites?.cache.values() ?? [])]
    .filter((o) => o.type === OverwriteType.Role && allowed.has(roleKey({ id: o.id })) && (o.allow.bitfield || o.deny.bitfield))
    .map((o) => ({ target: o.id === guild.id ? EVERYONE : `r${o.id}`, allow: o.allow.bitfield.toString(), deny: o.deny.bitfield.toString() }));
  const spec = (ch) => {
    const type = typeName(ch); if (!type) return null;
    const s = { key: `c${ch.id}`, name: ch.name, type, topic: ch.topic ?? null, nsfw: !!ch.nsfw, slowmode: ch.rateLimitPerUser || 0,
      bitrate: ch.bitrate ?? null, user_limit: ch.userLimit || 0, rtc_region: ch.rtcRegion ?? null,
      synced: ch.parentId ? !!ch.permissionsLocked : false, overwrites: ows(ch), forum_tags: [], default_reaction: null };
    if (type === 'forum') {
      s.forum_tags = (ch.availableTags || []).map((t) => ({ name: t.name, emoji: t.emoji && !t.emoji.id ? t.emoji.name : null, moderated: !!t.moderated }));
      if (ch.defaultReactionEmoji && !ch.defaultReactionEmoji.id) s.default_reaction = ch.defaultReactionEmoji.name;
    }
    return s;
  };
  const bp = { version: 1, name: guild.name, icon_url: guild.iconURL({ extension: 'png', size: 512 }) || null, roles,
    categories: [], uncategorized: [], emojis: [], stickers: [], settings: {}, meta: {} };
  const children = new Map();
  for (const ch of guild.channels.cache.values()) {
    if (ch.type === ChannelType.GuildCategory || ch.isThread?.()) continue;
    const k = ch.parentId || '';
    if (!children.has(k)) children.set(k, []);
    children.get(k).push(ch);
  }
  bp.uncategorized = sortedChannels(children.get('') || []).map(spec).filter(Boolean);
  const cats = [...guild.channels.cache.values()].filter((c) => c.type === ChannelType.GuildCategory)
    .sort((a, b) => a.rawPosition - b.rawPosition || (BigInt(a.id) < BigInt(b.id) ? -1 : 1));
  for (const cat of cats) {
    bp.categories.push({ key: `k${cat.id}`, name: cat.name, overwrites: ows(cat), channels: sortedChannels(children.get(cat.id) || []).map(spec).filter(Boolean) });
  }
  const key = (id) => (id ? `c${id}` : null);
  bp.settings = { verification_level: guild.verificationLevel, default_notifications: guild.defaultMessageNotifications,
    explicit_content_filter: guild.explicitContentFilter, afk_timeout: guild.afkTimeout, afk_channel: key(guild.afkChannelId),
    system_channel: key(guild.systemChannelId), rules_channel: key(guild.rulesChannelId), public_updates_channel: key(guild.publicUpdatesChannelId),
    description: guild.description, community: guild.features.includes('COMMUNITY') };
  if (emojis) bp.emojis = [...guild.emojis.cache.values()].filter((e) => e.available !== false && !e.managed)
    .map((e) => ({ name: e.name, url: e.imageURL({ extension: e.animated ? 'gif' : 'png' }), animated: !!e.animated }));
  if (stickers) bp.stickers = [...guild.stickers.cache.values()].filter((s) => s.format !== 3)
    .map((s) => ({ name: s.name, url: s.url, emoji: s.tags || '⭐', description: s.description || '', format: s.format === 4 ? 'gif' : 'png' }));
  bp.meta = newMeta(source, { source_guild_id: guild.id, source_guild_name: guild.name });
  ensureKeys(bp);
  return bp;
}

// ============================================================================ APPLIER
class ApplyCancelled extends Error {}
class StepDeferred extends Error {}
const DEFAULT_OPTIONS = { roles: true, channels: true, overwrites: true, emojis: false, stickers: false, settings: false, branding: false, wipe: false, preserve: [] };
const OPTION_LABELS = [
  ['roles', 'Roles & hierarchy', 'Create/update roles and their order'], ['channels', 'Categories & channels', 'Create/update categories and channels'],
  ['overwrites', 'Permission overwrites', 'Copy role permission overwrites'], ['emojis', 'Emojis', 'Upload custom emojis (uses slots)'],
  ['stickers', 'Stickers', 'Upload stickers (uses slots)'], ['settings', 'Server settings', 'Verification, notifications, AFK, system channel'],
  ['branding', 'Server name & icon', 'Rename the server and copy its icon'],
];
const describeOptions = (o) => [...OPTION_LABELS.map(([k, l]) => `${o[k] ? '✓' : '✕'}  ${l}`),
  o.wipe ? '⚠  **Wipe** existing channels & roles first' : '✓  Merge with existing (no duplicates)'];
const newState = () => ({ done: [], id_map: {}, created: 0, updated: 0, deleted: 0, skipped: 0, warnings: [], errors: [], started_at: now(), finished_at: null, total_steps: 0 });
const ALLOWED_HOSTS = new Set(['cdn.discordapp.com', 'media.discordapp.net']);
async function fetchDiscordAsset(url) {
  const host = new URL(url).hostname.toLowerCase();
  if (!ALLOWED_HOSTS.has(host)) throw new UserError(`Refusing to download from \`${host}\` — only Discord's CDN is allowed.`);
  const res = await fetch(url, { signal: AbortSignal.timeout(30000) });
  if (!res.ok) throw new UserError(`Download failed with HTTP ${res.status}.`);
  const buf = Buffer.from(await res.arrayBuffer());
  if (buf.length > 10 * 1024 * 1024) throw new UserError('File is too large to copy.');
  return buf;
}

class Applier {
  constructor(guild, bp, options, state, { onProgress, onState, cancel, pause = 350, reason = 'Forge server builder', fetchBytes = fetchDiscordAsset } = {}) {
    Object.assign(this, { guild, bp, opts: { ...DEFAULT_OPTIONS, ...options }, state: state || newState(), onProgress, onState, pause, fetchBytes });
    this.cancel = cancel || { set: false };
    this.reason = reason.slice(0, 500);
    this.botPerms = guild.members.me.permissions.bitfield;
    this.admin = guild.members.me.permissions.has(PERM.Administrator);
  }
  warn(t) { if (!this.state.warnings.includes(t)) this.state.warnings.push(t); this.state.warnings = this.state.warnings.slice(-100); }
  fail(t) { this.state.errors.push(t); this.state.errors = this.state.errors.slice(-100); }
  mask(v) { const b = BigInt(v); return this.admin ? b : b & this.botPerms; }
  claimed() { return new Set(Object.values(this.state.id_map)); }
  getRole(id) { return id ? this.guild.roles.cache.get(id) || null : null; }
  getChannel(id) { return id ? this.guild.channels.cache.get(id) || null : null; }
  botTop() { return this.guild.members.me.roles.highest; }

  plan() {
    const steps = []; const g = this.guild; const keep = new Set(this.opts.preserve || []);
    const add = (id, label, fn) => steps.push({ id, label, fn });
    if (this.opts.wipe) {
      for (const ch of g.channels.cache.values()) if (ch.type !== ChannelType.GuildCategory && !ch.isThread?.() && !keep.has(ch.id)) add(`wipe:ch:${ch.id}`, `Delete #${ch.name}`, () => this.deleteChannel(ch.id));
      for (const ch of g.channels.cache.values()) if (ch.type === ChannelType.GuildCategory && !keep.has(ch.id)) add(`wipe:cat:${ch.id}`, `Delete category ${ch.name}`, () => this.deleteChannel(ch.id));
      if (this.opts.roles) for (const r of g.roles.cache.values()) {
        if (r.id === g.id || r.managed || r.comparePositionTo(this.botTop()) >= 0) continue;
        add(`wipe:role:${r.id}`, `Delete role ${r.name}`, () => this.deleteRole(r.id));
      }
    }
    if (this.opts.roles) {
      // Discord inserts new roles at the bottom, so creating highest-first keeps the hierarchy.
      for (const spec of this.bp.roles) add(`role:${spec.key}`, `Role ${spec.name}`, () => this.applyRole(spec));
      add('roles:order', 'Order roles', () => this.orderRoles());
    }
    if (this.opts.channels) {
      for (const cat of this.bp.categories) add(`cat:${cat.key}`, `Category ${cat.name}`, () => this.applyCategory(cat));
      for (const [cat, ch] of iterChannels(this.bp)) add(`ch:${ch.key}`, `Channel ${ch.name}`, () => this.applyChannel(cat, ch));
      add('channels:order', 'Order channels', () => this.orderChannels());
    }
    if (this.opts.emojis) for (const e of this.bp.emojis) add(`emoji:${e.name}`, `Emoji :${e.name}:`, () => this.applyEmoji(e));
    if (this.opts.stickers) for (const s of this.bp.stickers) add(`sticker:${s.name}`, `Sticker ${s.name}`, () => this.applySticker(s));
    if (this.opts.settings) add('settings', 'Server settings', () => this.applySettings());
    if (this.opts.branding) add('branding', 'Server name & icon', () => this.applyBranding());
    return steps;
  }

  async run() {
    const steps = this.plan();
    this.state.total_steps = steps.length;
    const done = new Set(this.state.done);
    let completed = steps.filter((s) => done.has(s.id)).length;
    for (const step of steps) {
      if (done.has(step.id)) continue;
      if (this.cancel.set) { await this.save(); throw new ApplyCancelled(); }
      const okStep = await this.runStep(step);
      completed++;
      if (okStep) this.state.done.push(step.id);
      await this.save();
      if (this.onProgress) { try { await this.onProgress(this.state, completed, steps.length, step.label); } catch (e) { log.error('applier', 'progress callback failed', e); } }
      if (this.pause) await sleep(this.pause);
    }
    this.state.finished_at = now();
    await this.save();
    return this.state;
  }
  async runStep(step) {
    try { await step.fn(); return true; } catch (e) {
      if (e instanceof ApplyCancelled) throw e;
      if (e instanceof StepDeferred) this.fail(`${step.label}: ${e.message}`);
      else if (e instanceof DiscordAPIError && e.status === 403) this.fail(`${step.label}: missing permission (or above my highest role).`);
      else if (e instanceof DiscordAPIError && e.status === 404) { this.warn(`${step.label}: target no longer exists, skipped.`); return true; }
      else if (e instanceof DiscordAPIError || e instanceof UserError) this.fail(`${step.label}: ${e instanceof UserError ? e.message : describeApiError(e)}`);
      else { log.error('applier', `step ${step.id} failed`, e); this.fail(`${step.label}: unexpected error (${e?.name || 'Error'}).`); }
      return false;
    }
  }
  async save() { if (this.onState) await this.onState(this.state); }

  findRole(name, unclaimed = false) {
    const t = normName(name); const claimed = unclaimed ? this.claimed() : new Set();
    return [...this.guild.roles.cache.values()].sort((a, b) => b.position - a.position)
      .find((r) => !r.managed && r.id !== this.guild.id && !claimed.has(r.id) && normName(r.name) === t) || null;
  }
  roleFor(key) {
    if (key === EVERYONE) return this.guild.roles.everyone;
    const r = this.getRole(this.state.id_map[key]); if (r) return r;
    const spec = roleByKey(this.bp, key);
    return spec ? this.findRole(spec.name) : null;
  }
  overwrites(list) {
    if (!this.opts.overwrites) return [];
    const out = [];
    for (const o of list) {
      const role = this.roleFor(o.target);
      if (!role) { this.warn(`Skipped an overwrite for a role that doesn't exist here (${o.target}).`); continue; }
      if (role.id !== this.guild.id && !this.admin && role.comparePositionTo(this.botTop()) >= 0) { this.warn(`Overwrite for **${role.name}** skipped: role is above mine.`); continue; }
      out.push({ id: role.id, type: OverwriteType.Role, allow: this.mask(o.allow), deny: this.mask(o.deny) });
    }
    return out;
  }
  static sameOverwrites(channel, desired) {
    const cur = [...channel.permissionOverwrites.cache.values()].filter((o) => o.type === OverwriteType.Role)
      .map((o) => `${o.id}:${o.allow.bitfield}:${o.deny.bitfield}`).sort().join('|');
    return cur === desired.map((o) => `${o.id}:${o.allow}:${o.deny}`).sort().join('|');
  }

  async deleteChannel(id) {
    const ch = this.getChannel(id); if (!ch) return;
    try { await safeCall(() => ch.delete(this.reason), `delete ${ch.name}`); this.state.deleted++; } catch (e) { this.warn(`Couldn't delete **${ch.name}**: ${describeApiError(e)}`); }
  }
  async deleteRole(id) {
    const r = this.getRole(id); if (!r) return;
    await safeCall(() => r.delete(this.reason), `delete role ${r.name}`); this.state.deleted++;
  }

  async applyRole(spec) {
    const g = this.guild; const perms = this.mask(spec.permissions);
    if (spec.is_default) {
      if (g.roles.everyone.permissions.bitfield !== perms) { await safeCall(() => g.roles.everyone.setPermissions(perms, this.reason), 'edit @everyone'); this.state.updated++; } else this.state.skipped++;
      this.state.id_map[spec.key] = g.id; return;
    }
    let existing = this.getRole(this.state.id_map[spec.key]);
    if (!existing && !this.opts.wipe) existing = this.findRole(spec.name, true);
    if (existing) {
      this.state.id_map[spec.key] = existing.id;
      if (existing.comparePositionTo(this.botTop()) >= 0) { this.warn(`Role **${existing.name}** is above my highest role; left unchanged.`); this.state.skipped++; return; }
      const ch = {};
      if (roleColor(existing) !== spec.color) ch.colors = { primaryColor: spec.color };
      if (existing.hoist !== spec.hoist) ch.hoist = spec.hoist;
      if (existing.mentionable !== spec.mentionable) ch.mentionable = spec.mentionable;
      if (existing.permissions.bitfield !== perms) ch.permissions = perms;
      if (Object.keys(ch).length) { await safeCall(() => existing.edit({ ...ch, reason: this.reason }), `edit role ${spec.name}`); this.state.updated++; } else this.state.skipped++;
      return;
    }
    if (g.roles.cache.size >= LIMITS.roles) { this.fail(`Role ${spec.name}: the server already has 250 roles.`); return; }
    const role = await safeCall(() => g.roles.create({ name: spec.name, permissions: perms, colors: { primaryColor: spec.color },
      hoist: spec.hoist, mentionable: spec.mentionable, reason: this.reason }), `create role ${spec.name}`);
    if (perms !== BigInt(spec.permissions)) this.warn(`Role **${spec.name}** was created without permissions I don't have myself.`);
    this.state.id_map[spec.key] = role.id; this.state.created++;
  }
  async orderRoles() {
    const ordered = [];
    for (const spec of [...this.bp.roles].reverse()) {
      if (spec.is_default) continue;
      const r = this.getRole(this.state.id_map[spec.key]);
      if (r && r.comparePositionTo(this.botTop()) < 0 && !ordered.includes(r)) ordered.push(r);
    }
    if (ordered.length < 2) return;
    const pos = ordered.map((r) => r.position);
    if (pos.every((p, i) => i === 0 || p > pos[i - 1])) return; // already in the right relative order
    await safeCall(() => this.guild.roles.setPositions(ordered.map((role, i) => ({ role: role.id, position: i + 1 }))), 'order roles');
  }

  async applyCategory(cat) {
    const g = this.guild; const ows = this.overwrites(cat.overwrites);
    let existing = this.getChannel(this.state.id_map[cat.key]);
    if (!existing && !this.opts.wipe) {
      const t = normName(cat.name); const claimed = this.claimed();
      existing = g.channels.cache.find((c) => c.type === ChannelType.GuildCategory && normName(c.name) === t && !claimed.has(c.id)) || null;
    }
    if (existing) {
      this.state.id_map[cat.key] = existing.id;
      if (this.opts.overwrites && ows.length && !Applier.sameOverwrites(existing, ows)) {
        await safeCall(() => existing.permissionOverwrites.set(ows, this.reason), `edit ${cat.name}`); this.state.updated++;
      } else this.state.skipped++;
      return;
    }
    const created = await safeCall(() => g.channels.create({ name: cat.name, type: ChannelType.GuildCategory, permissionOverwrites: ows, reason: this.reason }), `create ${cat.name}`);
    this.state.id_map[cat.key] = created.id; this.state.created++;
  }
  findChannelFor(ch, parent) {
    const t = normName(ch.name); const alt = normName(discordify(ch)); const claimed = this.claimed();
    return this.guild.channels.cache.find((c) => c.type !== ChannelType.GuildCategory && !c.isThread?.() && !claimed.has(c.id)
      && [t, alt].includes(normName(c.name)) && (c.parentId || null) === (parent ? parent.id : null) && familyOf(typeName(c)) === familyOf(ch.type)) || null;
  }
  async applyChannel(cat, ch) {
    const g = this.guild;
    const parent = cat ? this.getChannel(this.state.id_map[cat.key]) : null;
    if (cat && !parent) throw new StepDeferred(`its category **${cat.name}** doesn't exist yet — it will be created on resume.`);
    const ows = this.overwrites(ch.synced && cat ? cat.overwrites : ch.overwrites);
    let existing = this.getChannel(this.state.id_map[ch.key]);
    if (!existing && !this.opts.wipe) existing = this.findChannelFor(ch, parent);
    if (existing) { this.state.id_map[ch.key] = existing.id; await this.updateChannel(existing, ch, parent, ows); return; }
    let type = ch.type;
    const community = g.features.includes('COMMUNITY') || g.features.includes('NEWS');
    if (type === 'announcement' && !community) { this.warn(`**${ch.name}**: announcement channels need Community enabled — created as a text channel.`); type = 'text'; }
    if (type === 'stage' && !g.features.includes('COMMUNITY')) { this.warn(`**${ch.name}**: stage channels need Community enabled — created as a voice channel.`); type = 'voice'; }
    const opts = { name: ch.name, type: DJS_TYPE[type], parent: parent?.id ?? null, reason: this.reason };
    if (this.opts.overwrites) opts.permissionOverwrites = ows;
    if (['text', 'announcement', 'forum'].includes(type)) { opts.nsfw = ch.nsfw; opts.rateLimitPerUser = ch.slowmode; if (ch.topic) opts.topic = ch.topic; }
    if (['voice', 'stage'].includes(type)) {
      opts.userLimit = ch.user_limit;
      if (ch.bitrate) opts.bitrate = Math.min(ch.bitrate, g.maximumBitrate || 96000);
      if (ch.rtc_region) opts.rtcRegion = ch.rtc_region;
    }
    if (type === 'forum') {
      if (ch.forum_tags.length) opts.availableTags = ch.forum_tags.map((t) => ({ name: t.name, moderated: t.moderated, emoji: t.emoji ? { id: null, name: t.emoji } : null }));
      if (ch.default_reaction) opts.defaultReactionEmoji = { id: null, name: ch.default_reaction };
    }
    let created;
    try {
      created = await safeCall(() => g.channels.create(opts), `create ${ch.name}`);
    } catch (e) {
      if (type !== 'forum' || (e instanceof DiscordAPIError && e.status === 403)) throw e;
      this.warn(`**${ch.name}**: forum creation failed — created as a text channel.`);
      delete opts.availableTags; delete opts.defaultReactionEmoji; opts.type = ChannelType.GuildText;
      created = await safeCall(() => g.channels.create(opts), `create ${ch.name}`);
    }
    this.state.id_map[ch.key] = created.id; this.state.created++;
    if (![normName(ch.name), normName(discordify(ch))].includes(normName(created.name))) this.warn(`Discord stored **${ch.name}** as **${created.name}**.`);
  }
  async updateChannel(existing, ch, parent, ows) {
    const c = {};
    if ((existing.parentId || null) !== (parent?.id ?? null)) c.parent = parent?.id ?? null;
    if ('topic' in existing && ch.topic != null && (existing.topic || null) !== ch.topic) c.topic = ch.topic;
    if ('rateLimitPerUser' in existing && (existing.rateLimitPerUser || 0) !== ch.slowmode) c.rateLimitPerUser = ch.slowmode;
    if ('nsfw' in existing && !!existing.nsfw !== ch.nsfw) c.nsfw = ch.nsfw;
    if (existing.type === ChannelType.GuildVoice && (existing.userLimit || 0) !== ch.user_limit) c.userLimit = ch.user_limit;
    if (this.opts.overwrites && ows.length && !Applier.sameOverwrites(existing, ows)) c.permissionOverwrites = ows;
    if (Object.keys(c).length) { await safeCall(() => existing.edit({ ...c, reason: this.reason }), `edit ${ch.name}`); this.state.updated++; } else this.state.skipped++;
  }
  async orderChannels() {
    const payload = [];
    this.bp.categories.forEach((cat, i) => {
      const o = this.getChannel(this.state.id_map[cat.key]);
      if (o && o.rawPosition !== i) payload.push({ channel: o.id, position: i });
    });
    for (const [cat, list] of [[null, this.bp.uncategorized], ...this.bp.categories.map((c) => [c, c.channels])]) {
      const parentId = cat ? this.state.id_map[cat.key] ?? null : null;
      list.forEach((ch, i) => {
        const o = this.getChannel(this.state.id_map[ch.key]);
        if (o && (o.rawPosition !== i || (o.parentId || null) !== parentId)) payload.push({ channel: o.id, position: i, parent: parentId, lockPermissions: false });
      });
    }
    for (let i = 0; i < payload.length; i += 100) {
      const part = payload.slice(i, i + 100);
      await safeCall(() => this.guild.channels.setPositions(part), 'order channels');
    }
  }
  async applyEmoji(e) {
    const g = this.guild;
    if (g.emojis.cache.some((x) => x.name === e.name)) { this.state.skipped++; return; }
    const limit = [50, 100, 150, 250][g.premiumTier] || 50;
    if (g.emojis.cache.filter((x) => !!x.animated === e.animated).size >= limit) { this.warn(`Emoji :${e.name}: skipped — emoji slots are full.`); return; }
    const data = await this.fetchBytes(e.url);
    await safeCall(() => g.emojis.create({ attachment: data, name: e.name, reason: this.reason }), `emoji ${e.name}`); this.state.created++;
  }
  async applySticker(s) {
    const g = this.guild;
    if (g.stickers.cache.some((x) => x.name === s.name)) { this.state.skipped++; return; }
    const limit = [5, 15, 30, 60][g.premiumTier] || 5;
    if (g.stickers.cache.size >= limit) { this.warn(`Sticker ${s.name} skipped — sticker slots are full.`); return; }
    const data = await this.fetchBytes(s.url);
    await safeCall(() => g.stickers.create({ file: { attachment: data, name: `${slug(s.name)}.${s.format === 'gif' ? 'gif' : 'png'}` },
      name: s.name, tags: s.emoji || '⭐', description: s.description || s.name, reason: this.reason }), `sticker ${s.name}`);
    this.state.created++;
  }
  async applySettings() {
    const s = this.bp.settings || {}; const g = this.guild; const c = {};
    const num = (v, valid) => (Number.isInteger(v) && valid.includes(v) ? v : undefined);
    const vl = num(s.verification_level, [0, 1, 2, 3, 4]); if (vl !== undefined) c.verificationLevel = vl;
    const dn = num(s.default_notifications, [0, 1]); if (dn !== undefined) c.defaultMessageNotifications = dn;
    const cf = num(s.explicit_content_filter, [0, 1, 2]); if (cf !== undefined) c.explicitContentFilter = cf;
    if ([60, 300, 900, 1800, 3600].includes(s.afk_timeout)) c.afkTimeout = s.afk_timeout;
    const chan = (k) => (k ? this.getChannel(this.state.id_map[k]) : null);
    const afk = chan(s.afk_channel); if (afk?.type === ChannelType.GuildVoice) c.afkChannel = afk.id;
    const sys = chan(s.system_channel); if (sys?.type === ChannelType.GuildText) c.systemChannel = sys.id;
    if (g.features.includes('COMMUNITY')) {
      const rules = chan(s.rules_channel); if (rules?.type === ChannelType.GuildText) c.rulesChannel = rules.id;
      const upd = chan(s.public_updates_channel); if (upd?.type === ChannelType.GuildText) c.publicUpdatesChannel = upd.id;
    } else if (s.community) this.warn('The source server uses Community features; enable Community here to copy rules/updates channels.');
    if (!Object.keys(c).length) { this.state.skipped++; return; }
    await safeCall(() => g.edit({ ...c, reason: this.reason }), 'edit settings'); this.state.updated++;
  }
  async applyBranding() {
    const g = this.guild; const c = {};
    if (this.bp.name && this.bp.name !== g.name) c.name = this.bp.name.slice(0, 100);
    if (this.bp.icon_url) { try { c.icon = await this.fetchBytes(this.bp.icon_url); } catch { this.warn("Couldn't download the server icon; name copied without it."); } }
    if (Object.keys(c).length) { await safeCall(() => g.edit({ ...c, reason: this.reason }), 'edit branding'); this.state.updated++; }
  }
}
function discordify(ch) { return ['voice', 'stage'].includes(ch.type) ? ch.name : ch.name.toLowerCase().split(/\s+/).join('-'); }

// ============================================================================ JOBS
class JobManager {
  constructor(client, store) { Object.assign(this, { client, store, active: new Map(), editInterval: 2500, pause: 350 }); }
  markInterrupted() {
    const rows = this.store.all("SELECT id FROM clone_jobs WHERE status = 'running'");
    for (const r of rows) this.store.run("UPDATE clone_jobs SET status = 'interrupted', error = ?, updated_at = ? WHERE id = ?", 'The bot restarted while this job was running.', now(), r.id);
    return rows.length;
  }
  async start({ guild, bp, options, userId, source, channel, onComplete }) {
    if (this.active.has(guild.id)) throw new UserError('A build is already running in this server. Use `/clone status` or `/clone cancel`.');
    const opts = { ...DEFAULT_OPTIONS, ...options, preserve: [...(options.preserve || [])] };
    if (channel?.id && !opts.preserve.includes(channel.id)) opts.preserve.push(channel.id);
    if (channel?.parentId && !opts.preserve.includes(channel.parentId)) opts.preserve.push(channel.parentId);
    const id = this.store.insert('INSERT INTO clone_jobs (guild_id, source, user_id, status, blueprint, options, state, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)',
      guild.id, source.slice(0, 200), userId, 'running', JSON.stringify(bp), JSON.stringify(opts), JSON.stringify(newState()), now(), now());
    const job = { id, guildId: guild.id, userId, source, cancel: { set: false }, state: newState(), done: 0, total: 0, current: 'Preparing…', started: now(), message: null, lastEdit: 0, onComplete };
    await this.launch(job, guild, bp, opts, channel);
    return job;
  }
  async resume(guild, channel) {
    if (this.active.has(guild.id)) throw new UserError('A build is already running in this server.');
    const r = this.store.get("SELECT * FROM clone_jobs WHERE guild_id = ? AND status IN ('failed','cancelled','interrupted','partial') ORDER BY id DESC LIMIT 1", guild.id);
    if (!r) throw new UserError("There's no unfinished build to resume in this server.");
    const opts = { ...JSON.parse(r.options), wipe: false }; // never re-wipe on resume
    const state = { ...newState(), ...JSON.parse(r.state), errors: [] };
    this.store.run("UPDATE clone_jobs SET status = 'running', error = NULL, updated_at = ? WHERE id = ?", now(), r.id);
    const job = { id: r.id, guildId: guild.id, userId: r.user_id, source: r.source, cancel: { set: false }, state, done: 0, total: 0, current: 'Resuming…', started: now(), message: null, lastEdit: 0 };
    await this.launch(job, guild, normalizeBlueprint(JSON.parse(r.blueprint)), opts, channel);
    return job;
  }
  async launch(job, guild, bp, opts, channel) {
    if (channel) {
      try {
        job.message = await channel.send({ embeds: [this.embed(job)] });
        this.store.run('UPDATE clone_jobs SET progress_channel_id = ?, progress_message_id = ? WHERE id = ?', channel.id, job.message.id, job.id);
      } catch { job.message = null; }
    }
    this.active.set(guild.id, job);
    job.promise = this.run(job, guild, bp, opts);
  }
  async run(job, guild, bp, opts) {
    const applier = new Applier(guild, bp, opts, job.state, {
      cancel: job.cancel, pause: this.pause, reason: `Forge build #${job.id} (${job.source})`,
      onState: async (st) => { this.store.run('UPDATE clone_jobs SET state = ?, updated_at = ? WHERE id = ?', JSON.stringify(st), now(), job.id); },
      onProgress: async (st, done, total, label) => { Object.assign(job, { done, total, current: label }); if (Date.now() - job.lastEdit >= this.editInterval) await this.edit(job); },
    });
    job.total = applier.plan().length;
    let statusText = 'completed'; let error = null;
    try { await applier.run(); if (job.state.errors.length) statusText = 'partial'; } catch (e) {
      if (e instanceof ApplyCancelled) statusText = 'cancelled';
      else { log.error('jobs', `job ${job.id} crashed`, e); statusText = 'failed'; error = `${e.name}: ${e.message}`.slice(0, 500); }
    } finally { this.active.delete(guild.id); }
    this.store.run('UPDATE clone_jobs SET status = ?, error = ?, state = ?, updated_at = ? WHERE id = ?', statusText, error, JSON.stringify(job.state), now(), job.id);
    job.current = { completed: 'Finished', partial: 'Finished with errors', cancelled: 'Cancelled', failed: 'Failed' }[statusText];
    job.final = statusText;
    await this.edit(job, error);
    if (job.onComplete && ['completed', 'partial'].includes(statusText)) { try { await job.onComplete(guild, job.state, statusText); } catch (e) { log.error('jobs', 'post-build hook failed', e); } }
    log.info('jobs', `job ${job.id} ${statusText}: created ${job.state.created}, updated ${job.state.updated}, deleted ${job.state.deleted}`);
    return statusText;
  }
  async edit(job, error) {
    job.lastEdit = Date.now();
    if (!job.message) return;
    try { await job.message.edit({ embeds: [this.embed(job, error)] }); } catch (e) { if (e?.status === 404) job.message = null; }
  }
  cancel(gid) { const j = this.active.get(gid); if (!j) return false; j.cancel.set = true; return true; }
  embed(job, error) {
    const s = job.state; const f = job.final;
    const color = { completed: T.SUCCESS, partial: T.WARNING, cancelled: T.CHARCOAL, failed: T.ERROR }[f] ?? T.ACCENT;
    const title = { completed: 'Build complete', partial: 'Build finished with issues', cancelled: 'Build cancelled', failed: 'Build failed' }[f] ?? 'Building server';
    const dot = { completed: T.ON, cancelled: T.OFF, failed: T.ERR }[f] ?? T.WARN;
    const total = job.total || s.total_steps || 1; const done = f === 'completed' ? total : job.done;
    const e = panel(`${dot}  ${title}`, `**Source** · ${trunc(job.source, 80)}\n${bar(done, total)}\n\`${done}/${total}\` steps · ${trunc(job.current, 60)}`, color);
    field(e, 'Created', `\`${s.created}\``); field(e, 'Updated', `\`${s.updated}\``); field(e, 'Unchanged', `\`${s.skipped}\``);
    if (s.deleted) field(e, 'Deleted', `\`${s.deleted}\``);
    field(e, 'Errors', `\`${s.errors.length}\``); field(e, 'Elapsed', `\`${fmtDuration(now() - job.started) || '0s'}\``);
    if (f && s.warnings.length) field(e, `Notes (${s.warnings.length})`, chunk(s.warnings.slice(0, 8).map((w) => `› ${w}`))[0], false);
    if (f && s.errors.length) field(e, `Errors (${s.errors.length})`, chunk(s.errors.slice(0, 8).map((w) => `✕ ${w}`))[0], false);
    if (error) field(e, 'Failure', error, false);
    if (['partial', 'cancelled', 'failed'].includes(f)) field(e, 'Next step', 'Run `/clone resume` to retry the remaining steps.', false);
    return foot(e, `Job #${job.id}`);
  }
}

// ============================================================================ BLUEPRINT EDITING
function editItems(bp) {
  const out = bp.uncategorized.map((ch) => [ch.key, `${TYPE_ICONS[ch.type]} ${ch.name}`, 'channel']);
  for (const cat of bp.categories) {
    out.push([cat.key, `▾ ${cat.name}`, 'category']);
    for (const ch of cat.channels) out.push([ch.key, `　${TYPE_ICONS[ch.type]} ${ch.name}`, 'channel']);
  }
  for (const r of bp.roles) if (!r.is_default) out.push([r.key, `◆ ${r.name}`, 'role']);
  return out;
}
function locate(bp, key) {
  const cat = findCategory(bp, key); if (cat) return ['category', cat, bp.categories];
  const f = findChannel(bp, key); if (f) return ['channel', f[1], f[0] ? f[0].channels : bp.uncategorized];
  const r = roleByKey(bp, key); if (r && !r.is_default) return ['role', r, bp.roles];
  throw new UserError('That item no longer exists in the blueprint.');
}
const edit = {
  rename(bp, key, name) { name = String(name || '').trim(); if (!name || name.length > 100) throw new UserError('Names must be 1–100 characters.'); const [, o] = locate(bp, key); const old = o.name; o.name = name; return old; },
  setType(bp, key, type) { if (!CHANNEL_TYPES.includes(type)) throw new UserError(`Type must be one of: ${CHANNEL_TYPES.join(', ')}.`); const [k, o] = locate(bp, key); if (k !== 'channel') throw new UserError('Only channels have a type.'); o.type = type; },
  setTopic(bp, key, topic) { const [k, o] = locate(bp, key); if (k !== 'channel') throw new UserError('Only channels have a topic.'); o.topic = String(topic || '').trim().slice(0, 1024) || null; },
  setPrivate(bp, key, priv) {
    const [k, o] = locate(bp, key); if (k === 'role') throw new UserError("Roles can't be private.");
    o.overwrites = o.overwrites.filter((x) => x.target !== EVERYONE);
    if (priv) o.overwrites.push({ target: EVERYONE, allow: '0', deny: VIEW.toString() });
    if (k === 'channel') o.synced = !priv && !o.overwrites.length;
  },
  isPrivate(obj) { return obj.overwrites.some((x) => x.target === EVERYONE && (BigInt(x.deny) & VIEW)); },
  remove(bp, key) {
    const [k, o, list] = locate(bp, key); list.splice(list.indexOf(o), 1);
    if (k === 'role') for (const owner of [...bp.categories, ...[...iterChannels(bp)].map(([, c]) => c)]) owner.overwrites = owner.overwrites.filter((x) => x.target !== key);
    return k === 'category' ? `category **${o.name}** and its ${o.channels.length} channel(s)` : `${k} **${o.name}**`;
  },
  move(bp, key, delta) { const [, o, list] = locate(bp, key); const i = list.indexOf(o); const j = Math.max(0, Math.min(list.length - 1, i + delta)); list.splice(i, 1); list.splice(j, 0, o); },
  addChannel(bp, catKey, name, type = 'text') {
    name = String(name || '').trim(); if (!name) throw new UserError("Channel name can't be empty.");
    if (!CHANNEL_TYPES.includes(type)) throw new UserError(`Type must be one of: ${CHANNEL_TYPES.join(', ')}.`);
    const spec = normChannel({ key: `ch-new-${crypto.randomBytes(4).toString('hex')}`, name, type });
    if (catKey) { const c = findCategory(bp, catKey); if (!c) throw new UserError("That category doesn't exist."); if (c.channels.length >= 50) throw new UserError('A category can hold at most 50 channels.'); c.channels.push(spec); } else bp.uncategorized.push(spec);
    return spec;
  },
  addCategory(bp, name) { name = String(name || '').trim(); if (!name) throw new UserError("Category name can't be empty."); const c = { key: `cat-new-${crypto.randomBytes(4).toString('hex')}`, name: name.slice(0, 100), overwrites: [], channels: [] }; bp.categories.push(c); return c; },
  addRole(bp, name) { name = String(name || '').trim(); if (!name) throw new UserError("Role name can't be empty."); const r = { key: `role-new-${crypto.randomBytes(4).toString('hex')}`, name: name.slice(0, 100), color: 0, hoist: false, mentionable: false, permissions: '0', is_default: false }; const i = bp.roles.findIndex((x) => x.is_default); bp.roles.splice(i < 0 ? bp.roles.length : i, 0, r); return r; },
  answer(bp, q, answer) {
    answer = String(answer || '').trim();
    if (['channel_name', 'category_name', 'role_name'].includes(q.kind) && q.target && answer) edit.rename(bp, q.target, answer);
    else if (q.kind === 'channel_type' && q.target) edit.setType(bp, q.target, answer || q.suggestion || 'text');
    q.resolved = true; q.answer = answer || q.suggestion;
  },
};
const STYLES = { keep: null, dot: '・', bar: '┃', pipe: '│', arrow: '»', dash: '-', plain: '' };
const EMOJI_PREFIX = /^(\p{Extended_Pictographic}(?:️|‍\p{Extended_Pictographic})*)\s*(?:[・┃│»|︱\-─]+\s*)?(.+)$/u;
function restyle(bp, style) {
  const sep = STYLES[style]; if (sep === null || sep === undefined) return;
  for (const [, ch] of iterChannels(bp)) {
    const m = EMOJI_PREFIX.exec(ch.name); if (!m) continue;
    ch.name = (style === 'plain' ? m[2] : `${m[1]}${sep}${m[2]}`).slice(0, 100);
  }
}

// ============================================================================ VISION AI
const VISION_SYSTEM = `You transcribe screenshots of Discord servers into structured JSON.

Rules:
- Copy every visible name EXACTLY as rendered, character for character. Keep emojis, Unicode symbols,
  decorative separators (e.g. ┃ │ ・ ︱ » ╭ ╰ ꒰ ꒱ ✦ ⋆ ─), and stylised letters (e.g. 𝐆𝐄𝐍𝐄𝐑𝐀𝐋, 𝓰𝓮𝓷𝓮𝓻𝓪𝓵, ɢᴇɴᴇʀᴀʟ, Ｇｅｎｅｒａｌ)
  using the real Unicode code points you see. Never convert them to plain ASCII and never "fix" spelling.
- Discord's client shows category headers in capitals. Transcribe them as shown.
- Channel type comes from the icon left of the name: "#" = text, speaker = voice, megaphone = announcement,
  speech bubbles = forum, broadcast tower/stage = stage, book/scroll with # = text (rules). A small lock or
  key on the icon means the channel is private.
- Keep the top-to-bottom order exactly as shown. Channels above the first category header are "uncategorized".
- Only report what you can actually see. If text is cut off, blurred, overlapped or ambiguous, still give your best
  reading but set confidence below 0.6 and add an entry to "uncertain" explaining what is unclear.
- If the screenshot shows a member list or role settings, list role names and their visible colours as hex.
- Ignore messages, individual members' usernames, DMs and anything that isn't server structure.

Return ONLY a JSON object, no prose, with this shape:
{"screenshot_kind": "channel_list"|"member_list"|"role_settings"|"mixed"|"other", "server_name": string|null,
 "uncategorized_channels": [Channel], "categories": [{"name": string, "confidence": number, "channels": [Channel]}],
 "roles": [{"name": string, "color": "#RRGGBB"|null, "confidence": number}], "list_cut_off_top": boolean,
 "list_cut_off_bottom": boolean, "uncertain": [{"item": string, "question": string}]}
Channel = {"name": string, "type": "text"|"voice"|"announcement"|"forum"|"stage"|"unknown", "private": boolean, "icon": string, "confidence": number}`;

class VisionError extends UserError {}
function extractJson(text) {
  text = String(text || '').trim();
  const fence = /```(?:json)?\s*(\{[\s\S]*?\})\s*```/.exec(text);
  if (fence) text = fence[1];
  const start = text.indexOf('{');
  if (start < 0) throw new VisionError("The vision model didn't return JSON.");
  let depth = 0; let inStr = false; let esc = false;
  for (let i = start; i < text.length; i++) {
    const c = text[i];
    if (inStr) { if (esc) esc = false; else if (c === '\\') esc = true; else if (c === '"') inStr = false; continue; }
    if (c === '"') inStr = true;
    else if (c === '{') depth++;
    else if (c === '}' && --depth === 0) {
      try { const d = JSON.parse(text.slice(start, i + 1)); if (d && typeof d === 'object' && !Array.isArray(d)) return d; } catch (e) { throw new VisionError(`The vision model returned malformed JSON (${e.message}).`); }
      throw new VisionError('The vision model returned an unexpected format.');
    }
  }
  throw new VisionError("The vision model's JSON was incomplete.");
}
async function visionPost(url, headers, payload) {
  let last = 'unknown error';
  for (let attempt = 0; attempt < 3; attempt++) {
    try {
      const res = await fetch(url, { method: 'POST', headers, body: JSON.stringify(payload), signal: AbortSignal.timeout(120000) });
      const body = await res.text();
      if (res.ok) return JSON.parse(body);
      if (res.status === 401 || res.status === 403) throw new VisionError("The vision API rejected the API key. Check the bot's environment settings.");
      if ([429, 500, 502, 503, 529].includes(res.status)) { last = `HTTP ${res.status}`; log.warn('vision', `API ${res.status} (attempt ${attempt + 1})`); }
      else { let msg; try { const j = JSON.parse(body); msg = j.error?.message || JSON.stringify(j.error); } catch { msg = body.slice(0, 200); } throw new VisionError(`The vision API returned HTTP ${res.status}: ${msg}`); }
    } catch (e) {
      if (e instanceof VisionError) throw e;
      last = e.name; log.warn('vision', `network error ${e.name} (attempt ${attempt + 1})`);
    }
    await sleep(2000 * (attempt + 1));
  }
  throw new VisionError(`The vision API is unavailable right now (${last}). Try again shortly.`);
}
function visionKeyEnvName() {
  if (CONFIG.visionProvider === 'openai') return 'OPENAI_API_KEY';
  if (CONFIG.visionProvider === 'gemini') return 'GEMINI_API_KEY';
  return 'ANTHROPIC_API_KEY';
}
async function analyzeImage(image, mediaType, index, total) {
  if (!CONFIG.visionConfigured()) throw new VisionError(`Screenshot recognition isn't configured. The bot owner must set \`${visionKeyEnvName()}\`.`);
  const prompt = `Transcribe this Discord screenshot (${index} of ${total}). Preserve every character exactly, including emojis, symbols and fancy Unicode fonts. Respond with the JSON object only.`;
  const b64 = Buffer.from(image).toString('base64');
  if (CONFIG.visionProvider === 'openai') {
    const data = await visionPost(`${CONFIG.openaiBase.replace(/\/$/, '')}/chat/completions`,
      { Authorization: `Bearer ${CONFIG.openaiKey}`, 'Content-Type': 'application/json' },
      { model: CONFIG.openaiModel, max_tokens: 8000, temperature: 0, response_format: { type: 'json_object' },
        messages: [{ role: 'system', content: VISION_SYSTEM }, { role: 'user', content: [{ type: 'text', text: prompt },
          { type: 'image_url', image_url: { url: `data:${mediaType};base64,${b64}`, detail: 'high' } }] }] });
    return extractJson(data.choices?.[0]?.message?.content || '');
  }
  if (CONFIG.visionProvider === 'gemini') {
    const url = `${CONFIG.geminiBase.replace(/\/$/, '')}/models/${CONFIG.geminiModel}:generateContent?key=${CONFIG.geminiKey}`;
    const data = await visionPost(url, { 'Content-Type': 'application/json' },
      { system_instruction: { parts: [{ text: VISION_SYSTEM }] },
        contents: [{ role: 'user', parts: [{ text: prompt }, { inline_data: { mime_type: mediaType, data: b64 } }] }],
        generationConfig: { temperature: 0, maxOutputTokens: 8000, responseMimeType: 'application/json' } });
    const text = (data.candidates?.[0]?.content?.parts || []).map((p) => p.text || '').join('');
    if (!text) throw new VisionError('The vision model returned an empty response.');
    return extractJson(text);
  }
  const data = await visionPost(`${CONFIG.anthropicBase.replace(/\/$/, '')}/v1/messages`,
    { 'x-api-key': CONFIG.anthropicKey, 'anthropic-version': '2023-06-01', 'content-type': 'application/json' },
    { model: CONFIG.anthropicModel, max_tokens: 8000, system: VISION_SYSTEM,
      messages: [{ role: 'user', content: [{ type: 'image', source: { type: 'base64', media_type: mediaType, data: b64 } }, { type: 'text', text: prompt }] }] });
  const text = (data.content || []).filter((b) => b.type === 'text').map((b) => b.text).join('');
  if (!text) throw new VisionError('The vision model returned an empty response.');
  return extractJson(text);
}

// ============================================================================ SCREENSHOT ANALYSIS
let canvasLib = null;
function canvas() { if (!canvasLib) canvasLib = require('@napi-rs/canvas'); return canvasLib; }
function mediaTypeOf(buf) {
  if (buf.length > 8 && buf[0] === 0x89 && buf.toString('ascii', 1, 4) === 'PNG') return 'image/png';
  if (buf[0] === 0xff && buf[1] === 0xd8 && buf[2] === 0xff) return 'image/jpeg';
  if (buf.toString('ascii', 0, 4) === 'GIF8') return 'image/gif';
  if (buf.toString('ascii', 0, 4) === 'RIFF' && buf.toString('ascii', 8, 12) === 'WEBP') return 'image/webp';
  return null;
}
async function fingerprint(buf) {
  if (buf.length > 8 * 1024 * 1024) throw new UserError('Screenshots must be 8 MB or smaller.');
  const media = mediaTypeOf(buf);
  if (!media) throw new UserError('Please upload PNG, JPEG, WEBP or GIF screenshots.');
  let img;
  try { img = await canvas().loadImage(buf); } catch { throw new UserError("That file isn't a readable image."); }
  // 256-bit difference hash (17x16). Sidebar screenshots look alike at low resolution, so we use
  // a fine hash, compare only images with identical dimensions, and keep a tight threshold.
  const W = 17; const Hh = 16;
  const cv = canvas().createCanvas(W, Hh); const ctx = cv.getContext('2d');
  ctx.drawImage(img, 0, 0, W, Hh);
  const px = ctx.getImageData(0, 0, W, Hh).data;
  const g = (x, y) => { const i = (y * W + x) * 4; return px[i] * 0.299 + px[i + 1] * 0.587 + px[i + 2] * 0.114; };
  let bits = 0n;
  for (let y = 0; y < Hh; y++) for (let x = 0; x < W - 1; x++) bits = (bits << 1n) | (g(x, y) > g(x + 1, y) + 3 ? 1n : 0n);
  return { sha256: crypto.createHash('sha256').update(buf).digest('hex'), dhash: `${img.width}x${img.height}:${bits.toString(16).padStart(64, '0')}`, media, width: img.width, height: img.height };
}
const hamming = (a, b) => { let x = BigInt(`0x${a}`) ^ BigInt(`0x${b}`); let n = 0; while (x) { n += Number(x & 1n); x >>= 1n; } return n; };
function duplicateOf(fp, existing) {
  const [dims, hash] = fp.dhash.split(':');
  for (const o of existing) {
    if (o.sha256 === fp.sha256) return `identical to **${o.filename}**`;
    const [odims, ohash] = String(o.dhash).split(':');
    if (odims === dims && ohash && hamming(ohash, hash) <= 6) return `nearly identical to **${o.filename}**`;
  }
  return null;
}
const cleanText = (v) => String(v ?? '').normalize('NFC').replace(/\n/g, ' ').trim().slice(0, 100);
const conf = (v) => { const n = Number(v); return Number.isFinite(n) ? Math.max(0, Math.min(1, n)) : 0.5; };
function normChan(raw) {
  if (!raw || typeof raw !== 'object') return null;
  const name = cleanText(raw.name); if (!name) return null;
  let type = String(raw.type || 'unknown').toLowerCase(); if (type === 'news') type = 'announcement';
  if (!CHANNEL_TYPES.includes(type)) type = 'unknown';
  return { name, type, private: !!raw.private, confidence: conf(raw.confidence ?? 0.9) };
}
function normalizeResult(raw) {
  return {
    server_name: cleanText(raw.server_name) || null,
    uncategorized: (raw.uncategorized_channels || []).map(normChan).filter(Boolean),
    categories: (raw.categories || []).filter((c) => c && cleanText(c.name)).map((c) => ({ name: cleanText(c.name), confidence: conf(c.confidence ?? 0.9), channels: (c.channels || []).map(normChan).filter(Boolean) })),
    roles: (raw.roles || []).filter((r) => r && cleanText(r.name)).map((r) => {
      const hex = String(r.color || '').replace('#', '');
      return { name: cleanText(r.name), color: /^[0-9a-f]{6}$/i.test(hex) ? parseInt(hex, 16) : null, confidence: conf(r.confidence ?? 0.9) };
    }),
    uncertain: (raw.uncertain || []).map((u) => (typeof u === 'string' ? { item: '', question: u.slice(0, 300) } : { item: cleanText(u?.item), question: String(u?.question || '').slice(0, 300) })).filter((u) => u.question || u.item),
  };
}
function identities(list) {
  const seen = new Map();
  return list.map((c) => { const base = `${normName(c.name)}|${familyOf(c.type)}`; const n = seen.get(base) || 0; seen.set(base, n + 1); return `${base}|${n}`; });
}
// Merge list b into a, keeping order; overlapping (scrolled) screenshots don't create duplicates.
function mergeChannelLists(a, b, conflicts, where) {
  const result = a.map((x) => ({ ...x })); let last = -1;
  const bIds = identities(b);
  b.forEach((ch, idx) => {
    const ident = bIds[idx]; const ids = identities(result); const pos = ids.indexOf(ident);
    if (pos >= 0) {
      if (ch.confidence > result[pos].confidence && ch.type !== 'unknown') result[pos] = { ...ch };
      else if (result[pos].type === 'unknown' && ch.type !== 'unknown') result[pos].type = ch.type;
      last = pos; return;
    }
    if (ident.endsWith('|0')) {
      const clash = result.findIndex((x) => normName(x.name) === normName(ch.name) && familyOf(x.type) !== familyOf(ch.type));
      if (clash >= 0) {
        const types = [...new Set([result[clash].type, ch.type])].sort();
        if (types.includes('unknown')) { if (result[clash].type === 'unknown') result[clash].type = ch.type; } else conflicts.push({ where, name: ch.name, types });
        last = clash; return;
      }
    }
    result.splice(last + 1, 0, { ...ch }); last += 1;
  });
  return result;
}
function mergeResults(results) {
  const layout = { server_name: null, uncategorized: [], categories: [], roles: [], uncertain: [], conflicts: [] };
  const names = {}; for (const r of results) if (r.server_name) names[r.server_name] = (names[r.server_name] || 0) + 1;
  layout.server_name = Object.entries(names).sort((x, y) => y[1] - x[1])[0]?.[0] ?? null;
  const find = (name) => { const i = layout.categories.findIndex((c) => normName(c.name) === normName(name)); return i < 0 ? null : i; };
  for (const r of results) {
    layout.uncategorized = mergeChannelLists(layout.uncategorized, r.uncategorized, layout.conflicts, 'top');
    let lastIdx = null;
    r.categories.forEach((cat, pos) => {
      let idx = find(cat.name);
      if (idx === null) {
        if (lastIdx !== null) idx = lastIdx + 1;
        else { const later = r.categories.slice(pos + 1).map((c) => find(c.name)).filter((i) => i !== null); idx = later.length ? later[0] : layout.categories.length; }
        layout.categories.splice(idx, 0, { name: cat.name, confidence: cat.confidence, channels: [] });
      }
      const t = layout.categories[idx];
      t.confidence = Math.max(t.confidence, cat.confidence);
      t.channels = mergeChannelLists(t.channels, cat.channels, layout.conflicts, cat.name);
      lastIdx = idx;
    });
    for (const role of r.roles) {
      const ex = layout.roles.find((x) => normName(x.name) === normName(role.name));
      if (!ex) layout.roles.push({ ...role }); else if (role.confidence > ex.confidence && role.color !== null) Object.assign(ex, { color: role.color, confidence: role.confidence });
    }
    for (const u of r.uncertain) if (!layout.uncertain.some((x) => x.item === u.item && x.question === u.question)) layout.uncertain.push(u);
  }
  return layout;
}
const DEFAULT_EVERYONE = new PermissionsBitField(['CreateInstantInvite', 'AddReactions', 'Stream', 'ViewChannel', 'SendMessages', 'EmbedLinks',
  'AttachFiles', 'ReadMessageHistory', 'UseExternalEmojis', 'Connect', 'Speak', 'UseVAD', 'ChangeNickname', 'UseApplicationCommands',
  'CreatePublicThreads', 'SendMessagesInThreads']).bitfield.toString();
function buildFromLayout(layout, imageCount) {
  const questions = []; let qid = 0;
  const ask = (kind, text, extra = {}) => questions.push({ id: `q${++qid}`, kind, text: text.slice(0, 300), target: null, suggestion: null, options: [], resolved: false, ...extra });
  const mk = (raw, key) => {
    const spec = normChannel({ key, name: raw.name, type: raw.type === 'unknown' ? 'text' : raw.type, synced: !raw.private,
      overwrites: raw.private ? [{ target: EVERYONE, allow: '0', deny: VIEW.toString() }] : [] });
    if (raw.type === 'unknown') ask('channel_type', `What type of channel is **${raw.name}**? I couldn't read its icon.`, { target: key, suggestion: 'text', options: [...CHANNEL_TYPES] });
    if (raw.confidence < 0.6) ask('channel_name', `Is the channel name **${raw.name}** correct? It was hard to read.`, { target: key, suggestion: raw.name });
    return spec;
  };
  const bp = { version: 1, name: layout.server_name || 'Screenshot server', icon_url: null, roles: [], categories: [], uncategorized: [], emojis: [], stickers: [], settings: {}, meta: {} };
  layout.uncategorized.forEach((raw, i) => bp.uncategorized.push(mk(raw, `ch-top-${i}`)));
  layout.categories.forEach((cat, ci) => {
    const key = `cat-${ci}`;
    if (cat.confidence < 0.6) ask('category_name', `Is the category name **${cat.name}** correct? It was hard to read.`, { target: key, suggestion: cat.name });
    bp.categories.push({ key, name: cat.name, overwrites: [], channels: cat.channels.map((raw, i) => mk(raw, `ch-${ci}-${i}`)) });
  });
  layout.roles.forEach((r, i) => {
    bp.roles.push({ key: `role-${i}`, name: r.name, color: r.color || 0, hoist: r.color !== null, mentionable: false, permissions: '0', is_default: false });
    if (r.confidence < 0.6) ask('role_name', `Is the role name **${r.name}** correct?`, { target: `role-${i}`, suggestion: r.name });
  });
  bp.roles.push({ key: EVERYONE, name: '@everyone', color: 0, hoist: false, mentionable: false, permissions: DEFAULT_EVERYONE, is_default: true });
  for (const c of layout.conflicts) {
    const hit = [...iterChannels(bp)].find(([, ch]) => normName(ch.name) === normName(c.name));
    ask('channel_type', `**${c.name}** looked like a ${c.types.join(' and a ')} channel in different screenshots. Which is it?`, { target: hit?.[1].key ?? null, suggestion: c.types[0], options: c.types });
  }
  for (const u of layout.uncertain) ask('general', `${u.item ? `${u.item}: ` : ''}${u.question}`);
  if (!bp.categories.length && !bp.uncategorized.length) ask('general', "I couldn't find any channels in these screenshots. Please upload screenshots of the channel list sidebar.");
  bp.meta = newMeta('screenshots', { images: imageCount });
  ensureKeys(bp);
  return { bp, questions };
}
const unresolved = (qs) => qs.filter((q) => !q.resolved);

// ============================================================================ IMAGE CARDS
let fontFamily = null;
async function ensureFont() {
  if (fontFamily) return fontFamily;
  const { GlobalFonts } = canvas();
  const candidates = ['/usr/share/fonts/truetype/dejavu/DejaVuSans-Bold.ttf', '/usr/share/fonts/TTF/DejaVuSans-Bold.ttf',
    path.join(CONFIG.dataDir, 'fonts', 'Inter-Bold.ttf'), 'C:/Windows/Fonts/segoeuib.ttf', '/System/Library/Fonts/Supplemental/Arial Bold.ttf'];
  for (const p of candidates) if (fs.existsSync(p) && GlobalFonts.registerFromPath(p, 'ForgeSans')) return (fontFamily = 'ForgeSans');
  try { // slim container images ship without fonts: fetch one once and cache it on the data volume
    const res = await fetch('https://cdn.jsdelivr.net/fontsource/fonts/inter@latest/latin-700-normal.ttf', { signal: AbortSignal.timeout(15000) });
    if (res.ok) {
      const dest = path.join(CONFIG.dataDir, 'fonts', 'Inter-Bold.ttf');
      fs.mkdirSync(path.dirname(dest), { recursive: true });
      fs.writeFileSync(dest, Buffer.from(await res.arrayBuffer()));
      if (GlobalFonts.registerFromPath(dest, 'ForgeSans')) return (fontFamily = 'ForgeSans');
    }
  } catch (e) { log.warn('images', `couldn't download a font: ${e.message}`); }
  return (fontFamily = 'sans-serif');
}
function fitText(ctx, text, maxW, start, min, fam) {
  for (let s = start; s >= min; s -= 2) { ctx.font = `${s}px ${fam}`; if (ctx.measureText(text).width <= maxW) return text; }
  ctx.font = `${min}px ${fam}`; let t = text;
  while (t && ctx.measureText(`${t}…`).width > maxW) t = t.slice(0, -1);
  return `${t}…`;
}
async function cardBase(w, h) {
  const fam = await ensureFont();
  const cv = canvas().createCanvas(w, h); const ctx = cv.getContext('2d');
  const grad = ctx.createLinearGradient(0, 0, 0, h); grad.addColorStop(0, '#18191c'); grad.addColorStop(1, '#0d0e10');
  ctx.fillStyle = grad; ctx.fillRect(0, 0, w, h);
  ctx.strokeStyle = '#2b2d31'; ctx.lineWidth = 2; ctx.beginPath(); ctx.roundRect(20, 20, w - 40, h - 40, 22); ctx.stroke();
  return { cv, ctx, fam };
}
async function drawAvatar(ctx, avatarBuf, x, y, size, ring) {
  if (ring) { ctx.fillStyle = '#5b8def'; ctx.beginPath(); ctx.arc(x + size / 2, y + size / 2, size / 2 + 6, 0, Math.PI * 2); ctx.fill(); }
  ctx.save(); ctx.beginPath(); ctx.arc(x + size / 2, y + size / 2, size / 2, 0, Math.PI * 2); ctx.clip();
  ctx.fillStyle = '#2b2d31'; ctx.fillRect(x, y, size, size);
  if (avatarBuf) { try { ctx.drawImage(await canvas().loadImage(avatarBuf), x, y, size, size); } catch { /* keep placeholder */ } }
  ctx.restore();
}
async function welcomeCard(avatarBuf, title, name, subtitle) {
  const w = 1000; const h = 340; const { cv, ctx, fam } = await cardBase(w, h);
  ctx.fillStyle = '#5b8def'; ctx.fillRect(0, 0, 8, h);
  await drawAvatar(ctx, avatarBuf, 70, 70, 200, true);
  ctx.textBaseline = 'top';
  ctx.fillStyle = '#5b8def'; ctx.font = `30px ${fam}`; ctx.fillText(title.toUpperCase(), 320, 78);
  ctx.fillStyle = '#f2f3f5'; ctx.fillText(fitText(ctx, name, w - 380, 64, 18, fam), 320, 120);
  ctx.fillStyle = '#9ca3af'; ctx.fillText(fitText(ctx, subtitle, w - 380, 28, 16, fam), 320, 212);
  return cv.toBuffer('image/png');
}
async function rankCard(avatarBuf, name, level, rank, into, needed, total) {
  const w = 1000; const h = 280; const { cv, ctx, fam } = await cardBase(w, h);
  await drawAvatar(ctx, avatarBuf, 50, 50, 180, false);
  ctx.textBaseline = 'top';
  ctx.fillStyle = '#f2f3f5'; ctx.fillText(fitText(ctx, name, 420, 46, 18, fam), 270, 52);
  ctx.font = `30px ${fam}`; ctx.fillStyle = '#5b8def'; const stat = `RANK #${rank}    LEVEL ${level}`;
  ctx.fillText(stat, w - 60 - ctx.measureText(stat).width, 60);
  const bx = 270; const by = 160; const bw = w - 330; const bh = 34;
  ctx.fillStyle = '#2b2d31'; ctx.beginPath(); ctx.roundRect(bx, by, bw, bh, 17); ctx.fill();
  const r = needed > 0 ? Math.min(1, into / needed) : 0;
  if (r > 0) { ctx.fillStyle = '#5b8def'; ctx.beginPath(); ctx.roundRect(bx, by, Math.max(bh, bw * r), bh, 17); ctx.fill(); }
  ctx.fillStyle = '#9ca3af'; ctx.font = `24px ${fam}`; ctx.fillText(`${into.toLocaleString()} / ${needed.toLocaleString()} XP   ·   ${total.toLocaleString()} total`, 270, 212);
  return cv.toBuffer('image/png');
}
async function avatarBytes(user) {
  try { const res = await fetch(user.displayAvatarURL({ extension: 'png', size: 256 }), { signal: AbortSignal.timeout(10000) }); return res.ok ? Buffer.from(await res.arrayBuffer()) : null; } catch { return null; }
}

// ============================================================================ TRANSCRIPTS
const esc = (s) => String(s ?? '').replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');
async function buildTranscript(channel, limit = 5000) {
  const msgs = []; let before;
  while (msgs.length < limit) {
    const batch = await channel.messages.fetch({ limit: 100, ...(before ? { before } : {}) });
    if (!batch.size) break;
    msgs.push(...batch.values()); before = batch.last().id;
    if (batch.size < 100) break;
  }
  msgs.sort((a, b) => a.createdTimestamp - b.createdTimestamp);
  const rows = msgs.map((m) => {
    const parts = [m.content ? `<div class="c">${esc(m.content)}</div>` : ''];
    for (const a of m.attachments.values()) parts.push(`<div class="c">📎 <a href="${esc(a.url)}">${esc(a.name)}</a></div>`);
    for (const e of m.embeds) parts.push(`<div class="e"><b>${esc(e.title)}</b><div class="c">${esc(e.description)}</div>${(e.fields || []).map((f) => `<div><b>${esc(f.name)}</b>${esc(f.value)}</div>`).join('')}</div>`);
    return `<div class="m"><img class="a" src="${esc(m.author.displayAvatarURL({ size: 64 }))}" alt=""><div><span class="n">${esc(m.member?.displayName ?? m.author.username)}</span>${m.author.bot ? '<span class="bot">BOT</span>' : ''}<span class="t">${new Date(m.createdTimestamp).toISOString().replace('T', ' ').slice(0, 16)} UTC</span>${parts.join('')}</div></div>`;
  });
  const css = 'body{background:#111214;color:#f2f3f5;font-family:Inter,Segoe UI,Helvetica,Arial,sans-serif;margin:0}header{background:#1e1f22;padding:20px 28px;border-bottom:1px solid #2b2d31}header h1{margin:0;font-size:20px}header p{margin:4px 0 0;color:#9ca3af;font-size:13px}main{padding:12px 28px 40px}.m{display:flex;gap:12px;padding:8px 0;border-bottom:1px solid #1e1f22}.a{width:40px;height:40px;border-radius:50%;flex:none;background:#2b2d31}.n{font-weight:600}.bot{background:#5b8def;color:#fff;font-size:10px;padding:1px 4px;border-radius:3px;margin-left:4px}.t{color:#9ca3af;font-size:12px;margin-left:8px}.c{white-space:pre-wrap;word-wrap:break-word;margin-top:2px;line-height:1.4}.e{border-left:4px solid #5b8def;background:#2b2d31;padding:8px 12px;margin-top:6px;border-radius:4px;max-width:520px}.e b{display:block;margin-bottom:4px}a{color:#5b8def}';
  const html = `<!DOCTYPE html><html><head><meta charset="utf-8"><title>${esc(channel.name)}</title><style>${css}</style></head><body><header><h1>#${esc(channel.name)}</h1><p>${esc(channel.guild.name)} · ${msgs.length} messages · generated ${new Date().toISOString().slice(0, 16).replace('T', ' ')} UTC</p></header><main>${rows.join('')}</main></body></html>`;
  return { file: new AttachmentBuilder(Buffer.from(html, 'utf8'), { name: `transcript-${channel.name}.html` }), count: msgs.length };
}

// ============================================================================ TEMPLATE LIBRARY
const P = (...names) => new PermissionsBitField(names).bitfield;
const MEMBER = P('ViewChannel', 'SendMessages', 'ReadMessageHistory', 'AddReactions', 'EmbedLinks', 'AttachFiles', 'UseExternalEmojis', 'Connect',
  'Speak', 'Stream', 'UseVAD', 'UseApplicationCommands', 'CreatePublicThreads', 'SendMessagesInThreads', 'ChangeNickname', 'CreateInstantInvite');
const SUPPORT = MEMBER | P('ManageMessages', 'ManageThreads', 'MuteMembers', 'MoveMembers');
const MOD = SUPPORT | P('KickMembers', 'ModerateMembers', 'ManageNicknames', 'ViewAuditLog', 'DeafenMembers');
const MANAGER = MOD | P('BanMembers', 'ManageChannels', 'ManageRoles', 'MentionEveryone', 'ManageEvents', 'ManageGuildExpressions', 'ManageWebhooks');
const PRESETS = { admin: P('Administrator'), manager: MANAGER, mod: MOD, support: SUPPORT, member: MEMBER, cosmetic: 0n };
const SEND = P('SendMessages', 'SendMessagesInThreads', 'CreatePublicThreads', 'AddReactions');
const CONNECT = P('Connect');

const t = (name, topic, ...flags) => ({ name, type: 'text', topic: topic || null, flags });
const v = (name, limit = 0) => ({ name, type: 'voice', topic: null, flags: [], limit });
const a = (name, topic) => ({ name, type: 'announcement', topic, flags: ['ro'] });
const f = (name, topic) => ({ name, type: 'forum', topic, flags: [] });
const s = (name) => ({ name, type: 'stage', topic: null, flags: [] });
const Cat = (name, preset, channels) => ({ name, preset, channels });
const R = (name, color, preset, opt = {}) => ({ name, color, preset, hoist: opt.hoist !== false, staff: !!opt.staff, support: !!opt.support });
const C = { OWNER: 0xf2f3f5, ADMIN: 0xe5484d, MOD: 0x5b8def, SUPP: 0x3ba55d, BLUE: 0x4c7dd9, CYAN: 0x38bdf8, GOLD: 0xe0a93b, PURPLE: 0x8b5cf6, PINK: 0xec4899, ORANGE: 0xf97316, GRAY: 0x9ca3af, GREEN: 0x22c55e };
const staffRoles = (extra = [], supportName = null) => [R('👑 Owner', C.OWNER, 'admin', { staff: true }), R('🛡️ Admin', C.ADMIN, 'manager', { staff: true }),
  R('🔨 Moderator', C.MOD, 'mod', { staff: true }), ...(supportName ? [R(supportName, C.SUPP, 'support', { support: true })] : []), ...extra];
const BASE_RULES = ['Be respectful. No harassment, hate speech, discrimination or personal attacks.', 'No spam, flooding, excessive caps or unsolicited advertising (including DMs).',
  'Keep content in the right channels and stay on topic.', 'No NSFW, gore or shocking content.', "Don't share personal information — yours or anyone else's.",
  "Follow Discord's Terms of Service and Community Guidelines.", 'Staff decisions are final; raise concerns privately via a ticket.'];
const TRADE_RULES = ['All trades are at your own risk unless a staff middleman is used.', 'Scamming, chargebacks or impersonating staff results in a permanent ban.',
  'Post offers only in the designated trading channels with clear prices.', 'Keep negotiations civil; report suspicious users via a ticket.'];
const SHOP_RULES = ['Read the terms of service before purchasing.', 'All payments go through the official payment methods listed in #💳・payment-methods.',
  'Open a ticket for orders, refunds and support — never DM staff for payments.', 'Chargebacks result in a permanent ban and loss of access.'];
const FORGE_BOT = [['Forge', 'Server building, moderation, tickets, welcome, logging and levels']];
const info = (extra = [], name = '📌 INFORMATION') => Cat(name, 'info', [t('👋・welcome', 'Welcome to the server! Start here.'), t('📜・rules', 'Server rules — read before chatting.'), a('📢・announcements', 'Official news and updates.'), ...extra]);
const staff = (extra = []) => Cat('🛡️ STAFF', 'staff', [t('📋・staff-chat', 'Private staff discussion.'), t('📝・mod-logs', 'Automatic moderation logs.'), t('📌・staff-notes', 'Procedures, notes and reminders.'), ...extra, v('🔒 Staff Voice')]);
const support = (name = '🎫 SUPPORT') => Cat(name, 'public', [t('🎫・create-ticket', 'Open a private ticket with the team.', 'ro'), t('❓・faq', 'Answers to common questions.', 'ro')]);
const voice = (channels, name = '🔊 VOICE') => Cat(name, 'public', channels || [v('🔊 Lounge'), v('🎮 Gaming'), v('🎵 Music'), v('💤 AFK')]);
const TPL = (key, name, emoji, description, roles, categories, bots, rules) => ({ key, name, emoji, description, roles, categories, bots, rules });

const TEMPLATES = [
  TPL('gaming', 'Gaming Community', '🎮', 'A general gaming hub with LFG, clips, game-specific chats and voice rooms.',
    staffRoles([R('⭐ VIP', C.GOLD, 'cosmetic'), R('🎮 Gamer', C.BLUE, 'member', { hoist: false })], '🎧 Support'),
    [info([t('🎭・roles', 'Pick your games and notification roles.', 'ro')]),
      Cat('💬 COMMUNITY', 'public', [t('💬・general', 'Chat about anything.'), t('🖼️・media', 'Screenshots, art and memes.'), t('🎬・clips', 'Share your best plays.'), t('🤖・bot-commands', 'Use bot commands here.')]),
      Cat('🎮 GAMING', 'public', [t('🔍・looking-for-group', 'Find teammates. Include game, region and rank.', 'slow'), t('🏆・achievements', 'Show off wins and milestones.'), f('🗂️・game-discussion', 'One post per game or topic.'), t('📅・events', 'Tournaments and game nights.', 'ro')]),
      voice([v('🔊 Lounge'), v('🎮 Squad 1', 5), v('🎮 Squad 2', 5), v('🎮 Duo', 2), v('💤 AFK')]), support(), staff()],
    [['Forge', 'Tickets, levels, welcome and moderation'], ['Statbot', 'Server activity stats'], ['Apollo', 'Event scheduling for game nights']],
    [...BASE_RULES, 'Keep LFG posts in #🔍・looking-for-group.', 'No cheating, hacks or exploit sharing.']),
  TPL('shop', 'Discord Shop', '🛒', 'A storefront with product showcases, payments, vouches and ticket-based ordering.',
    staffRoles([R('💎 Customer', C.CYAN, 'member'), R('⭐ VIP Customer', C.GOLD, 'cosmetic')], '🎧 Sales Team'),
    [info([t('📄・terms-of-service', 'Read before buying.', 'ro'), t('💳・payment-methods', 'Accepted payment methods.', 'ro')]),
      Cat('🛒 STORE', 'info', [t('🛍️・products', 'Our full product catalogue.'), t('💰・prices', 'Current pricing.'), t('🔥・deals', 'Limited-time offers.'), t('📦・restocks', 'Restock notifications.')]),
      Cat('⭐ TRUST', 'public', [t('✅・vouches', 'Leave a vouch after your purchase: +rep product price.', 'slow'), t('📸・proofs', 'Delivery proofs.', 'ro')]),
      Cat('🎫 ORDERS', 'public', [t('🛒・order-here', 'Open a ticket to place an order.', 'ro'), t('❓・faq', 'Frequently asked questions.', 'ro'), t('🆘・support', 'Open a ticket for help with an order.', 'ro')]),
      Cat('💬 COMMUNITY', 'public', [t('💬・general', 'Chat with other customers.'), t('🎁・giveaways', 'Giveaways for members.', 'ro')]), staff([t('📦・order-log', 'Order tracking.')])],
    [['Forge', 'Ticket ordering, transcripts and logs'], ['Sell.app / Shoppy integration', 'Automated delivery'], ['GiveawayBot', 'Giveaways']], [...BASE_RULES, ...SHOP_RULES]),
  TPL('community', 'Community Server', '🌐', 'A friendly all-round community with events, media and suggestions.',
    staffRoles([R('🌟 Active', C.GOLD, 'cosmetic'), R('🙂 Member', C.BLUE, 'member', { hoist: false })], '🤝 Helper'),
    [info([t('🎭・roles', 'Self-assign roles.', 'ro'), t('🔗・links', 'Socials and partner links.', 'ro')]),
      Cat('💬 COMMUNITY', 'public', [t('💬・general', 'Main chat.'), t('👋・introductions', 'Tell us about yourself.'), t('🖼️・media', 'Photos, art and memes.'), t('🐾・pets', 'Show us your pets.'), t('💡・suggestions', 'Ideas to improve the server.', 'slow'), t('🤖・commands', 'Bot commands.')]),
      Cat('🎉 EVENTS', 'public', [a('📅・event-news', 'Upcoming events.'), t('🎁・giveaways', 'Giveaways.', 'ro'), s('🎤 Stage')]), voice(), support(), staff()],
    [...FORGE_BOT, ['Carl-bot', 'Reaction roles backup'], ['Statbot', 'Activity stats']], BASE_RULES),
  TPL('roblox', 'Roblox Community', '🧱', 'For Roblox groups and games: updates, trading, builds, and group ranks.',
    staffRoles([R('🛠️ Developer', C.PURPLE, 'support'), R('🧪 Tester', C.CYAN, 'cosmetic'), R('⭐ Group Member', C.GOLD, 'member')], '🎧 Support'),
    [info([t('🔗・game-link', 'Links to our Roblox game and group.', 'ro'), t('🎭・roles', 'Verify and pick roles.', 'ro')]),
      Cat('🧱 GAME', 'public', [a('📰・game-updates', 'Patch notes and updates.'), t('🐛・bug-reports', 'Report bugs with steps and screenshots.', 'slow'), t('💡・suggestions', 'Game suggestions.'), f('🗂️・guides', 'Guides and tips.')]),
      Cat('💬 COMMUNITY', 'public', [t('💬・general', 'Chat.'), t('🎨・builds-and-art', 'Show your builds.'), t('🔁・trading', 'Trade in-game items.', 'slow'), t('🤖・commands', 'Bot commands.')]),
      voice([v('🔊 Hangout'), v('🎮 Playing Together'), v('💤 AFK')]), Cat('🛠️ DEVELOPMENT', 'staff', [t('💻・dev-chat', 'Development discussion.'), t('🧪・testing', 'Test builds.')]), support(), staff()],
    [...FORGE_BOT, ['Bloxlink / RoVer', 'Roblox account verification'], ['RoWifi', 'Group rank binds']], [...BASE_RULES, 'No exploiting or sharing exploits.', 'Trades are at your own risk.', 'Follow the Roblox Terms of Use.']),
  TPL('gta', 'GTA Community', '🚗', 'GTA Online crews: heists, car meets, crew recruitment and screenshots.',
    staffRoles([R('🏁 Crew Leader', C.GOLD, 'support'), R('🚗 Crew Member', C.BLUE, 'member')], '🎧 Support'),
    [info([t('🎭・platform-roles', 'Pick PC, PlayStation or Xbox.', 'ro')]),
      Cat('🚗 GTA ONLINE', 'public', [t('💰・heist-lfg', 'Find heist crews. Include platform and heist.'), t('🏎️・car-meets', 'Plan and share car meets.'), t('📸・snapmatic', 'Screenshots and photos.'), t('📰・weekly-updates', 'Weekly bonuses and discounts.', 'ro')]),
      Cat('💬 COMMUNITY', 'public', [t('💬・general', 'Chat.'), t('😂・memes', 'Memes.'), t('🤖・commands', 'Bot commands.')]),
      voice([v('🔊 Lobby'), v('💰 Heist 1', 4), v('💰 Heist 2', 4), v('🏎️ Car Meet'), v('💤 AFK')]), support(), staff()],
    [...FORGE_BOT, ['Apollo', 'Schedule car meets and heists']], [...BASE_RULES, 'No modding, money drops or griefing advertisements.']),
  TPL('fivem', 'FiveM Roleplay', '🚓', 'A FiveM roleplay server with whitelist applications, departments and server status.',
    staffRoles([R('🚓 Police', 0x2563eb, 'member'), R('🚑 EMS', 0xdc2626, 'member'), R('🔧 Mechanic', C.ORANGE, 'member'), R('✅ Whitelisted', C.GREEN, 'member'), R('📝 Applicant', C.GRAY, 'cosmetic', { hoist: false })], '🎧 Support'),
    [info([t('🖥️・server-status', 'Live server status and connect info.', 'ro'), t('📖・rp-guidelines', 'Roleplay guidelines.', 'ro')]),
      Cat('📝 WHITELIST', 'public', [t('📋・how-to-apply', 'Whitelist application process.', 'ro'), t('📝・applications', 'Submit your application.', 'slow'), t('✅・accepted', 'Accepted applicants.', 'ro')]),
      Cat('🏙️ CITY', 'public', [t('💬・ooc-chat', 'Out-of-character chat.'), t('📸・rp-clips', 'Clips and screenshots.'), t('🚗・vehicle-showcase', 'Vehicle showcases.'), t('🐛・bug-reports', 'Report server bugs.', 'slow'), t('💡・suggestions', 'Suggestions.')]),
      Cat('🏛️ DEPARTMENTS', 'public', [t('🚓・police-department', 'LSPD information.'), t('🚑・ems', 'EMS information.'), t('🔧・mechanics', 'Mechanic shop.'), t('💼・businesses', 'Player-owned businesses.')]),
      voice([v('⏳ Waiting Room'), v('🔊 OOC Lounge'), v('🚓 Police Radio'), v('🚑 EMS Radio'), v('💤 AFK')]), support(), staff([t('📋・application-review', 'Review whitelist applications.')])],
    [...FORGE_BOT, ['FiveM status bot', 'Live player count'], ['Appy', 'Structured whitelist applications']], [...BASE_RULES, 'No RDM/VDM, metagaming or powergaming.', 'Stay in character in RP.', 'Respect department chains of command.']),
  TPL('streaming', 'Streaming Community', '📺', 'For streamers: live notifications, clips, schedule and sub-only areas.',
    staffRoles([R('🎥 Streamer', C.PURPLE, 'manager', { staff: true }), R('💜 Subscriber', C.PURPLE, 'cosmetic'), R('🔔 Live Ping', C.BLUE, 'cosmetic', { hoist: false })]),
    [info([t('📅・schedule', 'Stream schedule.', 'ro'), a('🔴・live-now', 'Live notifications.')]),
      Cat('💬 COMMUNITY', 'public', [t('💬・general', 'Chat.'), t('🎬・clips', 'Best stream clips.'), t('🎨・fan-art', 'Fan art.'), t('😂・memes', 'Memes.'), t('💡・stream-ideas', 'Suggest stream ideas.')]),
      Cat('💜 SUBSCRIBERS', 'public', [t('💜・sub-chat', 'Subscriber-only chat.'), v('💜 Sub Voice')]), voice([v('🔊 Hangout'), v('🎮 Watch Party'), s('🎤 Q&A Stage')]), staff()],
    [...FORGE_BOT, ['Twitch / YouTube integration', 'Sub roles and live alerts'], ['Streamcord', 'Live notifications']], [...BASE_RULES, 'No spoilers or backseating unless the streamer asks.']),
  TPL('creator', 'Content Creator', '🎬', 'For YouTubers and creators: uploads, collabs, feedback and member perks.',
    staffRoles([R('🎬 Creator', C.PINK, 'manager', { staff: true }), R('✂️ Editor', C.PURPLE, 'support'), R('⭐ Member', C.GOLD, 'cosmetic'), R('🔔 Upload Ping', C.BLUE, 'cosmetic', { hoist: false })]),
    [info([a('🎥・new-uploads', 'New video notifications.'), t('🔗・socials', 'All social links.', 'ro')]),
      Cat('💬 COMMUNITY', 'public', [t('💬・general', 'Chat.'), t('💡・video-ideas', 'Suggest videos.', 'slow'), t('🎨・fan-content', 'Fan art and edits.'), t('📢・self-promo', 'Share your own content (once per day).', 'slow')]),
      Cat('🛠️ CREATOR HUB', 'public', [f('🧠・feedback', 'Ask for feedback on your content.'), t('🤝・collabs', 'Find collaborators.'), t('🧰・resources', 'Tools, assets and tutorials.', 'ro')]),
      Cat('✂️ PRODUCTION', 'staff', [t('📋・content-plan', 'Upcoming content.'), t('🎞️・editing', 'Edits and drafts.')]), voice([v('🔊 Hangout'), v('🎙️ Podcast Room'), s('🎤 Live Q&A')]), staff()],
    [...FORGE_BOT, ['YouTube notifier (e.g. Pingcord)', 'Upload alerts']], [...BASE_RULES, 'Self-promotion only in #📢・self-promo.']),
  TPL('trading', 'Trading Community', '📈', 'Markets and trading: signals, analysis, journals and education.',
    staffRoles([R('📊 Analyst', C.CYAN, 'support'), R('💎 Premium', C.GOLD, 'cosmetic'), R('📈 Trader', C.BLUE, 'member')]),
    [info([t('⚠️・disclaimer', 'Nothing here is financial advice.', 'ro')]),
      Cat('📊 MARKETS', 'public', [t('📈・stocks', 'Stock market discussion.'), t('🪙・crypto', 'Crypto discussion.'), t('💱・forex', 'Forex discussion.'), t('📰・market-news', 'Market-moving news.', 'ro')]),
      Cat('🧠 ANALYSIS', 'public', [f('📉・chart-analysis', 'Post charts with your thesis.'), t('📓・trade-journal', 'Log your trades.'), t('🏆・wins-and-losses', 'Share results honestly.')]),
      Cat('🎓 EDUCATION', 'info', [t('📚・beginner-guides', 'Start here.'), t('🧰・tools', 'Useful tools and platforms.')]),
      Cat('💎 PREMIUM', 'public', [t('💎・premium-signals', 'Premium analysis.', 'ro'), t('💬・premium-chat', 'Premium chat.')]), voice([v('🔊 Market Open'), v('🎙️ Live Analysis')]), staff()],
    [...FORGE_BOT, ['TradingView alerts (webhook)', 'Price alerts'], ['Crypto price bots', 'Ticker channels']], [...BASE_RULES, 'Nothing posted is financial advice.', 'No pump-and-dump, shilling or paid-group advertising.']),
  TPL('support', 'Support Server', '🛟', 'Product support with FAQs, status, bug reports, feature requests and tickets.',
    staffRoles([R('🛠️ Developer', C.PURPLE, 'support', { support: true }), R('💎 Premium User', C.GOLD, 'cosmetic'), R('🙂 User', C.BLUE, 'member', { hoist: false })], '🎧 Support Team'),
    [info([t('🟢・status', 'Service status and incidents.', 'ro'), a('📝・changelog', 'Release notes.')]),
      Cat('❓ HELP', 'public', [t('📖・faq', 'Common questions.', 'ro'), f('🙋・help-forum', 'Ask a question — one post per issue.'), t('🐛・bug-reports', 'Report bugs with steps to reproduce.', 'slow'), f('💡・feature-requests', 'Vote on ideas.')]),
      Cat('🎫 TICKETS', 'public', [t('🎫・open-a-ticket', 'Private support for account issues.', 'ro')]),
      Cat('💬 COMMUNITY', 'public', [t('💬・general', 'Chat with other users.'), t('🧩・showcase', "Show what you've built.")]),
      Cat('🎧 SUPPORT TEAM', 'support', [t('📋・triage', 'Incoming issues.'), t('📝・ticket-logs', 'Ticket logs and transcripts.')]), staff()],
    [...FORGE_BOT, ['Statuspage / BetterStack', 'Status updates'], ['GitHub integration', 'Issue links']], [...BASE_RULES, "Don't ping staff for support; open a ticket.", 'Search the FAQ and forum before asking.']),
  TPL('tickets', 'Ticket-Based Server', '🎫', 'A lean server built around ticket support with departments and logs.',
    staffRoles([R('💳 Billing Team', C.GOLD, 'support', { support: true }), R('🛠️ Technical Team', C.PURPLE, 'support', { support: true })], '🎧 Support Team'),
    [info(), Cat('🎫 SUPPORT', 'public', [t('🎫・create-ticket', 'Choose a department to open a ticket.', 'ro'), t('📖・faq', 'Read this first.', 'ro'), t('⏱️・response-times', 'Expected response times.', 'ro')]),
      Cat('📂 OPEN TICKETS', 'support', []), Cat('🗄️ CLOSED TICKETS', 'support', []),
      Cat('🎧 TEAM', 'support', [t('📝・ticket-logs', 'Ticket logs.'), t('🗂️・transcripts', 'Ticket transcripts.'), t('💬・team-chat', 'Team chat.')]), staff()],
    [['Forge', 'Ticket panels, claims, transcripts and logs']], [...BASE_RULES, 'One ticket per issue.', "Don't DM staff — use tickets so everything is logged."]),
  TPL('staff', 'Staff & Administration', '🛡️', 'An internal server for a moderation/administration team.',
    [R('👑 Owner', C.OWNER, 'admin', { staff: true }), R('🛡️ Head Admin', C.ADMIN, 'admin', { staff: true }), R('🛡️ Admin', C.ADMIN, 'manager', { staff: true }),
      R('🔨 Senior Moderator', C.MOD, 'mod', { staff: true }), R('🔨 Moderator', C.MOD, 'mod', { staff: true }), R('🌱 Trial Moderator', C.CYAN, 'support', { staff: true })],
    [Cat('📌 HANDBOOK', 'info', [t('📖・staff-handbook', 'Policies and procedures.'), t('⚖️・punishment-guide', 'Punishment guidelines.'), a('📢・staff-announcements', 'Important staff news.')]),
      Cat('💬 TEAM', 'public', [t('💬・staff-chat', 'General staff chat.'), t('🤝・shift-handover', 'Notes for the next shift.'), t('📅・availability', 'Post time off and availability.')]),
      Cat('🔨 MODERATION', 'public', [t('🚨・reports', 'Incoming reports.'), t('📝・case-log', 'Moderation case log.'), t('⚖️・appeals', 'Ban/mute appeals review.'), f('🗂️・investigations', 'One post per investigation.')]),
      Cat('🛡️ ADMIN', 'staff', [t('🛡️・admin-chat', 'Admins only.'), t('📊・promotions', 'Promotion and demotion discussion.'), t('🔐・sensitive', 'Sensitive matters.')]),
      voice([v('📞 Meeting Room'), v('🎧 On Duty'), v('🔒 Private Talk', 2)])],
    [...FORGE_BOT, ['Forge logs', 'Audit and moderation logging']], ['Keep all staff discussions confidential.', 'Log every moderation action.', 'Be consistent and impartial.', 'Escalate conflicts of interest.', 'Follow the staff handbook.']),
  TPL('developer', 'Developer Community', '💻', 'For programmers: language channels, code help forum, showcase and jobs.',
    staffRoles([R('🧠 Expert', C.PURPLE, 'support'), R('🛠️ Contributor', C.GREEN, 'cosmetic'), R('💻 Developer', C.BLUE, 'member', { hoist: false })], '🤝 Helper'),
    [info([t('🎭・roles', 'Pick languages and interests.', 'ro'), t('📚・resources', 'Curated learning resources.', 'ro')]),
      Cat('💬 GENERAL', 'public', [t('💬・general', 'Chat.'), t('🧩・showcase', 'Show off your projects.'), t('📰・tech-news', 'Industry news.'), t('😂・memes', 'Programming memes.')]),
      Cat('🆘 HELP', 'public', [f('🆘・code-help', 'Ask for help — include code, error and what you tried.'), f('🧐・code-review', 'Request a code review.')]),
      Cat('🧑‍💻 LANGUAGES', 'public', ['🐍・python', '🟨・javascript', '🔷・typescript', '☕・java', '🦀・rust', '🐹・go', '⚙️・c-cpp', '🌐・web-dev', '📱・mobile', '🗄️・databases', '☁️・devops'].map((n) => t(n))),
      Cat('💼 CAREERS', 'public', [t('💼・job-board', 'Post jobs: role, stack, pay, remote?', 'slow'), t('📄・resume-review', 'Resume feedback.')]),
      voice([v('🔊 Lounge'), v('👨‍💻 Pair Programming'), v('🎧 Focus Room')]), staff()],
    [...FORGE_BOT, ['GitHub integration', 'Repo and PR feeds'], ['Code runner bot', 'Run snippets']], [...BASE_RULES, 'Share code as text or a paste link, not screenshots.', 'No malware, cracking or ToS-violating tools.']),
  TPL('marketplace', 'Marketplace', '🏪', 'A multi-seller marketplace with buy/sell channels, middlemen and reputation.',
    staffRoles([R('🤝 Middleman', C.GOLD, 'support', { support: true }), R('✅ Verified Seller', C.GREEN, 'member'), R('🛒 Buyer', C.BLUE, 'member', { hoist: false })], '🎧 Support'),
    [info([t('📜・marketplace-rules', 'Read before trading.', 'ro'), t('🤝・middleman-info', 'How our middleman service works.', 'ro')]),
      Cat('🏪 MARKET', 'public', [t('💰・selling', 'Selling posts: item, price, payment methods.', 'slow'), t('🛒・buying', 'Buying requests.', 'slow'), t('🔁・trading', 'Item-for-item trades.', 'slow'), f('📦・listings', 'Long-form listings, one post per item.')]),
      Cat('⭐ REPUTATION', 'public', [t('✅・vouches', 'Vouch after completed deals.', 'slow'), t('⚠️・scam-reports', 'Report scammers with proof.', 'slow')]),
      Cat('🎫 SERVICES', 'public', [t('🤝・request-middleman', 'Open a middleman ticket.', 'ro'), t('✅・seller-verification', 'Apply to become a verified seller.', 'ro')]),
      Cat('💬 COMMUNITY', 'public', [t('💬・general', 'Chat.')]), staff()],
    [...FORGE_BOT, ['Vouch bot', 'Reputation tracking']], [...BASE_RULES, ...TRADE_RULES]),
  TPL('social', 'Social Hangout', '☕', 'A chill social server with hobbies, selfies, music and plenty of voice.',
    staffRoles([R('💖 Booster', C.PINK, 'cosmetic'), R('🌙 Night Owl', C.PURPLE, 'cosmetic', { hoist: false }), R('🙂 Member', C.BLUE, 'member', { hoist: false })]),
    [info([t('🎭・self-roles', 'Pronouns, age range, region, hobbies.', 'ro')]),
      Cat('☕ HANGOUT', 'public', [t('☕・chat', 'Main chat.'), t('👋・introductions', 'Introduce yourself.'), t('📸・selfies', 'Selfies (be kind).'), t('🖼️・media', 'Media.'), t('😂・memes', 'Memes.')]),
      Cat('🎨 HOBBIES', 'public', [t('🎵・music', 'Share music.'), t('🎬・movies-and-tv', 'Shows and films.'), t('🎮・gaming', 'Games.'), t('🍳・food', 'Food pics and recipes.'), t('📚・books', 'Books.')]),
      Cat('🎲 FUN', 'public', [t('🎲・games', 'Bot games.'), t('🔢・counting', 'Count together.', 'slow'), t('❓・question-of-the-day', 'Daily questions.')]),
      voice([v('☕ Café'), v('🌙 Late Night'), v('🎵 Music'), v('🎮 Gaming'), v('💤 AFK')]), staff()],
    [...FORGE_BOT, ['Jockie Music', 'Music in voice'], ['Dank Memer / games bot', 'Fun commands']], [...BASE_RULES, 'Respect pronouns and boundaries.', 'Selfies must be your own and appropriate.']),
  TPL('clan', 'Clan Server', '⚔️', 'A competitive clan with ranks, rosters, scrims, strategy and recruitment.',
    [R('👑 Clan Leader', C.OWNER, 'admin', { staff: true }), R('⚔️ Co-Leader', C.ADMIN, 'manager', { staff: true }), R('🎖️ Officer', C.MOD, 'mod', { staff: true }),
      R('🏅 Elite', C.GOLD, 'member'), R('⚔️ Member', C.BLUE, 'member'), R('🌱 Recruit', C.GREEN, 'member'), R('🤝 Ally', C.CYAN, 'cosmetic')],
    [info([t('📋・roster', 'Current roster and ranks.', 'ro'), t('🎖️・rank-requirements', 'How to rank up.', 'ro')]),
      Cat('📝 RECRUITMENT', 'public', [t('📝・apply', 'Apply to join: IGN, rank, region, availability.', 'slow'), t('✅・accepted', 'Accepted recruits.', 'ro')]),
      Cat('⚔️ CLAN', 'public', [t('💬・clan-chat', 'Clan chat.'), t('🗺️・strategy', 'Strategies and callouts.'), t('📅・scrims-and-wars', 'Upcoming scrims and wars.'), t('🏆・results', 'Match results.', 'ro'), t('🎬・highlights', 'Clips.')]),
      voice([v('⚔️ War Room', 10), v('🎯 Squad A', 5), v('🎯 Squad B', 5), v('🔊 Lounge'), v('💤 AFK')]),
      Cat('🎖️ OFFICERS', 'staff', [t('📋・officer-chat', 'Officer discussion.'), t('📝・applications-review', 'Review applications.')])],
    [...FORGE_BOT, ['Apollo', 'Scrim scheduling']], [...BASE_RULES, 'Attend scheduled wars or post absence in advance.', 'No toxicity toward allies or opponents.']),
  TPL('business', 'Business Server', '💼', 'A professional workspace with departments, projects, meetings and HR.',
    [R('👑 Executive', C.OWNER, 'admin', { staff: true }), R('📋 Manager', C.ADMIN, 'manager', { staff: true }), R('🛠️ Engineering', C.PURPLE, 'member'), R('📣 Marketing', C.PINK, 'member'),
      R('💼 Sales', C.GOLD, 'member'), R('🎧 Customer Success', C.GREEN, 'member'), R('👤 Employee', C.BLUE, 'member', { hoist: false }), R('🤝 Guest', C.GRAY, 'cosmetic', { hoist: false })],
    [Cat('🏢 COMPANY', 'info', [a('📢・announcements', 'Company-wide announcements.'), t('📖・handbook', 'Policies and handbook.'), t('🎉・wins', 'Celebrate wins.'), t('📅・calendar', 'Company calendar.')]),
      Cat('💬 GENERAL', 'public', [t('💬・general', 'General discussion.'), t('☕・watercooler', 'Off-topic.'), t('❓・questions', 'Ask anything.')]),
      Cat('🏬 DEPARTMENTS', 'public', [t('🛠️・engineering'), t('📣・marketing'), t('💼・sales'), t('🎧・customer-success')]),
      Cat('📁 PROJECTS', 'public', [f('📁・projects', 'One post per project.'), t('📌・standups', 'Daily async standups.')]),
      Cat('🔒 MANAGEMENT', 'staff', [t('📋・management', 'Managers only.'), t('👥・hr', 'HR matters.')]),
      voice([v('📞 Meeting Room 1'), v('📞 Meeting Room 2'), v('🎧 Focus Room'), s('🎤 All-Hands')], '📞 MEETINGS')],
    [...FORGE_BOT, ['Google Calendar / Notion integrations', 'Scheduling and docs'], ['GitHub / Jira', 'Project feeds']],
    ['Be professional and respectful.', 'Keep confidential information in private channels.', 'Use threads to keep discussions organised.', 'Follow company policies in the handbook.']),
  TPL('esports', 'Esports Team', '🏆', 'An esports organisation with teams, coaching, VOD reviews and fan zone.',
    staffRoles([R('🎯 Coach', C.PURPLE, 'support'), R('🏆 Pro Player', C.GOLD, 'member'), R('🎮 Academy', C.CYAN, 'member'), R('💙 Fan', C.BLUE, 'member', { hoist: false })]),
    [info([t('📅・match-schedule', 'Upcoming matches.', 'ro'), t('🏆・results', 'Results.', 'ro')]),
      Cat('💙 FAN ZONE', 'public', [t('💬・fan-chat', 'Fan chat.'), t('🔮・predictions', 'Match predictions.'), t('🎨・fan-art', 'Fan art.'), s('🎤 Watch Party')]),
      Cat('🎮 TEAM', 'staff', [t('📋・team-chat', 'Players and staff.'), t('🎥・vod-review', 'VOD reviews.'), t('🗺️・strats', 'Strategies.'), v('🎮 Practice', 6), v('🎯 Coaching', 3)]),
      Cat('🌱 ACADEMY', 'public', [t('📝・tryouts', 'Tryout applications.', 'slow'), t('🎓・academy-chat', 'Academy chat.')]), staff()],
    [...FORGE_BOT, ['Apollo', 'Match and practice scheduling']], [...BASE_RULES, 'No leaking team strategies.', 'Respect opponents.']),
  TPL('study', 'Study Group', '📚', 'Students and learners: subjects, homework help, focus rooms and resources.',
    staffRoles([R('🎓 Tutor', C.PURPLE, 'support'), R('📚 Student', C.BLUE, 'member', { hoist: false })], '🤝 Helper'),
    [info([t('🎭・subject-roles', 'Pick your subjects.', 'ro'), t('📚・resources', 'Study resources.', 'ro')]),
      Cat('💬 GENERAL', 'public', [t('💬・general', 'Chat.'), t('🎯・goals', 'Daily goals and accountability.'), t('🏆・wins', 'Exam wins!')]),
      Cat('📖 SUBJECTS', 'public', ['➗・math', '🧪・science', '💻・computer-science', '🌍・languages', '📜・humanities', '💼・business'].map((n) => t(n))),
      Cat('🆘 HELP', 'public', [f('🆘・homework-help', "Show your work and where you're stuck.")]),
      voice([v('📚 Silent Study'), v('🗣️ Group Study'), v('🍅 Pomodoro'), v('☕ Break Room')], '🎧 STUDY ROOMS'), staff()],
    [...FORGE_BOT, ['Study timer / Pomodoro bot', 'Focus sessions']], [...BASE_RULES, "Help others learn — don't just give answers.", 'No cheating on graded exams.']),
  TPL('creative', 'Art & Creative', '🎨', 'Artists and makers: showcases, critiques, commissions and challenges.',
    staffRoles([R('🖌️ Featured Artist', C.PINK, 'cosmetic'), R('💼 Open for Commissions', C.GOLD, 'cosmetic', { hoist: false }), R('🎨 Artist', C.PURPLE, 'member', { hoist: false })]),
    [info([t('🖼️・featured', 'Featured work.', 'ro')]),
      Cat('🎨 GALLERY', 'public', ['🎨・digital-art', '✏️・traditional-art', '📷・photography', '🧵・crafts', '🗿・3d-and-animation'].map((n) => t(n))),
      Cat('🧠 FEEDBACK', 'public', [f('🧠・critique', 'Ask for constructive critique.'), t('🏁・weekly-challenge', 'Weekly theme.')]),
      Cat('💼 COMMISSIONS', 'public', [t('💼・commissions-open', 'Artists: post your sheet.', 'slow'), t('🔎・looking-for-artist', 'Requests.', 'slow')]),
      voice([v('🎨 Draw Together'), v('🔊 Lounge')]), staff()],
    FORGE_BOT, [...BASE_RULES, 'Only post work you made or credit the artist.', 'No AI-generated work in human-art channels.']),
];
function templateToBlueprint(tpl) {
  const staffKeys = []; const supportKeys = [];
  const roles = tpl.roles.map((r) => {
    const key = `role-${slug(r.name)}`;
    if (r.staff) staffKeys.push(key);
    if (r.support || r.staff) supportKeys.push(key);
    return { key, name: r.name, color: r.color, hoist: r.hoist, mentionable: r.support, permissions: PRESETS[r.preset].toString(), is_default: false };
  });
  roles.push({ key: EVERYONE, name: '@everyone', color: 0, hoist: false, mentionable: false, permissions: MEMBER.toString(), is_default: true });
  const ow = (target, allow, deny) => ({ target, allow: allow.toString(), deny: deny.toString() });
  const catOws = (preset) => {
    if (preset === 'info') return [ow(EVERYONE, 0n, SEND), ...staffKeys.map((k) => ow(k, SEND, 0n))];
    if (preset === 'staff') return [ow(EVERYONE, 0n, VIEW), ...staffKeys.map((k) => ow(k, VIEW | SEND | CONNECT, 0n))];
    if (preset === 'support') return [ow(EVERYONE, 0n, VIEW), ...supportKeys.map((k) => ow(k, VIEW | SEND | CONNECT, 0n))];
    return [];
  };
  const bp = { version: 1, name: tpl.name, icon_url: null, roles, categories: [], uncategorized: [], emojis: [], stickers: [], settings: {}, meta: {} };
  tpl.categories.forEach((cat, ci) => {
    const cOws = catOws(cat.preset);
    const spec = { key: `cat-${ci}-${slug(cat.name)}`, name: cat.name, overwrites: cOws, channels: [] };
    for (const ch of cat.channels) {
      const c = normChannel({ key: `ch-${ci}-${slug(ch.name)}`, name: ch.name, type: ch.type, topic: ch.topic, user_limit: ch.limit || 0,
        nsfw: ch.flags.includes('nsfw'), slowmode: ch.flags.includes('slow') ? 10 : 0 });
      let extra = [];
      if (ch.flags.includes('ro') && !['info', 'staff', 'support'].includes(cat.preset)) extra = [ow(EVERYONE, 0n, SEND), ...staffKeys.map((k) => ow(k, SEND, 0n))];
      if (ch.flags.includes('staff') && cat.preset !== 'staff') extra = [ow(EVERYONE, 0n, VIEW), ...staffKeys.map((k) => ow(k, VIEW | SEND | CONNECT, 0n))];
      if (extra.length) { c.synced = false; c.overwrites = [...cOws, ...extra]; }
      spec.channels.push(c);
    }
    bp.categories.push(spec);
  });
  bp.settings = { verification_level: 2, default_notifications: 1, explicit_content_filter: 2 };
  bp.meta = newMeta('template', { template: tpl.key, rules: tpl.rules, bots: tpl.bots });
  ensureKeys(bp);
  return bp;
}
const TEMPLATE_BY_KEY = new Map(TEMPLATES.map((x) => [x.key, x]));

class TemplateManager {
  constructor(store) { this.store = store; }
  list(gid) {
    const refs = TEMPLATES.map((tpl) => { const c = counts(templateToBlueprint(tpl)); return { id: `builtin:${tpl.key}`, name: tpl.name, description: tpl.description, emoji: tpl.emoji, builtin: true, ...c }; });
    for (const r of this.customRows(gid)) { const c = counts(JSON.parse(r.blueprint)); refs.push({ id: `custom:${r.id}`, name: r.name, description: r.description || 'Custom template', emoji: '📁', builtin: false, ...c }); }
    return refs;
  }
  customRows(gid) { return this.store.all('SELECT * FROM templates WHERE guild_id = ? ORDER BY id', gid); }
  load(gid, ref) {
    const [kind, id] = String(ref || '').split(':');
    if (kind === 'builtin' && TEMPLATE_BY_KEY.has(id)) { const tp = TEMPLATE_BY_KEY.get(id); return { bp: templateToBlueprint(tp), name: `${tp.emoji} ${tp.name}` }; }
    if (kind === 'custom' && /^\d+$/.test(id || '')) {
      const r = this.store.get('SELECT name, blueprint FROM templates WHERE id = ? AND guild_id = ?', Number(id), gid);
      if (r) return { bp: normalizeBlueprint(JSON.parse(r.blueprint)), name: r.name };
    }
    if (TEMPLATE_BY_KEY.has(ref)) { const tp = TEMPLATE_BY_KEY.get(ref); return { bp: templateToBlueprint(tp), name: `${tp.emoji} ${tp.name}` }; }
    throw new UserError("That template doesn't exist. Pick one from the autocomplete list.");
  }
  save(gid, uid, name, description, bp) {
    name = String(name || '').trim().slice(0, 60);
    if (!name) throw new UserError('Give the template a name.');
    if (this.store.val('SELECT COUNT(*) AS n FROM templates WHERE guild_id = ?', gid) >= 25) throw new UserError('This server already has 25 custom templates. Delete one first.');
    if (this.store.get('SELECT id FROM templates WHERE guild_id = ? AND name = ?', gid, name)) throw new UserError(`A template called **${name}** already exists here.`);
    const clean = { ...bp, emojis: [], stickers: [], icon_url: null, meta: { ...bp.meta, template_name: name } };
    return this.store.insert('INSERT INTO templates (guild_id, name, description, created_by, created_at, blueprint) VALUES (?, ?, ?, ?, ?, ?)', gid, name, String(description || '').slice(0, 200), uid, now(), JSON.stringify(clean));
  }
  remove(gid, id) {
    const r = this.store.get('SELECT name FROM templates WHERE id = ? AND guild_id = ?', id, gid);
    if (!r) throw new UserError("That custom template doesn't exist in this server.");
    this.store.run('DELETE FROM templates WHERE id = ? AND guild_id = ?', id, gid); return r.name;
  }
  shareCode(gid, id) {
    const r = this.store.get('SELECT share_code FROM templates WHERE id = ? AND guild_id = ?', id, gid);
    if (!r) throw new UserError("That custom template doesn't exist in this server.");
    if (r.share_code) return r.share_code;
    const code = `FORGE-${crypto.randomBytes(9).toString('base64url').replace(/[-_]/g, 'X').toUpperCase()}`;
    this.store.run('UPDATE templates SET share_code = ? WHERE id = ?', code, id); return code;
  }
  byCode(code) {
    const r = this.store.get('SELECT name, description, blueprint FROM templates WHERE share_code = ?', String(code || '').trim().toUpperCase());
    if (!r) throw new UserError('No shared template matches that code. Codes look like `FORGE-XXXXXXXXXXXX`.');
    return { bp: normalizeBlueprint(JSON.parse(r.blueprint)), name: r.name, description: r.description };
  }
  static parseExport(buf) {
    if (buf.length > 512 * 1024) throw new UserError('That file is too large to be a template (max 512 KB).');
    let data; try { data = JSON.parse(buf.toString('utf8')); } catch { throw new UserError("That file isn't valid template JSON."); }
    const bp = normalizeBlueprint(data && data.blueprint ? data.blueprint : data);
    bp.emojis = []; bp.stickers = []; bp.icon_url = null; // never fetch arbitrary URLs from imports
    return { bp, name: data?.name || 'Imported template', description: data?.description || null };
  }
  static exportJson(bp, name, description) { return Buffer.from(JSON.stringify({ format: 'forge-template', version: 1, name, description, blueprint: bp }, null, 2), 'utf8'); }
}

// ============================================================================ COMMAND DEFINITIONS
const OT = { SUB: 1, GROUP: 2, STR: 3, INT: 4, BOOL: 5, USER: 6, CHAN: 7, ROLE: 8, NUM: 10, ATT: 11 };
const o = (type) => (name, description, x = {}) => {
  const out = { type, name, description, required: !!x.req };
  if (x.choices) out.choices = x.choices.map((c) => (Array.isArray(c) ? { name: c[0], value: c[1] } : { name: String(c), value: c }));
  if (x.auto) out.autocomplete = true;
  if (x.min !== undefined) out[type === OT.STR ? 'min_length' : 'min_value'] = x.min;
  if (x.max !== undefined) out[type === OT.STR ? 'max_length' : 'max_value'] = x.max;
  if (x.types) out.channel_types = x.types;
  return out;
};
const str = o(OT.STR); const int = o(OT.INT); const num = o(OT.NUM); const bool = o(OT.BOOL); const user = o(OT.USER);
const chan = o(OT.CHAN); const role = o(OT.ROLE); const att = o(OT.ATT);
const sub = (name, description, options = []) => ({ type: OT.SUB, name, description, options });
const TEXT_CH = [ChannelType.GuildText, ChannelType.GuildAnnouncement];
const pstr = (p) => (p === null ? undefined : String(p));
const cmd = (name, description, options = [], perm = null, guildOnly = true) => ({
  name, description, options, ...(perm !== null ? { default_member_permissions: pstr(perm) } : {}),
  contexts: guildOnly ? [0] : [0, 1, 2], integration_types: [0],
});
const ACTIONS = [['Delete message', 'delete'], ['Delete + warn', 'warn'], ['Delete + timeout', 'timeout'], ['Delete + kick', 'kick']];
const LOG_EVENTS = { member_join: 'Member joins', member_leave: 'Member leaves', message_edit: 'Message edits', message_delete: 'Message deletions',
  role_changes: 'Role create/edit/delete', member_roles: 'Member role & nickname changes', channel_changes: 'Channel create/edit/delete',
  bans: 'Bans & unbans', kicks: 'Kicks', moderation: 'Moderation actions (cases)', server_changes: 'Server setting changes' };
const reason = () => str('reason', 'Reason (shown in logs)', { max: 400 });

const COMMANDS = [
  cmd('clone', 'Copy, back up and restore server layouts', [
    sub('preview', 'Preview what will be copied from a server, then start the clone', [str('source', 'Server to copy (you must be an admin there and I must be a member)', { req: true, auto: true })]),
    sub('start', 'Start cloning a server into this one', [str('source', 'Server to copy', { req: true, auto: true }),
      bool('wipe', "Delete this server's channels and roles first (default: merge, no duplicates)"), bool('emojis', 'Copy custom emojis'),
      bool('stickers', 'Copy stickers'), bool('settings', 'Copy server settings'), bool('branding', 'Copy the server name and icon')]),
    sub('cancel', 'Cancel the build running in this server'), sub('status', 'Show progress of the current or last build'),
    sub('resume', 'Resume the last unfinished, failed or cancelled build'),
    sub('backup', "Save a backup of this server's layout (no messages or member data)", [str('name', 'A name for this backup', { max: 80 })]),
    sub('backups', "List this server's saved backups"), sub('deletebackup', 'Delete a saved backup', [str('backup', 'Backup', { req: true, auto: true })]),
    sub('restore', "Restore this server's layout from a backup", [str('backup', 'Backup to restore', { req: true, auto: true }), bool('wipe', 'Delete current channels and roles first (default: merge)')]),
    sub('export', "Download this server's layout (or a backup) as a JSON blueprint", [str('backup', 'Backup to export instead of the live server', { auto: true })]),
    sub('compare', 'Compare two server structures (servers, backups or templates)', [str('source', 'What to compare from', { req: true, auto: true }), str('target', 'What to compare to (default: this server)', { auto: true })]),
  ], PERM.Administrator),
  cmd('imageclone', 'Recreate a server layout from screenshots', [
    sub('upload', "Upload screenshots of a server's channel list or roles", [att('screenshot1', 'Screenshot of the channel sidebar, member list or role settings', { req: true }),
      att('screenshot2', 'Another screenshot (e.g. scrolled further down)'), att('screenshot3', 'Another screenshot'), att('screenshot4', 'Another screenshot'), att('screenshot5', 'Another screenshot')]),
    sub('analyze', 'Analyse your uploaded screenshots with AI and build a blueprint'), sub('preview', 'Show the blueprint generated from your screenshots'),
    sub('edit', 'Edit the generated blueprint before building', [att('json_file', 'Optional: upload an edited blueprint JSON to replace the current one'), bool('export', 'Download the blueprint as JSON for editing')]),
    sub('questions', "Answer the things the AI wasn't sure about"), sub('create', 'Build the server layout from your screenshot blueprint'),
    sub('clear', 'Remove your uploaded screenshots and analysis'),
  ], PERM.Administrator),
  cmd('templates', 'Browse the server template library'),
  cmd('template', 'Preview, apply, save and share server templates', [
    sub('preview', "Preview a template's channels, roles, permissions, rules and bots", [str('template', 'Template', { req: true, auto: true })]),
    sub('apply', 'Customise and apply a template to this server', [str('template', 'Template to apply', { req: true, auto: true }), bool('wipe', 'Delete existing channels and roles first (default: merge)')]),
    sub('create', "Save this server's current layout as a custom template", [str('name', 'Template name', { req: true, max: 60 }), str('description', 'Short description', { max: 200 })]),
    sub('delete', 'Delete a custom template', [str('template', 'Custom template', { req: true, auto: true })]),
    sub('share', 'Export a custom template as a share code and JSON file', [str('template', 'Custom template', { req: true, auto: true }), bool('revoke', 'Revoke the existing share code instead')]),
    sub('import', 'Import a shared template (code or JSON file) into this server', [str('code', 'Share code like FORGE-XXXX'), att('file', 'Template JSON file'), str('name', 'Name to save it as', { max: 60 })]),
  ], PERM.Administrator),
  // moderation
  cmd('ban', 'Ban a user from the server', [user('user', 'Member or user to ban', { req: true }), reason(),
    int('delete_messages', 'Delete their recent messages', { choices: [["Don't delete", 0], ['Last hour', 3600], ['Last 24 hours', 86400], ['Last 7 days', 604800]] })], PERM.BanMembers),
  cmd('unban', 'Unban a user by ID', [str('user_id', "The user's ID", { req: true }), reason()], PERM.BanMembers),
  cmd('kick', 'Kick a member', [user('member', 'Member to kick', { req: true }), reason()], PERM.KickMembers),
  cmd('timeout', 'Time out a member (e.g. 10m, 2h, 1d — max 28d)', [user('member', 'Member', { req: true }), str('duration', 'e.g. 10m, 2h, 1d', { req: true }), reason()], PERM.ModerateMembers),
  cmd('untimeout', "Remove a member's timeout", [user('member', 'Member', { req: true }), reason()], PERM.ModerateMembers),
  cmd('warn', 'Warn a member', [user('member', 'Member', { req: true }), str('reason', 'Reason', { req: true, max: 400 })], PERM.ModerateMembers),
  cmd('warnings', "List a member's warnings", [user('member', 'Member', { req: true })], PERM.ModerateMembers),
  cmd('delwarn', 'Remove a warning by its ID', [int('warning_id', 'Warning ID', { req: true })], PERM.ModerateMembers),
  cmd('modlogs', 'Show recent moderation cases for a user', [user('user', 'User', { req: true })], PERM.ModerateMembers),
  cmd('purge', 'Bulk delete recent messages', [int('amount', 'How many messages to scan (1-500)', { req: true, min: 1, max: 500 }),
    user('user', "Only delete this user's messages"), str('contains', 'Only delete messages containing this text'), bool('bots', 'Only delete bot messages')], PERM.ManageMessages),
  cmd('lock', 'Stop @everyone from sending messages in a channel', [chan('channel', 'Channel (default: here)', { types: [ChannelType.GuildText, ChannelType.GuildVoice, ChannelType.GuildAnnouncement] }), reason()], PERM.ManageChannels),
  cmd('unlock', 'Allow @everyone to send messages again', [chan('channel', 'Channel (default: here)', { types: [ChannelType.GuildText, ChannelType.GuildVoice, ChannelType.GuildAnnouncement] }), reason()], PERM.ManageChannels),
  cmd('slowmode', "Set a channel's slowmode (e.g. 0, 5s, 1m, 2h — max 6h)", [str('delay', 'e.g. 0, 5s, 1m, 2h', { req: true }), chan('channel', 'Channel (default: here)', { types: TEXT_CH })], PERM.ManageChannels),
  cmd('nickname', "Change or reset a member's nickname", [user('member', 'Member', { req: true }), str('nickname', 'New nickname — leave empty to reset', { max: 32 })], PERM.ManageNicknames),
  cmd('role', 'Add or remove roles', [sub('add', 'Give a role to a member', [user('member', 'Member', { req: true }), role('role', 'Role', { req: true })]),
    sub('remove', 'Remove a role from a member', [user('member', 'Member', { req: true }), role('role', 'Role', { req: true })])], PERM.ManageRoles),
  // utility
  cmd('userinfo', 'Show information about a member', [user('member', 'Member (default: you)')]),
  cmd('serverinfo', 'Show information about this server'),
  cmd('serverstats', 'Detailed server statistics'),
  cmd('avatar', "Show a user's avatar", [user('user', 'User (default: you)'), bool('server_avatar', 'Show their server avatar if they have one (default: yes)')]),
  cmd('banner', "Show a user's profile banner", [user('user', 'User (default: you)')]),
  cmd('membercount', 'Show the member count'),
  cmd('ping', "Check the bot's latency", [], null, false),
  cmd('botinfo', 'Information about Forge', [], null, false),
  cmd('invite', 'Get the link to add Forge to a server', [], null, false),
  cmd('poll', 'Create a button poll (options separated by | )', [str('question', 'The question', { req: true, max: 200 }),
    str('options', '2-10 options separated by |, e.g. Pizza | Tacos | Sushi', { req: true }), str('duration', 'Optional: auto-close after e.g. 1h, 1d')], PERM.ManageMessages),
  cmd('announce', 'Post a styled announcement', [chan('channel', 'Where to post', { req: true, types: TEXT_CH }), str('title', 'Title', { req: true, max: 256 }),
    str('message', 'Text (use \\n for new lines)', { req: true, max: 4000 }), role('ping', 'Optional role to ping'), str('color', 'Hex colour, e.g. #5B8DEF'), str('image', 'Optional image URL')], PERM.ManageGuild),
  cmd('say', 'Make the bot send a message', [str('message', 'Text to send (use \\n for new lines)', { req: true, max: 2000 }), chan('channel', 'Channel (default: here)', { types: TEXT_CH })], PERM.ManageMessages),
  cmd('remind', 'Set a reminder (e.g. in 10m, 2h, 1d)', [str('when', 'How long from now, e.g. 30m, 2h, 1d12h', { req: true }), str('message', 'What to remind you about', { req: true, max: 500 }),
    bool('here', 'Remind in this channel instead of by DM')], null, false),
  cmd('reminders', 'List or cancel your reminders', [int('cancel', 'Reminder ID to cancel')], null, false),
  cmd('embed', 'Build, preview and send rich embeds', [
    sub('create', 'Open the embed builder (optionally from a saved draft)', [str('draft', 'Saved draft', { auto: true })]),
    sub('edit', 'Edit an embed the bot already sent', [str('message_link', 'Message link', { req: true })]),
    sub('preview', 'Preview a saved draft', [str('draft', 'Draft', { req: true, auto: true })]),
    sub('send', 'Send a saved draft to a channel', [str('draft', 'Draft', { req: true, auto: true }), chan('channel', 'Channel', { req: true, types: TEXT_CH })]),
    sub('drafts', 'List or delete your saved embed drafts', [str('delete', 'Draft to delete', { auto: true })]),
  ], PERM.ManageMessages),
  cmd('ticket', 'Ticket panels, types and ticket actions', [
    sub('panel-create', 'Create a ticket panel', [str('title', 'Panel title', { req: true, max: 256 }), str('description', 'Panel text', { req: true, max: 2000 }),
      str('style', 'Buttons or a dropdown', { choices: [['Buttons', 'buttons'], ['Dropdown', 'select']] }), str('color', 'Hex colour')]),
    sub('type-add', 'Add a ticket type (category) to a panel', [int('panel', 'Panel', { req: true, auto: true }), str('name', 'Type name, e.g. Billing', { req: true, max: 60 }),
      role('support_role', 'Team that handles this type', { req: true }), chan('category', 'Discord category for these tickets', { types: [ChannelType.GuildCategory] }),
      str('emoji', 'Button emoji'), str('description', 'Short description', { max: 100 }), str('welcome', 'Welcome message ({mention}, {number}, {type})', { max: 1500 }),
      role('support_role_2', 'Additional team role'), bool('ping_support', 'Ping the team when opened')]),
    sub('type-remove', 'Remove a ticket type from a panel', [int('panel', 'Panel', { req: true, auto: true }), str('name', 'Type name', { req: true })]),
    sub('panel-send', 'Post a ticket panel to a channel', [int('panel', 'Panel', { req: true, auto: true }), chan('channel', 'Channel', { req: true, types: TEXT_CH })]),
    sub('panels', 'List ticket panels and their types'), sub('panel-delete', 'Delete a ticket panel', [int('panel', 'Panel', { req: true, auto: true })]),
    sub('config', 'Ticket logging and limits', [chan('log_channel', 'Where ticket events are logged', { types: TEXT_CH }), chan('transcript_channel', 'Where transcripts are posted', { types: TEXT_CH }),
      int('max_open', 'Max open tickets per user', { min: 1, max: 10 }), bool('dm_transcript', 'DM the owner a transcript on close')]),
    sub('add', 'Add a user to this ticket', [user('member', 'Member', { req: true })]), sub('remove', 'Remove a user from this ticket', [user('member', 'Member', { req: true })]),
    sub('claim', 'Claim this ticket'), sub('unclaim', 'Release your claim on this ticket'), sub('close', 'Close this ticket', [reason()]),
    sub('reopen', 'Reopen this closed ticket'), sub('transcript', 'Generate an HTML transcript of this ticket'), sub('delete', 'Delete this ticket channel'),
    sub('rename', 'Rename this ticket channel', [str('name', 'New name', { req: true, max: 90 })]),
  ]),
  cmd('welcome', 'Welcome messages and images', [
    sub('setup', 'Configure welcome messages', [chan('channel', 'Welcome channel', { types: TEXT_CH }), str('message', 'Placeholders: {mention} {user} {username} {server} {count}', { max: 1500 }),
      bool('embed', 'Send as an embed'), bool('image', 'Attach a welcome card image'), bool('enabled', 'Turn welcomes on or off'), bool('dm', 'Also DM the welcome')]),
    sub('test', 'Preview the welcome message using yourself')], PERM.ManageGuild),
  cmd('goodbye', 'Goodbye messages', [
    sub('setup', 'Configure goodbye messages', [chan('channel', 'Goodbye channel', { types: TEXT_CH }), str('message', 'Placeholders: {mention} {user} {server} {count}', { max: 1500 }),
      bool('embed', 'Send as an embed'), bool('enabled', 'On or off')]), sub('test', 'Preview the goodbye message using yourself')], PERM.ManageGuild),
  cmd('autorole', 'Roles given automatically on join', [sub('add', 'Give a role automatically when someone joins', [role('role', 'Role', { req: true }), bool('bots', 'Give it to bots instead of humans')]),
    sub('remove', 'Stop giving a role on join', [role('role', 'Role', { req: true })]), sub('list', 'Show auto-roles')], PERM.ManageRoles),
  cmd('logs', 'Server event logging', [sub('setup', 'Set the channel where server events are logged', [chan('channel', 'Log channel', { req: true, types: TEXT_CH })]),
    sub('toggle', 'Turn a log event on or off', [str('event', 'Event', { req: true, choices: Object.entries(LOG_EVENTS).map(([k, l]) => [l, k]) }), bool('enabled', 'On or off', { req: true })]),
    sub('view', 'Show logging settings'), sub('disable', 'Stop all logging')], PERM.ManageGuild),
  cmd('automod', 'Configure auto-moderation', [
    sub('status', 'Show auto-moderation settings'), sub('toggle', 'Turn all auto-moderation on or off', [bool('enabled', 'On or off', { req: true })]),
    sub('antispam', 'Configure anti-spam', [bool('enabled', 'On or off', { req: true }), int('max_messages', 'Messages allowed…', { min: 2, max: 30 }), int('per_seconds', '…within this many seconds', { min: 2, max: 60 }),
      str('action', 'Action', { choices: ACTIONS }), int('timeout_minutes', 'Timeout length', { min: 1, max: 10080 })]),
    sub('antilink', 'Configure anti-link (optionally allow domains)', [bool('enabled', 'On or off', { req: true }), str('action', 'Action', { choices: ACTIONS }),
      str('allow_domain', 'Add a domain to the allow-list (e.g. youtube.com)'), str('remove_domain', 'Remove a domain from the allow-list')]),
    sub('antiinvite', 'Block Discord invite links', [bool('enabled', 'On or off', { req: true }), str('action', 'Action', { choices: ACTIONS })]),
    sub('badwords', 'Manage the blocked words list', [bool('enabled', 'Turn the filter on or off'), str('add', 'Word or phrase to block'), str('remove', 'Word or phrase to unblock'), str('action', 'Action', { choices: ACTIONS })]),
    sub('mentions', 'Limit mass mentions per message', [bool('enabled', 'On or off', { req: true }), int('max_mentions', 'Max mentions', { min: 2, max: 50 }), str('action', 'Action', { choices: ACTIONS })]),
    sub('caps', 'Limit messages that are mostly capitals', [bool('enabled', 'On or off', { req: true }), int('max_percent', 'Max % capitals', { min: 50, max: 100 }),
      int('min_length', 'Only check messages with this many letters', { min: 5, max: 200 }), str('action', 'Action', { choices: ACTIONS })]),
    sub('exempt', 'Exempt a role or channel (run again to remove)', [role('role', 'Role'), chan('channel', 'Channel', { types: TEXT_CH })]),
    sub('logchannel', 'Where auto-moderation actions are reported', [chan('channel', 'Channel', { req: true, types: TEXT_CH })]),
  ], PERM.ManageGuild),
  cmd('antiraid', 'Anti-raid protection', [
    sub('setup', 'Configure anti-raid protection', [bool('enabled', 'On or off', { req: true }), int('joins', 'Joins that trigger protection', { min: 3, max: 100 }),
      int('per_seconds', '…within this many seconds', { min: 5, max: 600 }),
      str('action', 'What to do when triggered', { choices: [['Lockdown (pause invites + max verification)', 'lockdown'], ['Kick new joins', 'kick'], ['Alert only', 'alert']] }),
      int('min_account_age_days', 'Kick accounts younger than this (0 = off)', { min: 0, max: 365 }), chan('alert_channel', 'Where to send raid alerts', { types: TEXT_CH })]),
    sub('lockdown', 'Manually start a raid lockdown', [int('minutes', 'How long (default 30)', { min: 5, max: 1440 })]), sub('lift', 'End a raid lockdown and restore settings'),
  ], PERM.ManageGuild),
  cmd('reactionrole', 'Reaction roles', [sub('add', 'Add a reaction role to a message', [str('message_link', 'Link to the message', { req: true }), str('emoji', 'Emoji', { req: true }), role('role', 'Role to give', { req: true })]),
    sub('remove', 'Remove a reaction role', [str('message_link', 'Link to the message', { req: true }), str('emoji', 'Emoji', { req: true })]), sub('list', 'List reaction roles')], PERM.ManageRoles),
  cmd('buttonroles', 'Button role panels', [
    sub('create', 'Create a button-role panel', [str('title', 'Title', { req: true, max: 256 }), str('description', 'Description', { max: 2000 }),
      str('mode', 'Toggle any number of roles, or allow only one', { choices: [['Multiple roles', 'multi'], ['One role only', 'unique']] })]),
    sub('add', 'Add a role button to a panel', [int('panel', 'Panel', { req: true, auto: true }), role('role', 'Role', { req: true }), str('label', 'Button label', { max: 80 }),
      str('emoji', 'Button emoji'), str('style', 'Colour', { choices: [['Blue', 'blue'], ['Grey', 'grey'], ['Green', 'green'], ['Red', 'red']] })]),
    sub('remove', 'Remove a role button', [int('panel', 'Panel', { req: true, auto: true }), role('role', 'Role', { req: true })]),
    sub('publish', 'Post a panel to a channel', [int('panel', 'Panel', { req: true, auto: true }), chan('channel', 'Channel', { req: true, types: TEXT_CH })]),
    sub('list', 'List button-role panels'), sub('delete', 'Delete a panel', [int('panel', 'Panel', { req: true, auto: true })]),
  ], PERM.ManageRoles),
  cmd('rank', 'Show your (or someone\'s) level and XP', [user('member', 'Member (default: you)')]),
  cmd('leaderboard', 'Top members by XP'),
  cmd('levels', 'Configure the leveling system', [
    sub('config', 'Configure leveling', [bool('enabled', 'Turn leveling on/off'), num('multiplier', 'XP multiplier (0.1-5)', { min: 0.1, max: 5 }), int('cooldown', 'Seconds between XP gains', { min: 0, max: 3600 }),
      bool('announce', 'Announce level-ups'), chan('announce_channel', 'Channel for level-up messages', { types: TEXT_CH }), str('message', 'Level-up message ({mention}, {user}, {level})', { max: 500 }),
      bool('stack_rewards', 'Keep lower reward roles')]),
    sub('reward-add', 'Give a role when members reach a level', [int('level', 'Level', { req: true, min: 1, max: 500 }), role('role', 'Role', { req: true })]),
    sub('reward-remove', 'Remove a level reward', [int('level', 'Level', { req: true }), role('role', 'Role', { req: true })]), sub('rewards', 'List level rewards'),
    sub('noxp', 'Toggle XP gain in a channel', [chan('channel', 'Channel', { req: true, types: TEXT_CH })]),
    sub('setlevel', "Set a member's level", [user('member', 'Member', { req: true }), int('level', 'Level', { req: true, min: 0, max: 500 })]),
    sub('reset', "Reset a member's XP, or everyone's", [user('member', 'Member (leave empty for everyone)')]),
  ], PERM.ManageGuild),
  cmd('customcmd', 'Custom text commands', [
    sub('add', 'Create or update a custom command', [str('name', 'Command name (letters, numbers, - and _)', { req: true, max: 32 }),
      str('response', 'Reply ({mention}, {user}, {server}, {count})', { req: true, max: 2000 }), bool('embed', 'Reply as an embed')]),
    sub('remove', 'Delete a custom command', [str('name', 'Command', { req: true, auto: true })]), sub('list', 'List custom commands'),
    sub('run', 'Run a custom command', [str('name', 'Command', { req: true, auto: true })]),
    sub('settings', 'Set the prefix or turn custom commands off', [str('prefix', 'Prefix, e.g. !', { max: 3 }), bool('enabled', 'On or off')]),
  ]),
  cmd('schedule', 'Scheduled announcements', [
    sub('add', 'Schedule a one-off or repeating announcement', [chan('channel', 'Where to post', { req: true, types: TEXT_CH }), str('message', 'Message text (use \\n for new lines)', { req: true, max: 2000 }),
      str('start_in', 'When to post first, e.g. 10m, 2h, 1d', { req: true }), str('repeat_every', 'Optional repeat interval, e.g. 1d, 1w'), bool('embed', 'Post as an embed (default yes)')]),
    sub('list', 'List scheduled announcements'), sub('remove', 'Cancel a scheduled announcement', [int('schedule_id', 'ID', { req: true })]),
  ], PERM.ManageGuild),
  cmd('backup', 'Automatic server layout backups', [sub('auto', "Automatically back up this server's layout on a schedule",
    [bool('enabled', 'On or off', { req: true }), int('interval_hours', 'Hours between backups', { min: 1, max: 720 }), int('keep', 'How many automatic backups to keep', { min: 1, max: 30 })])], PERM.Administrator),
  cmd('dashboard', 'Open the server control panel', [], PERM.ManageGuild),
  cmd('help', 'Show what Forge can do', [], null, false),
  cmd('preferences', 'Your personal Forge settings', [], null, false),
];

// ============================================================================ RUNTIME STATE
let store; let jobs; let templates; // initialised in start()
const H = {}; // slash command handlers: "name", "name sub"
const AC = {}; // autocomplete handlers: "name sub:option"
const SH = {}; // session panel handlers by kind
const PH = []; // persistent component handlers: [regex, fn]
const opt = (ix) => ({
  s: (n) => ix.options.getString(n), i: (n) => ix.options.getInteger(n), n: (n) => ix.options.getNumber(n), b: (n) => ix.options.getBoolean(n),
  u: (n) => ix.options.getUser(n), r: (n) => ix.options.getRole(n), c: (n) => ix.options.getChannel(n), a: (n) => ix.options.getAttachment(n),
  m: async (n) => { const u = ix.options.getUser(n); return u ? ix.guild.members.fetch(u.id).catch(() => null) : null; },
});
async function readAttachment(attachment, max) {
  if (attachment.size > max) throw new UserError(`**${attachment.name}** is too large.`);
  const res = await fetch(attachment.url, { signal: AbortSignal.timeout(30000) });
  if (!res.ok) throw new UserError(`Couldn't download **${attachment.name}** (HTTP ${res.status}).`);
  return Buffer.from(await res.arrayBuffer());
}

// ============================================================================ BUILD HELPERS
const isAuthorized = (m) => !!m && (m.guild.ownerId === m.id || m.permissions.has(PERM.Administrator) || m.permissions.has(PERM.ManageGuild));
function requireBuildPerms(guild, o = {}) {
  const me = guild.members.me.permissions;
  const missing = [['Manage Channels', me.has(PERM.ManageChannels)], ['Manage Roles', me.has(PERM.ManageRoles)]].filter(([, ok2]) => !ok2).map(([n]) => n);
  if (missing.length) throw new UserError(`I need **${missing.join(', ')}** in this server to build its layout.`);
  const w = [];
  if (!me.has(PERM.Administrator)) w.push("I don't have **Administrator**, so roles and overwrites can only include permissions I have myself.");
  if ((o.settings || o.branding) && !me.has(PERM.ManageGuild)) w.push('I need **Manage Server** to copy settings, name and icon.');
  if ((o.emojis || o.stickers) && !me.has(PERM.ManageGuildExpressions)) w.push('I need **Manage Expressions** to copy emojis and stickers.');
  return w;
}
async function resolveSource(ix, value) {
  value = String(value || '').trim();
  let [kind, id] = value.split(':');
  if (/^\d+$/.test(value)) { kind = 'guild'; id = value; }
  if (kind === 'guild' && /^\d+$/.test(id || '')) {
    const g = ix.client.guilds.cache.get(id);
    if (!g) throw new UserError("I'm not in that server. Invite me to the **source** server first — I can only copy servers I'm a member of.");
    const m = await g.members.fetch(ix.user.id).catch(() => null);
    if (!isAuthorized(m)) throw new UserError(`You need **Administrator** or **Manage Server** in **${g.name}** to copy it.`);
    return { bp: captureGuild(g, { source: `server ${g.name}` }), label: `Server · ${g.name}` };
  }
  if (kind === 'backup' && /^\d+$/.test(id || '')) {
    const r = store.get('SELECT * FROM backups WHERE id = ? AND guild_id = ?', Number(id), ix.guildId);
    if (!r) throw new UserError("That backup doesn't exist in this server.");
    return { bp: normalizeBlueprint(JSON.parse(r.blueprint)), label: `Backup #${r.id} · ${r.name}` };
  }
  if (kind === 'builtin' || kind === 'custom') { const x = templates.load(ix.guildId, value); return { bp: x.bp, label: `Template · ${x.name}` }; }
  throw new UserError('Pick a server, backup or template from the autocomplete list.');
}
async function sourceChoices(ix, current, { backups = true } = {}) {
  current = (current || '').toLowerCase(); const out = [];
  for (const g of ix.client.guilds.cache.values()) {
    const m = g.members.cache.get(ix.user.id);
    if (isAuthorized(m) && (g.name.toLowerCase().includes(current) || g.id.includes(current))) out.push({ name: trunc(`🖥️ ${g.name}${g.id === ix.guildId ? '  (this server)' : ''}`, 100), value: `guild:${g.id}` });
  }
  if (backups) for (const r of store.all('SELECT id, name FROM backups WHERE guild_id = ? ORDER BY id DESC LIMIT 15', ix.guildId))
    if (r.name.toLowerCase().includes(current) || String(r.id).includes(current)) out.push({ name: trunc(`💾 Backup #${r.id} · ${r.name}`, 100), value: `backup:${r.id}` });
  return out.slice(0, 25);
}
function previewPages(bp, title, { subtitle, warnings } = {}) {
  const c = counts(bp);
  const summary = `**${c.categories}** categories · **${c.channels}** channels (\`${c.text}\` text · \`${c.voice}\` voice · \`${c.announcement}\` announcement · \`${c.forum}\` forum · \`${c.stage}\` stage)\n`
    + `**${c.roles}** roles · **${c.overwrites}** permission overwrites${c.emojis || c.stickers ? ` · **${c.emojis}** emojis · **${c.stickers}** stickers` : ''}`;
  const pages = chunk(treeLines(bp), 3400).map((ch, i) => {
    const e = panel(title, `${subtitle ? `${subtitle}\n` : ''}${summary}\n\n${ch}`);
    if (i === 0 && warnings?.length) field(e, 'Heads up', chunk(warnings.slice(0, 6).map((w) => `› ${w}`))[0], false);
    return foot(e, 'Channel layout');
  });
  const rl = roleLines(bp);
  if (rl.length) for (const ch of chunk(rl, 3400)) pages.push(foot(panel(`${title} · Roles`, ch), 'Highest first'));
  return pages;
}
async function startBuild(ix, bp, options, label, onComplete) {
  try {
    const w = requireBuildPerms(ix.guild, options);
    const job = await jobs.start({ guild: ix.guild, bp, options, userId: ix.user.id, source: label, channel: ix.channel, onComplete });
    await ix.followUp({ embeds: [okEmbed(`Build **#${job.id}** started. Live progress is posted in this channel.${w.length ? `\n${w.map((x) => `› ${x}`).join('\n')}` : ''}`)], ...ephemeral });
  } catch (e) {
    if (!(e instanceof UserError)) throw e;
    await ix.followUp({ embeds: [errEmbed(e.message)], ...ephemeral });
  }
}
// Build options panel (preview pager + component toggles + merge/wipe + start)
function openBuildPanel(ix, { pages, options, onStart, allowed, targetName }) {
  const s = newSession(ix.user.id, { kind: 'build', pages, index: 0, options: { ...DEFAULT_OPTIONS, ...options }, onStart,
    allowed: allowed || OPTION_LABELS.map(([k]) => k), targetName, confirming: false });
  return renderBuild(s);
}
function renderBuild(s) {
  const e = EmbedBuilder.from(s.pages[s.index]);
  field(e, 'Will copy', describeOptions(s.options).join('\n'), false);
  if (s.confirming) field(e, '⚠ Confirm destructive build', `This will **delete existing channels and roles** in **${s.targetName}** (except this channel and roles above mine) before building. This can't be undone. Tip: run \`/clone backup\` first.`, false);
  const sel = new StringSelectMenuBuilder().setCustomId(sid(s, 'opts')).setPlaceholder('Choose what to build…')
    .setMinValues(1).addOptions(OPTION_LABELS.filter(([k]) => s.allowed.includes(k)).map(([k, l, d]) => ({ label: l, value: k, description: d, default: !!s.options[k] })));
  sel.setMaxValues(sel.options.length);
  const comps = [row(sel),
    row(btn(sid(s, 'prev'), '‹', ButtonStyle.Secondary, { disabled: s.index === 0 }), btn(sid(s, 'noop'), `${s.index + 1}/${s.pages.length}`, ButtonStyle.Secondary, { disabled: true }),
      btn(sid(s, 'next'), '›', ButtonStyle.Secondary, { disabled: s.index >= s.pages.length - 1 })),
    row(btn(sid(s, 'mode'), s.options.wipe ? 'Mode: Wipe & rebuild' : 'Mode: Merge', s.options.wipe ? ButtonStyle.Danger : ButtonStyle.Secondary),
      btn(sid(s, 'start'), s.confirming ? 'Confirm wipe & build' : 'Start build', s.confirming ? ButtonStyle.Danger : ButtonStyle.Primary, { disabled: s.started }),
      btn(sid(s, 'cancel'), 'Cancel', ButtonStyle.Secondary, { disabled: s.started }))];
  return { embeds: [e], components: comps };
}
SH.build = async (ix, s, action) => {
  if (action === 'opts') { const v = new Set(ix.values); for (const k of s.allowed) s.options[k] = v.has(k); s.confirming = false; }
  else if (action === 'prev') s.index = Math.max(0, s.index - 1);
  else if (action === 'next') s.index = Math.min(s.pages.length - 1, s.index + 1);
  else if (action === 'mode') { s.options.wipe = !s.options.wipe; s.confirming = false; }
  else if (action === 'cancel') { sessions.delete(s.id); return ix.update({ embeds: [panel(null, 'Build cancelled. Nothing was changed.', T.CHARCOAL)], components: [] }); }
  else if (action === 'start') {
    if (s.options.wipe && !s.confirming) { s.confirming = true; return ix.update(renderBuild(s)); }
    if (!OPTION_LABELS.some(([k]) => s.options[k])) return ix.reply({ embeds: [errEmbed('Select at least one thing to build.')], ...ephemeral });
    s.started = true; sessions.delete(s.id);
    await ix.update(renderBuild(s));
    return s.onStart(ix, s.options);
  }
  return ix.update(renderBuild(s));
};
SH.pager = async (ix, s, action) => {
  const last = s.pages.length - 1;
  s.index = { first: 0, prev: Math.max(0, s.index - 1), next: Math.min(last, s.index + 1), last }[action] ?? s.index;
  return ix.update({ embeds: [s.pages[s.index]], components: pagerRow(s) });
};
SH.confirm = async (ix, s, action) => {
  sessions.delete(s.id);
  if (action !== 'yes') return ix.update({ embeds: [panel(null, 'Cancelled.', T.CHARCOAL)], components: [] });
  await ix.update({ components: [] });
  return s.onConfirm(ix);
};

// ============================================================================ /clone
AC['clone preview:source'] = AC['clone start:source'] = AC['clone compare:source'] = AC['clone compare:target'] = (ix, cur) => sourceChoices(ix, cur);
const backupChoices = (ix, cur) => store.all('SELECT id, name, created_at, automatic FROM backups WHERE guild_id = ? ORDER BY id DESC LIMIT 25', ix.guildId)
  .filter((r) => r.name.toLowerCase().includes((cur || '').toLowerCase()) || String(r.id).includes(cur || ''))
  .map((r) => ({ name: trunc(`#${r.id} · ${r.name} · ${new Date(r.created_at * 1000).toISOString().slice(0, 16).replace('T', ' ')}${r.automatic ? ' (auto)' : ''}`, 100), value: String(r.id) }));
AC['clone deletebackup:backup'] = AC['clone restore:backup'] = AC['clone export:backup'] = backupChoices;

async function openCloneBuilder(ix, source, options) {
  requireAdmin(ix);
  if ([`guild:${ix.guildId}`, ix.guildId].includes(String(source).trim())) throw new UserError("That's this server. Pick a different source server, or use `/clone backup` to save this one.");
  await ix.deferReply(ephemeral);
  const { bp, label } = await resolveSource(ix, source);
  const warnings = [...validateBlueprint(bp), ...requireBuildPerms(ix.guild, options)];
  const pages = previewPages(bp, 'Clone preview', { subtitle: `**From** ${label}\n**Into** ${ix.guild.name}`, warnings });
  return ix.followUp({ ...openBuildPanel(ix, { pages, options, targetName: ix.guild.name, onStart: (i2, o2) => startBuild(i2, bp, o2, label) }), ...ephemeral });
}
H['clone preview'] = (ix) => openCloneBuilder(ix, opt(ix).s('source'), {});
H['clone start'] = (ix) => { const x = opt(ix); return openCloneBuilder(ix, x.s('source'), { wipe: !!x.b('wipe'), emojis: !!x.b('emojis'), stickers: !!x.b('stickers'), settings: !!x.b('settings'), branding: !!x.b('branding') }); };
H['clone cancel'] = (ix) => { requireAdmin(ix); return jobs.cancel(ix.guildId) ? ok(ix, 'Cancelling — the build stops after the current step. Use `/clone resume` to continue later.') : fail(ix, "There's no build running in this server."); };
H['clone status'] = (ix) => {
  const j = jobs.active.get(ix.guildId);
  if (j) return respond(ix, { embeds: [jobs.embed(j)] });
  const r = store.get('SELECT * FROM clone_jobs WHERE guild_id = ? ORDER BY id DESC LIMIT 1', ix.guildId);
  if (!r) return respond(ix, { embeds: [panel(null, 'No builds have run in this server yet.', T.CHARCOAL)] });
  const st = JSON.parse(r.state);
  const dot = { completed: T.ON, partial: T.WARN, running: T.WARN }[r.status] ?? T.ERR;
  const e = panel(`${dot}  Build #${r.id} · ${r.status[0].toUpperCase()}${r.status.slice(1)}`,
    `**Source** · ${r.source}\n${bar(st.done.length, Math.max(st.total_steps, 1))}\nCreated \`${st.created}\` · Updated \`${st.updated}\` · Deleted \`${st.deleted}\` · Errors \`${st.errors.length}\``);
  if (r.error) field(e, 'Failure', r.error, false);
  if (st.errors.length) field(e, 'Errors', chunk(st.errors.slice(0, 6).map((x) => `✕ ${x}`))[0], false);
  if (['partial', 'cancelled', 'failed', 'interrupted'].includes(r.status)) field(e, 'Next step', '`/clone resume` retries the remaining steps without duplicating anything.', false);
  field(e, 'Started', ts(r.created_at));
  return respond(ix, { embeds: [foot(e)] });
};
H['clone resume'] = async (ix) => {
  requireAdmin(ix); requireBuildPerms(ix.guild);
  await ix.deferReply(ephemeral);
  const job = await jobs.resume(ix.guild, ix.channel);
  return ix.followUp({ embeds: [okEmbed(`Resuming build **#${job.id}** — ${job.state.done.length} step(s) already done will be skipped.`)], ...ephemeral });
};
function createBackup(guild, userId, name, automatic = false) {
  const bp = captureGuild(guild, { source: 'backup' });
  if (!automatic && store.val('SELECT COUNT(*) AS n FROM backups WHERE guild_id = ? AND automatic = 0', guild.id) >= 25)
    throw new UserError('This server has 25 manual backups. Delete one with `/clone deletebackup` first.');
  const id = store.insert('INSERT INTO backups (guild_id, name, created_by, created_at, automatic, blueprint) VALUES (?, ?, ?, ?, ?, ?)', guild.id, name.slice(0, 80), userId, now(), automatic ? 1 : 0, JSON.stringify(bp));
  return { id, bp };
}
H['clone backup'] = (ix) => {
  requireAdmin(ix);
  const { id, bp } = createBackup(ix.guild, ix.user.id, opt(ix).s('name') || 'Manual backup');
  const c = counts(bp);
  return respond(ix, { embeds: [okEmbed(`Backup **#${id}** saved — ${c.categories} categories, ${c.channels} channels, ${c.roles} roles, ${c.emojis} emojis.\nRestore it any time with \`/clone restore\`.`, 'Backup saved')] });
};
H['clone backups'] = (ix) => {
  const rows = store.all('SELECT * FROM backups WHERE guild_id = ? ORDER BY id DESC', ix.guildId);
  if (!rows.length) return respond(ix, { embeds: [panel('Backups', 'No backups yet. Create one with `/clone backup`.', T.CHARCOAL)] });
  const lines = rows.map((r) => `**#${r.id}** · ${r.name}${r.automatic ? ' · auto' : ''}\n　${ts(r.created_at, 'f')} by <@${r.created_by}>`);
  return paginate(ix, chunk(lines, 2000).map((c) => foot(panel(`Backups · ${rows.length}`, c))));
};
H['clone deletebackup'] = (ix) => {
  requireAdmin(ix);
  const id = Number(opt(ix).s('backup'));
  const r = store.get('SELECT name FROM backups WHERE id = ? AND guild_id = ?', id, ix.guildId);
  if (!r) throw new UserError("That backup doesn't exist in this server.");
  return confirmFlow(ix, warnEmbed(`Delete backup **#${id} · ${r.name}**? This can't be undone.`), async (i2) => {
    store.run('DELETE FROM backups WHERE id = ? AND guild_id = ?', id, ix.guildId);
    await i2.followUp({ embeds: [okEmbed(`Backup **#${id}** deleted.`)], ...ephemeral });
  }, { label: 'Delete', danger: true });
};
H['clone restore'] = async (ix) => {
  requireAdmin(ix);
  const x = opt(ix); const id = x.s('backup');
  if (!/^\d+$/.test(id)) throw new UserError('Pick a backup from the list.');
  const { bp, label } = await resolveSource(ix, `backup:${id}`);
  const options = { wipe: !!x.b('wipe'), settings: true };
  const pages = previewPages(bp, 'Restore preview', { subtitle: `**From** ${label}`, warnings: [...validateBlueprint(bp), ...requireBuildPerms(ix.guild, options)] });
  return respond(ix, openBuildPanel(ix, { pages, options, targetName: ix.guild.name, onStart: (i2, o2) => startBuild(i2, bp, o2, label) }));
};
H['clone export'] = async (ix) => {
  requireAdmin(ix);
  const b = opt(ix).s('backup');
  const { bp, label } = b ? await resolveSource(ix, `backup:${b}`) : { bp: captureGuild(ix.guild, { source: 'export' }), label: ix.guild.name };
  return respond(ix, { embeds: [okEmbed(`Blueprint of **${label}** attached.`)], files: [new AttachmentBuilder(Buffer.from(JSON.stringify(bp, null, 2)), { name: 'server-blueprint.json' })] });
};
H['clone compare'] = async (ix) => {
  await ix.deferReply(ephemeral);
  const x = opt(ix);
  const A = await resolveSource(ix, x.s('source'));
  const B = x.s('target') ? await resolveSource(ix, x.s('target')) : { bp: captureGuild(ix.guild), label: `Server · ${ix.guild.name}` };
  const d = compareBlueprints(A.bp, B.bp);
  const e = panel('Structure comparison', `**A** · ${A.label}\n**B** · ${B.label}\nChanges needed to turn **A** into **B**:`);
  let total = 0;
  for (const [title, key, sym] of [['Roles added', 'roles_added', '+'], ['Roles removed', 'roles_removed', '−'], ['Roles changed', 'roles_changed', '~'],
    ['Categories added', 'categories_added', '+'], ['Categories removed', 'categories_removed', '−'], ['Channels added', 'channels_added', '+'],
    ['Channels removed', 'channels_removed', '−'], ['Channels changed', 'channels_changed', '~']]) {
    total += d[key].length;
    if (d[key].length) field(e, `${title} · ${d[key].length}`, chunk([...d[key].slice(0, 15).map((v2) => `\`${sym}\` ${v2}`), ...(d[key].length > 15 ? [`…and ${d[key].length - 15} more`] : [])])[0], false);
  }
  if (!total) field(e, 'Identical', '✓ No structural differences found.', false);
  const ca = counts(A.bp); const cb = counts(B.bp);
  field(e, 'A', `\`${ca.categories}\` cats · \`${ca.channels}\` channels · \`${ca.roles}\` roles`);
  field(e, 'B', `\`${cb.categories}\` cats · \`${cb.channels}\` channels · \`${cb.roles}\` roles`);
  return ix.followUp({ embeds: [foot(e)], ...ephemeral });
};

// ============================================================================ /imageclone
const icSession = (gid, uid) => {
  const r = store.get('SELECT blueprint, questions FROM ic_sessions WHERE guild_id = ? AND user_id = ?', gid, uid);
  return r && r.blueprint ? { bp: normalizeBlueprint(JSON.parse(r.blueprint)), questions: JSON.parse(r.questions || '[]') } : { bp: null, questions: [] };
};
const icSave = (gid, uid, bp, questions) => store.run('INSERT INTO ic_sessions (guild_id, user_id, blueprint, questions, updated_at) VALUES (?, ?, ?, ?, ?) '
  + 'ON CONFLICT (guild_id, user_id) DO UPDATE SET blueprint = excluded.blueprint, questions = excluded.questions, updated_at = excluded.updated_at',
gid, uid, bp ? JSON.stringify(bp) : null, JSON.stringify(questions), now());
function icRequire(ix) {
  const x = icSession(ix.guildId, ix.user.id);
  if (!x.bp) throw new UserError('No analysed blueprint yet. Upload screenshots with `/imageclone upload`, then run `/imageclone analyze`.');
  return x;
}
H['imageclone upload'] = async (ix) => {
  requireAdmin(ix);
  await ix.deferReply(ephemeral);
  const x = opt(ix);
  const files = ['screenshot1', 'screenshot2', 'screenshot3', 'screenshot4', 'screenshot5'].map((n) => x.a(n)).filter(Boolean);
  const existing = store.all('SELECT sha256, dhash, filename FROM ic_images WHERE guild_id = ? AND user_id = ? ORDER BY id', ix.guildId, ix.user.id);
  const accepted = []; const rejected = [];
  for (const file of files) {
    if (existing.length >= CONFIG.maxScreenshots) { rejected.push(`**${file.name}** — limit of ${CONFIG.maxScreenshots} screenshots reached (use \`/imageclone clear\`).`); continue; }
    if (file.contentType && !['image/png', 'image/jpeg', 'image/webp', 'image/gif'].includes(file.contentType.split(';')[0])) { rejected.push(`**${file.name}** — not a PNG/JPEG/WEBP/GIF image.`); continue; }
    try {
      const data = await readAttachment(file, 8 * 1024 * 1024);
      const fp = await fingerprint(data);
      const dup = duplicateOf(fp, existing);
      if (dup) { rejected.push(`**${file.name}** — duplicate screenshot (${dup}), skipped.`); continue; }
      store.run('INSERT INTO ic_images (guild_id, user_id, sha256, dhash, filename, media_type, data, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?)',
        ix.guildId, ix.user.id, fp.sha256, fp.dhash, file.name.slice(0, 100), fp.media, data, now());
      existing.push({ sha256: fp.sha256, dhash: fp.dhash, filename: file.name });
      accepted.push(`**${file.name}** · ${fp.width}×${fp.height}`);
    } catch (e) { if (!(e instanceof UserError)) throw e; rejected.push(`**${file.name}** — ${e.message}`); }
  }
  const e = panel('Screenshots', `**${existing.length}/${CONFIG.maxScreenshots}** screenshot(s) ready for analysis.`);
  if (accepted.length) field(e, '✓ Added', accepted.join('\n'), false);
  if (rejected.length) field(e, '✕ Skipped', rejected.join('\n'), false);
  field(e, 'Next', 'Upload more (top to bottom works best) or run `/imageclone analyze`.', false);
  return ix.followUp({ embeds: [foot(e)], ...ephemeral });
};
H['imageclone clear'] = (ix) => {
  store.run('DELETE FROM ic_images WHERE guild_id = ? AND user_id = ?', ix.guildId, ix.user.id);
  store.run('DELETE FROM ic_sessions WHERE guild_id = ? AND user_id = ?', ix.guildId, ix.user.id);
  return ok(ix, 'Cleared your screenshots and blueprint.');
};
H['imageclone analyze'] = async (ix) => {
  requireAdmin(ix);
  if (!CONFIG.visionConfigured()) throw new UserError("Screenshot recognition isn't configured on this bot. The bot owner must set `ANTHROPIC_API_KEY` (or `VISION_PROVIDER=openai` + `OPENAI_API_KEY`).");
  const rows = store.all('SELECT * FROM ic_images WHERE guild_id = ? AND user_id = ? ORDER BY id', ix.guildId, ix.user.id);
  if (!rows.length) throw new UserError('Upload at least one screenshot first with `/imageclone upload`.');
  await ix.deferReply(ephemeral);
  const model = CONFIG.visionProvider === 'openai' ? CONFIG.openaiModel : CONFIG.anthropicModel;
  await ix.editReply({ embeds: [panel('Analysing screenshots', bar(0, rows.length))] });
  const results = []; const failures = [];
  for (let i = 0; i < rows.length; i++) {
    try { results.push(normalizeResult(await analyzeImage(Buffer.from(rows[i].data), rows[i].media_type, i + 1, rows.length))); } catch (e) {
      if (!(e instanceof UserError)) { log.error('vision', 'analysis failed', e); failures.push(`**${rows[i].filename}** — unexpected error while analysing.`); } else failures.push(`**${rows[i].filename}** — ${e.message}`);
      if (e instanceof VisionError && /API key|configured/.test(e.message)) break;
    }
    await ix.editReply({ embeds: [panel('Analysing screenshots', `${bar(i + 1, rows.length)}\nRead \`${i + 1}/${rows.length}\` · model \`${model}\``)] }).catch(() => {});
  }
  if (!results.length) throw new UserError(`None of the screenshots could be analysed:\n${failures.join('\n').slice(0, 1500)}`);
  const { bp, questions } = buildFromLayout(mergeResults(results), results.length);
  icSave(ix.guildId, ix.user.id, bp, questions);
  const open = unresolved(questions);
  const pages = previewPages(bp, 'Screenshot blueprint', { subtitle: `Read **${results.length}** screenshot(s).${open.length ? `\n**${open.length}** thing(s) were unclear — I'll ask you instead of guessing.` : ''}`, warnings: failures.map((f2) => `Couldn't read ${f2}`) });
  return ix.editReply(icActions(ix, pages, open.length > 0));
};
function icActions(ix, pages, hasQuestions) {
  const s = newSession(ix.user.id, { kind: 'icact', pages, index: 0 });
  const r = row(btn(sid(s, 'answer'), 'Answer questions', ButtonStyle.Primary, { disabled: !hasQuestions }), btn(sid(s, 'edit'), 'Edit blueprint'), btn(sid(s, 'build'), 'Build', ButtonStyle.Success));
  if (pages.length > 1) r.addComponents(btn(sid(s, 'next'), 'Next page ›'));
  return { embeds: [pages[0]], components: [r] };
}
SH.icact = async (ix, s, action) => {
  if (action === 'answer') return openQuestions(ix);
  if (action === 'edit') return openEditor(ix);
  if (action === 'build') return beginIcCreate(ix);
  s.index = (s.index + 1) % s.pages.length;
  return ix.update({ embeds: [s.pages[s.index]] });
};
H['imageclone preview'] = (ix) => {
  const { bp, questions } = icRequire(ix); const open = unresolved(questions);
  const pages = previewPages(bp, 'Screenshot blueprint', { subtitle: open.length ? `**${open.length}** open question(s) — answer them before building.` : 'All questions answered.' });
  if (open.length) field(pages[0], 'Open questions', chunk(open.slice(0, 8).map((q) => `› ${q.text}`))[0], false);
  return respond(ix, icActions(ix, pages, open.length > 0));
};
H['imageclone edit'] = async (ix) => {
  requireAdmin(ix);
  const x = opt(ix); const file = x.a('json_file');
  if (file) {
    let bp;
    try { bp = normalizeBlueprint(JSON.parse((await readAttachment(file, 512 * 1024)).toString('utf8'))); } catch (e) { throw new UserError(`That isn't a valid blueprint: ${e.message}`); }
    bp.emojis = []; bp.stickers = []; bp.icon_url = null;
    const { questions } = icSession(ix.guildId, ix.user.id);
    questions.forEach((q) => { q.resolved = true; });
    icSave(ix.guildId, ix.user.id, bp, questions);
    return ok(ix, 'Blueprint replaced from your file. Run `/imageclone preview` to review it.');
  }
  const { bp } = icRequire(ix);
  if (x.b('export')) return respond(ix, { embeds: [okEmbed('Here\'s your blueprint. Edit it and upload with `/imageclone edit json_file:`.')], files: [new AttachmentBuilder(Buffer.from(JSON.stringify(bp, null, 2)), { name: 'screenshot-blueprint.json' })] });
  return openEditor(ix);
};
H['imageclone questions'] = (ix) => openQuestions(ix);
H['imageclone create'] = (ix) => beginIcCreate(ix);
function beginIcCreate(ix) {
  requireAdmin(ix);
  const { bp, questions } = icRequire(ix);
  if (unresolved(questions).length) return openQuestions(ix, true);
  if (!bp.categories.length && !bp.uncategorized.length) throw new UserError('The blueprint has no channels. Edit it with `/imageclone edit` first.');
  const options = { roles: bp.roles.some((r) => !r.is_default), branding: false };
  const pages = previewPages(bp, 'Build from screenshots', { subtitle: `**Into** ${ix.guild.name}`, warnings: [...validateBlueprint(bp), ...requireBuildPerms(ix.guild, options)] });
  return respond(ix, openBuildPanel(ix, { pages, options, allowed: ['roles', 'channels', 'overwrites', 'branding'], targetName: ix.guild.name,
    onStart: (i2, o2) => startBuild(i2, bp, o2, `Screenshots (${bp.meta.images ?? '?'} images)`) }));
}
// ---- questions walkthrough
function openQuestions(ix, beforeBuild = false) {
  const { questions } = icRequire(ix);
  if (!unresolved(questions).length) return ok(ix, "No open questions — you're ready for `/imageclone create`.");
  const s = newSession(ix.user.id, { kind: 'qs', beforeBuild });
  return respond(ix, renderQuestions(ix, s));
}
function renderQuestions(ix, s) {
  const { questions } = icSession(ix.guildId, s.ownerId);
  const q = questions.find((x) => !x.resolved);
  if (!q) return { embeds: [okEmbed('All questions answered. Press **Build** or run `/imageclone create`.', 'Blueprint ready')], components: [row(btn(sid(s, 'build'), 'Build', ButtonStyle.Success))] };
  const e = panel(`${s.beforeBuild ? 'Answer before building' : 'Question'} · ${unresolved(questions).length} left`, q.text);
  if (q.suggestion) field(e, 'Best guess', `\`${q.suggestion}\``, false);
  if (q.kind === 'general') field(e, 'How to answer', 'Use **Edit blueprint** to fix it, then press **Done** — or add a note.', false);
  const comps = [];
  if (q.options?.length) comps.push(row(new StringSelectMenuBuilder().setCustomId(sid(s, 'choose')).setPlaceholder('Choose the right option…').addOptions(q.options.slice(0, 25).map((x) => ({ label: x, value: x })))));
  const r = row();
  if (q.suggestion && q.kind !== 'channel_type') r.addComponents(btn(sid(s, 'accept'), 'Looks right', ButtonStyle.Success));
  if (q.kind !== 'channel_type') r.addComponents(btn(sid(s, 'type'), q.kind === 'general' ? 'Done / add note' : 'Type correction', ButtonStyle.Primary));
  r.addComponents(btn(sid(s, 'edit'), 'Edit blueprint'));
  if (q.kind === 'general' && q.target) r.addComponents(btn(sid(s, 'remove'), 'Remove item'));
  comps.push(r);
  return { embeds: [foot(e)], components: comps };
}
SH.qs = async (ix, s, action) => {
  if (action === 'build') return beginIcCreate(ix);
  if (action === 'edit') return openEditor(ix);
  const { bp, questions } = icSession(ix.guildId, s.ownerId);
  const q = questions.find((x) => !x.resolved);
  if (!q) return ix.update(renderQuestions(ix, s));
  if (action === 'type') return ix.showModal(modal(sid(s, 'm:answer'), 'Your answer', [{ id: 'v', label: 'Correct value (exact text, emojis kept)', value: q.suggestion, max: 100, required: q.kind !== 'general' }]));
  let answer = null;
  if (action === 'choose') answer = ix.values[0];
  else if (action === 'accept') answer = q.suggestion;
  else if (action === 'm:answer') answer = ix.fields.getTextInputValue('v');
  if (action === 'remove') { try { if (q.target) edit.remove(bp, q.target); } catch { /* already gone */ } q.resolved = true; q.answer = 'removed'; } else edit.answer(bp, q, answer);
  icSave(ix.guildId, s.ownerId, bp, questions);
  return ix.isModalSubmit() ? ix.update(renderQuestions(ix, s)) : ix.update(renderQuestions(ix, s));
};
// ---- blueprint editor
function openEditor(ix) {
  icRequire(ix);
  const s = newSession(ix.user.id, { kind: 'edit', selected: null, page: 0, status: null });
  return respond(ix, renderEditor(ix, s));
}
function renderEditor(ix, s) {
  const { bp } = icSession(ix.guildId, s.ownerId);
  const items = editItems(bp);
  const pages = Math.max(1, Math.ceil(items.length / 25)); s.page = Math.min(s.page, pages - 1);
  const slice = items.slice(s.page * 25, s.page * 25 + 25);
  const lines = items.map(([k, l]) => (k === s.selected ? `▶ **${l.trim()}**` : l));
  const e = panel('Blueprint editor', chunk(lines.length ? lines : ['*Empty blueprint — add a category or channel.*'], 3600)[0]);
  const c = counts(bp);
  field(e, 'Totals', `\`${c.categories}\` categories · \`${c.channels}\` channels · \`${c.roles}\` roles`, false);
  if (s.status) field(e, 'Last change', s.status, false);
  const kind = items.find(([k]) => k === s.selected)?.[2] ?? null;
  const sel = new StringSelectMenuBuilder().setCustomId(sid(s, 'select')).setPlaceholder(`Select an item to edit (page ${s.page + 1}/${pages})`)
    .addOptions(slice.length ? slice.map(([k, l, kd]) => ({ label: trunc(l.trim(), 100), value: k, description: kd, default: k === s.selected })) : [{ label: '(empty)', value: '__none__' }]).setDisabled(!slice.length);
  return { embeds: [foot(e, 'Select an item, then choose an action')], components: [row(sel),
    row(btn(sid(s, 'rename'), 'Rename', ButtonStyle.Primary, { disabled: !kind }), btn(sid(s, 'type'), 'Change type', ButtonStyle.Secondary, { disabled: kind !== 'channel' }),
      btn(sid(s, 'topic'), 'Topic', ButtonStyle.Secondary, { disabled: kind !== 'channel' }), btn(sid(s, 'private'), 'Private', ButtonStyle.Secondary, { disabled: !['channel', 'category'].includes(kind) }),
      btn(sid(s, 'delete'), 'Delete', ButtonStyle.Danger, { disabled: !kind })),
    row(btn(sid(s, 'up'), '▲ Up', ButtonStyle.Secondary, { disabled: !kind }), btn(sid(s, 'down'), '▼ Down', ButtonStyle.Secondary, { disabled: !kind }),
      btn(sid(s, 'addch'), '+ Channel', ButtonStyle.Success), btn(sid(s, 'addcat'), '+ Category', ButtonStyle.Success), btn(sid(s, 'addrole'), '+ Role', ButtonStyle.Success)),
    row(btn(sid(s, 'pprev'), '‹ Page', ButtonStyle.Secondary, { disabled: s.page === 0 }), btn(sid(s, 'pnext'), 'Page ›', ButtonStyle.Secondary, { disabled: s.page >= pages - 1 }),
      btn(sid(s, 'done'), 'Done', ButtonStyle.Primary))] };
}
SH.edit = async (ix, s, action) => {
  const { bp, questions } = icSession(ix.guildId, s.ownerId);
  const commit = (status) => { s.status = status; icSave(ix.guildId, s.ownerId, bp, questions); return ix.update(renderEditor(ix, s)); };
  const cur = () => { const [, o2] = locate(bp, s.selected); return o2; };
  switch (action) {
    case 'select': s.selected = ix.values[0] === '__none__' ? null : ix.values[0]; return ix.update(renderEditor(ix, s));
    case 'pprev': s.page = Math.max(0, s.page - 1); return ix.update(renderEditor(ix, s));
    case 'pnext': s.page++; return ix.update(renderEditor(ix, s));
    case 'rename': return ix.showModal(modal(sid(s, 'm:rename'), 'Rename', [{ id: 'v', label: 'New name (Unicode & emojis kept)', value: cur().name, required: true }]));
    case 'topic': return ix.showModal(modal(sid(s, 'm:topic'), 'Channel description', [{ id: 'v', label: 'Description / topic', value: cur().topic, long: true, max: 1024 }]));
    case 'addch': return ix.showModal(modal(sid(s, 'm:addch'), 'Add channel', [{ id: 'v', label: 'Channel name (emojis & Unicode kept)', required: true }, { id: 't', label: 'Type: text, voice, announcement, forum, stage', value: 'text', required: true, max: 20 }]));
    case 'addcat': return ix.showModal(modal(sid(s, 'm:addcat'), 'Add category', [{ id: 'v', label: 'Category name', required: true }]));
    case 'addrole': return ix.showModal(modal(sid(s, 'm:addrole'), 'Add role', [{ id: 'v', label: 'Role name', required: true }]));
    case 'm:rename': { const old = edit.rename(bp, s.selected, ix.fields.getTextInputValue('v')); return commit(`Renamed **${old}** → **${ix.fields.getTextInputValue('v')}**`); }
    case 'm:topic': edit.setTopic(bp, s.selected, ix.fields.getTextInputValue('v')); return commit('Updated the description.');
    case 'type': { const o2 = cur(); const n2 = CHANNEL_TYPES[(CHANNEL_TYPES.indexOf(o2.type) + 1) % CHANNEL_TYPES.length]; edit.setType(bp, s.selected, n2); return commit(`**${o2.name}** is now a **${n2}** channel (press again to cycle).`); }
    case 'private': { const o2 = cur(); const was = edit.isPrivate(o2); edit.setPrivate(bp, s.selected, !was); return commit(`**${o2.name}** is now ${was ? 'public' : 'private (hidden from @everyone)'}.`); }
    case 'delete': { const what = edit.remove(bp, s.selected); s.selected = null; return commit(`Deleted ${what}.`); }
    case 'up': edit.move(bp, s.selected, -1); return commit('Moved up.');
    case 'down': edit.move(bp, s.selected, 1); return commit('Moved down.');
    case 'm:addch': {
      let catKey = null;
      if (findCategory(bp, s.selected || '')) catKey = s.selected; else { const fc = findChannel(bp, s.selected || ''); if (fc?.[0]) catKey = fc[0].key; }
      const spec = edit.addChannel(bp, catKey, ix.fields.getTextInputValue('v'), ix.fields.getTextInputValue('t').trim().toLowerCase());
      s.selected = spec.key; return commit(`Added **${spec.name}**.`);
    }
    case 'm:addcat': { const c2 = edit.addCategory(bp, ix.fields.getTextInputValue('v')); s.selected = c2.key; return commit(`Added category **${c2.name}**.`); }
    case 'm:addrole': { const r2 = edit.addRole(bp, ix.fields.getTextInputValue('v')); s.selected = r2.key; return commit(`Added role **${r2.name}**.`); }
    case 'done': { sessions.delete(s.id); const out = renderEditor(ix, s); field(out.embeds[0], 'Saved', 'Run `/imageclone create` to build it, or `/imageclone preview` to review.', false); return ix.update({ embeds: out.embeds, components: [] }); }
    default: return ix.update(renderEditor(ix, s));
  }
};

// ============================================================================ /templates & /template
const allTemplateChoices = (ix, cur) => templates.list(ix.guildId).filter((r) => r.name.toLowerCase().includes((cur || '').toLowerCase()))
  .map((r) => ({ name: trunc(`${r.emoji} ${r.name}${r.builtin ? '' : ' (custom)'}`, 100), value: r.id })).slice(0, 25);
const customTemplateChoices = (ix, cur) => templates.customRows(ix.guildId).filter((r) => r.name.toLowerCase().includes((cur || '').toLowerCase()))
  .map((r) => ({ name: trunc(`📁 ${r.name}`, 100), value: String(r.id) })).slice(0, 25);
AC['template preview:template'] = AC['template apply:template'] = allTemplateChoices;
AC['template delete:template'] = AC['template share:template'] = customTemplateChoices;

function templateExtraPages(bp, title) {
  const pages = []; const rules = bp.meta.rules || []; const bots = bp.meta.bots || [];
  if (rules.length || bots.length) {
    const e = panel(`${title} · Rules & integrations`);
    if (rules.length) field(e, 'Suggested rules', chunk(rules.map((r, i) => `**${i + 1}.** ${r}`))[0], false);
    if (bots.length) field(e, 'Recommended bots & integrations', chunk(bots.map(([n, d]) => `› **${n}** — ${d}`))[0], false);
    pages.push(foot(e));
  }
  const lines = bp.categories.filter((c) => c.overwrites.length).map((c) => `**${c.name}** — ${c.overwrites.map((o2) => {
    const r = roleByKey(bp, o2.target); const name = r ? r.name : o2.target;
    const tag = BigInt(o2.allow) ? (BigInt(o2.allow) & VIEW ? 'full access' : 'can post') : (BigInt(o2.deny) & VIEW ? 'hidden' : 'read-only');
    return `${name}: ${tag}`;
  }).join('; ')}`);
  if (lines.length) pages.push(foot(panel(`${title} · Permissions`, chunk(lines, 3500)[0])));
  return pages;
}
function showTemplatePreview(ix, ref) {
  const { bp, name } = templates.load(ix.guildId, ref);
  const pages = [...previewPages(bp, name), ...templateExtraPages(bp, name)];
  const s = newSession(ix.user.id, { kind: 'tplp', ref, pages, index: 0 });
  return respond(ix, renderTplPreview(s));
}
const renderTplPreview = (s) => ({ embeds: [s.pages[s.index]], components: [row(btn(sid(s, 'prev'), '‹'), btn(sid(s, 'noop'), `${s.index + 1}/${s.pages.length}`, ButtonStyle.Secondary, { disabled: true }),
  btn(sid(s, 'next'), '›'), btn(sid(s, 'apply'), 'Customise & apply', ButtonStyle.Success))] });
SH.tplp = async (ix, s, action) => {
  if (action === 'apply') return openCustomizer(ix, s.ref, false);
  s.index = (s.index + (action === 'next' ? 1 : -1) + s.pages.length) % s.pages.length;
  return ix.update(renderTplPreview(s));
};
H.templates = (ix) => {
  const s = newSession(ix.user.id, { kind: 'tplb', refs: templates.list(ix.guildId), page: 0 });
  return respond(ix, renderBrowser(s));
};
function renderBrowser(s) {
  const per = 10; const pages = Math.max(1, Math.ceil(s.refs.length / per)); const slice = s.refs.slice(s.page * per, s.page * per + per);
  const e = panel(`Template library · ${s.refs.length} templates`, 'Pick a template below to preview, customise and apply it.');
  for (const r of slice) field(e, `${r.emoji}  ${r.name}${r.builtin ? '' : '  · custom'}`, `${trunc(r.description, 90)}\n\`${r.categories}\` cats · \`${r.channels}\` channels · \`${r.roles}\` roles`, false);
  return { embeds: [foot(e, `Page ${s.page + 1}/${pages}`)], components: [
    row(new StringSelectMenuBuilder().setCustomId(sid(s, 'pick')).setPlaceholder('Preview a template…').addOptions(slice.map((r) => ({ label: trunc(r.name, 100), value: r.id, emoji: r.builtin ? r.emoji : '📁', description: trunc(r.description, 100) })))),
    row(btn(sid(s, 'prev'), '‹ Prev', ButtonStyle.Secondary, { disabled: s.page === 0 }), btn(sid(s, 'next'), 'Next ›', ButtonStyle.Secondary, { disabled: s.page >= pages - 1 }))] };
}
SH.tplb = async (ix, s, action) => {
  if (action === 'pick') return showTemplatePreview(ix, ix.values[0]);
  s.page += action === 'next' ? 1 : -1;
  return ix.update(renderBrowser(s));
};
H['template preview'] = (ix) => showTemplatePreview(ix, opt(ix).s('template'));
H['template apply'] = (ix) => openCustomizer(ix, opt(ix).s('template'), !!opt(ix).b('wipe'));
function openCustomizer(ix, ref, wipe) {
  requireAdmin(ix);
  const { bp, name } = templates.load(ix.guildId, ref);
  const s = newSession(ix.user.id, { kind: 'tplc', bp, title: name, wipe, keep: new Set(bp.categories.map((c) => c.key)), style: 'keep', roles: true, postRules: !!(bp.meta.rules || []).length });
  return respond(ix, renderCustomizer(s));
}
function customized(s) {
  const bp = clone(s.bp); const overflow = new Set(bp.categories.slice(25).map((c) => c.key));
  bp.categories = bp.categories.filter((c) => s.keep.has(c.key) || overflow.has(c.key));
  restyle(bp, s.style);
  return bp;
}
function renderCustomizer(s) {
  const bp = customized(s); const c = counts(bp);
  const e = panel(`Customise · ${s.title}`, chunk(treeLines(bp), 3000)[0]);
  field(e, 'Result', `\`${c.categories}\` categories · \`${c.channels}\` channels · \`${s.roles ? c.roles : 0}\` roles`); field(e, 'Channel style', `\`${s.style}\``);
  const cats = s.bp.categories.slice(0, 25);
  const styles = [['keep', 'Keep template style', '👋・welcome'], ['dot', 'Dot separator', '👋・welcome'], ['bar', 'Bar separator', '👋┃welcome'], ['pipe', 'Thin bar separator', '👋│welcome'],
    ['arrow', 'Arrow separator', '👋»welcome'], ['dash', 'Dash separator', '👋-welcome'], ['plain', 'Plain (no emoji)', 'welcome']];
  const comps = [];
  if (cats.length) comps.push(row(new StringSelectMenuBuilder().setCustomId(sid(s, 'cats')).setPlaceholder('Categories to include…').setMinValues(0).setMaxValues(cats.length)
    .addOptions(cats.map((cat) => ({ label: trunc(cat.name, 100), value: cat.key, description: `${cat.channels.length} channel(s)`, default: s.keep.has(cat.key) })))));
  comps.push(row(new StringSelectMenuBuilder().setCustomId(sid(s, 'style')).setPlaceholder('Channel naming style…').addOptions(styles.map(([v2, l, d]) => ({ label: l, value: v2, description: d, default: v2 === s.style })))));
  comps.push(row(btn(sid(s, 'roles'), `Roles: ${s.roles ? 'On' : 'Off'}`, s.roles ? ButtonStyle.Primary : ButtonStyle.Secondary),
    btn(sid(s, 'rules'), `Post rules: ${s.postRules ? 'On' : 'Off'}`, s.postRules ? ButtonStyle.Primary : ButtonStyle.Secondary, { disabled: !(s.bp.meta.rules || []).length }),
    btn(sid(s, 'go'), 'Continue ›', ButtonStyle.Success)));
  return { embeds: [foot(e, 'Pick categories and a naming style, then continue')], components: comps };
}
SH.tplc = async (ix, s, action) => {
  if (action === 'cats') s.keep = new Set(ix.values);
  else if (action === 'style') s.style = ix.values[0];
  else if (action === 'roles') s.roles = !s.roles;
  else if (action === 'rules') s.postRules = !s.postRules;
  else if (action === 'go') {
    const bp = customized(s);
    if (!bp.categories.length && !bp.uncategorized.length) return ix.reply({ embeds: [errEmbed('Select at least one category.')], ...ephemeral });
    sessions.delete(s.id);
    const options = { roles: s.roles, wipe: s.wipe };
    const pages = previewPages(bp, `Apply · ${s.title}`, { warnings: [...validateBlueprint(bp), ...requireBuildPerms(ix.guild, options)] });
    const post = s.postRules;
    return ix.update(openBuildPanel(ix, { pages, options, allowed: ['roles', 'channels', 'overwrites', 'settings'], targetName: ix.guild.name,
      onStart: (i2, o2) => startBuild(i2, bp, o2, `Template · ${s.title}`, post ? (guild, state) => postRules(guild, bp, state) : undefined) }));
  }
  return ix.update(renderCustomizer(s));
};
async function postRules(guild, bp, state) {
  const rules = bp.meta.rules || []; if (!rules.length) return;
  for (const [, ch] of iterChannels(bp)) {
    if (!normName(ch.name).includes('rules') || !['text', 'announcement'].includes(ch.type)) continue;
    const target = guild.channels.cache.get(state.id_map[ch.key]) || await guild.channels.fetch(state.id_map[ch.key]).catch(() => null);
    if (target?.isTextBased()) {
      const e = panel(`📜  ${guild.name} Rules`, rules.map((r, i) => `**${i + 1}.** ${r}`).join('\n\n')).setFooter({ text: 'Breaking the rules may result in a warning, timeout or ban.' });
      await target.send({ embeds: [e] }); return;
    }
  }
}
H['template create'] = (ix) => {
  requireAdmin(ix);
  const x = opt(ix); const bp = captureGuild(ix.guild, { emojis: false, stickers: false, source: 'template' });
  const id = templates.save(ix.guildId, ix.user.id, x.s('name'), x.s('description'), bp); const c = counts(bp);
  return ok(ix, `Saved custom template **${x.s('name')}** (#${id}) — ${c.categories} categories, ${c.channels} channels, ${c.roles} roles.\nShare it with \`/template share\`.`);
};
H['template delete'] = (ix) => {
  requireAdmin(ix);
  const id = Number(opt(ix).s('template'));
  const r = templates.customRows(ix.guildId).find((x) => x.id === id);
  if (!r) throw new UserError("Pick one of this server's custom templates. Built-in templates can't be deleted.");
  return confirmFlow(ix, warnEmbed(`Delete custom template **${r.name}**? Share codes for it stop working.`), async (i2) => {
    const name = templates.remove(ix.guildId, id);
    await i2.followUp({ embeds: [okEmbed(`Deleted template **${name}**.`)], ...ephemeral });
  }, { label: 'Delete', danger: true });
};
H['template share'] = (ix) => {
  requireAdmin(ix);
  const x = opt(ix); const id = Number(x.s('template'));
  if (!Number.isInteger(id)) throw new UserError("Pick one of this server's custom templates.");
  if (x.b('revoke')) { store.run('UPDATE templates SET share_code = NULL WHERE id = ? AND guild_id = ?', id, ix.guildId); return ok(ix, 'Share code revoked.'); }
  const { bp, name } = templates.load(ix.guildId, `custom:${id}`);
  const code = templates.shareCode(ix.guildId, id);
  const e = panel('Template shared', `**${name}**\n\nShare code: \`${code}\`\n\nAdmins of another server with Forge can run \`/template import code:\` with this code, or upload the attached JSON with \`/template import file:\`.`);
  return respond(ix, { embeds: [foot(e)], files: [new AttachmentBuilder(TemplateManager.exportJson(bp, name), { name: `forge-template-${id}.json` })] });
};
H['template import'] = async (ix) => {
  requireAdmin(ix);
  const x = opt(ix); const code = x.s('code'); const file = x.a('file');
  if (!!code === !!file) throw new UserError('Provide either a share `code` or a JSON `file`.');
  const src = code ? templates.byCode(code) : TemplateManager.parseExport(await readAttachment(file, 512 * 1024));
  const id = templates.save(ix.guildId, ix.user.id, x.s('name') || src.name, src.description, src.bp);
  return ok(ix, `Imported **${x.s('name') || src.name}** as custom template #${id}. Apply it with \`/template apply\`.`);
};

// ============================================================================ MOD LOG
const ACTION_STYLE = { ban: ['Banned', T.ERROR], unban: ['Unbanned', T.SUCCESS], kick: ['Kicked', T.WARNING], timeout: ['Timed out', T.WARNING],
  untimeout: ['Timeout removed', T.SUCCESS], warn: ['Warned', T.WARNING], purge: ['Messages purged', T.CHARCOAL], lock: ['Channel locked', T.CHARCOAL],
  unlock: ['Channel unlocked', T.CHARCOAL], slowmode: ['Slowmode changed', T.CHARCOAL], nickname: ['Nickname changed', T.CHARCOAL],
  role_add: ['Role added', T.ACCENT], role_remove: ['Role removed', T.ACCENT], automod: ['Auto-moderation', T.WARNING], antiraid: ['Anti-raid', T.ERROR], delwarn: ['Warning removed', T.SUCCESS] };
function logChannel(guild, event) {
  const lg = store.config(guild.id).logs;
  if (!lg.channel_id || !lg.events[event]) return null;
  const ch = guild.channels.cache.get(lg.channel_id);
  if (!ch?.isTextBased()) return null;
  const p = ch.permissionsFor(guild.members.me);
  return p?.has(PERM.SendMessages) && p.has(PERM.EmbedLinks) ? ch : null;
}
async function recordCase(guild, action, targetId, moderator, reasonText, { duration, extra, mention } = {}) {
  const id = store.insert('INSERT INTO mod_cases (guild_id, action, user_id, moderator_id, reason, duration_seconds, created_at) VALUES (?, ?, ?, ?, ?, ?, ?)',
    guild.id, action, targetId, moderator.id, String(reasonText || '').slice(0, 500), duration ?? null, now());
  const ch = logChannel(guild, 'moderation');
  if (ch) {
    const [title, color] = ACTION_STYLE[action] || [action, T.CHARCOAL];
    const e = panel(`${title} · Case #${id}`, null, color);
    field(e, 'Target', `${mention || `<@${targetId}>`}\n\`${targetId}\``); field(e, 'Moderator', `<@${moderator.id}>`);
    if (duration) field(e, 'Duration', fmtDuration(duration));
    field(e, 'Reason', reasonText || 'No reason given', false);
    if (extra) field(e, 'Details', extra, false);
    await ch.send({ embeds: [foot(e)] }).catch(() => log.warn('modlog', `couldn't write mod log in ${guild.id}`));
  }
  return id;
}
async function notifyUser(guild, u, action, reasonText, duration) {
  if (!store.config(guild.id).moderation.dm_on_action) return false;
  if (action === 'warn' && !store.prefs(u.id).dm_mod_notices) return false;
  const [title, color] = ACTION_STYLE[action] || [action, T.CHARCOAL];
  const e = panel(`${title} in ${guild.name}`, null, color);
  field(e, 'Reason', reasonText || 'No reason given', false);
  if (duration) field(e, 'Duration', fmtDuration(duration));
  try { await u.send({ embeds: [foot(e)] }); return true; } catch { return false; }
}
const check = (actor, target) => { const p = canModerate(actor, target); if (p) throw new UserError(p); };
const auditReason = (ix, r) => `${ix.user.tag ?? ix.user.username} · ${r || 'No reason'}`.slice(0, 512);

// ============================================================================ MODERATION
H.ban = async (ix) => {
  requirePerm(ix, PERM.BanMembers, 'Ban Members'); requireBotPerm(ix.guild, PERM.BanMembers, 'Ban Members');
  const x = opt(ix); const u = x.u('user'); const r = x.s('reason'); const m = await x.m('user');
  if (m) { check(ix.member, m); await notifyUser(ix.guild, m, 'ban', r); }
  await ix.guild.members.ban(u.id, { reason: auditReason(ix, r), deleteMessageSeconds: x.i('delete_messages') || 0 });
  const id = await recordCase(ix.guild, 'ban', u.id, ix.user, r);
  return ok(ix, `Banned **${u.username}** · case #${id}`, false);
};
H.unban = async (ix) => {
  requirePerm(ix, PERM.BanMembers, 'Ban Members'); requireBotPerm(ix.guild, PERM.BanMembers, 'Ban Members');
  const id = opt(ix).s('user_id').trim();
  if (!/^\d+$/.test(id)) throw new UserError('Provide the numeric user ID (right-click the user → Copy User ID).');
  try { await ix.guild.members.unban(id, auditReason(ix, opt(ix).s('reason'))); } catch (e) { if (e?.status === 404) throw new UserError("That user isn't banned."); throw e; }
  const c = await recordCase(ix.guild, 'unban', id, ix.user, opt(ix).s('reason'));
  return ok(ix, `Unbanned <@${id}> · case #${c}`, false);
};
H.kick = async (ix) => {
  requirePerm(ix, PERM.KickMembers, 'Kick Members'); requireBotPerm(ix.guild, PERM.KickMembers, 'Kick Members');
  const m = await opt(ix).m('member'); if (!m) throw new UserError("That user isn't in this server.");
  check(ix.member, m); const r = opt(ix).s('reason');
  await notifyUser(ix.guild, m, 'kick', r); await m.kick(auditReason(ix, r));
  const c = await recordCase(ix.guild, 'kick', m.id, ix.user, r);
  return ok(ix, `Kicked **${m.user.username}** · case #${c}`, false);
};
H.timeout = async (ix) => {
  requirePerm(ix, PERM.ModerateMembers, 'Timeout Members'); requireBotPerm(ix.guild, PERM.ModerateMembers, 'Timeout Members');
  const m = await opt(ix).m('member'); if (!m) throw new UserError("That user isn't in this server.");
  check(ix.member, m);
  const secs = parseDuration(opt(ix).s('duration'));
  if (secs > 28 * 86400) throw new UserError('Discord timeouts can be at most 28 days.');
  if (m.permissions.has(PERM.Administrator)) throw new UserError("Administrators can't be timed out.");
  const r = opt(ix).s('reason');
  await m.timeout(secs * 1000, auditReason(ix, r)); await notifyUser(ix.guild, m, 'timeout', r, secs);
  const c = await recordCase(ix.guild, 'timeout', m.id, ix.user, r, { duration: secs });
  return ok(ix, `Timed out **${m.user.username}** for **${fmtDuration(secs)}** · case #${c}`, false);
};
H.untimeout = async (ix) => {
  requirePerm(ix, PERM.ModerateMembers, 'Timeout Members');
  const m = await opt(ix).m('member'); if (!m) throw new UserError("That user isn't in this server.");
  if (!m.isCommunicationDisabled()) throw new UserError(`${m} isn't timed out.`);
  check(ix.member, m); await m.timeout(null, auditReason(ix, opt(ix).s('reason')));
  const c = await recordCase(ix.guild, 'untimeout', m.id, ix.user, opt(ix).s('reason'));
  return ok(ix, `Removed timeout for **${m.user.username}** · case #${c}`, false);
};
H.warn = async (ix) => {
  requirePerm(ix, PERM.ModerateMembers, 'Timeout Members');
  const m = await opt(ix).m('member'); if (!m) throw new UserError("That user isn't in this server.");
  if (m.user.bot) throw new UserError("Bots can't be warned.");
  check(ix.member, m); const r = opt(ix).s('reason');
  const wid = store.insert('INSERT INTO warnings (guild_id, user_id, moderator_id, reason, created_at) VALUES (?, ?, ?, ?, ?)', ix.guildId, m.id, ix.user.id, r.slice(0, 500), now());
  const total = store.val('SELECT COUNT(*) AS n FROM warnings WHERE guild_id = ? AND user_id = ?', ix.guildId, m.id);
  const dm = await notifyUser(ix.guild, m, 'warn', r);
  const c = await recordCase(ix.guild, 'warn', m.id, ix.user, r, { extra: `Warning #${wid} · total ${total}` });
  return ok(ix, `Warned **${m.user.username}** (warning #${wid}, ${total} total) · case #${c}${dm ? '' : "\n*Couldn't DM them.*"}`, false);
};
H.warnings = (ix) => {
  requirePerm(ix, PERM.ModerateMembers, 'Timeout Members');
  const u = opt(ix).u('member');
  const rows = store.all('SELECT * FROM warnings WHERE guild_id = ? AND user_id = ? ORDER BY id DESC', ix.guildId, u.id);
  if (!rows.length) return respond(ix, { embeds: [panel(`Warnings · ${u.username}`, '✓ No warnings.', T.CHARCOAL)] });
  const lines = rows.map((r) => `**#${r.id}** · ${ts(r.created_at, 'd')} by <@${r.moderator_id}>\n　${trunc(r.reason || '—', 200)}`);
  return paginate(ix, chunk(lines, 2000).map((c) => foot(panel(`Warnings · ${u.username} · ${rows.length}`, c).setThumbnail(u.displayAvatarURL()))));
};
H.delwarn = async (ix) => {
  requirePerm(ix, PERM.ModerateMembers, 'Timeout Members');
  const id = opt(ix).i('warning_id');
  const r = store.get('SELECT user_id FROM warnings WHERE id = ? AND guild_id = ?', id, ix.guildId);
  if (!r) throw new UserError(`Warning #${id} doesn't exist in this server.`);
  store.run('DELETE FROM warnings WHERE id = ?', id);
  await recordCase(ix.guild, 'delwarn', r.user_id, ix.user, `Removed warning #${id}`);
  return ok(ix, `Removed warning #${id}.`);
};
H.modlogs = (ix) => {
  requirePerm(ix, PERM.ModerateMembers, 'Timeout Members');
  const u = opt(ix).u('user');
  const rows = store.all('SELECT * FROM mod_cases WHERE guild_id = ? AND user_id = ? ORDER BY id DESC LIMIT 100', ix.guildId, u.id);
  if (!rows.length) return respond(ix, { embeds: [panel(`Cases · ${u.username}`, 'No moderation history.', T.CHARCOAL)] });
  const lines = rows.map((r) => `**#${r.id}** \`${r.action}\` ${ts(r.created_at, 'd')} by <@${r.moderator_id}>${r.duration_seconds ? ` · ${fmtDuration(r.duration_seconds)}` : ''}\n　${trunc(r.reason || '—', 150)}`);
  return paginate(ix, chunk(lines, 2000).map((c) => foot(panel(`Cases · ${u.username} · ${rows.length}`, c))));
};
H.purge = async (ix) => {
  requirePerm(ix, PERM.ManageMessages, 'Manage Messages'); requireBotPerm(ix.guild, PERM.ManageMessages, 'Manage Messages');
  const x = opt(ix); const amount = x.i('amount'); const u = x.u('user'); const contains = x.s('contains'); const bots = x.b('bots');
  const ch = ix.channel;
  if (!ch?.isTextBased() || !ch.messages) throw new UserError('Purge only works in text channels and threads.');
  await ix.deferReply(ephemeral);
  let scanned = 0; let before; const toDelete = [];
  while (scanned < amount) {
    const batch = await ch.messages.fetch({ limit: Math.min(100, amount - scanned), ...(before ? { before } : {}) });
    if (!batch.size) break;
    scanned += batch.size; before = batch.last().id;
    for (const m of batch.values()) {
      if (m.pinned || (u && m.author.id !== u.id) || (bots && !m.author.bot) || (contains && !(m.content || '').toLowerCase().includes(contains.toLowerCase()))) continue;
      toDelete.push(m);
    }
  }
  const cutoff = Date.now() - 14 * 86400 * 1000 + 60000;
  const recent = toDelete.filter((m) => m.createdTimestamp > cutoff); const old = toDelete.filter((m) => m.createdTimestamp <= cutoff);
  for (let i = 0; i < recent.length; i += 100) {
    const part = recent.slice(i, i + 100);
    if (part.length === 1) await part[0].delete(); else await ch.bulkDelete(part.map((m) => m.id), true);
  }
  for (const m of old) await m.delete().catch(() => {});
  await recordCase(ix.guild, 'purge', ch.id, ix.user, null, { extra: `${toDelete.length} message(s) in ${ch}`, mention: `${ch}` });
  return ix.followUp({ embeds: [okEmbed(`Deleted **${toDelete.length}** message(s). Pinned messages were kept; messages older than 14 days are deleted one by one.`)], ...ephemeral });
};
async function setLock(ix, ch, locked, r) {
  const ev = ix.guild.roles.everyone; const v2 = locked ? false : null;
  const ow = { SendMessages: v2, SendMessagesInThreads: v2, CreatePublicThreads: v2, AddReactions: v2 };
  if (ch.type === ChannelType.GuildVoice) ow.Connect = v2;
  await ch.permissionOverwrites.edit(ev, ow, { reason: auditReason(ix, r || (locked ? 'lock' : 'unlock')) });
}
H.lock = async (ix) => {
  requirePerm(ix, PERM.ManageChannels, 'Manage Channels'); requireBotPerm(ix.guild, PERM.ManageRoles, 'Manage Roles');
  const ch = opt(ix).c('channel') || ix.channel; const r = opt(ix).s('reason');
  await setLock(ix, ch, true, r); await recordCase(ix.guild, 'lock', ch.id, ix.user, r, { mention: `${ch}` });
  return respond(ix, { embeds: [panel(`🔒  ${ch.name} locked`, r || 'This channel has been locked by staff.', T.CHARCOAL)] }, { ephemeralReply: false });
};
H.unlock = async (ix) => {
  requirePerm(ix, PERM.ManageChannels, 'Manage Channels'); requireBotPerm(ix.guild, PERM.ManageRoles, 'Manage Roles');
  const ch = opt(ix).c('channel') || ix.channel; const r = opt(ix).s('reason');
  await setLock(ix, ch, false, r); await recordCase(ix.guild, 'unlock', ch.id, ix.user, r, { mention: `${ch}` });
  return respond(ix, { embeds: [panel(`🔓  ${ch.name} unlocked`, r || 'You can chat here again.', T.SUCCESS)] }, { ephemeralReply: false });
};
H.slowmode = async (ix) => {
  requirePerm(ix, PERM.ManageChannels, 'Manage Channels'); requireBotPerm(ix.guild, PERM.ManageChannels, 'Manage Channels');
  const ch = opt(ix).c('channel') || ix.channel; const d = opt(ix).s('delay').trim();
  if (!('rateLimitPerUser' in ch)) throw new UserError('Slowmode works in text channels, threads, voice chats and forums.');
  const secs = ['0', 'off', 'none'].includes(d) ? 0 : parseDuration(/^\d+$/.test(d) ? `${d}s` : d);
  if (secs > 21600) throw new UserError('Slowmode can be at most 6 hours.');
  await ch.setRateLimitPerUser(secs, `Slowmode by ${ix.user.username}`);
  await recordCase(ix.guild, 'slowmode', ch.id, ix.user, null, { extra: `${ch}: ${secs ? fmtDuration(secs) : 'off'}`, mention: `${ch}` });
  return ok(ix, `Slowmode in ${ch} is now **${secs ? fmtDuration(secs) : 'off'}**.`);
};
H.nickname = async (ix) => {
  requirePerm(ix, PERM.ManageNicknames, 'Manage Nicknames'); requireBotPerm(ix.guild, PERM.ManageNicknames, 'Manage Nicknames');
  const m = await opt(ix).m('member'); if (!m) throw new UserError("That user isn't in this server.");
  if (m.id !== ix.user.id) check(ix.member, m);
  const nick = opt(ix).s('nickname'); const old = m.displayName;
  await m.setNickname(nick || null, `Nickname by ${ix.user.username}`);
  await recordCase(ix.guild, 'nickname', m.id, ix.user, null, { extra: `${old} → ${nick || m.user.username}` });
  return ok(ix, `Nickname for ${m}: **${old}** → **${nick || m.user.username}**`);
};
async function roleChange(ix, add) {
  requirePerm(ix, PERM.ManageRoles, 'Manage Roles'); requireBotPerm(ix.guild, PERM.ManageRoles, 'Manage Roles');
  const m = await opt(ix).m('member'); const r = opt(ix).r('role');
  if (!m) throw new UserError("That user isn't in this server.");
  const p = botCanManageRole(ix.guild, r); if (p) throw new UserError(p);
  if (ix.user.id !== ix.guild.ownerId && r.comparePositionTo(ix.member.roles.highest) >= 0) throw new UserError(`${r} is equal to or above your highest role.`);
  if (add === m.roles.cache.has(r.id)) throw new UserError(add ? `${m} already has ${r}.` : `${m} doesn't have ${r}.`);
  await (add ? m.roles.add(r, `Role add by ${ix.user.username}`) : m.roles.remove(r, `Role remove by ${ix.user.username}`));
  await recordCase(ix.guild, add ? 'role_add' : 'role_remove', m.id, ix.user, null, { extra: r.name });
  return ok(ix, add ? `Gave ${r} to ${m}.` : `Removed ${r} from ${m}.`);
}
H['role add'] = (ix) => roleChange(ix, true);
H['role remove'] = (ix) => roleChange(ix, false);

// ============================================================================ UTILITY
H.userinfo = async (ix) => {
  const m = (await opt(ix).m('member')) || ix.member;
  const e = panel(m.displayName, `${m} · \`${m.id}\``, m.displayColor || T.ACCENT).setThumbnail(m.displayAvatarURL());
  field(e, 'Username', m.user.username); field(e, 'Account created', ts(m.user.createdTimestamp / 1000));
  if (m.joinedTimestamp) field(e, 'Joined server', ts(m.joinedTimestamp / 1000));
  const roles = m.roles.cache.filter((r) => r.id !== ix.guildId).sort((a2, b2) => b2.position - a2.position).map((r) => `${r}`);
  field(e, `Roles · ${roles.length}`, roles.join(' ') || 'None', false);
  const badges = [m.id === ix.guild.ownerId && '👑 Owner', m.permissions.has(PERM.Administrator) && '🛡️ Administrator', m.premiumSinceTimestamp && '💎 Booster',
    m.user.bot && '🤖 Bot', m.isCommunicationDisabled() && `⏳ Timed out until ${ts(m.communicationDisabledUntilTimestamp / 1000, 'f')}`].filter(Boolean);
  if (badges.length) field(e, 'Status', badges.join('\n'), false);
  return respond(ix, { embeds: [foot(e)] }, { ephemeralReply: false });
};
H.serverinfo = (ix) => {
  const g = ix.guild; const e = panel(g.name, g.description || null);
  if (g.iconURL()) e.setThumbnail(g.iconURL()); if (g.bannerURL()) e.setImage(g.bannerURL({ size: 1024 }));
  const ch = g.channels.cache;
  field(e, 'Owner', `<@${g.ownerId}>`); field(e, 'Created', ts(g.createdTimestamp / 1000)); field(e, 'Members', `\`${g.memberCount}\``);
  field(e, 'Channels', `\`${ch.filter((c) => c.type === ChannelType.GuildText).size}\` text · \`${ch.filter((c) => c.type === ChannelType.GuildVoice).size}\` voice · \`${ch.filter((c) => c.type === ChannelType.GuildCategory).size}\` categories`);
  field(e, 'Roles', `\`${g.roles.cache.size - 1}\``); field(e, 'Emojis', `\`${g.emojis.cache.size}\``);
  field(e, 'Boosts', `Level \`${g.premiumTier}\` · \`${g.premiumSubscriptionCount || 0}\` boosts`); field(e, 'Verification', `\`${GuildVerificationLevel[g.verificationLevel]}\``); field(e, 'ID', `\`${g.id}\``);
  return respond(ix, { embeds: [foot(e)] }, { ephemeralReply: false });
};
H.avatar = async (ix) => {
  const u = opt(ix).u('user') || ix.user; const serverAv = opt(ix).b('server_avatar') !== false;
  const m = ix.guild ? await ix.guild.members.fetch(u.id).catch(() => null) : null;
  const url = (serverAv && m ? m.displayAvatarURL({ size: 1024 }) : u.displayAvatarURL({ size: 1024 }));
  const e = panel(`${u.displayName ?? u.username}'s avatar`, ['png', 'webp', 'jpg'].map((f2) => `[${f2.toUpperCase()}](${(serverAv && m ? m : u).displayAvatarURL({ size: 1024, extension: f2 })})`).join(' · ')).setImage(url);
  return respond(ix, { embeds: [foot(e)] }, { ephemeralReply: false });
};
H.banner = async (ix) => {
  const u = await ix.client.users.fetch((opt(ix).u('user') || ix.user).id, { force: true });
  const b = u.bannerURL({ size: 1024 });
  if (!b) throw new UserError(`${u} doesn't have a banner${u.hexAccentColor ? ` (their accent colour is \`${u.hexAccentColor}\`)` : ''}.`);
  return respond(ix, { embeds: [foot(panel(`${u.displayName ?? u.username}'s banner`).setImage(b))] }, { ephemeralReply: false });
};
H.membercount = (ix) => {
  const g = ix.guild; const humans = g.members.cache.filter((m) => !m.user.bot).size; const bots = g.members.cache.filter((m) => m.user.bot).size;
  const e = panel('Members', `# ${g.memberCount.toLocaleString()}`); field(e, 'Humans', `\`${humans}\``); field(e, 'Bots', `\`${bots}\``);
  return respond(ix, { embeds: [foot(e)] }, { ephemeralReply: false });
};
H.ping = async (ix) => {
  const t0 = Date.now(); await ix.reply({ embeds: [panel('Pong', 'Measuring…')], ...ephemeral });
  const rtt = Date.now() - t0; const d0 = process.hrtime.bigint(); store.val('SELECT 1 AS one'); const dbms = Number(process.hrtime.bigint() - d0) / 1e6;
  const ws = ix.client.ws.ping; const dot = ws < 200 ? T.ON : ws < 500 ? T.WARN : T.ERR;
  const e = panel(`${dot}  Pong`); field(e, 'Gateway', `\`${Math.round(ws)} ms\``); field(e, 'Round trip', `\`${rtt} ms\``); field(e, 'Database', `\`${dbms.toFixed(2)} ms\``);
  return ix.editReply({ embeds: [foot(e)] });
};
H.botinfo = (ix) => {
  const c = ix.client; const e = panel(T.BRAND, 'Server cloning, screenshot-to-server AI, templates and a full management suite.');
  if (c.user) e.setThumbnail(c.user.displayAvatarURL());
  field(e, 'Servers', `\`${c.guilds.cache.size}\``); field(e, 'Users', `\`${c.guilds.cache.reduce((n, g) => n + (g.memberCount || 0), 0).toLocaleString()}\``);
  field(e, 'Commands', `\`${COMMANDS.length}\` top-level`); field(e, 'Uptime', `\`${fmtDuration(process.uptime())}\``); field(e, 'Latency', `\`${Math.round(c.ws.ping)} ms\``);
  field(e, 'Database', '`SQLite`'); field(e, 'Vision AI', `${status(CONFIG.visionConfigured())} \`${CONFIG.visionProvider}\``);
  field(e, 'Runtime', `\`Node ${process.version} · discord.js ${require('discord.js').version}\``, false);
  return respond(ix, { embeds: [foot(e)] });
};
H.invite = (ix) => {
  const id = ix.client.user.id;
  const url = `https://discord.com/oauth2/authorize?client_id=${id}&scope=bot+applications.commands&permissions=8`;
  const scoped = new PermissionsBitField(['ManageChannels', 'ManageRoles', 'ManageGuild', 'ManageGuildExpressions', 'KickMembers', 'BanMembers', 'ModerateMembers',
    'ManageMessages', 'ManageNicknames', 'ViewAuditLog', 'SendMessages', 'EmbedLinks', 'AttachFiles', 'ReadMessageHistory', 'AddReactions', 'ViewChannel', 'ManageThreads']).bitfield;
  return respond(ix, { embeds: [foot(panel('Add Forge to your server', 'Cloning roles and permission overwrites works best with **Administrator**. The scoped link grants only what each feature needs.'))],
    components: [row(new ButtonBuilder().setStyle(ButtonStyle.Link).setLabel('Invite (recommended)').setURL(url),
      new ButtonBuilder().setStyle(ButtonStyle.Link).setLabel('Invite (scoped permissions)').setURL(`https://discord.com/oauth2/authorize?client_id=${id}&scope=bot+applications.commands&permissions=${scoped}`))] });
};
// polls
const LETTERS = ['🇦', '🇧', '🇨', '🇩', '🇪', '🇫', '🇬', '🇭', '🇮', '🇯'];
function renderPoll(pid) {
  const p = store.get('SELECT * FROM polls WHERE id = ?', pid); if (!p) return null;
  const options = JSON.parse(p.options);
  const counts2 = Object.fromEntries(store.all('SELECT option_index, COUNT(*) AS n FROM poll_votes WHERE poll_id = ? GROUP BY option_index', pid).map((r) => [r.option_index, r.n]));
  const total = Object.values(counts2).reduce((x, y) => x + y, 0);
  const lines = options.map((o2, i) => { const n2 = counts2[i] || 0; const pct = total ? (n2 / total) * 100 : 0; const fl = Math.round((pct / 100) * 14);
    return `${LETTERS[i]}  **${o2}**\n\`${'█'.repeat(fl)}${'░'.repeat(14 - fl)}\` ${pct.toFixed(1)}% · ${n2}`; });
  const closed = !!p.closed;
  const e = panel(`${closed ? '🏁' : '📊'}  ${p.question}`, lines.join('\n'), closed ? T.CHARCOAL : T.ACCENT);
  field(e, 'Votes', `\`${total}\``); field(e, 'Status', closed ? 'Poll closed' : p.ends_at ? `Ends ${ts(p.ends_at)}` : 'Open until ended');
  e.setFooter({ text: `${T.BRAND} poll #${pid} · one vote per person, click again to change` });
  const btns = options.map((o2, i) => btn(`poll:${pid}:${i}`, trunc(o2, 70), ButtonStyle.Secondary, { emoji: LETTERS[i], disabled: closed }));
  btns.push(btn(`pollend:${pid}`, 'End poll', ButtonStyle.Danger, { disabled: closed }));
  const rows = []; for (let i = 0; i < btns.length; i += 5) rows.push(row(...btns.slice(i, i + 5)));
  return { embeds: [e], components: rows };
}
async function closePoll(client, pid) {
  const p = store.get('SELECT * FROM polls WHERE id = ?', pid); if (!p || p.closed) return;
  store.run('UPDATE polls SET closed = 1 WHERE id = ?', pid);
  const ch = client.channels.cache.get(p.channel_id);
  if (ch && p.message_id) await ch.messages.edit(p.message_id, renderPoll(pid)).catch(() => {});
}
H.poll = async (ix) => {
  requirePerm(ix, PERM.ManageMessages, 'Manage Messages');
  const x = opt(ix); const opts = x.s('options').split('|').map((s2) => s2.trim().slice(0, 80)).filter(Boolean);
  if (opts.length < 2 || opts.length > 10) throw new UserError('Provide between 2 and 10 options separated by `|`.');
  const ends = x.s('duration') ? now() + parseDuration(x.s('duration')) : null;
  const pid = store.insert('INSERT INTO polls (guild_id, channel_id, author_id, question, options, ends_at) VALUES (?, ?, ?, ?, ?, ?)', ix.guildId, ix.channelId, ix.user.id, x.s('question'), JSON.stringify(opts), ends);
  const res = await ix.reply({ ...renderPoll(pid), withResponse: true });
  const msgId = res?.resource?.message?.id || (await ix.fetchReply()).id;
  store.run('UPDATE polls SET message_id = ? WHERE id = ?', msgId, pid);
};
PH.push([/^poll:(\d+):(\d+)$/, async (ix, m) => {
  const pid = Number(m[1]); const p = store.get('SELECT closed, ends_at FROM polls WHERE id = ?', pid);
  if (!p || p.closed || (p.ends_at && p.ends_at < now())) return ix.reply({ embeds: [errEmbed('This poll has ended.')], ...ephemeral });
  store.run('INSERT INTO poll_votes (poll_id, user_id, option_index) VALUES (?, ?, ?) ON CONFLICT (poll_id, user_id) DO UPDATE SET option_index = excluded.option_index', pid, ix.user.id, Number(m[2]));
  return ix.update(renderPoll(pid));
}]);
PH.push([/^pollend:(\d+)$/, async (ix, m) => {
  const pid = Number(m[1]); const p = store.get('SELECT author_id FROM polls WHERE id = ?', pid);
  if (!p || (ix.user.id !== p.author_id && !hasPerm(ix.member, PERM.ManageMessages))) return ix.reply({ embeds: [errEmbed('Only the poll creator or moderators can end it.')], ...ephemeral });
  store.run('UPDATE polls SET closed = 1 WHERE id = ?', pid);
  return ix.update(renderPoll(pid));
}]);
H.announce = async (ix) => {
  requirePerm(ix, PERM.ManageGuild, 'Manage Server');
  const x = opt(ix); const ch = x.c('channel'); const ping = x.r('ping'); const img = x.s('image');
  const p = ch.permissionsFor(ix.guild.members.me);
  if (!p?.has(PERM.SendMessages) || !p.has(PERM.EmbedLinks)) throw new UserError(`I can't send embeds in ${ch}.`);
  const e = panel(x.s('title'), x.s('message').replace(/\\n/g, '\n'), parseColor(x.s('color'), T.ACCENT)).setAuthor({ name: ix.guild.name, iconURL: ix.guild.iconURL() || undefined });
  if (img) { if (!/^https?:\/\//.test(img)) throw new UserError('The image must be a direct http(s) link.'); e.setImage(img); }
  const everyone = ping && ping.id === ix.guildId;
  const msg = await ch.send({ content: ping ? (everyone ? '@everyone' : `${ping}`) : undefined, embeds: [foot(e, `Posted by ${ix.member.displayName}`)],
    allowedMentions: everyone ? { parse: hasPerm(ix.member, PERM.MentionEveryone) ? ['everyone'] : [] } : { roles: ping ? [ping.id] : [], users: [] } });
  if (ch.type === ChannelType.GuildAnnouncement) await msg.crosspost().catch(() => {});
  return ok(ix, `Announcement posted in ${ch}.`);
};
H.say = async (ix) => {
  requirePerm(ix, PERM.ManageMessages, 'Manage Messages');
  const ch = opt(ix).c('channel') || ix.channel;
  await ch.send({ content: opt(ix).s('message').replace(/\\n/g, '\n'), allowedMentions: { parse: ['users'] } });
  return ok(ix, `Sent in ${ch}.`);
};
H.remind = (ix) => {
  const x = opt(ix); const secs = parseDuration(x.s('when'));
  if (secs > 365 * 86400) throw new UserError('Reminders can be at most a year away.');
  if (store.val('SELECT COUNT(*) AS n FROM reminders WHERE user_id = ?', ix.user.id) >= 25) throw new UserError('You already have 25 pending reminders. Remove some with `/reminders`.');
  const due = now() + secs;
  const id = store.insert('INSERT INTO reminders (user_id, guild_id, channel_id, message, due_at, created_at) VALUES (?, ?, ?, ?, ?, ?)', ix.user.id, ix.guildId, x.b('here') ? ix.channelId : null, x.s('message'), due, now());
  return ok(ix, `Reminder **#${id}** set for ${ts(due, 'F')} (${ts(due)})${x.b('here') ? ' in this channel.' : ' by DM.'}`);
};
H.reminders = (ix) => {
  const cancel = opt(ix).i('cancel');
  if (cancel !== null) {
    if (!store.get('SELECT id FROM reminders WHERE id = ? AND user_id = ?', cancel, ix.user.id)) throw new UserError("You don't have a reminder with that ID.");
    store.run('DELETE FROM reminders WHERE id = ?', cancel); return ok(ix, `Cancelled reminder #${cancel}.`);
  }
  const rows = store.all('SELECT * FROM reminders WHERE user_id = ? ORDER BY due_at', ix.user.id);
  if (!rows.length) return respond(ix, { embeds: [panel('Reminders', 'You have no pending reminders.', T.CHARCOAL)] });
  return respond(ix, { embeds: [foot(panel(`Reminders · ${rows.length}`, rows.map((r) => `**#${r.id}** ${ts(r.due_at)} — ${trunc(r.message, 100)}`).join('\n')))] });
};
H.serverstats = (ix) => {
  const g = ix.guild; const t2 = Date.now(); const humans = g.members.cache.filter((m) => !m.user.bot);
  const joined = (days) => humans.filter((m) => m.joinedTimestamp && t2 - m.joinedTimestamp < days * 86400000).size;
  const ch = g.channels.cache; const c = (type) => ch.filter((x) => x.type === type).size;
  const e = panel(`${g.name} · Statistics`); if (g.iconURL()) e.setThumbnail(g.iconURL());
  field(e, 'Members', `\`${g.memberCount}\` total\n\`${humans.size}\` humans · \`${g.members.cache.size - humans.size}\` bots`);
  field(e, 'Growth', `\`+${joined(7)}\` last 7 days\n\`+${joined(30)}\` last 30 days`);
  field(e, 'Staff', `\`${humans.filter((m) => m.permissions.has(PERM.ManageMessages)).size}\` with mod permissions`);
  field(e, 'Channels', `\`${c(ChannelType.GuildText)}\` text · \`${c(ChannelType.GuildVoice)}\` voice\n\`${c(ChannelType.GuildForum)}\` forum · \`${c(ChannelType.GuildStageVoice)}\` stage · \`${c(ChannelType.GuildCategory)}\` cats`);
  field(e, 'Roles & emojis', `\`${g.roles.cache.size - 1}\` roles\n\`${g.emojis.cache.size}\` emojis · \`${g.stickers.cache.size}\` stickers`);
  field(e, 'Boosts', `Tier \`${g.premiumTier}\`\n\`${g.premiumSubscriptionCount || 0}\` boosts`);
  const cases = store.val('SELECT COUNT(*) AS n FROM mod_cases WHERE guild_id = ? AND created_at > ?', g.id, now() - 30 * 86400);
  const open = store.val("SELECT COUNT(*) AS n FROM tickets WHERE guild_id = ? AND status = 'open'", g.id);
  const msgs = store.val('SELECT COALESCE(SUM(messages), 0) AS n FROM levels WHERE guild_id = ?', g.id);
  field(e, 'Activity', `\`${msgs}\` messages tracked\n\`${cases}\` mod cases (30d) · \`${open}\` open tickets`);
  const top = store.all('SELECT user_id, level FROM levels WHERE guild_id = ? ORDER BY xp DESC LIMIT 3', g.id);
  if (top.length) field(e, 'Top members', top.map((r, i) => `\`${i + 1}.\` <@${r.user_id}> · lvl ${r.level}`).join('\n'), false);
  return respond(ix, { embeds: [foot(e)] }, { ephemeralReply: false });
};

// ============================================================================ EMBED BUILDER
const blankEmbed = () => ({ title: 'New embed', description: 'Use the buttons below to build your embed.', color: T.ACCENT });
const toEmbed = (d) => { const e = new EmbedBuilder(d); if (!(d.title || d.description || d.fields?.length || d.image || d.author)) e.setDescription('​'); return e; };
const urlOk = (u) => !u || /^https?:\/\//.test(u);
const saveDraft = (gid, uid, name, data) => store.run('INSERT INTO embed_drafts (guild_id, user_id, name, data, updated_at) VALUES (?, ?, ?, ?, ?) ON CONFLICT (guild_id, user_id, name) DO UPDATE SET data = excluded.data, updated_at = excluded.updated_at', gid, uid, name, JSON.stringify(data), now());
function loadDraft(ix, name) {
  const r = store.get('SELECT data FROM embed_drafts WHERE guild_id = ? AND user_id = ? AND name = ?', ix.guildId, ix.user.id, name);
  if (!r) throw new UserError(`You don't have a draft called \`${name}\`.`); return JSON.parse(r.data);
}
const draftChoices = (ix, cur) => store.all('SELECT name FROM embed_drafts WHERE guild_id = ? AND user_id = ? ORDER BY updated_at DESC LIMIT 25', ix.guildId, ix.user.id)
  .filter((r) => r.name.toLowerCase().includes((cur || '').toLowerCase())).map((r) => ({ name: r.name, value: r.name }));
AC['embed create:draft'] = AC['embed preview:draft'] = AC['embed send:draft'] = AC['embed drafts:delete'] = draftChoices;
function renderEmbedBuilder(s, note) {
  const where = s.editing ? `Editing [this message](${s.editing.url})` : s.target ? `Sending to <#${s.target}>` : 'Pick a channel to send to';
  const content = `**Embed builder**${s.name ? ` · draft \`${s.name}\`` : ''} — ${where}${note ? `\n✓ ${note}` : ''}`;
  const comps = [row(btn(sid(s, 'title'), 'Title & text', ButtonStyle.Primary), btn(sid(s, 'color'), 'Colour'), btn(sid(s, 'author'), 'Author'), btn(sid(s, 'footer'), 'Footer'), btn(sid(s, 'images'), 'Images')),
    row(btn(sid(s, 'field'), '+ Field', ButtonStyle.Success), btn(sid(s, 'unfield'), '− Last field'), btn(sid(s, 'ts'), s.data.timestamp ? 'Timestamp: On' : 'Timestamp: Off'),
      btn(sid(s, 'save'), 'Save draft'), btn(sid(s, 'reset'), 'Reset', ButtonStyle.Danger))];
  if (!s.editing) comps.push(row(new ChannelSelectMenuBuilder().setCustomId(sid(s, 'chan')).setPlaceholder('Choose a channel to send to…').setChannelTypes(...TEXT_CH)));
  comps.push(row(btn(sid(s, 'send'), s.editing ? 'Apply edit' : 'Send', ButtonStyle.Success, { disabled: !s.editing && !s.target })));
  return { content, embeds: [toEmbed(s.data)], components: comps };
}
SH.emb = async (ix, s, action) => {
  const d = s.data; const v2 = (k) => ix.fields.getTextInputValue(k).trim();
  const bad = (t2) => ix.reply({ embeds: [errEmbed(t2)], ...ephemeral });
  const done = (note) => ix.update(renderEmbedBuilder(s, note));
  switch (action) {
    case 'title': return ix.showModal(modal(sid(s, 'm:title'), 'Title & description', [{ id: 'title', label: 'Title', value: d.title, max: 256 }, { id: 'description', label: 'Description (markdown supported)', value: d.description, long: true, max: 4000 }, { id: 'url', label: 'Title link (optional)', value: d.url, max: 400 }]));
    case 'color': return ix.showModal(modal(sid(s, 'm:color'), 'Colour', [{ id: 'color', label: 'Hex colour or name (blue, black, white…)', value: `#${(d.color ?? T.ACCENT).toString(16).padStart(6, '0')}`, required: true, max: 20 }]));
    case 'author': return ix.showModal(modal(sid(s, 'm:author'), 'Author', [{ id: 'name', label: 'Author name (empty to remove)', value: d.author?.name, max: 256 }, { id: 'icon', label: 'Author icon URL', value: d.author?.icon_url, max: 400 }, { id: 'url', label: 'Author link', value: d.author?.url, max: 400 }]));
    case 'footer': return ix.showModal(modal(sid(s, 'm:footer'), 'Footer', [{ id: 'text', label: 'Footer text (empty to remove)', value: d.footer?.text, max: 2048 }, { id: 'icon', label: 'Footer icon URL', value: d.footer?.icon_url, max: 400 }]));
    case 'images': return ix.showModal(modal(sid(s, 'm:images'), 'Images', [{ id: 'image', label: 'Large image URL', value: d.image?.url, max: 400 }, { id: 'thumb', label: 'Thumbnail URL', value: d.thumbnail?.url, max: 400 }]));
    case 'field': if ((d.fields || []).length >= 25) return bad('Embeds can have at most 25 fields.');
      return ix.showModal(modal(sid(s, 'm:field'), 'Add field', [{ id: 'name', label: 'Field name', required: true, max: 256 }, { id: 'value', label: 'Field value', required: true, long: true, max: 1024 }, { id: 'inline', label: 'Inline? (yes/no)', value: 'yes', required: true, max: 5 }]));
    case 'save': return ix.showModal(modal(sid(s, 'm:save'), 'Save draft', [{ id: 'name', label: 'Draft name', value: s.name, required: true, max: 50 }]));
    case 'm:title': if (!urlOk(v2('url'))) return bad('The title link must start with http(s)://');
      for (const k of ['title', 'description', 'url']) { if (v2(k)) d[k] = v2(k); else delete d[k]; } return done('Updated title and description.');
    case 'm:color': d.color = parseColor(v2('color'), T.ACCENT); return done('Colour changed.');
    case 'm:author': if (!urlOk(v2('icon')) || !urlOk(v2('url'))) return bad('Links must start with http(s)://');
      if (v2('name')) d.author = { name: v2('name'), ...(v2('icon') ? { icon_url: v2('icon') } : {}), ...(v2('url') ? { url: v2('url') } : {}) }; else delete d.author; return done('Author updated.');
    case 'm:footer': if (!urlOk(v2('icon'))) return bad('Links must start with http(s)://');
      if (v2('text')) d.footer = { text: v2('text'), ...(v2('icon') ? { icon_url: v2('icon') } : {}) }; else delete d.footer; return done('Footer updated.');
    case 'm:images': if (!urlOk(v2('image')) || !urlOk(v2('thumb'))) return bad('Image links must start with http(s)://');
      if (v2('image')) d.image = { url: v2('image') }; else delete d.image; if (v2('thumb')) d.thumbnail = { url: v2('thumb') }; else delete d.thumbnail; return done('Images updated.');
    case 'm:field': (d.fields ||= []).push({ name: v2('name'), value: v2('value'), inline: /^(y|yes|true|1|on)$/i.test(v2('inline')) }); return done('Field added.');
    case 'm:save': s.name = v2('name').slice(0, 50); saveDraft(ix.guildId, s.ownerId, s.name, d); return done(`Saved as draft \`${s.name}\`.`);
    case 'unfield': if (!d.fields?.length) return bad('There are no fields to remove.'); d.fields.pop(); return done('Removed the last field.');
    case 'ts': if (d.timestamp) delete d.timestamp; else d.timestamp = new Date().toISOString(); return done();
    case 'reset': s.data = blankEmbed(); return done('Reset.');
    case 'chan': s.target = ix.values[0]; return done();
    case 'send': {
      const embed = toEmbed(d);
      if (s.editing) { const ch = ix.guild.channels.cache.get(s.editing.channelId); await ch.messages.edit(s.editing.messageId, { embeds: [embed] }); return done('Message updated.'); }
      const ch = ix.guild.channels.cache.get(s.target);
      if (!ch) return bad('Pick a channel first.');
      const p = ch.permissionsFor(ix.guild.members.me);
      if (!p?.has(PERM.SendMessages) || !p.has(PERM.EmbedLinks)) return bad(`I can't send embeds in ${ch}.`);
      if (!ch.permissionsFor(ix.member)?.has(PERM.SendMessages)) return bad(`You can't send messages in ${ch}.`);
      const msg = await ch.send({ embeds: [embed] });
      return done(`Sent to ${ch} — [jump](${msg.url}).`);
    }
    default: return done();
  }
};
function openEmbedBuilder(ix, data, extra = {}) { const s = newSession(ix.user.id, { kind: 'emb', data, name: null, target: null, editing: null, ...extra }); return ix.reply({ ...renderEmbedBuilder(s), ...ephemeral }); }
H['embed create'] = (ix) => { requirePerm(ix, PERM.ManageMessages, 'Manage Messages'); const d = opt(ix).s('draft'); return openEmbedBuilder(ix, d ? loadDraft(ix, d) : blankEmbed(), { name: d }); };
H['embed edit'] = async (ix) => {
  requirePerm(ix, PERM.ManageMessages, 'Manage Messages');
  const l = parseMessageLink(opt(ix).s('message_link'));
  if (l.guildId !== ix.guildId) throw new UserError('That message is in a different server.');
  const ch = ix.guild.channels.cache.get(l.channelId); if (!ch?.isTextBased()) throw new UserError("I can't see that channel.");
  const msg = await ch.messages.fetch(l.messageId).catch(() => null); if (!msg) throw new UserError('That message no longer exists.');
  if (msg.author.id !== ix.client.user.id) throw new UserError('I can only edit embeds that I sent.');
  if (!ch.permissionsFor(ix.member)?.has(PERM.ManageMessages)) throw new UserError('You need **Manage Messages** in that channel.');
  return openEmbedBuilder(ix, msg.embeds[0] ? msg.embeds[0].toJSON() : blankEmbed(), { editing: { channelId: ch.id, messageId: msg.id, url: msg.url } });
};
H['embed preview'] = (ix) => ix.reply({ content: `Preview of draft \`${opt(ix).s('draft')}\``, embeds: [toEmbed(loadDraft(ix, opt(ix).s('draft')))], ...ephemeral });
H['embed send'] = async (ix) => {
  requirePerm(ix, PERM.ManageMessages, 'Manage Messages');
  const d = loadDraft(ix, opt(ix).s('draft')); const ch = opt(ix).c('channel');
  if (!ch.permissionsFor(ix.member)?.has(PERM.SendMessages)) throw new UserError(`You can't send messages in ${ch}.`);
  const p = ch.permissionsFor(ix.guild.members.me); if (!p?.has(PERM.SendMessages) || !p.has(PERM.EmbedLinks)) throw new UserError(`I can't send embeds in ${ch}.`);
  const msg = await ch.send({ embeds: [toEmbed(d)] });
  return ok(ix, `Sent draft \`${opt(ix).s('draft')}\` to ${ch} — [jump](${msg.url}).`);
};
H['embed drafts'] = (ix) => {
  const del = opt(ix).s('delete');
  if (del) { loadDraft(ix, del); store.run('DELETE FROM embed_drafts WHERE guild_id = ? AND user_id = ? AND name = ?', ix.guildId, ix.user.id, del); return ok(ix, `Deleted draft \`${del}\`.`); }
  const rows = store.all('SELECT name, updated_at FROM embed_drafts WHERE guild_id = ? AND user_id = ? ORDER BY updated_at DESC', ix.guildId, ix.user.id);
  return respond(ix, { embeds: [foot(panel('Your embed drafts', rows.map((r) => `\`${r.name}\` · ${ts(r.updated_at)}`).join('\n') || 'No drafts yet — use `/embed create`.'))] });
};

// ============================================================================ TICKETS
function loadPanel(pid, gid) {
  const r = store.get('SELECT * FROM ticket_panels WHERE id = ?', pid);
  if (!r || (gid && r.guild_id !== gid)) throw new UserError("That ticket panel doesn't exist.");
  return { row: r, data: JSON.parse(r.data) };
}
const savePanel = (pid, data) => store.run('UPDATE ticket_panels SET data = ? WHERE id = ?', JSON.stringify(data), pid);
function ticketType(ticket) { try { return loadPanel(ticket.panel_id).data.types.find((x) => x.name === ticket.type_name) || {}; } catch { return {}; } }
function isStaff(member, ticket) {
  if (member.permissions.has(PERM.Administrator) || member.permissions.has(PERM.ManageChannels)) return true;
  const sup = new Set(ticketType(ticket).support_role_ids || []);
  return member.roles.cache.some((r) => sup.has(r.id));
}
async function ticketLog(guild, embed, file, transcript = false) {
  const c = store.config(guild.id).tickets;
  const id = (transcript && c.transcript_channel_id) || c.log_channel_id;
  const ch = id ? guild.channels.cache.get(id) : null;
  if (ch?.isTextBased()) await ch.send({ embeds: [embed], files: file ? [file] : [] }).catch(() => log.warn('tickets', `couldn't log in ${guild.id}`));
}
const TK_STYLE = { close: ['Close', '🔒', ButtonStyle.Danger], claim: ['Claim', '🙋', ButtonStyle.Secondary], reopen: ['Reopen', '🔓', ButtonStyle.Success],
  transcript: ['Transcript', '📄', ButtonStyle.Secondary], delete: ['Delete', '🗑️', ButtonStyle.Danger] };
const ticketControls = (tid, closed) => [row(...(closed ? ['reopen', 'transcript', 'delete'] : ['close', 'claim']).map((a2) => btn(`tk:${a2}:${tid}`, TK_STYLE[a2][0], TK_STYLE[a2][2], { emoji: TK_STYLE[a2][1] })))];
function panelMessage(pid, data, guild) {
  const e = panel(data.title || 'Support', data.description || 'Open a ticket below.', data.color || T.ACCENT).setFooter({ text: `${guild.name} · Support` });
  if (guild.iconURL()) e.setThumbnail(guild.iconURL());
  if (data.style !== 'select') for (const ty of data.types) if (ty.description) field(e, `${ty.emoji || '🎫'} ${ty.name}`, ty.description, false);
  const comps = [];
  if (data.style === 'select') comps.push(row(new StringSelectMenuBuilder().setCustomId(`tksel:${pid}`).setPlaceholder('Select a ticket type…')
    .addOptions(data.types.slice(0, 25).map((ty, i) => ({ label: ty.name.slice(0, 100), value: String(i), ...(ty.emoji ? { emoji: ty.emoji } : {}), ...(ty.description ? { description: ty.description.slice(0, 100) } : {}) })))));
  else { const b = data.types.slice(0, 25).map((ty, i) => btn(`tkopen:${pid}:${i}`, ty.name, ButtonStyle.Primary, { emoji: ty.emoji || undefined })); for (let i = 0; i < b.length; i += 5) comps.push(row(...b.slice(i, i + 5))); }
  return { embeds: [e], components: comps };
}
async function openTicket(ix, pid, idx) {
  const g = ix.guild; const member = ix.member;
  const { data } = loadPanel(pid, g.id); const ty = data.types[idx];
  if (!ty) throw new UserError('That ticket type no longer exists. Ask staff to refresh the panel.');
  const cfg = store.config(g.id); const tc = cfg.tickets;
  const open = store.all("SELECT channel_id FROM tickets WHERE guild_id = ? AND owner_id = ? AND status = 'open' ORDER BY id DESC", g.id, member.id);
  if (open.length >= tc.max_open_per_user) throw new UserError(`You already have an open ticket: <#${open[0].channel_id}>.`);
  if (!g.members.me.permissions.has(PERM.ManageChannels)) throw new UserError('I need **Manage Channels** to open tickets.');
  await ix.deferReply(ephemeral);
  tc.counter += 1; const number = tc.counter; store.saveConfig(g.id, cfg);
  let parent = ty.category_id ? g.channels.cache.get(ty.category_id) : null;
  if (parent?.type !== ChannelType.GuildCategory) parent = ix.channel?.parent ?? null;
  const roles = (ty.support_role_ids || []).map((id) => g.roles.cache.get(id)).filter(Boolean);
  const ows = [{ id: g.id, type: OverwriteType.Role, deny: [PERM.ViewChannel] },
    { id: member.id, type: OverwriteType.Member, allow: [PERM.ViewChannel, PERM.SendMessages, PERM.AttachFiles, PERM.EmbedLinks, PERM.ReadMessageHistory] },
    { id: g.members.me.id, type: OverwriteType.Member, allow: [PERM.ViewChannel, PERM.SendMessages, PERM.ManageChannels, PERM.ManageMessages, PERM.ReadMessageHistory, PERM.EmbedLinks, PERM.AttachFiles] },
    ...roles.map((r) => ({ id: r.id, type: OverwriteType.Role, allow: [PERM.ViewChannel, PERM.SendMessages, PERM.ReadMessageHistory, PERM.AttachFiles, PERM.ManageMessages] }))];
  const name = fill(ty.name_format || '{type}-{number}', member, g, { number: String(number).padStart(4, '0'), type: ty.name.toLowerCase().replace(/\s+/g, '-') }).slice(0, 90);
  const ch = await g.channels.create({ name, type: ChannelType.GuildText, parent: parent?.id ?? null, permissionOverwrites: ows,
    topic: `Ticket #${number} · ${ty.name} · opened by ${member.user.username} (${member.id})`, reason: `Ticket opened by ${member.user.username}` });
  const tid = store.insert("INSERT INTO tickets (guild_id, number, channel_id, owner_id, panel_id, type_name, status, created_at) VALUES (?, ?, ?, ?, ?, ?, 'open', ?)", g.id, number, ch.id, member.id, pid, ty.name, now());
  const welcome = fill(ty.welcome || 'Hi {mention}, thanks for reaching out! Describe your issue and the team will be with you shortly.', member, g, { number, type: ty.name });
  const e = panel(`${ty.emoji || '🎫'}  ${ty.name} · Ticket #${String(number).padStart(4, '0')}`, welcome, data.color || T.ACCENT);
  field(e, 'Opened by', `${member}`); if (roles.length) field(e, 'Team', roles.map((r) => `${r}`).join(' '));
  const ping = ty.ping_support !== false;
  await ch.send({ content: `${member}${ping && roles.length ? ` ${roles.map((r) => `${r}`).join(' ')}` : ''}`, embeds: [foot(e)], components: ticketControls(tid, false),
    allowedMentions: { users: [member.id], roles: ping ? roles.map((r) => r.id) : [] } });
  const le = panel(`Ticket opened · #${String(number).padStart(4, '0')}`, null, T.SUCCESS); field(le, 'Channel', `${ch}`); field(le, 'Owner', `${member}`); field(le, 'Type', ty.name);
  await ticketLog(g, foot(le));
  return ix.followUp({ embeds: [okEmbed(`Your ticket is ready: ${ch}`)], ...ephemeral });
}
async function closeTicket(ix, ticket, reasonText) {
  const g = ix.guild; const ch = g.channels.cache.get(ticket.channel_id);
  if (!ch) throw new UserError("This ticket's channel no longer exists.");
  if (ticket.status !== 'open') throw new UserError('This ticket is already closed.');
  await ch.permissionOverwrites.edit(ticket.owner_id, { ViewChannel: true, SendMessages: false, ReadMessageHistory: true }, { reason: 'Ticket closed', type: OverwriteType.Member }).catch(() => {});
  store.run("UPDATE tickets SET status = 'closed', closed_at = ?, close_reason = ? WHERE id = ?", now(), String(reasonText || '').slice(0, 500), ticket.id);
  await ch.setName(`closed-${String(ticket.number).padStart(4, '0')}`, 'Ticket closed').catch(() => {});
  await ch.send({ embeds: [foot(panel('🔒  Ticket closed', `Closed by ${ix.user}${reasonText ? `\n**Reason:** ${reasonText}` : ''}`, T.CHARCOAL))], components: ticketControls(ticket.id, true) });
  const { file, count } = await buildTranscript(ch);
  const le = panel(`Ticket closed · #${String(ticket.number).padStart(4, '0')}`, null, T.CHARCOAL);
  field(le, 'Owner', `<@${ticket.owner_id}>`); field(le, 'Closed by', `${ix.user}`); if (ticket.claimed_by) field(le, 'Claimed by', `<@${ticket.claimed_by}>`);
  field(le, 'Messages', `\`${count}\``); field(le, 'Reason', reasonText || '—', false);
  await ticketLog(g, foot(le), file, true);
  const owner = await g.members.fetch(ticket.owner_id).catch(() => null);
  if (store.config(g.id).tickets.dm_transcript && owner && store.prefs(owner.id).dm_transcripts) {
    const t2 = await buildTranscript(ch);
    await owner.send({ embeds: [panel(`Your ticket in ${g.name} was closed`, `Ticket #${String(ticket.number).padStart(4, '0')}${reasonText ? `\n**Reason:** ${reasonText}` : ''}`)], files: [t2.file] }).catch(() => {});
  }
}
async function reopenTicket(ix, ticket) {
  const ch = ix.guild.channels.cache.get(ticket.channel_id);
  if (!ch) throw new UserError("This ticket's channel no longer exists.");
  if (ticket.status === 'open') throw new UserError('This ticket is already open.');
  await ch.permissionOverwrites.edit(ticket.owner_id, { ViewChannel: true, SendMessages: true, AttachFiles: true, EmbedLinks: true, ReadMessageHistory: true }, { reason: 'Ticket reopened', type: OverwriteType.Member }).catch(() => {});
  store.run("UPDATE tickets SET status = 'open', closed_at = NULL WHERE id = ?", ticket.id);
  await ch.setName(`${(ticketType(ticket).name || 'ticket').toLowerCase().replace(/\s+/g, '-')}-${String(ticket.number).padStart(4, '0')}`, 'Ticket reopened').catch(() => {});
  await ch.send({ embeds: [okEmbed(`Ticket reopened by ${ix.user}.`)], components: ticketControls(ticket.id, false) });
  await ticketLog(ix.guild, foot(panel(`Ticket reopened · #${String(ticket.number).padStart(4, '0')}`, `by ${ix.user} in ${ch}`, T.SUCCESS)));
}
async function deleteTicket(guild, ticket, actor) {
  const ch = guild.channels.cache.get(ticket.channel_id);
  if (ticket.status === 'open' && ch) {
    const { file, count } = await buildTranscript(ch);
    await ticketLog(guild, foot(panel(`Ticket deleted · #${String(ticket.number).padStart(4, '0')}`, `by ${actor} · ${count} messages`, T.ERROR)), file, true);
  }
  store.run("UPDATE tickets SET status = 'deleted' WHERE id = ?", ticket.id);
  if (ch) await ch.delete(`Ticket deleted by ${actor.username}`);
}
PH.push([/^tkopen:(\d+):(\d+)$/, (ix, m) => openTicket(ix, Number(m[1]), Number(m[2]))]);
PH.push([/^tksel:(\d+)$/, (ix, m) => openTicket(ix, Number(m[1]), Number(ix.values[0]))]);
PH.push([/^tk:(close|claim|reopen|transcript|delete):(\d+)$/, async (ix, m) => {
  const ticket = store.get('SELECT * FROM tickets WHERE id = ?', Number(m[2]));
  if (!ticket) throw new UserError('This ticket no longer exists.');
  const staff2 = isStaff(ix.member, ticket); const owner = ix.user.id === ticket.owner_id;
  switch (m[1]) {
    case 'close': if (!staff2 && !owner) throw new UserError('Only the ticket owner or support team can close this ticket.');
      return confirmFlow(ix, warnEmbed('Close this ticket?'), (i2) => closeTicket(i2, store.get('SELECT * FROM tickets WHERE id = ?', ticket.id), null), { label: 'Close', danger: true });
    case 'claim': if (!staff2) throw new UserError('Only the support team can claim tickets.');
      if (ticket.claimed_by) throw new UserError(`Already claimed by <@${ticket.claimed_by}>.`);
      store.run('UPDATE tickets SET claimed_by = ? WHERE id = ?', ix.user.id, ticket.id);
      return ix.reply({ embeds: [panel('🙋  Ticket claimed', `${ix.user} will handle this ticket.`, T.SUCCESS)] });
    case 'reopen': if (!staff2) throw new UserError('Only the support team can reopen tickets.');
      await ix.deferUpdate(); return reopenTicket(ix, ticket);
    case 'transcript': { if (!staff2) throw new UserError('Only the support team can generate transcripts.');
      await ix.deferReply(ephemeral); const { file, count } = await buildTranscript(ix.channel);
      return ix.followUp({ embeds: [okEmbed(`Transcript of ${count} messages.`)], files: [file], ...ephemeral }); }
    default: if (!staff2) throw new UserError('Only the support team can delete tickets.');
      return confirmFlow(ix, warnEmbed('Delete this ticket channel permanently?'), () => deleteTicket(ix.guild, ticket, ix.user), { label: 'Delete', danger: true });
  }
}]);
const panelChoices = (ix, cur) => store.all('SELECT id, data FROM ticket_panels WHERE guild_id = ? ORDER BY id', ix.guildId)
  .map((r) => ({ name: trunc(`#${r.id} · ${JSON.parse(r.data).title}`, 100), value: r.id })).filter((c) => c.name.toLowerCase().includes(String(cur || '').toLowerCase())).slice(0, 25);
for (const k of ['type-add', 'type-remove', 'panel-send', 'panel-delete']) AC[`ticket ${k}:panel`] = panelChoices;
const needManageGuild = (ix) => requirePerm(ix, PERM.ManageGuild, 'Manage Server');
async function refreshPanel(client, pid) {
  const { row: r, data } = loadPanel(pid);
  if (!r.message_id || !data.types.length) return;
  const ch = client.channels.cache.get(r.channel_id);
  if (ch) await ch.messages.edit(r.message_id, panelMessage(pid, data, ch.guild)).catch(() => {});
}
H['ticket panel-create'] = (ix) => {
  needManageGuild(ix);
  if (store.val('SELECT COUNT(*) AS n FROM ticket_panels WHERE guild_id = ?', ix.guildId) >= 15) throw new UserError('This server already has 15 ticket panels.');
  const x = opt(ix);
  const id = store.insert('INSERT INTO ticket_panels (guild_id, data) VALUES (?, ?)', ix.guildId, JSON.stringify({ title: x.s('title'), description: x.s('description').replace(/\\n/g, '\n'),
    style: x.s('style') || 'buttons', color: parseColor(x.s('color'), T.ACCENT), types: [] }));
  return ok(ix, `Created panel **#${id}**. Add ticket types with \`/ticket type-add panel:${id}\`, then post it with \`/ticket panel-send\`.`);
};
H['ticket type-add'] = async (ix) => {
  needManageGuild(ix);
  const x = opt(ix); const pid = x.i('panel'); const { data } = loadPanel(pid, ix.guildId); const name = x.s('name');
  if (data.types.length >= 25) throw new UserError('A panel can have at most 25 ticket types.');
  if (data.types.some((ty) => ty.name.toLowerCase() === name.toLowerCase())) throw new UserError(`Panel #${pid} already has a type called **${name}**.`);
  const roles = [x.r('support_role'), x.r('support_role_2')].filter(Boolean).map((r) => r.id);
  data.types.push({ name, emoji: (x.s('emoji') || '').trim() || null, description: x.s('description'), support_role_ids: roles, category_id: x.c('category')?.id ?? null,
    welcome: x.s('welcome') ? x.s('welcome').replace(/\\n/g, '\n') : null, ping_support: x.b('ping_support') !== false });
  savePanel(pid, data); await refreshPanel(ix.client, pid);
  return ok(ix, `Added **${name}** to panel #${pid} (team: ${roles.map((r) => `<@&${r}>`).join(', ')}).`);
};
H['ticket type-remove'] = async (ix) => {
  needManageGuild(ix);
  const pid = opt(ix).i('panel'); const name = opt(ix).s('name'); const { data } = loadPanel(pid, ix.guildId);
  const before = data.types.length; data.types = data.types.filter((ty) => ty.name.toLowerCase() !== name.toLowerCase());
  if (data.types.length === before) throw new UserError(`No type called **${name}** on panel #${pid}.`);
  savePanel(pid, data); await refreshPanel(ix.client, pid);
  return ok(ix, `Removed **${name}** from panel #${pid}.`);
};
H['ticket panel-send'] = async (ix) => {
  needManageGuild(ix);
  const pid = opt(ix).i('panel'); const ch = opt(ix).c('channel'); const { data } = loadPanel(pid, ix.guildId);
  if (!data.types.length) throw new UserError(`Add at least one ticket type first: \`/ticket type-add panel:${pid}\`.`);
  const p = ch.permissionsFor(ix.guild.members.me); if (!p?.has(PERM.SendMessages) || !p.has(PERM.EmbedLinks)) throw new UserError(`I can't send embeds in ${ch}.`);
  const msg = await ch.send(panelMessage(pid, data, ix.guild));
  store.run('UPDATE ticket_panels SET channel_id = ?, message_id = ? WHERE id = ?', ch.id, msg.id, pid);
  return ok(ix, `Panel #${pid} posted in ${ch}.`);
};
H['ticket panels'] = (ix) => {
  needManageGuild(ix);
  const rows = store.all('SELECT * FROM ticket_panels WHERE guild_id = ? ORDER BY id', ix.guildId);
  if (!rows.length) return respond(ix, { embeds: [panel('Ticket panels', 'None yet — start with `/ticket panel-create`.', T.CHARCOAL)] });
  const e = panel(`Ticket panels · ${rows.length}`);
  for (const r of rows.slice(0, 25)) { const d = JSON.parse(r.data);
    field(e, `#${r.id} · ${d.title} (${d.style}) · ${r.channel_id ? `<#${r.channel_id}>` : 'not posted'}`, d.types.map((ty) => `${ty.emoji || '🎫'} **${ty.name}** → ${ty.support_role_ids.map((x) => `<@&${x}>`).join(' ')}${ty.category_id ? ` · <#${ty.category_id}>` : ''}`).join('\n') || '*no types*', false); }
  return respond(ix, { embeds: [foot(e)] });
};
H['ticket panel-delete'] = (ix) => {
  needManageGuild(ix);
  const pid = opt(ix).i('panel'); const { row: r, data } = loadPanel(pid, ix.guildId);
  return confirmFlow(ix, warnEmbed(`Delete panel **#${pid} · ${data.title}**? Open tickets stay open.`), async (i2) => {
    if (r.message_id) await ix.guild.channels.cache.get(r.channel_id)?.messages.delete(r.message_id).catch(() => {});
    store.run('DELETE FROM ticket_panels WHERE id = ?', pid);
    await i2.followUp({ embeds: [okEmbed(`Panel #${pid} deleted.`)], ...ephemeral });
  }, { label: 'Delete', danger: true });
};
H['ticket config'] = (ix) => {
  needManageGuild(ix);
  const x = opt(ix);
  const cfg = store.updateConfig(ix.guildId, 'tickets', { log_channel_id: x.c('log_channel')?.id, transcript_channel_id: x.c('transcript_channel')?.id, max_open_per_user: x.i('max_open'), dm_transcript: x.b('dm_transcript') });
  const t2 = cfg.tickets; const e = panel('Ticket settings');
  field(e, 'Log channel', t2.log_channel_id ? `<#${t2.log_channel_id}>` : '—'); field(e, 'Transcripts', t2.transcript_channel_id ? `<#${t2.transcript_channel_id}>` : 'log channel');
  field(e, 'Max open / user', `\`${t2.max_open_per_user}\``); field(e, 'DM transcript', status(t2.dm_transcript)); field(e, 'Tickets created', `\`${t2.counter}\``);
  return respond(ix, { embeds: [foot(e)] });
};
function currentTicket(ix, staffOnly = false) {
  const t2 = store.get('SELECT * FROM tickets WHERE channel_id = ?', ix.channelId);
  if (!t2 || t2.status === 'deleted') throw new UserError('This command only works inside a ticket channel.');
  if (staffOnly && !isStaff(ix.member, t2)) throw new UserError('Only the support team can do that.');
  return t2;
}
H['ticket add'] = async (ix) => {
  currentTicket(ix, true); const u = opt(ix).u('member');
  await ix.channel.permissionOverwrites.edit(u.id, { ViewChannel: true, SendMessages: true, ReadMessageHistory: true, AttachFiles: true }, { reason: `Added to ticket by ${ix.user.username}`, type: OverwriteType.Member });
  return respond(ix, { embeds: [okEmbed(`Added ${u} to this ticket.`)] }, { ephemeralReply: false });
};
H['ticket remove'] = async (ix) => {
  const t2 = currentTicket(ix, true); const u = opt(ix).u('member');
  if (u.id === t2.owner_id) throw new UserError("You can't remove the ticket owner — close the ticket instead.");
  await ix.channel.permissionOverwrites.delete(u.id, `Removed from ticket by ${ix.user.username}`);
  return respond(ix, { embeds: [okEmbed(`Removed ${u} from this ticket.`)] }, { ephemeralReply: false });
};
H['ticket claim'] = (ix) => {
  const t2 = currentTicket(ix, true); if (t2.claimed_by) throw new UserError(`Already claimed by <@${t2.claimed_by}>.`);
  store.run('UPDATE tickets SET claimed_by = ? WHERE id = ?', ix.user.id, t2.id);
  return respond(ix, { embeds: [panel('🙋  Ticket claimed', `${ix.user} will handle this ticket.`, T.SUCCESS)] }, { ephemeralReply: false });
};
H['ticket unclaim'] = (ix) => { const t2 = currentTicket(ix, true); store.run('UPDATE tickets SET claimed_by = NULL WHERE id = ?', t2.id); return respond(ix, { embeds: [panel(null, 'Ticket unclaimed.', T.CHARCOAL)] }, { ephemeralReply: false }); };
H['ticket close'] = async (ix) => {
  const t2 = currentTicket(ix);
  if (ix.user.id !== t2.owner_id && !isStaff(ix.member, t2)) throw new UserError('Only the ticket owner or support team can close this ticket.');
  await ix.deferReply(ephemeral); await closeTicket(ix, t2, opt(ix).s('reason'));
  return ix.followUp({ embeds: [okEmbed('Ticket closed.')], ...ephemeral });
};
H['ticket reopen'] = async (ix) => { const t2 = currentTicket(ix, true); await ix.deferReply(ephemeral); await reopenTicket(ix, t2); return ix.followUp({ embeds: [okEmbed('Ticket reopened.')], ...ephemeral }); };
H['ticket transcript'] = async (ix) => { currentTicket(ix, true); await ix.deferReply(ephemeral); const { file, count } = await buildTranscript(ix.channel); return ix.followUp({ embeds: [okEmbed(`Transcript of ${count} messages.`)], files: [file], ...ephemeral }); };
H['ticket delete'] = (ix) => { const t2 = currentTicket(ix, true); return confirmFlow(ix, warnEmbed('Delete this ticket channel permanently?'), () => deleteTicket(ix.guild, t2, ix.user), { label: 'Delete', danger: true }); };
H['ticket rename'] = async (ix) => { currentTicket(ix, true); await ix.channel.setName(opt(ix).s('name'), `Ticket renamed by ${ix.user.username}`); return ok(ix, `Renamed to **${ix.channel.name}**.`); };

// ============================================================================ WELCOME / GOODBYE / AUTOROLES
async function buildWelcome(member, cfg, goodbye = false) {
  const sec = cfg[goodbye ? 'goodbye' : 'welcome'];
  const text = fill(sec.message, member, member.guild);
  const out = { allowedMentions: { users: [member.id] } };
  if (sec.embed) {
    const e = panel(null, text, goodbye ? T.CHARCOAL : T.ACCENT).setAuthor({ name: `${goodbye ? 'Goodbye from ' : 'Welcome to '}${member.guild.name}`, iconURL: member.guild.iconURL() || undefined })
      .setThumbnail(member.displayAvatarURL()).setFooter({ text: goodbye ? `${member.guild.memberCount} members` : `Member #${member.guild.memberCount}` });
    out.embeds = [e];
    if (!goodbye) out.content = `<@${member.id}>`;
  } else out.content = text;
  if (!goodbye && sec.image) {
    try {
      const png = await welcomeCard(await avatarBytes(member.user ?? member), 'Welcome', member.displayName ?? member.username, `Member #${member.guild.memberCount} · ${member.guild.name}`);
      out.files = [new AttachmentBuilder(png, { name: 'welcome.png' })];
      if (out.embeds) out.embeds[0].setImage('attachment://welcome.png');
    } catch (e) { log.warn('welcome', `card failed: ${e.message}`); }
  }
  return out;
}
H['welcome setup'] = (ix) => {
  needManageGuild(ix);
  const x = opt(ix); const ch = x.c('channel');
  if (ch) { const p = ch.permissionsFor(ix.guild.members.me); if (!p?.has(PERM.SendMessages) || !p.has(PERM.EmbedLinks) || !p.has(PERM.AttachFiles)) throw new UserError(`I need Send Messages, Embed Links and Attach Files in ${ch}.`); }
  const cur = store.config(ix.guildId).welcome;
  const enabled = x.b('enabled') ?? (ch ? true : cur.enabled);
  if (enabled && !(ch?.id || cur.channel_id)) throw new UserError('Pick a welcome channel to enable welcomes.');
  const w = store.updateConfig(ix.guildId, 'welcome', { channel_id: ch?.id, message: x.s('message')?.replace(/\\n/g, '\n'), embed: x.b('embed'), image: x.b('image'), enabled, dm: x.b('dm') }).welcome;
  const e = panel('Welcome settings'); field(e, 'Status', status(w.enabled)); field(e, 'Channel', w.channel_id ? `<#${w.channel_id}>` : '—');
  field(e, 'Format', `${w.embed ? 'Embed' : 'Text'}${w.image ? ' + image' : ''}${w.dm ? ' + DM' : ''}`); field(e, 'Message', w.message, false); field(e, 'Test it', '`/welcome test`', false);
  return respond(ix, { embeds: [foot(e)] });
};
H['welcome test'] = async (ix) => { await ix.deferReply(ephemeral); const out = await buildWelcome(ix.member, store.config(ix.guildId)); delete out.allowedMentions; return ix.followUp({ ...out, ...ephemeral }); };
H['goodbye setup'] = (ix) => {
  needManageGuild(ix);
  const x = opt(ix); const ch = x.c('channel');
  const g2 = store.updateConfig(ix.guildId, 'goodbye', { channel_id: ch?.id, message: x.s('message')?.replace(/\\n/g, '\n'), embed: x.b('embed'), enabled: x.b('enabled') ?? (ch ? true : undefined) }).goodbye;
  const e = panel('Goodbye settings'); field(e, 'Status', status(g2.enabled)); field(e, 'Channel', g2.channel_id ? `<#${g2.channel_id}>` : '—'); field(e, 'Message', g2.message, false);
  return respond(ix, { embeds: [foot(e)] });
};
H['goodbye test'] = async (ix) => { const out = await buildWelcome(ix.member, store.config(ix.guildId), true); delete out.allowedMentions; return ix.reply({ ...out, ...ephemeral }); };
H['autorole add'] = (ix) => {
  requirePerm(ix, PERM.ManageRoles, 'Manage Roles');
  const r = opt(ix).r('role'); const p = botCanManageRole(ix.guild, r); if (p) throw new UserError(p);
  if (r.permissions.has(PERM.Administrator) || r.permissions.has(PERM.ManageGuild)) throw new UserError("For safety, auto-roles can't have Administrator or Manage Server.");
  const cfg = store.config(ix.guildId); const key = opt(ix).b('bots') ? 'bots' : 'humans';
  if (cfg.autoroles[key].includes(r.id)) throw new UserError(`${r} is already an auto-role.`);
  if (cfg.autoroles[key].length >= 10) throw new UserError('You can have at most 10 auto-roles.');
  cfg.autoroles[key].push(r.id); store.saveConfig(ix.guildId, cfg);
  return ok(ix, `New ${key === 'bots' ? 'bots' : 'members'} will get ${r}.`);
};
H['autorole remove'] = (ix) => {
  requirePerm(ix, PERM.ManageRoles, 'Manage Roles');
  const r = opt(ix).r('role'); const cfg = store.config(ix.guildId);
  if (![...cfg.autoroles.humans, ...cfg.autoroles.bots].includes(r.id)) throw new UserError(`${r} isn't an auto-role.`);
  cfg.autoroles.humans = cfg.autoroles.humans.filter((x) => x !== r.id); cfg.autoroles.bots = cfg.autoroles.bots.filter((x) => x !== r.id);
  store.saveConfig(ix.guildId, cfg); return ok(ix, `Removed ${r} from auto-roles.`);
};
H['autorole list'] = (ix) => {
  const a2 = store.config(ix.guildId).autoroles; const e = panel('Auto-roles');
  field(e, 'Members', a2.humans.map((r) => `<@&${r}>`).join(' ') || '—', false); field(e, 'Bots', a2.bots.map((r) => `<@&${r}>`).join(' ') || '—', false);
  return respond(ix, { embeds: [foot(e)] });
};

// ============================================================================ LOGS
H['logs setup'] = (ix) => {
  needManageGuild(ix);
  const ch = opt(ix).c('channel'); const p = ch.permissionsFor(ix.guild.members.me);
  if (!p?.has(PERM.SendMessages) || !p.has(PERM.EmbedLinks)) throw new UserError(`I need Send Messages and Embed Links in ${ch}.`);
  store.updateConfig(ix.guildId, 'logs', { channel_id: ch.id });
  return ok(ix, `Logging to ${ch}. Toggle events with \`/logs toggle\`, view them with \`/logs view\`.`);
};
H['logs toggle'] = (ix) => {
  needManageGuild(ix);
  const ev = opt(ix).s('event'); const on = opt(ix).b('enabled'); const cfg = store.config(ix.guildId);
  cfg.logs.events[ev] = on; store.saveConfig(ix.guildId, cfg);
  return ok(ix, `**${LOG_EVENTS[ev]}** logging is now **${on ? 'on' : 'off'}**.`);
};
H['logs view'] = (ix) => {
  const lg = store.config(ix.guildId).logs;
  const e = panel('Logging', `Channel: ${lg.channel_id ? `<#${lg.channel_id}>` : '*not set — use `/logs setup`*'}`);
  field(e, 'Events', Object.entries(LOG_EVENTS).map(([k, l]) => `${lg.events[k] ? T.ON : T.OFF}  ${l}`).join('\n'));
  return respond(ix, { embeds: [foot(e)] });
};
H['logs disable'] = (ix) => { needManageGuild(ix); const cfg = store.config(ix.guildId); cfg.logs.channel_id = null; store.saveConfig(ix.guildId, cfg); return ok(ix, 'Logging disabled.'); };

// ============================================================================ AUTOMOD & ANTI-RAID
H['automod status'] = (ix) => {
  const cfg = store.config(ix.guildId); const a2 = cfg.automod; const r = cfg.antiraid;
  const e = panel(`Auto-moderation · ${status(a2.enabled)}`);
  field(e, 'Anti-spam', `${status(a2.antispam.enabled)}\n\`${a2.antispam.max_messages}\` msgs / \`${a2.antispam.per_seconds}s\` → ${a2.antispam.action}`);
  field(e, 'Anti-link', `${status(a2.antilink.enabled)}\n→ ${a2.antilink.action} · \`${a2.antilink.allow_domains.length}\` allowed domains`);
  field(e, 'Anti-invite', `${status(a2.antiinvite.enabled)}\n→ ${a2.antiinvite.action}`);
  field(e, 'Bad words', `${status(a2.badwords.enabled)}\n\`${a2.badwords.words.length}\` words → ${a2.badwords.action}`);
  field(e, 'Mass mentions', `${status(a2.mentions.enabled)}\nmax \`${a2.mentions.max_mentions}\` → ${a2.mentions.action}`);
  field(e, 'Caps', `${status(a2.caps.enabled)}\n>\`${a2.caps.max_percent}%\` → ${a2.caps.action}`);
  field(e, 'Exempt', [...a2.exempt_roles.map((x) => `<@&${x}>`), ...a2.exempt_channels.map((x) => `<#${x}>`)].join(' ') || 'Staff with Manage Messages', false);
  field(e, 'Anti-raid', `${status(r.enabled)} · \`${r.joins}\` joins / \`${r.per_seconds}s\` → ${r.action}${r.min_account_age_days ? ` · min account age \`${r.min_account_age_days}d\`` : ''}${r.active_until > now() ? `\n${T.ERR} **Lockdown active** until ${ts(r.active_until)}` : ''}`, false);
  return respond(ix, { embeds: [foot(e)] });
};
H['automod toggle'] = (ix) => { needManageGuild(ix); const on = opt(ix).b('enabled'); store.updateConfig(ix.guildId, 'automod', { enabled: on }); return ok(ix, `Auto-moderation is now **${on ? 'on' : 'off'}**.`); };
function setRule(ix, rule, values) {
  needManageGuild(ix);
  const cfg = store.config(ix.guildId);
  for (const [k, v2] of Object.entries(values)) if (v2 !== null && v2 !== undefined) cfg.automod[rule][k] = v2;
  if (values.enabled) cfg.automod.enabled = true;
  store.saveConfig(ix.guildId, cfg);
  return ok(ix, `**${rule}** updated: ${Object.entries(cfg.automod[rule]).filter(([, v2]) => !Array.isArray(v2)).map(([k, v2]) => `${k}=\`${v2}\``).join(', ')}`);
}
H['automod antispam'] = (ix) => { const x = opt(ix); return setRule(ix, 'antispam', { enabled: x.b('enabled'), max_messages: x.i('max_messages'), per_seconds: x.i('per_seconds'), action: x.s('action'), timeout_minutes: x.i('timeout_minutes') }); };
H['automod antilink'] = (ix) => {
  needManageGuild(ix);
  const x = opt(ix); const cfg = store.config(ix.guildId); const d = cfg.automod.antilink.allow_domains;
  const add = x.s('allow_domain')?.toLowerCase().trim().replace(/^www\./, ''); const rm = x.s('remove_domain')?.toLowerCase().trim().replace(/^www\./, '');
  if (add && !d.includes(add)) d.push(add);
  if (rm) cfg.automod.antilink.allow_domains = d.filter((y) => y !== rm);
  store.saveConfig(ix.guildId, cfg);
  return setRule(ix, 'antilink', { enabled: x.b('enabled'), action: x.s('action') });
};
H['automod antiinvite'] = (ix) => setRule(ix, 'antiinvite', { enabled: opt(ix).b('enabled'), action: opt(ix).s('action') });
H['automod badwords'] = async (ix) => {
  needManageGuild(ix);
  const x = opt(ix); const cfg = store.config(ix.guildId); const bw = cfg.automod.badwords;
  if (x.s('add')) { const w = x.s('add').toLowerCase().trim(); if (bw.words.length >= 200) throw new UserError('The list can hold at most 200 entries.'); if (w && !bw.words.includes(w)) bw.words.push(w); }
  if (x.s('remove')) bw.words = bw.words.filter((w) => w !== x.s('remove').toLowerCase().trim());
  store.saveConfig(ix.guildId, cfg);
  await setRule(ix, 'badwords', { enabled: x.b('enabled'), action: x.s('action') });
  if (!x.s('add') && !x.s('remove') && x.b('enabled') === null && !x.s('action')) await ix.followUp({ embeds: [panel('Blocked words', bw.words.map((w) => `||${w}||`).join(', ') || '*empty*')], ...ephemeral });
};
H['automod mentions'] = (ix) => setRule(ix, 'mentions', { enabled: opt(ix).b('enabled'), max_mentions: opt(ix).i('max_mentions'), action: opt(ix).s('action') });
H['automod caps'] = (ix) => setRule(ix, 'caps', { enabled: opt(ix).b('enabled'), max_percent: opt(ix).i('max_percent'), min_length: opt(ix).i('min_length'), action: opt(ix).s('action') });
H['automod exempt'] = (ix) => {
  needManageGuild(ix);
  const r = opt(ix).r('role'); const ch = opt(ix).c('channel');
  if (!r && !ch) throw new UserError('Pick a role or a channel.');
  const cfg = store.config(ix.guildId); const a2 = cfg.automod; const out = [];
  for (const [obj, key] of [[r, 'exempt_roles'], [ch, 'exempt_channels']]) {
    if (!obj) continue;
    if (a2[key].includes(obj.id)) { a2[key] = a2[key].filter((x) => x !== obj.id); out.push(`${obj} is no longer exempt`); } else { a2[key].push(obj.id); out.push(`${obj} is now exempt`); }
  }
  store.saveConfig(ix.guildId, cfg); return ok(ix, `${out.join('; ')}.`);
};
H['automod logchannel'] = (ix) => { needManageGuild(ix); const ch = opt(ix).c('channel'); store.updateConfig(ix.guildId, 'automod', { log_channel_id: ch.id }); return ok(ix, `Auto-moderation reports go to ${ch}.`); };
H['antiraid setup'] = (ix) => {
  needManageGuild(ix);
  const x = opt(ix);
  const r = store.updateConfig(ix.guildId, 'antiraid', { enabled: x.b('enabled'), joins: x.i('joins'), per_seconds: x.i('per_seconds'), action: x.s('action'), min_account_age_days: x.i('min_account_age_days'), alert_channel_id: x.c('alert_channel')?.id }).antiraid;
  if (r.action === 'lockdown' && !ix.guild.members.me.permissions.has(PERM.ManageGuild)) throw new UserError('Lockdown needs me to have **Manage Server**.');
  return ok(ix, `Anti-raid ${status(r.enabled)}: \`${r.joins}\` joins in \`${r.per_seconds}s\` → **${r.action}**${r.min_account_age_days ? `, min account age \`${r.min_account_age_days}d\`` : ''}.`);
};
H['antiraid lockdown'] = (ix) => {
  needManageGuild(ix);
  const minutes = opt(ix).i('minutes') || 30;
  return confirmFlow(ix, warnEmbed(`Start a lockdown for **${minutes} minutes**? Invites are paused and verification is set to the highest level.`), async (i2) => {
    await startLockdown(ix.guild, minutes * 60, `Manual lockdown by ${ix.user.username}`);
    await i2.followUp({ embeds: [okEmbed(`Lockdown active for ${minutes} minutes. Lift it early with \`/antiraid lift\`.`)], ...ephemeral });
  }, { label: 'Lock down', danger: true });
};
H['antiraid lift'] = async (ix) => { needManageGuild(ix); if (!(await endLockdown(ix.guild, `Lifted by ${ix.user.username}`))) throw new UserError("There's no active lockdown."); return ok(ix, 'Lockdown lifted and settings restored.'); };
async function raidAlert(guild, cfg, embed) {
  const id = cfg.antiraid.alert_channel_id || cfg.automod.log_channel_id || cfg.logs.channel_id;
  const ch = id ? guild.channels.cache.get(id) : null;
  if (ch?.isTextBased()) await ch.send({ embeds: [foot(embed)] }).catch(() => {});
}
async function startLockdown(guild, seconds, why) {
  const cfg = store.config(guild.id); const r = cfg.antiraid;
  if (r.active_until <= now()) r.prev = { verification_level: guild.verificationLevel, invites_disabled: guild.features.includes('INVITES_DISABLED') };
  r.active_until = now() + seconds; store.saveConfig(guild.id, cfg);
  try { await guild.edit({ verificationLevel: GuildVerificationLevel.VeryHigh, reason: why }); await guild.disableInvites(true).catch(() => {}); } catch (e) { log.warn('antiraid', `lockdown failed in ${guild.id}: ${e.message}`); }
  await raidAlert(guild, cfg, panel('🚨  Raid lockdown started', `${why}\nInvites paused and verification raised until ${ts(r.active_until, 't')}.`, T.ERROR));
  await recordCase(guild, 'antiraid', guild.members.me.id, guild.members.me, why);
}
async function endLockdown(guild, why) {
  const cfg = store.config(guild.id); const r = cfg.antiraid;
  if (r.active_until <= 0) return false;
  const prev = r.prev || {}; r.active_until = 0; r.prev = null; store.saveConfig(guild.id, cfg);
  try { await guild.edit({ verificationLevel: prev.verification_level ?? GuildVerificationLevel.Medium, reason: why }); await guild.disableInvites(!!prev.invites_disabled).catch(() => {}); } catch (e) { log.warn('antiraid', `lift failed in ${guild.id}: ${e.message}`); }
  await raidAlert(guild, cfg, panel('Raid lockdown ended', why, T.SUCCESS));
  return true;
}

// ============================================================================ REACTION & BUTTON ROLES
function checkSelfRole(ix, r) {
  const p = botCanManageRole(ix.guild, r); if (p) throw new UserError(p);
  if (r.permissions.has(PERM.Administrator) || r.permissions.has(PERM.ManageGuild) || r.permissions.has(PERM.ManageRoles)) throw new UserError("For safety, self-assignable roles can't have Administrator, Manage Server or Manage Roles.");
  if (ix.user.id !== ix.guild.ownerId && r.comparePositionTo(ix.member.roles.highest) >= 0) throw new UserError(`${r} is equal to or above your highest role.`);
}
function emojiKey(input) {
  const m = /<a?:(\w+):(\d+)>/.exec(input.trim());
  return m ? { key: `${m[1]}:${m[2]}`, react: m[2], id: m[2] } : { key: input.trim(), react: input.trim(), id: null };
}
H['reactionrole add'] = async (ix) => {
  requirePerm(ix, PERM.ManageRoles, 'Manage Roles'); requireBotPerm(ix.guild, PERM.ManageRoles, 'Manage Roles');
  const x = opt(ix); const r = x.r('role'); checkSelfRole(ix, r);
  const l = parseMessageLink(x.s('message_link')); if (l.guildId !== ix.guildId) throw new UserError('That message is in a different server.');
  const ch = ix.guild.channels.cache.get(l.channelId); if (!ch?.isTextBased()) throw new UserError("I can't see that channel.");
  const msg = await ch.messages.fetch(l.messageId).catch(() => null); if (!msg) throw new UserError("That message doesn't exist.");
  const ek = emojiKey(x.s('emoji'));
  if (ek.id && !ix.client.emojis.cache.has(ek.id)) throw new UserError("I can only use custom emojis from servers I'm in.");
  try { await msg.react(ek.react); } catch { throw new UserError("That emoji couldn't be added as a reaction. Use a standard emoji or one from this server."); }
  store.run('INSERT INTO reaction_roles (guild_id, channel_id, message_id, emoji, role_id) VALUES (?, ?, ?, ?, ?) ON CONFLICT (message_id, emoji) DO UPDATE SET role_id = excluded.role_id', ix.guildId, ch.id, msg.id, ek.key, r.id);
  return ok(ix, `Reacting with ${x.s('emoji')} on [that message](${msg.url}) now gives ${r}.`);
};
H['reactionrole remove'] = async (ix) => {
  requirePerm(ix, PERM.ManageRoles, 'Manage Roles');
  const l = parseMessageLink(opt(ix).s('message_link')); const ek = emojiKey(opt(ix).s('emoji'));
  if (!store.get('SELECT role_id FROM reaction_roles WHERE message_id = ? AND emoji = ?', l.messageId, ek.key)) throw new UserError("There's no reaction role with that emoji on that message.");
  store.run('DELETE FROM reaction_roles WHERE message_id = ? AND emoji = ?', l.messageId, ek.key);
  const ch = ix.guild.channels.cache.get(l.channelId);
  if (ch) { const msg = await ch.messages.fetch(l.messageId).catch(() => null); await msg?.reactions.resolve(ek.id || ek.key)?.remove().catch(() => {}); }
  return ok(ix, 'Reaction role removed.');
};
H['reactionrole list'] = (ix) => {
  const rows = store.all('SELECT * FROM reaction_roles WHERE guild_id = ? ORDER BY message_id', ix.guildId);
  const lines = rows.map((r) => `${r.emoji.includes(':') ? `<:${r.emoji}>` : r.emoji} → <@&${r.role_id}> · [message](https://discord.com/channels/${r.guild_id}/${r.channel_id}/${r.message_id})`);
  return paginate(ix, chunk(lines.length ? lines : ['None yet — `/reactionrole add`.'], 3000).map((c) => foot(panel('Reaction roles', c))));
};
async function onReaction(reaction, u, add) {
  if (u.bot || !reaction.message.guildId) return;
  const key = reaction.emoji.id ? `${reaction.emoji.name}:${reaction.emoji.id}` : reaction.emoji.name;
  const r = store.get('SELECT role_id FROM reaction_roles WHERE message_id = ? AND emoji = ?', reaction.message.id, key);
  if (!r) return;
  const g = reaction.message.guild; const role2 = g.roles.cache.get(r.role_id); const m = await g.members.fetch(u.id).catch(() => null);
  if (!role2 || !m || botCanManageRole(g, role2)) return;
  try { if (add && !m.roles.cache.has(role2.id)) await m.roles.add(role2, 'Reaction role'); else if (!add && m.roles.cache.has(role2.id)) await m.roles.remove(role2, 'Reaction role'); } catch (e) { log.warn('roles', `reaction role failed: ${e.message}`); }
}
const BR_STYLES = { blue: ButtonStyle.Primary, grey: ButtonStyle.Secondary, green: ButtonStyle.Success, red: ButtonStyle.Danger };
function brMessage(pid, data) {
  const e = panel(data.title || 'Pick your roles', data.description || 'Click a button to toggle a role.').setFooter({ text: data.mode === 'unique' ? 'You can hold one role from this panel at a time.' : 'Click again to remove a role.' });
  const b = data.buttons.slice(0, 25).map((x) => btn(`br:${pid}:${x.role_id}`, x.label, BR_STYLES[x.style] ?? ButtonStyle.Secondary, { emoji: x.emoji || undefined }));
  const rows = []; for (let i = 0; i < b.length; i += 5) rows.push(row(...b.slice(i, i + 5)));
  return { embeds: [e], components: rows };
}
PH.push([/^br:(\d+):(\d+)$/, async (ix, m) => {
  const g = ix.guild; const r = g.roles.cache.get(m[2]);
  if (!r) throw new UserError('That role no longer exists. Ask staff to update this panel.');
  if (botCanManageRole(g, r)) throw new UserError("I can't manage that role anymore — my role must be above it.");
  const row2 = store.get('SELECT data FROM button_role_panels WHERE id = ?', Number(m[1])); const data = row2 ? JSON.parse(row2.data) : {};
  const member = ix.member;
  if (member.roles.cache.has(r.id)) { await member.roles.remove(r, 'Button role'); return ok(ix, `Removed ${r}.`); }
  let removed = [];
  if (data.mode === 'unique') {
    const ids = new Set((data.buttons || []).map((x) => x.role_id));
    removed = member.roles.cache.filter((x) => ids.has(x.id) && x.id !== r.id).map((x) => x);
    if (removed.length) await member.roles.remove(removed, 'Button role (unique)');
  }
  await member.roles.add(r, 'Button role');
  return ok(ix, `Gave you ${r}${removed.length ? ` (removed ${removed.map((x) => `${x}`).join(', ')})` : ''}.`);
}]);
const brChoices = (ix, cur) => store.all('SELECT id, data FROM button_role_panels WHERE guild_id = ?', ix.guildId)
  .map((r) => ({ name: trunc(`#${r.id} · ${JSON.parse(r.data).title}`, 100), value: r.id })).filter((c) => c.name.toLowerCase().includes(String(cur || '').toLowerCase())).slice(0, 25);
for (const k of ['add', 'remove', 'publish', 'delete']) AC[`buttonroles ${k}:panel`] = brChoices;
function loadBr(gid, pid) { const r = store.get('SELECT * FROM button_role_panels WHERE id = ? AND guild_id = ?', pid, gid); if (!r) throw new UserError("That button-role panel doesn't exist."); return { row: r, data: JSON.parse(r.data) }; }
async function saveBr(client, r, data) {
  store.run('UPDATE button_role_panels SET data = ? WHERE id = ?', JSON.stringify(data), r.id);
  if (r.message_id) await client.channels.cache.get(r.channel_id)?.messages.edit(r.message_id, brMessage(r.id, data)).catch(() => {});
}
H['buttonroles create'] = (ix) => {
  requirePerm(ix, PERM.ManageRoles, 'Manage Roles');
  const x = opt(ix);
  const id = store.insert('INSERT INTO button_role_panels (guild_id, data) VALUES (?, ?)', ix.guildId, JSON.stringify({ title: x.s('title'), description: x.s('description')?.replace(/\\n/g, '\n') || null, mode: x.s('mode') || 'multi', buttons: [] }));
  return ok(ix, `Created panel **#${id}**. Add roles with \`/buttonroles add panel:${id}\`, then \`/buttonroles publish\`.`);
};
H['buttonroles add'] = async (ix) => {
  requirePerm(ix, PERM.ManageRoles, 'Manage Roles');
  const x = opt(ix); const r = x.r('role'); checkSelfRole(ix, r);
  const { row: r0, data } = loadBr(ix.guildId, x.i('panel'));
  if (data.buttons.length >= 25) throw new UserError('A panel can have at most 25 buttons.');
  if (data.buttons.some((b) => b.role_id === r.id)) throw new UserError(`${r} is already on this panel.`);
  let emoji = x.s('emoji'); if (emoji) { const ek = emojiKey(emoji); if (ek.id && !ix.client.emojis.cache.has(ek.id)) throw new UserError("I can only use custom emojis from servers I'm in."); emoji = emoji.trim(); }
  data.buttons.push({ role_id: r.id, label: x.s('label') || r.name, emoji: emoji || null, style: x.s('style') || 'grey' });
  await saveBr(ix.client, r0, data); return ok(ix, `Added ${r} to panel #${r0.id}.`);
};
H['buttonroles remove'] = async (ix) => {
  requirePerm(ix, PERM.ManageRoles, 'Manage Roles');
  const r = opt(ix).r('role'); const { row: r0, data } = loadBr(ix.guildId, opt(ix).i('panel'));
  const before = data.buttons.length; data.buttons = data.buttons.filter((b) => b.role_id !== r.id);
  if (data.buttons.length === before) throw new UserError(`${r} isn't on panel #${r0.id}.`);
  await saveBr(ix.client, r0, data); return ok(ix, `Removed ${r} from panel #${r0.id}.`);
};
H['buttonroles publish'] = async (ix) => {
  requirePerm(ix, PERM.ManageRoles, 'Manage Roles');
  const ch = opt(ix).c('channel'); const { row: r0, data } = loadBr(ix.guildId, opt(ix).i('panel'));
  if (!data.buttons.length) throw new UserError('Add at least one role first.');
  const p = ch.permissionsFor(ix.guild.members.me); if (!p?.has(PERM.SendMessages) || !p.has(PERM.EmbedLinks)) throw new UserError(`I can't send embeds in ${ch}.`);
  const msg = await ch.send(brMessage(r0.id, data));
  store.run('UPDATE button_role_panels SET channel_id = ?, message_id = ? WHERE id = ?', ch.id, msg.id, r0.id);
  return ok(ix, `Panel #${r0.id} posted in ${ch}.`);
};
H['buttonroles list'] = (ix) => {
  const rows = store.all('SELECT * FROM button_role_panels WHERE guild_id = ? ORDER BY id', ix.guildId);
  const e = panel(`Button-role panels · ${rows.length}`, rows.length ? null : 'None yet — `/buttonroles create`.');
  for (const r of rows.slice(0, 25)) { const d = JSON.parse(r.data); field(e, `#${r.id} · ${d.title} · ${d.mode} · ${r.channel_id ? `<#${r.channel_id}>` : 'not posted'}`, d.buttons.map((b) => `<@&${b.role_id}>`).join(' ') || '*no roles*', false); }
  return respond(ix, { embeds: [foot(e)] });
};
H['buttonroles delete'] = async (ix) => {
  requirePerm(ix, PERM.ManageRoles, 'Manage Roles');
  const { row: r0 } = loadBr(ix.guildId, opt(ix).i('panel'));
  if (r0.message_id) await ix.guild.channels.cache.get(r0.channel_id)?.messages.delete(r0.message_id).catch(() => {});
  store.run('DELETE FROM button_role_panels WHERE id = ?', r0.id); return ok(ix, `Deleted panel #${r0.id}.`);
};

// ============================================================================ LEVELING
const xpForNext = (l) => 5 * l * l + 50 * l + 100;
function levelFromXp(xp) { let l = 0; let rem = xp; while (rem >= xpForNext(l)) { rem -= xpForNext(l); l++; } return { level: l, into: rem, needed: xpForNext(l) }; }
const totalXpFor = (level) => { let tot = 0; for (let i = 0; i < level; i++) tot += xpForNext(i); return tot; };
async function awardXp(msg) {
  const lv = store.config(msg.guildId).levels;
  if (!lv.enabled || lv.no_xp_channels.includes(msg.channelId)) return;
  const r = store.get('SELECT * FROM levels WHERE guild_id = ? AND user_id = ?', msg.guildId, msg.author.id);
  if (r && now() - r.last_xp_at < lv.cooldown_seconds) { store.run('UPDATE levels SET messages = messages + 1 WHERE guild_id = ? AND user_id = ?', msg.guildId, msg.author.id); return; }
  const gain = Math.floor((lv.xp_min + Math.floor(Math.random() * (lv.xp_max - lv.xp_min + 1))) * lv.multiplier);
  const xp = (r?.xp || 0) + gain; const oldLevel = r?.level || 0; const { level } = levelFromXp(xp);
  store.run('INSERT INTO levels (guild_id, user_id, xp, level, messages, last_xp_at) VALUES (?, ?, ?, ?, 1, ?) ON CONFLICT (guild_id, user_id) DO UPDATE SET xp = excluded.xp, level = excluded.level, messages = levels.messages + 1, last_xp_at = excluded.last_xp_at',
    msg.guildId, msg.author.id, xp, level, now());
  if (level > oldLevel) await onLevelUp(msg, level, lv);
}
async function onLevelUp(msg, level, lv) {
  const member = msg.member; const g = msg.guild; const gained = [];
  const rewards = store.all('SELECT level, role_id FROM level_rewards WHERE guild_id = ? AND level <= ? ORDER BY level', g.id, level);
  if (rewards.length) {
    const target = lv.stack_rewards ? rewards.filter((r) => r.level === level) : rewards.slice(-1);
    for (const r of target) { const ro = g.roles.cache.get(r.role_id); if (ro && !member.roles.cache.has(ro.id) && !botCanManageRole(g, ro)) { await member.roles.add(ro, `Level ${level} reward`).catch(() => {}); gained.push(ro); } }
    if (!lv.stack_rewards) { const old = rewards.slice(0, -1).map((r) => g.roles.cache.get(r.role_id)).filter((ro) => ro && member.roles.cache.has(ro.id) && !botCanManageRole(g, ro)); if (old.length) await member.roles.remove(old, 'Level reward replaced').catch(() => {}); }
  }
  if (!lv.announce) return;
  const ping = store.prefs(member.id).levelup_ping;
  const ch = lv.announce_channel_id ? g.channels.cache.get(lv.announce_channel_id) : msg.channel;
  const text = fill(lv.message, member, g, { level }) + (gained.length ? `\nUnlocked ${gained.map((r) => `${r}`).join(' ')}` : '');
  await ch?.send({ content: ping ? `${member}` : undefined, embeds: [panel(null, `⬆  ${text}`)], allowedMentions: { users: ping ? [member.id] : [] } }).catch(() => {});
}
H.rank = async (ix) => {
  const m = (await opt(ix).m('member')) || ix.member;
  const r = store.get('SELECT xp FROM levels WHERE guild_id = ? AND user_id = ?', ix.guildId, m.id);
  if (!r) throw new UserError(`${m} hasn't earned any XP yet.${store.config(ix.guildId).levels.enabled ? '' : ' Leveling is off — enable it with `/levels config`.'}`);
  const pos = store.val('SELECT COUNT(*) + 1 AS n FROM levels WHERE guild_id = ? AND xp > ?', ix.guildId, r.xp);
  const { level, into, needed } = levelFromXp(r.xp);
  await ix.deferReply();
  const png = await rankCard(await avatarBytes(m.user), m.displayName, level, pos, into, needed, r.xp);
  return ix.editReply({ files: [new AttachmentBuilder(png, { name: 'rank.png' })] });
};
H.leaderboard = (ix) => {
  const rows = store.all('SELECT user_id, xp, level FROM levels WHERE guild_id = ? ORDER BY xp DESC LIMIT 100', ix.guildId);
  if (!rows.length) throw new UserError('Nobody has earned XP yet.');
  const medals = ['🥇', '🥈', '🥉'];
  const lines = rows.map((r, i) => `${medals[i] || `\`${String(i + 1).padStart(2)}.\``} <@${r.user_id}> · lvl **${r.level}** · \`${r.xp.toLocaleString()}\` XP`);
  const pages = []; for (let i = 0; i < lines.length; i += 10) pages.push(foot(panel(`🏆  ${ix.guild.name} leaderboard`, lines.slice(i, i + 10).join('\n'))));
  return paginate(ix, pages, { eph: false });
};
H['levels config'] = (ix) => {
  needManageGuild(ix);
  const x = opt(ix);
  const lv = store.updateConfig(ix.guildId, 'levels', { enabled: x.b('enabled'), multiplier: x.n('multiplier'), cooldown_seconds: x.i('cooldown'), announce: x.b('announce'),
    announce_channel_id: x.c('announce_channel')?.id, message: x.s('message'), stack_rewards: x.b('stack_rewards') }).levels;
  const e = panel('Leveling settings');
  field(e, 'Status', status(lv.enabled)); field(e, 'XP per message', `\`${lv.xp_min}-${lv.xp_max}\` × \`${lv.multiplier}\``); field(e, 'Cooldown', `\`${lv.cooldown_seconds}s\``);
  field(e, 'Announce', `${status(lv.announce)}${lv.announce_channel_id ? ` in <#${lv.announce_channel_id}>` : ''}`); field(e, 'Rewards', lv.stack_rewards ? 'stacking' : 'highest only');
  field(e, 'No-XP channels', lv.no_xp_channels.map((c) => `<#${c}>`).join(' ') || '—'); field(e, 'Message', lv.message, false);
  return respond(ix, { embeds: [foot(e)] });
};
H['levels reward-add'] = (ix) => {
  needManageGuild(ix);
  const r = opt(ix).r('role'); const p = botCanManageRole(ix.guild, r); if (p) throw new UserError(p);
  if (r.permissions.has(PERM.Administrator)) throw new UserError("Reward roles can't have Administrator.");
  store.run('INSERT INTO level_rewards (guild_id, level, role_id) VALUES (?, ?, ?) ON CONFLICT DO NOTHING', ix.guildId, opt(ix).i('level'), r.id);
  return ok(ix, `Members reaching **level ${opt(ix).i('level')}** get ${r}.`);
};
H['levels reward-remove'] = (ix) => { needManageGuild(ix); store.run('DELETE FROM level_rewards WHERE guild_id = ? AND level = ? AND role_id = ?', ix.guildId, opt(ix).i('level'), opt(ix).r('role').id); return ok(ix, `Removed the level ${opt(ix).i('level')} reward ${opt(ix).r('role')}.`); };
H['levels rewards'] = (ix) => respond(ix, { embeds: [foot(panel('Level rewards', store.all('SELECT level, role_id FROM level_rewards WHERE guild_id = ? ORDER BY level', ix.guildId).map((r) => `Level **${r.level}** → <@&${r.role_id}>`).join('\n') || 'No rewards yet — `/levels reward-add`.'))] });
H['levels noxp'] = (ix) => {
  needManageGuild(ix);
  const ch = opt(ix).c('channel'); const cfg = store.config(ix.guildId); const l = cfg.levels.no_xp_channels;
  const had = l.includes(ch.id); cfg.levels.no_xp_channels = had ? l.filter((x) => x !== ch.id) : [...l, ch.id]; store.saveConfig(ix.guildId, cfg);
  return ok(ix, had ? `${ch} gives XP again.` : `${ch} no longer gives XP.`);
};
H['levels setlevel'] = async (ix) => {
  needManageGuild(ix);
  const m = opt(ix).u('member'); const level = opt(ix).i('level'); const xp = totalXpFor(level);
  store.run('INSERT INTO levels (guild_id, user_id, xp, level, messages, last_xp_at) VALUES (?, ?, ?, ?, 0, 0) ON CONFLICT (guild_id, user_id) DO UPDATE SET xp = excluded.xp, level = excluded.level', ix.guildId, m.id, xp, level);
  return ok(ix, `${m} is now level **${level}** (\`${xp.toLocaleString()}\` XP).`);
};
H['levels reset'] = (ix) => {
  needManageGuild(ix);
  const m = opt(ix).u('member');
  if (m) { store.run('DELETE FROM levels WHERE guild_id = ? AND user_id = ?', ix.guildId, m.id); return ok(ix, `Reset ${m}'s XP.`); }
  return confirmFlow(ix, warnEmbed("Reset **everyone's** XP in this server? This can't be undone."), async (i2) => {
    store.run('DELETE FROM levels WHERE guild_id = ?', ix.guildId); await i2.followUp({ embeds: [okEmbed('All XP reset.')], ...ephemeral });
  }, { label: 'Reset all', danger: true });
};

// ============================================================================ CUSTOM COMMANDS
const CC_NAME = /^[\p{L}\p{N}_-]{1,32}$/u;
const ccChoices = (ix, cur) => store.all('SELECT name FROM custom_commands WHERE guild_id = ? ORDER BY name', ix.guildId).filter((r) => r.name.includes((cur || '').toLowerCase())).slice(0, 25).map((r) => ({ name: r.name, value: r.name }));
AC['customcmd remove:name'] = AC['customcmd run:name'] = ccChoices;
const renderCc = (r, member, guild) => { const text = fill(r.response, member, guild); return r.as_embed ? { embeds: [panel(null, text)] } : { content: text }; };
H['customcmd add'] = (ix) => {
  needManageGuild(ix);
  const name = opt(ix).s('name').toLowerCase().replace(/^!/, '').trim();
  if (!CC_NAME.test(name)) throw new UserError('Names can only use letters, numbers, `-` and `_` (max 32 characters).');
  const exists = store.get('SELECT name FROM custom_commands WHERE guild_id = ? AND name = ?', ix.guildId, name);
  if (!exists && store.val('SELECT COUNT(*) AS n FROM custom_commands WHERE guild_id = ?', ix.guildId) >= 100) throw new UserError('This server already has 100 custom commands.');
  store.run('INSERT INTO custom_commands (guild_id, name, response, as_embed, created_by) VALUES (?, ?, ?, ?, ?) ON CONFLICT (guild_id, name) DO UPDATE SET response = excluded.response, as_embed = excluded.as_embed',
    ix.guildId, name, opt(ix).s('response').replace(/\\n/g, '\n'), opt(ix).b('embed') ? 1 : 0, ix.user.id);
  return ok(ix, `${exists ? 'Updated' : 'Created'} \`${store.config(ix.guildId).custom_commands.prefix}${name}\` — also available via \`/customcmd run\`.`);
};
H['customcmd remove'] = (ix) => {
  needManageGuild(ix);
  const n2 = opt(ix).s('name');
  if (!store.get('SELECT name FROM custom_commands WHERE guild_id = ? AND name = ?', ix.guildId, n2)) throw new UserError(`There's no custom command called \`${n2}\`.`);
  store.run('DELETE FROM custom_commands WHERE guild_id = ? AND name = ?', ix.guildId, n2); return ok(ix, `Deleted \`${n2}\`.`);
};
H['customcmd list'] = (ix) => {
  const rows = store.all('SELECT name, uses, as_embed FROM custom_commands WHERE guild_id = ? ORDER BY name', ix.guildId); const c = store.config(ix.guildId).custom_commands;
  return paginate(ix, chunk(rows.length ? rows.map((r) => `\`${c.prefix}${r.name}\` · ${r.uses} uses${r.as_embed ? ' · embed' : ''}`) : ['None yet — `/customcmd add`.'], 2000)
    .map((x) => foot(panel(`Custom commands · ${rows.length} · ${status(c.enabled)}`, x))));
};
H['customcmd run'] = (ix) => {
  const r = store.get('SELECT * FROM custom_commands WHERE guild_id = ? AND name = ?', ix.guildId, opt(ix).s('name').toLowerCase());
  if (!r) throw new UserError(`There's no custom command called \`${opt(ix).s('name')}\`.`);
  store.run('UPDATE custom_commands SET uses = uses + 1 WHERE guild_id = ? AND name = ?', ix.guildId, r.name);
  return ix.reply({ ...renderCc(r, ix.member, ix.guild), allowedMentions: { parse: ['users'] } });
};
H['customcmd settings'] = (ix) => { needManageGuild(ix); const c = store.updateConfig(ix.guildId, 'custom_commands', { prefix: opt(ix).s('prefix'), enabled: opt(ix).b('enabled') }).custom_commands; return ok(ix, `Custom commands ${status(c.enabled)} with prefix \`${c.prefix}\`.`); };
async function runCustomCommand(msg) {
  const c = store.config(msg.guildId).custom_commands;
  if (!c.enabled || !msg.content.startsWith(c.prefix)) return false;
  const name = (msg.content.slice(c.prefix.length).split(/\s+/)[0] || '').toLowerCase();
  if (!CC_NAME.test(name)) return false;
  const r = store.get('SELECT * FROM custom_commands WHERE guild_id = ? AND name = ?', msg.guildId, name);
  if (!r || !msg.channel.permissionsFor(msg.guild.members.me)?.has(PERM.SendMessages)) return false;
  store.run('UPDATE custom_commands SET uses = uses + 1 WHERE guild_id = ? AND name = ?', msg.guildId, name);
  await msg.channel.send({ ...renderCc(r, msg.member, msg.guild), allowedMentions: { parse: ['users'] } }).catch(() => {});
  return true;
}

// ============================================================================ SCHEDULE & AUTO BACKUP
H['schedule add'] = (ix) => {
  needManageGuild(ix);
  const x = opt(ix); const ch = x.c('channel'); const first = now() + parseDuration(x.s('start_in')); const interval = x.s('repeat_every') ? parseDuration(x.s('repeat_every')) : 0;
  if (interval && interval < 600) throw new UserError('Repeating announcements must be at least 10 minutes apart.');
  const p = ch.permissionsFor(ix.guild.members.me); if (!p?.has(PERM.SendMessages) || !p.has(PERM.EmbedLinks)) throw new UserError(`I can't post in ${ch}.`);
  if (store.val('SELECT COUNT(*) AS n FROM schedules WHERE guild_id = ? AND enabled = 1', ix.guildId) >= 25) throw new UserError('This server already has 25 active scheduled announcements.');
  const id = store.insert('INSERT INTO schedules (guild_id, channel_id, content, as_embed, next_run, interval_seconds, created_by) VALUES (?, ?, ?, ?, ?, ?, ?)',
    ix.guildId, ch.id, x.s('message').replace(/\\n/g, '\n'), x.b('embed') === false ? 0 : 1, first, interval, ix.user.id);
  return ok(ix, `Scheduled **#${id}** in ${ch} for ${ts(first, 'F')}${interval ? `, repeating every **${fmtDuration(interval)}**.` : '.'}`);
};
H['schedule list'] = (ix) => {
  const rows = store.all('SELECT * FROM schedules WHERE guild_id = ? AND enabled = 1 ORDER BY next_run', ix.guildId);
  return paginate(ix, chunk(rows.length ? rows.map((r) => `**#${r.id}** <#${r.channel_id}> · next ${ts(r.next_run)}${r.interval_seconds ? ` · every ${fmtDuration(r.interval_seconds)}` : ''}\n　${trunc(r.content, 90)}`) : ['Nothing scheduled — `/schedule add`.'], 2000).map((c) => foot(panel('Scheduled announcements', c))));
};
H['schedule remove'] = (ix) => {
  needManageGuild(ix);
  const id = opt(ix).i('schedule_id');
  if (!store.get('SELECT id FROM schedules WHERE id = ? AND guild_id = ?', id, ix.guildId)) throw new UserError(`No scheduled announcement #${id} here.`);
  store.run('DELETE FROM schedules WHERE id = ?', id); return ok(ix, `Cancelled #${id}.`);
};
H['backup auto'] = (ix) => {
  requireAdmin(ix);
  const x = opt(ix); const on = x.b('enabled');
  const b = store.updateConfig(ix.guildId, 'backups', { auto_enabled: on, interval_hours: x.i('interval_hours'), keep: x.i('keep'), last_run: on ? 0 : undefined }).backups;
  return ok(ix, `Automatic backups ${status(b.auto_enabled)}${b.auto_enabled ? `: every **${b.interval_hours}h**, keeping the latest **${b.keep}**. The first one runs within 5 minutes. Restore with \`/clone restore\`.` : '.'}`);
};

// ============================================================================ DASHBOARD / HELP / PREFERENCES
const MODULES = [['overview', 'Overview', '🧭'], ['welcome', 'Welcome & goodbye', '👋'], ['logs', 'Logging', '📝'], ['automod', 'Auto-moderation', '🛡️'],
  ['antiraid', 'Anti-raid', '🚨'], ['levels', 'Leveling', '⬆️'], ['tickets', 'Tickets', '🎫'], ['backups', 'Backups', '💾']];
const TOGGLES = { welcome: ['welcome', 'enabled'], automod: ['automod', 'enabled'], antiraid: ['antiraid', 'enabled'], levels: ['levels', 'enabled'], backups: ['backups', 'auto_enabled'] };
const HINTS = { welcome: '`/welcome setup` · `/welcome test` · `/goodbye setup` · `/autorole add`', logs: '`/logs setup` · `/logs toggle` · `/logs view`',
  automod: '`/automod antispam` · `antilink` · `antiinvite` · `badwords` · `mentions` · `caps` · `exempt`', antiraid: '`/antiraid setup` · `/antiraid lockdown` · `/antiraid lift`',
  levels: '`/levels config` · `/levels reward-add` · `/rank` · `/leaderboard`', tickets: '`/ticket panel-create` → `/ticket type-add` → `/ticket panel-send` · `/ticket config`',
  backups: '`/clone backup` · `/clone backups` · `/clone restore` · `/backup auto`' };
function renderDashboard(ix, s) {
  const g = ix.guild; const cfg = store.config(g.id); const n = (sql) => store.val(sql, g.id);
  let e;
  if (s.page === 'overview') {
    e = panel(`${g.name} · Dashboard`, 'Pick a module below to inspect or toggle it.'); if (g.iconURL()) e.setThumbnail(g.iconURL());
    const ccs = n('SELECT COUNT(*) AS n FROM custom_commands WHERE guild_id = ?'); const job = jobs.active.get(g.id);
    field(e, 'Modules', [['Welcome', cfg.welcome.enabled], ['Goodbye', cfg.goodbye.enabled], ['Logging', !!cfg.logs.channel_id], ['Auto-mod', cfg.automod.enabled],
      ['Anti-raid', cfg.antiraid.enabled], ['Leveling', cfg.levels.enabled], ['Custom commands', cfg.custom_commands.enabled && ccs > 0], ['Auto backups', cfg.backups.auto_enabled],
      ['Screenshot AI', CONFIG.visionConfigured()]].map(([l, on]) => `${on ? T.ON : T.OFF}  ${l}`).join('\n'));
    field(e, 'Data', `\`${n('SELECT COUNT(*) AS n FROM ticket_panels WHERE guild_id = ?')}\` ticket panels · \`${n("SELECT COUNT(*) AS n FROM tickets WHERE guild_id = ? AND status = 'open'")}\` open tickets\n`
      + `\`${n('SELECT COUNT(*) AS n FROM backups WHERE guild_id = ?')}\` backups · \`${n('SELECT COUNT(*) AS n FROM templates WHERE guild_id = ?')}\` custom templates\n\`${ccs}\` custom commands`);
    const p = g.members.me.permissions;
    field(e, 'My permissions', [['Administrator', PERM.Administrator], ['Manage Channels', PERM.ManageChannels], ['Manage Roles', PERM.ManageRoles], ['Manage Server', PERM.ManageGuild], ['Moderate Members', PERM.ModerateMembers]]
      .map(([l, f2]) => `${p.has(f2) ? T.ON : T.ERR}  ${l}`).join('\n'));
    field(e, 'Build status', job ? `${T.WARN} Build #${job.id} running · ${job.done}/${job.total}` : `${T.OFF} Idle`, false);
  } else {
    e = panel(`Dashboard · ${MODULES.find(([k]) => k === s.page)[1]}`);
    if (s.page === 'welcome') { const w = cfg.welcome; field(e, 'Welcome', `${status(w.enabled)}\n${w.channel_id ? `<#${w.channel_id}>` : 'no channel'}`); field(e, 'Format', `${w.embed ? 'Embed' : 'Text'}${w.image ? ' + image' : ''}`);
      field(e, 'Goodbye', `${status(cfg.goodbye.enabled)}\n${cfg.goodbye.channel_id ? `<#${cfg.goodbye.channel_id}>` : 'no channel'}`); field(e, 'Auto-roles', cfg.autoroles.humans.map((r) => `<@&${r}>`).join(' ') || '—', false); field(e, 'Message', w.message, false); }
    if (s.page === 'logs') { field(e, 'Channel', cfg.logs.channel_id ? `<#${cfg.logs.channel_id}>` : 'not set'); field(e, 'Events', Object.entries(cfg.logs.events).map(([k, v2]) => `${v2 ? T.ON : T.OFF}  ${k.replace(/_/g, ' ')}`).join('\n')); }
    if (s.page === 'automod') { e.setDescription(`Master switch: ${status(cfg.automod.enabled)}`); for (const r of ['antispam', 'antilink', 'antiinvite', 'badwords', 'mentions', 'caps']) field(e, r, `${status(cfg.automod[r].enabled)} → ${cfg.automod[r].action}`); }
    if (s.page === 'antiraid') { const r = cfg.antiraid; field(e, 'Status', status(r.enabled)); field(e, 'Trigger', `\`${r.joins}\` joins / \`${r.per_seconds}s\``); field(e, 'Action', r.action); field(e, 'Min account age', `\`${r.min_account_age_days}d\``); }
    if (s.page === 'levels') { field(e, 'Status', status(cfg.levels.enabled)); field(e, 'Multiplier', `\`×${cfg.levels.multiplier}\``); field(e, 'Rewards', `\`${n('SELECT COUNT(*) AS n FROM level_rewards WHERE guild_id = ?')}\``); field(e, 'Ranked members', `\`${n('SELECT COUNT(*) AS n FROM levels WHERE guild_id = ?')}\``); }
    if (s.page === 'tickets') { field(e, 'Panels', `\`${n('SELECT COUNT(*) AS n FROM ticket_panels WHERE guild_id = ?')}\``); field(e, 'Open tickets', `\`${n("SELECT COUNT(*) AS n FROM tickets WHERE guild_id = ? AND status = 'open'")}\``); field(e, 'Total created', `\`${cfg.tickets.counter}\``); field(e, 'Log channel', cfg.tickets.log_channel_id ? `<#${cfg.tickets.log_channel_id}>` : 'not set'); }
    if (s.page === 'backups') { const b = cfg.backups; field(e, 'Automatic', status(b.auto_enabled)); field(e, 'Interval', `\`${b.interval_hours}h\` · keep \`${b.keep}\``); field(e, 'Saved backups', `\`${n('SELECT COUNT(*) AS n FROM backups WHERE guild_id = ?')}\``); if (b.last_run) field(e, 'Last automatic', ts(b.last_run)); }
    if (HINTS[s.page]) field(e, 'Configure', HINTS[s.page], false);
  }
  const tg = TOGGLES[s.page]; const on = tg ? !!cfg[tg[0]][tg[1]] : false;
  return { embeds: [foot(e)], components: [row(new StringSelectMenuBuilder().setCustomId(sid(s, 'nav')).setPlaceholder('Choose a module…').addOptions(MODULES.map(([k, l, em]) => ({ label: l, value: k, emoji: em, default: k === s.page })))),
    row(btn(sid(s, 'toggle'), tg ? (on ? 'Disable' : 'Enable') : 'Toggle', tg && !on ? ButtonStyle.Success : ButtonStyle.Secondary, { disabled: !tg }), btn(sid(s, 'refresh'), 'Refresh'))] };
}
SH.dash = async (ix, s, action) => {
  if (action === 'nav') s.page = ix.values[0];
  if (action === 'toggle' && TOGGLES[s.page]) {
    if (!hasPerm(ix.member, PERM.ManageGuild)) return ix.reply({ embeds: [errEmbed('You need **Manage Server**.')], ...ephemeral });
    const [sec, key] = TOGGLES[s.page]; const cfg = store.config(ix.guildId);
    if (s.page === 'welcome' && !cfg.welcome.channel_id && !cfg.welcome.enabled) return ix.reply({ embeds: [errEmbed('Set a channel first with `/welcome setup`.')], ...ephemeral });
    cfg[sec][key] = !cfg[sec][key]; if (s.page === 'backups' && cfg[sec][key]) cfg.backups.last_run = 0;
    store.saveConfig(ix.guildId, cfg);
  }
  return ix.update(renderDashboard(ix, s));
};
H.dashboard = (ix) => { needManageGuild(ix); const s = newSession(ix.user.id, { kind: 'dash', page: 'overview' }); return respond(ix, renderDashboard(ix, s)); };
const HELP = {
  Cloning: [['/clone preview', 'Preview & clone another server you administer'], ['/clone start', 'Clone with options'], ['/clone status · cancel · resume', 'Track, stop or resume builds'],
    ['/clone backup · backups · restore', 'Layout backups'], ['/clone compare', 'Diff two servers, backups or templates'], ['/clone export', 'Download a JSON blueprint']],
  Screenshots: [['/imageclone upload', 'Upload screenshots of a server'], ['/imageclone analyze', 'AI reads them into a blueprint'], ['/imageclone questions', 'Answer anything unclear'],
    ['/imageclone preview · edit', 'Review and edit'], ['/imageclone create', 'Build it'], ['/imageclone clear', 'Start over']],
  Templates: [['/templates', 'Browse the library'], ['/template preview · apply', 'Preview, customise and apply'], ['/template create · delete', 'Save or remove custom templates'], ['/template share · import', 'Share between servers']],
  Moderation: [['/ban · /unban · /kick', 'Remove members'], ['/timeout · /untimeout', 'Mute temporarily'], ['/warn · /warnings · /delwarn · /modlogs', 'Warnings and case history'],
    ['/purge', 'Bulk delete'], ['/lock · /unlock · /slowmode', 'Channel controls'], ['/nickname · /role add · /role remove', 'Member edits']],
  Utility: [['/userinfo · /serverinfo · /serverstats', 'Info'], ['/avatar · /banner · /membercount', 'Profiles & counts'], ['/poll · /announce · /say', 'Posting'],
    ['/embed create · edit · preview · send', 'Embed builder'], ['/remind · /reminders', 'Reminders'], ['/ping · /botinfo · /invite', 'Bot']],
  Community: [['/ticket …', 'Ticket panels, claims, transcripts'], ['/welcome · /goodbye · /autorole', 'Joins & leaves'], ['/reactionrole · /buttonroles', 'Self roles'],
    ['/rank · /leaderboard · /levels', 'Leveling'], ['/customcmd', 'Custom commands'], ['/schedule', 'Scheduled announcements']],
  Admin: [['/dashboard', 'Control panel'], ['/logs', 'Event logging'], ['/automod · /antiraid', 'Protection'], ['/backup auto', 'Automatic backups'], ['/preferences', 'Your personal settings']],
};
function renderHelp(s) {
  let e;
  if (!s.section) { e = panel(`${T.BRAND} · Help`, 'Server cloning, screenshot-to-server AI, templates and a full management suite.\nPick a section below.'); for (const [k, v2] of Object.entries(HELP)) field(e, k, `\`${v2.length}\` command groups`); }
  else { e = panel(`Help · ${s.section}`); for (const [c, d] of HELP[s.section]) field(e, c, d, false); }
  return { embeds: [foot(e)], components: [row(new StringSelectMenuBuilder().setCustomId(sid(s, 'section')).setPlaceholder('Choose a section…').addOptions(Object.keys(HELP).map((k) => ({ label: k, value: k, default: k === s.section }))))] };
}
SH.help = (ix, s) => { s.section = ix.values[0]; return ix.update(renderHelp(s)); };
H.help = (ix) => respond(ix, renderHelp(newSession(ix.user.id, { kind: 'help', section: null })));
const PREF_LABELS = { levelup_ping: 'Ping me on level-up', dm_transcripts: 'DM me ticket transcripts', dm_mod_notices: 'DM me warnings' };
function renderPrefs(s) {
  const p = store.prefs(s.ownerId); const e = panel('Your preferences', 'These apply in every server that uses Forge.');
  for (const [k, l] of Object.entries(PREF_LABELS)) field(e, l, status(p[k]));
  return { embeds: [foot(e)], components: [row(...Object.entries(PREF_LABELS).map(([k, l]) => btn(sid(s, k), `${l}: ${p[k] ? 'On' : 'Off'}`, p[k] ? ButtonStyle.Primary : ButtonStyle.Secondary)))] };
}
SH.prefs = (ix, s, action) => { const p = store.prefs(s.ownerId); if (action in PREF_LABELS) { p[action] = !p[action]; store.savePrefs(s.ownerId, p); } return ix.update(renderPrefs(s)); };
H.preferences = (ix) => respond(ix, renderPrefs(newSession(ix.user.id, { kind: 'prefs' })));

// ============================================================================ INTERACTION ROUTER
async function replyError(ix, text) {
  const payload = { embeds: [errEmbed(text)], ...ephemeral };
  try { if (ix.deferred || ix.replied) await ix.followUp(payload); else await ix.reply(payload); } catch { /* interaction expired */ }
}
async function handleError(ix, e, where) {
  if (e instanceof UserError) return replyError(ix, e.message);
  if (e instanceof DiscordAPIError) { if (e.status >= 500 || ![403, 404, 400, 50013].includes(e.status)) log.error('interaction', `${where}: Discord API error`, e); return replyError(ix, describeApiError(e)); }
  log.error('interaction', `${where} failed`, e);
  return replyError(ix, 'Something went wrong. The error has been logged.');
}
async function onInteraction(ix) {
  if (ix.isAutocomplete()) {
    const f2 = ix.options.getFocused(true);
    const key = [ix.commandName, ix.options.getSubcommand(false)].filter(Boolean).join(' ');
    try { await ix.respond(((await AC[`${key}:${f2.name}`]?.(ix, String(f2.value ?? ''))) || []).slice(0, 25)); } catch (e) { log.debug('autocomplete', e.message); }
    return;
  }
  if (ix.isChatInputCommand()) {
    const key = [ix.commandName, ix.options.getSubcommandGroup(false), ix.options.getSubcommand(false)].filter(Boolean).join(' ');
    const fn = H[key];
    if (!fn) return replyError(ix, 'That command is not available.');
    if (!ix.inGuild() && COMMANDS.find((c) => c.name === ix.commandName)?.contexts?.length === 1) return replyError(ix, 'This command only works inside a server.');
    try { await fn(ix); } catch (e) { await handleError(ix, e, `/${key}`); }
    return;
  }
  if (ix.isMessageComponent() || ix.isModalSubmit()) {
    const id = ix.customId;
    try {
      if (id.startsWith('s:')) {
        const [, sessionId, ...rest] = id.split(':');
        const s = sessions.get(sessionId);
        if (!s) return replyError(ix, 'This panel has expired. Run the command again.');
        if (s.ownerId !== ix.user.id) return replyError(ix, 'This panel belongs to someone else.');
        return await SH[s.kind](ix, s, rest.join(':'));
      }
      for (const [re, fn] of PH) { const m = re.exec(id); if (m) return await fn(ix, m); }
    } catch (e) { await handleError(ix, e, `component ${id}`); }
  }
}

// ============================================================================ AUTOMOD ENGINE
const URL_RE = /https?:\/\/([^\s/<>]+)/gi;
const INVITE_RE = /(discord\.gg|discord(?:app)?\.com\/invite|dsc\.gg)\/[\w-]+/i;
const msgTimes = new Map(); const joinTimes = new Map();
function automodCheck(msg, a2) {
  const content = msg.content || ''; const lower = content.toLowerCase();
  if (a2.antispam.enabled) {
    const key = `${msg.guildId}:${msg.author.id}`; const t2 = Date.now();
    const list = (msgTimes.get(key) || []).filter((x) => t2 - x <= a2.antispam.per_seconds * 1000); list.push(t2); msgTimes.set(key, list);
    if (list.length > a2.antispam.max_messages) { msgTimes.delete(key); return ['antispam', `${list.length} messages in ${a2.antispam.per_seconds}s`]; }
  }
  if (a2.antiinvite.enabled && INVITE_RE.test(content)) return ['antiinvite', 'Discord invite link'];
  if (a2.antilink.enabled) for (const m of content.matchAll(URL_RE)) {
    const host = m[1].toLowerCase().split(':')[0].replace(/^www\./, '');
    if (!a2.antilink.allow_domains.some((d) => host === d || host.endsWith(`.${d}`))) return ['antilink', `Link to ${host}`];
  }
  if (a2.badwords.enabled) for (const w of a2.badwords.words) if (new RegExp(`(?<![\\p{L}\\p{N}_])${w.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}(?![\\p{L}\\p{N}_])`, 'u').test(lower)) return ['badwords', 'Blocked word'];
  if (a2.mentions.enabled) { const n2 = msg.mentions.users.size + msg.mentions.roles.size + (msg.mentions.everyone ? 5 : 0); if (n2 > a2.mentions.max_mentions) return ['mentions', `${n2} mentions`]; }
  if (a2.caps.enabled) { const letters = [...content].filter((c) => /\p{L}/u.test(c)); if (letters.length >= a2.caps.min_length) { const pct = (letters.filter((c) => c !== c.toLowerCase()).length / letters.length) * 100; if (pct > a2.caps.max_percent) return ['caps', `${Math.round(pct)}% capitals`]; } }
  return null;
}
async function automodPunish(msg, a2, rule, detail) {
  const action = a2[rule].action || 'delete'; const m = msg.member; const g = msg.guild; const me = g.members.me;
  await msg.delete().catch(() => {});
  const why = `Auto-mod: ${rule} (${detail})`;
  try {
    if (action === 'warn') store.insert('INSERT INTO warnings (guild_id, user_id, moderator_id, reason, created_at) VALUES (?, ?, ?, ?, ?)', g.id, m.id, me.id, why, now());
    else if (action === 'timeout' && me.permissions.has(PERM.ModerateMembers) && m.roles.highest.comparePositionTo(me.roles.highest) < 0) await m.timeout((a2[rule].timeout_minutes || 5) * 60000, why);
    else if (action === 'kick' && me.permissions.has(PERM.KickMembers) && m.roles.highest.comparePositionTo(me.roles.highest) < 0) await m.kick(why);
  } catch (e) { log.warn('automod', `action failed: ${e.message}`); }
  await recordCase(g, 'automod', m.id, me, why, { extra: `Action: ${action} · #${msg.channel.name}` });
  msg.channel.send({ embeds: [warnEmbed(`${m}, your message was removed (${rule.replace('anti', 'anti-')}).`)], allowedMentions: { users: [m.id] } })
    .then((n2) => setTimeout(() => n2.delete().catch(() => {}), 6000)).catch(() => {});
  const ch = a2.log_channel_id ? g.channels.cache.get(a2.log_channel_id) : null;
  if (ch?.isTextBased()) {
    const e = panel('Auto-mod action', `${m} in ${msg.channel}`, T.WARNING); field(e, 'Rule', rule); field(e, 'Action', action); field(e, 'Detail', detail);
    if (msg.content) field(e, 'Message', msg.content, false);
    await ch.send({ embeds: [foot(e)] }).catch(() => {});
  }
}
async function onMessage(msg) {
  if (!msg.inGuild() || msg.author.bot || !msg.member) return;
  const cfg = store.config(msg.guildId); const a2 = cfg.automod;
  if (a2.enabled && !msg.member.permissions.has(PERM.ManageMessages) && !a2.exempt_channels.includes(msg.channelId) && !a2.exempt_channels.includes(msg.channel.parentId)
    && !msg.member.roles.cache.some((r) => a2.exempt_roles.includes(r.id))) {
    const v2 = automodCheck(msg, a2);
    if (v2) { await automodPunish(msg, a2, ...v2); return; }
  }
  if (await runCustomCommand(msg)) return;
  await awardXp(msg);
}

// ============================================================================ MEMBER EVENTS
async function giveRoles(member, ids) {
  const roles = ids.map((id) => member.guild.roles.cache.get(id)).filter((r) => r && !botCanManageRole(member.guild, r));
  if (roles.length) await member.roles.add(roles, 'Forge auto-role').catch((e) => log.warn('welcome', `auto-role failed: ${e.message}`));
}
async function kickForRaid(member, why) {
  if (!member.guild.members.me.permissions.has(PERM.KickMembers)) return;
  await member.send({ embeds: [panel(`You were removed from ${member.guild.name}`, `${why}. You can try again later.`, T.WARNING)] }).catch(() => {});
  try { await member.kick(why); await recordCase(member.guild, 'antiraid', member.id, member.guild.members.me, why); } catch { /* ignore */ }
}
async function onMemberJoin(member) {
  const g = member.guild; const cfg = store.config(g.id);
  // anti-raid first
  const r = cfg.antiraid;
  if (r.enabled && !member.user.bot) {
    const t2 = now(); const list = (joinTimes.get(g.id) || []).filter((x) => t2 - x <= r.per_seconds); list.push(t2); joinTimes.set(g.id, list);
    if (r.min_account_age_days && (Date.now() - member.user.createdTimestamp) / 86400000 < r.min_account_age_days) return kickForRaid(member, `Account younger than ${r.min_account_age_days} days (anti-raid)`);
    const active = r.active_until > t2;
    if (active && r.action === 'kick') return kickForRaid(member, 'Joined during raid protection');
    if (list.length >= r.joins && !active) {
      if (r.action === 'lockdown') await startLockdown(g, 30 * 60, `${list.length} joins in ${r.per_seconds}s`);
      else {
        r.active_until = t2 + 600; store.saveConfig(g.id, cfg);
        await raidAlert(g, cfg, panel('🚨  Possible raid', `${list.length} joins in ${r.per_seconds}s.${r.action === 'kick' ? ' New joins will be kicked for 10 minutes.' : ''}`, T.ERROR));
        if (r.action === 'kick') return kickForRaid(member, 'Joined during raid protection');
      }
    }
  }
  const ids = cfg.autoroles[member.user.bot ? 'bots' : 'humans'];
  if (ids.length && !member.pending) await giveRoles(member, ids);
  const w = cfg.welcome;
  if (w.enabled && w.channel_id) {
    const ch = g.channels.cache.get(w.channel_id);
    if (ch?.isTextBased()) await ch.send(await buildWelcome(member, cfg)).catch((e) => log.warn('welcome', e.message));
    if (w.dm) { const out = await buildWelcome(member, cfg); delete out.content; await member.send(out).catch(() => {}); }
  }
  const lc = logChannel(g, 'member_join');
  if (lc) {
    const days = (Date.now() - member.user.createdTimestamp) / 86400000;
    const e = panel('Member joined', `${member} · \`${member.user.username}\``, T.SUCCESS).setThumbnail(member.displayAvatarURL()).setFooter({ text: `ID ${member.id}` });
    field(e, 'Account age', `${ts(member.user.createdTimestamp / 1000)}${days < 7 ? ' ⚠ new account' : ''}`); field(e, 'Members', `\`${g.memberCount}\``);
    await lc.send({ embeds: [e] }).catch(() => {});
  }
}
async function onMemberLeave(member) {
  const g = member.guild; const cfg = store.config(g.id);
  const gb = cfg.goodbye;
  if (gb.enabled && gb.channel_id) { const ch = g.channels.cache.get(gb.channel_id); if (ch?.isTextBased()) await ch.send(await buildWelcome(member, cfg, true)).catch(() => {}); }
  let kick = null;
  if (g.members.me.permissions.has(PERM.ViewAuditLog)) {
    try {
      const logs = await g.fetchAuditLogs({ type: AuditLogEvent.MemberKick, limit: 5 });
      kick = logs.entries.find((en) => en.targetId === member.id && Date.now() - en.createdTimestamp < 15000) || null;
    } catch { /* ignore */ }
  }
  if (kick) { const lc = logChannel(g, 'kicks'); if (lc) { const e = panel('Member kicked', `<@${member.id}> · \`${member.user?.username}\``, T.WARNING); field(e, 'By', kick.executor ? `${kick.executor}` : 'Unknown'); field(e, 'Reason', kick.reason || '—'); await lc.send({ embeds: [e] }).catch(() => {}); } return; }
  const lc = logChannel(g, 'member_leave');
  if (lc) {
    const e = panel('Member left', `<@${member.id}> · \`${member.user?.username}\``, T.CHARCOAL).setFooter({ text: `ID ${member.id}` });
    if (member.joinedTimestamp) field(e, 'Joined', ts(member.joinedTimestamp / 1000));
    const roles = member.roles?.cache?.filter((x) => x.id !== g.id).map((x) => `${x}`) || [];
    if (roles.length) field(e, 'Roles', roles.join(' '), false);
    await lc.send({ embeds: [e] }).catch(() => {});
  }
}
async function onMemberUpdate(before, after) {
  if (before.pending && !after.pending) { const ids = store.config(after.guild.id).autoroles.humans; if (ids.length) await giveRoles(after, ids); }
  const lc = logChannel(after.guild, 'member_roles'); if (!lc || before.partial) return;
  const added = after.roles.cache.filter((r) => !before.roles.cache.has(r.id)); const removed = before.roles.cache.filter((r) => !after.roles.cache.has(r.id));
  if (added.size || removed.size) { const e = panel('Member roles updated', `${after}`); if (added.size) field(e, 'Added', added.map((r) => `${r}`).join(' ')); if (removed.size) field(e, 'Removed', removed.map((r) => `${r}`).join(' ')); await lc.send({ embeds: [foot(e)] }).catch(() => {}); }
  if (before.nickname !== after.nickname) { const e = panel('Nickname changed', `${after}`); field(e, 'Before', before.nickname || '*none*'); field(e, 'After', after.nickname || '*none*'); await lc.send({ embeds: [foot(e)] }).catch(() => {}); }
}

// ============================================================================ LOG EVENTS
const sendLog = async (guild, event, embed) => { if (!guild) return; const ch = logChannel(guild, event); if (ch) await ch.send({ embeds: [foot(embed)] }).catch(() => {}); };
function registerLogEvents(client) {
  client.on(Events.MessageUpdate, async (b, a3) => {
    if (!a3.inGuild?.() || a3.author?.bot || b.partial || b.content === a3.content) return;
    const e = panel('Message edited', `${a3.author} in ${a3.channel} · [jump](${a3.url})`); field(e, 'Before', b.content || '*empty*', false); field(e, 'After', a3.content || '*empty*', false);
    await sendLog(a3.guild, 'message_edit', e);
  });
  client.on(Events.MessageDelete, async (m) => {
    if (!m.guildId || m.author?.bot) return;
    const e = panel('Message deleted', m.author ? `${m.author} in <#${m.channelId}>` : `In <#${m.channelId}>`, T.ERROR);
    field(e, 'Content', m.partial ? '*Not cached (sent before I started).*' : m.content || '*no text*', false);
    if (m.attachments?.size) field(e, 'Attachments', m.attachments.map((x) => x.name).join('\n'), false);
    await sendLog(m.guild, 'message_delete', e);
  });
  client.on(Events.MessageBulkDelete, async (msgs, ch) => sendLog(ch.guild, 'message_delete', panel('Bulk delete', `**${msgs.size}** messages deleted in ${ch}`, T.ERROR)));
  client.on(Events.GuildRoleCreate, (r) => sendLog(r.guild, 'role_changes', panel('Role created', `${r} · \`${r.name}\``, T.SUCCESS)));
  client.on(Events.GuildRoleDelete, (r) => sendLog(r.guild, 'role_changes', panel('Role deleted', `\`${r.name}\``, T.ERROR)));
  client.on(Events.GuildRoleUpdate, (b, a3) => {
    const c = [];
    if (b.name !== a3.name) c.push(`Name: \`${b.name}\` → \`${a3.name}\``);
    if (roleColor(b) !== roleColor(a3)) c.push(`Colour: \`#${roleColor(b).toString(16)}\` → \`#${roleColor(a3).toString(16)}\``);
    if (b.permissions.bitfield !== a3.permissions.bitfield) {
      const gained = a3.permissions.toArray().filter((p) => !b.permissions.has(p)); const lost = b.permissions.toArray().filter((p) => !a3.permissions.has(p));
      if (gained.length) c.push(`Gained: ${gained.map((p) => `\`${p}\``).join(', ')}`); if (lost.length) c.push(`Lost: ${lost.map((p) => `\`${p}\``).join(', ')}`);
    }
    if (b.hoist !== a3.hoist) c.push(`Hoisted: \`${a3.hoist}\``);
    if (c.length) return sendLog(a3.guild, 'role_changes', panel('Role updated', `${a3}\n${c.join('\n')}`));
  });
  client.on(Events.ChannelCreate, (ch) => ch.guild && sendLog(ch.guild, 'channel_changes', panel('Channel created', `${ch} · \`${ch.name}\``, T.SUCCESS)));
  client.on(Events.ChannelDelete, (ch) => {
    if (!ch.guild) return;
    store.run("UPDATE tickets SET status = 'deleted' WHERE channel_id = ? AND status != 'deleted'", ch.id);
    return sendLog(ch.guild, 'channel_changes', panel('Channel deleted', `\`${ch.name}\``, T.ERROR));
  });
  client.on(Events.ChannelUpdate, (b, a3) => {
    if (!a3.guild) return; const c = [];
    if (b.name !== a3.name) c.push(`Name: \`${b.name}\` → \`${a3.name}\``);
    if (b.topic !== a3.topic) c.push('Topic changed');
    if (b.rateLimitPerUser !== a3.rateLimitPerUser) c.push(`Slowmode: \`${a3.rateLimitPerUser || 0}s\``);
    if (b.parentId !== a3.parentId) c.push('Moved to another category');
    if (!b.permissionOverwrites.cache.equals(a3.permissionOverwrites.cache)) c.push('Permissions changed');
    if (c.length) return sendLog(a3.guild, 'channel_changes', panel('Channel updated', `${a3}\n${c.join('\n')}`));
  });
  client.on(Events.GuildBanAdd, (ban) => sendLog(ban.guild, 'bans', panel('Member banned', `${ban.user} · \`${ban.user.username}\``, T.ERROR)));
  client.on(Events.GuildBanRemove, (ban) => sendLog(ban.guild, 'bans', panel('Member unbanned', `${ban.user} · \`${ban.user.username}\``, T.SUCCESS)));
  client.on(Events.GuildUpdate, (b, a3) => {
    const c = [];
    for (const [k, l] of [['name', 'Name'], ['verificationLevel', 'Verification'], ['explicitContentFilter', 'Content filter'], ['defaultMessageNotifications', 'Notifications'],
      ['afkChannelId', 'AFK channel'], ['systemChannelId', 'System channel'], ['description', 'Description']]) if (b[k] !== a3[k]) c.push(`${l}: \`${b[k]}\` → \`${a3[k]}\``);
    if (b.icon !== a3.icon) c.push('Icon changed');
    if (c.length) return sendLog(a3, 'server_changes', panel('Server updated', c.join('\n')));
  });
}

// ============================================================================ SCHEDULER
async function runReminders(client) {
  for (const r of store.all('SELECT * FROM reminders WHERE due_at <= ? ORDER BY due_at LIMIT 50', now())) {
    store.run('DELETE FROM reminders WHERE id = ?', r.id);
    const e = foot(field(panel('⏰  Reminder', r.message), 'Set', ts(r.created_at)));
    let sent = false;
    if (r.channel_id) { const ch = client.channels.cache.get(r.channel_id); if (ch?.isTextBased()) sent = !!(await ch.send({ content: `<@${r.user_id}>`, embeds: [e], allowedMentions: { users: [r.user_id] } }).catch(() => null)); }
    if (!sent) { const u = await client.users.fetch(r.user_id).catch(() => null); await u?.send({ embeds: [e] }).catch(() => log.info('scheduler', `couldn't deliver reminder ${r.id}`)); }
  }
}
async function runSchedules(client) {
  const t2 = now();
  for (const r of store.all('SELECT * FROM schedules WHERE enabled = 1 AND next_run <= ? LIMIT 25', t2)) {
    if (r.interval_seconds) { let next = r.next_run; while (next <= t2) next += r.interval_seconds; store.run('UPDATE schedules SET next_run = ? WHERE id = ?', next, r.id); }
    else store.run('UPDATE schedules SET enabled = 0 WHERE id = ?', r.id);
    const ch = client.channels.cache.get(r.channel_id); if (!ch?.isTextBased()) continue;
    await ch.send(r.as_embed ? { embeds: [foot(panel(null, r.content))] } : { content: r.content, allowedMentions: { parse: [] } }).catch((e) => log.warn('scheduler', `schedule ${r.id}: ${e.message}`));
  }
}
async function runPolls(client) { for (const r of store.all('SELECT id FROM polls WHERE closed = 0 AND ends_at IS NOT NULL AND ends_at <= ?', now())) await closePoll(client, r.id); }
async function runSlow(client) {
  for (const g of client.guilds.cache.values()) {
    const cfg = store.config(g.id);
    if (cfg.antiraid.active_until && cfg.antiraid.active_until <= now()) {
      if (cfg.antiraid.prev) await endLockdown(g, 'Lockdown expired'); else { cfg.antiraid.active_until = 0; store.saveConfig(g.id, cfg); }
    }
    const b = cfg.backups;
    if (b.auto_enabled && now() - b.last_run >= b.interval_hours * 3600) {
      try {
        createBackup(g, client.user.id, `Auto ${new Date().toISOString().slice(0, 16).replace('T', ' ')} UTC`, true);
        const c2 = store.config(g.id); c2.backups.last_run = now(); store.saveConfig(g.id, c2);
        for (const old of store.all('SELECT id FROM backups WHERE guild_id = ? AND automatic = 1 ORDER BY id DESC', g.id).slice(b.keep)) store.run('DELETE FROM backups WHERE id = ?', old.id);
        log.info('scheduler', `auto-backup saved for ${g.id}`);
      } catch (e) { log.error('scheduler', `auto-backup failed for ${g.id}`, e); }
    }
  }
  if (CONFIG.dbBackupHours > 0 && Date.now() - (runSlow.lastDb || 0) >= CONFIG.dbBackupHours * 3600000) {
    try { const p = store.backupFile(path.join(CONFIG.dataDir, 'db_backups'), CONFIG.dbBackupKeep); runSlow.lastDb = Date.now(); if (p) log.info('scheduler', `database backup written to ${p}`); } catch (e) { log.error('scheduler', 'database backup failed', e); }
  }
}
function startScheduler(client) {
  const safe = (fn) => async () => { try { await fn(client); } catch (e) { log.error('scheduler', `${fn.name} crashed`, e); } };
  const fast = setInterval(async () => { await safe(runReminders)(); await safe(runSchedules)(); await safe(runPolls)(); }, 20000);
  const slow = setInterval(safe(runSlow), 5 * 60000);
  setTimeout(safe(runSlow), 30000);
  return () => { clearInterval(fast); clearInterval(slow); };
}

// ============================================================================ STARTUP
function createClient() {
  const client = new Client({
    intents: [GatewayIntentBits.Guilds, GatewayIntentBits.GuildMembers, GatewayIntentBits.GuildMessages, GatewayIntentBits.MessageContent,
      GatewayIntentBits.GuildModeration, GatewayIntentBits.GuildExpressions, GatewayIntentBits.GuildMessageReactions],
    partials: [Partials.Message, Partials.Reaction, Partials.User, Partials.GuildMember, Partials.Channel],
    allowedMentions: { parse: ['users'], repliedUser: false },
    rest: { timeout: 30000, retries: 3 },
  });
  client.on(Events.InteractionCreate, onInteraction);
  client.on(Events.MessageCreate, (m) => onMessage(m).catch((e) => log.error('message', 'handler failed', e)));
  client.on(Events.GuildMemberAdd, (m) => onMemberJoin(m).catch((e) => log.error('members', 'join handler failed', e)));
  client.on(Events.GuildMemberRemove, (m) => onMemberLeave(m).catch((e) => log.error('members', 'leave handler failed', e)));
  client.on(Events.GuildMemberUpdate, (b, a3) => onMemberUpdate(b, a3).catch((e) => log.error('members', 'update handler failed', e)));
  client.on(Events.MessageReactionAdd, async (r, u) => { try { if (r.partial) await r.fetch(); await onReaction(r, u, true); } catch (e) { log.warn('roles', e.message); } });
  client.on(Events.MessageReactionRemove, async (r, u) => { try { if (r.partial) await r.fetch(); await onReaction(r, u, false); } catch (e) { log.warn('roles', e.message); } });
  client.rest.on('rateLimited', (info2) => log.warn('ratelimit', `rate limited on ${info2.route} for ${info2.retryAfter}ms`));
  registerLogEvents(client);
  return client;
}
function init(dbFile) {
  store = new Store(dbFile ?? path.join(CONFIG.dataDir, 'forge.db'));
  templates = new TemplateManager(store);
  return store;
}
async function registerCommands(client) {
  const rest = new REST({ version: '10' }).setToken(CONFIG.token);
  if (CONFIG.devGuildIds.length) {
    for (const gid of CONFIG.devGuildIds) { await rest.put(Routes.applicationGuildCommands(client.user.id, gid), { body: COMMANDS }); log.info('startup', `synced ${COMMANDS.length} commands to dev guild ${gid}`); }
  } else { await rest.put(Routes.applicationCommands(client.user.id), { body: COMMANDS }); log.info('startup', `synced ${COMMANDS.length} global commands`); }
}
async function start() {
  if (!CONFIG.token) { log.error('startup', 'DISCORD_TOKEN is not set. Add it to your environment (fly secrets set DISCORD_TOKEN=...).'); process.exit(1); }
  init();
  const client = createClient();
  jobs = new JobManager(client, store);
  const interrupted = jobs.markInterrupted();
  if (interrupted) log.warn('startup', `${interrupted} build job(s) were interrupted by a restart; resume them with /clone resume`);
  // Health endpoint for Fly.io / uptime monitors
  const server = http.createServer((req, res) => {
    const ready = client.isReady();
    res.writeHead(200, { 'content-type': 'application/json' }); // the process is alive; "discord" shows gateway state
    res.end(JSON.stringify({ status: 'ok', discord: ready ? 'connected' : 'connecting', guilds: client.guilds.cache.size }));
  }).listen(CONFIG.port, '0.0.0.0', () => log.info('startup', `health check listening on :${CONFIG.port}`));
  client.once(Events.ClientReady, async (c) => {
    log.info('startup', `ready as ${c.user.tag} in ${c.guilds.cache.size} servers`);
    if (CONFIG.syncCommands) await registerCommands(c).catch((e) => log.error('startup', 'command sync failed', e));
    for (const g of c.guilds.cache.values()) g.members.fetch().catch(() => {});
    startScheduler(c);
  });
  const shutdown = async (sig) => {
    log.info('startup', `${sig} received, shutting down`);
    for (const j of jobs.active.values()) j.cancel.set = true;
    server.close(); await client.destroy(); store.close(); process.exit(0);
  };
  process.on('SIGINT', () => shutdown('SIGINT')); process.on('SIGTERM', () => shutdown('SIGTERM'));
  process.on('unhandledRejection', (e) => log.error('process', 'unhandled rejection', e));
  try { await client.login(CONFIG.token); } catch (e) {
    if (e?.code === 'TokenInvalid' || /token/i.test(e?.message || '')) log.error('startup', 'Discord rejected the bot token. Check DISCORD_TOKEN.');
    else if (/disallowed intents/i.test(e?.message || '')) log.error('startup', 'Enable the SERVER MEMBERS and MESSAGE CONTENT privileged intents in the Discord Developer Portal (Bot → Privileged Gateway Intents).');
    else log.error('startup', `Couldn't connect to Discord: ${e?.message || e}`);
    process.exit(1);
  }
}

if (require.main === module) start();
else module.exports = { // exported for automated tests
  CONFIG, Store, init, createClient, onInteraction, onMessage, onMemberJoin, onMemberLeave, onReaction, COMMANDS, H, AC, SH, PH, sessions,
  captureGuild, Applier, JobManager, normalizeBlueprint, compareBlueprints, counts, iterChannels, treeLines, TEMPLATES, templateToBlueprint, TemplateManager,
  fingerprint, duplicateOf, normalizeResult, mergeResults, buildFromLayout, unresolved, edit, extractJson, analyzeImage, welcomeCard, rankCard, restyle,
  parseDuration, parseColor, fmtDuration, fill, levelFromXp, runReminders, runSchedules, runSlow, closePoll, createBackup, UserError,
  start, setJobs: (j) => { jobs = j; }, getStore: () => store, getJobs: () => jobs,
};

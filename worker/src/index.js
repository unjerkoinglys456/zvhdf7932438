/**
 * Page watcher - Cloudflare Worker
 * --------------------------------
 *  - Every 5 minutes (cron) it checks every watched link and posts any
 *    added/removed lines to that link's Discord channel, pinging @everyone.
 *  - It also answers the bot's slash commands:
 *      /watch url [channel]   start watching a link (pastebin links are converted to /raw/ automatically)
 *      /unwatch url           stop watching a link
 *      /list                  show watched links and their channels
 *      /check                 check everything right now
 *
 * Bindings (wrangler.toml): DB (D1 database), DISCORD_APP_ID, DISCORD_PUBLIC_KEY
 * Secret:                   DISCORD_TOKEN (set with `wrangler secret put DISCORD_TOKEN`)
 */

import { diffLines, createTwoFilesPatch } from 'diff';

const API = 'https://discord.com/api/v10';
const USER_AGENT = 'Mozilla/5.0 (compatible; PageWatcherBot/1.0)';
const MAX_PAGES = 20;  // keeps each check within the Workers free plan limits

// Discord interaction / response types
const PING = 1, COMMAND = 2, AUTOCOMPLETE = 4;
const PONG = 1, MESSAGE = 4, DEFERRED = 5, AUTOCOMPLETE_RESULT = 8;
const EPHEMERAL = 64;

export default {
  async fetch(request, env, ctx) {
    if (request.method !== 'POST') return new Response('Page watcher is running.');

    const body = await request.text();
    if (!(await verifyDiscord(request, body, env.DISCORD_PUBLIC_KEY))) {
      return new Response('invalid request signature', { status: 401 });
    }

    const interaction = JSON.parse(body);
    if (interaction.type === PING) return json({ type: PONG });
    if (interaction.type === AUTOCOMPLETE) return json({ type: AUTOCOMPLETE_RESULT, data: { choices: await autocomplete(interaction, env) } });
    if (interaction.type === COMMAND) return handleCommand(interaction, env, ctx);
    return new Response('unsupported interaction', { status: 400 });
  },

  async scheduled(_event, env, ctx) {
    ctx.waitUntil(checkAll(env));
  },
};

// ------------------------------------------------------------- discord io ---

const json = (data) => new Response(JSON.stringify(data), { headers: { 'content-type': 'application/json' } });

const reply = (content, ephemeral = false) =>
  json({ type: MESSAGE, data: { content, flags: ephemeral ? EPHEMERAL : 0, allowed_mentions: { parse: [] } } });

const hexToBytes = (hex) => new Uint8Array(hex.match(/../g).map((h) => parseInt(h, 16)));

/** Discord signs every request; reject anything that isn't really from Discord. */
async function verifyDiscord(request, body, publicKey) {
  const signature = request.headers.get('X-Signature-Ed25519');
  const timestamp = request.headers.get('X-Signature-Timestamp');
  if (!signature || !timestamp) return false;
  try {
    const key = await crypto.subtle.importKey('raw', hexToBytes(publicKey), { name: 'Ed25519' }, false, ['verify']);
    return await crypto.subtle.verify('Ed25519', key, hexToBytes(signature), new TextEncoder().encode(timestamp + body));
  } catch {
    return false;
  }
}

/** Edit the "thinking..." reply of a deferred command. */
async function followup(interaction, env, content) {
  await fetch(`${API}/webhooks/${env.DISCORD_APP_ID}/${interaction.token}/messages/@original`, {
    method: 'PATCH',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ content: content.slice(0, 2000), allowed_mentions: { parse: [] } }),
  });
}

/** Post a message (optionally with a text file attached) to a channel as the bot. */
async function postMessage(env, channelId, payload, file) {
  const form = new FormData();
  if (file) {
    payload = { ...payload, attachments: [{ id: 0, filename: file.name }] };
    form.append('files[0]', new Blob([file.text], { type: 'text/plain' }), file.name);
  }
  form.append('payload_json', JSON.stringify(payload));

  const res = await fetch(`${API}/channels/${channelId}/messages`, {
    method: 'POST',
    headers: { Authorization: `Bot ${env.DISCORD_TOKEN}`, 'User-Agent': 'DiscordBot (page-watcher, 1.0)' },
    body: form,
  });
  if (res.status === 403 || res.status === 404) {
    throw new Error(`I can't post in <#${channelId}>. Make sure the bot can view that channel and send messages, embeds and files there.`);
  }
  if (!res.ok) throw new Error(`Discord API ${res.status}: ${await res.text()}`);
}

// -------------------------------------------------------------- commands ---

async function handleCommand(interaction, env, ctx) {
  const opts = Object.fromEntries((interaction.data.options ?? []).map((o) => [o.name, o.value]));

  switch (interaction.data.name) {
    case 'watch':
      // Fetching the link can take a few seconds, so answer "thinking..." now and finish in the background.
      ctx.waitUntil(watch(interaction, opts, env).catch((err) => followup(interaction, env, `❌ ${err.message}`)));
      return json({ type: DEFERRED });

    case 'unwatch': {
      let url;
      try { url = normalizeUrl(opts.url); } catch (err) { return reply(`❌ ${err.message}`, true); }
      const { meta } = await env.DB.prepare('DELETE FROM pages WHERE url = ?').bind(url).run();
      return meta.changes
        ? reply(`🛑 Stopped watching <${url}>`)
        : reply("That link isn't being watched. Use `/list` to see what is.", true);
    }

    case 'list': {
      const { results } = await env.DB.prepare('SELECT url, channel_id, last_checked, errors FROM pages ORDER BY added_at').all();
      if (!results.length) return reply('Not watching anything yet. Use `/watch` to add a link.');
      const lines = results.map((r) => `• <${r.url}> → <#${r.channel_id}>` +
        (r.last_checked ? ` · checked <t:${r.last_checked}:R>` : ' · not checked yet') +
        (r.errors ? ` · ⚠️ failing (${r.errors}x)` : ''));
      return reply(`**Watching ${results.length}/${MAX_PAGES} links** (checked every 5 minutes)\n${lines.join('\n')}`.slice(0, 2000));
    }

    case 'check':
      ctx.waitUntil(
        checkAll(env)
          .then(({ total, changed }) => followup(interaction, env, `✅ Checked ${total} link(s): ${changed} changed.`))
          .catch((err) => followup(interaction, env, `❌ ${err.message}`)),
      );
      return json({ type: DEFERRED });

    default:
      return reply('Unknown command.', true);
  }
}

async function watch(interaction, opts, env) {
  const url = normalizeUrl(opts.url);
  const channelId = opts.channel ?? interaction.channel_id;

  const existing = await env.DB.prepare('SELECT channel_id FROM pages WHERE url = ?').bind(url).first();
  if (!existing) {
    const count = await env.DB.prepare('SELECT COUNT(*) AS n FROM pages').first('n');
    if (count >= MAX_PAGES) throw new Error(`Already watching ${MAX_PAGES} links (the limit). Use \`/unwatch\` to remove one first.`);
  }

  let text;
  try {
    text = await fetchText(url);
  } catch (err) {
    throw new Error(`Couldn't read <${url}>: ${err.message}`);
  }
  const lineCount = text ? text.split('\n').length : 0;

  // Posting here first also proves the bot is allowed to use that channel.
  await postMessage(env, channelId, {
    content: `👀 Now watching <${url}>. Changes will be posted here. (${lineCount} lines captured)`,
    allowed_mentions: { parse: [] },
  });

  await env.DB.prepare(
    `INSERT INTO pages (url, channel_id, text, errors) VALUES (?, ?, ?, 0)
     ON CONFLICT(url) DO UPDATE SET channel_id = excluded.channel_id, text = excluded.text, errors = 0`,
  ).bind(url, channelId, text).run();

  const moved = existing && existing.channel_id !== channelId ? ` (moved from <#${existing.channel_id}>)` : '';
  await followup(interaction, env, `✅ Watching <${url}>. Alerts go to <#${channelId}>${moved}.`);
}

async function autocomplete(interaction, env) {
  const typed = String(interaction.data.options?.find((o) => o.focused)?.value ?? '').toLowerCase();
  const { results } = await env.DB.prepare('SELECT url FROM pages ORDER BY added_at').all();
  return results
    .filter((r) => r.url.toLowerCase().includes(typed))
    .slice(0, 25)
    .map((r) => ({ name: r.url.slice(0, 100), value: r.url }));
}

// ------------------------------------------------------------- page logic ---

/** Accepts any http(s) link; pastebin.com/ID and pastebin.com/raw/ID both become the raw text link. */
function normalizeUrl(input) {
  let url;
  try { url = new URL(String(input).trim()); } catch { throw new Error("That doesn't look like a link. Paste the full address, e.g. https://pastebin.com/abc123"); }
  if (!/^https?:$/.test(url.protocol)) throw new Error('Only http(s) links can be watched.');
  if (/^(www\.)?pastebin\.com$/i.test(url.hostname)) {
    const id = url.pathname.match(/^\/(?:raw\/)?([A-Za-z0-9]+)\/?$/)?.[1];
    if (id) return `https://pastebin.com/raw/${id}`;
  }
  return url.href;
}

async function fetchText(url) {
  const res = await fetch(url, { headers: { 'User-Agent': USER_AGENT }, signal: AbortSignal.timeout(20_000) });
  if (res.status === 404) throw new Error('not found (HTTP 404). Was it deleted or made private?');
  if (!res.ok) throw new Error(`HTTP ${res.status}`);
  let body = await res.text();
  if ((res.headers.get('content-type') ?? '').includes('html')) body = htmlToText(body);
  return body
    .replace(/\r/g, '')
    .split('\n')
    .map((line) => line.trimEnd())
    .filter((line) => line.trim())
    .join('\n');
}

/** Rough HTML-to-text for non-pastebin pages: one line per block element. */
function htmlToText(html) {
  return html
    .replace(/<(script|style|noscript|svg|head|iframe)\b[\s\S]*?<\/\1>/gi, '')
    .replace(/<(br|\/?(p|div|li|tr|td|th|h[1-6]|section|article|header|footer|pre|blockquote|table|ul|ol))\b[^>]*>/gi, '\n')
    .replace(/<[^>]+>/g, '')
    .replace(/&nbsp;/g, ' ').replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&quot;/g, '"').replace(/&#39;/g, "'").replace(/&amp;/g, '&')
    .split('\n')
    .map((line) => line.replace(/\s+/g, ' ').trim())
    .join('\n');
}

function diffText(oldText, newText) {
  const removed = [];
  const added = [];
  for (const part of diffLines(oldText + '\n', newText + '\n')) {
    const lines = part.value.split('\n').filter(Boolean);
    if (part.added) added.push(...lines);
    else if (part.removed) removed.push(...lines);
  }
  return { removed, added };
}

function codeBlock(lines, prefix) {
  const out = [];
  let total = 0;
  for (const line of lines) {
    const entry = `${prefix} ${line.slice(0, 200)}`;
    if (total + entry.length > 950) {
      out.push(`... and ${lines.length - out.length} more`);
      break;
    }
    out.push(entry);
    total += entry.length + 1;
  }
  return '```diff\n' + out.join('\n') + '\n```';
}

// ---------------------------------------------------------------- checker ---

async function checkAll(env) {
  const { results } = await env.DB.prepare('SELECT url, channel_id, text, errors FROM pages').all();
  let changed = 0;
  for (const page of results) {
    try {
      if (await checkOne(env, page)) changed++;
    } catch (err) {
      console.error(`[check failed] ${page.url}: ${err.message}`);
    }
  }
  return { total: results.length, changed };
}

/** Check one link. Returns true if it changed (and an alert was posted). */
async function checkOne(env, page) {
  let newText;
  try {
    newText = await fetchText(page.url);
  } catch (err) {
    const errors = page.errors + 1;
    await env.DB.prepare('UPDATE pages SET errors = ? WHERE url = ?').bind(errors, page.url).run();
    console.error(`[error] ${page.url}: ${err.message} (failure #${errors})`);
    if (errors === 3) {  // warn once after repeated failures
      await postMessage(env, page.channel_id, {
        content: `⚠️ @everyone Couldn't load <${page.url}> 3 times in a row: ${err.message}`,
        allowed_mentions: { parse: ['everyone'] },
      }).catch((e) => console.error(e.message));
    }
    return false;
  }

  await env.DB.prepare("UPDATE pages SET errors = 0, last_checked = CAST(strftime('%s','now') AS INTEGER) WHERE url = ?")
    .bind(page.url).run();
  if (newText === page.text) return false;

  // Save the new text only if nobody else (e.g. /check running at the same time) already did,
  // so one change is never announced twice.
  const { meta } = await env.DB.prepare('UPDATE pages SET text = ? WHERE url = ? AND text IS ?')
    .bind(newText, page.url, page.text).run();
  if (!meta.changes) return false;

  const { removed, added } = diffText(page.text ?? '', newText);
  const fields = [];
  if (added.length) fields.push({ name: `Added (${added.length} lines)`, value: codeBlock(added, '+') });
  if (removed.length) fields.push({ name: `Removed (${removed.length} lines)`, value: codeBlock(removed, '-') });

  try {
    await postMessage(env, page.channel_id, {
      content: "@everyone 🔔 A page you're watching changed",
      allowed_mentions: { parse: ['everyone'] },
      embeds: [{
        title: '🔔 Page changed',
        url: page.url,
        description: page.url,
        color: 0xf39c12,
        timestamp: new Date().toISOString(),
        fields,
      }],
    }, {
      name: 'changes.diff',
      text: createTwoFilesPatch('before', 'after', (page.text ?? '') + '\n', newText + '\n'),
    });
  } catch (err) {
    // Alert didn't go out: put the old text back so the next check tries again.
    await env.DB.prepare('UPDATE pages SET text = ? WHERE url = ? AND text IS ?').bind(page.text, page.url, newText).run();
    throw err;
  }
  return true;
}

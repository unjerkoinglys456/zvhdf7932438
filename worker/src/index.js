/**
 * Page watcher - Cloudflare Worker
 * --------------------------------
 *  - Each watched link is checked on its own interval (1-10 min, default 5) and any
 *    changes are posted to that link's Discord channel, pinging @everyone:
 *      - pastebins / pages: added and removed lines
 *      - shops (sites like genshin.vc that list products with a search API):
 *        new listings, sold listings, price/category changes and banner changes
 *  - It also answers the bot's slash commands:
 *      /watch url [channel] [interval]  start watching a link (pastebin links are converted to /raw/, shops are detected)
 *      /unwatch url           stop watching a link
 *      /interval url minutes  set how often a link is checked (1-10, e.g. 2.5)
 *      /list                  show watched links and their channels
 *      /check                 check everything right now
 *
 * Bindings (wrangler.toml): DB (D1 database), DISCORD_APP_ID, DISCORD_PUBLIC_KEY
 * Secret:                   DISCORD_TOKEN (set with `wrangler secret put DISCORD_TOKEN`)
 */

import { diffLines, createTwoFilesPatch } from 'diff';

const API = 'https://discord.com/api/v10';
const USER_AGENT = 'Mozilla/5.0 (compatible; PageWatcherBot/1.0)';
// The Workers free plan allows ~50 outgoing requests per check. A paste needs ~2
// (read it, post an alert); a shop needs ~8 (homepage + up to 6 search pages + alert).
const MAX_SLOTS = 20;
const SLOT_COST = { text: 1, shop: 4 };
const SHOP_MAX_PAGES = 15;   // 100 listings per page
const slotsUsed = (rows) => rows.reduce((sum, r) => sum + (SLOT_COST[r.kind] ?? 1), 0);

// Check intervals: 1-10 minutes in 30-second steps. Default 5 minutes.
const DEFAULT_INTERVAL_SEC = 300;
const intervalFromMinutes = (minutes) => Math.min(600, Math.max(60, Math.round(Number(minutes) * 2) * 30));
const formatInterval = (sec) => `${sec / 60} min`;
const nowSec = () => Math.floor(Date.now() / 1000);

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

  // Cron fires every minute. Each run checks whatever is due now and again 30 seconds
  // later, so intervals can be set in 30-second steps (1, 1.5, 2, 2.5 ... 10 minutes).
  async scheduled(event, env, ctx) {
    ctx.waitUntil((async () => {
      await checkDue(env);
      const wait = event.scheduledTime + 30_000 - Date.now();
      if (wait > 0) await new Promise((resolve) => setTimeout(resolve, wait));
      await checkDue(env);
    })());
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
      const { results } = await env.DB.prepare('SELECT url, kind, channel_id, interval_sec, last_checked, errors FROM pages ORDER BY added_at').all();
      if (!results.length) return reply('Not watching anything yet. Use `/watch` to add a link.');
      const lines = results.map((r) => `${r.kind === 'shop' ? '🛒' : '📄'} <${r.url}> → <#${r.channel_id}>` +
        ` · every ${formatInterval(r.interval_sec)}` +
        (r.last_checked ? ` · checked <t:${r.last_checked}:R>` : ' · not checked yet') +
        (r.errors ? ` · ⚠️ failing (${r.errors}x)` : ''));
      const header = `**Watching ${results.length} link(s)**, using ${slotsUsed(results)}/${MAX_SLOTS} slots ` +
        `(a shop uses ${SLOT_COST.shop}). Change timing with \`/interval\`.`;
      return reply(`${header}\n${lines.join('\n')}`.slice(0, 2000));
    }

    case 'interval': {
      const sec = intervalFromMinutes(opts.minutes);
      let url;
      try { url = normalizeUrl(opts.url); } catch (err) { return reply(`❌ ${err.message}`, true); }
      const { meta } = await env.DB.prepare('UPDATE pages SET interval_sec = ? WHERE url = ?').bind(sec, url).run();
      if (!meta.changes) return reply("That link isn't being watched. Pick one from the list that appears as you type.", true);
      const rounded = sec !== Number(opts.minutes) * 60 ? ` (rounded to the nearest 30 seconds; the range is 1-10 minutes)` : '';
      return reply(`⏱️ <${url}> is now checked every **${formatInterval(sec)}**${rounded}.`);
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
  let url = normalizeUrl(opts.url);
  const channelId = opts.channel ?? interaction.channel_id;
  const interval = opts.interval != null ? intervalFromMinutes(opts.interval) : null;  // null = keep current / default

  // Shops (product list + search API) get their own listing-by-listing tracking.
  let kind = 'text';
  let snapshot;
  let summary;
  try {
    const shop = await detectShop(url);
    if (shop) {
      kind = 'shop';
      url = shop.url;
      snapshot = shop.snapshot;
      summary = `${JSON.parse(snapshot).products.length} listings`;
    } else {
      snapshot = await fetchText(url);
      summary = `${snapshot ? snapshot.split('\n').length : 0} lines`;
    }
  } catch (err) {
    throw new Error(`Couldn't read <${url}>: ${err.message}`);
  }

  const { results: others } = await env.DB.prepare('SELECT url, kind, channel_id, interval_sec FROM pages').all();
  const existing = others.find((r) => r.url === url);
  const used = slotsUsed(others.filter((r) => r.url !== url));
  if (used + SLOT_COST[kind] > MAX_SLOTS) {
    throw new Error(`Not enough room: ${used}/${MAX_SLOTS} slots are used and this ${kind === 'shop' ? 'shop' : 'link'} needs ` +
      `${SLOT_COST[kind]}. Use \`/unwatch\` to remove something first.`);
  }

  // Posting here first also proves the bot is allowed to use that channel.
  const what = kind === 'shop' ? 'shop' : 'link';
  await postMessage(env, channelId, {
    content: `👀 Now watching the ${what} <${url}>. Changes will be posted here. (${summary} captured)`,
    allowed_mentions: { parse: [] },
  });

  await env.DB.prepare(
    `INSERT INTO pages (url, kind, channel_id, text, errors, interval_sec, last_checked) VALUES (?, ?, ?, ?, 0, COALESCE(?, ${DEFAULT_INTERVAL_SEC}), ?)
     ON CONFLICT(url) DO UPDATE SET kind = excluded.kind, channel_id = excluded.channel_id, text = excluded.text, errors = 0,
       last_checked = excluded.last_checked, interval_sec = COALESCE(?, pages.interval_sec)`,
  ).bind(url, kind, channelId, snapshot, interval, nowSec(), interval).run();

  const moved = existing && existing.channel_id !== channelId ? ` (moved from <#${existing.channel_id}>)` : '';
  const alias = kind === 'shop' && new URL(url).host !== new URL(normalizeUrl(opts.url)).host
    ? ` (<${normalizeUrl(opts.url)}> is the same shop, so it's watched under its main address)` : '';
  const kindNote = kind === 'shop'
    ? ' Detected a shop: you\'ll get alerts for new listings, sold listings, price changes and banner changes.' : '';
  const every = formatInterval(interval ?? existing?.interval_sec ?? DEFAULT_INTERVAL_SEC);
  await followup(interaction, env,
    `✅ Watching <${url}>${alias}, checked every **${every}**. Alerts go to <#${channelId}>${moved}.${kindNote}`);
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

// ------------------------------------------------------------------ shops ---

/** Pulls the page data a Next.js site embeds in <script id="__NEXT_DATA__">. */
function nextData(html) {
  const m = html.match(/<script id="__NEXT_DATA__"[^>]*>([\s\S]*?)<\/script>/);
  if (!m) return null;
  try { return JSON.parse(m[1]); } catch { return null; }
}

async function fetchShopHome(origin) {
  const res = await fetch(`${origin}/`, { headers: { 'User-Agent': USER_AGENT }, signal: AbortSignal.timeout(20_000) });
  if (!res.ok) throw new Error(`HTTP ${res.status}`);
  const props = nextData(await res.text())?.props?.pageProps;
  if (!Array.isArray(props?.products) || !Array.isArray(props?.productTypes)) return null;
  return props;
}

/**
 * Reads every listing of a shop and returns a compact snapshot as a JSON string:
 * {"banner": "...", "products": [[id, name, category, price], ...]} sorted by id,
 * so two snapshots of an unchanged shop are identical strings.
 */
async function fetchShop(origin) {
  const props = await fetchShopHome(origin);
  if (!props) throw new Error("the shop page no longer has its product list (the site may have changed)");

  const products = new Map();
  let cursor;
  for (let page = 0; ; page++) {
    if (page === SHOP_MAX_PAGES) throw new Error(`the shop has more than ${SHOP_MAX_PAGES * 100} listings, more than the bot can read`);
    const res = await fetch(`${origin}/api/search`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'User-Agent': USER_AGENT },
      body: JSON.stringify({ cursor, skip: cursor ? 1 : 0, query: '', types: [], sort: 'new' }),
      signal: AbortSignal.timeout(20_000),
    });
    if (!res.ok) throw new Error(`the shop's search returned HTTP ${res.status}`);
    const batch = await res.json();
    if (!Array.isArray(batch)) throw new Error("the shop's search returned something unexpected");
    for (const p of batch) products.set(p.id, [p.id, p.publicName ?? p.censoredName ?? '?', p.type ?? '', p.price]);
    if (batch.length < 100) break;  // last page
    cursor = batch[batch.length - 1].id;
  }
  if (products.size === 0) throw new Error('the shop returned no listings at all (probably a temporary glitch)');

  const sorted = [...products.values()].sort((a, b) => (a[0] < b[0] ? -1 : 1));
  return JSON.stringify({ banner: props.environment?.campaign ?? null, products: sorted });
}

/**
 * If the link is a shop, returns { url, snapshot } using the shop's main address
 * (so genshin.social and genshin.vc count as the same shop). Otherwise null.
 */
async function detectShop(url) {
  if (/(^|\.)pastebin\.com$/i.test(new URL(url).hostname)) return null;
  const origin = new URL(url).origin;
  let props;
  try { props = await fetchShopHome(origin); } catch { return null; }
  if (!props) return null;

  // Prefer the address the shop says is its main one, if it really serves the same shop.
  let main = origin;
  const base = props.environment?.baseUrl;
  if (base) {
    try {
      const candidate = `https://${new URL(base).host}`;
      if (candidate !== origin && await fetchShopHome(candidate)) main = candidate;
    } catch { /* keep the address we were given */ }
  }
  return { url: `${main}/`, snapshot: await fetchShop(main) };
}

const money = (v) => (typeof v === 'number' ? `$${v.toLocaleString('en-US')}` : String(v));
// Escapes only the characters that change formatting in plain Discord text.
const escapeMd = (s) => String(s).replace(/([\\*_~`|])/g, '\\$1');
// Names go in `code` style: Discord shows * and _ there as-is, with no escaping needed.
const code = (s) => '`' + String(s).replace(/`/g, 'ˋ') + '`';

/** Joins lines into one embed field value (max 1024 chars), ending with "... and N more" when cut. */
function fieldLines(lines) {
  const out = [];
  let total = 0;
  for (const line of lines) {
    if (total + line.length + 1 > 990) {
      out.push(`… and ${lines.length - out.length} more (see attached file)`);
      break;
    }
    out.push(line);
    total += line.length + 1;
  }
  return out.join('\n');
}

/** Compares two shop snapshots and builds the Discord alert, or returns null if nothing worth reporting changed. */
function shopAlert(url, oldJson, newJson) {
  const before = JSON.parse(oldJson);
  const after = JSON.parse(newJson);
  const origin = new URL(url).origin;
  const host = new URL(url).host;
  const oldById = new Map(before.products.map((p) => [p[0], p]));
  const newById = new Map(after.products.map((p) => [p[0], p]));
  const byPrice = (a, b) => (b[3] ?? 0) - (a[3] ?? 0);

  const added = after.products.filter((p) => !oldById.has(p[0])).sort(byPrice);
  const sold = before.products.filter((p) => !newById.has(p[0])).sort(byPrice);
  const changed = after.products
    .filter((p) => oldById.has(p[0]) && (oldById.get(p[0])[3] !== p[3] || oldById.get(p[0])[2] !== p[2]))
    .map((p) => ({ now: p, was: oldById.get(p[0]) }));
  const banner = before.banner !== after.banner ? after.banner : null;
  if (!added.length && !sold.length && !changed.length && !banner) return null;

  const view = (p) => `[view](${origin}/products/${p[0]})`;
  const priceChange = ({ now, was }) => {
    let s = code(now[1]);
    if (was[3] !== now[3]) {
      const pct = typeof was[3] === 'number' && was[3] > 0 ? Math.round(((now[3] - was[3]) / was[3]) * 100) : null;
      s += ` ${money(was[3])} → **${money(now[3])}**${pct !== null ? ` (${pct > 0 ? '+' : ''}${pct}%)` : ''}`;
    }
    if (was[2] !== now[2]) s += ` · ${escapeMd(was[2])} → **${escapeMd(now[2])}**`;
    return `${s} · ${view(now)}`;
  };

  const fields = [];
  if (banner) fields.push({ name: '📢 New announcement', value: escapeMd(banner).slice(0, 1000) });
  if (added.length) fields.push({ name: `🆕 New / restocked (${added.length})`, value: fieldLines(added.map((p) => `${code(p[1])} · ${money(p[3])} · ${escapeMd(p[2])} · ${view(p)}`)) });
  if (changed.length) fields.push({ name: `🏷️ Price / category changes (${changed.length})`, value: fieldLines(changed.map(priceChange)) });
  if (sold.length) fields.push({ name: `💸 Sold / removed (${sold.length})`, value: fieldLines(sold.map((p) => `${code(p[1])} · ${money(p[3])} · ${escapeMd(p[2])}`)) });

  const counts = [
    added.length && `${added.length} new`,
    sold.length && `${sold.length} sold`,
    changed.length && `${changed.length} price change${changed.length > 1 ? 's' : ''}`,
    banner && 'new announcement',
  ].filter(Boolean).join(' · ');

  const plain = (p) => `${p[1]}  ${money(p[3])}  ${p[2]}  ${origin}/products/${p[0]}`;
  const file = [
    `${host} changes, ${new Date().toISOString()}`,
    banner && `\nNEW ANNOUNCEMENT\n${banner}`,
    added.length && `\nNEW / RESTOCKED (${added.length})\n${added.map(plain).join('\n')}`,
    changed.length && `\nPRICE / CATEGORY CHANGES (${changed.length})\n${changed.map(({ now, was }) =>
      `${now[1]}  ${money(was[3])} -> ${money(now[3])}  ${was[2]} -> ${now[2]}  ${origin}/products/${now[0]}`).join('\n')}`,
    sold.length && `\nSOLD / REMOVED (${sold.length})\n${sold.map((p) => `${p[1]}  ${money(p[3])}  ${p[2]}`).join('\n')}`,
  ].filter(Boolean).join('\n');

  return {
    payload: {
      content: `@everyone 🛒 **${host}**: ${counts}`,
      allowed_mentions: { parse: ['everyone'] },
      embeds: [{ title: `🛒 Shop update: ${host}`, url, color: 0x57b759, timestamp: new Date().toISOString(), fields }],
    },
    file: { name: 'shop-changes.txt', text: file },
  };
}

function textAlert(url, oldText, newText) {
  const { removed, added } = diffText(oldText, newText);
  const fields = [];
  if (added.length) fields.push({ name: `Added (${added.length} lines)`, value: codeBlock(added, '+') });
  if (removed.length) fields.push({ name: `Removed (${removed.length} lines)`, value: codeBlock(removed, '-') });
  return {
    payload: {
      content: "@everyone 🔔 A page you're watching changed",
      allowed_mentions: { parse: ['everyone'] },
      embeds: [{ title: '🔔 Page changed', url, description: url, color: 0xf39c12, timestamp: new Date().toISOString(), fields }],
    },
    file: { name: 'changes.diff', text: createTwoFilesPatch('before', 'after', oldText + '\n', newText + '\n') },
  };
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

/** Checks every link whose interval has passed (5 s of slack absorbs timing jitter). */
async function checkDue(env) {
  const now = nowSec();
  const { results } = await env.DB.prepare(
    'SELECT url, kind, channel_id, text, errors FROM pages WHERE last_checked IS NULL OR last_checked + interval_sec - 5 <= ?',
  ).bind(now).all();
  return checkMany(env, results, now);
}

/** Checks everything right now (used by /check). */
async function checkAll(env) {
  const { results } = await env.DB.prepare('SELECT url, kind, channel_id, text, errors FROM pages').all();
  return checkMany(env, results, nowSec());
}

async function checkMany(env, pages, now) {
  let changed = 0;
  for (const page of pages) {
    try {
      if (await checkOne(env, page, now)) changed++;
    } catch (err) {
      console.error(`[check failed] ${page.url}: ${err.message}`);
    }
  }
  return { total: pages.length, changed };
}

/** Check one link. Returns true if it changed (and an alert was posted). */
async function checkOne(env, page, now) {
  let newText;
  try {
    newText = page.kind === 'shop' ? await fetchShop(new URL(page.url).origin) : await fetchText(page.url);
  } catch (err) {
    const errors = page.errors + 1;
    // Failed checks also count as "checked", so a broken site is retried on its normal interval, not every 30 s.
    await env.DB.prepare('UPDATE pages SET errors = ?, last_checked = ? WHERE url = ?').bind(errors, now, page.url).run();
    console.error(`[error] ${page.url}: ${err.message} (failure #${errors})`);
    if (errors === 3) {  // warn once after repeated failures
      await postMessage(env, page.channel_id, {
        content: `⚠️ @everyone Couldn't load <${page.url}> 3 times in a row: ${err.message}`,
        allowed_mentions: { parse: ['everyone'] },
      }).catch((e) => console.error(e.message));
    }
    return false;
  }

  await env.DB.prepare('UPDATE pages SET errors = 0, last_checked = ? WHERE url = ?').bind(now, page.url).run();
  if (newText === page.text) return false;

  // Save the new text only if nobody else (e.g. /check running at the same time) already did,
  // so one change is never announced twice.
  const { meta } = await env.DB.prepare('UPDATE pages SET text = ? WHERE url = ? AND text IS ?')
    .bind(newText, page.url, page.text).run();
  if (!meta.changes) return false;
  if (page.text == null) return false;  // nothing to compare against yet

  const alert = page.kind === 'shop' ? shopAlert(page.url, page.text, newText) : textAlert(page.url, page.text, newText);
  if (!alert) return false;  // nothing we report on changed

  try {
    await postMessage(env, page.channel_id, alert.payload, alert.file);
  } catch (err) {
    // Alert didn't go out: put the old text back so the next check tries again.
    await env.DB.prepare('UPDATE pages SET text = ? WHERE url = ? AND text IS ?').bind(page.text, page.url, newText).run();
    throw err;
  }
  return true;
}

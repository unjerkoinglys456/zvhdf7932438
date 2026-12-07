/**
 * Page watcher - runs once, checks every page in pages.json, and posts
 * changes to Discord. GitHub Actions runs it on a schedule (see
 * .github/workflows/watch.yml), so no computer has to stay on.
 *
 * Environment variables (set as GitHub repository secrets):
 *   DISCORD_TOKEN       - your bot token
 *   DISCORD_CHANNEL_ID  - channel to post alerts in
 *   DISCORD_USER_ID     - (optional) your user ID, to get pinged
 *
 * Without DISCORD_TOKEN it runs in test mode and prints alerts instead.
 */

import fs from 'node:fs';
import * as cheerio from 'cheerio';
import { diffLines, createTwoFilesPatch } from 'diff';

const { DISCORD_TOKEN, DISCORD_CHANNEL_ID, DISCORD_USER_ID } = process.env;
const PAGES_FILE = 'pages.json';
const STATE_FILE = 'state.json';
const USER_AGENT = 'Mozilla/5.0 (compatible; PageWatcherBot/1.0)';
const BLOCK_TAGS = 'br,p,div,li,tr,td,th,dt,dd,h1,h2,h3,h4,h5,h6,section,article,header,footer,pre,blockquote,table,ul,ol';

// ------------------------------------------------------------- page logic ---

/** Download a page and return its visible text, one line per block. */
async function fetchText(url, selector) {
  const res = await fetch(url, {
    headers: { 'User-Agent': USER_AGENT },
    signal: AbortSignal.timeout(30_000),
  });
  if (!res.ok) throw new Error(`HTTP ${res.status} ${res.statusText}`);
  const body = await res.text();

  // Plain text (e.g. a pastebin.com/raw/... link): compare it line by line as-is
  if (!(res.headers.get('content-type') ?? '').includes('html')) {
    return body.replace(/\r/g, '').split('\n').map((l) => l.trimEnd()).filter((l) => l.trim()).join('\n');
  }

  const $ = cheerio.load(body);

  $('script,style,noscript,svg,head,iframe').remove();
  $(BLOCK_TAGS).each((_, el) => { $(el).prepend('\n').append('\n'); });

  let text;
  if (selector) {
    const nodes = $(selector);
    if (nodes.length === 0) throw new Error(`CSS selector \`${selector}\` matched nothing on the page`);
    text = nodes.map((_, el) => $(el).text()).get().join('\n');
  } else {
    text = $('body').text() || $.root().text();
  }

  return text
    .split('\n')
    .map((line) => line.replace(/\s+/g, ' ').trim())
    .filter(Boolean)
    .join('\n');
}

/** Compare two texts: returns lists of removed and added lines. */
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

// ---------------------------------------------------------------- discord ---

async function postToDiscord({ content, embed, fileName, fileText }) {
  if (!DISCORD_TOKEN) {
    console.log('[test mode] would post:', JSON.stringify({ content, embed }, null, 2));
    return;
  }
  const payload = { content, embeds: embed ? [embed] : [], allowed_mentions: { users: DISCORD_USER_ID ? [DISCORD_USER_ID] : [] } };
  const form = new FormData();
  if (fileText) {
    payload.attachments = [{ id: 0, filename: fileName }];
    form.append('files[0]', new Blob([fileText], { type: 'text/plain' }), fileName);
  }
  form.append('payload_json', JSON.stringify(payload));

  const res = await fetch(`https://discord.com/api/v10/channels/${DISCORD_CHANNEL_ID}/messages`, {
    method: 'POST',
    headers: { Authorization: `Bot ${DISCORD_TOKEN}`, 'User-Agent': 'DiscordBot (page-watcher, 1.0)' },
    body: form,
  });
  if (!res.ok) throw new Error(`Discord API ${res.status}: ${await res.text()}`);
}

const ping = () => (DISCORD_USER_ID ? `<@${DISCORD_USER_ID}> ` : '');

// ------------------------------------------------------------------- main ---

// strips the invisible BOM that Windows Notepad sometimes adds
const readJson = (file) => JSON.parse(fs.readFileSync(file, 'utf8').replace(/^﻿/, ''));
const pages = readJson(PAGES_FILE);
const state = fs.existsSync(STATE_FILE) ? readJson(STATE_FILE) : {};
state.pages ??= {};
let discordFailed = false;

for (const { url, selector } of pages) {
  const key = selector ? `${url} | ${selector}` : url;
  const saved = (state.pages[key] ??= { errors: 0 });

  let newText;
  try {
    newText = await fetchText(url, selector);
  } catch (err) {
    saved.errors = (saved.errors ?? 0) + 1;
    console.error(`[error] ${key}: ${err.message} (failure #${saved.errors})`);
    if (saved.errors === 3) {  // warn once after repeated failures
      await postToDiscord({ content: `⚠️ ${ping()}Couldn't load <${url}> 3 times in a row: \`${err.message}\`` })
        .catch((e) => { console.error(e.message); discordFailed = true; });
    }
    continue;
  }
  saved.errors = 0;

  const oldText = saved.text;
  if (oldText === newText) {
    console.log(`[same] ${key}`);
    continue;
  }

  try {
    if (oldText == null) {
      console.log(`[new] ${key}: saved first snapshot (${newText.split('\n').length} lines)`);
      await postToDiscord({
        content: `👀 Now watching <${url}>${selector ? ` (only \`${selector}\`)` : ''}. ` +
          `I'll post here when it changes. (${newText.split('\n').length} lines of text captured)`,
      });
    } else {
      const { removed, added } = diffText(oldText, newText);
      console.log(`[changed] ${key}: +${added.length} -${removed.length}`);
      const fields = [];
      if (added.length) fields.push({ name: `Added (${added.length} lines)`, value: codeBlock(added, '+') });
      if (removed.length) fields.push({ name: `Removed (${removed.length} lines)`, value: codeBlock(removed, '-') });
      await postToDiscord({
        content: `${ping()}🔔 A page you're watching changed`,
        embed: {
          title: '🔔 Page changed',
          url,
          description: url + (selector ? `\nWatching: \`${selector}\`` : ''),
          color: 0xf39c12,
          timestamp: new Date().toISOString(),
          fields,
        },
        fileName: 'changes.diff',
        fileText: createTwoFilesPatch('before', 'after', oldText + '\n', newText + '\n'),
      });
    }
    saved.text = newText;  // only save once Discord got the alert, so a failed post is retried next run
  } catch (err) {
    console.error(`[discord error] ${err.message}`);
    discordFailed = true;
  }
}

// Forget pages that were removed from pages.json
const keys = new Set(pages.map(({ url, selector }) => (selector ? `${url} | ${selector}` : url)));
for (const key of Object.keys(state.pages)) if (!keys.has(key)) delete state.pages[key];

// Changes once a day, so the repo gets a commit at least daily and GitHub
// doesn't switch off the schedule for inactivity.
state.lastRunDay = new Date().toISOString().slice(0, 10);

fs.writeFileSync(STATE_FILE, JSON.stringify(state, null, 2) + '\n');
if (discordFailed) process.exit(1);  // makes the GitHub run show as failed so you notice

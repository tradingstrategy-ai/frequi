// Asserting end-to-end run over the live dashboard: every bot, every page, every Compare tab and
// strategy, and the Chart for every NT trade. Exits non-zero when any check fails.
//
//   PW_CHANNEL=chrome OUT_DIR=/tmp/run-all node e2e-live/run-all.mjs
//   DASHBOARD_URL=http://100.72.126.50:9198 ... (production, read-only)
//   ONLY=pages,compare,chart,mobile   BOTS=open-cz,bb-revert   WORKERS=3
//
// Writes OUT_DIR/results.json (one row per check) and OUT_DIR/summary.txt; screenshots of
// failures go to OUT_DIR/fail-*.png.
import { chromium } from '@playwright/test';
import { mkdirSync, writeFileSync } from 'node:fs';

const BASE = process.env.DASHBOARD_URL ?? 'http://100.72.126.50:9298';
const OUT = (process.env.OUT_DIR ?? '/tmp/run-all').replace(/\/?$/, '/');
const ONLY = new Set((process.env.ONLY ?? 'pages,compare,chart,mobile').split(','));
const WORKERS = Number(process.env.WORKERS ?? 3);
mkdirSync(OUT, { recursive: true });

/** Seconds a page may stay busy (an on-screen spinner) before it counts as stuck. */
const SETTLE_LIMIT_S = 45;
/** Seconds a strategy's chart indicators may take on a cold cache: the chart refreshes itself for ~3 min. */
const OVERLAY_LIMIT_S = 190;
/** Closed trades clicked per NT bot on the Chart, beside every open one. */
const CLOSED_PER_BOT = 3;
/** Longest the Chart page may take to draw its first chart (a cold Apex read took >30 s). */
const CHART_WAIT_MS = 60_000;
/** Pages visited per bot. */
const PAGES = ['/trade', '/graph', '/balance', '/open_trades', '/trade_history', '/pairlist', '/logs'];
/** Compare tabs (route path -> name). */
const TABS = ['overview', 'execution', 'universe', 'timeline', 'pairs', 'trades', 'report'];
/** Compare tabs whose content must change with the strategy for a multi-strategy bot. */
const STRATEGY_TABS = new Set(['overview', 'execution', 'trades']);

const results = [];
function record(area, bot, item, ok, detail = '', seconds = null) {
  results.push({ area, bot, item, ok, detail, seconds });
  console.log(`${ok ? 'PASS' : 'FAIL'} ${area.padEnd(8)} ${bot.padEnd(22)} ${item.padEnd(44)} ${seconds == null ? '' : `${seconds.toFixed(1)}s `}${detail}`);
}

async function api(path, token) {
  const headers = token ? { 'X-Bot-Authorization': `Bearer ${token}` } : {};
  const response = await fetch(BASE + path, { headers, method: path.endsWith('token/login') ? 'POST' : 'GET' });
  return response.ok ? response.json() : null;
}

async function botStatus(slug) {
  const login = await api(`/api/bots/${slug}/api/v1/token/login`);
  if (!login) return [];
  return (await api(`/api/bots/${slug}/api/v1/status`, login.access_token)) ?? [];
}

const normalize = (s) => String(s ?? '').toLowerCase().replace(/-\d+$/, '').replace(/[^a-z0-9]/g, '');

/** Gateway answers that are designed degradation, not defects: a polled read from a slow bot gets
 * a 503 with Retry-After while the gateway keeps fetching it (see the gateway's ``handle``). They
 * are tallied as warnings, so a bot that keeps answering slowly still shows up in the summary. */
const warnings = [];

/** Script errors raised inside a bot's own report page (its iframe, served from /api/reports/): the
 * report's content, not the dashboard's code. microcap-dynamic-cap's report logs a Plotly
 * "rotate(-90,NaN,...)" axis-title error when opened directly, outside FreqUI. Tallied beside the slow-bot
 * warnings so they stay visible, but they do not fail a release of the dashboard. */
const reportWarnings = [];

/** 502s the gateway marks ``X-Upstream-Failure``: the bot behind it was down or restarting, which the
 * dashboard shows by design. A 45-minute run over 32 bots meets restarts (ftr and gmx, 2026-10-26: 12 mobile
 * checks failed on ftr's 502s). Tallied beside the 503s; a 502 without the mark (a gateway fault) still fails. */
const botDownWarnings = [];

/** Attempts per check when the browser dropped requests because the host's network changed. */
const NETWORK_CHANGE_ATTEMPTS = 3;

/** Chrome aborts every in-flight request with net::ERR_NETWORK_CHANGED when the host's interfaces
 * change. On vitalik8 the browser shares the host network (a separate one cannot reach the site), and
 * every container that starts or stops there adds or removes an interface, so a busy hour aborts
 * dozens of reads (2026-10-26: 30 of 770 checks). A check that saw one is run again; one that still
 * fails without a network change fails as before. */
function watch(page) {
  const seen = [];
  let networkChanged = false;
  /** The page got a marked 502 since the last take(): FreqUI then logs it to the console too. */
  let upstreamFailure = false;
  page.on('requestfailed', (r) => {
    if (/ERR_NETWORK_CHANGED/.test(r.failure()?.errorText ?? '')) networkChanged = true;
  });
  page.on('response', (r) => {
    if (!r.url().includes('/api/') || r.status() < 400) return;
    const line = `${r.status()} ${r.request().method()} ${r.url().replace(BASE, '').split('?')[0]}`;
    if (r.status() === 503 && r.headers()['retry-after']) warnings.push(line);
    else if (r.status() === 502 && r.headers()['x-upstream-failure']) {
      botDownWarnings.push(line);
      upstreamFailure = true;
    }
    else seen.push(line);
  });
  page.on('pageerror', (e) => seen.push(`pageerror ${String(e).slice(0, 120)}`));
  page.on('console', (m) => {
    // The browser logs every non-2xx response; those are judged on the response above.
    if (m.type() !== 'error' || /Failed to load resource/.test(m.text())) return;
    if (upstreamFailure && /status(?: code)?:? 502/.test(m.text())) return;
    if (m.location().url.includes('/api/reports/')) reportWarnings.push(`${page.url().replace(BASE, '').split('?')[0]}: ${m.text().slice(0, 100)}`);
    else seen.push(`console ${m.text().slice(0, 120)}`);
  });
  return {
    take() {
      const out = [...new Set(seen)];
      seen.length = 0;
      upstreamFailure = false;
      return out;
    },
    /** True if the host's network changed since the last call (and resets it). */
    takeNetworkChange() {
      const changed = networkChanged;
      networkChanged = false;
      return changed;
    },
  };
}

/** Run one check, again (up to NETWORK_CHANGE_ATTEMPTS) while it failed during a host network change.
 * ``check`` returns ``{ ok, detail, seconds, shot }``; the result is recorded once, saying it was retried. */
async function checked(errors, area, bot, item, check) {
  let result;
  let retries = 0;
  errors.take();
  errors.takeNetworkChange();
  for (let attempt = 1; attempt <= NETWORK_CHANGE_ATTEMPTS; attempt++) {
    // A check that throws (a click that timed out on a loaded host) is one failed check, never the
    // end of the whole run: 2026-10-26 a single trade-row timeout killed a 770-check matrix at 766.
    result = await check().catch((error) => ({ ok: false, seconds: null, detail: `threw ${String(error.message ?? error).split('\n')[0].slice(0, 140)}` }));
    const changed = errors.takeNetworkChange();
    if (result.ok || !changed || attempt === NETWORK_CHANGE_ATTEMPTS) break;
    retries += 1;
    errors.take();
  }
  if (!result.ok && result.shot) await result.shot();
  const note = retries ? `retried ${retries}x after a host network change` : '';
  record(area, bot, item, result.ok, [result.detail, note].filter(Boolean).join(' | '), result.seconds);
}

async function settle(page, limitS = SETTLE_LIMIT_S) {
  const start = Date.now();
  await page.waitForTimeout(500);
  while ((Date.now() - start) / 1000 < limitS) {
    const busy = await page
      .evaluate(() => {
        const onScreen = (el) => {
          const r = el.getBoundingClientRect();
          return r.width > 0 && r.height > 0 && r.bottom > 0 && r.top < window.innerHeight;
        };
        // The first visit shows "Dashboard gateway: N of 32 bots connected" while it logs in.
        const connecting = /Dashboard gateway: \d+ of \d+ bots connected/.test(document.body.innerText);
        return [...document.querySelectorAll('.animate-spin')].filter(onScreen).length + (connecting ? 1 : 0);
      })
      .catch(() => 0);
    if (!busy) return { seconds: (Date.now() - start) / 1000, stuck: false };
    await page.waitForTimeout(300);
  }
  return { seconds: (Date.now() - start) / 1000, stuck: true };
}

async function shoot(page, name) {
  await page.screenshot({ path: `${OUT}fail-${name.replace(/[^a-zA-Z0-9._-]+/g, '_')}.png` }).catch(() => {});
}

async function newPage(browser, slug, viewport = { width: 1700, height: 1100 }) {
  const context = await browser.newContext({ viewport });
  await context.addInitScript((id) => localStorage.setItem('ftSelectedBot', id), slug);
  const page = await context.newPage();
  return { context, page, errors: watch(page) };
}

async function pagesForBot(browser, bot) {
  const { context, page, errors } = await newPage(browser, bot.id);
  for (const path of PAGES) {
    await checked(errors, 'page', bot.slug, path, async () => {
      await page.goto(BASE + path, { waitUntil: 'domcontentloaded' });
      await page.waitForTimeout(2500);
      const { seconds, stuck } = await settle(page);
      const text = (await page.locator('body').innerText().catch(() => '')).trim();
      const problems = errors.take();
      let expectation = '';
      if (path === '/trade' && !/Open Trades/.test(text)) expectation = 'no Open Trades panel';
      // The chart loader is not a spinner (settle() does not see it), and a slow bot's first candle
      // read takes ~12 s (ichi-vault, 2026-10-26): wait for the chart as a user would.
      if (path === '/graph' && bot.candles) await page.locator('canvas').first().waitFor({ timeout: CHART_WAIT_MS }).catch(() => {});
      if (path === '/graph' && bot.candles && !(await page.locator('canvas').count())) expectation = 'no chart canvas';
      if (text.length < 40) expectation = 'empty page';
      const ok = !stuck && !problems.length && !expectation;
      return { ok, seconds, detail: [stuck ? 'STUCK' : '', expectation, ...problems].filter(Boolean).join(' | '), shot: () => shoot(page, `${bot.slug}${path}`) };
    });
  }
  await context.close();
}

function contentKey(text, labels) {
  let t = text.replace(/generated .*? ago|\d+ (seconds?|minutes?|hours?) ago/g, '');
  for (const label of labels) t = t.split(label).join('');
  return t.split('\n').filter((line) => !/Selected report|All strategies|Strategy/.test(line)).join('\n');
}

async function compareForBot(browser, cbot) {
  const { context, page, errors } = await newPage(browser, cbot.bot_id);
  const sleeves = cbot.sleeve_info ?? [];
  const labels = sleeves.map((s) => s.label);
  const allKeys = {};
  const choices = [{ id: '', label: 'All strategies' }, ...(sleeves.length > 1 ? sleeves : [])];
  for (const sleeve of choices) {
    for (const tab of TABS) {
      const query = new URLSearchParams({ bot: cbot.bot_id, ...(sleeve.id ? { sleeve: sleeve.id } : {}) });
      const item = `${tab} · ${sleeve.label}`.slice(0, 44);
      await checked(errors, 'compare', cbot.bot_id, item, async () => {
        await page.goto(`${BASE}/compare/${tab}?${query}`, { waitUntil: 'domcontentloaded' });
        await page.waitForTimeout(1500);
        const { seconds, stuck } = await settle(page);
        const main = await page.locator('main').first().innerText().catch(() => '');
        const problems = errors.take();
        const status = cbot.report?.status;
        let expectation = '';
        if (main.trim().length < 30) expectation = 'empty';
        if (status === 'NOT_VALIDATED' && tab === 'overview' && !/NOT VALIDATED|not validated|withheld/i.test(main)) expectation = 'NOT_VALIDATED not shown';
        if (status === 'MISSING' && tab === 'overview' && !/no (daily )?report|missing|not available|No report/i.test(main)) expectation = 'MISSING report not explained';
        if (cbot.bot_id === 'aster-multi-strat' && !sleeve.id && tab === 'overview') {
          for (const label of ['Total Profit', 'Win Rate', 'Sharpe', 'Max Drawdown', 'Profit Factor']) {
            if (!new RegExp(`${label}\\s+Live:\\s*-?\\d[^\\n]*\\s+Backtest:\\s*-?\\d`).test(main)) {
              expectation = `${label} live/backtest values missing`;
              break;
            }
          }
          const validation = page.getByTestId('report-verdict-NOT_VALIDATED');
          if (await validation.count()) {
            const details = validation.getByTestId('report-validation-details');
            if (!(await details.count()) || (await details.evaluate((node) => node.open))) {
              expectation = 'validation details were not collapsed';
            }
            if (!main.includes('Metrics available · NOT VALIDATED')) {
              expectation = 'render status hides validation verdict';
            }
          }
          if (!/Match Rate\s+Live\/backtest matches:\s*\d/.test(main)) {
            expectation = 'match rate was shown as a two-sided metric';
          }
        }
        const key = contentKey(main, labels);
        if (!sleeve.id) allKeys[tab] = key;
        else if (STRATEGY_TABS.has(tab) && status === 'SUCCESS' && allKeys[tab] === key) expectation = 'same content as All strategies';
        const ok = !stuck && !problems.length && !expectation;
        return { ok, seconds, detail: [stuck ? 'STUCK' : '', expectation, ...problems].filter(Boolean).join(' | '), shot: () => shoot(page, `cmp-${cbot.bot_id}-${tab}-${sleeve.id || 'all'}`) };
      });
    }
  }
  await context.close();
}

async function chartForBot(browser, bot, sleeves) {
  const { context, page, errors } = await newPage(browser, bot.id);
  await page.goto(BASE + '/trade', { waitUntil: 'domcontentloaded' });
  await page.waitForTimeout(8000);
  const open = await botStatus(bot.slug);
  const rows = page.locator('tbody tr').filter({ hasText: /\d{6,} \|/ });
  const count = await rows.count();
  const texts = [];
  for (let i = 0; i < count; i++) texts.push(await rows.nth(i).innerText());
  const ids = texts.map((t) => t.match(/(\d{6,}) \|/)?.[1]).filter(Boolean);
  const openIds = new Set(open.map((t) => String(t.trade_id)));
  const picks = [...ids.filter((id) => openIds.has(id)), ...ids.filter((id) => !openIds.has(id)).slice(0, CLOSED_PER_BOT)];
  if (!picks.length) record('chart', bot.slug, 'any trade to click', true, 'no trades listed');
  errors.take();
  for (const id of picks) {
    const trade = open.find((t) => String(t.trade_id) === id);
    await checked(errors, 'chart', bot.slug, `${trade ? 'open' : 'closed'} ${id}`, () => chartTrade(page, errors, bot, sleeves, id, trade));
  }
  await context.close();
}

/** Click one trade on the Trade page and judge the chart and its strategy indicators. */
async function chartTrade(page, errors, bot, sleeves, id, trade) {
  {
    await page.locator('tbody tr').filter({ hasText: `${id} |` }).first().click();
    // The note must name this trade's own strategy (a stale note from the previous trade on the
    // same pair must not pass); live ids pinned to an older class name are aliased.
    const ALIASES = { sigcomboexp47: 'a4fullgatecap05h' };
    const expected = trade?.strategy ? normalize(trade.strategy) : '';
    const wanted = ALIASES[expected] ?? expected;
    const start = Date.now();
    let note = '';
    while ((Date.now() - start) / 1000 < OVERLAY_LIMIT_S) {
      note = (await page.locator('[data-testid="overlay-note"]').first().innerText().catch(() => '')).trim();
      const forThisTrade = !wanted || normalize(note.split(' indicators')[0]) === wanted;
      if (/config|recorded live|declares no chart overlays/.test(note) && forThisTrade) break;
      await page.waitForTimeout(1000);
    }
    const seconds = (Date.now() - start) / 1000;
    const chosen = (await page.locator('[data-testid="chart-strategy-selector"]').first().innerText().catch(() => '')).trim();
    let expectation = '';
    if (!/config|recorded live|declares no chart overlays/.test(note)) expectation = `no indicators (${note || 'no note'})`;
    else if (wanted && normalize(note.split(' indicators')[0]) !== wanted) expectation = `indicators of another strategy (${note}) for a ${trade.strategy} trade`;
    if (/defaults/.test(note)) expectation = `default parameters (${note})`;
    if (trade && sleeves.length > 1) {
      const sleeve = sleeves.find((s) => s.match.some((m) => normalize(trade.strategy) === m || normalize(trade.strategy).startsWith(m)));
      if (sleeve && chosen && !chosen.includes(sleeve.label)) expectation += ` strategy preselected "${chosen}" for a ${trade.strategy} trade`;
    }
    if (!(await page.locator('canvas').count())) expectation += ' no chart canvas';
    const problems = errors.take();
    const ok = !expectation && !problems.length;
    return { ok, seconds, detail: [expectation.trim(), note && ok ? note : '', ...problems].filter(Boolean).join(' | '), shot: () => shoot(page, `chart-${bot.slug}-${id}`) };
  }
}

async function mobile(browser, bots) {
  for (const slug of bots) {
    const { context, page, errors } = await newPage(browser, slug, { width: 390, height: 844 });
    for (const path of ['/trade', '/graph', `/compare/overview?bot=${slug}`]) {
      await checked(errors, 'mobile', slug, path, async () => {
        await page.goto(BASE + path, { waitUntil: 'domcontentloaded' });
        await page.waitForTimeout(2500);
        const { seconds, stuck } = await settle(page);
        const overflow = await page.evaluate(() => document.documentElement.scrollWidth - window.innerWidth);
        const problems = errors.take();
        const ok = !stuck && !problems.length && overflow <= 4;
        return { ok, seconds, detail: [stuck ? 'STUCK' : '', overflow > 4 ? `page ${overflow}px wider than the screen` : '', ...problems].filter(Boolean).join(' | '), shot: () => shoot(page, `mobile-${slug}${path}`) };
      });
    }
    await context.close();
  }
}

async function pool(items, worker) {
  const queue = [...items];
  await Promise.all(Array.from({ length: WORKERS }, async () => {
    while (queue.length) await worker(queue.shift());
  }));
}

const registry = (await api('/api/bots/_registry')) ?? {};
// FreqUI names a bot by its comparison id when it has one (orchestrator_gmx_ai_gmx_vault), else by slug.
let bots = (registry.bots ?? registry).map((b) => ({ slug: b.slug, id: b.comparison_id || b.slug, engine: b.engine, name: b.display_name, candles: b.slug !== 'derive' }));
const comparison = ((await api('/api/comparison/bots')) ?? {}).bots ?? [];
if (process.env.BOTS) {
  const only = new Set(process.env.BOTS.split(','));
  bots = bots.filter((b) => only.has(b.slug));
}
console.log(`${bots.length} bots, ${comparison.length} comparison entries, ${BASE}`);
const browser = await chromium.launch(process.env.PW_CHANNEL ? { channel: process.env.PW_CHANNEL } : {});
const started = Date.now();
if (ONLY.has('pages')) {
  await pool(bots, (bot) => pagesForBot(browser, bot));
  const { context, page, errors } = await newPage(browser, bots[0]?.id ?? '');
  await page.goto(BASE + '/dashboard', { waitUntil: 'domcontentloaded' });
  await page.waitForTimeout(4000);
  const { seconds, stuck } = await settle(page, 90);
  const problems = errors.take();
  record('page', '(all bots)', '/dashboard', !stuck && !problems.length, [stuck ? 'STUCK' : '', ...problems].join(' | '), seconds);
  await context.close();
}
if (ONLY.has('compare')) {
  const wanted = new Set(bots.map((b) => b.id));
  await pool(comparison.filter((c) => !process.env.BOTS || wanted.has(c.bot_id)), (c) => compareForBot(browser, c));
}
if (ONLY.has('chart')) {
  const sleevesOf = Object.fromEntries(comparison.map((c) => [c.bot_id, c.sleeve_info ?? []]));
  await pool(bots.filter((b) => b.engine === 'NT' && b.candles), (b) => chartForBot(browser, b, sleevesOf[b.slug] ?? []));
}
if (ONLY.has('mobile')) await mobile(browser, bots.filter((b) => ['open-cz', 'aster-multi-strat', 'ichiv2-hl-live', 'gmx'].includes(b.slug)).map((b) => b.id));
await browser.close();

const failed = results.filter((r) => !r.ok);
const summary = [
  `${BASE} — ${results.length} checks, ${failed.length} failed, ${((Date.now() - started) / 60000).toFixed(1)} min`,
  ...Object.entries(results.reduce((acc, r) => ({ ...acc, [r.area]: [(acc[r.area]?.[0] ?? 0) + 1, (acc[r.area]?.[1] ?? 0) + (r.ok ? 0 : 1)] }), {})).map(([area, [n, f]]) => `  ${area}: ${n - f}/${n} pass`),
  ...failed.map((r) => `  FAIL ${r.area} ${r.bot} ${r.item}: ${r.detail}`),
  `  report-page script warnings: ${reportWarnings.length}`,
  ...Object.entries(reportWarnings.reduce((acc, w) => ({ ...acc, [w]: (acc[w] ?? 0) + 1 }), {})).map(([w, n]) => `    ${n}x ${w}`),
  `  bot-down 502 warnings: ${botDownWarnings.length}`,
  ...Object.entries(botDownWarnings.reduce((acc, w) => ({ ...acc, [w.split('/api/v1/')[0]]: (acc[w.split('/api/v1/')[0]] ?? 0) + 1 }), {})).map(([w, n]) => `    ${n}x ${w}`),
  `  slow-bot 503 warnings: ${warnings.length}`,
  ...Object.entries(warnings.reduce((acc, w) => ({ ...acc, [w]: (acc[w] ?? 0) + 1 }), {})).map(([w, n]) => `    ${n}x ${w}`),
];
writeFileSync(`${OUT}results.json`, JSON.stringify(results, null, 1));
writeFileSync(`${OUT}summary.txt`, summary.join('\n') + '\n');
console.log(summary.join('\n'));
process.exit(failed.length ? 1 : 0);

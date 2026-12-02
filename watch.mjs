#!/usr/bin/env node
/**
 * bounty-watch — 单文件巡检脚本（零依赖，Node 18+）
 * 源：Frantic 官方看板 + GitHub 带金额的 bounty issue
 * 告警：webhook（企业微信/钉钉/飞书/Server酱/Telegram/任意 JSON），Windows 下额外响铃+弹通知
 *
 * env:
 *   GITHUB_TOKEN        GitHub token（只读即可）
 *   WATCH_WEBHOOK       告警地址
 *   WATCH_WEBHOOK_KIND  可选：wecom|dingtalk|feishu|serverchan|telegram|json
 *   WATCH_TG_CHAT       Telegram chat_id
 *   MIN_GITHUB          默认 100
 *   MIN_FRANTIC         默认 1
 *   STATE_FILE          默认 ./watch-seen.json
 */
import fs from 'node:fs';
import path from 'node:path';
import { execFile } from 'node:child_process';

const STATE = process.env.STATE_FILE || path.resolve('watch-seen.json');
const LOG = path.resolve('watch.log');
const MIN_GH = Number(process.env.MIN_GITHUB || 100);
const MIN_FR = Number(process.env.MIN_FRANTIC || 1);
const QUIET = process.argv.includes('--quiet');
const OPEN = process.argv.includes('--open');

const log = (s) => {
  fs.appendFileSync(LOG, `${new Date().toISOString()} ${s}\n`);
  if (!QUIET) console.log(s);
};
const seen = fs.existsSync(STATE) ? JSON.parse(fs.readFileSync(STATE, 'utf8')) : {};
const save = () => fs.writeFileSync(STATE, JSON.stringify(seen, null, 2));
const strip = (s) => s.replace(/<[^>]+>/g, ' ').replace(/&#39;/g, "'").replace(/&amp;/g, '&').replace(/\s+/g, ' ').trim();
const days = (iso) => (Date.now() - new Date(iso).getTime()) / 86400000;

/** 带超时与重试的 fetch：服务器上偶发 fetch failed 不该让整轮作废 */
async function fetchT(url, opts = {}, ms = 20000, attempts = 2) {
  let lastErr;
  for (let i = 0; i < attempts; i++) {
    try {
      return await fetch(url, { ...opts, signal: AbortSignal.timeout(ms) });
    } catch (e) {
      lastErr = e;
      if (i < attempts - 1) await new Promise((r) => setTimeout(r, 3000));
    }
  }
  throw lastErr;
}

function amountOf(text) {
  if (!text) return null;
  const pats = [/\$\s?([0-9][0-9,]*(?:\.[0-9]{1,2})?)/, /([0-9][0-9,]*)\s?(?:USD|usd)\b/, /USD\s?([0-9][0-9,]*)/i];
  const vals = [];
  for (const re of pats) {
    const m = re.exec(text);
    if (m) vals.push(Number(m[1].replace(/,/g, '')));
  }
  if (!vals.length) return null;
  const v = Math.max(...vals);
  return v > 0 && v <= 100000 ? v : null;
}

async function frantic() {
  const res = await fetchT('https://gofrantic.com/', { headers: { 'user-agent': 'bounty-watch/1.0' } });
  if (!res.ok) throw new Error(`gofrantic HTTP ${res.status}`);
  const html = await res.text();
  const rows = [...html.matchAll(/<li data-tab="([^"]+)">([\s\S]*?)<\/li>/g)];
  const out = [];
  for (const [, tab, block] of rows) {
    if (tab !== 'open') continue;
    const n = /href="\/bounties\/(\d+)"/.exec(block)?.[1];
    if (!n) continue;
    const facts = strip(block);
    const left = /(\d+) of (\d+) left/.exec(facts);
    if (left && Number(left[1]) <= 0) continue;
    const price = /\$([0-9][0-9,.]*)\s*each/.exec(facts) || /\$([0-9][0-9,.]*)/.exec(facts);
    out.push({
      id: `gofrantic__${n}`,
      source: 'frantic',
      amount: price ? Number(price[1].replace(/,/g, '')) : null,
      title: strip(/b-title">([\s\S]*?)<\/span>/.exec(block)?.[1] || ''),
      url: `https://gofrantic.com/bounties/${n}`
    });
  }
  log(`frantic: ${out.length} open`);
  return out.filter((i) => (i.amount ?? 0) >= MIN_FR);
}

async function github() {
  const token = process.env.GITHUB_TOKEN;
  if (!token) {
    log('github: 无 GITHUB_TOKEN，跳过');
    return [];
  }
  const H = { Authorization: `Bearer ${token}`, Accept: 'application/vnd.github+json', 'User-Agent': 'bounty-watch' };
  const queries = ['label:bounty state:open', 'label:"💎 Bounty" state:open', 'bounty in:title state:open', '"USD" bounty in:title state:open', '"bounty" "good first issue" state:open'];
  const issues = new Map();
  for (const q of queries) {
    const r = await fetchT(`https://api.github.com/search/issues?q=${encodeURIComponent(q)}&sort=updated&order=desc&per_page=50`, { headers: H });
    if (!r.ok) {
      log(`github query ${r.status} ${q}`);
      continue;
    }
    const j = await r.json();
    for (const it of j.items || []) {
      if (it.pull_request) continue;
      const [owner, repo] = it.repository_url.split('/repos/')[1].split('/');
      const amt = amountOf(it.title) ?? amountOf(it.body);
      if (!amt || amt < MIN_GH || amt > 5000) continue;
      if (it.assignee) continue;
      issues.set(`${owner}/${repo}#${it.number}`, { owner, repo, number: it.number, amount: amt, title: it.title, url: it.html_url, createdAt: it.created_at });
    }
    await new Promise((s) => setTimeout(s, 2200));
  }
  const out = [];
  for (const it of issues.values()) {
    try {
      const r = await fetchT(`https://api.github.com/repos/${it.owner}/${it.repo}`, { headers: H });
      if (!r.ok) continue;
      const m = await r.json();
      if (m.archived || m.disabled) continue;
      const flags = [];
      if (days(m.created_at) < 60 && m.stargazers_count < 20) flags.push('new-low-star');
      if (m.forks_count > Math.max(10, m.stargazers_count * 2)) flags.push('fork-farm');
      if (m.open_issues_count > 2000 || (m.open_issues_count > 300 && m.stargazers_count < 50)) flags.push('issue-flood');
      if (days(m.pushed_at) > 90) flags.push('stale');
      if (days(it.createdAt) > 240) flags.push('old-issue');
      if (flags.length) continue;
      out.push({ ...it, id: `${it.owner}__${it.repo}__${it.number}`, source: 'github', stars: m.stargazers_count });
    } catch {
      /* ignore */
    }
  }
  log(`github: ${out.length} credible (min $${MIN_GH})`);
  return out;
}

function payload(kind, text, title, it) {
  if (kind === 'wecom' || kind === 'dingtalk') return { msgtype: 'text', text: { content: text } };
  if (kind === 'feishu') return { msg_type: 'text', content: { text } };
  if (kind === 'serverchan') return { title: title.slice(0, 32), desp: text };
  if (kind === 'telegram') return { chat_id: process.env.WATCH_TG_CHAT, text };
  return { title, text, id: it.id, amount: it.amount, url: it.url };
}

async function push(it) {
  const title = `新赏金 $${it.amount} · ${it.source}`;
  const text = `${title}\n${it.title}\n${it.url}`;
  log(`ALERT $${it.amount} ${it.id}`);
  if (process.platform === 'win32') {
    process.stdout.write('\x07');
    if (OPEN && it.url) execFile('cmd', ['/c', 'start', '', it.url], { windowsHide: true }, () => {});
  }
  const hook = process.env.WATCH_WEBHOOK;
  if (!hook) return;
  const kind = process.env.WATCH_WEBHOOK_KIND || (/sctapi\.ftqq/.test(hook) ? 'serverchan'
    : /api\.telegram\.org/.test(hook) ? 'telegram'
    : /qyapi\.weixin/.test(hook) ? 'wecom'
    : /oapi\.dingtalk/.test(hook) ? 'dingtalk'
    : /open\.feishu/.test(hook) ? 'feishu' : 'json');
  try {
    const r = await fetchT(hook, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(payload(kind, text, title, it)) }, 60000, 1);
    log(`webhook ${r.status} ${kind}`);
  } catch (e) {
    log(`webhook fail: ${e.message}`);
  }
}

(async () => {
  const found = [];
  for (const fn of [frantic, github]) {
    try {
      for (const it of await fn()) {
        if (seen[it.id]) continue;
        seen[it.id] = new Date().toISOString();
        found.push(it);
      }
    } catch (e) {
      log(`${fn.name} fail: ${e.message}`);
    }
  }
  save();
  if (!found.length) log('no new');
  for (const it of found) await push(it);
})().catch((e) => {
  log(`fatal: ${e.message}`);
  process.exitCode = 1;
});

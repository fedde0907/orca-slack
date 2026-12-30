import { createHash } from 'node:crypto'
import { DASHBOARD_KO } from './dashboard-ko.js'
import type { Language } from './messages.js'

// Plain JS and CSS with no template literals or backslash escapes inside, so each stays one static string.
const STYLE = `
:root {
  color-scheme: dark;
  --bg: #0b0d12; --surface: #13161f; --raised: #1c202d; --hover: #202535;
  --line: rgba(255, 255, 255, 0.07); --line-strong: rgba(255, 255, 255, 0.12);
  --text: #e6e8ef; --muted: #8b93a7; --faint: #5d6478;
  --accent: #8b95ff; --accent-strong: #6d78f7; --accent-ink: #0b0d12;
  --ok: #3ccf91; --warn: #f2b14c; --bad: #f47174; --slate: #94a3b8;
  --shadow: 0 8px 24px rgba(0, 0, 0, 0.45);
  --sans: system-ui, sans-serif;
  --mono: ui-monospace, monospace;
}
:root[data-theme="light"] {
  color-scheme: light;
  --bg: #f6f7f9; --surface: #ffffff; --raised: #f1f3f6; --hover: #eceff4;
  --line: #e5e8ee; --line-strong: #d5dae3;
  --text: #121620; --muted: #5a6274; --faint: #8a91a1;
  --accent: #4f5bd5; --accent-strong: #3f4bc4; --accent-ink: #ffffff;
  --ok: #14804a; --warn: #a85b06; --bad: #c0262d; --slate: #4b5767;
  --shadow: 0 8px 24px rgba(16, 24, 40, 0.12);
}
* { box-sizing: border-box; }
html, body { height: 100%; }
body { margin: 0; background: var(--bg); color: var(--text); font: 13.5px/1.5 var(--sans); -webkit-font-smoothing: antialiased; }
button, input, select, textarea { font: inherit; color: inherit; }
a { color: var(--accent); text-decoration: none; }
a:hover { text-decoration: underline; }
.mono, .num { font-family: var(--mono); font-variant-numeric: tabular-nums; font-size: 12px; }
.muted { color: var(--muted); }
.faint { color: var(--faint); }
[hidden] { display: none !important; }

.shell { display: grid; grid-template-columns: 220px minmax(0, 1fr); min-height: 100vh; background: linear-gradient(to right, var(--surface) 219px, var(--line) 219px, var(--line) 220px, transparent 220px); }
.sidebar { position: sticky; top: 0; height: 100vh; display: flex; flex-direction: column; gap: 4px; padding: 14px 10px; background: var(--surface); border-right: 1px solid var(--line); }
.brand { display: flex; align-items: center; gap: 10px; padding: 4px 8px 14px; }
.logo { width: 28px; height: 28px; border-radius: 8px; display: grid; place-items: center; background: linear-gradient(135deg, var(--accent), var(--accent-strong)); color: var(--accent-ink); font-weight: 700; font-size: 13px; flex: none; }
.brand-name { font-weight: 600; font-size: 13.5px; letter-spacing: -0.01em; }
.brand-sub { display: flex; align-items: center; gap: 6px; color: var(--muted); font-size: 11.5px; }
.dot { width: 7px; height: 7px; border-radius: 50%; background: var(--faint); flex: none; position: relative; }
.dot.live { background: var(--ok); }
.dot.live::after { content: ""; position: absolute; inset: -3px; border-radius: 50%; border: 2px solid var(--ok); opacity: 0; animation: pulse 2s ease-out infinite; }
.dot.down { background: var(--bad); }
@keyframes pulse { 0% { transform: scale(0.6); opacity: 0.7; } 100% { transform: scale(1.6); opacity: 0; } }
@media (prefers-reduced-motion: reduce) { .dot.live::after { animation: none; } }
.nav { display: flex; flex-direction: column; gap: 2px; }
.nav-label { color: var(--faint); font-size: 11px; font-weight: 500; text-transform: uppercase; letter-spacing: 0.06em; padding: 10px 10px 4px; }
.nav button { display: flex; align-items: center; gap: 10px; width: 100%; padding: 7px 10px; border: 0; border-radius: 7px; background: none; color: var(--muted); cursor: pointer; text-align: left; }
.nav button:hover { background: var(--raised); color: var(--text); }
.nav button[aria-current="page"] { background: var(--raised); color: var(--text); box-shadow: inset 0 0 0 1px var(--line); }
.nav svg, .icon { width: 16px; height: 16px; flex: none; }
.btn svg, .seg svg { width: 14px; height: 14px; flex: none; }
.nav .count { margin-left: auto; font-family: var(--mono); font-size: 11px; color: var(--faint); }
.side-foot { margin-top: auto; display: grid; gap: 8px; padding: 8px 4px 0; border-top: 1px solid var(--line); }
.seg { display: inline-flex; padding: 2px; gap: 2px; border-radius: 8px; background: var(--raised); border: 1px solid var(--line); }
.seg button { border: 0; background: none; color: var(--muted); border-radius: 6px; padding: 4px 10px; cursor: pointer; font-size: 12px; display: inline-flex; align-items: center; gap: 6px; }
.seg button[aria-pressed="true"] { background: var(--surface); color: var(--text); box-shadow: 0 0 0 1px var(--line-strong); }
.side-foot .seg { width: 100%; }
.side-foot .seg button { flex: 1; justify-content: center; }

main { min-width: 0; padding: 22px 28px 56px; }
.page-head { display: flex; align-items: flex-end; justify-content: space-between; gap: 16px; margin-bottom: 18px; flex-wrap: wrap; }
.page-head h1 { margin: 0; font-size: 19px; font-weight: 600; letter-spacing: -0.015em; }
.page-head p { margin: 3px 0 0; color: var(--muted); font-size: 12.5px; }
.stack { display: grid; grid-template-columns: minmax(0, 1fr); gap: 16px; }
.grid-2 { display: grid; grid-template-columns: minmax(0, 1fr) minmax(0, 1fr); gap: 16px; }
.grid-gate { display: grid; grid-template-columns: minmax(0, 1.15fr) minmax(0, 1fr); gap: 16px; align-items: start; }

.card { background: var(--surface); border: 1px solid var(--line); border-radius: 10px; }
.card-head { display: flex; align-items: center; justify-content: space-between; gap: 12px; padding: 12px 16px; border-bottom: 1px solid var(--line); }
.card-head h2 { margin: 0; font-size: 13.5px; font-weight: 600; display: flex; align-items: center; gap: 8px; }
.card-head .sub { color: var(--muted); font-size: 12px; font-weight: 400; }
.card-body { padding: 14px 16px; }

.kpis { display: grid; grid-template-columns: repeat(auto-fit, minmax(160px, 1fr)); gap: 12px; }
.kpi { background: var(--surface); border: 1px solid var(--line); border-radius: 10px; padding: 12px 14px; min-width: 0; }
.kpi .k { color: var(--muted); font-size: 11.5px; display: flex; align-items: center; gap: 6px; }
.kpi .v { font-family: var(--mono); font-variant-numeric: tabular-nums; font-size: 22px; font-weight: 600; letter-spacing: -0.02em; margin-top: 4px; white-space: nowrap; overflow: hidden; text-overflow: ellipsis; }
.kpi .v.text { font-family: var(--sans); font-size: 16px; letter-spacing: -0.01em; padding-top: 4px; }
.kpi .s { color: var(--muted); font-size: 11.5px; margin-top: 2px; white-space: nowrap; overflow: hidden; text-overflow: ellipsis; }

.pill { display: inline-flex; align-items: center; gap: 5px; height: 20px; padding: 0 8px; border-radius: 999px; font-size: 11px; font-weight: 500; white-space: nowrap; color: var(--slate); background: color-mix(in srgb, var(--slate) 14%, transparent); border: 1px solid color-mix(in srgb, var(--slate) 24%, transparent); }
.pill::before { content: ""; width: 6px; height: 6px; border-radius: 50%; background: currentColor; }
.pill.plain::before { display: none; }
.pill.ok { color: var(--ok); background: color-mix(in srgb, var(--ok) 13%, transparent); border-color: color-mix(in srgb, var(--ok) 26%, transparent); }
.pill.warn { color: var(--warn); background: color-mix(in srgb, var(--warn) 13%, transparent); border-color: color-mix(in srgb, var(--warn) 26%, transparent); }
.pill.bad { color: var(--bad); background: color-mix(in srgb, var(--bad) 13%, transparent); border-color: color-mix(in srgb, var(--bad) 26%, transparent); }
.pill.accent { color: var(--accent); background: color-mix(in srgb, var(--accent) 13%, transparent); border-color: color-mix(in srgb, var(--accent) 26%, transparent); }

.btn { display: inline-flex; align-items: center; justify-content: center; gap: 6px; height: 30px; padding: 0 12px; border-radius: 7px; border: 1px solid var(--line-strong); background: var(--raised); color: var(--text); cursor: pointer; font-size: 12.5px; font-weight: 500; white-space: nowrap; }
.btn:hover { background: var(--hover); }
.btn.primary { background: var(--accent); border-color: var(--accent); color: var(--accent-ink); }
.btn.primary:hover { background: var(--accent-strong); border-color: var(--accent-strong); }
.btn.ghost { background: none; border-color: transparent; color: var(--muted); }
.btn.ghost:hover { background: var(--raised); color: var(--text); }
.btn.danger { color: var(--bad); }
.btn.sm { height: 26px; padding: 0 9px; font-size: 12px; }
.btn:disabled { opacity: 0.45; cursor: default; }
:focus-visible { outline: 2px solid var(--accent); outline-offset: 1px; }

.field { display: grid; gap: 6px; }
.field label, .label { font-size: 12px; color: var(--muted); font-weight: 500; }
.input, textarea.input, select.input { width: 100%; height: 32px; padding: 0 10px; border-radius: 7px; border: 1px solid var(--line-strong); background: var(--bg); }
textarea.input { height: auto; min-height: 76px; padding: 8px 10px; resize: vertical; line-height: 1.5; }
.input:focus { outline: none; border-color: var(--accent); box-shadow: 0 0 0 3px color-mix(in srgb, var(--accent) 22%, transparent); }
.hint { color: var(--faint); font-size: 11.5px; }
.hint code, code { font-family: var(--mono); font-size: 11.5px; padding: 1px 5px; border-radius: 4px; background: var(--raised); border: 1px solid var(--line); color: var(--text); }
.row { display: flex; align-items: center; gap: 8px; flex-wrap: wrap; }
.spread { display: flex; align-items: center; justify-content: space-between; gap: 12px; }
.grow { flex: 1; min-width: 0; }

.setting { display: grid; grid-template-columns: minmax(0, 1fr) auto; gap: 4px 16px; align-items: center; padding: 12px 0; border-bottom: 1px solid var(--line); }
.setting:first-child { padding-top: 0; }
.setting .t { font-weight: 500; display: flex; align-items: center; gap: 8px; }
.setting .d { grid-column: 1; color: var(--muted); font-size: 12px; }
.setting.block { grid-template-columns: 1fr; }
.origin { font-size: 10.5px; font-weight: 500; padding: 0 6px; height: 17px; display: inline-flex; align-items: center; border-radius: 4px; color: var(--faint); border: 1px solid var(--line-strong); }
.origin.on { color: var(--accent); border-color: color-mix(in srgb, var(--accent) 40%, transparent); }

.switch { position: relative; width: 36px; height: 20px; border-radius: 999px; border: 1px solid var(--line-strong); background: var(--raised); cursor: pointer; padding: 0; flex: none; }
.switch::after { content: ""; position: absolute; top: 2px; left: 2px; width: 14px; height: 14px; border-radius: 50%; background: var(--muted); transition: transform 0.15s ease, background 0.15s ease; }
.switch[aria-checked="true"] { background: var(--accent); border-color: var(--accent); }
.switch[aria-checked="true"]::after { transform: translateX(16px); background: var(--accent-ink); }
.switch:disabled { opacity: 0.45; cursor: default; }

.slider-row { display: grid; grid-template-columns: minmax(0, 1fr) 84px; gap: 12px; align-items: center; margin-top: 8px; }
input[type="range"] { width: 100%; accent-color: var(--accent); }
.input.num { text-align: right; }

.gauge { position: relative; height: 6px; border-radius: 999px; background: var(--raised); box-shadow: inset 0 0 0 1px var(--line); min-width: 80px; }
.gauge .fill { position: absolute; left: 0; top: 0; bottom: 0; border-radius: 999px; background: var(--slate); }
.gauge .fill.ok { background: var(--ok); }
.gauge .fill.warn { background: var(--warn); }
.gauge .mark { position: absolute; top: -4px; bottom: -4px; width: 2px; margin-left: -1px; border-radius: 1px; background: var(--text); box-shadow: 0 0 0 2px var(--surface); }
.gauge.lg { height: 10px; }
.gauge.lg .mark { top: -5px; bottom: -5px; }
.pcell { display: grid; grid-template-columns: 42px minmax(70px, 1fr); gap: 10px; align-items: center; }

.table-wrap { overflow-x: auto; }
table { width: 100%; border-collapse: collapse; }
th { text-align: left; font-size: 11.5px; font-weight: 500; color: var(--muted); padding: 8px 12px; border-bottom: 1px solid var(--line); white-space: nowrap; background: var(--surface); }
td { padding: 9px 12px; border-bottom: 1px solid var(--line); vertical-align: middle; }
tbody tr:last-child td { border-bottom: 0; }
tbody tr:hover td { background: color-mix(in srgb, var(--raised) 60%, transparent); }
td .sub { color: var(--muted); font-size: 11.5px; }
td.msg { max-width: 360px; }
td.msg div { overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
td.right, th.right { text-align: right; }

.empty { padding: 28px 16px; text-align: center; color: var(--muted); }
.empty .t { color: var(--text); font-weight: 500; margin-bottom: 2px; }
.empty .icon { width: 22px; height: 22px; color: var(--faint); margin-bottom: 6px; }

.people { display: grid; }
.person { display: flex; align-items: center; gap: 12px; padding: 10px 16px; border-bottom: 1px solid var(--line); }
.person:last-child { border-bottom: 0; }
.person:hover { background: color-mix(in srgb, var(--raised) 60%, transparent); }
.avatar { width: 30px; height: 30px; border-radius: 8px; display: grid; place-items: center; font-size: 12px; font-weight: 600; flex: none; color: var(--accent); background: color-mix(in srgb, var(--accent) 15%, transparent); }
.avatar.bot { color: var(--warn); background: color-mix(in srgb, var(--warn) 15%, transparent); border-radius: 50%; }
.avatar.app { color: var(--ok); background: color-mix(in srgb, var(--ok) 15%, transparent); }
.person.env { box-shadow: inset 2px 0 0 var(--line-strong); }
.person .name { font-weight: 500; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
.person .id { color: var(--muted); font-family: var(--mono); font-size: 11.5px; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
.search { position: relative; }
.search .icon { position: absolute; left: 10px; top: 8px; color: var(--faint); pointer-events: none; }
.search .input { padding-left: 32px; }
.results { max-height: 420px; overflow-y: auto; }

.result { border: 1px solid var(--line); border-radius: 10px; padding: 14px; background: var(--bg); display: grid; gap: 10px; }
.result .big { font-family: var(--mono); font-variant-numeric: tabular-nums; font-size: 28px; font-weight: 600; letter-spacing: -0.02em; }
.scale { display: flex; justify-content: space-between; font-family: var(--mono); font-size: 10.5px; color: var(--faint); }

.toasts { position: fixed; right: 18px; bottom: 18px; display: grid; gap: 8px; z-index: 50; }
.toast { display: flex; align-items: center; gap: 10px; min-width: 240px; max-width: 380px; padding: 10px 14px; border-radius: 9px; background: var(--surface); border: 1px solid var(--line-strong); box-shadow: var(--shadow); font-size: 12.5px; animation: rise 0.18s ease-out; }
.toast .pill { flex: none; }
@keyframes rise { from { transform: translateY(6px); opacity: 0; } to { transform: none; opacity: 1; } }

.mobile-bar { display: none; }
@media (max-width: 1100px) { .grid-gate { grid-template-columns: 1fr; } }
@media (max-width: 860px) {
  .shell { grid-template-columns: minmax(0, 1fr); align-content: start; background: none; }
  .sidebar { position: static; height: auto; flex-direction: row; align-items: center; flex-wrap: wrap; gap: 6px; padding: 10px; border-right: 0; border-bottom: 1px solid var(--line); }
  .brand { padding: 0 8px 0 0; }
  .nav { flex-direction: row; flex-wrap: wrap; }
  .nav-label { display: none; }
  .nav button { width: auto; }
  .nav .count { display: none; }
  .side-foot { margin: 0 0 0 auto; border: 0; padding: 0; grid-auto-flow: column; }
  main { padding: 16px; }
  .grid-2 { grid-template-columns: 1fr; }
}
`

const SCRIPT = `
  'use strict';
  var root = document.documentElement;

  function tr(s) {
    var args = arguments;
    return (Object.prototype.hasOwnProperty.call(L, s) ? L[s] : s).replace(/[{]([0-9])[}]/g, function (m, i) { return args[Number(i) + 1]; });
  }

  // The link from npm run dashboard carries the key after #; it moves to this tab's storage and out of the address bar.
  var key = '';
  function takeKey() {
    if (location.hash.indexOf('#key=') !== 0) return false;
    key = location.hash.slice(5);
    try { sessionStorage.setItem('key', key); } catch (e) {}
    history.replaceState(null, '', location.pathname);
    return true;
  }
  try { key = sessionStorage.getItem('key') || ''; } catch (e) {}
  takeKey();

  function $(id) { return document.getElementById(id); }
  function el(tag, attrs, children) {
    var node = document.createElement(tag);
    if (attrs) Object.keys(attrs).forEach(function (k) {
      var v = attrs[k];
      if (v === undefined || v === null || v === false) return;
      if (k === 'text') node.textContent = v;
      else if (k === 'onclick') node.addEventListener('click', v);
      else node.setAttribute(k, v === true ? '' : v);
    });
    (children || []).forEach(function (c) { if (c) node.appendChild(typeof c === 'string' ? document.createTextNode(c) : c); });
    return node;
  }
  function clear(node) { while (node.firstChild) node.removeChild(node.firstChild); return node; }
  function api(method, path, body) {
    var init = { method: method, headers: { 'X-Orca-Slack-Key': key } };
    if (body !== undefined) { init.headers['Content-Type'] = 'application/json'; init.body = JSON.stringify(body); }
    return fetch(path, init).then(function (res) {
      return res.json().catch(function () { return {}; }).then(function (json) {
        if (!res.ok) throw new Error(json.error || ('HTTP ' + res.status));
        return json;
      });
    });
  }
  function pad(n) { return n < 10 ? '0' + n : String(n); }
  function clock(ms) { var d = new Date(ms); return pad(d.getHours()) + ':' + pad(d.getMinutes()) + ':' + pad(d.getSeconds()); }
  function stamp(ms) { var d = new Date(ms); return (d.getMonth() + 1) + '/' + d.getDate() + ' ' + clock(ms); }
  function ago(ms) {
    var s = Math.max(0, Math.round((Date.now() - ms) / 1000));
    if (s < 60) return tr('{0}s ago', s);
    if (s < 3600) return tr('{0}m ago', Math.floor(s / 60));
    if (s < 86400) return tr('{0}h ago', Math.floor(s / 3600));
    return tr('{0}d ago', Math.floor(s / 86400));
  }
  function pct(r) { return r === null || r === undefined ? '-' : (Math.round(r * 1000) / 10) + '%'; }
  function fixed(n) { return n === null || n === undefined ? '-' : Number(n).toFixed(2); }
  function initials(name) {
    var t = String(name || '?').replace('@', '').trim();
    var parts = t.split(' ').filter(Boolean);
    if (parts.length > 1) return (parts[0][0] + parts[1][0]).toUpperCase();
    return t.slice(0, 2).toUpperCase();
  }

  var ICONS = {
    empty: 'M4 7h16M4 12h16M4 17h10',
    search: 'M11 4a7 7 0 1 0 0 14a7 7 0 1 0 0-14zM20 20l-4-4',
    check: 'M5 12l5 5l9-10',
    x: 'M6 6l12 12M18 6L6 18'
  };
  function icon(name) {
    var svg = document.createElementNS('http://www.w3.org/2000/svg', 'svg');
    svg.setAttribute('viewBox', '0 0 24 24');
    svg.setAttribute('fill', 'none');
    svg.setAttribute('stroke', 'currentColor');
    svg.setAttribute('stroke-width', '1.8');
    svg.setAttribute('stroke-linecap', 'round');
    svg.setAttribute('class', 'icon');
    svg.setAttribute('aria-hidden', 'true');
    var p = document.createElementNS('http://www.w3.org/2000/svg', 'path');
    p.setAttribute('d', ICONS[name]);
    svg.appendChild(p);
    return svg;
  }
  function empty(title, sub) {
    return el('div', { class: 'empty' }, [icon('empty'), el('div', { class: 't', text: title }), sub ? el('div', { text: sub }) : null]);
  }
  function emptyRow(cols, title, sub) {
    return el('tr', {}, [el('td', { colspan: String(cols) }, [empty(title, sub)])]);
  }

  function toast(message, kind) {
    var tone = kind === 'bad' ? 'bad' : kind === 'warn' ? 'warn' : 'ok';
    var label = tone === 'bad' ? tr('Error') : tone === 'warn' ? tr('Note') : tr('Done');
    var node = el('div', { class: 'toast', role: tone === 'bad' ? 'alert' : 'status' }, [el('span', { class: 'pill ' + tone, text: label }), el('span', { text: message })]);
    $('toasts').appendChild(node);
    setTimeout(function () { node.remove(); }, tone === 'bad' ? 5000 : 2800);
  }

  var OUTCOME = {
    pass: { tone: 'ok', label: 'PASS' },
    skip: { tone: 'warn', label: 'SKIP' },
    'fail-open': { tone: 'bad', label: 'FAIL-OPEN' },
    'fail-closed': { tone: 'bad', label: 'FAIL-CLOSED' }
  };
  function outcomePill(outcome) {
    var o = OUTCOME[outcome] || { tone: '', label: outcome };
    return el('span', { class: 'pill ' + o.tone, text: o.label });
  }
  var EVENT = { sent: ['ok', 'sent'], skipped: ['warn', 'skipped'], failed: ['bad', 'failed'], ignored: ['', 'ignored'] };
  function eventPill(result) {
    var e = EVENT[result] || ['', result];
    return el('span', { class: 'pill ' + e[0], text: e[1] });
  }
  function gauge(p, threshold, large) {
    var g = el('div', { class: 'gauge' + (large ? ' lg' : ''), role: 'meter', 'aria-valuemin': '0', 'aria-valuemax': '1', 'aria-valuenow': p === null || p === undefined ? null : String(p), 'aria-valuetext': p === null || p === undefined ? tr('no p') : null, 'aria-label': 'p ' + fixed(p) + (threshold === null ? '' : ', threshold ' + fixed(threshold)) });
    if (p !== null && p !== undefined) {
      var fill = el('div', { class: 'fill ' + (threshold === null ? '' : p >= threshold ? 'ok' : 'warn') });
      fill.style.width = Math.max(0, Math.min(1, p)) * 100 + '%';
      g.appendChild(fill);
    }
    if (threshold !== null && threshold !== undefined) {
      var mark = el('div', { class: 'mark', title: 'threshold ' + fixed(threshold) });
      mark.style.left = threshold * 100 + '%';
      g.appendChild(mark);
    }
    return g;
  }
  function pCell(p, threshold) {
    return el('div', { class: 'pcell' }, [el('span', { class: 'num', text: p === null ? '-' : fixed(p) }), gauge(p, threshold)]);
  }
  function setKpi(id, value, sub, textual) {
    var node = $(id);
    var v = node.querySelector('.v');
    v.textContent = value;
    v.className = 'v' + (textual ? ' text' : '');
    v.title = value;
    node.querySelector('.s').textContent = sub || '';
  }

  // Theme: dark unless the user picked light.
  function applyTheme(theme) {
    if (theme === 'light') root.setAttribute('data-theme', 'light'); else root.removeAttribute('data-theme');
    document.querySelectorAll('[data-theme-choice]').forEach(function (b) { b.setAttribute('aria-pressed', String(b.getAttribute('data-theme-choice') === theme)); });
  }
  var savedTheme = null;
  try { savedTheme = localStorage.getItem('theme'); } catch (e) {}
  applyTheme(savedTheme === 'light' ? 'light' : 'dark');
  document.querySelectorAll('[data-theme-choice]').forEach(function (b) {
    b.addEventListener('click', function () {
      var t = b.getAttribute('data-theme-choice');
      applyTheme(t);
      try { localStorage.setItem('theme', t); } catch (e) {}
    });
  });

  // Views
  var VIEWS = ['overview', 'gate', 'allow', 'threads', 'events'];
  var TITLES = {
    overview: [tr('Overview'), tr('Connection, reply gate summary and recent activity')],
    gate: [tr('Reply gate'), tr('Decides whether a follow-up without a mention in a channel thread goes to the bot')],
    allow: [tr('Who can ask'), tr('People, bots and apps that may talk to the bot. Changes apply at once, without a restart')],
    threads: [tr('Threads'), tr('Threads the bot follows')],
    events: [tr('Events'), tr('The last 50, kept in memory only; a restart clears them')]
  };
  var view = 'overview';
  function show(name) {
    if (VIEWS.indexOf(name) < 0) name = 'overview';
    view = name;
    VIEWS.forEach(function (v) {
      $('view-' + v).hidden = v !== name;
      var b = document.querySelector('[data-view="' + v + '"]');
      if (v === name) b.setAttribute('aria-current', 'page'); else b.removeAttribute('aria-current');
    });
    $('page-title').textContent = TITLES[name][0];
    $('page-sub').textContent = TITLES[name][1];
    document.title = TITLES[name][0] + ' | orca-slack';
    load(name);
  }
  document.querySelectorAll('[data-view]').forEach(function (b) {
    b.addEventListener('click', function () { location.hash = b.getAttribute('data-view'); });
  });
  window.addEventListener('hashchange', function () { if (takeKey()) location.reload(); else show(location.hash.slice(1)); });

  // Status
  var status = null;
  function loadStatus() {
    return api('GET', '/api/status').then(function (s) {
      status = s;
      var dot = $('conn-dot');
      dot.className = 'dot ' + (s.bot.userId ? 'live' : 'down');
      $('conn-text').textContent = s.bot.userId ? tr('{0} connected', s.bot.name || s.bot.userId) : tr('No connection info');
      $('count-threads').textContent = String(s.threads.participating);
      $('count-allow').textContent = String(s.whitelist.env + s.whitelist.dashboard);
      var g = s.replyGate;
      $('count-gate').textContent = g.mode === 'off' ? 'off' : g.enabled ? 'on' : 'off';
      return s;
    }, function (err) {
      $('conn-dot').className = 'dot down';
      $('conn-text').textContent = tr('Disconnected');
      throw err;
    });
  }

  function loadOverview() {
    return Promise.all([loadStatus(), api('GET', '/api/gate/decisions'), api('GET', '/api/events?limit=8')]).then(function (r) {
      var s = r[0], d = r[1], ev = r[2];
      var ids = [s.bot.userId, s.bot.botId, s.bot.appId].filter(Boolean).join(' / ');
      setKpi('o-bot', s.bot.name || s.bot.userId || '?', (s.bot.team ? s.bot.team + ', ' : '') + 'Orca bot:' + s.bot.orcaBot, true);
      $('o-bot').title = ids;
      var g = s.replyGate;
      var gateText = g.mode === 'off' ? 'off' : (g.enabled ? g.mode : tr('{0} (off)', g.mode));
      setKpi('o-gate', gateText, g.mode === 'off' ? tr('Every follow-up is relayed') : (g.model ? g.model + ', ' : '') + (g.threshold !== null ? 'threshold ' + fixed(g.threshold) + ', ' : '') + (g.failOpen ? 'fail-open' : 'fail-closed'), true);
      setKpi('o-pass', pct(d.summary.passRate), tr('{0} of {1} passed', d.summary.pass, d.summary.total));
      setKpi('o-threads', String(s.threads.participating), tr('followed threads'));
      setKpi('o-allow', String(s.whitelist.env + s.whitelist.dashboard), tr('.env {0}, dashboard {1}', s.whitelist.env, s.whitelist.dashboard));

      var body = clear($('o-decisions'));
      var recent = d.decisions.slice(0, 6);
      if (!recent.length) body.appendChild(emptyRow(4, tr('No verdicts yet'), tr('Follow-ups without a mention in followed channel threads show up here.')));
      recent.forEach(function (x) {
        body.appendChild(el('tr', {}, [
          el('td', { class: 'num muted', text: clock(x.at) }),
          el('td', { class: 'msg' }, [el('div', { text: x.text || tr('(empty message)') }), el('div', { class: 'sub', text: (x.senderName || x.senderId) + (x.channelName ? ' in #' + x.channelName : '') })]),
          el('td', {}, [pCell(x.p, x.threshold)]),
          el('td', { class: 'right' }, [outcomePill(x.outcome)])
        ]));
      });

      var eb = clear($('o-events'));
      if (!ev.events.length) eb.appendChild(emptyRow(3, tr('No events yet'), tr('A restart clears this list.')));
      ev.events.forEach(function (e) {
        eb.appendChild(el('tr', {}, [
          el('td', { class: 'num muted', text: clock(e.at) }),
          el('td', {}, [el('div', { text: e.senderName || e.senderId }), el('div', { class: 'sub', text: e.channelName ? '#' + e.channelName : e.channel })]),
          el('td', { class: 'right' }, [eventPill(e.result)])
        ]));
      });
    });
  }

  // Reply Gate
  var gate = null;
  var draft = null;
  var testing = false;
  var filter = 'all';
  function sameDraft() {
    return gate && draft && draft.enabled === gate.settings.enabled && draft.failOpen === gate.settings.failOpen && draft.threshold === gate.settings.threshold && draft.criteria === gate.settings.criteria;
  }
  function setSwitch(node, on, disabled) {
    node.setAttribute('aria-checked', String(on));
    node.disabled = Boolean(disabled);
  }
  function setOrigin(id, key) {
    var on = gate.overridden.indexOf(key) >= 0;
    var node = $(id);
    node.textContent = on ? tr('dashboard value') : tr('.env default');
    node.className = 'origin' + (on ? ' on' : '');
    node.title = on ? tr('.env default: {0}', String(gate.defaults[key]).slice(0, 120)) : '';
  }
  function renderGateForm() {
    var gemini = gate.mode === 'gemini';
    var available = gate.available;
    setSwitch($('g-enabled'), draft.enabled, !available);
    setSwitch($('g-failopen'), draft.failOpen, !available);
    $('g-threshold').value = String(draft.threshold);
    if (document.activeElement !== $('g-threshold-num')) $('g-threshold-num').value = draft.threshold.toFixed(2);
    $('g-threshold').disabled = !gemini;
    $('g-threshold-num').disabled = !gemini;
    if (document.activeElement !== $('g-criteria')) $('g-criteria').value = draft.criteria;
    $('g-criteria').disabled = !gemini;
    $('g-criteria-count').textContent = draft.criteria.length + ' / 2000';
    $('g-botname').textContent = gate.botName;
    ['enabled', 'threshold', 'failOpen', 'criteria'].forEach(function (k) { setOrigin('g-origin-' + k, k); });
    $('g-gemini-only').hidden = gemini || !available;
    $('g-unavailable').hidden = available;
    var dirty = !sameDraft();
    $('g-save').disabled = !available || !dirty;
    $('g-discard').disabled = !dirty;
    $('g-reset').disabled = !available || gate.overridden.length === 0;
    $('g-dirty').hidden = !dirty;
    $('g-mode').textContent = gate.mode === 'off' ? 'off' : gate.mode + (gate.model ? ' ' + gate.model : '');
    $('g-mode').className = 'pill ' + (!available ? '' : gate.settings.enabled ? 'ok' : 'warn');
    $('g-state').textContent = !available ? tr('not configured') : gate.settings.enabled ? tr('on') : tr('off');
    $('t-run').disabled = testing || !available || !gate.settings.enabled;
    $('t-note').textContent = !available ? tr('Set GEMINI_API_KEY or DECISION_API_URL to run a test.') : !gate.settings.enabled ? tr('The reply gate is off. Turn it on and save to run a test.') : tr('Calls the real decision API once with the saved settings. Nothing goes to Slack, Orca or the history.');
  }
  function renderSummary(sum) {
    setKpi('g-total', String(sum.total), tr('up to the last 100'));
    setKpi('g-passrate', pct(sum.passRate), tr('{0} passed', sum.pass));
    setKpi('g-skiprate', pct(sum.skipRate), tr('{0} skipped, {1} failed', sum.skip, sum.errors));
    setKpi('g-latency', sum.avgLatencyMs === null ? '-' : sum.avgLatencyMs + ' ms', tr('average response time'));
    setKpi('g-thr', sum.threshold === null ? '-' : fixed(sum.threshold), gate && gate.mode === 'http' ? tr('the http decider decides') : tr('passes when p is at or above this'));
  }
  function renderHistory(list) {
    var body = clear($('g-history'));
    if (!list.length) {
      body.appendChild(emptyRow(6, filter === 'all' ? tr('No verdicts yet') : tr('No verdicts with this result'), filter === 'all' ? tr('Follow-ups without a mention show up here. A restart clears them.') : tr('Try another filter.')));
      return;
    }
    list.forEach(function (x) {
      body.appendChild(el('tr', {}, [
        el('td', { class: 'num muted', title: stamp(x.at), text: clock(x.at) }),
        el('td', {}, [el('div', { text: x.senderName || x.senderId }), el('div', { class: 'sub', text: x.channelName ? '#' + x.channelName : x.channel })]),
        el('td', { class: 'msg', title: x.text }, [el('div', { text: x.text || tr('(empty message)') }), x.reason ? el('div', { class: 'sub mono', text: x.reason }) : null]),
        el('td', {}, [pCell(x.p, x.threshold)]),
        el('td', {}, [outcomePill(x.outcome)]),
        el('td', { class: 'num right', text: x.latencyMs + ' ms' })
      ]));
    });
  }
  function loadGate(keepDraft) {
    return Promise.all([api('GET', '/api/gate'), api('GET', '/api/gate/decisions?outcome=' + filter)]).then(function (r) {
      gate = r[0];
      if (!keepDraft || !draft || sameDraft()) draft = JSON.parse(JSON.stringify(gate.settings));
      renderGateForm();
      renderSummary(r[1].summary);
      renderHistory(r[1].decisions);
    });
  }
  $('g-enabled').addEventListener('click', function () { draft.enabled = !draft.enabled; renderGateForm(); });
  $('g-failopen').addEventListener('click', function () { draft.failOpen = !draft.failOpen; renderGateForm(); });
  $('g-threshold').addEventListener('input', function (ev) { draft.threshold = Math.round(Number(ev.target.value) * 100) / 100; renderGateForm(); });
  $('g-threshold-num').addEventListener('change', function (ev) {
    var n = Number(ev.target.value);
    if (!isFinite(n) || n < 0 || n > 1) { toast(tr('The threshold must be from 0.00 to 1.00'), 'bad'); renderGateForm(); return; }
    draft.threshold = Math.round(n * 100) / 100;
    renderGateForm();
  });
  $('g-criteria').addEventListener('input', function (ev) { draft.criteria = ev.target.value; renderGateForm(); });
  $('g-discard').addEventListener('click', function () { draft = JSON.parse(JSON.stringify(gate.settings)); $('g-criteria').value = draft.criteria; renderGateForm(); });
  $('g-save').addEventListener('click', function () {
    var patch = {};
    ['enabled', 'failOpen', 'threshold', 'criteria'].forEach(function (k) {
      if (draft[k] !== gate.settings[k]) patch[k] = k === 'criteria' ? draft.criteria.trim() : draft[k];
    });
    if (gate.mode !== 'gemini') { delete patch.threshold; delete patch.criteria; }
    $('g-save').disabled = true;
    api('PUT', '/api/gate', patch).then(function (res) {
      gate.settings = res.settings; gate.overridden = res.overridden;
      draft = JSON.parse(JSON.stringify(res.settings));
      $('g-criteria').value = draft.criteria;
      toast(tr('Saved. The next message uses it'));
      loadGate(false); loadStatus();
    }, function (err) { toast(err.message, 'bad'); renderGateForm(); });
  });
  $('g-reset').addEventListener('click', function () {
    if (!confirm(tr('Remove every reply gate change made here and go back to the .env defaults?'))) return;
    api('POST', '/api/gate/reset', {}).then(function () {
      draft = null;
      toast(tr('Back to the .env defaults'));
      loadGate(false); loadStatus();
    }, function (err) { toast(err.message, 'bad'); });
  });
  document.querySelectorAll('[data-filter]').forEach(function (b) {
    b.addEventListener('click', function () {
      filter = b.getAttribute('data-filter');
      document.querySelectorAll('[data-filter]').forEach(function (x) { x.setAttribute('aria-pressed', String(x === b)); });
      loadGate(true);
    });
  });

  $('t-form').addEventListener('submit', function (ev) {
    ev.preventDefault();
    var text = $('t-text').value.trim();
    if (!text) { toast(tr('Enter a message'), 'warn'); return; }
    var btn = $('t-run');
    testing = true;
    btn.disabled = true;
    btn.textContent = tr('Asking...');
    api('POST', '/api/gate/test', { senderName: $('t-sender').value.trim(), text: text, context: $('t-context').value }).then(function (r) {
      var box = clear($('t-result'));
      box.hidden = false;
      var verdict = r.outcome === 'pass' || r.outcome === 'fail-open' ? tr('Goes to the bot') : tr('Does not go to the bot');
      box.appendChild(el('div', { class: 'spread' }, [
        el('div', {}, [el('div', { class: 'label', text: tr('p (probability of yes)') }), el('div', { class: 'big', text: r.p === null ? '-' : r.p.toFixed(3) })]),
        el('div', { class: 'row' }, [outcomePill(r.outcome), el('span', { class: 'num muted', text: r.latencyMs + ' ms' })])
      ]));
      if (r.p !== null || r.threshold !== null) {
        box.appendChild(gauge(r.p, r.threshold, true));
        box.appendChild(el('div', { class: 'scale' }, [el('span', { text: '0.00' }), el('span', { text: r.threshold === null ? '' : 'threshold ' + fixed(r.threshold) }), el('span', { text: '1.00' })]));
      }
      box.appendChild(el('div', { class: 'muted', text: verdict + (r.reason ? ' (' + r.reason + ')' : '') + (r.error ? ' (' + tr('failed: {0}', r.error) + ')' : '') }));
    }, function (err) { toast(err.message, 'bad'); }).then(function () {
      testing = false;
      btn.textContent = tr('Run test');
      btn.disabled = !gate || !gate.available || !gate.settings.enabled;
    });
  });

  // Who can ask
  var TYPE = { user: tr('person'), bot: tr('bot'), app: tr('app') };
  function loadAllow() {
    return api('GET', '/api/whitelist').then(function (data) {
      var envN = data.entries.filter(function (e) { return e.source === 'env'; }).length;
      $('a-count').textContent = tr('{0} in all, .env {1}, dashboard {2}', data.entries.length, envN, data.entries.length - envN);
      var box = clear($('allow-list'));
      if (!data.entries.length) box.appendChild(empty(tr('Nobody yet'), tr('Search on the right or add an ID.')));
      data.entries.forEach(function (e) {
        var title = e.name || e.label || e.id;
        var sub = [e.id, e.label && e.label !== title ? e.label : null].filter(Boolean).join(', ');
        var action = e.source === 'env'
          ? el('span', { class: 'pill plain', title: tr('Remove it from ALLOWED_SLACK_*_IDS in .env and restart'), text: tr('fixed in .env') })
          : el('button', { class: 'btn sm ghost danger', text: tr('Remove'), onclick: function () {
              if (!confirm(tr('Remove {0} from the list?', title + ' (' + e.id + ')'))) return;
              api('DELETE', '/api/whitelist', { type: e.type, id: e.id }).then(function () { toast(tr('Removed {0}', title)); loadAllow(); loadStatus(); search(); }, function (err) { toast(err.message, 'bad'); });
            } });
        box.appendChild(el('div', { class: 'person' + (e.source === 'env' ? ' env' : '') }, [
          el('div', { class: 'avatar ' + e.type, text: initials(title), 'aria-hidden': 'true' }),
          el('div', { class: 'grow' }, [el('div', { class: 'name', text: title }), el('div', { class: 'id', text: sub })]),
          el('span', { class: 'pill ' + (e.type === 'user' ? 'accent' : e.type === 'bot' ? 'warn' : 'ok'), text: TYPE[e.type] }),
          e.source === 'dashboard' ? el('span', { class: 'pill plain accent', text: tr('dashboard') }) : null,
          action
        ]));
      });
    });
  }
  function add(type, id, label) {
    return api('POST', '/api/whitelist', { type: type, id: id, label: label || undefined }).then(function () {
      toast(tr('Added {0}', label || id));
      loadAllow(); loadStatus(); search();
      return true;
    }, function (err) { toast(err.message, 'bad'); return false; });
  }
  var searchTimer = null;
  var searchLoaded = false;
  function search() {
    searchLoaded = true;
    var q = $('q').value;
    var box = $('results');
    return api('GET', '/api/directory?q=' + encodeURIComponent(q)).then(function (data) {
      clear(box);
      $('dir-note').textContent = data.total > data.users.length ? tr('{0} of {1}', data.users.length, data.total) : tr('{0} found', data.total);
      if (!data.users.length) box.appendChild(empty(tr('No match'), tr('Try a name, a display name or a U... ID.')));
      data.users.forEach(function (u) {
        var name = u.displayName || u.realName || u.name;
        var buttons = [];
        if (u.listed) buttons.push(el('span', { class: 'pill ok', text: tr('added') }));
        else buttons.push(el('button', { class: 'btn sm primary', text: tr('Add'), onclick: function () { add('user', u.id, name); } }));
        if (u.isBot && u.appId && u.appListed) buttons.push(el('span', { class: 'pill ok', text: tr('app added') }));
        else if (u.isBot && u.appId) buttons.push(el('button', { class: 'btn sm', text: tr('Add as app'), title: tr('Every message this app posts ({0})', u.appId), onclick: function () { add('app', u.appId, name); } }));
        box.appendChild(el('div', { class: 'person' }, [
          el('div', { class: 'avatar ' + (u.isBot ? 'bot' : 'user'), text: initials(name), 'aria-hidden': 'true' }),
          el('div', { class: 'grow' }, [el('div', { class: 'name', text: name }), el('div', { class: 'id', text: [u.id, '@' + u.name, u.isBot ? tr('bot') : null].filter(Boolean).join(', ') })]),
          el('div', { class: 'row' }, buttons)
        ]));
      });
    }, function (err) {
      clear(box);
      $('dir-note').textContent = '';
      box.appendChild(empty(tr('Could not load the Slack directory ({0})', err.message), tr('Without the users:read scope, enter an ID below.')));
    });
  }
  $('q').addEventListener('input', function () { clearTimeout(searchTimer); searchTimer = setTimeout(search, 250); });
  $('manual').addEventListener('submit', function (ev) {
    ev.preventDefault();
    var f = ev.target.elements;
    add(f.etype.value, f.eid.value.trim(), f.elabel.value.trim()).then(function (ok) { if (ok) { f.eid.value = ''; f.elabel.value = ''; } });
  });

  // Threads
  function loadThreads() {
    return api('GET', '/api/threads').then(function (data) {
      var body = clear($('threads'));
      if (!data.threads.length) body.appendChild(emptyRow(4, tr('No followed threads'), tr('@mention the bot in a channel and it follows that thread.')));
      data.threads.forEach(function (t) {
        var where = el('td', {}, [el('div', { text: t.channelName ? '#' + t.channelName : t.channel }), el('div', { class: 'sub mono', text: t.channel + ' ' + t.threadTs })]);
        var open = t.link ? el('a', { class: 'btn sm ghost', href: t.link, target: '_blank', rel: 'noopener noreferrer', text: tr('Open in Slack') }) : null;
        body.appendChild(el('tr', {}, [
          where,
          el('td', { class: 'num muted', text: stamp(Number(t.threadTs.split('.')[0]) * 1000) }),
          el('td', { class: 'num muted', title: stamp(t.updatedAt), text: ago(t.updatedAt) }),
          el('td', { class: 'right' }, [el('div', { class: 'row' }, [open, el('button', { class: 'btn sm danger', text: tr('Leave'), onclick: function () {
            if (!confirm(tr('Leave this thread? An @mention brings the bot back.'))) return;
            api('POST', '/api/threads/leave', { channel: t.channel, threadTs: t.threadTs }).then(function () { toast(tr('Left the thread')); loadThreads(); loadStatus(); }, function (err) { toast(err.message, 'bad'); });
          } })])])
        ]));
      });
    });
  }

  // Events
  function loadEvents() {
    return api('GET', '/api/events?limit=50').then(function (data) {
      var body = clear($('events'));
      if (!data.events.length) body.appendChild(emptyRow(5, tr('No events yet'), tr('A restart clears this list.')));
      data.events.forEach(function (e) {
        var sender = el('td', {}, [el('div', { text: e.senderName || e.senderId }), el('div', { class: 'sub mono', text: e.senderId })]);
        if (e.result === 'ignored' && e.reason === 'sender not on the allowlist' && /^[UWBA]/.test(e.senderId)) {
          var type = /^[UW]/.test(e.senderId) ? 'user' : e.senderId[0] === 'B' ? 'bot' : 'app';
          sender.appendChild(el('button', { class: 'btn sm', text: tr('Allow'), onclick: function () { add(type, e.senderId, e.senderName || ''); loadEvents(); } }));
        }
        body.appendChild(el('tr', {}, [
          el('td', { class: 'num muted', title: stamp(e.at), text: clock(e.at) }),
          el('td', {}, [el('div', { text: e.channelName ? '#' + e.channelName : e.channel }), el('div', { class: 'sub mono', text: e.channel })]),
          sender,
          el('td', {}, [eventPill(e.result)]),
          el('td', { class: 'mono muted', text: e.reason || '' })
        ]));
      });
    });
  }

  function load(name) {
    var job = name === 'overview' ? loadOverview()
      : name === 'gate' ? Promise.all([loadStatus(), loadGate(true)])
      : name === 'allow' ? Promise.all([loadStatus(), loadAllow(), searchLoaded ? null : search()])
      : name === 'threads' ? Promise.all([loadStatus(), loadThreads()])
      : Promise.all([loadStatus(), loadEvents()]);
    return job.catch(function (err) { toast(err.message, 'bad'); });
  }
  $('refresh').addEventListener('click', function () { load(view).then(function () { toast(tr('Refreshed')); }); });
  if (!key) $('conn-text').textContent = tr('Not opened with its link');
  show(location.hash.slice(1));
  setInterval(function () {
    if (document.hidden || !key) return;
    if (view === 'allow') { loadStatus().catch(function () {}); return; }
    load(view);
  }, 10000);
`

const ICON = (d: string) =>
  `<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="${d}"/></svg>`

const BODY = `
<div class="shell">
  <aside class="sidebar">
    <div class="brand">
      <div class="logo" aria-hidden="true">O</div>
      <div>
        <div class="brand-name">orca-slack</div>
        <div class="brand-sub"><span id="conn-dot" class="dot"></span><span id="conn-text">[[Connecting]]</span></div>
      </div>
    </div>
    <nav class="nav" aria-label="[[Tabs]]">
      <div class="nav-label">Console</div>
      <button data-view="overview">${ICON('M4 4h7v7H4zM13 4h7v4h-7zM13 10h7v10h-7zM4 13h7v7H4z')}[[Overview]]</button>
      <button data-view="gate">${ICON('M4 6h10M18 6h2M4 12h4M12 12h8M4 18h12M20 18h0M14 4v4M8 10v4M16 16v4')}[[Reply gate]]<span class="count" id="count-gate"></span></button>
      <button data-view="allow">${ICON('M9 11a4 4 0 1 0 0-8a4 4 0 1 0 0 8zM2 21c0-4 3-6 7-6s7 2 7 6M17 8h5M19.5 5.5v5')}[[Who can ask]]<span class="count" id="count-allow"></span></button>
      <button data-view="threads">${ICON('M4 5h16v10H9l-5 4z')}[[Threads]]<span class="count" id="count-threads"></span></button>
      <button data-view="events">${ICON('M3 12h4l3-8l4 16l3-8h4')}[[Events]]</button>
    </nav>
    <div class="side-foot">
      <div class="seg" role="group" aria-label="[[Theme]]">
        <button data-theme-choice="dark" aria-pressed="true">${ICON('M20 14.5A8 8 0 1 1 9.5 4a6.5 6.5 0 0 0 10.5 10.5z')}Dark</button>
        <button data-theme-choice="light" aria-pressed="false">${ICON('M12 8a4 4 0 1 0 0 8a4 4 0 1 0 0-8zM12 2v2M12 20v2M4.9 4.9l1.4 1.4M17.7 17.7l1.4 1.4M2 12h2M20 12h2M4.9 19.1l1.4-1.4M17.7 6.3l1.4-1.4')}Light</button>
      </div>
    </div>
  </aside>

  <main>
    <div class="page-head">
      <div><h1 id="page-title">Overview</h1><p id="page-sub"></p></div>
      <button class="btn" id="refresh">${ICON('M20 11a8 8 0 1 0-2.3 5.7M20 4v7h-7')}[[Refresh]]</button>
    </div>

    <section id="view-overview" class="stack">
      <div class="kpis">
        <div class="kpi" id="o-bot"><div class="k">[[Bot]]</div><div class="v">-</div><div class="s"></div></div>
        <div class="kpi" id="o-gate"><div class="k">[[Reply gate]]</div><div class="v">-</div><div class="s"></div></div>
        <div class="kpi" id="o-pass"><div class="k">[[Gate pass rate]]</div><div class="v">-</div><div class="s"></div></div>
        <div class="kpi" id="o-threads"><div class="k">[[Threads]]</div><div class="v">-</div><div class="s"></div></div>
        <div class="kpi" id="o-allow"><div class="k">[[Who can ask]]</div><div class="v">-</div><div class="s"></div></div>
      </div>
      <div class="grid-2">
        <div class="card">
          <div class="card-head"><h2>[[Recent gate verdicts]]</h2><a href="#gate" class="btn sm ghost">[[See all]]</a></div>
          <div class="table-wrap"><table>
            <thead><tr><th>[[Time]]</th><th>[[Message]]</th><th>p / threshold</th><th class="right">[[Result]]</th></tr></thead>
            <tbody id="o-decisions"></tbody>
          </table></div>
        </div>
        <div class="card">
          <div class="card-head"><h2>[[Recent events]]</h2><a href="#events" class="btn sm ghost">[[See all]]</a></div>
          <div class="table-wrap"><table>
            <thead><tr><th>[[Time]]</th><th>[[Sender]]</th><th class="right">[[Result]]</th></tr></thead>
            <tbody id="o-events"></tbody>
          </table></div>
        </div>
      </div>
    </section>

    <section id="view-gate" class="stack" hidden>
      <div class="kpis">
        <div class="kpi" id="g-total"><div class="k">[[Verdicts]]</div><div class="v">-</div><div class="s"></div></div>
        <div class="kpi" id="g-passrate"><div class="k">[[Pass rate]]</div><div class="v">-</div><div class="s"></div></div>
        <div class="kpi" id="g-skiprate"><div class="k">[[Skip rate]]</div><div class="v">-</div><div class="s"></div></div>
        <div class="kpi" id="g-latency"><div class="k">[[Average latency]]</div><div class="v">-</div><div class="s"></div></div>
        <div class="kpi" id="g-thr"><div class="k">[[Current threshold]]</div><div class="v">-</div><div class="s"></div></div>
      </div>
      <div class="grid-gate">
        <div class="card">
          <div class="card-head">
            <h2>[[Settings]] <span class="pill" id="g-mode">-</span></h2>
            <div class="row"><span class="pill plain warn" id="g-dirty" hidden>[[not saved]]</span><span class="sub" id="g-state"></span></div>
          </div>
          <div class="card-body">
            <p class="hint" id="g-unavailable" hidden>[[The gate is off: no GEMINI_API_KEY or DECISION_API_URL. Set one in .env and restart to control it here.]]</p>
            <p class="hint" id="g-gemini-only" hidden>[[An http decider decides by itself; the threshold and the question are for the Gemini gate only.]]</p>
            <div class="setting">
              <div class="t" id="g-l-enabled">[[Use the reply gate]] <span class="origin" id="g-origin-enabled"></span></div>
              <button class="switch" id="g-enabled" role="switch" aria-checked="false" aria-labelledby="g-l-enabled" aria-describedby="g-d-enabled"></button>
              <div class="d" id="g-d-enabled">[[When off, every follow-up in a followed thread goes to the bot.]]</div>
            </div>
            <div class="setting block">
              <div class="spread"><div class="t">Threshold <span class="origin" id="g-origin-threshold"></span></div></div>
              <div class="d">[[A follow-up goes to the bot when p, the probability of yes, is at or above this.]]</div>
              <div class="slider-row">
                <input type="range" id="g-threshold" min="0" max="1" step="0.01" aria-label="Threshold">
                <input type="number" class="input num mono" id="g-threshold-num" min="0" max="1" step="0.01" aria-label="[[Threshold value]]">
              </div>
            </div>
            <div class="setting">
              <div class="t" id="g-l-failopen">Fail-open <span class="origin" id="g-origin-failOpen"></span></div>
              <button class="switch" id="g-failopen" role="switch" aria-checked="false" aria-labelledby="g-l-failopen" aria-describedby="g-d-failopen"></button>
              <div class="d" id="g-d-failopen">[[When the decision API fails or times out: on relays the message, off drops it.]]</div>
            </div>
            <div class="setting block">
              <div class="spread"><div class="t">[[Question]] <span class="origin" id="g-origin-criteria"></span></div><span class="hint num" id="g-criteria-count"></span></div>
              <div class="d">[[The yes/no question for Gemini.]] <code>{botName}</code> = <code id="g-botname">bot</code></div>
              <textarea class="input" id="g-criteria" rows="5" maxlength="2000" aria-label="[[Question]]"></textarea>
            </div>
            <div class="spread">
              <button class="btn ghost" id="g-reset" title="[[Remove the dashboard values]]">[[Reset to .env defaults]]</button>
              <div class="row"><button class="btn ghost" id="g-discard">[[Discard]]</button><button class="btn primary" id="g-save">[[Save]]</button></div>
            </div>
          </div>
        </div>
        <div class="card">
          <div class="card-head"><h2>[[Test a message]] <span class="pill plain accent">dry-run</span></h2></div>
          <div class="card-body">
            <form id="t-form" class="stack">
              <div class="field"><label for="t-sender">[[Sender]]</label><input class="input" id="t-sender" maxlength="80" placeholder="Alice" autocomplete="off"></div>
              <div class="field"><label for="t-text">[[Message]]</label><textarea class="input" id="t-text" rows="3" maxlength="1000" placeholder="[[Can someone look at this?]]"></textarea></div>
              <div class="field"><label for="t-context">[[Conversation before it (optional)]]</label><textarea class="input mono" id="t-context" rows="3" maxlength="2000" placeholder="[[Bob: the deploy is done&#10;Alice: thanks]]"></textarea><div class="hint">[[One message per line, as name: text. The last 20 lines are used.]]</div></div>
              <div class="spread"><span class="hint grow" id="t-note"></span><button class="btn primary" id="t-run" type="submit">[[Run test]]</button></div>
              <div class="result" id="t-result" hidden aria-live="polite"></div>
            </form>
          </div>
        </div>
      </div>
      <div class="card">
        <div class="card-head">
          <h2>[[Verdict history]] <span class="sub">[[last 100, in memory only]]</span></h2>
          <div class="seg" role="group" aria-label="[[Filter by result]]">
            <button data-filter="all" aria-pressed="true">[[All]]</button>
            <button data-filter="pass" aria-pressed="false">[[Passed]]</button>
            <button data-filter="skip" aria-pressed="false">[[Skipped]]</button>
            <button data-filter="error" aria-pressed="false">[[Failed]]</button>
          </div>
        </div>
        <div class="table-wrap"><table>
          <thead><tr><th>[[Time]]</th><th>[[Sender]]</th><th>[[Message]]</th><th>p / threshold</th><th>[[Result]]</th><th class="right">[[Latency]]</th></tr></thead>
          <tbody id="g-history"></tbody>
        </table></div>
      </div>
    </section>

    <section id="view-allow" class="grid-2" hidden>
      <div class="card">
        <div class="card-head"><h2>[[Allowlist]]</h2><span class="sub" id="a-count"></span></div>
        <div class="people" id="allow-list"></div>
        <div class="card-body"><p class="hint">[[Entries from ALLOWED_SLACK_*_IDS in .env are fixed and cannot be removed here. The bot itself is always blocked.]]</p></div>
      </div>
      <div class="stack">
        <div class="card">
          <div class="card-head"><h2>[[Find in the workspace]]</h2><span class="sub num" id="dir-note"></span></div>
          <div class="card-body">
            <div class="search">${ICON('M11 4a7 7 0 1 0 0 14a7 7 0 1 0 0-14zM20 20l-4-4').replace('<svg ', '<svg class="icon" ')}<input id="q" class="input" type="search" placeholder="[[Name, display name or U... ID]]" autocomplete="off" aria-label="[[Search the workspace]]"></div>
          </div>
          <div class="people results" id="results"></div>
        </div>
        <div class="card">
          <div class="card-head"><h2>[[Add by ID]]</h2></div>
          <div class="card-body">
            <form id="manual" class="stack">
              <div class="row">
                <select name="etype" class="input" aria-label="[[Type]]">
                  <option value="user">[[Person]] (U..., W...)</option>
                  <option value="bot">[[Bot]] (B...)</option>
                  <option value="app">[[App]] (A...)</option>
                </select>
              </div>
              <div class="row">
                <input name="eid" class="input mono grow" placeholder="U0123ABCD" required pattern="[A-Za-z0-9]+" maxlength="22" aria-label="ID">
                <input name="elabel" class="input grow" placeholder="[[Label (optional)]]" maxlength="80" aria-label="[[Label]]">
                <button class="btn primary" type="submit">[[Add]]</button>
              </div>
              <p class="hint">[[Member ID: Copy member ID in the more menu of a Slack profile. App ID: the Basic Information page of the app.]]</p>
            </form>
          </div>
        </div>
      </div>
    </section>

    <section id="view-threads" class="stack" hidden>
      <div class="card">
        <div class="table-wrap"><table>
          <thead><tr><th>[[Thread]]</th><th>[[Started]]</th><th>[[Last activity]]</th><th class="right"></th></tr></thead>
          <tbody id="threads"></tbody>
        </table></div>
      </div>
    </section>

    <section id="view-events" class="stack" hidden>
      <div class="card">
        <div class="table-wrap"><table>
          <thead><tr><th>[[Time]]</th><th>[[Channel]]</th><th>[[Sender]]</th><th>[[Result]]</th><th>[[Reason]]</th></tr></thead>
          <tbody id="events"></tbody>
        </table></div>
      </div>
    </section>
  </main>
</div>
<div class="toasts" id="toasts" aria-live="polite"></div>
`

const sha256 = (text: string) => `'sha256-${createHash('sha256').update(text, 'utf8').digest('base64')}'`

/** The whole UI; inline style and script are allowed by hash only. */
export function dashboardPage(language: Language = 'en'): { html: string; csp: string } {
  const words: Record<string, string> = language === 'ko' ? DASHBOARD_KO : {}
  const script = `(function () {\nvar L = ${JSON.stringify(words)};${SCRIPT}})();\n`
  const body = BODY.replace(/\[\[(.+?)\]\]/g, (_, text: string) => words[text] ?? text)
  const html = `<!doctype html>
<html lang="${language}">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<meta name="color-scheme" content="dark light">
<title>orca-slack</title>
<style>${STYLE}</style>
</head>
<body>${body}<script>${script}</script>
</body>
</html>
`
  const csp = [
    "default-src 'none'",
    `script-src ${sha256(script)}`,
    `style-src ${sha256(STYLE)}`,
    "connect-src 'self'",
    "img-src 'self'",
    "base-uri 'none'",
    "form-action 'none'",
    "frame-ancestors 'none'"
  ].join('; ')
  return { html, csp }
}

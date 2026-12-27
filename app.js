/* ============================================================
   LIC Manager — Application Logic
   ============================================================ */

// ---------- CONFIG ----------
// GOOGLE_CLIENT_ID is loaded from .env at startup (see loadEnv).
let GOOGLE_CLIENT_ID = '';
const DRIVE_FILE_NAME = 'LIC-Policies/data.json';
const DRIVE_SCOPE = 'https://www.googleapis.com/auth/drive.file';
const STORAGE_KEY = 'lic-manager-records';
const THEME_KEY = 'lic-manager-theme';
const TOKEN_KEY = 'lic-manager-gtoken';
const APP_VERSION = '1.0.0';

// ---------- STATE ----------
let records = [];
let currentView = 'home';
let editingId = null;
let googleToken = null;
let midnightTimer = null;

/** Parse a simple KEY=VALUE .env text (no export, no multiline). */
function parseEnvText(text) {
  const out = {};
  for (const line of String(text).split(/\r?\n/)) {
    const trimmed = line.trim();
    if (!trimmed || trimmed.startsWith('#')) continue;
    const eq = trimmed.indexOf('=');
    if (eq === -1) continue;
    const key = trimmed.slice(0, eq).trim();
    let val = trimmed.slice(eq + 1).trim();
    if (
      (val.startsWith('"') && val.endsWith('"')) ||
      (val.startsWith("'") && val.endsWith("'"))
    ) {
      val = val.slice(1, -1);
    }
    out[key] = val;
  }
  return out;
}

/** Load GOOGLE_CLIENT_ID from ./.env (served as a static file). */
async function loadEnv() {
  try {
    const res = await fetch('./.env', { cache: 'no-store' });
    if (!res.ok) throw new Error('HTTP ' + res.status);
    const env = parseEnvText(await res.text());
    if (env.GOOGLE_CLIENT_ID) {
      GOOGLE_CLIENT_ID = env.GOOGLE_CLIENT_ID.trim();
    }
  } catch (err) {
    console.warn('Could not load .env — set GOOGLE_CLIENT_ID in .env for Drive sync.', err);
  }
}

// ---------- UTILITIES ----------
function uid() {
  return 'p_' + Date.now().toString(36) + Math.random().toString(36).slice(2, 9);
}

function todayMidnight() {
  const d = new Date();
  d.setHours(0, 0, 0, 0);
  return d;
}

function parseDate(str) {
  // Accepts dd/mm/yyyy or yyyy-mm-dd
  if (!str) return null;
  str = String(str).trim();
  let y, m, d;
  if (/^\d{4}-\d{2}-\d{2}$/.test(str)) {
    [y, m, d] = str.split('-').map(Number);
  } else if (/^\d{1,2}\/\d{1,2}\/\d{4}$/.test(str)) {
    const parts = str.split('/').map(Number);
    d = parts[0];
    m = parts[1];
    y = parts[2];
  } else {
    return null;
  }
  const dt = new Date(y, m - 1, d);
  if (dt.getFullYear() !== y || dt.getMonth() !== m - 1 || dt.getDate() !== d) return null;
  dt.setHours(0, 0, 0, 0);
  return dt;
}

function formatDate(dt) {
  if (!dt) return '';
  const d = dt instanceof Date ? dt : parseDate(dt);
  if (!d) return '';
  const dd = String(d.getDate()).padStart(2, '0');
  const mm = String(d.getMonth() + 1).padStart(2, '0');
  const yyyy = d.getFullYear();
  return `${dd}/${mm}/${yyyy}`;
}

function toISODate(dt) {
  const d = dt instanceof Date ? dt : parseDate(dt);
  if (!d) return '';
  const yyyy = d.getFullYear();
  const mm = String(d.getMonth() + 1).padStart(2, '0');
  const dd = String(d.getDate()).padStart(2, '0');
  return `${yyyy}-${mm}-${dd}`;
}

function addMonths(date, months) {
  const d = new Date(date.getTime());
  const day = d.getDate();
  d.setMonth(d.getMonth() + months);
  // Handle month overflow (e.g. Jan 31 + 1 month)
  if (d.getDate() !== day) {
    d.setDate(0);
  }
  d.setHours(0, 0, 0, 0);
  return d;
}

function daysBetween(a, b) {
  // a and b are Date at midnight
  return Math.round((b - a) / 86400000);
}

function formatAmount(n) {
  if (n == null || isNaN(n)) return '₹0.00';
  return '₹' + Number(n).toFixed(2);
}

function loadRecords() {
  try {
    const raw = localStorage.getItem(STORAGE_KEY);
    records = raw ? JSON.parse(raw) : [];
    if (!Array.isArray(records)) records = [];
  } catch {
    records = [];
  }
}

function saveRecords() {
  localStorage.setItem(STORAGE_KEY, JSON.stringify(records));
}

// ---------- STATUS MACHINE ----------
function deriveStatus(record) {
  if (record.paid === true) return 'Paid';
  const D = parseDate(record.dueDate);
  if (!D) return 'none';
  const T = todayMidnight();
  const diff = daysBetween(D, T); // positive if T is after D
  if (diff < 0) return 'none'; // T < D
  if (diff < 7) return 'Pending'; // T >= D && T < D+7
  return 'Defaulter'; // T >= D+7
}

function isDueSoon(record) {
  if (record.paid) return false;
  const D = parseDate(record.dueDate);
  if (!D) return false;
  const T = todayMidnight();
  const diff = daysBetween(D, T); // negative if due in future
  // T >= D-2 && T <= D  =>  diff between -2 and 0 inclusive
  return diff >= -2 && diff <= 0;
}

function isPending(record) {
  return deriveStatus(record) === 'Pending';
}

function isDefaulter(record) {
  return deriveStatus(record) === 'Defaulter';
}

function advanceDueDate(record) {
  const D = parseDate(record.dueDate);
  if (!D) return record.dueDate;
  let months = 1;
  switch (record.mode) {
    case 'Monthly': months = 1; break;
    case '3 Months': months = 3; break;
    case 'Half-Yearly': months = 6; break;
    case 'Yearly': months = 12; break;
  }
  return formatDate(addMonths(D, months));
}

// ---------- THEME ----------
function getPreferredTheme() {
  const stored = localStorage.getItem(THEME_KEY) || 'auto';
  return stored;
}

function resolveTheme(pref) {
  if (pref === 'light') return 'light';
  if (pref === 'dark') return 'dark';
  return window.matchMedia('(prefers-color-scheme: dark)').matches ? 'dark' : 'light';
}

function applyTheme(pref) {
  const resolved = resolveTheme(pref);
  document.documentElement.setAttribute('data-theme', resolved);
  const meta = document.querySelector('meta[name="theme-color"]');
  if (meta) {
    meta.setAttribute('content', resolved === 'dark' ? '#0b0f14' : '#f4f6f9');
  }
  // Update theme buttons
  document.querySelectorAll('.theme-btn').forEach((btn) => {
    btn.classList.toggle('active', btn.dataset.theme === pref);
  });
}

function setTheme(pref) {
  localStorage.setItem(THEME_KEY, pref);
  applyTheme(pref);
}

// ---------- TOAST ----------
function showToast(msg, type = 'info') {
  const container = document.getElementById('toast-container');
  const el = document.createElement('div');
  el.className = 'toast' + (type === 'error' ? ' error' : type === 'success' ? ' success' : '');
  el.textContent = msg;
  container.appendChild(el);
  setTimeout(() => {
    el.style.opacity = '0';
    el.style.transition = 'opacity 200ms';
    setTimeout(() => el.remove(), 220);
  }, 2800);
}

// ---------- SVG ICONS (inline helpers) ----------
const icons = {
  home: `<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M3 10.5L12 3l9 7.5"/><path d="M5 9.5V20h14V9.5"/></svg>`,
  search: `<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><circle cx="11" cy="11" r="7"/><path d="M21 21l-4.3-4.3"/></svg>`,
  plus: `<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.5" stroke-linecap="round"><path d="M12 5v14M5 12h14"/></svg>`,
  data: `<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><rect x="3" y="3" width="7" height="7" rx="1"/><rect x="14" y="3" width="7" height="7" rx="1"/><rect x="3" y="14" width="7" height="7" rx="1"/><rect x="14" y="14" width="7" height="7" rx="1"/></svg>`,
  settings: `<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><circle cx="12" cy="12" r="3"/><path d="M12 1v2M12 21v2M4.22 4.22l1.42 1.42M18.36 18.36l1.42 1.42M1 12h2M21 12h2M4.22 19.78l1.42-1.42M18.36 5.64l1.42-1.42"/></svg>`,
  cloud: `<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M18 10h-1.26A8 8 0 1 0 9 20h9a5 5 0 0 0 0-10z"/></svg>`,
  close: `<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round"><path d="M18 6L6 18M6 6l12 12"/></svg>`,
  chevron: `<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M6 9l6 6 6-6"/></svg>`,
  check: `<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M20 6L9 17l-5-5"/></svg>`,
  trash: `<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M3 6h18M8 6V4h8v2M19 6l-1 14H6L5 6"/></svg>`,
  edit: `<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M12 20h9"/><path d="M16.5 3.5a2.12 2.12 0 0 1 3 3L7 19l-4 1 1-4 12.5-12.5z"/></svg>`,
  empty: `<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.5" stroke-linecap="round" stroke-linejoin="round"><circle cx="12" cy="12" r="9"/><path d="M8 12h8"/><path d="M12 8v8" opacity="0"/></svg>`,
  brand: `<svg viewBox="0 0 28 28" fill="none"><rect width="28" height="28" rx="7" fill="currentColor" opacity="0.15"/><path d="M7 18V9h3.2l3.6 7.2L17.4 9H20.6v9h-2.4v-5.4L15.4 18h-2.2l-2.8-5.4V18H7z" fill="currentColor"/><circle cx="22" cy="8" r="2.5" fill="#f5a623"/></svg>`
};

// ---------- RENDER HELPERS ----------
function chipHTML(status) {
  if (status === 'Pending') return `<span class="chip chip-pending">Pending</span>`;
  if (status === 'Defaulter') return `<span class="chip chip-defaulter">Defaulter</span>`;
  if (status === 'Paid') return `<span class="chip chip-paid">Paid</span>`;
  return '';
}

function homeCardHTML(r) {
  return `
    <div class="policy-card" data-id="${r.id}" role="button" tabindex="0">
      <div class="row-top">
        <span class="name">${escapeHtml(r.name)}</span>
        <span class="amount">${formatAmount(r.amount)}</span>
      </div>
      <div class="row-meta">
        <span>${escapeHtml(r.policyNumber)}</span>
        <span>+91 ${escapeHtml(r.phone)}</span>
      </div>
    </div>`;
}

function dataCardHTML(r) {
  const status = deriveStatus(r);
  return `
    <div class="policy-card" data-id="${r.id}" role="button" tabindex="0">
      <div class="row-top">
        <span class="name">${escapeHtml(r.name)}</span>
        ${chipHTML(status)}
      </div>
      <div class="row-meta">
        <span>${escapeHtml(r.policyNumber)}</span>
        <span>${escapeHtml(r.mode)}</span>
        <span>Due ${formatDate(r.dueDate)}</span>
        <span class="amount">${formatAmount(r.amount)}</span>
      </div>
    </div>`;
}

function escapeHtml(s) {
  if (s == null) return '';
  return String(s)
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;');
}

// ---------- VIEWS ----------
function renderHome() {
  const dueSoon = records.filter(isDueSoon);
  const pending = records.filter(isPending);
  const defaulters = records.filter(isDefaulter);

  const el = document.getElementById('view-home');
  const today = formatDate(todayMidnight());

  let html = `
    <div class="topbar-meta" style="margin-bottom:16px;display:flex;align-items:center;justify-content:space-between;">
      <div>
        <div class="label">Today</div>
        <div class="date">${today}</div>
      </div>
      <button class="btn-sync" id="btn-sync-home" aria-label="Sync with Google Drive">
        ${icons.cloud} Sync
      </button>
    </div>`;

  if (dueSoon.length === 0 && pending.length === 0 && defaulters.length === 0) {
    html += `
      <div class="empty-state">
        ${icons.empty}
        <p>All clear — nothing due right now</p>
      </div>`;
  } else {
    html += buildSection('Due within 2 days', 'due-soon', dueSoon);
    html += buildSection('Pending', 'pending', pending);
    html += buildSection('Defaulter', 'defaulter', defaulters);
  }

  el.innerHTML = html;

  // Bind section toggles
  el.querySelectorAll('.section-header').forEach((hdr) => {
    hdr.addEventListener('click', () => {
      hdr.closest('.section').classList.toggle('collapsed');
    });
  });

  // Bind cards
  el.querySelectorAll('.policy-card').forEach((card) => {
    card.addEventListener('click', () => openDetail(card.dataset.id));
    card.addEventListener('keydown', (e) => {
      if (e.key === 'Enter' || e.key === ' ') {
        e.preventDefault();
        openDetail(card.dataset.id);
      }
    });
  });

  document.getElementById('btn-sync-home')?.addEventListener('click', () => doSync());
}

function buildSection(title, cls, list) {
  if (list.length === 0) return '';
  const cards = list.map((r, i) => {
    const delay = i * 40;
    return homeCardHTML(r).replace('class="policy-card"', `class="policy-card" style="animation-delay:${delay}ms"`);
  }).join('');
  return `
    <div class="section ${cls}">
      <div class="section-header" role="button" tabindex="0">
        <span class="dot"></span>
        <span class="title">${title}</span>
        <span class="count">${list.length}</span>
        <span class="chevron">${icons.chevron}</span>
      </div>
      <div class="section-body">${cards}</div>
    </div>`;
}

function renderSearch() {
  const el = document.getElementById('view-search');
  el.innerHTML = `
    <div class="search-box">
      <span class="search-icon">${icons.search}</span>
      <input type="search" id="search-input" placeholder="Search name, policy, phone…" autocomplete="off" aria-label="Search policies">
    </div>
    <div id="search-results"></div>`;

  const input = document.getElementById('search-input');
  const results = document.getElementById('search-results');

  function runSearch() {
    const q = input.value.trim().toLowerCase();
    if (!q) {
      results.innerHTML = `<div class="empty-state"><p>Type to search policies</p></div>`;
      return;
    }
    const matched = records.filter((r) =>
      (r.name || '').toLowerCase().includes(q) ||
      (r.policyNumber || '').toLowerCase().includes(q) ||
      (r.phone || '').includes(q)
    );
    if (matched.length === 0) {
      results.innerHTML = `<div class="empty-state"><p>No policies found</p></div>`;
      return;
    }
    results.innerHTML = matched.map(dataCardHTML).join('');
    results.querySelectorAll('.policy-card').forEach((card) => {
      card.addEventListener('click', () => openDetail(card.dataset.id));
    });
  }

  input.addEventListener('input', runSearch);
  runSearch();
  setTimeout(() => input.focus(), 100);
}

function renderData() {
  const el = document.getElementById('view-data');
  const sorted = [...records].sort((a, b) => (a.name || '').localeCompare(b.name || ''));
  el.innerHTML = `
    <div class="data-header">
      <span class="count-label">${records.length} polic${records.length === 1 ? 'y' : 'ies'}</span>
      <button class="btn-sync" id="btn-sync-data" aria-label="Sync with Google Drive">
        ${icons.cloud} Sync
      </button>
    </div>
    <div class="data-list">
      ${sorted.length === 0
        ? `<div class="empty-state">${icons.empty}<p>No policies yet. Tap + to add one.</p></div>`
        : sorted.map(dataCardHTML).join('')}
    </div>`;

  el.querySelectorAll('.policy-card').forEach((card) => {
    card.addEventListener('click', () => openDetail(card.dataset.id));
  });
  document.getElementById('btn-sync-data')?.addEventListener('click', () => doSync());
}

function renderSettings() {
  const el = document.getElementById('view-settings');
  const pref = getPreferredTheme();
  el.innerHTML = `
    <div class="settings-group">
      <h3>Appearance</h3>
      <div class="settings-row">
        <div>
          <div class="label">Theme</div>
          <div class="desc">Auto follows system setting</div>
        </div>
        <div class="theme-options">
          <button class="theme-btn ${pref === 'auto' ? 'active' : ''}" data-theme="auto">Auto</button>
          <button class="theme-btn ${pref === 'light' ? 'active' : ''}" data-theme="light">Light</button>
          <button class="theme-btn ${pref === 'dark' ? 'active' : ''}" data-theme="dark">Dark</button>
        </div>
      </div>
    </div>
    <div class="settings-group">
      <h3>Google Drive Sync</h3>
      <div class="settings-row">
        <div>
          <div class="label">Sync now</div>
          <div class="desc">Pull, merge, and push policies</div>
        </div>
        <button class="btn-settings" id="btn-sync-settings">${icons.cloud} Sync</button>
      </div>
      <div class="settings-row">
        <div>
          <div class="label">Export JSON</div>
          <div class="desc">Download local data</div>
        </div>
        <button class="btn-settings" id="btn-export">Export</button>
      </div>
      <div class="settings-row">
        <div>
          <div class="label">Import JSON</div>
          <div class="desc">Replace or merge from file</div>
        </div>
        <button class="btn-settings" id="btn-import">Import</button>
      </div>
      <div class="settings-row">
        <div>
          <div class="label">Sign out of Google</div>
          <div class="desc">Clear stored access token</div>
        </div>
        <button class="btn-settings" id="btn-signout">Sign out</button>
      </div>
    </div>
    <div class="settings-group">
      <h3>Data</h3>
      <div class="settings-row">
        <div>
          <div class="label">Clear all data</div>
          <div class="desc">Deletes every policy on this device</div>
        </div>
        <button class="btn-settings danger" id="btn-clear">Clear</button>
      </div>
    </div>
    <div class="settings-footer">LIC Manager v${APP_VERSION}</div>
    <input type="file" id="import-file" accept="application/json,.json" hidden>`;

  el.querySelectorAll('.theme-btn').forEach((btn) => {
    btn.addEventListener('click', () => setTheme(btn.dataset.theme));
  });
  document.getElementById('btn-sync-settings')?.addEventListener('click', () => doSync());
  document.getElementById('btn-export')?.addEventListener('click', exportJSON);
  document.getElementById('btn-import')?.addEventListener('click', () => document.getElementById('import-file').click());
  document.getElementById('import-file')?.addEventListener('change', importJSON);
  document.getElementById('btn-signout')?.addEventListener('click', signOutGoogle);
  document.getElementById('btn-clear')?.addEventListener('click', confirmClearAll);
}

// ---------- DETAIL SHEET ----------
function openDetail(id) {
  const r = records.find((x) => x.id === id);
  if (!r) return;
  const status = deriveStatus(r);
  const overlay = document.getElementById('overlay');
  const sheet = document.getElementById('sheet');
  sheet.innerHTML = `
    <div class="sheet-handle"></div>
    <div class="sheet-header">
      <div>
        <h2>${escapeHtml(r.name)}</h2>
        <div class="sub">${escapeHtml(r.policyNumber)} ${chipHTML(status)}</div>
      </div>
      <button class="sheet-close" aria-label="Close">${icons.close}</button>
    </div>
    <div class="sheet-body">
      <div class="detail-list">
        <div class="detail-row"><span class="key">Mode</span><span class="val">${escapeHtml(r.mode)}</span></div>
        <div class="detail-row"><span class="key">Date of Birth</span><span class="val">${formatDate(r.dob)}</span></div>
        <div class="detail-row"><span class="key">Phone</span><span class="val">+91 ${escapeHtml(r.phone)}</span></div>
        <div class="detail-row"><span class="key">Due Date</span><span class="val">${formatDate(r.dueDate)}</span></div>
        <div class="detail-row"><span class="key">Premium Amount</span><span class="val">${formatAmount(r.amount)}</span></div>
        <div class="detail-row"><span class="key">Status</span><span class="val">${status === 'none' ? '—' : status}</span></div>
      </div>
      <div class="sheet-actions">
        <button class="btn btn-secondary" id="btn-edit">${icons.edit} Edit</button>
        ${!r.paid ? `<button class="btn btn-primary" id="btn-paid">${icons.check} Mark as Paid</button>` : ''}
        <button class="btn btn-danger" id="btn-delete">${icons.trash} Delete</button>
      </div>
    </div>`;

  overlay.classList.add('open');
  overlay.setAttribute('aria-hidden', 'false');
  sheet.setAttribute('role', 'dialog');
  sheet.setAttribute('aria-modal', 'true');
  const closeBtn = sheet.querySelector('.sheet-close');
  closeBtn.focus();

  closeBtn.addEventListener('click', closeSheet);
  document.getElementById('btn-edit')?.addEventListener('click', () => {
    closeSheet();
    openForm(r.id);
  });
  document.getElementById('btn-paid')?.addEventListener('click', () => markPaid(r.id));
  document.getElementById('btn-delete')?.addEventListener('click', () => confirmDelete(r.id));
}

function closeSheet() {
  const overlay = document.getElementById('overlay');
  overlay.classList.remove('open');
  overlay.setAttribute('aria-hidden', 'true');
  document.getElementById('sheet').innerHTML = '';
}

// ---------- FORM (Add / Edit) ----------
function openForm(id) {
  editingId = id || null;
  const r = id ? records.find((x) => x.id === id) : null;
  const isEdit = !!r;
  const overlay = document.getElementById('overlay');
  const sheet = document.getElementById('sheet');

  sheet.innerHTML = `
    <div class="sheet-handle"></div>
    <div class="sheet-header">
      <div>
        <h2>${isEdit ? 'Edit Policy' : 'Add Policy'}</h2>
      </div>
      <button class="sheet-close" aria-label="Close">${icons.close}</button>
    </div>
    <div class="sheet-body">
      <form id="policy-form" novalidate>
        <div class="form-group">
          <label for="f-policy">Policy Number</label>
          <input id="f-policy" type="text" required ${isEdit ? 'disabled' : ''} value="${escapeHtml(r?.policyNumber || '')}" autocomplete="off">
        </div>
        <div class="form-group">
          <label for="f-name">Name</label>
          <input id="f-name" type="text" required value="${escapeHtml(r?.name || '')}" autocomplete="name">
        </div>
        <div class="form-group">
          <label for="f-mode">Mode</label>
          <select id="f-mode" required>
            ${['Monthly', '3 Months', 'Half-Yearly', 'Yearly'].map((m) =>
              `<option value="${m}" ${(r?.mode || 'Monthly') === m ? 'selected' : ''}>${m}</option>`
            ).join('')}
          </select>
        </div>
        <div class="form-group">
          <label for="f-dob">Date of Birth</label>
          <input id="f-dob" type="date" required value="${toISODate(r?.dob) || ''}">
        </div>
        <div class="form-group">
          <label for="f-phone">Phone</label>
          <div class="input-prefix">
            <span class="prefix">+91</span>
            <input id="f-phone" type="tel" inputmode="numeric" pattern="[0-9]{10}" maxlength="10" required value="${escapeHtml(r?.phone || '')}" placeholder="10 digits">
          </div>
        </div>
        <div class="form-group">
          <label for="f-due">Due Date</label>
          <input id="f-due" type="date" required value="${toISODate(r?.dueDate) || ''}">
        </div>
        <div class="form-group">
          <label for="f-amount">Premium Amount</label>
          <div class="input-prefix">
            <span class="prefix">₹</span>
            <input id="f-amount" type="number" inputmode="decimal" step="0.01" min="0" required value="${r?.amount != null ? Number(r.amount).toFixed(2) : ''}" placeholder="0.00">
          </div>
        </div>
        <div class="sheet-actions" style="margin-top:8px">
          <button type="submit" class="btn btn-primary">${isEdit ? 'Save Changes' : 'Add Policy'}</button>
          <button type="button" class="btn btn-secondary" id="btn-cancel-form">Cancel</button>
        </div>
      </form>
    </div>`;

  overlay.classList.add('open');
  sheet.querySelector('.sheet-close').addEventListener('click', closeSheet);
  document.getElementById('btn-cancel-form').addEventListener('click', closeSheet);
  document.getElementById('policy-form').addEventListener('submit', (e) => {
    e.preventDefault();
    submitForm();
  });

  // Focus first editable field
  setTimeout(() => {
    const first = isEdit ? document.getElementById('f-name') : document.getElementById('f-policy');
    first?.focus();
  }, 100);
}

function submitForm() {
  const policyNumber = document.getElementById('f-policy').value.trim();
  const name = document.getElementById('f-name').value.trim();
  const mode = document.getElementById('f-mode').value;
  const dobRaw = document.getElementById('f-dob').value;
  const phone = document.getElementById('f-phone').value.trim().replace(/\D/g, '');
  const dueRaw = document.getElementById('f-due').value;
  const amountStr = document.getElementById('f-amount').value;

  if (!policyNumber) {
    showToast('Policy number is required', 'error');
    return;
  }
  if (!name) {
    showToast('Name is required', 'error');
    return;
  }
  if (phone.length !== 10) {
    showToast('Phone must be exactly 10 digits', 'error');
    return;
  }
  const dob = parseDate(dobRaw);
  if (!dob) {
    showToast('Invalid date of birth', 'error');
    return;
  }
  const dueDate = parseDate(dueRaw);
  if (!dueDate) {
    showToast('Invalid due date', 'error');
    return;
  }
  const amount = parseFloat(amountStr);
  if (isNaN(amount) || amount < 0) {
    showToast('Invalid premium amount', 'error');
    return;
  }

  if (!editingId) {
    // Duplicate check on create
    if (records.some((r) => r.policyNumber.toLowerCase() === policyNumber.toLowerCase())) {
      showToast('Policy number already exists', 'error');
      return;
    }
    records.push({
      id: uid(),
      policyNumber,
      name,
      mode,
      dob: formatDate(dob),
      phone,
      dueDate: formatDate(dueDate),
      amount: Math.round(amount * 100) / 100,
      paid: false,
      updatedAt: Date.now()
    });
  } else {
    const idx = records.findIndex((r) => r.id === editingId);
    if (idx === -1) return;
    records[idx] = {
      ...records[idx],
      name,
      mode,
      dob: formatDate(dob),
      phone,
      dueDate: formatDate(dueDate),
      amount: Math.round(amount * 100) / 100,
      updatedAt: Date.now()
    };
  }

  saveRecords();
  closeSheet();
  showToast(editingId ? 'Policy updated' : 'Policy added', 'success');
  editingId = null;
  refreshCurrentView();
}

// ---------- ACTIONS ----------
function markPaid(id) {
  const idx = records.findIndex((r) => r.id === id);
  if (idx === -1) return;
  const r = records[idx];
  r.dueDate = advanceDueDate(r);
  r.paid = false; // new cycle starts unpaid
  r.updatedAt = Date.now();
  saveRecords();
  closeSheet();
  showToast('Marked paid — due date advanced', 'success');
  refreshCurrentView();
}

function confirmDelete(id) {
  const overlay = document.getElementById('overlay');
  const sheet = document.getElementById('sheet');
  sheet.innerHTML = `
    <div class="sheet-handle"></div>
    <div class="sheet-header">
      <h2>Delete Policy</h2>
      <button class="sheet-close" aria-label="Close">${icons.close}</button>
    </div>
    <div class="sheet-body">
      <div class="confirm-box">
        <p>This will permanently remove the policy from this device. This cannot be undone.</p>
        <div class="confirm-actions">
          <button class="btn btn-secondary" id="btn-cancel-del">Cancel</button>
          <button class="btn btn-danger" id="btn-confirm-del">Delete</button>
        </div>
      </div>
    </div>`;
  sheet.querySelector('.sheet-close').addEventListener('click', closeSheet);
  document.getElementById('btn-cancel-del').addEventListener('click', closeSheet);
  document.getElementById('btn-confirm-del').addEventListener('click', () => {
    records = records.filter((r) => r.id !== id);
    saveRecords();
    closeSheet();
    showToast('Policy deleted', 'success');
    refreshCurrentView();
  });
}

function confirmClearAll() {
  const overlay = document.getElementById('overlay');
  const sheet = document.getElementById('sheet');
  sheet.innerHTML = `
    <div class="sheet-handle"></div>
    <div class="sheet-header">
      <h2>Clear All Data</h2>
      <button class="sheet-close" aria-label="Close">${icons.close}</button>
    </div>
    <div class="sheet-body">
      <div class="confirm-box">
        <p>Delete every policy stored on this device? This does not affect Google Drive until the next sync.</p>
        <div class="confirm-actions">
          <button class="btn btn-secondary" id="btn-cancel-clear">Cancel</button>
          <button class="btn btn-danger" id="btn-confirm-clear">Clear All</button>
        </div>
      </div>
    </div>`;
  overlay.classList.add('open');
  sheet.querySelector('.sheet-close').addEventListener('click', closeSheet);
  document.getElementById('btn-cancel-clear').addEventListener('click', closeSheet);
  document.getElementById('btn-confirm-clear').addEventListener('click', () => {
    records = [];
    saveRecords();
    closeSheet();
    showToast('All data cleared', 'success');
    refreshCurrentView();
  });
}

function exportJSON() {
  const payload = {
    version: 1,
    updatedAt: Date.now(),
    records
  };
  const blob = new Blob([JSON.stringify(payload, null, 2)], { type: 'application/json' });
  const url = URL.createObjectURL(blob);
  const a = document.createElement('a');
  a.href = url;
  a.download = 'lic-policies-export.json';
  a.click();
  URL.revokeObjectURL(url);
  showToast('Exported', 'success');
}

function importJSON(e) {
  const file = e.target.files?.[0];
  if (!file) return;
  const reader = new FileReader();
  reader.onload = () => {
    try {
      const data = JSON.parse(reader.result);
      const list = Array.isArray(data) ? data : data.records;
      if (!Array.isArray(list)) throw new Error('Invalid format');
      // Merge by id / policyNumber
      const byId = new Map(records.map((r) => [r.id, r]));
      for (const incoming of list) {
        if (!incoming.policyNumber) continue;
        const existing = byId.get(incoming.id) ||
          records.find((r) => r.policyNumber === incoming.policyNumber);
        if (existing) {
          if ((incoming.updatedAt || 0) > (existing.updatedAt || 0)) {
            Object.assign(existing, incoming);
            existing.updatedAt = incoming.updatedAt || Date.now();
          }
        } else {
          const rec = {
            id: incoming.id || uid(),
            policyNumber: String(incoming.policyNumber),
            name: String(incoming.name || ''),
            mode: ['Monthly', '3 Months', 'Half-Yearly', 'Yearly'].includes(incoming.mode)
              ? incoming.mode
              : 'Monthly',
            dob: formatDate(parseDate(incoming.dob) || todayMidnight()),
            phone: String(incoming.phone || '').replace(/\D/g, '').slice(0, 10),
            dueDate: formatDate(parseDate(incoming.dueDate) || todayMidnight()),
            amount: Number(incoming.amount) || 0,
            paid: !!incoming.paid,
            updatedAt: incoming.updatedAt || Date.now()
          };
          records.push(rec);
          byId.set(rec.id, rec);
        }
      }
      saveRecords();
      showToast('Import complete', 'success');
      refreshCurrentView();
    } catch {
      showToast('Invalid JSON file', 'error');
    }
  };
  reader.readAsText(file);
  e.target.value = '';
}

// ---------- GOOGLE DRIVE SYNC ----------
function loadToken() {
  try {
    googleToken = localStorage.getItem(TOKEN_KEY) || null;
  } catch {
    googleToken = null;
  }
}

function saveToken(token) {
  googleToken = token;
  if (token) localStorage.setItem(TOKEN_KEY, token);
  else localStorage.removeItem(TOKEN_KEY);
}

function signOutGoogle() {
  saveToken(null);
  showToast('Signed out of Google', 'success');
}

function requestGoogleAuth() {
  return new Promise((resolve, reject) => {
    if (!GOOGLE_CLIENT_ID || GOOGLE_CLIENT_ID.startsWith('YOUR_')) {
      showToast('Set GOOGLE_CLIENT_ID in .env first', 'error');
      reject(new Error('No client ID'));
      return;
    }
    const redirectUri = window.location.origin + window.location.pathname.replace(/\/?$/, '/');
    const params = new URLSearchParams({
      client_id: GOOGLE_CLIENT_ID,
      redirect_uri: redirectUri,
      response_type: 'token',
      scope: DRIVE_SCOPE,
      include_granted_scopes: 'true',
      prompt: 'consent'
    });
    const authUrl = `https://accounts.google.com/o/oauth2/v2/auth?${params}`;

    // Use popup or redirect. For simplicity on mobile, use redirect and store hash.
    // Check if we already have token in hash (returning from redirect)
    const hash = window.location.hash.substring(1);
    if (hash) {
      const hparams = new URLSearchParams(hash);
      const token = hparams.get('access_token');
      if (token) {
        window.history.replaceState(null, '', window.location.pathname + window.location.search);
        saveToken(token);
        resolve(token);
        return;
      }
    }

    // Open popup for desktop; redirect for mobile if popup blocked
    const w = 500;
    const h = 600;
    const left = (screen.width - w) / 2;
    const top = (screen.height - h) / 2;
    const popup = window.open(
      authUrl,
      'google_oauth',
      `width=${w},height=${h},left=${left},top=${top}`
    );

    if (!popup || popup.closed) {
      // Fallback: full redirect
      sessionStorage.setItem('lic-oauth-return', '1');
      window.location.href = authUrl;
      return;
    }

    const poll = setInterval(() => {
      try {
        if (popup.closed) {
          clearInterval(poll);
          reject(new Error('Auth cancelled'));
          return;
        }
        const popupHash = popup.location.hash;
        if (popupHash) {
          const hparams = new URLSearchParams(popupHash.substring(1));
          const token = hparams.get('access_token');
          if (token) {
            clearInterval(poll);
            popup.close();
            saveToken(token);
            resolve(token);
          }
        }
      } catch {
        // cross-origin until redirect completes
      }
    }, 400);
  });
}

async function ensureToken() {
  if (googleToken) return googleToken;
  return requestGoogleAuth();
}

async function driveRequest(path, options = {}) {
  const token = await ensureToken();
  const res = await fetch(`https://www.googleapis.com/drive/v3${path}`, {
    ...options,
    headers: {
      Authorization: `Bearer ${token}`,
      ...(options.headers || {})
    }
  });
  if (res.status === 401) {
    saveToken(null);
    throw new Error('Auth expired — please Sync again to sign in');
  }
  return res;
}

async function findDriveFile() {
  // Search for the file by name in appData-like space (drive.file scope)
  const q = encodeURIComponent(`name='data.json' and trashed=false`);
  const res = await driveRequest(`/files?q=${q}&spaces=drive&fields=files(id,name,parents)`);
  if (!res.ok) throw new Error('Could not search Drive');
  const data = await res.json();
  // Prefer a file under a folder named LIC-Policies if present
  if (data.files && data.files.length) {
    return data.files[0].id;
  }
  return null;
}

async function createDriveFile(content) {
  // Create folder if needed, then file — simplified: create file at root with name data.json
  // For cleaner structure we try to create LIC-Policies folder first
  let folderId = null;
  const fq = encodeURIComponent(`name='LIC-Policies' and mimeType='application/vnd.google-apps.folder' and trashed=false`);
  const fres = await driveRequest(`/files?q=${fq}&spaces=drive&fields=files(id)`);
  if (fres.ok) {
    const fd = await fres.json();
    if (fd.files && fd.files.length) folderId = fd.files[0].id;
  }
  if (!folderId) {
    const meta = {
      name: 'LIC-Policies',
      mimeType: 'application/vnd.google-apps.folder'
    };
    const cres = await driveRequest('/files', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(meta)
    });
    if (cres.ok) {
      const created = await cres.json();
      folderId = created.id;
    }
  }

  const metadata = {
    name: 'data.json',
    mimeType: 'application/json',
    parents: folderId ? [folderId] : undefined
  };
  const boundary = '-------licboundary' + Date.now();
  const body =
    `--${boundary}\r\nContent-Type: application/json; charset=UTF-8\r\n\r\n` +
    JSON.stringify(metadata) +
    `\r\n--${boundary}\r\nContent-Type: application/json\r\n\r\n` +
    content +
    `\r\n--${boundary}--`;

  const res = await fetch('https://www.googleapis.com/upload/drive/v3/files?uploadType=multipart', {
    method: 'POST',
    headers: {
      Authorization: `Bearer ${googleToken}`,
      'Content-Type': `multipart/related; boundary=${boundary}`
    },
    body
  });
  if (!res.ok) throw new Error('Could not create Drive file');
  const file = await res.json();
  return file.id;
}

async function downloadDriveFile(fileId) {
  const res = await driveRequest(`/files/${fileId}?alt=media`);
  if (!res.ok) throw new Error('Could not download file');
  return res.text();
}

async function uploadDriveFile(fileId, content) {
  const res = await fetch(
    `https://www.googleapis.com/upload/drive/v3/files/${fileId}?uploadType=media`,
    {
      method: 'PATCH',
      headers: {
        Authorization: `Bearer ${googleToken}`,
        'Content-Type': 'application/json'
      },
      body: content
    }
  );
  if (res.status === 401) {
    saveToken(null);
    throw new Error('Auth expired — please Sync again');
  }
  if (!res.ok) throw new Error('Could not upload file');
}

function mergeRecords(local, remote) {
  const map = new Map();
  for (const r of local) {
    if (r && r.id) map.set(r.id, { ...r });
  }
  for (const r of remote) {
    if (!r || !r.id) continue;
    const existing = map.get(r.id);
    if (!existing) {
      map.set(r.id, { ...r });
    } else if ((r.updatedAt || 0) > (existing.updatedAt || 0)) {
      map.set(r.id, { ...r });
    }
  }
  return Array.from(map.values());
}

async function doSync() {
  try {
    showToast('Syncing…');
    await ensureToken();

    let fileId = await findDriveFile();
    const localPayload = {
      version: 1,
      updatedAt: Date.now(),
      records
    };

    if (!fileId) {
      // First sync — upload local
      const content = JSON.stringify(localPayload);
      await createDriveFile(content);
      showToast('Synced with Google Drive', 'success');
      return;
    }

    // Pull remote
    const remoteText = await downloadDriveFile(fileId);
    let remoteRecords = [];
    try {
      const remote = JSON.parse(remoteText);
      remoteRecords = Array.isArray(remote.records) ? remote.records : [];
    } catch {
      remoteRecords = [];
    }

    // Merge
    const merged = mergeRecords(records, remoteRecords);
    records = merged;
    saveRecords();
    refreshCurrentView();

    // Push
    const out = {
      version: 1,
      updatedAt: Date.now(),
      records: merged
    };
    await uploadDriveFile(fileId, JSON.stringify(out));
    showToast('Synced with Google Drive', 'success');
  } catch (err) {
    console.error(err);
    showToast(err.message || 'Sync failed', 'error');
  }
}

// ---------- NAVIGATION ----------
function switchView(name) {
  if (name === 'add') {
    openForm(null);
    return;
  }
  currentView = name;
  document.querySelectorAll('.view').forEach((v) => v.classList.remove('active'));
  document.getElementById(`view-${name}`)?.classList.add('active');

  // Update nav active states
  document.querySelectorAll('.nav-item').forEach((item) => {
    item.classList.toggle('active', item.dataset.nav === name);
  });
  document.querySelectorAll('.sidebar-nav-item').forEach((item) => {
    item.classList.toggle('active', item.dataset.nav === name);
  });

  // Title
  const titles = { home: 'Home', search: 'Search', data: 'Data', settings: 'Settings' };
  const titleEl = document.getElementById('page-title');
  if (titleEl) {
    titleEl.innerHTML = `<span key="${name}">${titles[name] || name}</span>`;
  }

  refreshCurrentView();
}

function refreshCurrentView() {
  // Recompute statuses implicitly by re-rendering
  switch (currentView) {
    case 'home': renderHome(); break;
    case 'search': renderSearch(); break;
    case 'data': renderData(); break;
    case 'settings': renderSettings(); break;
  }
}

// ---------- MIDNIGHT TIMER ----------
function scheduleMidnightRefresh() {
  if (midnightTimer) clearTimeout(midnightTimer);
  const now = new Date();
  const next = new Date(now);
  next.setHours(24, 0, 0, 0);
  const ms = next - now;
  midnightTimer = setTimeout(() => {
    refreshCurrentView();
    scheduleMidnightRefresh();
  }, ms + 500);
}

// ---------- INIT ----------
async function init() {
  await loadEnv();

  loadRecords();
  loadToken();

  // Theme
  applyTheme(getPreferredTheme());
  window.matchMedia('(prefers-color-scheme: dark)').addEventListener('change', () => {
    if (getPreferredTheme() === 'auto') applyTheme('auto');
  });

  // Handle OAuth redirect return
  const hash = window.location.hash.substring(1);
  if (hash && hash.includes('access_token')) {
    const hparams = new URLSearchParams(hash);
    const token = hparams.get('access_token');
    if (token) {
      saveToken(token);
      window.history.replaceState(null, '', window.location.pathname + window.location.search);
      showToast('Signed in to Google', 'success');
    }
  }

  // Nav bindings
  document.querySelectorAll('[data-nav]').forEach((el) => {
    el.addEventListener('click', () => switchView(el.dataset.nav));
  });

  // Overlay backdrop / Escape
  const overlay = document.getElementById('overlay');
  overlay.addEventListener('click', (e) => {
    if (e.target === overlay) closeSheet();
  });
  document.addEventListener('keydown', (e) => {
    if (e.key === 'Escape') closeSheet();
  });

  // Visibility change — recompute statuses
  document.addEventListener('visibilitychange', () => {
    if (document.visibilityState === 'visible') refreshCurrentView();
  });

  scheduleMidnightRefresh();

  // Register service worker
  if ('serviceWorker' in navigator) {
    navigator.serviceWorker.register('./sw.js').catch(() => {});
  }

  // Initial view
  switchView('home');

  // Auto-sync on launch if token present and client ID is configured
  if (googleToken && GOOGLE_CLIENT_ID && !GOOGLE_CLIENT_ID.startsWith('YOUR_')) {
    setTimeout(() => doSync().catch(() => {}), 800);
  }
}

document.addEventListener('DOMContentLoaded', init);

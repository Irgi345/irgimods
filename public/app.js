'use strict';

// ═══════════════════════════════════════════════════════════════════════════
// STATE
// ═══════════════════════════════════════════════════════════════════════════
const state = {
  search: { page: 1, lastQuery: '', lastResult: null },
  exportPhotos: [],
  exportTemplate: null,
  sse: null,
};

const editorState = {
  scene: null,
  slots: [],
  timeMs: 0,
  canvas: null,
  ctx: null,
  rendering: false,
  audio: null,
  exportMime: null,
};

// ═══════════════════════════════════════════════════════════════════════════
// HELPERS
// ═══════════════════════════════════════════════════════════════════════════
const $ = (sel) => document.querySelector(sel);
const $$ = (sel) => document.querySelectorAll(sel);

function toast(msg, type = 'info', duration = 3500) {
  const el = $('#toast');
  el.textContent = msg;
  el.className = `toast show ${type}`;
  clearTimeout(el._timer);
  el._timer = setTimeout(() => { el.className = 'toast'; }, duration);
}

function escapeHtml(str) {
  return String(str ?? '').replace(/[&<>"']/g, (c) => ({
    '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;',
  }[c]));
}

function formatDuration(sec) {
  const s = Number(sec);
  if (!Number.isFinite(s) || s <= 0) return '-';
  const r = Math.round(s);
  return `${Math.floor(r / 60)}:${String(r % 60).padStart(2, '0')}`;
}

function formatBytes(bytes) {
  const n = Number(bytes) || 0;
  if (n < 1024) return `${n} B`;
  if (n < 1024 * 1024) return `${(n / 1024).toFixed(1)} KB`;
  return `${(n / (1024 * 1024)).toFixed(2)} MB`;
}

function appBadge(app) {
  if (app === 'alight-motion') return '<span class="badge badge-am">AM</span>';
  if (app === 'capcut') return '<span class="badge badge-cc">CapCut</span>';
  return '';
}

function tierBadge(tier) {
  if (tier === 'pro') return '<span class="badge badge-pro">PRO</span>';
  return '<span class="badge badge-free">FREE</span>';
}

function sleep(ms) { return new Promise((r) => setTimeout(r, ms)); }

async function apiFetch(url, opts = {}) {
  const res = await fetch(url, opts);
  const text = await res.text();
  let data = null;
  try { data = text ? JSON.parse(text) : {}; } catch { data = { raw: text }; }
  if (!res.ok) {
    const msg = data.error || data.message || `HTTP ${res.status}`;
    const err = new Error(msg);
    err.status = res.status;
    err.data = data;
    throw err;
  }
  return data;
}

function sanitizeFileName(name) {
  return String(name).replace(/[^a-z0-9\-_]+/gi, '-').replace(/^-+|-+$/g, '').slice(0, 50) || 'output';
}

// ═══════════════════════════════════════════════════════════════════════════
// TAB SWITCHING
// ═══════════════════════════════════════════════════════════════════════════
$$('.nav-btn').forEach((btn) => {
  btn.addEventListener('click', () => {
    const tab = btn.dataset.tab;
    $$('.nav-btn').forEach((b) => b.classList.toggle('active', b === btn));
    $$('.tab-panel').forEach((p) => p.classList.toggle('active', p.id === `panel-${tab}`));
  });
});

// ═══════════════════════════════════════════════════════════════════════════
// SEARCH
// ═══════════════════════════════════════════════════════════════════════════
async function doSearch(page = 1) {
  const q = $('#search-input').value.trim();
  const app = $('#search-app').value;
  const tab = $('#search-tab').value;
  const resultsEl = $('#search-results');
  const metaEl = $('#search-meta');

  resultsEl.innerHTML = '<div class="empty" style="grid-column:1/-1"><div class="spinner"></div>Mencari template…</div>';
  metaEl.textContent = '';

  try {
    const params = new URLSearchParams({ q, tab, page: String(page), limit: '20' });
    if (app) params.set('app', app);
    const data = await apiFetch(`/api/search?${params.toString()}`);

    state.search.page = page;
    state.search.lastQuery = q;
    state.search.lastResult = data;

    metaEl.textContent = `Tab: ${data.tab} | Query: ${q || '(semua)'} | Halaman ${data.page} | Ditampilkan: ${data.items.length} / ${data.total}`;
    $('#page-info').textContent = `Halaman ${data.page}`;
    $('#prev-page').disabled = page <= 1;
    $('#next-page').disabled = !data.next;

    if (!data.items.length) {
      resultsEl.innerHTML = '<div class="empty" style="grid-column:1/-1"><div class="icon">✧</div>Tidak ada template ditemukan.</div>';
      return;
    }

    resultsEl.innerHTML = data.items.map(renderCard).join('');
    resultsEl.querySelectorAll('.card').forEach((card) => {
      card.addEventListener('click', (e) => {
        if (e.target.closest('.btn')) return;
        openInfo(card.dataset.id);
      });
    });
  } catch (err) {
    resultsEl.innerHTML = `<div class="result-error" style="grid-column:1/-1">${escapeHtml(err.message)}</div>`;
  }
}

function renderCard(it) {
  const badges = [];
  badges.push(appBadge(it.app));
  badges.push(tierBadge(it.tier));
  if (it.type === 'project') badges.push(`<span class="badge">${it.projectCount} project</span>`);
  else if (it.slots) badges.push(`<span class="badge">${it.slots} foto</span>`);
  if (it.ratio) badges.push(`<span class="badge">${escapeHtml(it.ratio)}</span>`);
  if (it.duration_s) badges.push(`<span class="badge">${formatDuration(it.duration_s)}</span>`);

  return `
    <div class="card" data-id="${escapeHtml(it.id)}">
      <img class="card-thumb" src="${escapeHtml(it.thumbnailUrl)}" alt="" loading="lazy"
           onerror="this.style.background='linear-gradient(135deg,#1a2035,#131829)';this.removeAttribute('src')" />
      <div class="card-body">
        <div class="card-title">${escapeHtml(it.title || '(tanpa judul)')}</div>
        <div class="card-badges">${badges.join('')}</div>
        <div class="card-actions">
          <button class="btn" onclick="openInfo('${escapeHtml(it.id)}')">◇ Detail</button>
          <button class="btn btn-primary" onclick="openExport('${escapeHtml(it.id)}')">▶ Export</button>
        </div>
      </div>
    </div>
  `;
}

$('#search-btn').addEventListener('click', () => doSearch(1));
$('#search-input').addEventListener('keypress', (e) => { if (e.key === 'Enter') doSearch(1); });
$('#prev-page').addEventListener('click', () => { if (state.search.page > 1) doSearch(state.search.page - 1); });
$('#next-page').addEventListener('click', () => { if (state.search.lastResult?.next) doSearch(state.search.page + 1); });

// ═══════════════════════════════════════════════════════════════════════════
// INFO
// ═══════════════════════════════════════════════════════════════════════════
async function openInfo(id) {
  $$('.nav-btn').forEach((b) => b.classList.toggle('active', b.dataset.tab === 'info'));
  $$('.tab-panel').forEach((p) => p.classList.toggle('active', p.id === 'panel-info'));
  $('#info-input').value = id;
  await fetchInfo(id);
}

async function fetchInfo(input) {
  const resultEl = $('#info-result');
  resultEl.innerHTML = '<div class="empty"><div class="spinner"></div>Mengambil detail template…</div>';
  try {
    const info = await apiFetch(`/api/info/${encodeURIComponent(input)}`);
    resultEl.innerHTML = renderInfo(info);
  } catch (err) {
    resultEl.innerHTML = `<div class="result-error">✕ ${escapeHtml(err.message)}</div>`;
  }
}

function renderInfo(info) {
  const slotsHtml = info.slots.length
    ? `<div class="slot-list">
        <h3 style="margin-bottom:12px;font-size:13px;color:var(--gold);text-transform:uppercase;letter-spacing:1px">Slot Media (${info.slots.length})</h3>
        ${info.slots.map((s) => `
          <div class="slot-item">
            <div class="slot-num">${s.index}</div>
            <div style="flex:1">
              <strong>${escapeHtml(s.type)}</strong> · ${s.width || '?'}×${s.height || '?'} (${escapeHtml(s.ratio || '?')})
              ${s.key ? `· <code style="color:var(--text-dim);font-size:11px">${escapeHtml(s.key)}</code>` : ''}
            </div>
            <div style="color:var(--text-muted)">mulai ${s.startSec}s</div>
          </div>
        `).join('')}
      </div>` : '';

  return `
    <div class="detail-card">
      <div class="detail-header">
        <img class="detail-thumb" src="${escapeHtml(info.thumbnailUrl)}" alt=""
             onerror="this.style.background='linear-gradient(135deg,#1a2035,#131829)';this.removeAttribute('src')" />
        <div class="detail-info">
          <h2>${escapeHtml(info.title || '(tanpa judul)')}</h2>
          <div class="card-badges" style="margin-bottom:12px">
            ${appBadge(info.app)} ${tierBadge(info.tier)}
            ${info.needsLogin ? '<span class="badge badge-pro">Wajib Login Pro</span>' : '<span class="badge badge-free">Guest OK</span>'}
          </div>
          <p>ID: <strong>${escapeHtml(info.id)}</strong></p>
          <p>URL: <a href="${escapeHtml(info.url)}" target="_blank" rel="noopener">${escapeHtml(info.url)}</a></p>
          <div style="margin-top:16px;display:flex;gap:8px;flex-wrap:wrap">
            <button class="btn btn-primary" onclick="openExport('${escapeHtml(info.id)}')">▶ Export Video</button>
            ${info.previewUrl ? `<a class="btn" href="${escapeHtml(info.previewUrl)}" target="_blank" rel="noopener">◉ Preview</a>` : ''}
          </div>
        </div>
      </div>

      <div class="kv-grid">
        <div class="kv"><div class="k">Engine</div><div class="v">${escapeHtml(info.engine || '-')}</div></div>
        <div class="kv"><div class="k">Resolusi</div><div class="v">${info.width || '?'}×${info.height || '?'}</div></div>
        <div class="kv"><div class="k">Rasio</div><div class="v">${escapeHtml(info.ratio || '-')}</div></div>
        <div class="kv"><div class="k">FPS</div><div class="v">${info.fps || '-'}</div></div>
        <div class="kv"><div class="k">Durasi</div><div class="v">${formatDuration(info.duration_s)}</div></div>
        <div class="kv"><div class="k">Slot</div><div class="v">${info.slotCount}</div></div>
        <div class="kv"><div class="k">Teks</div><div class="v">${info.textsCount}</div></div>
        <div class="kv"><div class="k">Author</div><div class="v">${escapeHtml(info.author || '-')}</div></div>
      </div>

      ${slotsHtml}

      ${info.directPresetUrl ? `
        <div style="margin-top:16px;padding:14px;background:rgba(212,175,55,0.06);border:1px solid var(--border-hover);border-radius:var(--radius);font-size:13px">
          <strong style="color:var(--gold)">Direct Preset URL:</strong><br>
          <code style="word-break:break-all;color:var(--text-muted)">${escapeHtml(info.directPresetUrl)}</code>
        </div>
      ` : ''}
    </div>
  `;
}

$('#info-btn').addEventListener('click', () => {
  const v = $('#info-input').value.trim();
  if (v) fetchInfo(v);
});
$('#info-input').addEventListener('keypress', (e) => {
  if (e.key === 'Enter') { const v = $('#info-input').value.trim(); if (v) fetchInfo(v); }
});

// ═══════════════════════════════════════════════════════════════════════════
// CREATE
// ═══════════════════════════════════════════════════════════════════════════
async function startCreate() {
  const url = $('#create-input').value.trim();
  if (!url) return toast('Masukkan URL terlebih dahulu', 'error');

  const logEl = $('#create-log');
  const resultEl = $('#create-result');
  logEl.innerHTML = '';
  logEl.classList.add('visible');
  resultEl.innerHTML = '';
  $('#create-btn').disabled = true;

  try {
    const { jobId } = await apiFetch('/api/create', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ url, pick: 1, timeout: 180 }),
    });

    let finalResult = null;
    await new Promise((resolve, reject) => {
      const es = new EventSource(`/api/jobs/${jobId}/events`);
      es.onmessage = (e) => {
        const data = JSON.parse(e.data);
        if (data.type === 'log') addLog(logEl, data.msg);
        else if (data.type === 'done') { finalResult = data.result; es.close(); resolve(); }
        else if (data.type === 'failed') { es.close(); reject(new Error(data.error)); }
      };
      es.onerror = () => { es.close(); reject(new Error('Koneksi SSE terputus')); };
    });

    renderCreateResult(finalResult);
  } catch (err) {
    resultEl.innerHTML = `<div class="result-error">✕ ${escapeHtml(err.message)}</div>`;
    toast(err.message, 'error', 5000);
  } finally {
    $('#create-btn').disabled = false;
  }
}

function renderCreateResult(r) {
  const resultEl = $('#create-result');
  if (r.status === 'no_preset_found' || r.status === 'awaiting_review') {
    resultEl.innerHTML = `<div class="result-error">⚠ ${escapeHtml(r.message)}</div>`;
    return;
  }
  resultEl.innerHTML = `
    <div class="detail-card">
      <h3 style="margin-bottom:14px;color:var(--success)">✓ ${r.status === 'exists' ? 'Template sudah tersedia' : 'Import berhasil'}</h3>
      <div class="kv-grid">
        ${r.id ? `<div class="kv"><div class="k">ID</div><div class="v">${escapeHtml(r.id)}</div></div>` : ''}
        ${r.title ? `<div class="kv"><div class="k">Judul</div><div class="v">${escapeHtml(r.title)}</div></div>` : ''}
        ${r.ratio ? `<div class="kv"><div class="k">Rasio</div><div class="v">${escapeHtml(r.ratio)}</div></div>` : ''}
        ${r.slots ? `<div class="kv"><div class="k">Slots</div><div class="v">${r.slots}</div></div>` : ''}
        ${r.duration_s ? `<div class="kv"><div class="k">Durasi</div><div class="v">${formatDuration(r.duration_s)}</div></div>` : ''}
      </div>
      ${r.url ? `<div style="margin-top:16px"><a href="${escapeHtml(r.url)}" target="_blank" rel="noopener" style="color:var(--gold-light)">${escapeHtml(r.url)}</a></div>` : ''}
      <div style="margin-top:16px;display:flex;gap:8px;flex-wrap:wrap">
        ${r.id ? `<button class="btn btn-primary" onclick="openInfo('${escapeHtml(r.id)}')">◇ Lihat Detail</button>` : ''}
        ${r.id ? `<button class="btn" onclick="openExport('${escapeHtml(r.id)}')">▶ Export</button>` : ''}
      </div>
    </div>
  `;
}

function addLog(logEl, msg, cls = '') {
  const line = document.createElement('div');
  line.className = `log-line ${cls}`;
  line.textContent = msg;
  logEl.appendChild(line);
  logEl.scrollTop = logEl.scrollHeight;
}

$('#create-btn').addEventListener('click', startCreate);
$('#create-input').addEventListener('keypress', (e) => { if (e.key === 'Enter') startCreate(); });

// ═══════════════════════════════════════════════════════════════════════════
// EXPORT
// ═══════════════════════════════════════════════════════════════════════════
function openExport(id) {
  $$('.nav-btn').forEach((b) => b.classList.toggle('active', b.dataset.tab === 'export'));
  $$('.tab-panel').forEach((p) => p.classList.toggle('active', p.id === 'panel-export'));
  $('#export-id').value = id;
  fetchExportTemplateInfo(id);
}

async function fetchExportTemplateInfo(input) {
  const infoEl = $('#export-template-info');
  infoEl.innerHTML = '<div class="empty" style="padding:20px"><div class="spinner"></div>Mengambil info…</div>';
  try {
    const info = await apiFetch(`/api/info/${encodeURIComponent(input)}`);
    state.exportTemplate = info;
    infoEl.innerHTML = `
      <div style="display:flex;gap:14px;align-items:center">
        <img src="${escapeHtml(info.thumbnailUrl)}" alt=""
             style="width:60px;aspect-ratio:9/16;object-fit:cover;border-radius:8px;background:var(--bg-input);border:1px solid var(--border)"
             onerror="this.style.display='none'" />
        <div style="flex:1">
          <div style="font-weight:600;margin-bottom:6px">${escapeHtml(info.title || '(tanpa judul)')}</div>
          <div class="card-badges">
            ${appBadge(info.app)} ${tierBadge(info.tier)}
            <span class="badge">${info.slotCount} slot</span>
            <span class="badge">${escapeHtml(info.ratio || '-')}</span>
            <span class="badge">${formatDuration(info.duration_s)}</span>
          </div>
        </div>
      </div>
      ${info.needsLogin ? '<div class="result-error" style="margin-top:12px">⚠ Template ini bertipe PRO — export tidak tersedia untuk guest.</div>' : ''}
      <div style="margin-top:12px;font-size:13px;color:var(--text-muted)">
        Upload <strong style="color:var(--gold-light)">${info.slotCount}</strong> foto sesuai urutan slot.
      </div>
    `;
  } catch (err) {
    state.exportTemplate = null;
    infoEl.innerHTML = `<div class="result-error">✕ ${escapeHtml(err.message)}</div>`;
  }
}

$('#export-fetch').addEventListener('click', () => {
  const v = $('#export-id').value.trim();
  if (v) fetchExportTemplateInfo(v);
});
$('#export-id').addEventListener('keypress', (e) => {
  if (e.key === 'Enter') { const v = $('#export-id').value.trim(); if (v) fetchExportTemplateInfo(v); }
});

$('#export-photos').addEventListener('change', (e) => {
  const files = Array.from(e.target.files || []);
  state.exportPhotos = files;
  renderPhotoList();
});

function renderPhotoList() {
  const el = $('#export-photo-list');
  if (!state.exportPhotos.length) { el.innerHTML = ''; return; }
  el.innerHTML = state.exportPhotos.map((f, i) => `
    <div class="photo-chip">
      <span class="slot-idx">${i + 1}</span>
      <span>${escapeHtml(f.name)}</span>
      <span style="color:var(--text-dim)">${formatBytes(f.size)}</span>
    </div>
  `).join('');
}

async function startExport() {
  const templateId = $('#export-id').value.trim();
  if (!templateId) return toast('Masukkan Template ID/URL', 'error');
  if (!state.exportPhotos.length) return toast('Upload minimal 1 foto', 'error');

  if (state.exportTemplate && state.exportTemplate.slotCount > 0) {
    if (state.exportPhotos.length !== state.exportTemplate.slotCount) {
      return toast(`Jumlah foto tidak sesuai: template butuh ${state.exportTemplate.slotCount} foto, Anda upload ${state.exportPhotos.length}.`, 'error', 5000);
    }
  }

  const logEl = $('#export-log');
  const resultEl = $('#export-result');
  logEl.innerHTML = '';
  logEl.classList.add('visible');
  resultEl.innerHTML = '';
  $('#export-go').disabled = true;

  try {
    const fd = new FormData();
    fd.append('templateId', templateId);
    fd.append('res', $('#export-res').value);
    fd.append('fps', $('#export-fps').value);
    fd.append('timeout', $('#export-timeout').value);
    state.exportPhotos.forEach((f) => fd.append('photos', f));

    addLog(logEl, '📤 Mengupload foto & memulai job export…', 'info');

    const { jobId } = await apiFetch('/api/export', { method: 'POST', body: fd });

    let finalResult = null;
    await new Promise((resolve, reject) => {
      const es = new EventSource(`/api/jobs/${jobId}/events`);
      es.onmessage = (e) => {
        const data = JSON.parse(e.data);
        if (data.type === 'log') addLog(logEl, data.msg);
        else if (data.type === 'done') { finalResult = data.result; es.close(); resolve(); }
        else if (data.type === 'failed') { es.close(); reject(new Error(data.error)); }
      };
      es.onerror = () => { es.close(); reject(new Error('Koneksi SSE terputus')); };
    });

    renderExportResult(finalResult);
    toast('Export berhasil! 🎉', 'success');
  } catch (err) {
    resultEl.innerHTML = `<div class="result-error">✕ ${escapeHtml(err.message)}</div>`;
    toast(err.message, 'error', 5000);
  } finally {
    $('#export-go').disabled = false;
  }
}

function renderExportResult(r) {
  const resultEl = $('#export-result');
  resultEl.innerHTML = `
    <div class="result-success">
      <h2>✓ Export Berhasil</h2>
      <div class="kv-grid" style="text-align:left;margin-bottom:18px">
        <div class="kv"><div class="k">Template</div><div class="v">${escapeHtml(r.title || r.templateId)}</div></div>
        <div class="kv"><div class="k">Metode</div><div class="v">${escapeHtml(r.method)}</div></div>
        <div class="kv"><div class="k">Resolusi</div><div class="v">${r.width}×${r.height} @ ${r.fps}fps</div></div>
        <div class="kv"><div class="k">Ukuran</div><div class="v">${formatBytes(r.bytes)}</div></div>
      </div>
      <a class="download-btn" href="${escapeHtml(r.downloadUrl)}" download>
        ⬇ Download ${escapeHtml(r.fileName || 'video.mp4')}
      </a>
    </div>
  `;
}

$('#export-go').addEventListener('click', startExport);

// ═══════════════════════════════════════════════════════════════════════════
// AM XML — PARSE & FETCH
// ═══════════════════════════════════════════════════════════════════════════
async function parseAmXmlFile() {
  const input = $('#amxml-file');
  const file = input.files?.[0];
  if (!file) return toast('Pilih file XML terlebih dahulu', 'error');

  const resultEl = $('#amxml-result');
  resultEl.innerHTML = '<div class="empty"><div class="spinner"></div>Membaca XML…</div>';

  try {
    const fd = new FormData();
    fd.append('xml', file);
    const data = await apiFetch('/api/amxml/parse', { method: 'POST', body: fd });
    renderAmXmlResult(data);
    toast('XML berhasil diparse', 'success');
  } catch (err) {
    resultEl.innerHTML = `<div class="result-error">✕ ${escapeHtml(err.message)}</div>`;
  }
}

async function fetchAmXmlUrl() {
  const url = $('#amxml-url').value.trim();
  if (!url) return toast('Masukkan URL terlebih dahulu', 'error');

  const resultEl = $('#amxml-result');
  resultEl.innerHTML = '<div class="empty"><div class="spinner"></div>Mengambil URL…</div>';

  try {
    // Deteksi Google Drive
    const gdriveMatch = url.match(/drive\.google\.com\/(?:file\/d\/|open\?id=|uc\?id=)([a-zA-Z0-9_-]+)/);
    if (gdriveMatch) {
      resultEl.innerHTML = '<div class="empty"><div class="spinner"></div>Mengunduh dari Google Drive…</div>';
      const response = await fetch('/api/gdrive/download', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ url }),
      });
      if (!response.ok) {
        const errData = await response.json().catch(() => ({}));
        throw new Error(errData.error || `HTTP ${response.status}`);
      }
      const blob = await response.blob();
      // Kirim blob ke /api/amxml/parse
      const fd = new FormData();
      fd.append('xml', new File([blob], 'from-drive.xml', { type: 'application/xml' }));
      const data = await apiFetch('/api/amxml/parse', { method: 'POST', body: fd });
      renderAmXmlResult(data);
      toast('XML dari Google Drive berhasil diparse', 'success');
      return;
    }

    const data = await apiFetch('/api/amxml/fetch', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ url }),
    });
    renderAmXmlResult(data);
    toast('XML dari URL berhasil diparse', 'success');
  } catch (err) {
    resultEl.innerHTML = `<div class="result-error">✕ ${escapeHtml(err.message)}</div>`;
    if (err.data?.hint) {
      resultEl.innerHTML += `<div class="hint-box" style="margin-top:10px">${escapeHtml(err.data.hint)}</div>`;
    }
  }
}

function renderAmXmlResult(d) {
  const s = d.scene;
  const ms = d.mediaStats;
  const ls = d.layerStats;

  const warningsHtml = d.warnings?.length
    ? `<div class="hint-box" style="margin-bottom:14px">
        <strong>⚠ Catatan:</strong>
        <ul>${d.warnings.map((w) => `<li>${escapeHtml(w)}</li>`).join('')}</ul>
      </div>`
    : '';

  const mediaHtml = d.media?.length
    ? `<div class="slot-list">
        <h3 style="margin-bottom:12px;font-size:13px;color:var(--gold);text-transform:uppercase;letter-spacing:1px">
          Media (${d.media.length})
        </h3>
        ${d.media.map((m) => `
          <div class="slot-item">
            <div class="slot-num">${m.index}</div>
            <div style="flex:1">
              <strong>${escapeHtml(m.category)}</strong>
              ${m.filename ? `· ${escapeHtml(m.filename)}` : ''}
              ${m.width ? `· ${m.width}×${m.height}` : ''}
              ${m.durationMs ? `· ${(m.durationMs / 1000).toFixed(1)}s` : ''}
            </div>
            <div style="color:var(--text-muted);font-size:11px">${escapeHtml(m.type)}</div>
          </div>
        `).join('')}
      </div>`
    : '';

  $('#amxml-result').innerHTML = `
    <div class="detail-card">
      <h3 style="margin-bottom:14px;color:var(--success)">✓ XML Berhasil Diparse</h3>
      ${warningsHtml}
      <div class="kv-grid">
        <div class="kv"><div class="k">Judul Scene</div><div class="v">${escapeHtml(s.title)}</div></div>
        <div class="kv"><div class="k">Dimensi</div><div class="v">${s.width || '?'}×${s.height || '?'} (${escapeHtml(s.ratio || '-')})</div></div>
        <div class="kv"><div class="k">FPS</div><div class="v">${s.fps}</div></div>
        <div class="kv"><div class="k">Durasi</div><div class="v">${(s.durationSec || 0).toFixed(2)}s</div></div>
        <div class="kv"><div class="k">Media</div><div class="v">${ms.total} (${ms.image} img / ${ms.video} vid / ${ms.audio} aud)</div></div>
        <div class="kv"><div class="k">Layer</div><div class="v">${ls.total} (${ls.withKeyframes} ber-keyframe)</div></div>
        <div class="kv"><div class="k">AM Version</div><div class="v">${escapeHtml(s.am || s.amver || '-')}</div></div>
        <div class="kv"><div class="k">Preset ID</div><div class="v" style="font-family:monospace;font-size:12px">${escapeHtml(d.presetId || '-')}</div></div>
      </div>
      ${mediaHtml}
    </div>
  `;

  // Trigger editor
  try {
    initXmlEditor(d);
  } catch (err) {
    console.error('initXmlEditor error:', err);
    toast(`Editor gagal dimuat: ${err.message}`, 'error', 5000);
  }
}

$('#amxml-upload-btn')?.addEventListener('click', parseAmXmlFile);
$('#amxml-fetch-btn')?.addEventListener('click', fetchAmXmlUrl);
$('#amxml-url')?.addEventListener('keypress', (e) => { if (e.key === 'Enter') fetchAmXmlUrl(); });

// ═══════════════════════════════════════════════════════════════════════════
// EDITOR FOTO XML
// ═══════════════════════════════════════════════════════════════════════════
function initXmlEditor(parsed) {
  const root = $('#xml-editor-root');
  const imageMedia = (parsed.media || []).filter((m) => m.category === 'image');

  if (!imageMedia.length) {
    root.style.display = 'none';
    return;
  }

  editorState.scene = parsed.scene;
  editorState.timeMs = 0;
  editorState.audio = null;
  editorState.slots = imageMedia.map((m) => ({
    index: m.index,
    media: m,
    layer: m.layer || null,
    uploadedImage: null,
    uploadedFile: null,
    fileName: m.filename || m.uri || `slot-${m.index}`,
    fitMode: 'cover',
    opacityOverride: 1,
    rotationOverride: 0,
    scaleOverride: 1,
    offsetX: 0,
    offsetY: 0,
    visible: true,
  }));

  root.style.display = 'block';
  renderEditorUI();
  setupCanvas();
  renderPreview();
}

function renderEditorUI() {
  const root = $('#xml-editor-root');
  const scene = editorState.scene;
  const slots = editorState.slots;
  const totalDuration = scene.durationSec || 5;

  root.innerHTML = `
    <div class="editor-layout">
      <div class="editor-slots">
        <h3>Slot Foto (${slots.length})</h3>
        ${slots.map((slot, i) => renderSlotEditor(slot, i)).join('')}
      </div>

      <div class="editor-preview">
        <div class="preview-canvas-wrap">
          <canvas id="xml-preview-canvas"></canvas>
        </div>
        <div class="preview-time-bar">
          <span>⏱</span>
          <input type="range" id="xml-time-slider"
                 min="0" max="${Math.max(1, scene.totalTimeMs)}"
                 value="0" step="16" />
          <span class="time-label" id="xml-time-label">0.00s / ${totalDuration.toFixed(2)}s</span>
        </div>
      </div>
    </div>

    <div class="editor-export-panel">
      <div class="audio-section">
        <h3>Audio <span class="badge-optional">opsional</span></h3>
        <div class="audio-upload-row">
          <input type="file" id="xml-audio-file"
                 accept="audio/*,.mp3,.wav,.m4a,.ogg,.aac,.flac,.opus" />
        </div>
        <div id="xml-audio-status" style="font-size:12px;color:var(--text-muted);margin-top:8px;"></div>
        <div id="xml-audio-info" class="audio-info" style="display:none;">
          <div class="audio-meta">
            <span class="audio-name">-</span>
            <span class="audio-duration">-</span>
          </div>
          <canvas id="xml-audio-waveform" class="audio-waveform"></canvas>
          <div class="audio-controls">
            <button id="xml-audio-play" class="btn">▶ Preview</button>
            <button id="xml-audio-stop" class="btn" disabled>⏹ Stop</button>
            <button id="xml-audio-remove" class="btn btn-ghost">🗑 Hapus</button>
          </div>
          <div class="audio-settings">
            <label>
              <span>Volume: <span id="xml-audio-vol-val">100%</span></span>
              <input type="range" id="xml-audio-volume" min="0" max="100" value="100" />
            </label>
            <label class="checkbox-label">
              <input type="checkbox" id="xml-audio-loop" />
              <span>Loop jika lebih pendek dari video</span>
            </label>
            <label class="checkbox-label">
              <input type="checkbox" id="xml-audio-fadein" />
              <span>Fade in (0.5 detik)</span>
            </label>
            <label class="checkbox-label">
              <input type="checkbox" id="xml-audio-fadeout" />
              <span>Fade out (0.5 detik)</span>
            </label>
          </div>
        </div>
      </div>

      <div class="export-buttons">
        <button id="xml-export-png" class="btn btn-primary">⬇ Export PNG</button>
        <button id="xml-export-video" class="btn btn-primary">▶ Export Video</button>
        <button id="xml-reset-all" class="btn btn-ghost">↺ Reset Semua</button>
      </div>

      <div class="export-progress" id="xml-export-progress">
        <span id="xml-export-progress-text">Memproses…</span>
        <div class="export-progress-bar">
          <div class="export-progress-fill" id="xml-export-progress-fill"></div>
        </div>
        <div class="export-progress-detail" id="xml-export-progress-detail"></div>
      </div>
    </div>
  `;

  slots.forEach((slot, i) => {
    document.querySelector(`#slot-file-${i}`)?.addEventListener('change', (e) => onSlotFileUpload(i, e.target.files?.[0]));
    document.querySelector(`#slot-fit-${i}`)?.addEventListener('change', (e) => { slot.fitMode = e.target.value; renderPreview(); });
    document.querySelector(`#slot-opacity-${i}`)?.addEventListener('input', (e) => { slot.opacityOverride = Number(e.target.value) / 100; renderPreview(); });
    document.querySelector(`#slot-rot-${i}`)?.addEventListener('input', (e) => { slot.rotationOverride = Number(e.target.value); renderPreview(); });
    document.querySelector(`#slot-scale-${i}`)?.addEventListener('input', (e) => { slot.scaleOverride = Number(e.target.value) / 100; renderPreview(); });
    document.querySelector(`#slot-reset-${i}`)?.addEventListener('click', () => resetSlot(i));
  });

  $('#xml-time-slider')?.addEventListener('input', (e) => {
    editorState.timeMs = Number(e.target.value);
    updateTimeLabel();
    renderPreview();
  });

  $('#xml-audio-file')?.addEventListener('change', (e) => onAudioFileUpload(e.target.files?.[0]));
  $('#xml-audio-play')?.addEventListener('click', playAudioPreview);
  $('#xml-audio-stop')?.addEventListener('click', stopAudioPreview);
  $('#xml-audio-remove')?.addEventListener('click', removeAudio);
  $('#xml-audio-volume')?.addEventListener('input', (e) => {
    if (editorState.audio) {
      editorState.audio.volume = Number(e.target.value) / 100;
      const lbl = $('#xml-audio-vol-val');
      if (lbl) lbl.textContent = `${e.target.value}%`;
    }
  });
  $('#xml-audio-loop')?.addEventListener('change', (e) => { if (editorState.audio) editorState.audio.loop = e.target.checked; });
  $('#xml-audio-fadein')?.addEventListener('change', (e) => { if (editorState.audio) editorState.audio.fadeIn = e.target.checked; });
  $('#xml-audio-fadeout')?.addEventListener('change', (e) => { if (editorState.audio) editorState.audio.fadeOut = e.target.checked; });

  $('#xml-export-png')?.addEventListener('click', exportPNG);
  $('#xml-export-video')?.addEventListener('click', exportVideoWithAudio);
  $('#xml-reset-all')?.addEventListener('click', resetAllSlots);
}

function renderSlotEditor(slot, i) {
  return `
    <div class="slot-editor ${slot.uploadedImage ? 'filled' : ''}" id="slot-box-${i}">
      <div class="slot-editor-head">
        <div class="slot-editor-num">${slot.index}</div>
        <div class="slot-editor-name" title="${escapeHtml(slot.fileName)}">${escapeHtml(slot.fileName)}</div>
      </div>
      <div class="slot-editor-thumb" id="slot-thumb-${i}">
        ${slot.uploadedImage ? `<img src="${slot.uploadedImage.src}" alt="" />` : `<span class="placeholder">Belum ada foto</span>`}
      </div>
      <input type="file" id="slot-file-${i}" accept="image/*" />
      <div class="slot-editor-controls">
        <label>Fit Mode
          <select id="slot-fit-${i}">
            <option value="cover" ${slot.fitMode === 'cover' ? 'selected' : ''}>Cover</option>
            <option value="contain" ${slot.fitMode === 'contain' ? 'selected' : ''}>Contain</option>
            <option value="fill" ${slot.fitMode === 'fill' ? 'selected' : ''}>Fill</option>
          </select>
        </label>
        <label>Opacity
          <input type="number" id="slot-opacity-${i}" min="0" max="100" step="5" value="${Math.round(slot.opacityOverride * 100)}" />
        </label>
        <label>Rotasi (°)
          <input type="number" id="slot-rot-${i}" min="-180" max="180" step="1" value="${slot.rotationOverride}" />
        </label>
        <label>Skala (%)
          <input type="number" id="slot-scale-${i}" min="10" max="300" step="5" value="${Math.round(slot.scaleOverride * 100)}" />
        </label>
      </div>
      <button class="slot-editor-reset" id="slot-reset-${i}">↺ Reset Slot</button>
    </div>
  `;
}

function onSlotFileUpload(i, file) {
  if (!file) return;
  const slot = editorState.slots[i];
  if (!slot) return;

  const reader = new FileReader();
  reader.onload = (e) => {
    const img = new Image();
    img.onload = () => {
      slot.uploadedImage = img;
      slot.uploadedFile = file;
      const thumbEl = document.querySelector(`#slot-thumb-${i}`);
      if (thumbEl) thumbEl.innerHTML = `<img src="${img.src}" alt="" />`;
      document.querySelector(`#slot-box-${i}`)?.classList.add('filled');
      renderPreview();
      toast(`Slot #${slot.index} diisi`, 'success', 2000);
    };
    img.onerror = () => toast(`Gagal memuat gambar`, 'error');
    img.src = e.target.result;
  };
  reader.readAsDataURL(file);
}

function resetSlot(i) {
  const slot = editorState.slots[i];
  if (!slot) return;
  slot.fitMode = 'cover';
  slot.opacityOverride = 1;
  slot.rotationOverride = 0;
  slot.scaleOverride = 1;
  slot.offsetX = 0;
  slot.offsetY = 0;
  slot.visible = true;

  const fitSel = document.querySelector(`#slot-fit-${i}`); if (fitSel) fitSel.value = 'cover';
  const opInput = document.querySelector(`#slot-opacity-${i}`); if (opInput) opInput.value = '100';
  const rotInput = document.querySelector(`#slot-rot-${i}`); if (rotInput) rotInput.value = '0';
  const scaleInput = document.querySelector(`#slot-scale-${i}`); if (scaleInput) scaleInput.value = '100';
  renderPreview();
}

function resetAllSlots() {
  editorState.slots.forEach((_, i) => resetSlot(i));
  editorState.timeMs = 0;
  const slider = $('#xml-time-slider');
  if (slider) slider.value = '0';
  updateTimeLabel();
  toast('Semua slot direset', 'info', 2000);
}

function updateTimeLabel() {
  const el = $('#xml-time-label');
  if (!el) return;
  const duration = editorState.scene.durationSec || 5;
  const cur = editorState.timeMs / 1000;
  el.textContent = `${cur.toFixed(2)}s / ${duration.toFixed(2)}s`;
}

function setupCanvas() {
  const canvas = $('#xml-preview-canvas');
  if (!canvas) return;
  const scene = editorState.scene;
  const maxSide = 540;
  const ratio = Math.min(maxSide / scene.width, maxSide / scene.height, 1);
  canvas.width = Math.round(scene.width * ratio);
  canvas.height = Math.round(scene.height * ratio);
  canvas.style.width = `${canvas.width}px`;
  canvas.style.height = `${canvas.height}px`;
  editorState.canvas = canvas;
  editorState.ctx = canvas.getContext('2d');
}

function isSlotVisibleAt(slot, timeMs) {
  if (!slot.layer) return true;
  const start = slot.layer.startTimeMs || 0;
  const end = slot.layer.endTimeMs || Infinity;
  return timeMs >= start && timeMs < end;
}

function renderPreview() {
  if (!editorState.canvas) return;
  const { ctx, canvas } = editorState;
  const scene = editorState.scene;
  const slots = editorState.slots;
  const timeMs = editorState.timeMs;

  ctx.clearRect(0, 0, canvas.width, canvas.height);
  ctx.fillStyle = scene.bgcolor || '#000000';
  ctx.fillRect(0, 0, canvas.width, canvas.height);

  const scaleX = canvas.width / scene.width;
  const scaleY = canvas.height / scene.height;

  for (const slot of slots) {
    if (!slot.visible) continue;
    if (slot.layer && !isSlotVisibleAt(slot, timeMs)) continue;

    const transform = slot.layer?.transform || {
      x: scene.width / 2, y: scene.height / 2,
      scaleX: 100, scaleY: 100, rotation: 0, opacity: 100,
    };

    const finalOpacity = (transform.opacity / 100) * slot.opacityOverride;
    const finalRotation = (transform.rotation + slot.rotationOverride) * Math.PI / 180;
    const finalScaleX = (transform.scaleX / 100) * slot.scaleOverride;
    const finalScaleY = (transform.scaleY / 100) * slot.scaleOverride;

    ctx.save();
    ctx.globalAlpha = Math.max(0, Math.min(1, finalOpacity));
    ctx.translate(transform.x * scaleX, transform.y * scaleY);
    ctx.rotate(finalRotation);
    ctx.scale(finalScaleX, finalScaleY);

    if (slot.uploadedImage) {
      const img = slot.uploadedImage;
      const sceneW = scene.width * scaleX;
      const sceneH = scene.height * scaleY;
      let drawW, drawH;
      if (slot.fitMode === 'fill') { drawW = sceneW; drawH = sceneH; }
      else if (slot.fitMode === 'contain') {
        const r = Math.min(sceneW / img.width, sceneH / img.height);
        drawW = img.width * r; drawH = img.height * r;
      } else {
        const r = Math.max(sceneW / img.width, sceneH / img.height);
        drawW = img.width * r; drawH = img.height * r;
      }
      ctx.drawImage(img, -drawW / 2, -drawH / 2, drawW, drawH);
    } else {
      const phW = scene.width * scaleX;
      const phH = scene.height * scaleY;
      ctx.fillStyle = 'rgba(212, 175, 55, 0.12)';
      ctx.fillRect(-phW / 2, -phH / 2, phW, phH);
      ctx.strokeStyle = 'rgba(212, 175, 55, 0.5)';
      ctx.lineWidth = 2;
      ctx.strokeRect(-phW / 2, -phH / 2, phW, phH);
      ctx.fillStyle = 'rgba(255, 255, 255, 0.5)';
      ctx.font = `bold ${Math.max(16, scene.width * scaleX * 0.05)}px Georgia, serif`;
      ctx.textAlign = 'center';
      ctx.textBaseline = 'middle';
      ctx.fillText(`Slot #${slot.index}`, 0, 0);
    }
    ctx.restore();
  }
}

async function renderToCanvas(ctx, width, height, timeMs) {
  const scene = editorState.scene;
  const slots = editorState.slots;

  ctx.clearRect(0, 0, width, height);
  ctx.fillStyle = scene.bgcolor || '#000000';
  ctx.fillRect(0, 0, width, height);

  const scaleX = width / scene.width;
  const scaleY = height / scene.height;

  for (const slot of slots) {
    if (!slot.visible) continue;
    if (slot.layer && !isSlotVisibleAt(slot, timeMs)) continue;

    const transform = slot.layer?.transform || {
      x: scene.width / 2, y: scene.height / 2,
      scaleX: 100, scaleY: 100, rotation: 0, opacity: 100,
    };

    const finalOpacity = (transform.opacity / 100) * slot.opacityOverride;
    const finalRotation = (transform.rotation + slot.rotationOverride) * Math.PI / 180;
    const finalScaleX = (transform.scaleX / 100) * slot.scaleOverride;
    const finalScaleY = (transform.scaleY / 100) * slot.scaleOverride;

    ctx.save();
    ctx.globalAlpha = Math.max(0, Math.min(1, finalOpacity));
    ctx.translate(transform.x * scaleX, transform.y * scaleY);
    ctx.rotate(finalRotation);
    ctx.scale(finalScaleX, finalScaleY);

    if (slot.uploadedImage) {
      const img = slot.uploadedImage;
      const sceneW = scene.width * scaleX;
      const sceneH = scene.height * scaleY;
      let drawW, drawH;
      if (slot.fitMode === 'fill') { drawW = sceneW; drawH = sceneH; }
      else if (slot.fitMode === 'contain') {
        const r = Math.min(sceneW / img.width, sceneH / img.height);
        drawW = img.width * r; drawH = img.height * r;
      } else {
        const r = Math.max(sceneW / img.width, sceneH / img.height);
        drawW = img.width * r; drawH = img.height * r;
      }
      ctx.drawImage(img, -drawW / 2, -drawH / 2, drawW, drawH);
    } else {
      const phW = scene.width * scaleX;
      const phH = scene.height * scaleY;
      ctx.fillStyle = 'rgba(212, 175, 55, 0.12)';
      ctx.fillRect(-phW / 2, -phH / 2, phW, phH);
      ctx.strokeStyle = 'rgba(212, 175, 55, 0.5)';
      ctx.lineWidth = 3;
      ctx.strokeRect(-phW / 2, -phH / 2, phW, phH);
    }
    ctx.restore();
  }
}

// ═══════════════════════════════════════════════════════════════════════════
// AUDIO
// ═══════════════════════════════════════════════════════════════════════════
async function onAudioFileUpload(file) {
  if (!file) return;
  if (file.size > 100 * 1024 * 1024) { toast('Audio terlalu besar (maks 100 MB)', 'error'); return; }

  const statusEl = $('#xml-audio-status');
  if (statusEl) statusEl.textContent = '⏳ Membaca file audio…';

  try {
    const arrayBuffer = await file.arrayBuffer();
    const DecodeCtx = window.AudioContext || window.webkitAudioContext;
    if (!DecodeCtx) throw new Error('Browser tidak mendukung AudioContext');
    const decodeCtx = new DecodeCtx();
    const buffer = await decodeCtx.decodeAudioData(arrayBuffer);
    await decodeCtx.close();

    editorState.audio = {
      file, fileName: file.name, buffer,
      duration: buffer.duration,
      volume: 1.0, loop: false, fadeIn: false, fadeOut: false,
      previewCtx: null, previewSource: null, previewGain: null, isPlaying: false,
    };

    renderAudioInfo();
    if (statusEl) statusEl.textContent = '';
    toast(`Audio dimuat: ${file.name} (${buffer.duration.toFixed(1)}s)`, 'success');
  } catch (err) {
    console.error('Audio decode error:', err);
    if (statusEl) statusEl.textContent = `✕ Gagal: ${err.message}`;
    toast(`Gagal memuat audio: ${err.message}`, 'error', 5000);
  }
}

function renderAudioInfo() {
  const audio = editorState.audio;
  const infoEl = $('#xml-audio-info');
  if (!infoEl) return;
  if (!audio?.buffer) { infoEl.style.display = 'none'; return; }

  infoEl.style.display = 'flex';
  infoEl.querySelector('.audio-name').textContent = audio.fileName;
  infoEl.querySelector('.audio-duration').textContent = `${audio.duration.toFixed(2)}s`;

  const canvas = infoEl.querySelector('#xml-audio-waveform');
  if (canvas) drawWaveform(audio.buffer, canvas);

  const volEl = infoEl.querySelector('#xml-audio-volume');
  const volVal = infoEl.querySelector('#xml-audio-vol-val');
  if (volEl) volEl.value = Math.round(audio.volume * 100);
  if (volVal) volVal.textContent = `${Math.round(audio.volume * 100)}%`;

  const loopEl = infoEl.querySelector('#xml-audio-loop'); if (loopEl) loopEl.checked = audio.loop;
  const fadeInEl = infoEl.querySelector('#xml-audio-fadein'); if (fadeInEl) fadeInEl.checked = audio.fadeIn;
  const fadeOutEl = infoEl.querySelector('#xml-audio-fadeout'); if (fadeOutEl) fadeOutEl.checked = audio.fadeOut;

  const playBtn = infoEl.querySelector('#xml-audio-play'); const stopBtn = infoEl.querySelector('#xml-audio-stop');
  if (playBtn) playBtn.disabled = false;
  if (stopBtn) stopBtn.disabled = true;
}

function drawWaveform(buffer, canvas) {
  const dpr = window.devicePixelRatio || 1;
  const displayW = Math.max(300, canvas.clientWidth || 600);
  const displayH = 60;

  canvas.width = displayW * dpr;
  canvas.height = displayH * dpr;
  canvas.style.height = `${displayH}px`;

  const ctx = canvas.getContext('2d');
  ctx.scale(dpr, dpr);

  ctx.fillStyle = '#030308';
  ctx.fillRect(0, 0, displayW, displayH);

  ctx.strokeStyle = 'rgba(212, 175, 55, 0.15)';
  ctx.lineWidth = 1;
  ctx.beginPath();
  ctx.moveTo(0, displayH / 2);
  ctx.lineTo(displayW, displayH / 2);
  ctx.stroke();

  const ch0 = buffer.getChannelData(0);
  const ch1 = buffer.numberOfChannels > 1 ? buffer.getChannelData(1) : ch0;
  const step = Math.max(1, Math.floor(ch0.length / displayW));
  const amp = displayH / 2 - 2;

  ctx.strokeStyle = '#d4af37';
  ctx.lineWidth = 1;
  ctx.beginPath();

  for (let i = 0; i < displayW; i++) {
    let min = 1, max = -1;
    const start = i * step;
    const end = Math.min(start + step, ch0.length);
    for (let j = start; j < end; j++) {
      const s = (ch0[j] + ch1[j]) / 2;
      if (s < min) min = s;
      if (s > max) max = s;
    }
    ctx.moveTo(i, displayH / 2 + min * amp);
    ctx.lineTo(i, displayH / 2 + max * amp);
  }
  ctx.stroke();
}

async function playAudioPreview() {
  const audio = editorState.audio;
  if (!audio?.buffer) return;
  stopAudioPreview();
  try {
    const Ctx = window.AudioContext || window.webkitAudioContext;
    const ctx = new Ctx();
    if (ctx.state === 'suspended') await ctx.resume();
    const source = ctx.createBufferSource();
    source.buffer = audio.buffer;
    source.loop = audio.loop;
    const gain = ctx.createGain();
    gain.gain.value = audio.volume;
    source.connect(gain);
    gain.connect(ctx.destination);
    source.start();

    audio.previewCtx = ctx;
    audio.previewSource = source;
    audio.previewGain = gain;
    audio.isPlaying = true;

    const playBtn = $('#xml-audio-play'); const stopBtn = $('#xml-audio-stop');
    if (playBtn) playBtn.disabled = true;
    if (stopBtn) stopBtn.disabled = false;

    source.onended = () => {
      audio.isPlaying = false;
      if (playBtn) playBtn.disabled = false;
      if (stopBtn) stopBtn.disabled = true;
    };
  } catch (err) { toast(`Preview gagal: ${err.message}`, 'error'); }
}

function stopAudioPreview() {
  const audio = editorState.audio;
  if (!audio) return;
  if (audio.previewSource) { try { audio.previewSource.stop(); } catch {} }
  if (audio.previewCtx) audio.previewCtx.close().catch(() => {});
  audio.previewCtx = null;
  audio.previewSource = null;
  audio.previewGain = null;
  audio.isPlaying = false;
  const playBtn = $('#xml-audio-play'); const stopBtn = $('#xml-audio-stop');
  if (playBtn) playBtn.disabled = false;
  if (stopBtn) stopBtn.disabled = true;
}

function removeAudio() {
  stopAudioPreview();
  editorState.audio = null;
  const fileInput = $('#xml-audio-file'); if (fileInput) fileInput.value = '';
  const statusEl = $('#xml-audio-status'); if (statusEl) statusEl.textContent = '';
  renderAudioInfo();
  toast('Audio dihapus', 'info', 2000);
}

// ═══════════════════════════════════════════════════════════════════════════
// EXPORT PNG
// ═══════════════════════════════════════════════════════════════════════════
async function exportPNG() {
  const btn = $('#xml-export-png');
  btn.disabled = true;
  btn.textContent = '⏳ Merender PNG…';

  try {
    const scene = editorState.scene;
    const canvas = document.createElement('canvas');
    canvas.width = scene.exportWidth || scene.width;
    canvas.height = scene.exportHeight || scene.height;
    const ctx = canvas.getContext('2d');
    await renderToCanvas(ctx, canvas.width, canvas.height, editorState.timeMs);

    canvas.toBlob((blob) => {
      if (!blob) { toast('Gagal membuat PNG', 'error'); return; }
      const url = URL.createObjectURL(blob);
      const a = document.createElement('a');
      a.href = url;
      a.download = `irgxymods-${sanitizeFileName(scene.title || 'frame')}.png`;
      a.click();
      URL.revokeObjectURL(url);
      toast('PNG berhasil diunduh!', 'success');
    }, 'image/png');
  } catch (err) {
    toast(`Export PNG gagal: ${err.message}`, 'error');
  } finally {
    btn.disabled = false;
    btn.textContent = '⬇ Export PNG';
  }
}

// ═══════════════════════════════════════════════════════════════════════════
// EXPORT VIDEO + AUDIO
// ═══════════════════════════════════════════════════════════════════════════
function pickMimeType(hasAudio) {
  const videoOnly = [
    'video/mp4;codecs=avc1.42E01E', 'video/mp4;codecs=avc1.4d002a', 'video/mp4;codecs=avc1', 'video/mp4',
    'video/webm;codecs=vp9', 'video/webm;codecs=vp8', 'video/webm',
  ];
  const videoAudio = [
    'video/mp4;codecs=avc1.42E01E,mp4a.40.2', 'video/mp4;codecs=avc1.4d002a,mp4a.40.2', 'video/mp4;codecs=avc1,mp4a', 'video/mp4',
    'video/webm;codecs=vp9,opus', 'video/webm;codecs=vp8,opus', 'video/webm;codecs=vp9', 'video/webm;codecs=vp8', 'video/webm',
  ];
  const list = hasAudio ? videoAudio : videoOnly;
  for (const mime of list) {
    try { if (MediaRecorder.isTypeSupported(mime)) return mime; } catch {}
  }
  return '';
}

function computeExportBitrate() {
  const scene = editorState.scene;
  const w = scene.exportWidth || scene.width;
  const h = scene.exportHeight || scene.height;
  const fps = Math.min(60, scene.fps || 30);
  const areaFactor = Math.pow((w * h) / (1080 * 1080), 0.72);
  const fpsFactor = Math.pow(Math.max(24, fps) / 30, 0.6);
  return Math.round(Math.max(2_000_000, Math.min(18_000_000, 5_300_000 * areaFactor * fpsFactor)));
}

async function setupAudioForRecording() {
  const audio = editorState.audio;
  if (!audio?.buffer) return null;
  const Ctx = window.AudioContext || window.webkitAudioContext;
  if (!Ctx) throw new Error('Browser tidak mendukung AudioContext');

  const ctx = new Ctx();
  if (ctx.state === 'suspended') await ctx.resume();
  const source = ctx.createBufferSource();
  source.buffer = audio.buffer;
  source.loop = audio.loop;
  const gain = ctx.createGain();
  gain.gain.value = audio.volume;

  const now = ctx.currentTime;
  if (audio.fadeIn) {
    gain.gain.setValueAtTime(0, now);
    gain.gain.linearRampToValueAtTime(audio.volume, now + 0.5);
  }
  if (audio.fadeOut) {
    const videoDuration = editorState.scene.durationSec || 5;
    const fadeStart = Math.max(0.5, videoDuration - 0.5);
    gain.gain.setValueAtTime(audio.volume, now + fadeStart);
    gain.gain.linearRampToValueAtTime(0, now + videoDuration);
  }

  source.connect(gain);
  gain.connect(ctx.destination);
  const dest = ctx.createMediaStreamDestination();
  gain.connect(dest);
  return { ctx, source, gain, dest };
}

async function exportVideoWithAudio() {
  if (typeof MediaRecorder === 'undefined') {
    toast('Browser tidak mendukung MediaRecorder', 'error');
    return;
  }

  const btn = $('#xml-export-video');
  const progressEl = $('#xml-export-progress');
  const progressText = $('#xml-export-progress-text');
  const progressFill = $('#xml-export-progress-fill');
  const progressDetail = $('#xml-export-progress-detail');

  btn.disabled = true;
  btn.textContent = '⏳ Merender Video…';
  progressEl.classList.add('visible');
  progressText.textContent = 'Mempersiapkan render…';
  progressFill.style.width = '0%';
  progressDetail.textContent = '';

  let audioSetup = null;

  try {
    const scene = editorState.scene;
    const fps = Math.min(60, Math.max(1, scene.fps || 30));
    const durationMs = scene.totalTimeMs || 5000;
    const totalFrames = Math.max(1, Math.ceil((durationMs / 1000) * fps));

    const canvas = document.createElement('canvas');
    canvas.width = scene.exportWidth || scene.width;
    canvas.height = scene.exportHeight || scene.height;
    const ctx = canvas.getContext('2d');

    if (editorState.audio?.buffer) {
      progressText.textContent = 'Menyiapkan audio…';
      try { audioSetup = await setupAudioForRecording(); }
      catch (err) { console.warn('Audio setup gagal:', err); audioSetup = null; }
    }

    const canvasStream = canvas.captureStream(fps);
    const tracks = [...canvasStream.getVideoTracks()];
    if (audioSetup?.dest) tracks.push(...audioSetup.dest.stream.getAudioTracks());
    const combinedStream = new MediaStream(tracks);

    const mimeType = pickMimeType(Boolean(audioSetup));
    if (!mimeType) throw new Error('Browser tidak mendukung format video yang bisa direkam');
    editorState.exportMime = mimeType;

    const bitrate = computeExportBitrate();
    const recorder = new MediaRecorder(combinedStream, {
      mimeType, videoBitsPerSecond: bitrate, audioBitsPerSecond: 192_000,
    });

    const chunks = [];
    recorder.ondataavailable = (e) => { if (e.data && e.data.size > 0) chunks.push(e.data); };
    const stopPromise = new Promise((resolve) => { recorder.onstop = resolve; });
    const errorPromise = new Promise((_, reject) => {
      recorder.onerror = (e) => reject(new Error(e.error?.message || 'MediaRecorder error'));
    });

    recorder.start(100);
    if (audioSetup?.source) { try { audioSetup.source.start(); } catch (err) { console.warn(err); } }

    const startTime = performance.now();
    for (let f = 0; f < totalFrames; f++) {
      const targetMs = startTime + (f / fps) * 1000;
      const wait = targetMs - performance.now();
      if (wait > 0) await sleep(wait);
      await renderToCanvas(ctx, canvas.width, canvas.height, (f / fps) * 1000);
      const pct = Math.round(((f + 1) / totalFrames) * 100);
      progressFill.style.width = `${pct}%`;
      const timeSec = ((f + 1) / fps).toFixed(2);
      progressText.textContent = `Rendering frame ${f + 1}/${totalFrames}`;
      progressDetail.textContent = `${timeSec}s / ${(totalFrames / fps).toFixed(2)}s · ${pct}% · ${mimeType.split(';')[0]}`;
    }

    await sleep(300);
    if (audioSetup?.source) { try { audioSetup.source.stop(); } catch {} }
    recorder.stop();
    await Promise.race([stopPromise, errorPromise]);
    if (audioSetup?.ctx) { try { await audioSetup.ctx.close(); } catch {} }

    const isMP4 = mimeType.startsWith('video/mp4');
    const ext = isMP4 ? 'mp4' : 'webm';
    const blob = new Blob(chunks, { type: mimeType.split(';')[0] });
    if (blob.size === 0) throw new Error('Hasil rekaman kosong — coba refresh & ulangi');

    const url = URL.createObjectURL(blob);
    const a = document.createElement('a');
    a.href = url;
    a.download = `irgxymods-${sanitizeFileName(scene.title || 'video')}.${ext}`;
    a.click();
    setTimeout(() => URL.revokeObjectURL(url), 2000);

    const sizeMB = (blob.size / 1024 / 1024).toFixed(2);
    progressText.textContent = `✓ Selesai (${sizeMB} MB, format ${ext.toUpperCase()})`;
    progressDetail.textContent = audioSetup ? 'Video + Audio tergabung' : 'Video tanpa audio';
    toast(`Export ${ext.toUpperCase()} berhasil! (${sizeMB} MB)`, 'success', 5000);
  } catch (err) {
    console.error('Export video error:', err);
    progressText.textContent = `✕ Gagal: ${err.message}`;
    progressDetail.textContent = '';
    toast(`Export gagal: ${err.message}`, 'error', 6000);
  } finally {
    if (audioSetup?.ctx) { try { await audioSetup.ctx.close(); } catch {} }
    btn.disabled = false;
    btn.textContent = '▶ Export Video';
  }
}

// ═══════════════════════════════════════════════════════════════════════════
// DIAGNOSTIC
// ═══════════════════════════════════════════════════════════════════════════
async function runDiagnostic() {
  const el = $('#diag-result');
  el.innerHTML = '<div class="empty"><div class="spinner"></div>Menjalankan diagnostik…</div>';
  try {
    const data = await apiFetch('/api/diagnose');
    el.innerHTML = data.checks.map((c) => `
      <div class="diag-item ${c.ok ? 'ok' : 'fail'}">
        <span class="diag-icon">${c.ok ? '✓' : '✕'}</span>
        <div style="flex:1">
          <div class="diag-name">${escapeHtml(c.name)}</div>
          <div class="diag-detail">${c.ok
            ? (c.ms ? `${c.ms}ms` : c.path || c.note || (c.data?.userExport !== undefined ? `cloud render: ${c.data?.userExport ? 'AKTIF' : 'TIDAK AKTIF'}` : 'OK'))
            : `Error: ${escapeHtml(c.error || 'unknown')}${c.status ? ` (HTTP ${c.status})` : ''}`}</div>
        </div>
      </div>
    `).join('');
    if (data.ok) toast('Semua pengecekan OK', 'success');
    else toast('Ada pengecekan yang gagal', 'error', 5000);
  } catch (err) {
    el.innerHTML = `<div class="result-error">✕ ${escapeHtml(err.message)}</div>`;
  }
}

$('#diag-btn').addEventListener('click', runDiagnostic);

// ═══════════════════════════════════════════════════════════════════════════
// INIT
// ═══════════════════════════════════════════════════════════════════════════
doSearch(1);
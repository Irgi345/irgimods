'use strict';

// ═══════════════════════════════════════════════════════════════════════════
// STATE
// ═══════════════════════════════════════════════════════════════════════════
const state = {
  search: { page: 1, lastQuery: '', lastResult: null },
  exportPhotos: [],
  exportTemplate: null,
  currentJob: null,
  sse: null,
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

async function apiFetch(url, opts = {}) {
  const res = await fetch(url, opts);
  const text = await res.text();
  let data = null;
  try { data = text ? JSON.parse(text) : {}; } catch { data = { raw: text }; }
  if (!res.ok) throw new Error(data.error || data.message || `HTTP ${res.status}`);
  return data;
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
      resultsEl.innerHTML = '<div class="empty" style="grid-column:1/-1"><div class="icon">📭</div>Tidak ada template ditemukan.</div>';
      return;
    }

    resultsEl.innerHTML = data.items.map((it) => renderCard(it)).join('');
    resultsEl.querySelectorAll('.card').forEach((card) => {
      card.addEventListener('click', (e) => {
        if (e.target.closest('.btn')) return;
        openInfo(it_id(card));
      });
    });
  } catch (err) {
    resultsEl.innerHTML = `<div class="result-error" style="grid-column:1/-1">${escapeHtml(err.message)}</div>`;
  }
}

function it_id(el) { return el.dataset.id; }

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
          <button class="btn" onclick="openInfo('${escapeHtml(it.id)}')">ℹ️ Detail</button>
          <button class="btn btn-primary" onclick="openExport('${escapeHtml(it.id)}')">🎬 Export</button>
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
  // Switch to info tab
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
    resultEl.innerHTML = `<div class="result-error">${escapeHtml(err.message)}</div>`;
  }
}

function renderInfo(info) {
  const slotsHtml = info.slots.length
    ? `<div class="slot-list">
        <h3 style="margin-bottom:10px;font-size:14px;color:var(--text-muted)">Slot Media (${info.slots.length})</h3>
        ${info.slots.map((s) => `
          <div class="slot-item">
            <div class="slot-num">${s.index}</div>
            <div style="flex:1">
              <strong>${s.type}</strong> · ${s.width || '?'}×${s.height || '?'} (${s.ratio || '?'})
              ${s.key ? `· <code style="color:var(--text-dim)">${escapeHtml(s.key)}</code>` : ''}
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
          <div class="card-badges" style="margin-bottom:10px">
            ${appBadge(info.app)} ${tierBadge(info.tier)}
            ${info.needsLogin ? '<span class="badge badge-pro">Wajib Login Pro</span>' : '<span class="badge badge-free">Guest OK</span>'}
          </div>
          <p>🆔 <strong>${escapeHtml(info.id)}</strong></p>
          <p>🔗 <a href="${escapeHtml(info.url)}" target="_blank" rel="noopener" style="color:var(--primary)">${escapeHtml(info.url)}</a></p>
          <div style="margin-top:14px;display:flex;gap:8px;flex-wrap:wrap">
            <button class="btn btn-primary" onclick="openExport('${escapeHtml(info.id)}')">🎬 Export Video</button>
            ${info.previewUrl ? `<a class="btn" href="${escapeHtml(info.previewUrl)}" target="_blank" rel="noopener">👁 Preview MP4</a>` : ''}
          </div>
        </div>
      </div>

      <div class="kv-grid">
        <div class="kv"><div class="k">Engine</div><div class="v">${escapeHtml(info.engine || '-')}</div></div>
        <div class="kv"><div class="k">Resolusi</div><div class="v">${info.width || '?'}×${info.height || '?'}</div></div>
        <div class="kv"><div class="k">Rasio</div><div class="v">${escapeHtml(info.ratio || '-')}</div></div>
        <div class="kv"><div class="k">FPS</div><div class="v">${info.fps || '-'}</div></div>
        <div class="kv"><div class="k">Durasi</div><div class="v">${formatDuration(info.duration_s)}</div></div>
        <div class="kv"><div class="k">Jumlah Slot</div><div class="v">${info.slotCount}</div></div>
        <div class="kv"><div class="k">Layer Teks</div><div class="v">${info.textsCount}</div></div>
        <div class="kv"><div class="k">Author</div><div class="v">${escapeHtml(info.author || '-')}</div></div>
      </div>

      ${slotsHtml}

      ${info.directPresetUrl ? `
        <div style="margin-top:14px;padding:12px;background:rgba(99,102,241,0.1);border:1px solid rgba(99,102,241,0.3);border-radius:var(--radius);font-size:13px">
          <strong style="color:var(--primary)">Direct Preset URL:</strong><br>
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
// CREATE (IMPORT)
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
        if (data.type === 'log') {
          addLog(logEl, data.msg);
        } else if (data.type === 'done') {
          finalResult = data.result;
          es.close();
          resolve();
        } else if (data.type === 'failed') {
          es.close();
          reject(new Error(data.error));
        }
      };
      es.onerror = () => { es.close(); reject(new Error('Koneksi SSE terputus')); };
    });

    renderCreateResult(finalResult);
  } catch (err) {
    resultEl.innerHTML = `<div class="result-error">❌ ${escapeHtml(err.message)}</div>`;
    toast(err.message, 'error');
  } finally {
    $('#create-btn').disabled = false;
  }
}

function renderCreateResult(r) {
  const resultEl = $('#create-result');
  if (r.status === 'no_preset_found' || r.status === 'awaiting_review') {
    resultEl.innerHTML = `<div class="result-error">⚠️ ${escapeHtml(r.message)}</div>`;
    return;
  }
  resultEl.innerHTML = `
    <div class="detail-card">
      <h3 style="margin-bottom:12px;color:var(--success)">✅ ${r.status === 'exists' ? 'Template sudah tersedia' : 'Import berhasil'}</h3>
      <div class="kv-grid">
        ${r.id ? `<div class="kv"><div class="k">ID</div><div class="v">${escapeHtml(r.id)}</div></div>` : ''}
        ${r.title ? `<div class="kv"><div class="k">Judul</div><div class="v">${escapeHtml(r.title)}</div></div>` : ''}
        ${r.ratio ? `<div class="kv"><div class="k">Rasio</div><div class="v">${escapeHtml(r.ratio)}</div></div>` : ''}
        ${r.slots ? `<div class="kv"><div class="k">Slots</div><div class="v">${r.slots}</div></div>` : ''}
        ${r.duration_s ? `<div class="kv"><div class="k">Durasi</div><div class="v">${formatDuration(r.duration_s)}</div></div>` : ''}
      </div>
      ${r.url ? `<div style="margin-top:14px"><a href="${escapeHtml(r.url)}" target="_blank" rel="noopener" style="color:var(--primary)">${escapeHtml(r.url)}</a></div>` : ''}
      <div style="margin-top:14px;display:flex;gap:8px">
        ${r.id ? `<button class="btn btn-primary" onclick="openInfo('${escapeHtml(r.id)}')">ℹ️ Lihat Detail</button>` : ''}
        ${r.id ? `<button class="btn" onclick="openExport('${escapeHtml(r.id)}')">🎬 Export</button>` : ''}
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
             style="width:60px;aspect-ratio:9/16;object-fit:cover;border-radius:8px;background:var(--bg-input)"
             onerror="this.style.display='none'" />
        <div style="flex:1">
          <div style="font-weight:600;margin-bottom:4px">${escapeHtml(info.title || '(tanpa judul)')}</div>
          <div class="card-badges">
            ${appBadge(info.app)} ${tierBadge(info.tier)}
            <span class="badge">${info.slotCount} slot</span>
            <span class="badge">${escapeHtml(info.ratio || '-')}</span>
            <span class="badge">${formatDuration(info.duration_s)}</span>
          </div>
        </div>
      </div>
      ${info.needsLogin ? '<div class="result-error" style="margin-top:10px">⚠️ Template ini bertipe PRO — export tidak tersedia untuk guest.</div>' : ''}
      <div style="margin-top:10px;font-size:13px;color:var(--text-muted)">
        Upload <strong>${info.slotCount}</strong> foto sesuai urutan slot.
      </div>
    `;
  } catch (err) {
    state.exportTemplate = null;
    infoEl.innerHTML = `<div class="result-error">${escapeHtml(err.message)}</div>`;
  }
}

$('#export-fetch').addEventListener('click', () => {
  const v = $('#export-id').value.trim();
  if (v) fetchExportTemplateInfo(v);
});
$('#export-id').addEventListener('keypress', (e) => {
  if (e.key === 'Enter') { const v = $('#export-id').value.trim(); if (v) fetchExportTemplateInfo(v); }
});

// Photos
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
        if (data.type === 'log') {
          addLog(logEl, data.msg);
        } else if (data.type === 'done') {
          finalResult = data.result;
          es.close();
          resolve();
        } else if (data.type === 'failed') {
          es.close();
          reject(new Error(data.error));
        }
      };
      es.onerror = () => { es.close(); reject(new Error('Koneksi SSE terputus')); };
    });

    renderExportResult(finalResult);
    toast('Export berhasil! 🎉', 'success');
  } catch (err) {
    resultEl.innerHTML = `<div class="result-error">❌ ${escapeHtml(err.message)}</div>`;
    toast(err.message, 'error', 5000);
  } finally {
    $('#export-go').disabled = false;
  }
}

function renderExportResult(r) {
  const resultEl = $('#export-result');
  resultEl.innerHTML = `
    <div class="result-success">
      <h2>✅ Export Berhasil!</h2>
      <div class="kv-grid" style="text-align:left;margin-bottom:16px">
        <div class="kv"><div class="k">Template</div><div class="v">${escapeHtml(r.title || r.templateId)}</div></div>
        <div class="kv"><div class="k">Metode</div><div class="v">${escapeHtml(r.method)}</div></div>
        <div class="kv"><div class="k">Resolusi</div><div class="v">${r.width}×${r.height} @ ${r.fps}fps</div></div>
        <div class="kv"><div class="k">Ukuran</div><div class="v">${formatBytes(r.bytes)}</div></div>
      </div>
      <a class="download-btn" href="${escapeHtml(r.downloadUrl)}" download>
        ⬇️ Download ${escapeHtml(r.fileName || 'video.mp4')}
      </a>
    </div>
  `;
}

$('#export-go').addEventListener('click', startExport);

// ═══════════════════════════════════════════════════════════════════════════
// INIT
// ═══════════════════════════════════════════════════════════════════════════
doSearch(1);

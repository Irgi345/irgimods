'use strict';

// ═══════════════════════════════════════════════════════════════════
// STATE
// ═══════════════════════════════════════════════════════════════════
const S = {
  search: { page: 1, lastResult: null },
  exportPhotos: [],
  exportTemplate: null,
};

const E = {
  scene: null,
  slots: [],
  timeMs: 0,
  canvas: null,
  ctx: null,
  audio: null,
};

// ═══════════════════════════════════════════════════════════════════
// HELPERS
// ═══════════════════════════════════════════════════════════════════
const $ = (s) => document.querySelector(s);
const $$ = (s) => document.querySelectorAll(s);
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

function toast(msg, type = 'info', dur = 3000) {
  const el = $('#toast');
  el.textContent = msg;
  el.className = `toast show ${type}`;
  clearTimeout(el._t);
  el._t = setTimeout(() => { el.className = 'toast'; }, dur);
}

const esc = (s) => String(s ?? '').replace(/[&<>"']/g, (c) => ({
  '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;',
}[c]));

function fmtDur(s) {
  const n = Number(s);
  if (!Number.isFinite(n) || n <= 0) return '—';
  const r = Math.round(n);
  return `${Math.floor(r / 60)}:${String(r % 60).padStart(2, '0')}`;
}

function fmtBytes(b) {
  const n = Number(b) || 0;
  if (n < 1024) return `${n} B`;
  if (n < 1024 * 1024) return `${(n / 1024).toFixed(1)} KB`;
  return `${(n / (1024 * 1024)).toFixed(2)} MB`;
}

function sanitize(s) {
  return String(s).replace(/[^a-z0-9\-_]+/gi, '-').replace(/^-+|-+$/g, '').slice(0, 50) || 'output';
}

function appBadge(app) {
  if (app === 'alight-motion') return '<span class="badge badge-am">AM</span>';
  if (app === 'capcut') return '<span class="badge badge-cc">CapCut</span>';
  return '';
}

function tierBadge(tier) {
  return tier === 'pro' ? '<span class="badge badge-pro">PRO</span>' : '<span class="badge badge-free">FREE</span>';
}

async function api(url, opts = {}) {
  const res = await fetch(url, opts);
  const text = await res.text();
  let data = null;
  try { data = text ? JSON.parse(text) : {}; } catch { data = { raw: text }; }
  if (!res.ok) {
    const err = new Error(data.error || data.message || `HTTP ${res.status}`);
    err.status = res.status;
    err.data = data;
    throw err;
  }
  return data;
}

// NDJSON streaming reader
async function streamNDJSON(res, onLog, onDone, onError) {
  if (!res.body) throw new Error('Response body tidak tersedia');
  const reader = res.body.getReader();
  const dec = new TextDecoder();
  let buf = '';

  while (true) {
    const { done, value } = await reader.read();
    if (done) break;
    buf += dec.decode(value, { stream: true });
    let nl;
    while ((nl = buf.indexOf('\n')) !== -1) {
      const line = buf.slice(0, nl).trim();
      buf = buf.slice(nl + 1);
      if (!line) continue;
      try {
        const obj = JSON.parse(line);
        if (obj.type === 'log') onLog(obj.msg);
        else if (obj.type === 'done') onDone(obj);
        else if (obj.type === 'error') onError(obj.error);
      } catch {}
    }
  }
  if (buf.trim()) {
    try {
      const obj = JSON.parse(buf.trim());
      if (obj.type === 'log') onLog(obj.msg);
      else if (obj.type === 'done') onDone(obj);
      else if (obj.type === 'error') onError(obj.error);
    } catch {}
  }
}

function addLog(el, msg) {
  if (!el) return;
  el.classList.add('visible');
  const line = document.createElement('div');
  line.className = 'log-line';
  line.textContent = msg;
  el.appendChild(line);
  el.scrollTop = el.scrollHeight;
}

// ═══════════════════════════════════════════════════════════════════
// TABS
// ═══════════════════════════════════════════════════════════════════
$$('.nav-btn').forEach((btn) => {
  btn.addEventListener('click', () => {
    $$('.nav-btn').forEach((b) => b.classList.toggle('active', b === btn));
    $$('.tab-panel').forEach((p) => p.classList.toggle('active', p.id === `panel-${btn.dataset.tab}`));
  });
});

// ═══════════════════════════════════════════════════════════════════
// SEARCH
// ═══════════════════════════════════════════════════════════════════
async function doSearch(page = 1) {
  const q = $('#search-input').value.trim();
  const app = $('#search-app').value;
  const tab = $('#search-tab').value;
  const out = $('#search-results');
  const meta = $('#search-meta');

  out.innerHTML = '<div class="empty" style="grid-column:1/-1"><span class="spinner"></span>Memuat…</div>';
  meta.textContent = '';

  try {
    const p = new URLSearchParams({ q, tab, page: String(page), limit: '20' });
    if (app) p.set('app', app);
    const data = await api(`/api/search?${p}`);

    S.search.page = page;
    S.search.lastResult = data;

    meta.textContent = `${data.tab === 'saya' ? 'Tersimpan' : 'Semua'} · ${q || '(tanpa filter)'} · ${data.items.length} dari ${data.total}`;
    $('#page-info').textContent = `Halaman ${data.page}`;
    $('#prev-page').disabled = page <= 1;
    $('#next-page').disabled = !data.next;

    if (!data.items.length) {
      out.innerHTML = '<div class="empty" style="grid-column:1/-1">Tidak ada template ditemukan</div>';
      return;
    }

    out.innerHTML = data.items.map((it) => `
      <div class="card" data-id="${esc(it.id)}">
        <img class="card-thumb" src="${esc(it.thumbnailUrl)}" alt="" loading="lazy"
             onerror="this.style.background='var(--surface-2)';this.removeAttribute('src')" />
        <div class="card-body">
          <div class="card-title">${esc(it.title || '(tanpa judul)')}</div>
          <div class="card-badges">
            ${appBadge(it.app)} ${tierBadge(it.tier)}
            ${it.slots ? `<span class="badge">${it.slots} foto</span>` : ''}
            ${it.ratio ? `<span class="badge">${esc(it.ratio)}</span>` : ''}
            ${it.duration_s ? `<span class="badge">${fmtDur(it.duration_s)}</span>` : ''}
          </div>
          <div class="card-actions">
            <button class="btn" onclick="openInfo('${esc(it.id)}')">Detail</button>
            <button class="btn btn-primary" onclick="openExport('${esc(it.id)}')">Export</button>
          </div>
        </div>
      </div>
    `).join('');

    out.querySelectorAll('.card').forEach((card) => {
      card.addEventListener('click', (e) => {
        if (e.target.closest('.btn')) return;
        openInfo(card.dataset.id);
      });
    });
  } catch (err) {
    out.innerHTML = `<div class="result-error" style="grid-column:1/-1">${esc(err.message)}</div>`;
  }
}

$('#search-btn').addEventListener('click', () => doSearch(1));
$('#search-input').addEventListener('keypress', (e) => { if (e.key === 'Enter') doSearch(1); });
$('#prev-page').addEventListener('click', () => { if (S.search.page > 1) doSearch(S.search.page - 1); });
$('#next-page').addEventListener('click', () => { if (S.search.lastResult?.next) doSearch(S.search.page + 1); });

// ═══════════════════════════════════════════════════════════════════
// INFO
// ═══════════════════════════════════════════════════════════════════
window.openInfo = async function (id) {
  $$('.nav-btn').forEach((b) => b.classList.toggle('active', b.dataset.tab === 'info'));
  $$('.tab-panel').forEach((p) => p.classList.toggle('active', p.id === 'panel-info'));
  $('#info-input').value = id;
  await fetchInfo(id);
};

async function fetchInfo(input) {
  const out = $('#info-result');
  out.innerHTML = '<div class="empty"><span class="spinner"></span>Memuat…</div>';
  try {
    const info = await api(`/api/info/${encodeURIComponent(input)}`);
    out.innerHTML = renderInfo(info);
  } catch (err) {
    out.innerHTML = `<div class="result-error">${esc(err.message)}</div>`;
  }
}

function renderInfo(info) {
  const slots = info.slots?.length
    ? `<div class="slot-list">
        <h3>Slot media (${info.slots.length})</h3>
        ${info.slots.map((s) => `
          <div class="slot-item">
            <div class="slot-num">${s.index}</div>
            <div style="flex:1">
              <strong>${esc(s.type)}</strong> · ${s.width || '?'}×${s.height || '?'} (${esc(s.ratio || '?')})
            </div>
            <div style="color:var(--text-3);font-size:11px">mulai ${s.startSec}s</div>
          </div>
        `).join('')}
      </div>`
    : '';

  return `
    <div class="detail-card">
      <div class="detail-header">
        <img class="detail-thumb" src="${esc(info.thumbnailUrl)}" alt=""
             onerror="this.style.background='var(--surface-2)';this.removeAttribute('src')" />
        <div class="detail-info">
          <h2>${esc(info.title || '(tanpa judul)')}</h2>
          <div class="card-badges" style="margin-bottom:8px">
            ${appBadge(info.app)} ${tierBadge(info.tier)}
            ${info.needsLogin ? '<span class="badge badge-pro">Perlu login Pro</span>' : ''}
          </div>
          <p>ID: <strong>${esc(info.id)}</strong></p>
          <p><a href="${esc(info.url)}" target="_blank" rel="noopener">${esc(info.url)}</a></p>
          <div style="margin-top:10px;display:flex;gap:6px;flex-wrap:wrap">
            <button class="btn btn-primary" onclick="openExport('${esc(info.id)}')">Export Video</button>
            ${info.previewUrl ? `<a class="btn" href="${esc(info.previewUrl)}" target="_blank" rel="noopener">Preview</a>` : ''}
          </div>
        </div>
      </div>

      <div class="kv-grid">
        <div class="kv"><div class="k">Engine</div><div class="v">${esc(info.engine || '—')}</div></div>
        <div class="kv"><div class="k">Resolusi</div><div class="v">${info.width || '?'}×${info.height || '?'}</div></div>
        <div class="kv"><div class="k">Rasio</div><div class="v">${esc(info.ratio || '—')}</div></div>
        <div class="kv"><div class="k">FPS</div><div class="v">${info.fps || '—'}</div></div>
        <div class="kv"><div class="k">Durasi</div><div class="v">${fmtDur(info.duration_s)}</div></div>
        <div class="kv"><div class="k">Slot</div><div class="v">${info.slotCount}</div></div>
        <div class="kv"><div class="k">Author</div><div class="v">${esc(info.author || '—')}</div></div>
      </div>

      ${slots}
    </div>
  `;
}

$('#info-btn').addEventListener('click', () => { const v = $('#info-input').value.trim(); if (v) fetchInfo(v); });
$('#info-input').addEventListener('keypress', (e) => { if (e.key === 'Enter') { const v = $('#info-input').value.trim(); if (v) fetchInfo(v); } });

// ═══════════════════════════════════════════════════════════════════
// CREATE (NDJSON streaming)
// ═══════════════════════════════════════════════════════════════════
async function startCreate() {
  const url = $('#create-input').value.trim();
  if (!url) return toast('URL wajib diisi', 'error');

  const logEl = $('#create-log');
  const outEl = $('#create-result');
  logEl.innerHTML = '';
  logEl.classList.add('visible');
  outEl.innerHTML = '';
  $('#create-btn').disabled = true;
  addLog(logEl, 'Memulai import…');

  try {
    const res = await fetch('/api/create', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ url, pick: 1, timeout: 180 }),
    });

    let final = null;
    await streamNDJSON(
      res,
      (msg) => addLog(logEl, msg),
      (obj) => { final = obj.result; },
      (err) => { throw new Error(err); }
    );

    if (final) renderCreateResult(final);
  } catch (err) {
    outEl.innerHTML = `<div class="result-error">${esc(err.message)}</div>`;
    toast(err.message, 'error', 4000);
  } finally {
    $('#create-btn').disabled = false;
  }
}

function renderCreateResult(r) {
  const outEl = $('#create-result');
  if (r.status === 'no_preset_found' || r.status === 'awaiting_review') {
    outEl.innerHTML = `<div class="result-error">${esc(r.message || 'Preset tidak tersedia')}</div>`;
    return;
  }
  outEl.innerHTML = `
    <div class="detail-card">
      <h3 style="color:var(--success);font-size:14px;margin-bottom:12px">
        ${r.status === 'exists' ? 'Template sudah ada' : 'Import berhasil'}
      </h3>
      <div class="kv-grid">
        ${r.id ? `<div class="kv"><div class="k">ID</div><div class="v">${esc(r.id)}</div></div>` : ''}
        ${r.title ? `<div class="kv"><div class="k">Judul</div><div class="v">${esc(r.title)}</div></div>` : ''}
        ${r.ratio ? `<div class="kv"><div class="k">Rasio</div><div class="v">${esc(r.ratio)}</div></div>` : ''}
        ${r.slots ? `<div class="kv"><div class="k">Slots</div><div class="v">${r.slots}</div></div>` : ''}
        ${r.duration_s ? `<div class="kv"><div class="k">Durasi</div><div class="v">${fmtDur(r.duration_s)}</div></div>` : ''}
      </div>
      ${r.id ? `<div style="margin-top:14px;display:flex;gap:6px">
        <button class="btn" onclick="openInfo('${esc(r.id)}')">Lihat Detail</button>
        <button class="btn btn-primary" onclick="openExport('${esc(r.id)}')">Export Video</button>
      </div>` : ''}
    </div>
  `;
}

$('#create-btn').addEventListener('click', startCreate);
$('#create-input').addEventListener('keypress', (e) => { if (e.key === 'Enter') startCreate(); });

// ═══════════════════════════════════════════════════════════════════
// EXPORT
// ═══════════════════════════════════════════════════════════════════
window.openExport = function (id) {
  $$('.nav-btn').forEach((b) => b.classList.toggle('active', b.dataset.tab === 'export'));
  $$('.tab-panel').forEach((p) => p.classList.toggle('active', p.id === 'panel-export'));
  $('#export-id').value = id;
  fetchExportTemplateInfo(id);
};

async function fetchExportTemplateInfo(input) {
  const el = $('#export-template-info');
  el.innerHTML = '<div class="empty"><span class="spinner"></span>Memuat…</div>';
  try {
    const info = await api(`/api/info/${encodeURIComponent(input)}`);
    S.exportTemplate = info;
    el.innerHTML = `
      <div style="display:flex;gap:10px;align-items:center">
        <img src="${esc(info.thumbnailUrl)}" alt=""
             style="width:48px;aspect-ratio:9/16;object-fit:cover;border-radius:4px;background:var(--surface-2)"
             onerror="this.style.display='none'" />
        <div style="flex:1;min-width:0">
          <div style="font-weight:500;font-size:13px;margin-bottom:4px;overflow:hidden;text-overflow:ellipsis;white-space:nowrap">${esc(info.title || '(tanpa judul)')}</div>
          <div class="card-badges">
            ${appBadge(info.app)} ${tierBadge(info.tier)}
            <span class="badge">${info.slotCount} slot</span>
            ${info.duration_s ? `<span class="badge">${fmtDur(info.duration_s)}</span>` : ''}
          </div>
        </div>
      </div>
      ${info.needsLogin ? '<div class="result-error" style="margin-top:10px">Template Pro — export tidak tersedia untuk guest.</div>' : ''}
      <div style="margin-top:8px;font-size:12px;color:var(--text-3)">
        Upload <strong style="color:var(--text)">${info.slotCount}</strong> foto sesuai urutan.
      </div>
    `;
  } catch (err) {
    S.exportTemplate = null;
    el.innerHTML = `<div class="result-error">${esc(err.message)}</div>`;
  }
}

$('#export-fetch').addEventListener('click', () => { const v = $('#export-id').value.trim(); if (v) fetchExportTemplateInfo(v); });
$('#export-id').addEventListener('keypress', (e) => { if (e.key === 'Enter') { const v = $('#export-id').value.trim(); if (v) fetchExportTemplateInfo(v); } });

$('#export-photos').addEventListener('change', (e) => {
  S.exportPhotos = Array.from(e.target.files || []);
  const list = $('#export-photo-list');
  if (!S.exportPhotos.length) { list.innerHTML = ''; return; }
  list.innerHTML = S.exportPhotos.map((f, i) => `
    <div class="photo-chip">
      <span class="slot-idx">${i + 1}</span>
      <span>${esc(f.name)}</span>
      <span style="color:var(--text-3)">${fmtBytes(f.size)}</span>
    </div>
  `).join('');
});

async function startExport() {
  const templateId = $('#export-id').value.trim();
  if (!templateId) return toast('Template ID wajib diisi', 'error');
  if (!S.exportPhotos.length) return toast('Upload minimal 1 foto', 'error');

  if (S.exportTemplate && S.exportTemplate.slotCount > 0 && S.exportPhotos.length !== S.exportTemplate.slotCount) {
    return toast(`Template butuh ${S.exportTemplate.slotCount} foto, Anda upload ${S.exportPhotos.length}`, 'error', 4000);
  }

  const logEl = $('#export-log');
  const outEl = $('#export-result');
  logEl.innerHTML = '';
  logEl.classList.add('visible');
  outEl.innerHTML = '';
  $('#export-go').disabled = true;
  addLog(logEl, 'Mengirim foto dan memulai job export…');

  try {
    const fd = new FormData();
    fd.append('templateId', templateId);
    fd.append('res', $('#export-res').value);
    fd.append('fps', $('#export-fps').value);
    fd.append('timeout', $('#export-timeout').value);
    S.exportPhotos.forEach((f) => fd.append('photos', f));

    const res = await fetch('/api/export', { method: 'POST', body: fd });

    let finalData = null;
    let videoBase64 = null;
    await streamNDJSON(
      res,
      (msg) => addLog(logEl, msg),
      (obj) => { finalData = obj.result; videoBase64 = obj.video; },
      (err) => { throw new Error(err); }
    );

    if (!finalData) throw new Error('Export tidak menghasilkan data');

    // Trigger download of video
    if (videoBase64) {
      downloadBase64(videoBase64, finalData.fileName || 'video.mp4', 'video/mp4');
      addLog(logEl, `Video diunduh: ${finalData.fileName} (${fmtBytes(finalData.bytes)})`);
    }

    outEl.innerHTML = `
      <div class="result-success">
        <h2>Export berhasil</h2>
        <div class="kv-grid" style="margin-bottom:14px">
          <div class="kv"><div class="k">Template</div><div class="v">${esc(finalData.title || finalData.templateId)}</div></div>
          <div class="kv"><div class="k">Resolusi</div><div class="v">${finalData.width}×${finalData.height} @ ${finalData.fps}fps</div></div>
          <div class="kv"><div class="k">Ukuran</div><div class="v">${fmtBytes(finalData.bytes)}</div></div>
        </div>
        <div style="font-size:12px;color:var(--text-2)">File telah diunduh otomatis</div>
      </div>
    `;
    toast('Export selesai', 'success');
  } catch (err) {
    outEl.innerHTML = `<div class="result-error">${esc(err.message)}</div>`;
    toast(err.message, 'error', 5000);
  } finally {
    $('#export-go').disabled = false;
  }
}

$('#export-go').addEventListener('click', startExport);

function downloadBase64(b64, filename, mime) {
  try {
    const bin = atob(b64);
    const bytes = new Uint8Array(bin.length);
    for (let i = 0; i < bin.length; i++) bytes[i] = bin.charCodeAt(i);
    const blob = new Blob([bytes], { type: mime });
    const url = URL.createObjectURL(blob);
    const a = document.createElement('a');
    a.href = url;
    a.download = filename;
    a.click();
    setTimeout(() => URL.revokeObjectURL(url), 2000);
  } catch (err) {
    toast(`Download gagal: ${err.message}`, 'error');
  }
}

// ═══════════════════════════════════════════════════════════════════
// AM XML
// ═══════════════════════════════════════════════════════════════════
async function parseAmXmlFile() {
  const file = $('#amxml-file').files?.[0];
  if (!file) return toast('Pilih file XML terlebih dahulu', 'error');

  const out = $('#amxml-result');
  out.innerHTML = '<div class="empty"><span class="spinner"></span>Membaca XML…</div>';

  try {
    const fd = new FormData();
    fd.append('xml', file);
    const data = await api('/api/amxml/parse', { method: 'POST', body: fd });
    renderAmXmlResult(data);
    toast('XML berhasil diparse', 'success');
  } catch (err) {
    out.innerHTML = `<div class="result-error">${esc(err.message)}</div>`;
  }
}

async function fetchAmXmlUrl() {
  const url = $('#amxml-url').value.trim();
  if (!url) return toast('URL wajib diisi', 'error');

  const out = $('#amxml-result');

  // Detect Google Drive
  const gdrive = /drive\.google\.com\/(?:file\/d\/|open\?id=|uc\?id=)([a-zA-Z0-9_-]+)/.test(url);

  try {
    if (gdrive) {
      out.innerHTML = '<div class="empty"><span class="spinner"></span>Mengunduh dari Google Drive…</div>';
      const res = await fetch('/api/gdrive/download', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ url }),
      });
      if (!res.ok) {
        const err = await res.json().catch(() => ({}));
        throw new Error(err.error || `HTTP ${res.status}`);
      }
      const blob = await res.blob();
      const fd = new FormData();
      fd.append('xml', new File([blob], 'from-drive.xml', { type: 'application/xml' }));
      const data = await api('/api/amxml/parse', { method: 'POST', body: fd });
      renderAmXmlResult(data);
      toast('XML dari Google Drive berhasil diparse', 'success');
      return;
    }

    out.innerHTML = '<div class="empty"><span class="spinner"></span>Mengambil URL…</div>';
    const data = await api('/api/amxml/fetch', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ url }),
    });
    renderAmXmlResult(data);
    toast('XML berhasil diparse', 'success');
  } catch (err) {
    out.innerHTML = `<div class="result-error">${esc(err.message)}</div>`;
    if (err.data?.hint) {
      out.innerHTML += `<div class="info-box" style="margin-top:10px"><div style="font-size:12px;color:var(--text-2)">${esc(err.data.hint)}</div></div>`;
    }
  }
}

function renderAmXmlResult(d) {
  const s = d.scene;
  const ms = d.mediaStats;
  const ls = d.layerStats;

  const warnings = d.warnings?.length
    ? `<div class="info-box" style="margin-bottom:12px">
        <div class="info-box-title">Catatan</div>
        <ul class="info-list">${d.warnings.map((w) => `<li>${esc(w)}</li>`).join('')}</ul>
      </div>`
    : '';

  const media = d.media?.length
    ? `<div class="slot-list">
        <h3>Media (${d.media.length})</h3>
        ${d.media.map((m) => `
          <div class="slot-item">
            <div class="slot-num">${m.index}</div>
            <div style="flex:1;font-size:12px">
              <strong>${esc(m.category)}</strong>
              ${m.filename ? `· ${esc(m.filename)}` : ''}
              ${m.width ? `· ${m.width}×${m.height}` : ''}
            </div>
            <div style="color:var(--text-3);font-size:10px">${esc(m.type)}</div>
          </div>
        `).join('')}
      </div>`
    : '';

  $('#amxml-result').innerHTML = `
    <div class="detail-card">
      <h3 style="color:var(--success);font-size:14px;margin-bottom:12px">XML berhasil diparse</h3>
      ${warnings}
      <div class="kv-grid">
        <div class="kv"><div class="k">Judul</div><div class="v">${esc(s.title)}</div></div>
        <div class="kv"><div class="k">Dimensi</div><div class="v">${s.width || '?'}×${s.height || '?'}</div></div>
        <div class="kv"><div class="k">Rasio</div><div class="v">${esc(s.ratio || '—')}</div></div>
        <div class="kv"><div class="k">FPS</div><div class="v">${s.fps}</div></div>
        <div class="kv"><div class="k">Durasi</div><div class="v">${(s.durationSec || 0).toFixed(2)}s</div></div>
        <div class="kv"><div class="k">Media</div><div class="v">${ms.total} (${ms.image} img · ${ms.video} vid · ${ms.audio} aud)</div></div>
        <div class="kv"><div class="k">Layer</div><div class="v">${ls.total} (${ls.withKeyframes} ber-keyframe)</div></div>
        <div class="kv"><div class="k">AM ver</div><div class="v">${esc(s.am || s.amver || '—')}</div></div>
      </div>
      ${media}
    </div>
  `;

  try { initXmlEditor(d); } catch (err) { console.error('Editor error:', err); }
}

$('#amxml-upload-btn').addEventListener('click', parseAmXmlFile);
$('#amxml-fetch-btn').addEventListener('click', fetchAmXmlUrl);
$('#amxml-url').addEventListener('keypress', (e) => { if (e.key === 'Enter') fetchAmXmlUrl(); });

// ═══════════════════════════════════════════════════════════════════
// EDITOR
// ═══════════════════════════════════════════════════════════════════
function initXmlEditor(parsed) {
  const root = $('#xml-editor-root');
  const images = (parsed.media || []).filter((m) => m.category === 'image');

  if (!images.length) { root.style.display = 'none'; return; }

  E.scene = parsed.scene;
  E.timeMs = 0;
  E.audio = null;
  E.slots = images.map((m) => ({
    index: m.index,
    media: m,
    layer: m.layer || null,
    uploadedImage: null,
    fileName: m.filename || m.uri || `slot-${m.index}`,
    fitMode: 'cover',
    opacity: 1,
    rotation: 0,
    scale: 1,
  }));

  root.style.display = 'block';
  renderEditorUI();
  setupCanvas();
  renderPreview();
}

function renderEditorUI() {
  const root = $('#xml-editor-root');
  const s = E.scene;
  const slots = E.slots;
  const totalDur = s.durationSec || 5;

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
          <input type="range" id="xml-time-slider" min="0" max="${Math.max(1, s.totalTimeMs)}" value="0" step="16" />
          <span class="time-label" id="xml-time-label">0.00s / ${totalDur.toFixed(2)}s</span>
        </div>
      </div>
    </div>

    <div class="editor-export-panel">
      <div class="audio-section">
        <h3>Audio <span class="badge-optional">opsional</span></h3>
        <input type="file" id="xml-audio-file" accept="audio/*,.mp3,.wav,.m4a,.ogg,.aac,.flac,.opus" />
        <div id="xml-audio-status" style="font-size:11px;color:var(--text-3);margin-top:6px"></div>
        <div id="xml-audio-info" class="audio-info" style="display:none">
          <div class="audio-meta">
            <span class="audio-name">-</span>
            <span class="audio-duration">-</span>
          </div>
          <canvas id="xml-audio-waveform" class="audio-waveform"></canvas>
          <div class="audio-controls">
            <button id="xml-audio-play" class="btn">Play</button>
            <button id="xml-audio-stop" class="btn" disabled>Stop</button>
            <button id="xml-audio-remove" class="btn">Hapus</button>
          </div>
          <div class="audio-settings">
            <label>Volume: <span id="xml-audio-vol-val">100%</span>
              <input type="range" id="xml-audio-volume" min="0" max="100" value="100" />
            </label>
            <label class="checkbox-label">
              <input type="checkbox" id="xml-audio-loop" /> Loop
            </label>
            <label class="checkbox-label">
              <input type="checkbox" id="xml-audio-fadein" /> Fade in
            </label>
            <label class="checkbox-label">
              <input type="checkbox" id="xml-audio-fadeout" /> Fade out
            </label>
          </div>
        </div>
      </div>

      <div class="export-buttons">
        <button id="xml-export-png" class="btn">Export PNG</button>
        <button id="xml-export-video" class="btn btn-primary">Export Video</button>
        <button id="xml-reset-all" class="btn">Reset</button>
      </div>

      <div class="export-progress" id="xml-export-progress">
        <span id="xml-export-progress-text">Memproses…</span>
        <div class="export-progress-bar"><div class="export-progress-fill" id="xml-export-progress-fill"></div></div>
        <div class="export-progress-detail" id="xml-export-progress-detail"></div>
      </div>
    </div>
  `;

  slots.forEach((slot, i) => {
    document.querySelector(`#slot-file-${i}`)?.addEventListener('change', (e) => onSlotUpload(i, e.target.files?.[0]));
    document.querySelector(`#slot-fit-${i}`)?.addEventListener('change', (e) => { slot.fitMode = e.target.value; renderPreview(); });
    document.querySelector(`#slot-opacity-${i}`)?.addEventListener('input', (e) => { slot.opacity = Number(e.target.value) / 100; renderPreview(); });
    document.querySelector(`#slot-rot-${i}`)?.addEventListener('input', (e) => { slot.rotation = Number(e.target.value); renderPreview(); });
    document.querySelector(`#slot-scale-${i}`)?.addEventListener('input', (e) => { slot.scale = Number(e.target.value) / 100; renderPreview(); });
    document.querySelector(`#slot-reset-${i}`)?.addEventListener('click', () => resetSlot(i));
  });

  $('#xml-time-slider')?.addEventListener('input', (e) => {
    E.timeMs = Number(e.target.value);
    $('#xml-time-label').textContent = `${(E.timeMs / 1000).toFixed(2)}s / ${totalDur.toFixed(2)}s`;
    renderPreview();
  });

  $('#xml-audio-file')?.addEventListener('change', (e) => onAudioUpload(e.target.files?.[0]));
  $('#xml-audio-play')?.addEventListener('click', playAudioPreview);
  $('#xml-audio-stop')?.addEventListener('click', stopAudioPreview);
  $('#xml-audio-remove')?.addEventListener('click', removeAudio);
  $('#xml-audio-volume')?.addEventListener('input', (e) => {
    if (E.audio) {
      E.audio.volume = Number(e.target.value) / 100;
      const v = $('#xml-audio-vol-val');
      if (v) v.textContent = `${e.target.value}%`;
    }
  });
  $('#xml-audio-loop')?.addEventListener('change', (e) => { if (E.audio) E.audio.loop = e.target.checked; });
  $('#xml-audio-fadein')?.addEventListener('change', (e) => { if (E.audio) E.audio.fadeIn = e.target.checked; });
  $('#xml-audio-fadeout')?.addEventListener('change', (e) => { if (E.audio) E.audio.fadeOut = e.target.checked; });

  $('#xml-export-png')?.addEventListener('click', exportPNG);
  $('#xml-export-video')?.addEventListener('click', exportVideoWithAudio);
  $('#xml-reset-all')?.addEventListener('click', resetAllSlots);
}

function renderSlotEditor(slot, i) {
  return `
    <div class="slot-editor ${slot.uploadedImage ? 'filled' : ''}" id="slot-box-${i}">
      <div class="slot-editor-head">
        <div class="slot-editor-num">${slot.index}</div>
        <div class="slot-editor-name" title="${esc(slot.fileName)}">${esc(slot.fileName)}</div>
      </div>
      <div class="slot-editor-thumb" id="slot-thumb-${i}">
        ${slot.uploadedImage ? `<img src="${slot.uploadedImage.src}" />` : '<span class="placeholder">Belum ada foto</span>'}
      </div>
      <input type="file" id="slot-file-${i}" accept="image/*" />
      <div class="slot-editor-controls">
        <label>Fit
          <select id="slot-fit-${i}">
            <option value="cover"${slot.fitMode === 'cover' ? ' selected' : ''}>Cover</option>
            <option value="contain"${slot.fitMode === 'contain' ? ' selected' : ''}>Contain</option>
            <option value="fill"${slot.fitMode === 'fill' ? ' selected' : ''}>Fill</option>
          </select>
        </label>
        <label>Opacity
          <input type="number" id="slot-opacity-${i}" min="0" max="100" step="5" value="${Math.round(slot.opacity * 100)}" />
        </label>
        <label>Rotasi
          <input type="number" id="slot-rot-${i}" min="-180" max="180" step="1" value="${slot.rotation}" />
        </label>
        <label>Skala
          <input type="number" id="slot-scale-${i}" min="10" max="300" step="5" value="${Math.round(slot.scale * 100)}" />
        </label>
      </div>
      <button class="slot-editor-reset" id="slot-reset-${i}">Reset slot</button>
    </div>
  `;
}

function onSlotUpload(i, file) {
  if (!file) return;
  const slot = E.slots[i];
  if (!slot) return;

  const reader = new FileReader();
  reader.onload = (e) => {
    const img = new Image();
    img.onload = () => {
      slot.uploadedImage = img;
      const thumbEl = $(`#slot-thumb-${i}`);
      if (thumbEl) thumbEl.innerHTML = `<img src="${img.src}" />`;
      $(`#slot-box-${i}`)?.classList.add('filled');
      renderPreview();
    };
    img.onerror = () => toast('Gagal memuat gambar', 'error');
    img.src = e.target.result;
  };
  reader.readAsDataURL(file);
}

function resetSlot(i) {
  const slot = E.slots[i];
  if (!slot) return;
  slot.fitMode = 'cover'; slot.opacity = 1; slot.rotation = 0; slot.scale = 1;
  const f = $(`#slot-fit-${i}`); if (f) f.value = 'cover';
  const o = $(`#slot-opacity-${i}`); if (o) o.value = '100';
  const r = $(`#slot-rot-${i}`); if (r) r.value = '0';
  const s = $(`#slot-scale-${i}`); if (s) s.value = '100';
  renderPreview();
}

function resetAllSlots() {
  E.slots.forEach((_, i) => resetSlot(i));
  E.timeMs = 0;
  const sl = $('#xml-time-slider'); if (sl) sl.value = '0';
  renderPreview();
  toast('Semua slot direset', 'info', 1500);
}

function setupCanvas() {
  const canvas = $('#xml-preview-canvas');
  if (!canvas) return;
  const s = E.scene;
  const maxSide = 520;
  const ratio = Math.min(maxSide / s.width, maxSide / s.height, 1);
  canvas.width = Math.round(s.width * ratio);
  canvas.height = Math.round(s.height * ratio);
  canvas.style.width = `${canvas.width}px`;
  canvas.style.height = `${canvas.height}px`;
  E.canvas = canvas;
  E.ctx = canvas.getContext('2d');
}

function isSlotVisible(slot, timeMs) {
  if (!slot.layer) return true;
  return timeMs >= (slot.layer.startTimeMs || 0) && timeMs < (slot.layer.endTimeMs || Infinity);
}

function renderPreview() {
  if (!E.canvas) return;
  drawScene(E.ctx, E.canvas.width, E.canvas.height, E.timeMs);
}

async function renderToCanvas(ctx, w, h, timeMs) {
  drawScene(ctx, w, h, timeMs);
}

function drawScene(ctx, width, height, timeMs) {
  const s = E.scene;
  ctx.clearRect(0, 0, width, height);
  ctx.fillStyle = s.bgcolor || '#000000';
  ctx.fillRect(0, 0, width, height);

  const scaleX = width / s.width;
  const scaleY = height / s.height;

  for (const slot of E.slots) {
    if (slot.layer && !isSlotVisible(slot, timeMs)) continue;

    const tr = slot.layer?.transform || { x: s.width / 2, y: s.height / 2, scaleX: 100, scaleY: 100, rotation: 0, opacity: 100 };
    const fOp = (tr.opacity / 100) * slot.opacity;
    const fRot = (tr.rotation + slot.rotation) * Math.PI / 180;
    const fSx = (tr.scaleX / 100) * slot.scale;
    const fSy = (tr.scaleY / 100) * slot.scale;

    ctx.save();
    ctx.globalAlpha = Math.max(0, Math.min(1, fOp));
    ctx.translate(tr.x * scaleX, tr.y * scaleY);
    ctx.rotate(fRot);
    ctx.scale(fSx, fSy);

    if (slot.uploadedImage) {
      const img = slot.uploadedImage;
      const sw = s.width * scaleX, sh = s.height * scaleY;
      let dw, dh;
      if (slot.fitMode === 'fill') { dw = sw; dh = sh; }
      else if (slot.fitMode === 'contain') { const r = Math.min(sw / img.width, sh / img.height); dw = img.width * r; dh = img.height * r; }
      else { const r = Math.max(sw / img.width, sh / img.height); dw = img.width * r; dh = img.height * r; }
      ctx.drawImage(img, -dw / 2, -dh / 2, dw, dh);
    } else {
      const pw = s.width * scaleX, ph = s.height * scaleY;
      ctx.fillStyle = 'rgba(59, 130, 246, 0.08)';
      ctx.fillRect(-pw / 2, -ph / 2, pw, ph);
      ctx.strokeStyle = 'rgba(59, 130, 246, 0.3)';
      ctx.lineWidth = 2;
      ctx.strokeRect(-pw / 2, -ph / 2, pw, ph);
      ctx.fillStyle = 'rgba(255, 255, 255, 0.4)';
      ctx.font = `500 ${Math.max(14, s.width * scaleX * 0.04)}px system-ui, sans-serif`;
      ctx.textAlign = 'center';
      ctx.textBaseline = 'middle';
      ctx.fillText(`Slot ${slot.index}`, 0, 0);
    }
    ctx.restore();
  }
}

// ═══════════════════════════════════════════════════════════════════
// AUDIO
// ═══════════════════════════════════════════════════════════════════
async function onAudioUpload(file) {
  if (!file) return;
  if (file.size > 100 * 1024 * 1024) return toast('Audio terlalu besar (maks 100 MB)', 'error');

  const status = $('#xml-audio-status');
  if (status) status.textContent = 'Membaca file audio…';

  try {
    const ab = await file.arrayBuffer();
    const Ctx = window.AudioContext || window.webkitAudioContext;
    if (!Ctx) throw new Error('Browser tidak mendukung AudioContext');
    const dec = new Ctx();
    const buffer = await dec.decodeAudioData(ab);
    await dec.close();

    E.audio = {
      file, fileName: file.name, buffer,
      duration: buffer.duration,
      volume: 1, loop: false, fadeIn: false, fadeOut: false,
      previewCtx: null, previewSource: null, isPlaying: false,
    };

    renderAudioInfo();
    if (status) status.textContent = '';
    toast(`Audio: ${file.name} (${buffer.duration.toFixed(1)}s)`, 'success', 2000);
  } catch (err) {
    if (status) status.textContent = `Gagal: ${err.message}`;
    toast(`Gagal memuat audio: ${err.message}`, 'error', 4000);
  }
}

function renderAudioInfo() {
  const info = $('#xml-audio-info');
  if (!info) return;
  const audio = E.audio;
  if (!audio?.buffer) { info.style.display = 'none'; return; }

  info.style.display = 'flex';
  info.querySelector('.audio-name').textContent = audio.fileName;
  info.querySelector('.audio-duration').textContent = `${audio.duration.toFixed(2)}s`;

  const canvas = info.querySelector('#xml-audio-waveform');
  if (canvas) drawWaveform(audio.buffer, canvas);

  const vol = info.querySelector('#xml-audio-volume');
  const volV = info.querySelector('#xml-audio-vol-val');
  if (vol) vol.value = Math.round(audio.volume * 100);
  if (volV) volV.textContent = `${Math.round(audio.volume * 100)}%`;

  const l = info.querySelector('#xml-audio-loop'); if (l) l.checked = audio.loop;
  const fi = info.querySelector('#xml-audio-fadein'); if (fi) fi.checked = audio.fadeIn;
  const fo = info.querySelector('#xml-audio-fadeout'); if (fo) fo.checked = audio.fadeOut;

  const pb = info.querySelector('#xml-audio-play'); if (pb) pb.disabled = false;
  const sb = info.querySelector('#xml-audio-stop'); if (sb) sb.disabled = true;
}

function drawWaveform(buffer, canvas) {
  const dpr = window.devicePixelRatio || 1;
  const W = Math.max(300, canvas.clientWidth || 500);
  const H = 60;
  canvas.width = W * dpr;
  canvas.height = H * dpr;
  canvas.style.height = `${H}px`;

  const ctx = canvas.getContext('2d');
  ctx.scale(dpr, dpr);
  ctx.fillStyle = '#050505';
  ctx.fillRect(0, 0, W, H);

  ctx.strokeStyle = 'rgba(255, 255, 255, 0.08)';
  ctx.beginPath();
  ctx.moveTo(0, H / 2);
  ctx.lineTo(W, H / 2);
  ctx.stroke();

  const ch0 = buffer.getChannelData(0);
  const ch1 = buffer.numberOfChannels > 1 ? buffer.getChannelData(1) : ch0;
  const step = Math.max(1, Math.floor(ch0.length / W));
  const amp = H / 2 - 2;

  ctx.strokeStyle = '#3b82f6';
  ctx.lineWidth = 1;
  ctx.beginPath();
  for (let i = 0; i < W; i++) {
    let min = 1, max = -1;
    const st = i * step, en = Math.min(st + step, ch0.length);
    for (let j = st; j < en; j++) {
      const s = (ch0[j] + ch1[j]) / 2;
      if (s < min) min = s;
      if (s > max) max = s;
    }
    ctx.moveTo(i, H / 2 + min * amp);
    ctx.lineTo(i, H / 2 + max * amp);
  }
  ctx.stroke();
}

async function playAudioPreview() {
  if (!E.audio?.buffer) return;
  stopAudioPreview();
  try {
    const Ctx = window.AudioContext || window.webkitAudioContext;
    const ctx = new Ctx();
    if (ctx.state === 'suspended') await ctx.resume();
    const src = ctx.createBufferSource();
    src.buffer = E.audio.buffer;
    src.loop = E.audio.loop;
    const gain = ctx.createGain();
    gain.gain.value = E.audio.volume;
    src.connect(gain);
    gain.connect(ctx.destination);
    src.start();

    E.audio.previewCtx = ctx;
    E.audio.previewSource = src;
    E.audio.isPlaying = true;

    const pb = $('#xml-audio-play'); const sb = $('#xml-audio-stop');
    if (pb) pb.disabled = true;
    if (sb) sb.disabled = false;
    src.onended = () => {
      E.audio.isPlaying = false;
      if (pb) pb.disabled = false;
      if (sb) sb.disabled = true;
    };
  } catch (err) { toast(`Preview gagal: ${err.message}`, 'error'); }
}

function stopAudioPreview() {
  if (!E.audio) return;
  if (E.audio.previewSource) try { E.audio.previewSource.stop(); } catch {}
  if (E.audio.previewCtx) E.audio.previewCtx.close().catch(() => {});
  E.audio.previewCtx = null; E.audio.previewSource = null; E.audio.isPlaying = false;
  const pb = $('#xml-audio-play'); const sb = $('#xml-audio-stop');
  if (pb) pb.disabled = false;
  if (sb) sb.disabled = true;
}

function removeAudio() {
  stopAudioPreview();
  E.audio = null;
  const f = $('#xml-audio-file'); if (f) f.value = '';
  const s = $('#xml-audio-status'); if (s) s.textContent = '';
  renderAudioInfo();
  toast('Audio dihapus', 'info', 1500);
}

// ═══════════════════════════════════════════════════════════════════
// EXPORT PNG
// ═══════════════════════════════════════════════════════════════════
async function exportPNG() {
  const btn = $('#xml-export-png');
  btn.disabled = true;
  const prev = btn.textContent;
  btn.textContent = 'Merender…';

  try {
    const s = E.scene;
    const canvas = document.createElement('canvas');
    canvas.width = s.exportWidth || s.width;
    canvas.height = s.exportHeight || s.height;
    const ctx = canvas.getContext('2d');
    await renderToCanvas(ctx, canvas.width, canvas.height, E.timeMs);

    canvas.toBlob((blob) => {
      if (!blob) { toast('Gagal membuat PNG', 'error'); return; }
      const url = URL.createObjectURL(blob);
      const a = document.createElement('a');
      a.href = url;
      a.download = `irgxymods-${sanitize(s.title || 'frame')}.png`;
      a.click();
      URL.revokeObjectURL(url);
      toast('PNG diunduh', 'success');
    }, 'image/png');
  } catch (err) {
    toast(`Export PNG gagal: ${err.message}`, 'error');
  } finally {
    btn.disabled = false;
    btn.textContent = prev;
  }
}

// ═══════════════════════════════════════════════════════════════════
// EXPORT VIDEO + AUDIO
// ═══════════════════════════════════════════════════════════════════
function pickMime(hasAudio) {
  const list = hasAudio
    ? ['video/mp4;codecs=avc1.42E01E,mp4a.40.2', 'video/mp4;codecs=avc1,mp4a', 'video/mp4',
       'video/webm;codecs=vp9,opus', 'video/webm;codecs=vp8,opus', 'video/webm']
    : ['video/mp4;codecs=avc1.42E01E', 'video/mp4;codecs=avc1', 'video/mp4',
       'video/webm;codecs=vp9', 'video/webm;codecs=vp8', 'video/webm'];
  for (const m of list) { try { if (MediaRecorder.isTypeSupported(m)) return m; } catch {} }
  return '';
}

async function setupAudioRecording() {
  if (!E.audio?.buffer) return null;
  const Ctx = window.AudioContext || window.webkitAudioContext;
  if (!Ctx) throw new Error('Browser tidak mendukung AudioContext');

  const ctx = new Ctx();
  if (ctx.state === 'suspended') await ctx.resume();

  const src = ctx.createBufferSource();
  src.buffer = E.audio.buffer;
  src.loop = E.audio.loop;

  const gain = ctx.createGain();
  gain.gain.value = E.audio.volume;

  const now = ctx.currentTime;
  if (E.audio.fadeIn) {
    gain.gain.setValueAtTime(0, now);
    gain.gain.linearRampToValueAtTime(E.audio.volume, now + 0.5);
  }
  if (E.audio.fadeOut) {
    const vd = E.scene.durationSec || 5;
    const fs = Math.max(0.5, vd - 0.5);
    gain.gain.setValueAtTime(E.audio.volume, now + fs);
    gain.gain.linearRampToValueAtTime(0, now + vd);
  }

  src.connect(gain);
  gain.connect(ctx.destination);
  const dest = ctx.createMediaStreamDestination();
  gain.connect(dest);

  return { ctx, src, gain, dest };
}

async function exportVideoWithAudio() {
  if (typeof MediaRecorder === 'undefined') return toast('Browser tidak mendukung MediaRecorder', 'error');

  const btn = $('#xml-export-video');
  const prog = $('#xml-export-progress');
  const progText = $('#xml-export-progress-text');
  const progFill = $('#xml-export-progress-fill');
  const progDet = $('#xml-export-progress-detail');

  btn.disabled = true;
  const prevLabel = btn.textContent;
  btn.textContent = 'Merender…';
  prog.classList.add('visible');
  progText.textContent = 'Mempersiapkan…';
  progFill.style.width = '0%';
  progDet.textContent = '';

  let audioSetup = null;

  try {
    const s = E.scene;
    const fps = Math.min(60, Math.max(1, s.fps || 30));
    const durMs = s.totalTimeMs || 5000;
    const totalFrames = Math.max(1, Math.ceil((durMs / 1000) * fps));

    const canvas = document.createElement('canvas');
    canvas.width = s.exportWidth || s.width;
    canvas.height = s.exportHeight || s.height;
    const ctx = canvas.getContext('2d');

    if (E.audio?.buffer) {
      progText.textContent = 'Menyiapkan audio…';
      try { audioSetup = await setupAudioRecording(); }
      catch (err) { console.warn('Audio setup:', err); audioSetup = null; }
    }

    const canvasStream = canvas.captureStream(fps);
    const tracks = [...canvasStream.getVideoTracks()];
    if (audioSetup?.dest) tracks.push(...audioSetup.dest.stream.getAudioTracks());
    const combined = new MediaStream(tracks);

    const mime = pickMime(Boolean(audioSetup));
    if (!mime) throw new Error('Browser tidak mendukung format video perekaman');

    const bitrate = Math.round(Math.max(2_000_000, Math.min(18_000_000,
      5_300_000 * Math.pow((canvas.width * canvas.height) / (1080 * 1080), 0.72) * Math.pow(Math.max(24, fps) / 30, 0.6))));

    const recorder = new MediaRecorder(combined, { mimeType: mime, videoBitsPerSecond: bitrate, audioBitsPerSecond: 192_000 });
    const chunks = [];
    recorder.ondataavailable = (e) => { if (e.data?.size > 0) chunks.push(e.data); };
    const done = new Promise((resolve) => { recorder.onstop = resolve; });
    const err = new Promise((_, reject) => { recorder.onerror = (e) => reject(new Error(e.error?.message || 'MediaRecorder error')); });

    recorder.start(100);
    if (audioSetup?.src) try { audioSetup.src.start(); } catch {}

    const start = performance.now();
    for (let f = 0; f < totalFrames; f++) {
      const wait = (start + (f / fps) * 1000) - performance.now();
      if (wait > 0) await sleep(wait);
      await renderToCanvas(ctx, canvas.width, canvas.height, (f / fps) * 1000);
      const pct = Math.round(((f + 1) / totalFrames) * 100);
      progFill.style.width = `${pct}%`;
      progText.textContent = `Render frame ${f + 1}/${totalFrames}`;
      progDet.textContent = `${((f + 1) / fps).toFixed(2)}s / ${(totalFrames / fps).toFixed(2)}s · ${pct}% · ${mime.split(';')[0]}`;
    }

    await sleep(300);
    if (audioSetup?.src) try { audioSetup.src.stop(); } catch {}
    recorder.stop();
    await Promise.race([done, err]);
    if (audioSetup?.ctx) try { await audioSetup.ctx.close(); } catch {}

    const isMP4 = mime.startsWith('video/mp4');
    const ext = isMP4 ? 'mp4' : 'webm';
    const blob = new Blob(chunks, { type: mime.split(';')[0] });
    if (blob.size === 0) throw new Error('Hasil rekaman kosong');

    const url = URL.createObjectURL(blob);
    const a = document.createElement('a');
    a.href = url;
    a.download = `irgxymods-${sanitize(s.title || 'video')}.${ext}`;
    a.click();
    setTimeout(() => URL.revokeObjectURL(url), 2000);

    const size = (blob.size / 1024 / 1024).toFixed(2);
    progText.textContent = `Selesai (${size} MB, ${ext.toUpperCase()})`;
    progDet.textContent = audioSetup ? 'Video + audio tergabung' : 'Video tanpa audio';
    toast(`Export ${ext.toUpperCase()} selesai (${size} MB)`, 'success', 4000);
  } catch (e) {
    console.error(e);
    progText.textContent = `Gagal: ${e.message}`;
    progDet.textContent = '';
    toast(`Export gagal: ${e.message}`, 'error', 5000);
  } finally {
    if (audioSetup?.ctx) try { await audioSetup.ctx.close(); } catch {}
    btn.disabled = false;
    btn.textContent = prevLabel;
  }
}

// ═══════════════════════════════════════════════════════════════════
// DIAGNOSTIC
// ═══════════════════════════════════════════════════════════════════
async function runDiagnostic() {
  const el = $('#diag-result');
  el.innerHTML = '<div class="empty"><span class="spinner"></span>Menjalankan pengecekan…</div>';
  try {
    const data = await api('/api/diagnose');
    el.innerHTML = data.checks.map((c) => `
      <div class="diag-item ${c.ok ? 'ok' : 'fail'}">
        <span class="diag-icon">${c.ok ? '✓' : '✕'}</span>
        <div style="flex:1">
          <div class="diag-name">${esc(c.name)}</div>
          <div class="diag-detail">${c.ok
            ? (c.ms ? `${c.ms}ms` : (c.data?.userExport !== undefined ? `cloud render: ${c.data.userExport ? 'AKTIF' : 'TIDAK AKTIF'}` : 'OK'))
            : `Error: ${esc(c.error || 'unknown')}${c.status ? ` (HTTP ${c.status})` : ''}`}</div>
        </div>
      </div>
    `).join('');
    if (data.ok) toast('Semua pengecekan OK', 'success');
    else toast('Ada pengecekan gagal', 'error', 4000);
  } catch (err) {
    el.innerHTML = `<div class="result-error">${esc(err.message)}</div>`;
  }
}

$('#diag-btn').addEventListener('click', runDiagnostic);

// ═══════════════════════════════════════════════════════════════════
// INIT
// ═══════════════════════════════════════════════════════════════════
doSearch(1);
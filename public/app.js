'use strict';

// ─── DOM Helpers ──────────────────────────────────────────────────
const $ = (sel, root = document) => root.querySelector(sel);
const $$ = (sel, root = document) => [...root.querySelectorAll(sel)];

function esc(str) {
  return String(str ?? '').replace(/[&<>"']/g, (c) => {
    return { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c];
  });
}

let toastTimer = null;
function toast(msg, type = '', duration = 3000) {
  const el = $('#toast');
  if (!el) return;
  el.textContent = msg;
  el.className = `toast show ${type}`;
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => {
    el.className = 'toast';
  }, duration);
}

// ─── Sanitizer input template / URL Alight Motion ─────────────────
function sanitizeTemplateInput(raw) {
  let s = String(raw ?? '').trim();
  if (!s) return '';
  s = s.replace(/[.,;!?'")\]}>…]+$/, '');
  if (/alight(?:creative|\.link)/i.test(s)) {
    try {
      const u = new URL(/^https?:\/\//i.test(s) ? s : `https://${s}`);
      ['utm_source', 'utm_medium', 'utm_campaign', 'fbclid', 'gclid'].forEach((k) => u.searchParams.delete(k));
      return u.toString();
    } catch {
      return s;
    }
  }
  return s;
}

async function api(url, options = {}) {
  const res = await fetch(url, {
    ...options,
    headers: {
      ...(options.body instanceof FormData ? {} : { 'content-type': 'application/json' }),
      ...(options.headers || {}),
    },
  });
  const ct = (res.headers.get('content-type') || '').toLowerCase();
  let data = null;
  if (ct.includes('application/json')) {
    data = await res.json().catch(() => null);
  } else {
    const text = await res.text().catch(() => '');
    try { data = text ? JSON.parse(text) : null; } catch { data = { raw: text }; }
  }
  if (!res.ok) {
    const err = new Error(data?.error || data?.message || `HTTP ${res.status}`);
    err.status = res.status;
    err.data = data;
    throw err;
  }
  return data;
}

function formatBytes(n) {
  const num = Number(n) || 0;
  if (num < 1024) return `${num} B`;
  if (num < 1024 * 1024) return `${(num / 1024).toFixed(1)} KB`;
  return `${(num / (1024 * 1024)).toFixed(2)} MB`;
}

function formatDuration(sec) {
  const s = Number(sec) || 0;
  if (s < 60) return `${s.toFixed(2)}s`;
  const m = Math.floor(s / 60);
  const rem = (s % 60).toFixed(1);
  return `${m}m ${rem}s`;
}

// ─── Tab Navigation ───────────────────────────────────────────────
$$('.nav-btn').forEach((btn) => {
  btn.addEventListener('click', () => {
    const tab = btn.dataset.tab;
    $$('.nav-btn').forEach((b) => b.classList.toggle('active', b === btn));
    $$('.tab-panel').forEach((p) => p.classList.toggle('active', p.id === `panel-${tab}`));
  });
});

function switchTab(tab) {
  const btn = $(`.nav-btn[data-tab="${tab}"]`);
  if (btn) btn.click();
}

// ─── Search ───────────────────────────────────────────────────────
const searchState = { page: 1, limit: 20, next: null, items: [] };

async function runSearch(resetPage = true) {
  if (resetPage) searchState.page = 1;
  const q = $('#search-input').value.trim();
  const app = $('#search-app').value;
  const tab = $('#search-tab').value;

  const resultsEl = $('#search-results');
  const metaEl = $('#search-meta');
  resultsEl.innerHTML = '<div class="empty"><span class="spinner"></span>Mencari template…</div>';
  metaEl.textContent = '';

  try {
    const params = new URLSearchParams({
      q,
      tab,
      page: String(searchState.page),
      limit: String(searchState.limit),
    });
    if (app) params.set('app', app);

    const data = await api(`/api/search?${params}`);
    searchState.items = data.items || [];
    searchState.next = data.next;

    metaEl.textContent = `Ditemukan ${data.total ?? searchState.items.length} template · Halaman ${data.page || searchState.page}`;
    $('#page-info').textContent = `Halaman ${data.page || searchState.page}`;
    $('#prev-page').disabled = (data.page || searchState.page) <= 1;
    $('#next-page').disabled = !data.next && searchState.items.length < searchState.limit;

    if (!searchState.items.length) {
      resultsEl.innerHTML = '<div class="empty">Tidak ada template ditemukan.</div>';
      return;
    }

    resultsEl.innerHTML = searchState.items.map((item) => {
      const appBadge = item.app === 'alight-motion'
        ? '<span class="badge badge-am">AM</span>'
        : '<span class="badge badge-cc">CapCut</span>';
      const tierBadge = item.tier === 'pro'
        ? '<span class="badge badge-pro">Pro</span>'
        : '<span class="badge badge-free">Free</span>';
      const slotBadge = item.slots ? `<span class="badge">${item.slots} foto</span>` : '';
      const ratioBadge = item.ratio ? `<span class="badge">${esc(item.ratio)}</span>` : '';

      return `
        <div class="card">
          <img class="card-thumb" loading="lazy" src="${esc(item.thumbnailUrl)}" alt="${esc(item.title)}" onerror="this.style.opacity='0.2'" />
          <div class="card-body">
            <div class="card-title">${esc(item.title || 'Tanpa judul')}</div>
            <div class="card-badges">
              ${appBadge}${tierBadge}${slotBadge}${ratioBadge}
            </div>
            <div class="card-actions">
              <button class="btn" data-action="info" data-id="${esc(item.id)}">Detail</button>
              <button class="btn btn-primary" data-action="export" data-id="${esc(item.id)}">Export</button>
            </div>
          </div>
        </div>
      `;
    }).join('');

    $$('#search-results [data-action="info"]').forEach((b) => {
      b.addEventListener('click', () => {
        $('#info-input').value = b.dataset.id;
        switchTab('info');
        fetchInfo();
      });
    });
    $$('#search-results [data-action="export"]').forEach((b) => {
      b.addEventListener('click', () => {
        $('#export-id').value = b.dataset.id;
        switchTab('export');
        fetchExportInfo();
      });
    });
  } catch (err) {
    resultsEl.innerHTML = `<div class="result-error">${esc(err.message)}</div>`;
  }
}

$('#search-btn')?.addEventListener('click', () => runSearch(true));
$('#search-input')?.addEventListener('keydown', (e) => {
  if (e.key === 'Enter') runSearch(true);
});
$('#prev-page')?.addEventListener('click', () => {
  if (searchState.page > 1) {
    searchState.page -= 1;
    runSearch(false);
  }
});
$('#next-page')?.addEventListener('click', () => {
  searchState.page += 1;
  runSearch(false);
});

// ─── Info ─────────────────────────────────────────────────────────
async function fetchInfo() {
  const input = sanitizeTemplateInput($('#info-input').value);
  const out = $('#info-result');
  if (!input) return toast('ID atau URL wajib diisi', 'error');

  out.innerHTML = '<div class="empty"><span class="spinner"></span>Mengambil detail…</div>';

  try {
    // WAJIB query param — agar URL Alight Motion (mengandung "/") tidak merusak routing
    const data = await api(`/api/info?input=${encodeURIComponent(input)}`);

    const slots = data.slots || [];
    const slotsHtml = slots.length
      ? slots.map((s) => `
          <div class="slot-item">
            <span class="slot-num">${s.index}</span>
            <span>${esc(s.key || 'slot')} · ${esc(s.type)} · ${esc(s.ratio || '-')} · mulai ${s.startSec}s</span>
          </div>`).join('')
      : '';

    const isXmlMode = Boolean(data.xmlMode);

    out.innerHTML = `
      <div class="detail-card">
        <div class="detail-header">
          <img class="detail-thumb" src="${esc(data.thumbnailUrl || '')}" alt="" onerror="this.style.opacity='0.2'" />
          <div class="detail-info">
            <h2>${esc(data.title || 'Tanpa judul')}</h2>
            <p>App: <strong>${esc(data.app || '-')}</strong> · Engine: <strong>${esc(data.engine || '-')}</strong></p>
            <p>Tier: ${esc(data.tier || 'free')}${data.url ? ` · <a href="${esc(data.url)}" target="_blank" rel="noopener">Buka halaman</a>` : ''}</p>
            ${isXmlMode ? '<p style="color:#60a5fa;font-size:12px">Mode XML Alight Motion — siap dirender lokal via FFmpeg</p>' : ''}
            <div class="kv-grid">
              <div class="kv"><div class="k">ID</div><div class="v">${esc(data.id || '-')}</div></div>
              <div class="kv"><div class="k">Rasio</div><div class="v">${esc(data.ratio || '-')}</div></div>
              <div class="kv"><div class="k">Resolusi</div><div class="v">${data.width || '-'}×${data.height || '-'}</div></div>
              <div class="kv"><div class="k">Durasi</div><div class="v">${data.duration_s ? data.duration_s + 's' : '-'}</div></div>
              <div class="kv"><div class="k">Slot</div><div class="v">${data.slotCount ?? slots.length}</div></div>
              <div class="kv"><div class="k">FPS</div><div class="v">${data.fps || '-'}</div></div>
            </div>
          </div>
        </div>
        ${slotsHtml ? `<div class="slot-list"><h3>Daftar Slot</h3>${slotsHtml}</div>` : ''}
        <div style="margin-top:16px;display:flex;gap:8px;flex-wrap:wrap">
          <button class="btn btn-primary" id="info-to-export">Export dengan Template Ini</button>
          ${isXmlMode ? '<button class="btn" id="info-to-xml">Buka di Editor XML</button>' : ''}
        </div>
      </div>
    `;

    $('#info-to-export')?.addEventListener('click', () => {
      $('#export-id').value = input;
      switchTab('export');
      fetchExportInfo();
    });

    $('#info-to-xml')?.addEventListener('click', () => {
      $('#amxml-url').value = input;
      switchTab('xml');
      fetchAmXmlUrl();
    });
  } catch (err) {
    out.innerHTML = `
      <div class="result-error">${esc(err.message)}</div>
      ${err.data?.hint ? `<div class="info-box" style="margin-top:12px"><div class="info-box-title">Cara mengatasi</div><div style="font-size:12px;color:var(--text-2);line-height:1.7">${esc(err.data.hint)}</div></div>` : ''}
    `;
  }
}

$('#info-btn')?.addEventListener('click', fetchInfo);
$('#info-input')?.addEventListener('keydown', (e) => {
  if (e.key === 'Enter') fetchInfo();
});

// ─── Create / Import ──────────────────────────────────────────────
function appendLog(box, msg) {
  if (!box) return;
  box.classList.add('visible');
  const div = document.createElement('div');
  div.className = 'log-line';
  div.textContent = `[${new Date().toLocaleTimeString()}] ${msg}`;
  box.appendChild(div);
  box.scrollTop = box.scrollHeight;
}

async function runCreate() {
  const url = sanitizeTemplateInput($('#create-input').value);
  if (!url) return toast('URL wajib diisi', 'error');

  const logBox = $('#create-log');
  const out = $('#create-result');
  logBox.innerHTML = '';
  out.innerHTML = '';
  appendLog(logBox, `Memulai import: ${url}`);

  const btn = $('#create-btn');
  btn.disabled = true;

  try {
    const res = await fetch('/api/create', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ url, pick: 1, timeout: 180 }),
    });

    if (!res.ok) {
      let msg = `HTTP ${res.status}`;
      try {
        const ct = (res.headers.get('content-type') || '').toLowerCase();
        if (ct.includes('application/json')) {
          const j = await res.json();
          msg = j.error || msg;
        } else {
          const t = await res.text();
          if (t) msg = t.slice(0, 400);
        }
      } catch {}
      throw new Error(msg);
    }

    const reader = res.body.getReader();
    const decoder = new TextDecoder();
    let buf = '';

    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      buf += decoder.decode(value, { stream: true });
      const lines = buf.split('\n');
      buf = lines.pop() || '';
      for (const line of lines) {
        if (!line.trim()) continue;
        let ev;
        try { ev = JSON.parse(line); } catch { continue; }
        if (ev.type === 'log') appendLog(logBox, ev.msg);
        else if (ev.type === 'error') throw new Error(ev.error);
        else if (ev.type === 'done') renderCreateResult(ev.result);
      }
    }
  } catch (err) {
    appendLog(logBox, `ERROR: ${err.message}`);
    out.innerHTML = `<div class="result-error">${esc(err.message)}</div>`;
  } finally {
    btn.disabled = false;
  }
}

function renderCreateResult(result) {
  const out = $('#create-result');
  if (!result) return;

  if (result.status === 'no_preset_found' || result.status === 'awaiting_review') {
    out.innerHTML = `<div class="info-box">${esc(result.message || result.status)}</div>`;
    return;
  }

  out.innerHTML = `
    <div class="result-success">
      <h2>Import Berhasil (${esc(result.status)})</h2>
      <p style="font-size:13px;color:var(--text-2)">ID: <strong>${esc(result.id || '-')}</strong></p>
      <p style="font-size:13px;color:var(--text-2)">Judul: ${esc(result.title || '-')}</p>
      <p style="font-size:13px;color:var(--text-2)">Slot: ${result.slots ?? '-'} · Durasi: ${result.duration_s ?? '-'}s</p>
      ${result.id ? `<button class="btn btn-primary" id="create-to-export" style="margin-top:12px">Export Template Ini</button>` : ''}
    </div>
  `;

  $('#create-to-export')?.addEventListener('click', () => {
    $('#export-id').value = result.id;
    switchTab('export');
    fetchExportInfo();
  });
}

$('#create-btn')?.addEventListener('click', runCreate);
$('#create-input')?.addEventListener('keydown', (e) => {
  if (e.key === 'Enter') runCreate();
});

// ─── Export Template ──────────────────────────────────────────────
let exportDetails = null;

async function fetchExportInfo() {
  const input = sanitizeTemplateInput($('#export-id').value);
  const box = $('#export-template-info');
  if (!input) return toast('ID/URL template wajib diisi', 'error');

  box.innerHTML = '<div class="empty"><span class="spinner"></span>Mengambil info template…</div>';
  try {
    // WAJIB query param — sama seperti fetchInfo
    const data = await api(`/api/info?input=${encodeURIComponent(input)}`);
    exportDetails = data;
    box.innerHTML = `
      <div class="detail-header" style="margin-bottom:0">
        <img class="detail-thumb" src="${esc(data.thumbnailUrl || '')}" alt="" onerror="this.style.opacity='0.2'" />
        <div class="detail-info">
          <h2 style="font-size:15px">${esc(data.title || 'Tanpa judul')}</h2>
          <p>App: ${esc(data.app || '-')} · Engine: ${esc(data.engine || '-')}</p>
          <p>Slot: <strong>${data.slotCount ?? 0}</strong> · Rasio: ${esc(data.ratio || '-')}</p>
          ${data.xmlMode ? '<p style="color:#60a5fa;font-size:11px">Mode XML lokal (FFmpeg)</p>' : ''}
        </div>
      </div>
    `;
  } catch (err) {
    exportDetails = null;
    box.innerHTML = `
      <div class="result-error">${esc(err.message)}</div>
      ${err.data?.hint ? `<div class="info-box" style="margin-top:10px"><div style="font-size:12px;color:var(--text-2);line-height:1.6">${esc(err.data.hint)}</div></div>` : ''}
    `;
  }
}

$('#export-fetch')?.addEventListener('click', fetchExportInfo);

$('#export-photos')?.addEventListener('change', (e) => {
  const files = [...(e.target.files || [])];
  const list = $('#export-photo-list');
  list.innerHTML = files.map((f, i) => `
    <div class="photo-chip">
      <span class="slot-idx">${i + 1}</span>
      <span>${esc(f.name)} (${formatBytes(f.size)})</span>
    </div>
  `).join('');
});

async function runExport() {
  const templateId = sanitizeTemplateInput($('#export-id').value);
  const files = [...($('#export-photos').files || [])];
  const logBox = $('#export-log');
  const out = $('#export-result');

  if (!templateId) return toast('ID template wajib diisi', 'error');
  if (!files.length) return toast('Pilih minimal 1 foto', 'error');

  logBox.innerHTML = '';
  out.innerHTML = '';
  appendLog(logBox, `Menyiapkan export template ${templateId.slice(0, 80)} (${files.length} foto)…`);

  const btn = $('#export-go');
  btn.disabled = true;

  try {
    const fd = new FormData();
    fd.append('templateId', templateId);
    fd.append('res', $('#export-res').value);
    fd.append('fps', $('#export-fps').value);
    fd.append('timeout', $('#export-timeout').value);
    files.forEach((f) => fd.append('photos', f));

    const res = await fetch('/api/export', { method: 'POST', body: fd });

    // Cek HTTP status sebelum streaming NDJSON
    if (!res.ok) {
      let msg = `HTTP ${res.status}`;
      let hint = null;
      const ct = (res.headers.get('content-type') || '').toLowerCase();
      try {
        if (ct.includes('application/json')) {
          const j = await res.json();
          msg = j.error || j.message || msg;
          hint = j.hint || null;
        } else {
          const t = await res.text();
          if (t) msg = t.slice(0, 400);
        }
      } catch {}
      const e = new Error(msg);
      e.hint = hint;
      throw e;
    }

    const reader = res.body.getReader();
    const decoder = new TextDecoder();
    let buf = '';
    let gotDone = false;

    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      buf += decoder.decode(value, { stream: true });
      const lines = buf.split('\n');
      buf = lines.pop() || '';
      for (const line of lines) {
        if (!line.trim()) continue;
        let ev;
        try { ev = JSON.parse(line); } catch { continue; }
        if (ev.type === 'log') appendLog(logBox, ev.msg);
        else if (ev.type === 'error') {
          const e = new Error(ev.error || 'Export gagal');
          e.hint = ev.hint || null;
          throw e;
        }
        else if (ev.type === 'done') {
          gotDone = true;
          appendLog(logBox, `Selesai: ${ev.result.fileName} (${formatBytes(ev.result.bytes)})`);
          renderVideoResult(out, ev.video, ev.result.fileName, ev.result);
        }
      }
    }

    if (!gotDone) {
      throw new Error('Server tidak mengirim hasil akhir (stream terputus). Coba lagi atau turunkan resolusi.');
    }
  } catch (err) {
    appendLog(logBox, `ERROR: ${err.message}`);
    out.innerHTML = `<div class="result-error">${esc(err.message)}</div>` +
      (err.hint ? `<div class="info-box" style="margin-top:10px"><div style="font-size:12px;color:var(--text-2);line-height:1.6">${esc(err.hint)}</div></div>` : '');
  } finally {
    btn.disabled = false;
  }
}

function renderVideoResult(container, base64Video, fileName, meta = {}) {
  const binary = atob(base64Video);
  const bytes = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i++) bytes[i] = binary.charCodeAt(i);
  const blob = new Blob([bytes], { type: 'video/mp4' });
  const url = URL.createObjectURL(blob);

  container.innerHTML = `
    <div class="result-success">
      <h2>Export Video Berhasil</h2>
      <p style="font-size:12px;color:var(--text-2)">
        ${meta.width || ''}${meta.width ? '×' : ''}${meta.height || ''} ${meta.fps ? `@ ${meta.fps}fps` : ''} · ${formatBytes(blob.size)}
      </p>
      <video controls playsinline src="${url}" style="width:100%;max-width:360px;margin-top:12px;border-radius:8px;background:#000"></video>
      <div>
        <a class="download-btn" href="${url}" download="${esc(fileName || 'video.mp4')}">Download MP4</a>
      </div>
    </div>
  `;
}

$('#export-go')?.addEventListener('click', runExport);

// ─── Client Image Compression (agar hemat kuota upload Vercel 4.4MB) ──
async function compressImageFile(file, maxDim = 1080, quality = 0.82) {
  if (!file || !file.type.startsWith('image/')) return file;
  if (file.size < 350 * 1024) return file;

  return new Promise((resolve) => {
    const img = new Image();
    const url = URL.createObjectURL(file);
    img.onload = () => {
      URL.revokeObjectURL(url);
      try {
        let { width, height } = img;
        const scale = Math.min(1, maxDim / Math.max(width, height));
        width = Math.max(2, Math.round(width * scale));
        height = Math.max(2, Math.round(height * scale));
        const canvas = document.createElement('canvas');
        canvas.width = width;
        canvas.height = height;
        const ctx = canvas.getContext('2d');
        ctx.drawImage(img, 0, 0, width, height);
        canvas.toBlob(
          (blob) => {
            if (blob && blob.size < file.size) {
              resolve(new File([blob], file.name.replace(/\.[^.]+$/, '.jpg'), { type: 'image/jpeg' }));
            } else {
              resolve(file);
            }
          },
          'image/jpeg',
          quality
        );
      } catch {
        resolve(file);
      }
    };
    img.onerror = () => {
      URL.revokeObjectURL(url);
      resolve(file);
    };
    img.src = url;
  });
}

// ─── AM XML Parse & Fetch ─────────────────────────────────────────
async function uploadAmXmlFile() {
  const input = $('#amxml-file');
  const file = input.files?.[0];
  const out = $('#amxml-result');
  if (!file) return toast('Pilih file XML terlebih dahulu', 'error');

  out.innerHTML = '<div class="empty"><span class="spinner"></span>Memparse file XML…</div>';
  $('#xml-editor-root').style.display = 'none';

  try {
    // Baca teks XML di sisi client agar pasti ada saat export
    const xmlText = await file.text();
    const trimmed = xmlText.replace(/^\uFEFF/, '').trim();
    if (!/^<\?xml/i.test(trimmed) && !/^<scene[\s>]/i.test(trimmed) && !/^<am-scene[\s>]/i.test(trimmed)) {
      throw new Error('File bukan XML Alight Motion yang valid (harus diawali <?xml atau <scene>).');
    }

    const fd = new FormData();
    fd.append('xml', file);
    const data = await api('/api/amxml/parse', { method: 'POST', body: fd });

    // Pastikan rawXml tersedia (fallback ke teks yang kita baca sendiri)
    if (!data.rawXml || !String(data.rawXml).trim()) data.rawXml = xmlText;
    data.sourceName = data.sourceName || file.name;

    renderAmXmlResult(data);
    toast(`XML diparse: ${data.media?.length || 0} media, ${data.layerStats?.total || 0} layer`, 'success');
  } catch (err) {
    out.innerHTML = `<div class="result-error">${esc(err.message)}</div>`;
  }
}

async function fetchAmXmlUrl() {
  const rawUrl = $('#amxml-url').value.trim();
  const out = $('#amxml-result');
  if (!rawUrl) return toast('URL wajib diisi', 'error');

  const url = sanitizeTemplateInput(rawUrl);

  out.innerHTML = '<div class="empty"><span class="spinner"></span>Mengambil XML dari URL…</div>';
  $('#xml-editor-root').style.display = 'none';

  try {
    const data = await api('/api/amxml/fetch', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ url }),
    });

    // Fallback rawXml jika server tidak menyertakan
    if (data.mode === 'xml' && (!data.rawXml || !String(data.rawXml).trim())) {
      try {
        const direct = await fetch(url, { redirect: 'follow', mode: 'cors' });
        if (direct.ok) {
          const text = await direct.text();
          if (/<\?xml|<scene[\s>]|<am-scene[\s>]/i.test(text)) data.rawXml = text;
        }
      } catch { /* abaikan, mungkin CORS */ }
    }

    data.sourceName = data.sourceName || 'fetched.xml';
    renderAmXmlResult(data);

    toast(
      data.mode === 'template'
        ? `Link AM diimpor sebagai template #${data.templateId}`
        : `XML berhasil diparse (${data.media?.length || 0} media, ${data.layerStats?.total || 0} layer)`,
      'success',
      2800
    );
  } catch (err) {
    out.innerHTML = `<div class="result-error">${esc(err.message)}</div>`;
    if (err.data?.hint) {
      out.innerHTML += `
        <div class="info-box" style="margin-top:12px">
          <div class="info-box-title">Cara mengatasi</div>
          <div style="font-size:12px;color:var(--text-2);line-height:1.7">${esc(err.data.hint)}</div>
        </div>
      `;
    }
    if (err.data?.preview) {
      out.innerHTML += `
        <details style="margin-top:8px">
          <summary style="font-size:11px;color:var(--text-3);cursor:pointer">Lihat cuplikan respons</summary>
          <pre style="margin-top:6px;padding:8px;background:var(--surface-2);border-radius:4px;font-size:10px;color:var(--text-2);overflow:auto;max-height:100px">${esc(err.data.preview)}</pre>
        </details>
      `;
    }
  }
}

$('#amxml-upload-btn')?.addEventListener('click', uploadAmXmlFile);
$('#amxml-fetch-btn')?.addEventListener('click', fetchAmXmlUrl);
$('#amxml-url')?.addEventListener('keydown', (e) => {
  if (e.key === 'Enter') fetchAmXmlUrl();
});

// ─── Render Hasil AM XML atau Fallback Template ────────────────────
function renderAmXmlResult(data) {
  const out = $('#amxml-result');
  const editorRoot = $('#xml-editor-root');

  if (!data) return;

  // Mode fallback template (link AM diimpor ke cloud)
  if (data.mode === 'template' && data.templateId) {
    const d = data.details || {};
    out.innerHTML = `
      <div class="info-card">
        <h3 style="font-size:14px;margin-bottom:8px">Link Alight Motion Terdeteksi — Mode Template Cloud</h3>
        <p style="font-size:12px;color:var(--text-2);margin-bottom:8px">
          Template ID: <strong>${esc(data.templateId)}</strong> · ${esc(d.title || '')}
        </p>
        <p style="font-size:12px;color:var(--text-2);margin-bottom:10px">
          Slot: ${d.slotCount ?? 0} · Rasio: ${esc(d.ratio || '-')}
        </p>
        <input type="file" id="tpl-fallback-photos" accept="image/*" multiple />
        <button class="btn btn-primary" id="tpl-fallback-export" style="margin-top:10px">Export Video via Cloud</button>
        <div id="tpl-fallback-out" style="margin-top:12px"></div>
      </div>
    `;
    editorRoot.style.display = 'none';

    $('#tpl-fallback-export')?.addEventListener('click', async () => {
      const files = [...($('#tpl-fallback-photos').files || [])];
      if (!files.length) return toast('Pilih foto terlebih dahulu', 'error');

      const btn = $('#tpl-fallback-export');
      const resOut = $('#tpl-fallback-out');
      btn.disabled = true;
      resOut.innerHTML = '<div class="empty"><span class="spinner"></span>Merender via cloud…</div>';

      try {
        const fd = new FormData();
        fd.append('templateId', data.templateId);
        fd.append('res', '1080');
        fd.append('fps', '0');
        fd.append('timeout', '180');
        files.forEach((f) => fd.append('photos', f));

        const res = await fetch('/api/export', { method: 'POST', body: fd });
        if (!res.ok) {
          let msg = `HTTP ${res.status}`;
          try {
            const ct = (res.headers.get('content-type') || '').toLowerCase();
            if (ct.includes('application/json')) {
              const j = await res.json();
              msg = j.error || msg;
            } else {
              const t = await res.text();
              if (t) msg = t.slice(0, 300);
            }
          } catch {}
          throw new Error(msg);
        }
        const reader = res.body.getReader();
        const decoder = new TextDecoder();
        let buf = '';

        while (true) {
          const { done, value } = await reader.read();
          if (done) break;
          buf += decoder.decode(value, { stream: true });
          const lines = buf.split('\n');
          buf = lines.pop() || '';
          for (const line of lines) {
            if (!line.trim()) continue;
            let ev;
            try { ev = JSON.parse(line); } catch { continue; }
            if (ev.type === 'error') throw new Error(ev.error);
            if (ev.type === 'done') {
              renderVideoResult(resOut, ev.video, ev.result.fileName, ev.result);
            }
          }
        }
      } catch (err) {
        resOut.innerHTML = `<div class="result-error">${esc(err.message)}</div>`;
      } finally {
        btn.disabled = false;
      }
    });
    return;
  }

  // Mode XML murni
  const s = data.scene || {};
  const ms = data.mediaStats || {};
  const ls = data.layerStats || {};

  const warningsHtml = (data.warnings || []).length
    ? `<div class="info-box" style="border-color:rgba(245,158,11,0.3)">
         <div class="info-box-title">Peringatan</div>
         <ul class="info-list">
           ${data.warnings.map((w) => `<li>• ${esc(w)}</li>`).join('')}
         </ul>
       </div>`
    : '';

  const mediaListHtml = (data.media || []).map((m) => `
    <div class="slot-item">
      <span class="slot-num">${m.index}</span>
      <span>
        <strong>${esc(m.category)}</strong> · ${esc(m.title || m.filename || m.id || '-')}
        ${m.width && m.height ? ` · ${m.width}×${m.height}` : ''}
        ${m.size ? ` · ${formatBytes(m.size)}` : ''}
      </span>
    </div>
  `).join('');

  out.innerHTML = `
    <div class="info-card">
      <div class="kv-grid">
        <div class="kv"><div class="k">Judul Scene</div><div class="v">${esc(s.title || '-')}</div></div>
        <div class="kv"><div class="k">Resolusi</div><div class="v">${s.width || '-'}×${s.height || '-'}</div></div>
        <div class="kv"><div class="k">Rasio</div><div class="v">${esc(s.ratio || '-')}</div></div>
        <div class="kv"><div class="k">Durasi</div><div class="v">${formatDuration(s.durationSec || 5)} (${s.totalTimeMs || 0} ms)</div></div>
        <div class="kv"><div class="k">FPS</div><div class="v">${s.fps || 30}</div></div>
        <div class="kv"><div class="k">Background</div><div class="v">${esc(s.bgcolor || '#000000')}</div></div>
        <div class="kv"><div class="k">Media</div><div class="v">${ms.total || 0} (img ${ms.image || 0}, vid ${ms.video || 0}, aud ${ms.audio || 0})</div></div>
        <div class="kv"><div class="k">Layer</div><div class="v">${ls.total || 0} (shape ${ls.shape || 0}, text ${ls.text || 0})</div></div>
      </div>
      ${warningsHtml}
      ${mediaListHtml ? `<div class="slot-list"><h3>Media / Slot Terdeteksi</h3>${mediaListHtml}</div>` : ''}
    </div>
  `;

  // Pastikan rawXml tersedia untuk export — fallback dari beberapa field
  if (!data.rawXml && data.xml) data.rawXml = data.xml;
  if (!data.rawXml && data.parsed?.rawXml) data.rawXml = data.parsed.rawXml;

  editorRoot.style.display = 'block';
  mountXmlEditor(data);
}

// ─── XML Editor + Live Canvas Preview + Export MP4 ────────────────
let xmlEditorState = null;

function mountXmlEditor(data) {
  const root = $('#xml-editor-root');
  const scene = data.scene;
  const durationSec = Math.max(0.5, scene.durationSec || 5);
  const mediaSlots = (data.media || []).filter((m) => m.category !== 'audio');

  root.innerHTML = `
    <div class="editor-layout">
      <div class="editor-slots">
        <h3>Slot Media & Foto</h3>
        <div id="xml-slots-list"></div>

        <div class="audio-section" style="margin-top:16px">
          <h3>Tambah Audio <span class="badge-optional">opsional</span></h3>
          <input type="file" id="xml-audio-input" accept="audio/*" />
          <div id="xml-audio-info" class="audio-info" style="display:none">
            <div class="audio-meta">
              <span class="audio-name" id="xml-audio-name">-</span>
              <span class="audio-duration" id="xml-audio-duration">0.0s</span>
            </div>
            <canvas id="xml-audio-wave" class="audio-waveform" width="300" height="60"></canvas>
            <div class="audio-controls">
              <button class="btn" id="xml-audio-play" type="button">Play</button>
              <button class="btn" id="xml-audio-remove" type="button">Hapus</button>
            </div>
            <div class="audio-settings">
              <label>Volume
                <input type="range" id="xml-audio-volume" min="0" max="2" step="0.05" value="1" />
              </label>
              <label class="checkbox-label">
                <input type="checkbox" id="xml-audio-mute" />
                Mute audio
              </label>
            </div>
          </div>
        </div>
      </div>

      <div class="editor-preview">
        <div class="preview-canvas-wrap">
          <canvas id="xml-preview-canvas"></canvas>
        </div>
        <div class="preview-time-bar">
          <button class="btn" id="xml-play-btn" type="button">Play</button>
          <input type="range" id="xml-time-range" min="0" max="${durationSec}" step="0.01" value="0" />
          <span class="time-label" id="xml-time-label">0.00 / ${durationSec.toFixed(2)}s</span>
        </div>

        <div class="editor-export-panel">
          <div class="settings-grid">
            <label>Resolusi
              <select id="xml-export-res">
                <option value="0">Native (${scene.width}×${scene.height})</option>
                <option value="1080">1080p</option>
                <option value="720" selected>720p</option>
              </select>
            </label>
            <label>FPS
              <select id="xml-export-fps">
                <option value="0">Native (${scene.fps || 30})</option>
                <option value="30" selected>30</option>
                <option value="60">60</option>
              </select>
            </label>
            <label>Timeout (s)
              <input type="number" id="xml-export-timeout" value="55" min="10" max="60" />
            </label>
          </div>
          <button class="btn btn-primary btn-block" id="xml-export-go" type="button">Export Video MP4</button>
          <div class="export-progress" id="xml-export-progress">
            <div class="export-progress-bar"><div class="export-progress-fill" id="xml-export-fill"></div></div>
            <div class="export-progress-detail" id="xml-export-detail">Menyiapkan…</div>
          </div>
          <div class="log-box" id="xml-export-log"></div>
          <div id="xml-export-result"></div>
        </div>
      </div>
    </div>
  `;

  const state = {
    data,
    scene,
    durationSec,
    mediaSlots,
    photos: {},
    images: {},
    objectUrls: {},
    audioFile: null,
    audioUrl: null,
    audioEl: null,
    currentTime: 0,
    playing: false,
    rafId: null,
    canvas: $('#xml-preview-canvas'),
  };
  xmlEditorState = state;

  const canvas = state.canvas;
  const aspect = scene.width / scene.height;
  const maxW = 340;
  const maxH = 560;
  let cw = maxW;
  let ch = cw / aspect;
  if (ch > maxH) {
    ch = maxH;
    cw = ch * aspect;
  }
  canvas.width = Math.max(120, Math.round(cw));
  canvas.height = Math.max(120, Math.round(ch));

  const slotsList = $('#xml-slots-list');
  if (!mediaSlots.length) {
    slotsList.innerHTML = '<div class="hint">XML ini tidak memiliki media gambar. Anda tetap bisa menambah foto jika layer shape tersedia.</div>';
  } else {
    slotsList.innerHTML = mediaSlots.map((m) => {
      const tr = m.layer?.transform || {};
      const startSec = (m.layer?.startTimeMs ?? 0) / 1000;
      const endSec = m.layer?.endTimeMs ? m.layer.endTimeMs / 1000 : durationSec;
      return `
        <div class="slot-editor" data-slot="${m.index}">
          <div class="slot-editor-head">
            <span class="slot-editor-num">${m.index}</span>
            <span class="slot-editor-name">${esc(m.title || m.filename || m.id || m.category)}</span>
          </div>
          <div class="slot-editor-thumb" id="xml-thumb-${m.index}">
            <span class="placeholder">Belum ada foto</span>
          </div>
          <input type="file" accept="image/*" data-photo-input="${m.index}" />
          <div class="slot-editor-controls">
            <label>Mulai (s)<input type="number" step="0.1" data-ctrl="start" data-slot="${m.index}" value="${startSec.toFixed(2)}" /></label>
            <label>Selesai (s)<input type="number" step="0.1" data-ctrl="end" data-slot="${m.index}" value="${endSec.toFixed(2)}" /></label>
            <label>Opacity (%)<input type="number" step="1" data-ctrl="opacity" data-slot="${m.index}" value="${tr.opacity ?? 100}" /></label>
            <label>Rotasi (°)<input type="number" step="1" data-ctrl="rotation" data-slot="${m.index}" value="${tr.rotation ?? 0}" /></label>
            <label>Scale X (%)<input type="number" step="1" data-ctrl="scaleX" data-slot="${m.index}" value="${tr.scaleX ?? 100}" /></label>
            <label>Scale Y (%)<input type="number" step="1" data-ctrl="scaleY" data-slot="${m.index}" value="${tr.scaleY ?? 100}" /></label>
            <label>X<input type="number" step="1" data-ctrl="x" data-slot="${m.index}" value="${tr.x ?? scene.width / 2}" /></label>
            <label>Y<input type="number" step="1" data-ctrl="y" data-slot="${m.index}" value="${tr.y ?? scene.height / 2}" /></label>
          </div>
          <button class="slot-editor-reset" type="button" data-reset-slot="${m.index}">Reset Transform</button>
        </div>
      `;
    }).join('');
  }

  $$('#xml-slots-list input[data-photo-input]').forEach((inp) => {
    inp.addEventListener('change', async (e) => {
      const idx = Number(inp.dataset.photoInput);
      const file = e.target.files?.[0];
      if (!file) return;
      await assignPhotoToSlot(state, idx, file);
    });
  });

  $$('#xml-slots-list input[data-ctrl]').forEach((inp) => {
    inp.addEventListener('input', () => {
      const idx = Number(inp.dataset.slot);
      const ctrl = inp.dataset.ctrl;
      const slot = state.mediaSlots.find((m) => m.index === idx);
      if (!slot) return;
      if (!slot.layer) slot.layer = {};
      if (!slot.layer.transform) {
        slot.layer.transform = {
          x: scene.width / 2,
          y: scene.height / 2,
          scaleX: 100,
          scaleY: 100,
          rotation: 0,
          opacity: 100,
          keyframes: {},
        };
      }
      const val = Number(inp.value);
      if (!Number.isFinite(val)) return;
      if (ctrl === 'start') slot.layer.startTimeMs = val * 1000;
      else if (ctrl === 'end') slot.layer.endTimeMs = val * 1000;
      else slot.layer.transform[ctrl] = val;
      drawXmlFrame(state, state.currentTime);
    });
  });

  $$('[data-reset-slot]').forEach((btn) => {
    btn.addEventListener('click', () => {
      const idx = Number(btn.dataset.resetSlot);
      const slot = state.mediaSlots.find((m) => m.index === idx);
      if (!slot) return;
      slot.layer = {
        startTimeMs: 0,
        endTimeMs: durationSec * 1000,
        transform: {
          x: scene.width / 2,
          y: scene.height / 2,
          scaleX: 100,
          scaleY: 100,
          rotation: 0,
          opacity: 100,
          keyframes: {},
        },
      };
      const card = $(`.slot-editor[data-slot="${idx}"]`);
      if (card) {
        card.querySelector('[data-ctrl="start"]').value = '0.00';
        card.querySelector('[data-ctrl="end"]').value = durationSec.toFixed(2);
        card.querySelector('[data-ctrl="opacity"]').value = '100';
        card.querySelector('[data-ctrl="rotation"]').value = '0';
        card.querySelector('[data-ctrl="scaleX"]').value = '100';
        card.querySelector('[data-ctrl="scaleY"]').value = '100';
        card.querySelector('[data-ctrl="x"]').value = String(scene.width / 2);
        card.querySelector('[data-ctrl="y"]').value = String(scene.height / 2);
      }
      drawXmlFrame(state, state.currentTime);
    });
  });

  $('#xml-audio-input')?.addEventListener('change', async (e) => {
    const file = e.target.files?.[0];
    if (!file) return;
    if (state.audioUrl) URL.revokeObjectURL(state.audioUrl);
    state.audioFile = file;
    state.audioUrl = URL.createObjectURL(file);
    state.audioEl = new Audio(state.audioUrl);

    const info = $('#xml-audio-info');
    info.style.display = 'flex';
    $('#xml-audio-name').textContent = file.name;
    $('#xml-audio-duration').textContent = 'memuat…';

    state.audioEl.addEventListener('loadedmetadata', () => {
      $('#xml-audio-duration').textContent = formatDuration(state.audioEl.duration);
    });

    const wave = $('#xml-audio-wave');
    if (wave) {
      const wctx = wave.getContext('2d');
      wctx.clearRect(0, 0, wave.width, wave.height);
      wctx.fillStyle = '#3b82f6';
      for (let i = 0; i < 60; i++) {
        const h = 6 + Math.abs(Math.sin(i * 0.45)) * 36;
        wctx.fillRect(i * 5, (wave.height - h) / 2, 3, h);
      }
    }
  });

  $('#xml-audio-remove')?.addEventListener('click', () => {
    if (state.audioEl) {
      state.audioEl.pause();
      state.audioEl = null;
    }
    if (state.audioUrl) {
      URL.revokeObjectURL(state.audioUrl);
      state.audioUrl = null;
    }
    state.audioFile = null;
    $('#xml-audio-info').style.display = 'none';
    $('#xml-audio-input').value = '';
  });

  $('#xml-audio-play')?.addEventListener('click', () => {
    if (!state.audioEl) return;
    if (state.audioEl.paused) {
      state.audioEl.play().catch(() => {});
    } else {
      state.audioEl.pause();
    }
  });

  const range = $('#xml-time-range');
  const timeLabel = $('#xml-time-label');
  const playBtn = $('#xml-play-btn');

  const updateTimelineUI = () => {
    range.value = String(state.currentTime);
    timeLabel.textContent = `${state.currentTime.toFixed(2)} / ${durationSec.toFixed(2)}s`;
  };

  range?.addEventListener('input', () => {
    state.currentTime = Number(range.value) || 0;
    updateTimelineUI();
    drawXmlFrame(state, state.currentTime);
  });

  playBtn?.addEventListener('click', () => {
    state.playing = !state.playing;
    playBtn.textContent = state.playing ? 'Pause' : 'Play';
    if (state.playing) {
      if (state.currentTime >= durationSec) state.currentTime = 0;
      state.lastTick = performance.now();
      if (state.audioEl) {
        state.audioEl.currentTime = Math.min(state.currentTime, state.audioEl.duration || state.currentTime);
        state.audioEl.volume = Math.max(0, Math.min(2, Number($('#xml-audio-volume')?.value) || 1)) / 2;
        if (!$('#xml-audio-mute')?.checked) state.audioEl.play().catch(() => {});
      }
      state.rafId = requestAnimationFrame(tickPreview);
    } else {
      if (state.audioEl) state.audioEl.pause();
      if (state.rafId) cancelAnimationFrame(state.rafId);
    }
  });

  function tickPreview(now) {
    if (!state.playing) return;
    const dt = Math.min(0.1, (now - (state.lastTick || now)) / 1000);
    state.lastTick = now;
    state.currentTime += dt;
    if (state.currentTime >= durationSec) {
      state.currentTime = durationSec;
      state.playing = false;
      playBtn.textContent = 'Play';
      if (state.audioEl) state.audioEl.pause();
    }
    updateTimelineUI();
    drawXmlFrame(state, state.currentTime);
    if (state.playing) state.rafId = requestAnimationFrame(tickPreview);
  }

  $('#xml-export-go')?.addEventListener('click', () => runXmlExport(state));

  drawXmlFrame(state, 0);
  updateTimelineUI();
}

async function assignPhotoToSlot(state, index, file) {
  const compressed = await compressImageFile(file, 1080, 0.82);
  state.photos[index] = compressed;

  if (state.objectUrls[index]) URL.revokeObjectURL(state.objectUrls[index]);
  const url = URL.createObjectURL(compressed);
  state.objectUrls[index] = url;

  const img = new Image();
  img.onload = () => {
    state.images[index] = img;
    const thumb = $(`#xml-thumb-${index}`);
    if (thumb) {
      thumb.innerHTML = `<img src="${url}" alt="" />`;
    }
    $(`.slot-editor[data-slot="${index}"]`)?.classList.add('filled');
    drawXmlFrame(state, state.currentTime);
  };
  img.src = url;
}

function evalKeyframes(kfs, defaultVal, timeMs) {
  if (!Array.isArray(kfs) || !kfs.length) return Number(defaultVal);
  if (kfs.length === 1) return Number(String(kfs[0].v).split(',')[0]);

  const pts = kfs.map((k) => ({
    t: Number(k.t) || 0,
    v: k.v,
  })).sort((a, b) => a.t - b.t);

  if (timeMs <= pts[0].t) return Number(String(pts[0].v).split(',')[0]);
  if (timeMs >= pts[pts.length - 1].t) return Number(String(pts[pts.length - 1].v).split(',')[0]);

  for (let i = 0; i < pts.length - 1; i++) {
    if (timeMs >= pts[i].t && timeMs <= pts[i + 1].t) {
      const a = pts[i];
      const b = pts[i + 1];
      const ratio = (timeMs - a.t) / Math.max(1, b.t - a.t);
      const av = Number(String(a.v).split(',')[0]);
      const bv = Number(String(b.v).split(',')[0]);
      return av + (bv - av) * ratio;
    }
  }
  return Number(defaultVal);
}

function evalPairKeyframes(kfs, defaultX, defaultY, timeMs) {
  if (!Array.isArray(kfs) || !kfs.length) return [Number(defaultX), Number(defaultY)];
  const pts = kfs.map((k) => ({ t: Number(k.t) || 0, v: String(k.v) })).sort((a, b) => a.t - b.t);
  if (pts.length === 1) {
    const parts = pts[0].v.split(',').map(Number);
    return [parts[0] || defaultX, parts[1] ?? defaultY];
  }
  const sample = (vStr) => {
    const p = vStr.split(',').map(Number);
    return [Number.isFinite(p[0]) ? p[0] : defaultX, Number.isFinite(p[1]) ? p[1] : defaultY];
  };
  if (timeMs <= pts[0].t) return sample(pts[0].v);
  if (timeMs >= pts[pts.length - 1].t) return sample(pts[pts.length - 1].v);

  for (let i = 0; i < pts.length - 1; i++) {
    if (timeMs >= pts[i].t && timeMs <= pts[i + 1].t) {
      const a = sample(pts[i].v);
      const b = sample(pts[i + 1].v);
      const r = (timeMs - pts[i].t) / Math.max(1, pts[i + 1].t - pts[i].t);
      return [a[0] + (b[0] - a[0]) * r, a[1] + (b[1] - a[1]) * r];
    }
  }
  return [Number(defaultX), Number(defaultY)];
}

function drawXmlFrame(state, timeSec) {
  const canvas = state.canvas;
  if (!canvas) return;
  const ctx = canvas.getContext('2d');
  const scene = state.scene;
  const W = canvas.width;
  const H = canvas.height;
  const sx = W / scene.width;
  const sy = H / scene.height;
  const timeMs = timeSec * 1000;

  ctx.save();
  ctx.fillStyle = scene.bgcolor || '#000000';
  ctx.fillRect(0, 0, W, H);
  ctx.restore();

  for (const m of state.mediaSlots) {
    const img = state.images[m.index];
    if (!img) continue;

    const layer = m.layer || {};
    const tr = layer.transform || {
      x: scene.width / 2,
      y: scene.height / 2,
      scaleX: 100,
      scaleY: 100,
      rotation: 0,
      opacity: 100,
      keyframes: {},
    };

    const startMs = layer.startTimeMs ?? 0;
    const endMs = layer.endTimeMs || scene.totalTimeMs || 5000;
    if (timeMs < startMs || timeMs > endMs) continue;

    const kfs = tr.keyframes || {};
    const [locX, locY] = evalPairKeyframes(kfs.location, tr.x ?? scene.width / 2, tr.y ?? scene.height / 2, timeMs);
    const scaleX = evalKeyframes(kfs.scale, tr.scaleX ?? 100, timeMs) / 100;
    const scaleY = evalKeyframes(kfs.scale, tr.scaleY ?? 100, timeMs) / 100;
    const rotation = evalKeyframes(kfs.rotation, tr.rotation ?? 0, timeMs);
    const opacity = Math.max(0, Math.min(1, evalKeyframes(kfs.opacity, tr.opacity ?? 100, timeMs) / 100));

    const fitScale = Math.min(scene.width / img.naturalWidth, scene.height / img.naturalHeight);
    const drawW = img.naturalWidth * fitScale * scaleX * sx;
    const drawH = img.naturalHeight * fitScale * scaleY * sy;

    ctx.save();
    ctx.translate(locX * sx, locY * sy);
    ctx.rotate((rotation * Math.PI) / 180);
    ctx.globalAlpha = opacity;
    ctx.drawImage(img, -drawW / 2, -drawH / 2, drawW, drawH);
    ctx.restore();
  }
}

// ─── Eksekusi Export XML -> MP4 ───────────────────────────────────
async function runXmlExport(state) {
  const logBox = $('#xml-export-log');
  const prog = $('#xml-export-progress');
  const fill = $('#xml-export-fill');
  const detail = $('#xml-export-detail');
  const out = $('#xml-export-result');
  const btn = $('#xml-export-go');

  logBox.innerHTML = '';
  out.innerHTML = '';
  prog.classList.add('visible');
  fill.style.width = '5%';
  detail.textContent = 'Menyiapkan data…';

  const photoEntries = Object.entries(state.photos).filter(([, file]) => file);
  if (!photoEntries.length) {
    prog.classList.remove('visible');
    return toast('Unggah minimal 1 foto pada slot terlebih dahulu', 'error');
  }

  // Fallback rawXml: coba dari data.rawXml, data.xml, atau field parsed
  let rawXml = state.data.rawXml || state.data.xml || '';
  if (!rawXml && state.data.parsed?.rawXml) rawXml = state.data.parsed.rawXml;
  if (!rawXml || !String(rawXml).trim()) {
    prog.classList.remove('visible');
    return toast('Konten XML tidak tersedia. Upload ulang file XML atau fetch ulang URL.', 'error', 5000);
  }
  state.data.rawXml = rawXml;

  btn.disabled = true;

  try {
    const fd = new FormData();
    fd.append('xml', rawXml);
    fd.append('sourceName', state.data.sourceName || 'editor.xml');
    fd.append('res', $('#xml-export-res').value);
    fd.append('fps', $('#xml-export-fps').value);
    fd.append('timeout', $('#xml-export-timeout').value);

    const indices = [];
    for (const [idxStr, file] of photoEntries) {
      const idx = Number(idxStr);
      indices.push(idx);
      fd.append(`photo_${idx}`, file, file.name);
    }
    fd.append('photoIndices', JSON.stringify(indices));

    if (state.audioFile) {
      const vol = Math.max(0, Math.min(2, Number($('#xml-audio-volume')?.value) || 1));
      const muted = $('#xml-audio-mute')?.checked;
      fd.append('audio', state.audioFile, state.audioFile.name);
      fd.append('audioVolume', String(muted ? 0 : vol));
    }

    fill.style.width = '15%';
    detail.textContent = 'Mengunggah & merender di server…';
    appendLog(logBox, `Mengirim ${photoEntries.length} foto + XML ke server…`);

    const res = await fetch('/api/amxml/export', { method: 'POST', body: fd });

    if (!res.ok) {
      let msg = `HTTP ${res.status}`;
      let hint = null;
      try {
        const ct = (res.headers.get('content-type') || '').toLowerCase();
        if (ct.includes('application/json')) {
          const j = await res.json();
          msg = j.error || j.message || msg;
          hint = j.hint || null;
        } else {
          const t = await res.text();
          if (t) msg = t.slice(0, 400);
        }
      } catch {}
      const e = new Error(msg);
      e.hint = hint;
      throw e;
    }

    const reader = res.body.getReader();
    const decoder = new TextDecoder();
    let buf = '';
    let progressPct = 20;

    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      buf += decoder.decode(value, { stream: true });
      const lines = buf.split('\n');
      buf = lines.pop() || '';

      for (const line of lines) {
        if (!line.trim()) continue;
        let ev;
        try { ev = JSON.parse(line); } catch { continue; }

        if (ev.type === 'log') {
          appendLog(logBox, ev.msg);
          progressPct = Math.min(88, progressPct + 8);
          fill.style.width = `${progressPct}%`;
          detail.textContent = ev.msg;
        } else if (ev.type === 'error') {
          throw new Error(ev.error);
        } else if (ev.type === 'done') {
          fill.style.width = '100%';
          detail.textContent = 'Selesai!';
          appendLog(logBox, `Selesai: ${ev.result.fileName} (${formatBytes(ev.result.bytes)})`);
          renderVideoResult(out, ev.video, ev.result.fileName, ev.result);
          toast('Video MP4 berhasil dibuat', 'success');
        }
      }
    }
  } catch (err) {
    appendLog(logBox, `ERROR: ${err.message}`);
    out.innerHTML = `<div class="result-error">${esc(err.message)}</div>` +
      (err.hint ? `<div class="info-box" style="margin-top:10px"><div style="font-size:12px;color:var(--text-2);line-height:1.6">${esc(err.hint)}</div></div>` : '');
    toast(err.message, 'error', 4000);
  } finally {
    btn.disabled = false;
  }
}

// ─── Diagnostic ───────────────────────────────────────────────────
async function runDiagnose() {
  const box = $('#diag-result');
  box.innerHTML = '<div class="empty"><span class="spinner"></span>Menjalankan pengecekan…</div>';

  try {
    const data = await api('/api/diagnose');
    box.innerHTML = (data.checks || []).map((c) => `
      <div class="diag-item ${c.ok ? 'ok' : 'fail'}">
        <span class="diag-icon">${c.ok ? '✓' : '✕'}</span>
        <span class="diag-name">${esc(c.name)}</span>
        <span class="diag-detail">${esc(c.status ? `HTTP ${c.status}` : c.error || c.note || '')}</span>
      </div>
    `).join('');
  } catch (err) {
    box.innerHTML = `<div class="result-error">${esc(err.message)}</div>`;
  }
}

$('#diag-btn')?.addEventListener('click', runDiagnose);

// ─── Inisialisasi awal ────────────────────────────────────────────
document.addEventListener('DOMContentLoaded', () => {
  runSearch(true).catch(() => {});
});
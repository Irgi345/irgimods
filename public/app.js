async function fetchAmXmlUrl() {
  const url = $('#amxml-url').value.trim();
  if (!url) return toast('URL wajib diisi', 'error');

  const out = $('#amxml-result');
  out.innerHTML = '<div class="empty"><span class="spinner"></span>Mengambil XML dari URL…</div>';

  try {
    const data = await api('/api/amxml/fetch', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ url }),
    });
    renderAmXmlResult(data);
    toast(`XML berhasil diparse (${data.media?.length || 0} media, ${data.layerStats?.total || 0} layer)`, 'success', 2500);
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

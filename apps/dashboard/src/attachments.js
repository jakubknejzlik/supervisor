// One controller per detail dialog. Epochs cover task lifetime AND list resets.
export function attachmentSection({ t, el, status, publicBase = '/' }) {
  let taskId = null, openSeq = 0, listGen = 0, nextCursor = null, loading = false;
  let root = null, rows = new Map(), notice = null;
  const requests = new Set();
  const tag = () => ({ taskId, openSeq, listGen });
  const current = x => x.taskId === taskId && x.openSeq === openSeq && x.listGen === listGen;
  const url = id => publicBase + 'api/tasks/' + encodeURIComponent(taskId) + '/files' + (id ? '/' + encodeURIComponent(id) : '');
  function resetPreviewContent(row) {
    row.preview.replaceChildren();
    for (const name of row.preview.getAttributeNames()) if (name.startsWith('data-attachment-')) row.preview.removeAttribute(name);
  }
  function clearPreview(row) {
    row.token = {}; row.controller?.abort(); row.controller = null;
    if (row.image) { row.image.removeAttribute('src'); row.image.remove(); row.image = null; }
    resetPreviewContent(row); row.open = false;
  }
  function abort() { for (const c of requests) c.abort(); requests.clear(); }
  /** @returns {Promise<any>} */
  async function request(path, json = false) {
    const controller = new AbortController(); requests.add(controller);
    try {
      const response = await fetch(path, { signal: controller.signal, cache: 'no-store', credentials: 'same-origin', redirect: 'error' });
      return json ? { response, result: response.ok ? await response.json() : null } : response;
    }
    finally { requests.delete(controller); }
  }
  function label(node, key) { node.dataset.attachmentI18n = key; node.textContent = t(key); }
  function unavailable(row, key) {
    clearPreview(row); row.open = true;
    const message = el('p'); label(message, key); row.preview.append(message); label(row.toggle, 'hidePreview');
    if (key === 'noLongerAvailable') notice = key;
  }
  function renderEmail(row, value) {
    resetPreviewContent(row);
    const dl = el('dl');
    for (const key of ['from','to','cc','date','subject']) {
      const dt = el('dt'); label(dt, 'email' + key[0].toUpperCase() + key.slice(1));
      dl.append(dt, el('dd', value.headers[key] || ''));
    }
    const pre = el('pre', value.body.text);
    row.preview.append(dl, pre);
    if (value.truncated) { const p = el('p'); label(p, 'truncated'); row.preview.append(p); }
    const list = el('ul');
    for (const a of value.attachments) list.append(el('li', a.name));
    row.preview.append(list);
  }
  async function toggle(row) {
    if (row.open) { clearPreview(row); label(row.toggle, 'preview'); return; }
    row.open = true; label(row.toggle, 'hidePreview');
    const epoch = tag(), token = row.token = {};
    const valid = () => current(epoch) && rows.get(row.file.fileId) === row && row.token === token && row.open;
    const path = url(row.file.fileId) + '/preview';
    if (row.file.preview === 'image') {
      const img = el('img'); row.image = img; img.alt = row.file.name;
      img.onload = () => { if (valid()) { resetPreviewContent(row); row.preview.append(img); } else { img.removeAttribute('src'); img.remove(); } };
      img.onerror = async () => {
        if (!valid()) return;
        try { const response = await request(path); if (valid()) unavailable(row, response.status === 404 ? 'noLongerAvailable' : 'previewUnavailable'); }
        catch { if (valid()) unavailable(row, 'previewUnavailable'); }
      };
      img.src = path;
      return;
    }
    const controller = new AbortController(); row.controller = controller; requests.add(controller);
    try {
      const response = await fetch(path, { signal: controller.signal, credentials: 'same-origin', redirect: 'error', cache: 'no-store' });
      if (!response.ok) { if (valid()) unavailable(row, response.status === 404 ? 'noLongerAvailable' : 'previewUnavailable'); return; }
      const value = await response.json();
      if (valid()) renderEmail(row, value);
    } catch { if (valid()) unavailable(row, 'previewUnavailable'); }
    finally { requests.delete(controller); }
  }
  function makeRow(file) {
    const node = el('li', undefined, 'attachment-row'); node.dataset.fileId = file.fileId;
    const name = el('span', file.name, 'attachment-name'); name.title = file.name;
    const info = el('span', `${file.size.toLocaleString()} B · ${file.mediaType}`, 'attachment-info');
    const actions = el('div', undefined, 'attachment-actions');
    const download = el('a'); label(download, 'download'); download.href = url(file.fileId) + '/download'; download.download = file.name;
    actions.append(download);
    const preview = el('div', undefined, 'attachment-preview');
    const row = { file, node, preview, toggle: null, image: null, controller: null, token: {}, open: false };
    if (file.preview) {
      row.toggle = el('button'); row.toggle.type = 'button'; label(row.toggle, 'preview');
      row.toggle.addEventListener('click', () => toggle(row)); actions.append(row.toggle);
    } else { const p = el('span'); label(p, 'previewUnavailable'); preview.append(p); }
    node.append(name, info, actions, preview);
    return row;
  }
  function draw() {
    if (!root) return;
    const focused = root.contains(document.activeElement) ? document.activeElement : null;
    const list = root.querySelector('ul');
    list.replaceChildren(...[...rows.values()].map(r => r.node));
    const message = root.querySelector('.attachment-status');
    message.textContent = notice ? t(notice) : rows.size ? '' : loading ? '' : t('noAttachments');
    const more = root.querySelector('.attachment-more'); more.hidden = nextCursor === null; more.disabled = loading;
    if (focused instanceof HTMLElement && focused.isConnected) focused.focus({ preventScroll: true });
    else if (focused) root.focus({ preventScroll: true });
  }
  async function load(reset = false) {
    if (!taskId || (!reset && (loading || nextCursor === null))) return;
    if (reset) {
      listGen++; abort(); nextCursor = null;
      for (const row of rows.values()) if (row.open && !row.preview.childNodes.length) { row.wasOpen = true; clearPreview(row); label(row.toggle, 'preview'); }
    }
    const epoch = tag(), cursor = nextCursor;
    loading = true; draw();
    try {
      const { response, result } = await request(url() + (reset ? '' : '?cursor=' + encodeURIComponent(cursor)), true);
      if (!response.ok) throw new Error('list unavailable');
      if (!current(epoch)) return;
      if (reset) {
        const ids = new Set(result.files.map(f => f.fileId));
        for (const [id, row] of rows) if (!ids.has(id)) {
          if (row.open || row.wasOpen) { notice = 'noLongerAvailable'; status(t(notice)); }
          if (row.node.contains(document.activeElement)) root.focus({ preventScroll: true });
          clearPreview(row); rows.delete(id);
        }
      }
      for (const file of result.files) if (!rows.has(file.fileId)) rows.set(file.fileId, makeRow(file));
      for (const row of rows.values()) row.wasOpen = false;
      nextCursor = result.nextCursor;
    } catch (error) { if (current(epoch) && error.name !== 'AbortError') notice = 'previewUnavailable'; }
    finally { if (current(epoch)) { loading = false; draw(); } }
  }
  return {
    open(id) {
      this.close(); taskId = id; openSeq++;
      root = el('section', undefined, 'attachments'); root.tabIndex = -1; root.setAttribute('aria-label', t('attachments'));
      const heading = el('h3'); label(heading, 'attachments');
      const more = el('button', undefined, 'attachment-more'); more.type = 'button'; label(more, 'loadMore'); more.hidden = true;
      more.addEventListener('click', () => load());
      const message = el('p', undefined, 'attachment-status'); message.setAttribute('aria-live','polite');
      root.append(heading, message, el('ul', undefined, 'attachment-list'), more);
      void load(true);
    },
    close() {
      openSeq++; abort(); for (const row of rows.values()) clearPreview(row);
      rows = new Map(); root?.remove(); root = null; taskId = null; notice = null; nextCursor = null; loading = false;
    },
    mount(parent, id) { if (taskId !== id) this.open(id); parent.append(root); this.localize(); },
    changed(event) { if (taskId && event.type === 'changed' && Array.isArray(event.ids) && (!event.ids.length || event.ids.includes(taskId))) void load(true); },
    localize() {
      if (!root) return;
      root.setAttribute('aria-label', t('attachments'));
      root.querySelectorAll('[data-attachment-i18n]').forEach(node => { node.textContent = t(node.dataset.attachmentI18n); });
      draw();
    },
  };
}

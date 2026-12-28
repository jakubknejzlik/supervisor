import { parseTag, TAG_MAX_LENGTH, TAGS_MAX_COUNT } from '@supervisor/core/tags';
// The tag field of the open task detail: free text with suggestions of existing
// tags. One form per opened task; snapshot refreshes mount the same nodes again,
// so a draft and its open suggestions survive live updates.
// `suggest(id, text)` lists labels, `save(id, change)` resolves to a message key.
export function tagEditor({ t, el, suggest, save }) {
  let current = null;
  function create(id) {
    const form = el('form', undefined, 'tag-form'), field = el('label', undefined, 'tag-field'), caption = el('span');
    const input = el('input'); input.id = 'tag-input'; input.type = 'text'; input.autocomplete = 'off'; input.spellcheck = false;
    input.setAttribute('role', 'combobox'); input.setAttribute('aria-autocomplete', 'list');
    input.setAttribute('aria-controls', 'tag-options'); input.setAttribute('aria-expanded', 'false');
    const list = el('ul', undefined, 'tag-options'); list.id = 'tag-options'; list.hidden = true; list.setAttribute('role', 'listbox');
    const submit = el('button', undefined, 'source-button'); submit.type = 'submit';
    // Not role=status: the detail already has one status region for links.
    const status = el('p', undefined, 'tag-status'); status.setAttribute('aria-live', 'polite');
    field.append(caption, input); form.append(field, submit, list, status);
    let labels = [], active = -1, message = null, saving = false;
    function select(index) {
      active = index;
      [...list.children].forEach((node, position) => node.setAttribute('aria-selected', String(position === index)));
      if (index < 0) input.removeAttribute('aria-activedescendant');
      else { input.setAttribute('aria-activedescendant', list.children[index].id); list.children[index].scrollIntoView({ block: 'nearest' }); }
    }
    function close() { list.hidden = true; input.setAttribute('aria-expanded', 'false'); select(-1); }
    function show() {
      const selected = labels[active];
      labels = suggest(id, input.value);
      list.replaceChildren(...labels.map((label, index) => {
        const option = el('li', label, 'tag-option-item'); option.id = 'tag-option-' + index; option.setAttribute('role', 'option');
        // Keep focus in the field while the pointer picks an option.
        option.addEventListener('pointerdown', event => event.preventDefault());
        option.addEventListener('mousedown', event => event.preventDefault());
        option.addEventListener('click', () => change({ add: label }));
        return option;
      }));
      list.hidden = labels.length === 0; input.setAttribute('aria-expanded', String(!list.hidden));
      select(labels.indexOf(selected));
    }
    function report(key) {
      message = key;
      const text = key ? t(key, { max: key === 'tagLimit' ? TAGS_MAX_COUNT : TAG_MAX_LENGTH }) : '';
      // Unchanged on a refresh, so it is not announced again.
      if (status.textContent !== text) status.textContent = text;
    }
    async function change(update) {
      if (saving) return;
      close();
      const sent = input.value;
      if (update.add !== undefined && parseTag(update.add) === null) { report('tagInvalid'); return; }
      saving = true; submit.setAttribute('aria-disabled', 'true'); report(null);
      const result = await save(id, update);
      saving = false; submit.removeAttribute('aria-disabled');
      // The detail was closed or shows another task: the result belongs to neither.
      if (current?.form !== form) return;
      report(result);
      // Text typed while saving, and the draft of a failed save, are kept.
      if (result === 'tagsSaved' && update.add !== undefined && input.value === sent) input.value = '';
      return result;
    }
    input.addEventListener('input', () => { report(null); if (input.value.trim()) show(); else close(); });
    input.addEventListener('keydown', event => {
      if (event.isComposing) return;
      if (event.key === 'ArrowDown' || event.key === 'ArrowUp') {
        event.preventDefault();
        if (list.hidden) show();
        const step = event.key === 'ArrowDown' ? 1 : -1;
        if (labels.length) select(active < 0 && step < 0 ? labels.length - 1 : (active + step + labels.length) % labels.length);
      } else if (event.key === 'Enter' && !list.hidden && active >= 0) {
        event.preventDefault(); change({ add: labels[active] });
      } else if (event.key === 'Escape' && !list.hidden) {
        // Closes only the suggestions, not the task detail.
        event.preventDefault(); event.stopPropagation(); close();
      }
    });
    // A refresh moves the form and returns focus in the same task; only a real leave closes the list.
    form.addEventListener('focusout', () => setTimeout(() => { if (!form.contains(document.activeElement)) close(); }));
    form.addEventListener('submit', event => { event.preventDefault(); change({ add: input.value }); });
    function refresh() {
      caption.textContent = t('addTagLabel'); input.placeholder = t('addTagPlaceholder'); submit.textContent = t('addTag');
      list.setAttribute('aria-label', t('tagSuggestions')); report(message);
      if (!list.hidden) show();
    }
    return { id, form, change, refresh };
  }
  return {
    mount(parent, id) {
      if (current?.id !== id) current = create(id);
      parent.append(current.form); current.refresh();
    },
    remove(key) { return current?.change({ remove: key }); },
    close() { current = null; },
  };
}

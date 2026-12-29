// 统一的自定义下拉选择控件（替代原生 <select>，保持与页面 UI 一致）。
// 用法：const el = createCustomSelect({ id, options:[{value,label}], value, placeholder, ariaLabel, onChange });
(function () {
  'use strict';

  let openSelect = null;

  document.addEventListener('click', (e) => {
    if (openSelect && !openSelect.contains(e.target)) openSelect.close();
  });
  document.addEventListener('keydown', (e) => {
    if (e.key === 'Escape' && openSelect) {
      const current = openSelect;
      current.close();
      const btn = current.querySelector('.cselect-btn');
      if (btn) btn.focus();
    }
  });

  function createCustomSelect(config) {
    const {
      options = [],
      value = '',
      placeholder = '请选择',
      ariaLabel = '',
      id = '',
      className = '',
      onChange = null,
      onClose = null,
    } = config || {};

    const root = document.createElement('div');
    root.className = 'cselect' + (className ? ' ' + className : '');
    if (id) root.id = id + 'Control';

    const btn = document.createElement('button');
    btn.type = 'button';
    btn.className = 'cselect-btn';
    btn.setAttribute('aria-haspopup', 'listbox');
    btn.setAttribute('aria-expanded', 'false');
    if (ariaLabel) btn.setAttribute('aria-label', ariaLabel);

    const label = document.createElement('span');
    label.className = 'cselect-label';
    const arrow = document.createElement('span');
    arrow.className = 'cselect-arrow';
    arrow.setAttribute('aria-hidden', 'true');
    btn.append(label, arrow);

    const menu = document.createElement('div');
    menu.className = 'cselect-menu';
    menu.setAttribute('role', 'listbox');
    menu.hidden = true;

    const input = document.createElement('input');
    input.type = 'hidden';
    if (id) input.id = id;

    root.append(btn, menu, input);

    let currentOptions = Array.isArray(options) ? options.slice() : [];
    let currentValue = String(value == null ? '' : value);
    let isOpen = false;

    function setLabel() {
      const selected = currentOptions.find((o) => String(o.value) === currentValue);
      if (selected) {
        label.textContent = selected.label;
        label.classList.remove('placeholder');
      } else {
        label.textContent = placeholder;
        label.classList.add('placeholder');
      }
    }

    function render() {
      menu.innerHTML = '';
      for (const o of currentOptions) {
        const item = document.createElement('button');
        item.type = 'button';
        item.className = 'cselect-option' + (String(o.value) === currentValue ? ' selected' : '');
        item.setAttribute('role', 'option');
        item.dataset.value = String(o.value);
        if (String(o.value) === currentValue) item.setAttribute('aria-selected', 'true');
        item.textContent = o.label;
        item.addEventListener('click', (e) => {
          e.stopPropagation();
          choose(o);
        });
        menu.appendChild(item);
      }
    }

    function choose(o) {
      currentValue = String(o.value);
      input.value = currentValue;
      setLabel();
      render();
      close(true);
      input.dispatchEvent(new Event('change', { bubbles: true }));
      if (typeof onChange === 'function') onChange(currentValue, o);
    }

    function open() {
      if (openSelect && openSelect !== root) openSelect.close();
      if (!currentOptions.length) return;
      isOpen = true;
      menu.hidden = false;
      root.classList.add('open');
      btn.setAttribute('aria-expanded', 'true');
      const rect = btn.getBoundingClientRect();
      const menuRect = menu.getBoundingClientRect();
      const dropUp = rect.bottom + menuRect.height + 12 > window.innerHeight && rect.top - menuRect.height - 12 >= 0;
      root.classList.toggle('drop-up', dropUp);
      openSelect = root;
    }

    function close(silent) {
      if (!isOpen) return;
      isOpen = false;
      menu.hidden = true;
      root.classList.remove('open');
      btn.setAttribute('aria-expanded', 'false');
      if (openSelect === root) openSelect = null;
      if (!silent && typeof onClose === 'function') onClose();
    }

    btn.addEventListener('click', (e) => {
      e.stopPropagation();
      if (isOpen) close(); else open();
    });

    root.addEventListener('keydown', (e) => {
      if (e.key === 'Escape') {
        e.stopPropagation();
        close();
        btn.focus();
      }
    });

    root.open = open;
    root.close = close;
    root.input = input;
    root.getValue = () => input.value;
    root.setValue = (nextValue) => {
      currentValue = String(nextValue == null ? '' : nextValue);
      input.value = currentValue;
      render();
      setLabel();
    };
    root.setOptions = (nextOptions, nextValue) => {
      currentOptions = Array.isArray(nextOptions) ? nextOptions.slice() : [];
      if (typeof nextValue !== 'undefined') {
        currentValue = String(nextValue == null ? '' : nextValue);
        input.value = currentValue;
      }
      render();
      setLabel();
    };

    input.value = currentValue;
    render();
    setLabel();
    return root;
  }

  window.createCustomSelect = createCustomSelect;
  window.closeCustomSelects = () => {
    if (openSelect) openSelect.close();
  };
})();

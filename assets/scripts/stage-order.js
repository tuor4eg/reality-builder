const table = document.querySelector('[data-stage-order]');

if (table) {
  const body = table.tBodies[0];
  const status = document.getElementById('stage-order-status');
  const handles = [...table.querySelectorAll('[data-stage-handle]')];
  let confirmedOrder = rowIds();
  let saving = false;
  let drag;

  function rows() {
    return [...body.querySelectorAll('[data-stage-id]')];
  }

  function rowIds() {
    return rows().map((row) => Number(row.dataset.stageId));
  }

  function restore(order) {
    const byId = new Map(rows().map((row) => [Number(row.dataset.stageId), row]));
    for (const id of order) body.append(byId.get(id));
  }

  async function saveOrder() {
    const ids = rowIds();
    if (ids.every((id, index) => id === confirmedOrder[index])) return;
    const focused = document.activeElement;
    let failureMessage;
    saving = true;
    handles.forEach((handle) => { handle.disabled = true; });
    status.textContent = 'Сохраняем порядок…';
    try {
      const response = await fetch(table.dataset.orderUrl, {
        method: 'POST',
        credentials: 'same-origin',
        redirect: 'error',
        headers: { 'Content-Type': 'application/json', Accept: 'application/json' },
        body: JSON.stringify({ ids, previousIds: confirmedOrder, csrf: table.dataset.csrf }),
      });
      const result = await response.json();
      if (!response.ok) {
        failureMessage = result.error;
        throw new Error('Order update rejected');
      }
      confirmedOrder = result.ids;
      status.textContent = 'Порядок сохранён.';
    } catch {
      restore(confirmedOrder);
      status.textContent = failureMessage || 'Не удалось сохранить порядок. Обновите страницу и повторите попытку.';
    } finally {
      saving = false;
      handles.forEach((handle) => { handle.disabled = false; });
      if (handles.includes(focused) && document.activeElement === document.body) focused.focus();
    }
  }

  function finish(cancelled) {
    if (!drag) return;
    const current = drag;
    drag = undefined;
    delete current.row.dataset.dragging;
    if (table.hasPointerCapture(current.pointerId)) table.releasePointerCapture(current.pointerId);
    if (cancelled) restore(confirmedOrder);
    else void saveOrder();
  }

  table.addEventListener('pointerdown', (event) => {
    const handle = event.target.closest('[data-stage-handle]');
    if (!handle || saving || drag || event.button !== 0 || !event.isPrimary) return;
    event.preventDefault();
    handle.focus();
    drag = { row: handle.closest('[data-stage-id]'), pointerId: event.pointerId, startY: event.clientY, moved: false };
    table.setPointerCapture(event.pointerId);
  });

  table.addEventListener('pointermove', (event) => {
    if (!drag || drag.pointerId !== event.pointerId) return;
    if (!drag.moved && Math.abs(event.clientY - drag.startY) < 5) return;
    drag.moved = true;
    drag.row.dataset.dragging = '';
    const target = document.elementFromPoint(event.clientX, event.clientY)?.closest('[data-stage-id]');
    if (!target || target === drag.row || target.parentElement !== body) return;
    const bounds = target.getBoundingClientRect();
    const reference = event.clientY < bounds.top + bounds.height / 2 ? target : target.nextSibling;
    if (reference !== drag.row) body.insertBefore(drag.row, reference);
  });

  table.addEventListener('pointerup', (event) => {
    if (drag?.pointerId === event.pointerId) finish(false);
  });
  table.addEventListener('pointercancel', () => finish(true));
  table.addEventListener('lostpointercapture', () => finish(true));
  window.addEventListener('blur', () => finish(true));
  table.addEventListener('keydown', (event) => {
    if (event.key === 'Escape') {
      finish(true);
      return;
    }
    const handle = event.target.closest('[data-stage-handle]');
    if (!handle || saving || drag || !['ArrowUp', 'ArrowDown'].includes(event.key)) return;
    event.preventDefault();
    const row = handle.closest('[data-stage-id]');
    const target = event.key === 'ArrowUp' ? row.previousElementSibling : row.nextElementSibling;
    if (!target?.hasAttribute('data-stage-id')) return;
    if (event.key === 'ArrowUp') body.insertBefore(row, target);
    else body.insertBefore(target, row);
    handle.focus();
    void saveOrder();
  });
}

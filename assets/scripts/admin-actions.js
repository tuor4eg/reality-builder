const dialog = document.getElementById('admin-confirmation');
const dialogContent = dialog?.querySelector('[data-dialog-content]');
const tooltip = document.getElementById('admin-action-tooltip');
let returnFocus;
let confirmationRequest;
let approvedSubmitter;
let tooltipTarget;

function hideTooltip() {
  tooltipTarget?.removeAttribute('aria-describedby');
  tooltipTarget = undefined;
  if (tooltip) tooltip.hidden = true;
}
function showTooltip(target) {
  if (!tooltip || !target || target.disabled) return;
  hideTooltip();
  tooltipTarget = target;
  tooltip.textContent = target.dataset.tooltip;
  tooltip.hidden = false;
  target.setAttribute('aria-describedby', tooltip.id);
  const box = target.getBoundingClientRect();
  const bounds = tooltip.getBoundingClientRect();
  tooltip.style.left = Math.max(8, Math.min(innerWidth - bounds.width - 8, box.left + box.width / 2 - bounds.width / 2)) + 'px';
  tooltip.style.top = (box.top >= bounds.height + 12 ? box.top - bounds.height - 8 : box.bottom + 8) + 'px';
}

document.addEventListener('pointerover', (event) => {
  const target = event.target.closest('[data-tooltip]');
  if (target && target !== tooltipTarget) showTooltip(target);
});
document.addEventListener('pointerout', (event) => {
  if (tooltipTarget && !tooltipTarget.contains(event.relatedTarget) && document.activeElement !== tooltipTarget) hideTooltip();
});
document.addEventListener('focusin', (event) => {
  const target = event.target.closest('[data-tooltip]');
  if (target) showTooltip(target); else hideTooltip();
});
document.addEventListener('focusout', hideTooltip);
document.addEventListener('keydown', (event) => { if (event.key === 'Escape') hideTooltip(); });
window.addEventListener('scroll', hideTooltip, true);
window.addEventListener('resize', hideTooltip);

function openDialog(trigger) {
  confirmationRequest?.abort();
  hideTooltip();
  returnFocus = trigger;
  dialogContent.replaceChildren();
  if (!dialog.open) dialog.showModal();
  dialog.querySelector('[data-dialog-close]').focus();
}
function message(text) {
  const paragraph = document.createElement('p');
  paragraph.className = 'mt-4 whitespace-pre-wrap break-words';
  paragraph.textContent = text;
  return paragraph;
}

if (dialog && dialogContent) {
  dialog.addEventListener('close', () => {
    confirmationRequest?.abort();
    dialogContent.replaceChildren();
    if (returnFocus?.isConnected) returnFocus.focus();
  });
  dialog.addEventListener('click', (event) => {
    if (event.target.closest('[data-dialog-close]')) { event.preventDefault(); dialog.close(); }
  });
  document.addEventListener('click', async (event) => {
    const trigger = event.target.closest('[data-delete-url]');
    if (!trigger || event.button !== 0 || event.ctrlKey || event.metaKey || event.shiftKey || event.altKey) return;
    event.preventDefault();
    openDialog(trigger);
    dialogContent.append(message('Проверяем возможность удаления…'));
    const controller = new AbortController();
    confirmationRequest = controller;
    try {
      const response = await fetch(trigger.dataset.deleteUrl, {
        credentials: 'same-origin', cache: 'no-store', redirect: 'error', signal: controller.signal,
        headers: { Accept: 'text/html' },
      });
      if (!response.ok) throw new Error('Confirmation unavailable');
      const page = new DOMParser().parseFromString(await response.text(), 'text/html');
      const content = page.querySelector('[data-delete-content]');
      if (!content) throw new Error('Confirmation unavailable');
      if (dialog.open && !controller.signal.aborted) dialogContent.replaceChildren(document.importNode(content, true));
    } catch {
      if (dialog.open && !controller.signal.aborted) dialogContent.replaceChildren(message('Не удалось проверить событие. Обновите страницу и повторите попытку.'));
    }
  });
  document.addEventListener('submit', (event) => {
    const button = event.submitter;
    if (!button?.dataset.confirmMessage || approvedSubmitter === button) return;
    event.preventDefault();
    const form = event.target;
    openDialog(button);
    const confirm = document.createElement('button');
    confirm.type = 'button'; confirm.className = 'button admin-delete-confirm'; confirm.textContent = 'Удалить';
    const cancel = document.createElement('button');
    cancel.type = 'button'; cancel.className = 'button admin-dialog-cancel'; cancel.textContent = 'Отмена'; cancel.dataset.dialogClose = '';
    const actions = document.createElement('div'); actions.className = 'mt-6 flex flex-wrap gap-3'; actions.append(confirm, cancel);
    dialogContent.append(message(button.dataset.confirmMessage), actions);
    confirm.addEventListener('click', () => {
      if (!form.isConnected || !button.isConnected) { dialog.close(); return; }
      confirm.disabled = true;
      dialog.close();
      approvedSubmitter = button;
      try { form.requestSubmit(button); } finally { approvedSubmitter = undefined; }
    });
  });
}

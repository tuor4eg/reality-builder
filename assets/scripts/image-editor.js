for (const form of document.querySelectorAll('[data-image-form]')) {
  const fileInput = form.querySelector('[data-image-file]');
  const preview = form.querySelector('[data-image-preview]');
  const error = form.querySelector('[data-image-error]');
  let objectUrl;
  fileInput.addEventListener('change', () => {
    if (objectUrl) URL.revokeObjectURL(objectUrl);
    preview.hidden = !fileInput.files[0];
    if (fileInput.files[0]) { objectUrl = URL.createObjectURL(fileInput.files[0]); preview.src = objectUrl; }
  });
  async function save(remove) {
    error.hidden = true;
    const buttons = form.querySelectorAll('button');
    for (const button of buttons) button.disabled = true;
    try {
      let image = null;
      if (!remove) {
        const file = fileInput.files[0];
        if (!file || file.size > 10 * 1024 * 1024) throw new Error('Выберите изображение до 10 МиБ');
        const base64 = await new Promise((resolve, reject) => {
          const reader = new FileReader(); reader.onload = () => resolve(reader.result.split(',')[1]); reader.onerror = reject; reader.readAsDataURL(file);
        });
        image = { mimeType: file.type, base64 };
      }
      const response = await fetch(form.dataset.url, { method: 'POST', headers: { 'Content-Type': 'application/json', Accept: 'application/json' },
        body: JSON.stringify({ csrf: form.elements.csrf.value, expected: form.dataset.expected ? Number(form.dataset.expected) : null, image }) });
      if (!response.ok || response.redirected) {
        const details = await response.json().catch(() => null);
        throw new Error(details?.error || 'Не удалось сохранить изображение. Обновите страницу и повторите попытку.');
      }
      location.reload();
    } catch (reason) { error.textContent = reason.message || 'Ошибка загрузки'; error.hidden = false; }
    finally { for (const button of buttons) button.disabled = false; }
  }
  form.addEventListener('submit', (event) => { event.preventDefault(); void save(false); });
  form.querySelector('[data-image-remove]')?.addEventListener('click', () => { void save(true); });
}

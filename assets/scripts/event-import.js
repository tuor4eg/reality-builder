const upload = document.querySelector('[data-config-upload]');
if (upload) {
  const fileInput = upload.querySelector('[data-config-file]');
  const content = upload.querySelector('[data-config-content]');
  const error = upload.querySelector('[data-upload-error]');
  let loaded = false;
  let reading = false;
  fileInput.addEventListener('change', () => { loaded = false; content.value = ''; error.hidden = true; });
  upload.addEventListener('submit', async (event) => {
    if (loaded) return;
    event.preventDefault();
    if (reading) return;
    const file = fileInput.files[0];
    error.hidden = true;
    if (!file || file.size > 40 * 1024 * 1024) { error.textContent = 'Выберите JSON-файл не более 40 МиБ'; error.hidden = false; return; }
    reading = true;
    const submitter = event.submitter;
    submitter.disabled = true;
    try {
      const text = await file.text();
      if (fileInput.files[0] !== file) return;
      content.value = text;
      loaded = true;
      submitter.disabled = false;
      upload.requestSubmit(submitter);
    } catch { error.textContent = 'Не удалось прочитать файл. Выберите его заново.'; error.hidden = false; }
    finally { reading = false; submitter.disabled = false; }
  });
}

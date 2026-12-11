const modelPicker = document.querySelector('[data-llm-models]');

if (modelPicker) {
  const select = modelPicker.querySelector('[data-llm-model]');
  const refresh = modelPicker.querySelector('[data-load-models]');
  const status = modelPicker.querySelector('[data-models-status]');
  const csrf = modelPicker.closest('form').querySelector('[name="csrf"]').value;

  async function loadModels() {
    if (refresh.disabled) return;
    refresh.disabled = true;
    select.setAttribute('aria-busy', 'true');
    status.textContent = 'Загружаем модели…';
    let failureMessage;
    try {
      const response = await fetch(modelPicker.dataset.modelsUrl, {
        method: 'POST',
        credentials: 'same-origin',
        redirect: 'error',
        headers: { 'Content-Type': 'application/json', Accept: 'application/json' },
        body: JSON.stringify({ csrf }),
      });
      const result = await response.json();
      if (!response.ok) {
        failureMessage = result.error;
        throw new Error('Model list rejected');
      }
      if (!Array.isArray(result.models) || result.models.some((model) => typeof model !== 'string')) {
        throw new Error('Invalid model list');
      }
      const selected = select.value;
      const options = result.models.map((model) => new Option(model, model));
      if (!result.models.includes(selected)) {
        options.unshift(new Option(selected + ' (сохранённая, отсутствует в списке API)', selected));
      }
      select.replaceChildren(...options);
      select.value = selected;
      status.textContent = result.models.length
        ? 'Доступно моделей: ' + result.models.length + '.'
        : 'API вернул пустой список моделей.';
      if (result.usage) document.querySelector('[data-llm-usage]').textContent = String(result.usage.requests);
    } catch {
      status.textContent = failureMessage || 'Не удалось загрузить модели. Повторите попытку.';
    } finally {
      refresh.disabled = false;
      select.removeAttribute('aria-busy');
    }
  }

  refresh.addEventListener('click', loadModels);
  void loadModels();
}

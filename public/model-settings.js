const $ = (id) => document.getElementById(id);
const normalizeApiBackend = (value) => (value === 'anthropic_messages' ? 'anthropic_messages' : 'chat_completions');

export function bindModelSettings({getSettings,modelProvider,canEdit,api,action,toast,refreshComposer}) {
  let clearApiKey = false;
  let modelTestRevision = 0;
  let settingsDialogRevision = 0;
  let settingsEditRevision = 0;
  let settingsSaving = false;
  let requestedSupervision = null;
  let openedSupervision;
  let openedModelValues;
  let imageModelIdentity;

  function syncSupervision() {
    const enabled = getSettings().codexSupervisionEnabled === true;
    // HTTP 回执与状态流可能先后到达；开关以工作台快照为准。
    if (!canEdit() || enabled === requestedSupervision) requestedSupervision = null;
    const pending = settingsSaving || requestedSupervision !== null;
    const toggle = $('composer-supervision');
    toggle.setAttribute('aria-checked',String(enabled));
    toggle.disabled = !canEdit() || pending;
    $('save-settings').disabled = !canEdit() || pending;
    if ($('settings-dialog').open && $('setting-supervision').checked === openedSupervision) {
      $('setting-supervision').checked = enabled;
      openedSupervision = enabled;
    }
    return pending;
  }
  async function saveSettings(changes) {
    settingsSaving = true;
    requestedSupervision = changes.codexSupervisionEnabled ?? null;
    refreshComposer();
    try { await api('/api/settings',changes); }
    catch (error) { requestedSupervision = null; throw error; }
    finally { settingsSaving = false; refreshComposer(); }
  }
  $('composer-supervision').addEventListener('click',() => action(async () => {
    if (!canEdit() || syncSupervision()) return;
    await saveSettings({codexSupervisionEnabled:getSettings().codexSupervisionEnabled !== true});
  }));

  function modelIdentity(url, protocol, model) {
    let address = url.trim();
    try { address = new URL(address).href; } catch { /* 编辑中的地址可能尚未完整。 */ }
    return JSON.stringify([address.replace(/\/+$/, ''), normalizeApiBackend(protocol), model.trim()]);
  }

  function syncImageModel() {
    const current = modelIdentity($('setting-base-url').value, $('setting-api-backend').value, $('setting-model').value);
    if (imageModelIdentity === current) return;
    imageModelIdentity = current;
    const saved = modelProvider();
    const same = current === modelIdentity(saved.baseUrl || '', saved.apiBackend, saved.model || '');
    // 新模型或新地址需要重新确认；旧自动配置显示服务端已解析的能力。
    $('setting-image-input').checked = same && (saved.imageInputMode ? saved.imageInputMode === 'enabled' : saved.supportsImage === true);
  }

  function currentModelValues() {
    return JSON.stringify([
      $('setting-base-url').value, $('setting-model').value, $('setting-api-backend').value,
      $('setting-context-window').value, $('setting-image-input').checked, $('setting-api-key').value, clearApiKey,
    ]);
  }

  function openSettings() {
    if (!canEdit() || $('settings-dialog').open) return;
    settingsDialogRevision += 1;
    syncSupervision();
    $('setting-cwd').value = getSettings().cwd || '';
    $('setting-theme').value = getSettings().theme || 'system';
    $('setting-rea').checked = !!getSettings().reaEnabled;
    openedSupervision = getSettings().codexSupervisionEnabled === true;
    $('setting-supervision').checked = openedSupervision;
    const provider = modelProvider();
    $('setting-base-url').value = provider.baseUrl || '';
    $('setting-model').value = provider.model || '';
    $('setting-api-backend').value = normalizeApiBackend(provider.apiBackend);
    $('setting-context-window').value = provider.contextWindow || 32768;
    imageModelIdentity = undefined;
    syncImageModel();
    $('setting-api-key').value = '';
    clearApiKey = false;
    modelTestRevision += 1;
    $('test-model').disabled = false;
    $('available-models').replaceChildren();
    $('model-form-error').hidden = true;
    setModelTestStatus('仅检查服务及模型列表，不运行推理。');
    updateProviderFields();
    openedModelValues = currentModelValues();
    $('settings-dialog').showModal();
  }
  function setModelTestStatus(message, status = '') {
    $('model-test-status').textContent = message;
    $('model-test-status').dataset.status = status;
  }
  function canReuseStoredKey() {
    if (!getSettings().hasApiKey || normalizeApiBackend($('setting-api-backend').value) !== modelProvider().apiBackend) return false;
    try { return new URL($('setting-base-url').value.trim()).href.replace(/\/+$/, '') === modelProvider().baseUrl; }
    catch { return false; }
  }
  function updateProviderFields() {
    const apiBackend = normalizeApiBackend($('setting-api-backend').value);
    $('setting-api-backend').value = apiBackend;
    $('setting-api-backend').disabled = false;
    $('provider-hint').textContent = apiBackend === 'anthropic_messages'
      ? '填写 Anthropic Messages 服务根地址，例如 https://api.anthropic.com（一般不必强行加 /v1）。Ollama / LM Studio 请改用 Chat Completions 并手填本机地址。'
      : '填写 OpenAI Chat Completions 兼容服务的 API 根地址，通常以 /v1 结尾。本机 Ollama 示例：http://127.0.0.1:11434/v1；LM Studio：http://127.0.0.1:1234/v1。';
    $('api-backend-hint').textContent = apiBackend === 'anthropic_messages'
      ? 'Anthropic Messages：Base URL 一般为服务根地址；运行时走 /v1/messages。'
      : 'OpenAI Chat Completions：Base URL 通常以 /v1 结尾；运行时走 /chat/completions。';
    const reusable = canReuseStoredKey();
    const stored = reusable && !clearApiKey;
    $('clear-api-key').hidden = !stored;
    $('setting-api-key').placeholder = stored ? '已保存密钥，留空即可保留' : '按此服务要求填写密钥';
    const storage = getSettings().credentialStorage;
    const storageHint = storage === 'os-encrypted' ? '密钥由系统加密保存，不会回显。' : storage === 'localagent-config' ? '密钥保存在本机 LocalAgent 的私有数据目录中，不会回显。' : '当前运行环境仅在内存中保留密钥，重启后需重新填写。';
    $('api-key-hint').textContent = reusable && clearApiKey
      ? `保存后新会话使用的默认配置将清除密钥，已有会话保留创建时的配置。输入新密钥可替换。${storageHint}`
      : stored ? `已有密钥，留空保留。${storageHint}`
        : getSettings().hasApiKey ? `地址或协议已变更，请填写对应服务要求的密钥。${storageHint}` : storageHint;
  }
  function invalidateModelTest() {
    modelTestRevision += 1;
    $('test-model').disabled = false;
    $('model-form-error').hidden = true;
    setModelTestStatus('参数已修改，可测试连接后保存。');
  }
  function readModelFields({forTest = false} = {}) {
    const provider = {kind:'custom',preset:'custom',baseUrl:$('setting-base-url').value.trim(),model:$('setting-model').value.trim(),apiBackend:normalizeApiBackend($('setting-api-backend').value),contextWindow:Number($('setting-context-window').value || 32768)};
    provider.imageInputMode = $('setting-image-input').checked ? 'enabled' : 'disabled';
    if (!provider.baseUrl) throw new Error('请填写模型服务的接口地址。');
    let url; try { url = new URL(provider.baseUrl); } catch { throw new Error('接口地址应为完整的 HTTP 或 HTTPS URL。'); }
    if (!['http:','https:'].includes(url.protocol)) throw new Error('接口地址只支持 HTTP 或 HTTPS。');
    if (url.username || url.password) throw new Error('请将认证密钥填写在 API Key 中，不要放在接口地址里。');
    if (!provider.model && !forTest) throw new Error('请填写模型 ID。');
    if (!Number.isSafeInteger(provider.contextWindow) || provider.contextWindow < 1024 || provider.contextWindow > 4000000) throw new Error('上下文窗口应为 1024 到 4,000,000 之间的整数。');
    const result = {modelProvider:provider};
    const key = $('setting-api-key').value.trim();
    if (key) result.apiKey = key;
    else if (clearApiKey && canReuseStoredKey()) result.apiKey = null;
    return result;
  }
  function showModelError(error) {
    $('model-form-error').textContent = error.message || String(error);
    $('model-form-error').hidden = false;
  }
  async function testModelConnection() {
    let payload;
    try {
      payload = readModelFields({forTest:true});
    } catch (error) { showModelError(error); return; }
    const revision = ++modelTestRevision;
    $('test-model').disabled = true;
    $('model-form-error').hidden = true;
    setModelTestStatus('正在检查服务与模型列表…','pending');
    try {
      const result = await api('/api/models/test',payload);
      if (revision !== modelTestRevision) return;
      if (result.ok === false) throw new Error(result.message || '模型服务检查未通过。');
      const models = (result.models || []).filter((model) => typeof model?.id === 'string');
      $('available-models').replaceChildren(...models.map((model) => { const option = document.createElement('option'); option.value = model.id; return option; }));
      setModelTestStatus(result.message || `连接正常，发现 ${models.length} 个模型。`,'success');
    } catch (error) {
      if (revision !== modelTestRevision) return;
      setModelTestStatus('连接检查失败。','error');
      showModelError(error);
    } finally {
      if (revision === modelTestRevision) $('test-model').disabled = false;
    }
  }

  $('setting-api-backend').addEventListener('change',() => {
    invalidateModelTest();
    $('available-models').replaceChildren();
    updateProviderFields();
  });
  for (const id of ['setting-base-url','setting-model','setting-api-backend','setting-context-window','setting-image-input','setting-api-key']) $(id).addEventListener('input',() => {
    invalidateModelTest();
    if (!['setting-model','setting-context-window','setting-image-input'].includes(id)) $('available-models').replaceChildren();
    if (['setting-base-url','setting-api-backend','setting-model'].includes(id)) syncImageModel();
    if (id === 'setting-base-url') updateProviderFields();
  });
  $('clear-api-key').addEventListener('click',() => {
    clearApiKey = true;
    settingsEditRevision += 1;
    $('setting-api-key').value = '';
    invalidateModelTest();
    updateProviderFields();
  });
  $('test-model').addEventListener('click',testModelConnection);
  $('settings-browse').addEventListener('click',() => action(async () => {
    if (!window.desktop?.chooseDirectory) {
      $('setting-cwd').focus();
      toast('请在默认工作目录中输入文件夹的绝对路径。');
      return;
    }
    const dialogRevision = settingsDialogRevision;
    const path = await window.desktop.chooseDirectory();
    if (!path || settingsDialogRevision !== dialogRevision || !$('settings-dialog').open) return;
    $('setting-cwd').value = path;
    settingsEditRevision += 1;
  }));
  $('settings-dialog').addEventListener('close',() => {
    if ($('settings-dialog').open) return;
    settingsDialogRevision += 1;
    $('setting-api-key').value = '';
    clearApiKey = false;
    modelTestRevision += 1;
    $('test-model').disabled = false;
  });
  $('settings-form').addEventListener('input',() => { settingsEditRevision += 1; });
  $('settings-form').addEventListener('submit',async (event) => { event.preventDefault();
    if (!canEdit() || syncSupervision()) return;
    const dialogRevision = settingsDialogRevision;
    const formRevision = settingsEditRevision;
    $('model-form-error').hidden = true;
    try {
      const modelSettings = currentModelValues() === openedModelValues ? {} : readModelFields();
      const enabled = $('setting-supervision').checked;
      const supervision = enabled === openedSupervision ? {} : {codexSupervisionEnabled:enabled};
      await saveSettings({cwd:$('setting-cwd').value.trim(),theme:$('setting-theme').value,reaEnabled:$('setting-rea').checked,...supervision,...modelSettings});
      if ($('settings-dialog').open && dialogRevision === settingsDialogRevision && formRevision === settingsEditRevision) $('settings-dialog').close();
      toast('设置已保存');
    } catch (error) {
      if ($('settings-dialog').open && dialogRevision === settingsDialogRevision && formRevision === settingsEditRevision) showModelError(error);
      else toast(error.message || String(error));
    }
  });

  return {openSettings,syncSupervision};
}

import { bindSidebarLayout } from './workspace-navigation.js';
import { bindAppearance } from './appearance.js';
import { icon, hydrateIcons } from './studio-icons.js';
import { bindWorkspaceInspector } from './workspace-inspector.js';
import { bindReplyContent } from './reply-content.js';
import { bindModelSettings } from './model-settings.js';
import { renderToolCards, contentText } from './tool-cards.js';
import { bindChatSupervision } from './chat-supervision.js';
import { bindAttachmentDrafts } from './attachment-drafts.js';
import { bindWorkspaceSidebar, bindSessionDeletion, bindSessionRename, timeLabel } from './workspace-sidebar.js';

const $ = (id) => document.getElementById(id);
const esc = (value) => String(value ?? '').replace(/[&<>"']/g, (c) => ({'&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;',"'":'&#39;'}[c]));
const basename = (path) => String(path || '').replace(/\/$/, '').split('/').pop() || path || '未选择';
let state = {settings:{},projects:[],sessions:[],activeSessionId:null,engine:{status:'connecting'}};
let selectedId = null;
let stateStreamReady = false;
let selectionPending = false;
const pendingSends = new Set();
const pendingStops = new Set();
const pendingPermissions = new Map();
let detailsShown = false;
let detailTab = 'tools';
let toastTimer;
let connectionFailed = false;
const drafts = new Map();
let attachmentsController;
const appearance = bindAppearance();
const selectSupervisedSession = bindChatSupervision();
// Electron 壳（LocalAgentDesk.app）里窗口是无边框的，标题栏由页面自绘，
// 需要给系统红黄绿灯留出位置；普通浏览器里不留。
if (navigator.userAgent.includes('Electron')) document.documentElement.classList.add('is-electron');
if (window.desktop?.platform) document.documentElement.dataset.platform = window.desktop.platform;
const getDraftKey = () => state.activeSessionId || 'draft:' + (state.settings.cwd || '');
const currentSession = () => state.sessions?.find((session) => session.id === state.activeSessionId);
const isBusy = (session = currentSession()) => !!session && ['running','busy','starting','connecting','cancelling','pending','waiting_permission','awaiting-permission','waiting-permission'].includes(session.status);
const sessionCanStop = (session) => session?.canStop ?? ['running','busy','waiting_permission','awaiting-permission','waiting-permission'].includes(session?.status);
const engineUnavailable = () => ['unavailable','missing','stopped','connecting','starting'].includes(state.engine?.status);
const sessionUnavailable = (session) => session?.status === 'unavailable' || Boolean(session?.syncError);
const modelProvider = () => state.settings.modelProvider || {kind:'custom',preset:'custom',baseUrl:'',model:'',apiBackend:'chat_completions',contextWindow:32768};
const modelConfigured = () => Boolean(modelProvider().baseUrl?.trim() && modelProvider().model?.trim());
const viewModelProvider = () => currentSession()?.modelProvider || modelProvider();
const providerChanged = () => Boolean(currentSession() && currentSession().modelProviderId !== state.settings.modelProviderId);
function modelName(provider = viewModelProvider()) { return provider.model?.trim() || '配置模型'; }

function toast(message) {
  clearTimeout(toastTimer);
  $('toast').textContent = message;
  $('toast').hidden = false;
  toastTimer = setTimeout(() => { $('toast').hidden = true; }, 6500);
}
async function api(path, body) {
  const response = await fetch(path, body === undefined ? {cache:'no-store'} : {method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify(body)});
  let result;
  try { result = await response.json(); } catch { throw new Error(`请求失败：HTTP ${response.status}`); }
  if (!response.ok || result?.error) throw new Error(result?.error?.message || result?.error || `请求失败：HTTP ${response.status}`);
  return result;
}
async function action(operation) {
  try { return await operation(); } catch (error) { toast(error.message || String(error)); }
}

function engineStatus() {
  const status = !stateStreamReady ? (connectionFailed ? 'unavailable' : 'connecting') : modelConfigured() ? state.engine?.status || 'unavailable' : 'unconfigured';
  const names = {ready:'引擎就绪',connected:'已连接',idle:'按需连接',running:'正在执行',connecting:'连接中',starting:'正在启动',missing:'未安装引擎',unavailable:'引擎不可用',unconfigured:'待配置模型','auth-needed':'认证未就绪',error:'连接失败',stopped:'尚未启动'};
  return {status, label:names[status] || status};
}
function renderEngine() {
  const {status,label} = engineStatus();
  $('sidebar-engine-dot').className = `status-dot ${status}`;
  if ($('sidebar-engine-label').textContent !== label) $('sidebar-engine-label').textContent = label;
  $('settings-engine-dot').className = `status-dot ${status}`;
  $('settings-engine-status').textContent = `本地 Agent · ${label}`;
  $('settings-engine-version').textContent = state.engine.version || '';
  const syncError = currentSession()?.syncError;
  const message = !stateStreamReady
    ? (connectionFailed ? '连接已中断，正在重新连接…' : '正在同步本地会话…')
    : syncError || (status === 'unconfigured' ? '请在设置中填写模型服务的接口地址、协议与模型 ID。' : state.engine.message || 'Agent 直接连接已配置的模型服务，在本地执行任务。');
  $('settings-engine-message').textContent = message;
  const session = currentSession();
  const changed = stateStreamReady && session && !syncError && providerChanged();
  const needsSettings = stateStreamReady && !syncError && ['unconfigured','auth-needed'].includes(status);
  const attention = !stateStreamReady || syncError || ['missing','unavailable','error'].includes(status) || needsSettings || changed;
  $('engine-notice').hidden = !attention;
  if (attention) {
    const notice = changed && !needsSettings ? '默认模型配置已更新。此会话仍使用原配置。' : message;
    const button = syncError && stateStreamReady
      ? ' <button type="button" id="notice-retry-session">重试同步</button>'
      : changed && !needsSettings && modelConfigured() && !session.archived ? ` <button type="button" id="use-default-model" ${isBusy(session) ? 'disabled' : ''}>此会话改用默认模型（${esc(modelName(modelProvider()))}）</button>`
      : needsSettings ? ' <button type="button" id="notice-settings">打开设置</button>' : '';
    $('engine-notice').innerHTML = `${esc(notice)}${button}`;
    const targetModel = state.settings.modelProviderId;
    $('use-default-model')?.addEventListener('click',event => {
      event.currentTarget.disabled = true;
      void action(async () => {
        try {
          await api('/api/session/use-default-model',{sessionId:session.id,cwd:session.cwd,expectedProviderId:session.modelProviderId || '',providerId:targetModel});
        } finally { renderEngine(); }
      });
    });
    $('notice-settings')?.addEventListener('click', openSettings);
    $('notice-retry-session')?.addEventListener('click', () => action(() => selectSession(state.activeSessionId)));
  }
  $('model-picker-label').textContent = modelName();
  $('model-picker').title = viewModelProvider().model ? `${modelName()} · ${viewModelProvider().baseUrl || ''}` : '配置模型服务';
}
const sessionDeletion = bindSessionDeletion({
  getSessions: () => state.sessions,
  canRequest: (session) => stateStreamReady && !selectionPending && !pendingSends.has(session.id) && !pendingStops.has(session.id),
  async onDelete({id,cwd}) {
    await api('/api/session/delete',{sessionId:id,cwd});
    drafts.delete(id);
    attachmentsController?.discard(id);
  },
  refreshControls: () => { renderNavigation(); renderComposer(); },
  toast,
});
const {render:renderSidebar, showWorkspace, expandWorkspace} = bindWorkspaceSidebar({
  list: $('sessions'),
  searchInput: $('session-search'),
  getView: () => ({projects:state.projects || [], sessions:state.sessions || [], activeSessionId:state.activeSessionId, cwd:currentSession()?.cwd || state.settings.cwd}),
  esc, icon, basename, isBusy, syncNavigation:renderNavigation, openModels:openModelSettings,
  onCreate: (path) => action(() => newSession(path)),
  onSelect: (id) => action(() => selectSession(id)),
  canInspectWorkspace: () => stateStreamReady && !selectionPending,
  onFolderDiff: path => inspector.openFolder(path),
  onFolderReveal: path => inspector.revealFolder(path),
  onDelete: sessionDeletion.open,
  onRename: bindSessionRename({
    findSession: id => state.sessions.find(session => session.id === id),
    online: () => stateStreamReady, rename: body => api('/api/session/rename',body), toast,
  }),
  onArchive: (id) => action(async () => {
    const session = state.sessions.find(item => item.id === id);
    if (!session) return;
    await api('/api/session/archive',{sessionId:id,cwd:session.cwd,archived:!session.archived,expectedRevision:session.archiveRevision ?? 0});
    if (session.archived) expandWorkspace(session.cwd);
    toast(session.archived ? '会话已恢复' : '会话已归档');
  }),
});
function renderNavigation() {
  const disabled = !stateStreamReady || selectionPending;
  document.querySelectorAll('#new-chat, #nav-models, #nav-workspaces, #add-workspace, #choose-workspace, [data-new-session-path], [data-session-id]').forEach((button) => { button.disabled = disabled; });
  document.querySelectorAll('[data-rename-session-id],[data-archive-session-id]').forEach(button => {
    const session = state.sessions.find(item => item.id === (button.dataset.renameSessionId || button.dataset.archiveSessionId));
    button.disabled = disabled || !session || pendingSends.has(session.id) || sessionDeletion.isPending(session.id)
      || (button.hasAttribute('data-archive-session-id') ? !session.archived && !session.canDelete : sessionUnavailable(session));
  });
  $('settings-open').disabled = !stateStreamReady;
  $('nav-models').disabled = !stateStreamReady;
  $('model-picker').disabled = !stateStreamReady;
  sessionDeletion.refresh();
}

const replyContent = bindReplyContent({container:$('messages'), currentSession, api, toast, redraw:renderMessages});
function renderMessages() {
  const session = currentSession();
  const messages = session?.messages || [];
  const hasContent = messages.length > 0 || isBusy(session) ||
    (state.settings.codexSupervisionEnabled && session?.tools?.length > 0);
  const scroller = $('messages-scroll');
  const atEnd = scroller.scrollHeight - scroller.scrollTop - scroller.clientHeight < 130;
  $('welcome').hidden = hasContent;
  scroller.hidden = !hasContent;
  $('conversation-title').textContent = session?.title || '新会话';
  const hasActivity = hasContent || !!session?.tools?.length || !!session?.permissions?.length;
  $('conversation-activity').hidden = !hasActivity;
  if (!hasActivity && detailsShown) setDetails(false);
  document.title = session?.title ? `${session.title} — Local Agent Desk` : 'Local Agent Desk';
  const markdown = replyContent(session?.id);
  $('messages').innerHTML = messages.map((message) => {
    const role = ['user','assistant','error','system'].includes(message.role) ? message.role : 'system';
    const text = message.text || message.content || '';
    const body = role === 'assistant' ? markdown(message.id, typeof text === 'string' ? text : JSON.stringify(text,null,2)) : esc(typeof text === 'string' ? text : JSON.stringify(text,null,2));
    if (role === 'assistant') return `<article class="message assistant" data-message-id="${esc(message.id)}"><div class="msg-avatar" aria-hidden="true">✳</div><div class="msg-main"><div class="message-label">AGENT</div><div class="message-body">${body}</div></div></article>`;
    const attachments = role === 'user' && Array.isArray(message.attachments) ? message.attachments : [];
    const files = attachments.length ? '<ul class="reply-attachments" aria-label="消息附件">'+attachments.map(file=>'<li>'+esc(file.name)+'</li>').join('')+'</ul>' : '';
    return `<article class="message ${role}" data-message-id="${esc(message.id)}"><div class="message-body">${files}${body}</div></article>`;
  }).join('');
  const showingAction = state.settings.codexSupervisionEnabled && (session?.permissions?.length ||
    session?.tools?.some(tool => ['pending','in_progress'].includes(tool.status)));
  if (isBusy(session) && !showingAction && (!messages.length || messages.at(-1)?.role !== 'assistant' || !messages.at(-1)?.text)) $('messages').insertAdjacentHTML('beforeend','<div class="typing" aria-label="正在处理"><span></span><span></span><span></span></div>');
  if (atEnd || selectedId !== state.activeSessionId) requestAnimationFrame(() => { scroller.scrollTop = scroller.scrollHeight; });
  renderPermissions(session);
  renderComposer();
  const cwd = session?.cwd || state.settings.cwd;
  $('workspace-label').textContent = cwd ? basename(cwd) : '选择工作区';
  $('choose-workspace').title = cwd || '选择工作区';
  $('rea-label').hidden = !state.settings.reaEnabled;
}
function renderComposer() {
  const savingSettings = syncSupervision();
  const session = currentSession();
  const deleting = sessionDeletion.isPending(session?.id);
  $('prompt').readOnly = deleting || Boolean(session?.archived);
  const submitting = pendingSends.has(getDraftKey());
  const files = attachmentsController?.refresh();
  const stopping = pendingStops.has(session?.id) || session?.status === 'cancelling';
  const busy = isBusy(session);
  const canStop = sessionCanStop(session);
  $('send').hidden = canStop || stopping;
  $('send').disabled = !stateStreamReady || savingSettings || selectionPending || submitting || deleting || busy || sessionUnavailable(session)
    || session?.archived || files?.blocked || (modelConfigured() && engineUnavailable()) || (!files?.hasFiles && !$('prompt').value.trim());
  $('stop').hidden = !canStop && !stopping;
  $('stop').disabled = !stateStreamReady || engineUnavailable() || stopping;
  const status = composerStatus(session, {submitting,stopping,canStop,busy});
  if ($('run-status').textContent !== status) $('run-status').textContent = status;
}
function composerStatus(session, {submitting,stopping,canStop,busy}) {
  if (!stateStreamReady) return connectionFailed ? '连接已中断，正在重新连接…' : '正在同步本地会话…';
  if (engineUnavailable() && modelConfigured()) return '运行时暂不可用';
  if (stopping) return '正在停止任务…';
  if (submitting && !canStop) return '正在提交任务…';
  if (sessionUnavailable(session)) return '会话同步失败';
  if (session?.archived) return '会话已归档，可在侧栏恢复后继续';
  if (session?.status === 'connecting') return '正在同步会话…';
  if (session?.permissions?.length) return '等待你的处理';
  if (busy) return '任务执行中';
  if (session?.status === 'cancelled') return '任务已停止';
  if (session?.status === 'error') return '任务执行失败';
  if (session?.planning) return '只读规划中';
  return 'Agent 在本地执行';
}
function renderPermissions(session) {
  const permissions = session?.permissions || [];
  $('permissions').innerHTML = permissions.map((permission) => {
    const submission = pendingPermissions.get(permission.requestId);
    const disabled = !stateStreamReady || engineUnavailable() || sessionUnavailable(session) || submission ? ' disabled' : '';
    const identity = `data-permission-id="${esc(permission.requestId)}"`;
    const choices = (permission.options || []).map((option) => `<button type="button" ${identity} data-option-id="${esc(option.optionId)}" class="${String(option.kind || '').startsWith('reject') ? 'deny' : ''}"${disabled}>${esc(option.name || option.optionId)}</button>`).join('');
    const cancel = permission.toolCall?.kind === 'workspaceHookReview' ? '' : `<button type="button" ${identity} data-cancel-permission="true" class="deny"${disabled}>取消请求</button>`;
    const feedback = submission ? `<span role="status">${submission === 'accepted' ? '已提交，等待运行时确认…' : '正在提交…'}</span>` : '';
    return `<section class="permission-card"><div class="permission-title">${icon('shield',16)}<span>${esc(permission.toolCall?.title || 'Agent 请求你的授权')}</span></div><pre class="permission-description">${esc(contentText(permission.toolCall?.content || permission.toolCall?.rawInput || permission.toolCall?.kind || '请选择本次操作的授权方式。'))}</pre><div class="permission-actions">${choices}${cancel}${feedback}</div></section>`;
  }).join('');
  $('permissions').querySelectorAll('[data-permission-id]').forEach((element) => element.addEventListener('click', () => action(async () => {
    const requestId = element.dataset.permissionId;
    const active = currentSession();
    if (!stateStreamReady || engineUnavailable() || sessionUnavailable(active) || pendingPermissions.has(requestId) || !active?.permissions?.some((row) => row.requestId === requestId)) return;
    const optionId = element.dataset.cancelPermission ? null : element.dataset.optionId;
    // 在途标记绑定交互 ID，收到新的快照重画卡片后仍然禁用整张卡。
    pendingPermissions.set(requestId,'sending');
    renderPermissions(currentSession());
    try {
      await api('/api/permission',{requestId,optionId});
      if (hasPermission(state,requestId)) pendingPermissions.set(requestId,'accepted');
      else pendingPermissions.delete(requestId);
    } catch (error) {
      pendingPermissions.delete(requestId);
      throw error;
    } finally { renderPermissions(currentSession()); }
  })));
}
function renderDetails() {
  const session = currentSession();
  const tools = session?.tools || [];
  $('tool-count').textContent = String(tools.length);
  if (tools.length) renderToolCards($('tool-panel'), tools, false);
  else $('tool-panel').innerHTML = `<div class="empty-detail">${icon('terminal',25)}<p>工具活动会显示在这里</p><span>开始任务后可查看真实执行状态。</span></div>`;
  const liveTools = $('execution-tools');
  liveTools.hidden = !state.settings.codexSupervisionEnabled || !tools.length;
  if (liveTools.hidden) liveTools.replaceChildren();
  else renderToolCards(liveTools, tools, true);
  const cwd = session?.cwd || state.settings.cwd;
  $('workspace-panel').innerHTML = `<section class="workspace-card"><div class="workspace-name">${icon('folder',16)}<span>${esc(cwd ? basename(cwd) : '未选择工作区')}</span></div><code>${esc(cwd || '在输入框上方选择一个工程目录。')}</code></section><div class="workspace-meta"><div><span>执行引擎</span><span>本地 Agent</span></div><div><span>模型</span><span>${esc(modelName())}</span></div><div><span>REA 工具</span><span>${state.settings.reaEnabled ? '新会话启用' : '未启用'}</span></div>${session ? `<div><span>会话创建</span><span>${esc(timeLabel(session.createdAt))}</span></div><div><span>会话状态</span><span>${esc(session.status || 'idle')}</span></div>` : ''}</div>`;
}
function render() {
  if (selectedId !== getDraftKey()) {
    $('prompt').value = drafts.get(getDraftKey())?.text || '';
    resizePrompt();
  }
  if (stateStreamReady) appearance.accept(state.settings.theme);
  selectSupervisedSession(state.settings.codexSupervisionEnabled ? currentSession()?.id ?? null : null);
  renderEngine(); renderSidebar(); renderMessages(); renderDetails(); inspector.sync();
  selectedId = getDraftKey();
}
const hasPermission = (view, requestId) => view.sessions.some((session) => session.permissions?.some((permission) => permission.requestId === requestId));
function acceptState(next) {
  if (!next?.settings || !next.engine || !Array.isArray(next.sessions)) return;
  for (const [requestId, submission] of pendingPermissions) {
    if (submission === 'accepted' && !hasPermission(next,requestId)) pendingPermissions.delete(requestId);
  }
  state = next;
  stateStreamReady = true;
  connectionFailed = false;
  render();
}
const {setSidebar, refresh:syncSidebarControl, toggle:toggleSidebar, finishSwitch} = bindSidebarLayout({
  detailsShown: () => detailsShown, closeDetails: () => setDetails(false),
});
function setDetails(shown) {
  detailsShown = shown;
  $('details').hidden = !shown;
  $('app').classList.toggle('with-details',shown);
  $('toggle-details').setAttribute('aria-expanded',String(shown));
  syncSidebarControl();
}
async function navigate(operation) {
  if (!stateStreamReady || selectionPending) return;
  selectionPending = true;
  renderNavigation();
  renderComposer(); inspector.sync();
  try { return await operation(); }
  finally {
    selectionPending = false;
    renderNavigation();
    renderComposer(); inspector.sync();
  }
}
async function createSession(cwd) {
  const result = await api('/api/sessions',cwd ? {cwd} : {});
  const session = result.session || result;
  if (!session?.id) throw new Error('未能创建会话，请重试。');
  return session;
}
function selectSession(sessionId) {
  const closeOrigin = finishSwitch();
  return navigate(async () => {
    await api('/api/session/select',{sessionId});
    closeOrigin();
  });
}
function newSession(cwd = currentSession()?.cwd || state.settings.cwd) {
  const closeOrigin = finishSwitch();
  return navigate(async () => {
    if (currentSession() || state.settings.cwd !== cwd) await api('/api/session/draft',{cwd});
    showWorkspace(cwd);
    closeOrigin();
    $('prompt').focus();
  });
}
function selectWorkspace(path) {
  return navigate(async () => {
    await api('/api/workspace',{path});
    setSidebar(false);
    showWorkspace(path);
    toast('工作区已添加，可在侧栏打开或新建会话。');
    return true;
  });
}
async function chooseDirectory() {
  if (window.desktop?.chooseDirectory) {
    const path = await window.desktop.chooseDirectory();
    if (path) await selectWorkspace(path);
    return;
  }
  $('workspace-path').value = state.settings.cwd || '';
  $('workspace-dialog').showModal();
  $('workspace-path').focus();
}
function resizePrompt() {
  // 桌面端由 CSS 随文字换行调整高度，固定行内高度会让窗口缩放后的草稿被截断。
  if (CSS.supports('field-sizing', 'content')) return;
  const prompt = $('prompt');
  prompt.style.height = 'auto';
  prompt.style.height = `${prompt.scrollHeight}px`;
}
async function sendPrompt() {
  if (syncSupervision()) return;
  const sourceId = getDraftKey();
  const source = currentSession();
  const draft = drafts.get(sourceId) || {text:$('prompt').value};
  const text = draft.text.trim();
  const files = attachmentsController?.snapshot();
  const imageBinding = files?.hasOriginals ? {
    expectedProviderId: source ? source.modelProviderId : state.settings.modelProviderId,
    expectedModelId: (source ? source.modelProvider : modelProvider())?.model,
  } : {};
  if ((!text && !files?.hasFiles) || files?.blocked || files?.valid === false || !stateStreamReady || selectionPending || pendingSends.has(sourceId) || sessionDeletion.isPending(sourceId) || isBusy(source) || source?.archived || sessionUnavailable(source)) return;
  // 默认模型只供新会话选用。已有会话由 Runtime 使用它独立保存的 Provider 发出后续消息。
  if (!source && (!modelConfigured() || state.engine?.status === 'auth-needed')) { openSettings(); return; }
  if (engineUnavailable()) return;
  drafts.set(sourceId,draft);
  pendingSends.add(sourceId);
  sessionDeletion.refresh();
  renderComposer();
  let targetId = sourceId;
  try {
    if (!source) {
      const session = await navigate(() => createSession(state.settings.cwd));
      if (!session) return;
      targetId = session.id;
      // 创建期间的后续输入属于这次新开的会话，切换工作区和迟到的快照都保留它。
      const latestDraft = drafts.get(sourceId);
      if (latestDraft && latestDraft !== draft) {
        if (!drafts.has(targetId)) {
          drafts.set(targetId,latestDraft);
          if (getDraftKey() === targetId) {
            $('prompt').value = latestDraft.text;
            resizePrompt();
          }
        }
        drafts.delete(sourceId);
      }
      pendingSends.add(targetId);
      sessionDeletion.refresh();
      renderComposer();
      if (!stateStreamReady) throw new Error('连接已中断，草稿已保留。请在会话同步后发送。');
    }
    await api('/api/prompt',{sessionId:targetId,text,...(files?.hasFiles ? {attachments:files.attachments} : {}),...imageBinding});
    if (files?.hasFiles) attachmentsController.consume(files);
    // 发送确认只消费当时提交的草稿。切到别的会话或继续输入都不能被迟到回执清空。
    if (drafts.get(sourceId) === draft) {
      drafts.delete(sourceId);
      if (getDraftKey() === sourceId) {
        $('prompt').value = '';
        resizePrompt();
      }
    }
  } catch (error) {
    if (targetId !== sourceId && files?.hasFiles) attachmentsController.onFailedCreate(files,targetId);
    if (targetId !== sourceId && !drafts.has(targetId)) {
      drafts.set(targetId,draft);
      if (drafts.get(sourceId) === draft) drafts.delete(sourceId);
      if (state.activeSessionId === targetId) {
        $('prompt').value = draft.text;
        resizePrompt();
      }
    }
    throw error;
  } finally {
    pendingSends.delete(sourceId);
    pendingSends.delete(targetId);
    sessionDeletion.refresh();
    renderComposer();
  }
}

const {openSettings,syncSupervision} = bindModelSettings({
  getSettings: () => state.settings,
  modelProvider,
  canEdit: () => stateStreamReady,
  refreshComposer: renderComposer,
  api,
  action,
  toast,
});

function openModelSettings() {
  openSettings();
  if ($('settings-dialog').open) $('setting-model').focus();
}
function searchChats() {
  setSidebar(false);
  if (detailsShown && innerWidth <= 950) setDetails(false);
  $('session-search').focus();
}
const inspector = bindWorkspaceInspector({
  getContext: () => ({cwd:currentSession()?.cwd || state.settings.cwd,sessionId:state.activeSessionId || null,projects:state.projects}),
  api, toast,
});
attachmentsController = bindAttachmentDrafts({
  getKey: () => getDraftKey(),
  supportsImage: () => (currentSession() ? currentSession().modelProvider : modelProvider())?.supportsImage === true,
  canAdd: () => stateStreamReady && !selectionPending && !currentSession()?.archived && !sessionDeletion.isPending(state.activeSessionId),
  onChange: renderComposer,
  notify: toast,
});
hydrateIcons();
$('new-chat').addEventListener('click',() => action(() => newSession()));
document.querySelector('.brand').addEventListener('click',(event) => { event.preventDefault(); $('prompt').focus(); });
$('toggle-details').addEventListener('click',() => setDetails(!detailsShown));
$('close-details').addEventListener('click',() => setDetails(false));
$('settings-open').addEventListener('click',openSettings);
$('model-picker').addEventListener('click',openSettings);
$('add-workspace').addEventListener('click',() => action(chooseDirectory));
document.querySelectorAll('[data-close-dialog]').forEach((button) => button.addEventListener('click',() => $(button.dataset.closeDialog).close()));
document.querySelectorAll('dialog').forEach((dialog) => dialog.addEventListener('click',(event) => { if (event.target === dialog) { const bounds = dialog.getBoundingClientRect(); if (event.clientX < bounds.left || event.clientX > bounds.right || event.clientY < bounds.top || event.clientY > bounds.bottom) dialog.close(); } }));
document.querySelectorAll('[data-details-tab]').forEach((button) => button.addEventListener('click',() => {
  detailTab = button.dataset.detailsTab;
  document.querySelectorAll('[data-details-tab]').forEach((tab) => tab.setAttribute('aria-selected',String(tab === button)));
  $('tool-panel').hidden = detailTab !== 'tools'; $('workspace-panel').hidden = detailTab !== 'workspace';
}));
$('workspace-form').addEventListener('submit',(event) => { event.preventDefault(); action(async () => {
  if (await selectWorkspace($('workspace-path').value.trim())) $('workspace-dialog').close();
}); });
$('composer').addEventListener('submit',(event) => { event.preventDefault(); action(sendPrompt); });
$('prompt').addEventListener('input',() => {
  drafts.set(getDraftKey(),{text:$('prompt').value});
  resizePrompt();
  renderComposer();
});
$('prompt').addEventListener('keydown',(event) => { if (event.key === 'Enter' && !event.shiftKey && !event.isComposing) { event.preventDefault(); action(sendPrompt); } });
$('stop').addEventListener('click',() => action(async () => {
  const session = currentSession();
  if (!session || !stateStreamReady || engineUnavailable() || !sessionCanStop(session) || pendingStops.has(session.id)) return;
  pendingStops.add(session.id);
  renderComposer();
  try {
    await api('/api/cancel',{
      sessionId:session.id,
      expectedForegroundExecutionId:session.foregroundExecutionId,
    });
  } finally { pendingStops.delete(session.id); renderComposer(); }
}));
document.addEventListener('keydown',(event) => {
  if (!(event.metaKey || event.ctrlKey) || document.querySelector('dialog[open]')) return;
  if (event.key.toLowerCase() === 'k') { event.preventDefault(); searchChats(); }
  if (event.key.toLowerCase() === 'b') { event.preventDefault(); toggleSidebar(); }
  if (event.key.toLowerCase() === 'n') { event.preventDefault(); action(() => newSession()); }
  if (event.key === ',') { event.preventDefault(); openSettings(); }
});
render();
// 连接首帧和每次重连都是完整快照；独立的 GET 回执可能晚于新事件，不能再覆盖会话视图。
const events = new EventSource('/api/events');
function receive(event) {
  let next;
  try { next = JSON.parse(event.data); }
  catch { toast('收到无效的会话快照，正在等待下一次同步。'); return; }
  acceptState(next?.state || next);
}
events.addEventListener('state',receive);
events.onmessage = receive;
events.onerror = () => {
  if (connectionFailed) return;
  stateStreamReady = false;
  connectionFailed = true;
  render();
};

let agentsListRequest = 0;
let agentDialogRevision = 0;
const checkingDesktopSessions = new Set();
function agentApi(path, method = 'GET', body) {
  return fetch(path, {
    method,
    cache: 'no-store',
    ...(body === undefined ? {} : { headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) }),
  }).then(async (response) => {
    const payload = await response.json().catch(() => ({}));
    if (!response.ok) throw new Error(payload.error || `HTTP ${response.status}`);
    return payload;
  });
}
function codexProfileCard(profile) {
  const id = esc(profile.agentId);
  const check = profile.desktopSessionCheck;
  const labels = { verified: '会话记录已核对', missing: '未找到会话记录', mismatch: '桌面会话身份不符', error: '会话记录核对失败' };
  const label = check ? labels[check.status] || '核对结果未知' : '待核对';
  const checking = checkingDesktopSessions.has(profile.agentId);
  return `<article class="agent-card" data-agent-id="${id}">
    <header><strong>${esc(profile.name)}</strong><span class="agent-state">${esc(label)}</span></header>
    <dl class="agent-meta">
      <div><dt>接入方式</dt><dd>Codex 桌面 · 辅助审核</dd></div>
      <div><dt>会话 UUID</dt><dd>${esc(profile.desktopThreadId)}</dd></div>
      ${check ? `<div><dt>上次核对</dt><dd>${esc(new Date(check.checkedAt).toLocaleString())}</dd></div>` : ''}
      ${check?.detail ? `<div><dt>核对详情</dt><dd>${esc(check.detail)}</dd></div>` : ''}
    </dl>
    <p class="settings-notice">核对本机的桌面会话记录后，可将此会话关联到审核任务。</p>
    <div class="agent-actions">
      <button class="secondary-button" data-agents-check-session="${id}" ${checking ? 'disabled' : ''}>${checking ? '正在核对…' : '核对桌面会话'}</button>
      <button class="text-button" data-agents-archive="${id}">归档</button>
    </div>
    <span data-session-status role="status"></span>
  </article>`;
}

async function agentsRenderProfiles() {
  const request = ++agentsListRequest;
  const list = $('agents-profile-list');
  const status = $('agents-list-status');
  let snapshot;
  try {
    snapshot = await agentApi('/api/agents');
  } catch (error) {
    if (request === agentsListRequest) { list.replaceChildren(); status.textContent = `读取 Agent 配置失败：${error.message}`; }
    return;
  }
  if (request !== agentsListRequest) return;
  const profiles = snapshot.profiles;
  status.textContent = profiles.length ? '' : '尚未登记 Codex 审核会话。';
  list.innerHTML = profiles.map(codexProfileCard).join('');
  list.querySelectorAll('[data-agents-check-session]').forEach((button) => button.addEventListener('click', async () => {
    const id = button.dataset.agentsCheckSession;
    if (checkingDesktopSessions.has(id)) return;
    checkingDesktopSessions.add(id);
    button.disabled = true;
    button.textContent = '正在核对…';
    const status = button.closest('.agent-card').querySelector('[data-session-status]');
    status.textContent = '';
    const dialogRevision = agentDialogRevision;
    try {
      await agentApi(`/api/agents/${id}/check-session`, 'POST');
      if ($('agents-dialog').open) await agentsRenderProfiles();
    } catch (error) {
      const card = list.querySelector(`[data-agent-id="${CSS.escape(id)}"]`);
      if (card && dialogRevision === agentDialogRevision) {
        card.querySelector('[data-session-status]').textContent = `本次核对请求失败：${error.message}`;
      }
    } finally {
      checkingDesktopSessions.delete(id);
      const current = list.querySelector(`[data-agents-check-session="${CSS.escape(id)}"]`);
      if (current) {
        current.disabled = false;
        current.textContent = '核对桌面会话';
      }
    }
  }));
  list.querySelectorAll('[data-agents-archive]').forEach((b) => b.addEventListener('click', () => action(async () => {
    await agentApi(`/api/agents/${b.dataset.agentsArchive}/archive`, 'POST');
    toast('已归档（历史保留，配置不再列出）');
    await agentsRenderProfiles();
  })));
}

function setAgentFormOpen(open) {
  $('agents-add-form').hidden = !open;
  $('agents-add').setAttribute('aria-expanded', String(open));
  if (open) $('agents-add-name').focus();
}

$('agents-open').addEventListener('click', () => {
  $('agents-dialog').showModal();
  $('agents-list-status').textContent = '正在读取配置…';
  void agentsRenderProfiles();
});
$('agents-dialog').addEventListener('close', () => {
  agentDialogRevision += 1;
  agentsListRequest += 1;
  setAgentFormOpen(false);
});
$('agents-add').addEventListener('click', () => setAgentFormOpen($('agents-add-form').hidden));
$('agents-add-form').addEventListener('submit', async (event) => {
  event.preventDefault();
  const form = event.currentTarget;
  if ($('agents-add-submit').disabled) return;
  const dialogRevision = agentDialogRevision;
  const payload = {name: $('agents-add-name').value, desktopThreadId: $('agents-add-thread').value.trim(), adapterId:'codex-desktop'};
  const controls = [...form.elements, $('agents-add')];
  for (const control of controls) control.disabled = true;
  $('agents-add-status').textContent = '正在保存…';
  try {
    const { profile } = await agentApi('/api/agents', 'POST', payload);
    if (dialogRevision === agentDialogRevision) {
      form.reset();
      $('agents-add-status').textContent = '';
      setAgentFormOpen(false);
    }
    if ($('agents-dialog').open) {
      await agentsRenderProfiles();
      if (dialogRevision === agentDialogRevision) {
        const card = $('agents-profile-list').querySelector(`[data-agent-id="${CSS.escape(profile.agentId)}"]`);
        card?.scrollIntoView({ block: 'nearest' });
        card?.querySelector('button')?.focus({ preventScroll: true });
      }
    }
  } catch (error) {
    if (dialogRevision === agentDialogRevision) $('agents-add-status').textContent = `保存失败：${error.message}`;
  } finally {
    for (const control of controls) control.disabled = false;
  }
});

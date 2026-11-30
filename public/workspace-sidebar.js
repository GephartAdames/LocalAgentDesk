import { bindFolderMenu } from './workspace-folder-menu.js';
import { bindWorkspaceNavigation, groupWorkspaces } from './workspace-navigation.js';

export function timeLabel(value) {
  if (!value) return '';
  const date = new Date(value);
  if (Number.isNaN(date.valueOf())) return '';
  const now = new Date();
  return date.toDateString() === now.toDateString() ? date.toLocaleTimeString('zh-CN',{hour:'2-digit',minute:'2-digit',hour12:false}) : `${date.getMonth()+1}/${date.getDate()}`;
}

export function bindWorkspaceSidebar({
  list, searchInput, getView, esc, icon, basename, isBusy, syncNavigation, openModels, onCreate, onSelect, onDelete, onRename, onArchive,
  canInspectWorkspace = () => false, onFolderDiff, onFolderReveal,
}) {
  const expandedWorkspaces = new Set();
  const fullHistories = new Set();
  const refreshNavigation = bindWorkspaceNavigation({getView,basename,icon,openModels,onCreate});
  let sidebarMarkup = '';
  let lastSessionId;
  let openMenu;
  let archiveExpanded = false;
  const syncFolderMenu = bindFolderMenu({list,getView,canInspectWorkspace,onFolderDiff,onFolderReveal,icon,closeSessionMenu:closeMenu});

  function renderSession(session, menuOpen, activeSessionId, sourceLabel) {
    const active = session.id === activeSessionId;
    const title = session.title || '新会话';
    return `<div class="session-row"><button type="button" id="chat-${esc(session.id)}" class="session-button ${active ? 'active' : ''}" data-session-id="${esc(session.id)}" ${active ? 'aria-current="true"' : ''} title="${esc(title)} · ${esc(session.cwd)}">${isBusy(session) ? '<span class="status-dot running"></span>' : ''}<span class="session-name">${esc(title)}${sourceLabel ? `<small class="session-source">${esc(sourceLabel)}</small>` : ''}</span><span class="session-date">${esc(timeLabel(session.updatedAt || session.createdAt))}</span></button>
      <button type="button" class="icon-button session-more" id="actions-${esc(session.id)}" data-session-actions="${esc(session.id)}" aria-label="「${esc(title)}」的更多操作" aria-expanded="${menuOpen}" aria-controls="actions-list-${esc(session.id)}">···</button>
      <div class="session-actions-panel" id="actions-list-${esc(session.id)}" ${menuOpen ? '' : 'hidden'}>
        <button type="button" class="text-button" data-rename-session-id="${esc(session.id)}">重命名</button>
        <button type="button" class="text-button" data-archive-session-id="${esc(session.id)}">${session.archived ? '恢复' : '归档'}</button>
      <button type="button" id="delete-chat-${esc(session.id)}" class="text-button session-delete" data-delete-session-id="${esc(session.id)}" aria-label="删除会话「${esc(title)}」" aria-haspopup="dialog">删除</button></div></div>`;
  }

  function renderWorkspaces(groups, cwd, row, activeId) {
    return groups.map(({path, name, duplicate, sessions:children}) => {
      const open = expandedWorkspaces.has(path);
      const key = esc(encodeURIComponent(path));
      const label = duplicate ? path : name;
      const parent = path.slice(0, path.lastIndexOf('/')) || '/';
      const location = duplicate ? `<small class="workspace-location" dir="rtl"><bdi dir="ltr">${esc(parent)}</bdi></small>` : '';
      const full = fullHistories.has(path);
      const visible = full ? children : children.filter((child,i) => i < 4 || child.id === activeId);
      const showToggle = children.length > 4 && (full || visible.length < children.length);
      const toggle = showToggle ? `<button type="button" id="more-${key}" class="history-toggle" data-history-path="${esc(path)}" aria-expanded="${full}">${full ? '收起历史' : '查看全部 ' + children.length + ' 条会话'}</button>` : '';
      return `<section class="workspace-group">
        <div class="workspace-row"><button type="button" id="folder-${key}" class="project-button ${path === cwd ? 'active' : ''}" data-project-path="${esc(path)}" title="${esc(path)}" aria-label="${esc(label)}" aria-haspopup="menu" aria-keyshortcuts="Shift+F10" aria-expanded="${open}" aria-controls="children-${key}">${icon('chevron',13)}${icon('folder',15)}<span class="workspace-name-label">${esc(name)}${location}</span></button>
        <button type="button" id="new-chat-${key}" class="icon-button small" data-new-session-path="${esc(path)}" aria-label="在 ${esc(label)} 新建会话" title="在此工作区新建会话">${icon('plus',14)}</button></div>
        <div id="children-${key}" class="workspace-children" ${open ? '' : 'hidden'}>${open ? visible.map(row).join('') + toggle || '<div class="empty-session">暂无会话</div>' : ''}</div>
      </section>`;
    }).join('') || '<div class="empty-project">添加工作区后可在这里查看会话。</div>';
  }

  function render() {
    const {projects, sessions: source, activeSessionId, cwd} = getView();
    if (activeSessionId !== lastSessionId && cwd) expandedWorkspaces.add(cwd);
    lastSessionId = activeSessionId;
    const search = searchInput.value.trim().toLocaleLowerCase();
    const sessions = [...source].sort((a,b) => new Date(b.updatedAt || b.createdAt || 0) - new Date(a.updatedAt || a.createdAt || 0));
    const groups = groupWorkspaces(projects,sessions.filter(s => !s.archived),cwd,basename);
    const sourceLabels = new Map(groups.map(g => [g.path,g.duplicate ? g.path : g.name]));
    const row = session => {
      const label = search && (sourceLabels.get(session.cwd) || basename(session.cwd));
      return renderSession(session,openMenu === session.id,activeSessionId,label);
    };
    const matches = s => `${s.title || ''} ${s.cwd || ''}`.toLocaleLowerCase().includes(search);
    const normal = sessions.filter(s => !s.archived && matches(s));
    const archived = sessions.filter(s => s.archived && matches(s));
    let markup = search ? normal.map(row).join('') : renderWorkspaces(groups, cwd, row, activeSessionId);
    if (archived.length) {
      const expanded = archiveExpanded || Boolean(search);
      markup += `<section class="archived-sessions"><button type="button" id="archive-toggle" class="project-button" data-archive-toggle aria-expanded="${expanded}" ${search ? 'disabled' : ''}>${icon('chevron',13)} 已归档（${archived.length}）</button><div class="workspace-children" ${expanded ? '' : 'hidden'}>${expanded ? archived.map(row).join('') : ''}</div></section>`;
    } else if (search && !normal.length) markup = '<div class="empty-session">没有匹配的会话</div>';
    if (markup !== sidebarMarkup) {
      const focusId = list.contains(document.activeElement) && document.activeElement.id;
      list.innerHTML = markup;
      sidebarMarkup = markup;
      if (focusId) document.getElementById(focusId)?.focus({preventScroll:true});
    }
    syncFolderMenu();
    syncNavigation();
    refreshNavigation();
  }

  function closeMenu(focus = false) {
    const old = openMenu;
    if (!old) return;
    openMenu = undefined;
    render();
    if (focus) document.getElementById('actions-' + old)?.focus();
  }
  searchInput.addEventListener('input',() => {openMenu = undefined; render();});
  document.addEventListener('click',event => {
    if (!event.target.closest('.session-row')) closeMenu();
  });
  list.addEventListener('keydown', event => {
    if (event.key === 'Escape' && openMenu) {event.preventDefault(); closeMenu(true);}
  });
  list.addEventListener('click',(event) => {
    const button = event.target.closest('button');
    if (!button || button.disabled) return;
    if (button.hasAttribute('data-session-actions')) {
      openMenu = openMenu === button.dataset.sessionActions ? undefined : button.dataset.sessionActions;
      render();
    } else if (button.hasAttribute('data-archive-toggle')) {
      archiveExpanded = !archiveExpanded;
      openMenu = undefined;
      render();
    } else if (button.hasAttribute('data-rename-session-id')) {
      closeMenu(true); onRename(button.dataset.renameSessionId);
    } else if (button.hasAttribute('data-archive-session-id')) {
      closeMenu(true); onArchive(button.dataset.archiveSessionId);
    } else if (button.hasAttribute('data-project-path')) {
      openMenu = undefined;
      const path = button.dataset.projectPath;
      if (expandedWorkspaces.has(path)) expandedWorkspaces.delete(path);
      else expandedWorkspaces.add(path);
      render();
    } else if (button.hasAttribute('data-history-path')) {
      const path = button.dataset.historyPath;
      if (fullHistories.has(path)) fullHistories.delete(path);
      else fullHistories.add(path);
      openMenu = undefined;
      render();
    } else if (button.hasAttribute('data-new-session-path')) {
      onCreate(button.dataset.newSessionPath);
    } else if (button.hasAttribute('data-delete-session-id')) {
      closeMenu(true); onDelete(button.dataset.deleteSessionId);
    } else if (button.hasAttribute('data-session-id')) {
      closeMenu(); onSelect(button.dataset.sessionId);
    }
  });

  function expandWorkspace(path) {
    expandedWorkspaces.add(path);
    render();
  }
  return {
    render, expandWorkspace,
    showWorkspace(path) {
      searchInput.value = '';
      expandWorkspace(path);
    },
  };
}

export function bindSessionDeletion({getSessions, canRequest, onDelete, refreshControls, toast}) {
  const dialog = document.getElementById('delete-session-dialog');
  const confirm = document.getElementById('confirm-delete-session');
  const error = document.getElementById('delete-session-error');
  const pending = new Set();
  let target;

  function unavailable(session) {
    if (!session) return '此会话已不在原工作区。';
    if (pending.has(session.id)) return '正在删除会话…';
    if (!canRequest(session)) return '请等待当前操作完成、会话重新连接后再删除。';
    if (!session.canDelete) return '请先结束当前任务，或等待会话同步后再删除。';
    return '';
  }
  function matchingSession() {
    return getSessions().find(s => s.id === target?.id && s.cwd === target.cwd);
  }
  function refresh() {
    const sessions = new Map(getSessions().map(s => [s.id,s]));
    for (const id of pending) if (!sessions.has(id)) pending.delete(id);
    for (const button of document.querySelectorAll('[data-delete-session-id]')) {
      const reason = unavailable(sessions.get(button.dataset.deleteSessionId));
      button.disabled = Boolean(reason);
      button.title = reason || button.getAttribute('aria-label');
    }
    if (dialog.open) {
      const reason = unavailable(matchingSession());
      confirm.disabled = Boolean(reason);
      confirm.title = reason;
      confirm.textContent = pending.has(target.id) ? '正在删除…' : '删除会话';
    }
  }
  function open(id) {
    const session = getSessions().find(s => s.id === id);
    if (unavailable(session)) return;
    target = {id, cwd:session.cwd, title:session.title || '新会话'};
    document.getElementById('delete-session-question').textContent = `确定删除「${target.title}」及其对话记录？`;
    document.getElementById('delete-session-workspace').textContent = `工作区：${target.cwd}`;
    error.hidden = true;
    error.textContent = '';
    dialog.showModal();
    refresh();
  }
  confirm.addEventListener('click',async () => {
    if (!dialog.open || unavailable(matchingSession())) return;
    // 确认只授权当时的会话与工作区。回执到达时用户可能已打开另一个确认框。
    const submitted = target;
    pending.add(submitted.id);
    error.hidden = true;
    refreshControls();
    try {
      await onDelete(submitted);
      if (target === submitted && dialog.open) {
        dialog.close();
        if (document.activeElement === document.body) document.getElementById('session-search').focus();
      }
      toast(`已删除「${submitted.title}」`);
    } catch (cause) {
      pending.delete(submitted.id);
      if (target === submitted && dialog.open) {
        error.textContent = cause.message || String(cause);
        error.hidden = false;
      } else {
        toast(`删除「${submitted.title}」失败：${cause.message || String(cause)}`);
      }
    } finally {
      refreshControls();
    }
  });
  return {open, refresh, isPending:id => pending.has(id)};
}

export function bindSessionRename({findSession, online, rename, toast}) {
  const form = document.getElementById('rename-session-form');
  const dialog = document.getElementById('rename-session-dialog');
  const title = document.getElementById('rename-session-title');
  const error = document.getElementById('rename-session-error');
  const save = form.querySelector('button[type="submit"]');
  let target;

  form.addEventListener('submit', async event => {
    event.preventDefault();
    const submitted = target;
    if (!submitted || save.disabled || !online()) return;
    save.disabled = true;
    try {
      await rename({...submitted,title:title.value.trim()});
      if (target === submitted && dialog.open) dialog.close();
    } catch (cause) {
      if (target === submitted && dialog.open) {
        error.textContent = cause.message;
        error.hidden = false;
      } else toast(cause.message);
    } finally {
      if (target === submitted) save.disabled = false;
    }
  });

  return id => {
    const session = findSession(id);
    if (!session) return;
    target = {sessionId:id,cwd:session.cwd,expectedTitle:session.title};
    title.value = session.title;
    document.getElementById('rename-session-workspace').textContent = session.cwd;
    error.hidden = true;
    save.disabled = false;
    dialog.showModal();
    title.select();
  };
}

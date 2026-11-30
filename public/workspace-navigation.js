export function groupWorkspaces(projects, sessions, cwd, basename) {
  const groups = new Map();
  function group(path, name) {
    if (!groups.has(path)) groups.set(path, {path, name:name || basename(path), sessions:[]});
    return groups.get(path);
  }
  for (const project of projects) group(project.path, project.name);
  if (cwd) group(cwd);
  for (const session of sessions) group(session.cwd).sessions.push(session);
  const folders = [...groups.values()];
  const names = new Map();
  for (const {name} of folders) names.set(name,(names.get(name) || 0) + 1);
  for (const folder of folders) folder.duplicate = names.get(folder.name) > 1;
  return folders;
}

export function bindWorkspaceNavigation({getView, basename, icon, openModels, onCreate}) {
  const byId = id => document.getElementById(id);
  const dialog = byId('workspace-picker');
  const choices = byId('workspace-choices');
  const choose = byId('choose-workspace');
  const open = byId('nav-workspaces');
  let source;
  let signature;

  function refresh() {
    if (!dialog.open) return;
    const view = getView();
    if (open.disabled || source.cwd !== view.cwd || source.sessionId !== view.activeSessionId) {
      dialog.close();
      return;
    }
    const folders = groupWorkspaces(view.projects, view.sessions, view.cwd, basename);
    const next = JSON.stringify(folders.map(({path,name}) => [path,name]));
    if (next === signature) return;
    signature = next;
    const focusedPath = choices.contains(document.activeElement) && document.activeElement.dataset.workspaceChoice;
    choices.replaceChildren(...folders.map(({path,name}) => {
      const button = document.createElement('button');
      button.type = 'button';
      button.className = 'workspace-choice';
      button.dataset.workspaceChoice = path;
      button.innerHTML = icon('folder',18);
      const label = document.createElement('span');
      const title = document.createElement('strong');
      title.textContent = name;
      const location = document.createElement('small');
      location.textContent = path;
      label.append(title,location);
      button.append(label);
      if (path === view.cwd) {
        button.setAttribute('aria-current','true');
        button.insertAdjacentHTML('beforeend',icon('check',16));
      }
      return button;
    }));
    if (focusedPath) [...choices.children].find(b => b.dataset.workspaceChoice === focusedPath)?.focus();
  }
  function show() {
    if (open.disabled || dialog.open) return;
    const view = getView();
    source = {cwd:view.cwd,sessionId:view.activeSessionId};
    signature = undefined;
    dialog.showModal();
    refresh();
    (choices.querySelector('[aria-current="true"]') || choices.firstElementChild || byId('picker-add')).focus();
  }

  byId('nav-chat').addEventListener('click',() => byId('prompt').focus());
  byId('nav-models').addEventListener('click',() => openModels());
  open.addEventListener('click',show);
  choose.addEventListener('click',show);
  choose.setAttribute('aria-haspopup','dialog');
  choose.setAttribute('aria-controls',dialog.id);
  choices.addEventListener('click',event => {
    const choice = event.target.closest('[data-workspace-choice]');
    if (!choice || !dialog.open || open.disabled) return;
    const path = choice.dataset.workspaceChoice;
    const current = getView();
    dialog.close();
    if (source.cwd === current.cwd && source.sessionId === current.activeSessionId && path !== current.cwd) onCreate(path);
  });
  byId('picker-add').addEventListener('click',() => {
    dialog.close();
    byId('add-workspace').click();
  });
  return refresh;
}

/** Desktop keeps its sidebar preference; narrow windows use a temporary overlaid drawer. */
export function bindSidebarLayout({detailsShown, closeDetails}) {
  const byId = id => document.getElementById(id);
  const narrow = matchMedia('(max-width: 560px)');
  const app = byId('app');
  const sidebar = byId('sidebar');
  const center = app.querySelector('main.center');
  const opener = byId('expand-sidebar');
  const collapse = byId('collapse-sidebar');
  const scrim = byId('drawer-scrim');
  let collapsedOnDesktop = false;
  let drawerOpen = false;
  let opening = 0;

  function refresh() {
    const collapsed = narrow.matches ? !drawerOpen : collapsedOnDesktop;
    const hiddenByDetails = detailsShown() && innerWidth <= 950;
    app.classList.toggle('sidebar-collapsed',collapsed);
    app.classList.toggle('drawer-open',drawerOpen);
    sidebar.inert = collapsed || hiddenByDetails;
    center.inert = drawerOpen;
    scrim.hidden = !drawerOpen;
    opener.hidden = !collapsed && !hiddenByDetails;
    opener.setAttribute('aria-expanded',String(!sidebar.inert));
    if (drawerOpen) {
      sidebar.setAttribute('role','dialog');
      sidebar.setAttribute('aria-modal','true');
    } else {
      sidebar.removeAttribute('role');
      sidebar.removeAttribute('aria-modal');
    }
  }

  function setSidebar(collapsed) {
    if (narrow.matches) {
      if (!collapsed && !drawerOpen) opening++;
      drawerOpen = !collapsed;
    } else collapsedOnDesktop = collapsed;
    refresh();
    if (drawerOpen) collapse.focus();
  }

  function toggle() {
    if (narrow.matches && detailsShown()) closeDetails();
    setSidebar(narrow.matches ? drawerOpen : !collapsedOnDesktop);
  }

  function dismiss() {
    setSidebar(true);
    opener.focus();
  }

  function finishSwitch() {
    const captured = opening;
    return () => {
      if (drawerOpen && opening === captured) {
        setSidebar(true);
        byId('prompt').focus();
      }
    };
  }

  collapse.addEventListener('click',dismiss);
  opener.addEventListener('click',() => {
    if (detailsShown() && innerWidth <= 950) closeDetails();
    setSidebar(false);
  });
  scrim.addEventListener('click',dismiss);
  document.addEventListener('keydown',event => {
    if (event.key === 'Escape' && drawerOpen && !document.querySelector('dialog[open]') && !event.defaultPrevented) {
      event.preventDefault();
      dismiss();
    }
  });
  document.addEventListener('click',event => {
    if (!drawerOpen) return;
    const target = event.target.closest('#nav-chat,.brand,[data-workspace-choice][aria-current="true"]');
    if (!target || target.disabled) return;
    setSidebar(true);
    byId('prompt').focus();
  });
  narrow.addEventListener('change',() => {
    drawerOpen = false;
    refresh();
    if (sidebar.inert && sidebar.contains(document.activeElement)) opener.focus();
  });
  window.addEventListener('resize',refresh);
  refresh();
  return {setSidebar,refresh,toggle,finishSwitch};
}

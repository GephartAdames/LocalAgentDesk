// Aliases keep older workbench controls on the same Material Symbols set.
const aliases = {
  activity: 'vital_signs', 'arrow-up': 'arrow_upward', chat: 'chat_bubble', chevron: 'expand_more',
  moon: 'dark_mode', panel: 'dock_to_left', 'panel-right': 'dock_to_right', paperclip: 'attach_file',
  plus: 'add', sun: 'light_mode', trash: 'delete',
};
export function icon(name, size = 18) {
  const id = aliases[name] || name;
  if (!/^[a-z0-9_]+$/.test(id)) return '';
  return `<svg class="studio-glyph" width="${size}" height="${size}" aria-hidden="true" focusable="false"><use href="/assets/material-symbols.svg#${id}"></use></svg>`;
}
export function hydrateIcons(root = document) {
  for (const element of root.querySelectorAll('[data-icon]')) element.innerHTML = icon(element.dataset.icon);
}

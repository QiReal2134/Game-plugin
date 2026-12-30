import type { PluginDefinition, PluginFlags } from '../../shared/plugins';

export const GAME_INSTALLED = true;
export const PLUGIN_DEFINITIONS: readonly PluginDefinition[] = [
  { id: 'game', label: '游戏', apiPrefixes: ['/api/game'] },
];
export const FORUM_PLUGINS: Readonly<PluginFlags> = {
  game: false, toys: false, chat: false, checkin: false,
  levels: false, invites: false, polls: false, recommend: false,
};
export const LEGACY_PLUGINS: Readonly<PluginFlags> = { ...FORUM_PLUGINS, game: true };

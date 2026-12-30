import { isPluginEnabled, type PluginFlags } from '@shared/plugins';

export interface GamePlayLinkItem {
  id: 'game';
  label: string;
  to: string;
  icon: 'gamepad';
  match: (path: string) => boolean;
}

const links: readonly GamePlayLinkItem[] = [
  { id: 'game', label: '游戏', to: '/game', icon: 'gamepad', match: path => path === '/game' },
];

export function getVisiblePlayLinks(config: { plugins?: Partial<PluginFlags> }): GamePlayLinkItem[] {
  return links.filter(link => isPluginEnabled(config, link.id));
}

let gamePrefetched = false;
export function preloadGameAssets(): void {
  if (gamePrefetched || typeof document === 'undefined') return;
  gamePrefetched = true;
  for (const href of [
    '/game/js/audio.js',
    '/game/js/worlds.js',
    '/game/js/sprites-inline.js',
    '/game/js/engine.js',
    '/game/js/renderer.js',
  ]) {
    if (document.querySelector(`link[rel="preload"][href="${href}"]`)) continue;
    const link = document.createElement('link');
    link.rel = 'preload';
    link.as = 'script';
    link.href = href;
    document.head.appendChild(link);
  }
}

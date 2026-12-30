import { defineAsyncComponent } from 'vue';
import type { RouteRecordRaw } from 'vue-router';
import { getVisiblePlayLinks, preloadGameAssets } from './play-links';

export const hasGamePlugin = true;
export const extensionRoutes: RouteRecordRaw[] = [
  {
    path: '/game',
    name: 'game',
    component: () => import('./views/game/GameView.vue'),
    meta: { layout: 'app', plugin: 'game', title: '游戏' },
  },
];
export const extensionAdminRoutes: RouteRecordRaw[] = [];
export { getVisiblePlayLinks, preloadGameAssets };
export const GamePlayLinks = defineAsyncComponent(() => import('./components/GamePlayLinks.vue'));

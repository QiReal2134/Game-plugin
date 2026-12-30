<script setup lang="ts">
import { computed } from 'vue';
import { RouterLink } from 'vue-router';
import { useSiteStore } from '@web/stores/site';
import IconSvg from '@web/components/IconSvg.vue';
import { getVisiblePlayLinks } from '../play-links';

const site = useSiteStore();
const visibleLinks = computed(() => getVisiblePlayLinks(site.config));
</script>

<template>
  <nav v-if="visibleLinks.length" aria-label="游戏" class="flex md:hidden items-center gap-1 text-sm text-[var(--ds-color-muted)]">
    <RouterLink
      v-for="link in visibleLinks"
      :key="link.id"
      :to="link.to"
      class="inline-flex min-h-11 items-center gap-1 px-2 whitespace-nowrap"
    >
      <IconSvg :name="link.icon" :size="17" />
      {{ link.label }}
    </RouterLink>
  </nav>
</template>

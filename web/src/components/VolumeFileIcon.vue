<script setup lang="ts">
// Hand-drawn folder/file glyphs shared by VolumeFiles.vue's grid and list views — plain SVG
// (not an emoji font) so it renders identically on every platform.
defineProps<{ type: 'directory' | 'file' | 'symlink' | 'other' }>();
</script>

<template>
  <svg v-if="type === 'directory'" viewBox="0 0 24 24" aria-hidden="true">
    <path
      d="M3 6.5A1.5 1.5 0 0 1 4.5 5h4.2a1.5 1.5 0 0 1 1.06.44L11 6.7a1.5 1.5 0 0 0 1.06.44H19.5A1.5 1.5 0 0 1 21 8.64V8H4.5a1.5 1.5 0 0 0-1.5 1.5z"
      fill="#7b68c9"
    />
    <path
      d="M3 9.5A1.5 1.5 0 0 1 4.5 8h15A1.5 1.5 0 0 1 21 9.5v8A1.5 1.5 0 0 1 19.5 19h-15A1.5 1.5 0 0 1 3 17.5z"
      fill="#9d8ee8"
    />
  </svg>
  <svg v-else viewBox="0 0 24 24" aria-hidden="true">
    <path
      d="M6.5 2h7.17a1.5 1.5 0 0 1 1.06.44l3.83 3.83c.28.28.44.66.44 1.06V20.5A1.5 1.5 0 0 1 17.5 22h-11A1.5 1.5 0 0 1 5 20.5v-17A1.5 1.5 0 0 1 6.5 2z"
      fill="#e7e7ee"
      stroke="#c7c7d6"
      stroke-width="0.75"
    />
    <path d="M14 2.3V6a1.5 1.5 0 0 0 1.5 1.5h3.7" fill="#d2d2e2" />
    <path
      d="M7.75 12.5h8.5M7.75 15h8.5M7.75 10h4.5"
      stroke="#9a9ab0"
      stroke-width="1.1"
      stroke-linecap="round"
    />
  </svg>
</template>

<script setup lang="ts">
// Renders a NetBox-style tag — a colored chip, text auto-contrasted against its background.
// Tags carry an optional `color` (hex, no '#') on their brief; a tag with none picks a
// stable color from a neutral palette (grays/blues/teals — deliberately not the status/
// journal palette's red/green/amber/purple) keyed by the tag's id, so the same tag always
// gets the same color wherever it's shown, across hosts.
interface TagBrief {
  id?: number;
  name?: string;
  display?: string;
  color?: string;
}

defineProps<{ tags: TagBrief[] | null | undefined }>();

function tagName(t: TagBrief): string {
  return String(t.name ?? t.display ?? '');
}

/** Black or white text, whichever reads better on the chip's background. */
function textColor(hex: string): string {
  const r = parseInt(hex.slice(0, 2), 16);
  const g = parseInt(hex.slice(2, 4), 16);
  const b = parseInt(hex.slice(4, 6), 16);
  const luminance = (0.299 * r + 0.587 * g + 0.114 * b) / 255;
  return luminance > 0.6 ? '#1a1a1a' : '#fff';
}

// Pastel hues, kept clear of the vivid reds/greens/ambers/purple that StatusPill, the
// journal severity tones and the brand color use (so a tag never reads as a status at a
// glance) — but still varied enough that a handful of tags doesn't collapse into "mostly
// gray": only 2 of the 9 are desaturated neutrals, the rest are distinct colored hues.
const NEUTRAL_PALETTE = [
  { h: 200, s: 75, l: 68 }, // blue
  { h: 185, s: 75, l: 62 }, // cyan
  { h: 165, s: 65, l: 60 }, // teal
  { h: 230, s: 65, l: 72 }, // indigo
  { h: 300, s: 55, l: 72 }, // violet
  { h: 320, s: 65, l: 70 }, // pink
  { h: 95, s: 45, l: 62 }, // olive
  { h: 220, s: 20, l: 70 }, // slate (neutral)
  { h: 30, s: 22, l: 68 }, // taupe (neutral)
] as const;

function hash(seed: string): number {
  let h = 0;
  for (let i = 0; i < seed.length; i++) h = (h * 31 + seed.charCodeAt(i)) >>> 0;
  return h;
}

/** Same tag id (or name, lacking one) always maps to the same palette entry. */
function fallbackStyle(t: TagBrief): { background: string; color: string } {
  const seed = t.id != null ? String(t.id) : tagName(t);
  const p = NEUTRAL_PALETTE[hash(seed) % NEUTRAL_PALETTE.length]!;
  return { background: `hsl(${p.h} ${p.s}% ${p.l}%)`, color: '#1a1a1a' };
}

function chipStyle(t: TagBrief): { background: string; color: string } {
  if (t.color && /^[0-9a-fA-F]{6}$/.test(t.color)) {
    return { background: `#${t.color}`, color: textColor(t.color) };
  }
  return fallbackStyle(t);
}
</script>

<template>
  <span v-if="tags?.length" class="tag-chips">
    <span v-for="t in tags" :key="t.id ?? tagName(t)" class="chip" :style="chipStyle(t)">
      {{ tagName(t) }}
    </span>
  </span>
  <span v-else class="muted">—</span>
</template>

<style scoped>
.tag-chips {
  display: inline-flex;
  flex-wrap: wrap;
  gap: 4px;
}
.chip {
  display: inline-block;
  padding: 1px 8px;
  border-radius: 999px;
  font-size: 0.74rem;
  font-weight: 400;
  line-height: 1.5;
  white-space: nowrap;
}
.muted {
  color: var(--muted);
}
</style>

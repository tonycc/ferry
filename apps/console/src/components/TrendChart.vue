<script setup lang="ts">
/** 运营分析页的趋势折线图:一条线,可选一条目标虚线,鼠标移上去显示这一段的值。没有数据的段不画点、线断开 */
import { computed, onBeforeUnmount, onMounted, ref } from "vue";

const props = defineProps<{
  points: { label: string; value: number | null; range: string }[];
  /** 纵轴范围,不传时从 0 到最大值往上取整 */
  domain?: [number, number];
  target?: { value: number; label: string };
  format: (v: number | null) => string;
  axis: (v: number) => string;
  title: string;
}>();

const HEIGHT = 240;
const PAD = { left: 48, right: 16, top: 16, bottom: 28 };
const box = ref<HTMLDivElement>();
const width = ref(720);
const hover = ref<number>();
let observer: ResizeObserver | undefined;

onMounted(() => {
  observer = new ResizeObserver(([entry]) => {
    if (entry) width.value = Math.max(320, Math.floor(entry.contentRect.width));
  });
  if (box.value) observer.observe(box.value);
});
onBeforeUnmount(() => observer?.disconnect());

function niceCeil(v: number): number {
  if (v <= 0) return 1;
  const step = 10 ** Math.floor(Math.log10(v));
  for (const m of [1, 2, 2.5, 5, 10]) if (m * step >= v) return m * step;
  return 10 * step;
}

const range = computed<[number, number]>(() => {
  if (props.domain) return props.domain;
  const values = props.points.map((p) => p.value).filter((v): v is number => v !== null);
  const max = Math.max(...values, props.target?.value ?? 0, 0);
  return [0, niceCeil(max * 1.15)];
});

/** 每段占一样宽的一格,点画在格子中间:首尾的横轴文字不会被裁掉 */
const step = computed(() => (width.value - PAD.left - PAD.right) / Math.max(1, props.points.length));
const x = (i: number) => PAD.left + step.value * (i + 0.5);
const y = (v: number) => {
  const [lo, hi] = range.value;
  return PAD.top + ((hi - v) / (hi - lo || 1)) * (HEIGHT - PAD.top - PAD.bottom);
};

const ticks = computed(() => {
  const [lo, hi] = range.value;
  return [0, 1, 2, 3, 4].map((i) => {
    const v = lo + ((hi - lo) * i) / 4;
    return { v, y: y(v), label: props.axis(v) };
  });
});

/** 有值的点连成线,遇到没数据的段断开 */
const segments = computed(() => {
  const result: string[] = [];
  let current: string[] = [];
  props.points.forEach((p, i) => {
    if (p.value === null) {
      if (current.length) result.push(current.join(" "));
      current = [];
    } else current.push(`${x(i).toFixed(1)},${y(p.value).toFixed(1)}`);
  });
  if (current.length) result.push(current.join(" "));
  return result;
});

/** 点太多时只隔几个标一次横轴(每个文字大约要 64 像素) */
const labelEvery = computed(() => Math.max(1, Math.ceil(64 / step.value)));


const tip = computed(() => {
  if (hover.value === undefined) return undefined;
  const p = props.points[hover.value];
  if (!p) return undefined;
  const top = p.value === null ? HEIGHT / 2 : y(p.value);
  return { left: x(hover.value), top, text: `${p.range} · ${props.format(p.value)}` };
});
</script>

<template>
  <div ref="box" class="trend-chart" @mouseleave="hover = undefined">
    <svg :width="width" :height="HEIGHT" role="img" :aria-label="title">
      <g v-for="t in ticks" :key="t.v">
        <line :x1="PAD.left" :x2="width - PAD.right" :y1="t.y" :y2="t.y" class="grid" />
        <text :x="PAD.left - 8" :y="t.y + 4" text-anchor="end" class="axis">{{ t.label }}</text>
      </g>
      <g v-if="target">
        <line :x1="PAD.left" :x2="width - PAD.right" :y1="y(target.value)" :y2="y(target.value)" class="target" />
        <text :x="width - PAD.right" :y="y(target.value) - 6" text-anchor="end" class="target-label">{{ target.label }}</text>
      </g>
      <polyline v-for="(s, i) in segments" :key="i" :points="s" class="line" />
      <g v-for="(p, i) in points" :key="p.range">
        <circle v-if="p.value !== null" :cx="x(i)" :cy="y(p.value)" :r="hover === i ? 6 : 4" class="dot" />
        <text v-if="i % labelEvery === 0" :x="x(i)" :y="HEIGHT - 8" text-anchor="middle" class="axis">
          {{ p.label }}
        </text>
        <rect :x="x(i) - step / 2" y="0" :width="step" :height="HEIGHT - PAD.bottom" fill="transparent" @mouseenter="hover = i" />
      </g>
    </svg>
    <div v-if="tip" class="tip" :style="{ left: `${tip.left}px`, top: `${tip.top}px` }">{{ tip.text }}</div>
  </div>
</template>

<style scoped>
.trend-chart {
  position: relative;
  width: 100%;
}
svg {
  display: block;
}
.grid {
  stroke: var(--color-border);
  stroke-width: 1;
}
.axis {
  fill: var(--color-text-muted);
  font-size: 11px;
}
.target {
  stroke: var(--color-text-muted);
  stroke-width: 1;
  stroke-dasharray: 4 4;
}
.target-label {
  fill: var(--color-text-secondary);
  font-size: 11px;
}
.line {
  fill: none;
  stroke: var(--color-brand);
  stroke-width: 2;
  stroke-linejoin: round;
  stroke-linecap: round;
}
.dot {
  fill: var(--color-brand);
  stroke: var(--color-bg-base);
  stroke-width: 2;
}
.tip {
  position: absolute;
  transform: translate(-50%, calc(-100% - 12px));
  padding: 5px 9px;
  border-radius: 8px;
  background: var(--color-text-heading);
  color: #fff;
  font-size: 12px;
  white-space: nowrap;
  pointer-events: none;
}
</style>

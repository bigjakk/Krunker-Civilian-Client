// ── Color Tint ──

import { DEFAULT_CONFIG } from '../main/config-defaults';

const FILTER_ID = 'kcc-colorTint';
const SVG_NS = 'http://www.w3.org/2000/svg';
const HEX_RE = /^#[0-9a-f]{6}$/i;

let canvas: HTMLCanvasElement | null = null;
let matrix: SVGFEColorMatrixElement | null = null;
let findTimer: ReturnType<typeof setInterval> | undefined;
const observer = new MutationObserver(attach);

export function clampTintStrength(value: unknown): number {
  return typeof value === 'number' && Number.isFinite(value)
    ? Math.min(100, Math.max(0, Math.round(value)))
    : 0;
}

export function normalizeTintColor(value: unknown): string {
  return typeof value === 'string' && HEX_RE.test(value) ? value : DEFAULT_CONFIG.ui.colorTint;
}

// The 3D canvas has no id; Krunker's confetti adds a fixed one while it plays
function findGameCanvas(): HTMLCanvasElement | null {
  for (const c of document.querySelectorAll<HTMLCanvasElement>('body > canvas:not([id])')) {
    if (getComputedStyle(c).position !== 'fixed') return c;
  }
  return null;
}

function ensureMatrix(): SVGFEColorMatrixElement {
  if (matrix) return matrix;
  const svg = document.createElementNS(SVG_NS, 'svg');
  svg.setAttribute('width', '0');
  svg.setAttribute('height', '0');
  svg.style.position = 'absolute';
  const filter = document.createElementNS(SVG_NS, 'filter');
  filter.id = FILTER_ID;
  filter.setAttribute('color-interpolation-filters', 'sRGB');
  matrix = document.createElementNS(SVG_NS, 'feColorMatrix');
  filter.appendChild(matrix);
  svg.appendChild(filter);
  document.body.appendChild(svg);
  return matrix;
}

// Krunker's Saturation and Color Hue settings overwrite the canvas filter, so re-append after each write
function attach(): void {
  if (!canvas) return;
  observer.disconnect();
  const filter = canvas.style.filter;
  if (!filter.includes(FILTER_ID)) canvas.style.filter = `${filter} url(#${FILTER_ID})`.trim();
  observer.observe(canvas, { attributes: true, attributeFilter: ['style'] });
}

function detach(): void {
  observer.disconnect();
  if (canvas) canvas.style.filter = canvas.style.filter.replace(/url\([^)]*\)/g, (m) => (m.includes(FILTER_ID) ? '' : m)).trim();
}

export function setColorTint(color: string, strength: number): void {
  clearInterval(findTimer);
  if (strength <= 0) {
    detach();
    return;
  }
  const s = strength / 100;
  const [r, g, b] = [1, 3, 5].map((i) => 1 - s * (1 - parseInt(color.slice(i, i + 2), 16) / 255));
  ensureMatrix().setAttribute('values', `${r} 0 0 0 0 0 ${g} 0 0 0 0 0 ${b} 0 0 0 0 0 1 0`);
  if (canvas?.isConnected) {
    attach();
    return;
  }
  let tries = 0;
  const tryAttach = (): void => {
    canvas = findGameCanvas();
    if (canvas) {
      clearInterval(findTimer);
      attach();
    } else if (++tries > 240) {
      clearInterval(findTimer);
    }
  };
  findTimer = setInterval(tryAttach, 500);
  tryAttach();
}

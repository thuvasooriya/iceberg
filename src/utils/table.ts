/**
 * table.ts
 *
 * Rounded-corner box and table renderer for the terminal.
 *
 *  ╭──────────────────╮
 *  │  Header          │
 *  ├──────────────────┤
 *  │  col1   col2     │
 *  ╰──────────────────╯
 */

import kleur from "kleur";

// ── Box drawing characters ─────────────────────────────────────────────────
const B = {
  tl: "╭", tr: "╮",
  bl: "╰", br: "╯",
  h:  "─", v:  "│",
  ml: "├", mr: "┤", cross: "┼",
  sep: "┄",
} as const;

export interface Column {
  header:  string;
  key:     string;
  width?:  number;
  align?:  "left" | "right" | "center";
  render?: (val: string, row: Record<string, string>) => string;
}

export interface TableOptions {
  title?:       string;
  footer?:      string;
  padding?:     number;
  borderColor?: (s: string) => string;
  dividers?:    boolean;
}

type Row = Record<string, string>;

// ── ANSI utilities ─────────────────────────────────────────────────────────

// eslint-disable-next-line no-control-regex
const ANSI_RE = /\x1B\[[0-9;]*[mGKHF]/g;

/** Visual width — strips ANSI codes before measuring. */
function vw(s: string): number {
  return s.replace(ANSI_RE, "").length;
}

function padRight(s: string, w: number): string {
  const d = w - vw(s);
  return d > 0 ? s + " ".repeat(d) : s;
}

function padLeft(s: string, w: number): string {
  const d = w - vw(s);
  return d > 0 ? " ".repeat(d) + s : s;
}

function centerStr(s: string, w: number): string {
  const d = w - vw(s);
  if (d <= 0) return s;
  const l = Math.floor(d / 2);
  return " ".repeat(l) + s + " ".repeat(d - l);
}

function alignCell(s: string, w: number, align: "left" | "right" | "center"): string {
  switch (align) {
    case "right":  return padLeft(s, w);
    case "center": return centerStr(s, w);
    default:       return padRight(s, w);
  }
}

// ── Table ──────────────────────────────────────────────────────────────────

/**
 * Render a full table with rounded borders.
 *
 * Each column gets padding on left+right (default 1 space each side).
 * innerW = Σ(colW + 2*pad) + (N-1) vertical separators.
 */
export function renderTable(
  rows:    Row[],
  columns: Column[],
  opts:    TableOptions = {},
): string {
  const pad = opts.padding ?? 1;
  const p   = " ".repeat(pad);
  const bc  = opts.borderColor ?? kleur.gray;

  // Resolve column widths: max(explicit, header visual, max data visual)
  const cols = columns.map((c) => {
    const hdrW  = vw(c.header);
    const expl  = c.width ?? hdrW;
    const dataW = rows.reduce((m, r) => {
      const display = c.render ? c.render(r[c.key] ?? "", r) : (r[c.key] ?? "");
      return Math.max(m, vw(display));
    }, 0);
    return { ...c, w: Math.max(expl, hdrW, dataW) };
  });

  // innerW: sum of (colW + 2*pad) per column, plus (N-1) separator │ chars
  const innerW = cols.reduce((s, c) => s + c.w + pad * 2, 0) + (cols.length - 1);
  const lines: string[] = [];

  // Top border (with optional title)
  if (opts.title) {
    const titleStr  = " " + opts.title + " ";
    const titleVw   = vw(titleStr);
    const left      = Math.max(0, Math.floor((innerW - titleVw) / 2));
    const right     = Math.max(0, innerW - titleVw - left);
    lines.push(
      bc(B.tl) +
      bc(B.h.repeat(left)) +
      kleur.bold().cyan(titleStr) +
      bc(B.h.repeat(right)) +
      bc(B.tr),
    );
  } else {
    lines.push(bc(B.tl + B.h.repeat(innerW) + B.tr));
  }

  // Header row
  const headerCells = cols.map((c) =>
    p + alignCell(kleur.bold(c.header), c.w, c.align ?? "left") + p,
  );
  lines.push(bc(B.v) + headerCells.join(bc(B.v)) + bc(B.v));

  // Header/body separator
  const divLine = bc(B.ml) + cols.map((c) => bc(B.h.repeat(c.w + pad * 2))).join(bc(B.cross)) + bc(B.mr);
  lines.push(divLine);

  // Data rows
  if (rows.length === 0) {
    lines.push(bc(B.v) + kleur.gray(centerStr(" (no results) ", innerW)) + bc(B.v));
  }

  for (let i = 0; i < rows.length; i++) {
    const row   = rows[i]!;
    const cells = cols.map((c) => {
      const raw     = row[c.key] ?? "";
      const display = c.render ? c.render(raw, row) : raw;
      return p + alignCell(display, c.w, c.align ?? "left") + p;
    });
    lines.push(bc(B.v) + cells.join(bc(B.v)) + bc(B.v));

    if (opts.dividers && i < rows.length - 1) {
      lines.push(
        bc(B.ml) + cols.map((c) => bc(B.sep.repeat(c.w + pad * 2))).join(bc(B.cross)) + bc(B.mr),
      );
    }
  }

  // Bottom border (with optional footer)
  if (opts.footer) {
    const footerStr = " " + opts.footer + " ";
    const footerVw  = vw(footerStr);
    const left      = Math.max(0, Math.floor((innerW - footerVw) / 2));
    const right     = Math.max(0, innerW - footerVw - left);
    lines.push(
      bc(B.ml) +
      bc(B.h.repeat(left)) +
      kleur.gray(footerStr) +
      bc(B.h.repeat(right)) +
      bc(B.mr),
    );
    lines.push(bc(B.bl + B.h.repeat(innerW) + B.br));
  } else {
    lines.push(bc(B.bl + B.h.repeat(innerW) + B.br));
  }

  return lines.join("\n");
}

// ── Info box ───────────────────────────────────────────────────────────────

/**
 * Render a key-value info box.
 *
 * Layout (1 leading space, 2 gap between key and value, 1 trailing space):
 *   ╭─ Title ──────────────────╮
 *   │ Key         value        │
 *   │ Longer key  another val  │
 *   ╰──────────────────────────╯
 *
 * innerW = 1 + maxKeyW + 2 + maxValW + 1
 * Each row: │ + " " + key.padRight(maxKeyW) + "  " + val.padRight(maxValW) + " " + │
 */
export function renderInfoBox(
  rows:  [string, string][],
  opts?: { title?: string; width?: number; borderColor?: (s: string) => string },
): string {
  const bc = opts?.borderColor ?? kleur.gray;

  const maxKeyW = rows.length ? Math.max(...rows.map(([k]) => vw(k))) : 0;
  const maxValW = rows.length ? Math.max(...rows.map(([, v]) => vw(v))) : 0;

  // Content width (between the two │ borders, not including them)
  // = 1 (left pad) + maxKeyW + 2 (gap) + maxValW + 1 (right pad)
  const contentW = 1 + maxKeyW + 2 + maxValW + 1;

  // Allow caller to force a minimum, or expand for title
  const minW = opts?.width ?? 0;
  const titleW = opts?.title ? 2 + 1 + vw(opts.title) + 1 : 0; // "╭─ title ─…╮" needs title+4 inside
  const innerW = Math.max(contentW, minW, titleW);

  const lines: string[] = [];

  // Top border
  if (opts?.title) {
    // ╭─ Title ─────────────────╮
    // The "─ Title " part = "─ " + title + " ", then fill rest with "─"
    const prefix    = B.h + " " + opts.title + " ";  // raw (no ANSI)
    const prefixVw  = vw(prefix);
    const rightFill = Math.max(0, innerW - prefixVw);
    lines.push(bc(B.tl + B.h + " ") + kleur.bold(opts.title) + " " + bc(B.h.repeat(rightFill) + B.tr));
  } else {
    lines.push(bc(B.tl + B.h.repeat(innerW) + B.tr));
  }

  // Rows
  for (const [key, val] of rows) {
    // " key   val "
    // Left section: " " + key padded to maxKeyW, then "  "
    const keySection = " " + kleur.gray(key) + " ".repeat(maxKeyW - vw(key));
    const content    = keySection + "  " + val;
    // Total visual width of content = 1 + maxKeyW + 2 + vw(val)
    const contentVw  = 1 + maxKeyW + 2 + vw(val);
    // Right-pad to reach innerW - 1 (the trailing space is the 1)
    const rightPad   = " ".repeat(Math.max(0, innerW - contentVw));
    lines.push(bc(B.v) + content + rightPad + bc(B.v));
  }

  // Bottom border
  lines.push(bc(B.bl + B.h.repeat(innerW) + B.br));
  return lines.join("\n");
}

// ── Stat bar ───────────────────────────────────────────────────────────────

/**
 * Render a compact horizontal stat bar.
 *
 * ╭────────────────────────────────────────╮
 * │  12 synced   ·   3 stale   ·   5 miss  │
 * ╰────────────────────────────────────────╯
 */
export function renderStatBar(
  stats: { label: string; value: number | string; color: (s: string) => string }[],
): string {
  const bc    = kleur.gray;
  const parts = stats.map((s) => s.color(`${s.value} ${s.label}`));
  const inner = "  " + parts.join(kleur.gray("   ·   ")) + "  ";
  const w     = vw(inner);
  return [
    bc(B.tl + B.h.repeat(w) + B.tr),
    bc(B.v) + inner + bc(B.v),
    bc(B.bl + B.h.repeat(w) + B.br),
  ].join("\n");
}

// ── Section header ─────────────────────────────────────────────────────────

/**
 * Render a standalone section header that looks like the top edge of a box.
 *
 * ╭─ Owner: thuvasooriya ──────────────────╮
 */
export function renderSectionHeader(label: string, width = 60): string {
  const bc   = kleur.gray;
  // prefix = "─ " + label + " " (visual: 2 + vw(label) + 1 = vw(label)+3)
  const used = 2 + 1 + vw(label) + 1;  // tl + h + " " + label + " "
  const fill = Math.max(0, width - used);
  return bc(B.tl + B.h) + " " + kleur.bold(label) + " " + bc(B.h.repeat(fill) + B.tr);
}

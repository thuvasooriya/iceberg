import kleur from "kleur";
import { renderInfoBox } from "./table.ts";

export const log = {
  info:    (msg: string) => console.log(kleur.cyan("ℹ") + " " + msg),
  success: (msg: string) => console.log(kleur.green("✓") + " " + kleur.green(msg)),
  warn:    (msg: string) => console.log(kleur.yellow("⚠") + " " + kleur.yellow(msg)),
  error:   (msg: string) => console.error(kleur.red("✗") + " " + kleur.red(msg)),
  debug:   (msg: string) => { if (process.env.DEBUG) console.log(kleur.gray("·") + " " + kleur.gray(msg)); },
  step:    (msg: string) => console.log(kleur.blue("→") + " " + kleur.bold(msg)),
  dim:     (msg: string) => console.log(kleur.gray(msg)),
  blank:   ()            => console.log(),
  header:  (title: string) => {
    const w = Math.min(process.stdout.columns || 60, 72);
    console.log();
    console.log(kleur.bold().cyan(title));
    console.log(kleur.gray("─".repeat(w)));
  },
  /** Render a key-value info box with rounded corners */
  box: (rows: [string, string][], title?: string) => {
    console.log(renderInfoBox(rows, { title }));
  },
  /** Simple inline key-value table (no border) */
  table: (rows: [string, string][], indent = 2) => {
    const pad = " ".repeat(indent);
    const maxKey = Math.max(...rows.map(([k]) => k.length));
    for (const [key, val] of rows) {
      console.log(pad + kleur.gray(key.padEnd(maxKey)) + "  " + val);
    }
  },
};

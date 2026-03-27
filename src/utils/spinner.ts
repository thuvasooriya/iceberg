import kleur from "kleur";

const FRAMES = ["⠋", "⠙", "⠹", "⠸", "⠼", "⠴", "⠦", "⠧", "⠇", "⠏"] as const;
const INTERVAL_MS = 80;

/**
 * Minimal Braille spinner that writes directly to stdout.
 * Does NOT use @clack/prompts — safe to use outside of any clack context.
 *
 * Usage:
 *   const s = new Spinner("Fetching repos");
 *   s.start();
 *   // ... await something ...
 *   s.stop("Done");          // replaces spinner line with final message
 *   s.fail("Oops");          // red variant
 *   s.clear();               // erase line entirely (no output)
 */
export class Spinner {
  private msg: string;
  private frame = 0;
  private timer: ReturnType<typeof setInterval> | null = null;
  private lastLen = 0;   // visual length of last written line (for clean overwrite)

  constructor(msg = "") {
    this.msg = msg;
  }

  start(msg?: string): void {
    if (msg !== undefined) this.msg = msg;
    this.frame = 0;
    this.tick();
    this.timer = setInterval(() => this.tick(), INTERVAL_MS);
  }

  /** Update the spinner message while running. */
  message(msg: string): void {
    this.msg = msg;
    this.tick();
  }

  /** Stop the spinner and print a final success line (or empty if omitted). */
  stop(msg?: string): void {
    this.cleanup();
    if (msg !== undefined) {
      this.overwrite(kleur.green("✓") + " " + msg);
      process.stdout.write("\n");
    }
  }

  /** Stop the spinner and print a final error line. */
  fail(msg: string): void {
    this.cleanup();
    this.overwrite(kleur.red("✗") + " " + kleur.red(msg));
    process.stdout.write("\n");
  }

  /** Erase the spinner line without printing anything. */
  clear(): void {
    this.cleanup();
    this.overwrite("");
    // move cursor back to column 0 — leave no visible output
    process.stdout.write("\r\x1b[K");
  }

  private tick(): void {
    const dot   = kleur.cyan(FRAMES[this.frame % FRAMES.length]!);
    const label = kleur.gray(this.msg);
    const line  = `  ${dot} ${label}`;
    this.overwrite(line);
    this.frame++;
  }

  private overwrite(line: string): void {
    // Strip ANSI codes to get visual length for padding
    const visual = line.replace(/\x1b\[[0-9;]*m/g, "");
    const pad    = Math.max(0, this.lastLen - visual.length);
    process.stdout.write("\r" + line + " ".repeat(pad));
    this.lastLen = visual.length;
  }

  private cleanup(): void {
    if (this.timer !== null) {
      clearInterval(this.timer);
      this.timer = null;
    }
  }
}

import * as p from "@clack/prompts";
import { Spinner } from "../utils/spinner.ts";
import kleur from "kleur";
import { CodebergClient, type CBRepo } from "../api/codeberg.ts";
import { log } from "../utils/logger.ts";
import type { Config } from "../utils/config.ts";

function repoLine(r: CBRepo): string {
  const tags: string[] = [];
  if (r.private)  tags.push(kleur.red("private"));
  if (r.mirror)   tags.push(kleur.cyan("mirror"));
  if (r.fork)     tags.push(kleur.yellow("fork"));
  if (r.archived) tags.push(kleur.gray("archived"));
  const label = kleur.bold(r.full_name);
  return label + (tags.length ? "  " + tags.join("  ") : "");
}

function repoHint(r: CBRepo): string {
  const pushed = r.updated_at ? new Date(r.updated_at).toLocaleDateString() : "?";
  return `${r.stars_count} stars  ${r.forks_count} forks  updated ${pushed}  ${r.default_branch}`;
}

export async function runCbManage(config: Config): Promise<void> {
  const { resolveCodebergToken } = await import("../utils/resolve-token.ts");
  const cbToken = await resolveCodebergToken(config);
  const cb = new CodebergClient(cbToken, config.codeberg.baseUrl);
  log.header("iceberg — Manage Codeberg Repos");

  while (true) {
    const spinner = new Spinner();
    spinner.start("Fetching your Codeberg repos...");
    let repos: CBRepo[] = [];
    try {
      repos = await cb.listUserRepos();
      spinner.stop(`${kleur.bold(String(repos.length))} repos on Codeberg`);
    } catch (err) {
      spinner.fail("Error: " + (err instanceof Error ? err.message : String(err)));
      return;
    }

    if (!repos.length) {
      log.warn("No repos found on Codeberg.");
      p.outro("Nothing to manage.");
      return;
    }

    const action = await p.select({
      message: "What would you like to do?",
      options: [
        { value: "list",    label: "List all repos" },
        { value: "view",    label: "View a repo's details" },
        { value: "edit",    label: "Edit a repo  (description, visibility, default branch)" },
        { value: "topics",  label: "Edit topics/tags" },
        { value: "delete",  label: kleur.red("Delete a repo") },
        { value: "create",  label: "Create a new empty repo" },
        { value: "done",    label: "Back / exit" },
      ],
    });
    if (p.isCancel(action) || action === "done") { p.outro("Done."); return; }

    if (action === "list") {
      log.blank();
      log.table([
        ["Owner:", config.codeberg.username ?? "?"],
        ["URL:",   config.codeberg.baseUrl],
      ]);
      log.blank();
      const col = Math.max(20, ...repos.map((r) => r.full_name.length));
      console.log(kleur.bold("  " + "REPO".padEnd(col) + "  BRANCH         UPDATED"));
      console.log("  " + kleur.gray("─".repeat(col + 36)));
      for (const r of repos) {
        const tags  = [r.private ? kleur.red("priv") : "", r.mirror ? kleur.cyan("mirror") : "", r.fork ? kleur.yellow("fork") : ""].filter(Boolean).join(" ");
        const upd   = r.updated_at ? new Date(r.updated_at).toLocaleDateString() : "?";
        const name  = kleur.bold(r.name).padEnd(col - r.owner.login.length - 1);
        const owner = kleur.gray(r.owner.login + "/");
        console.log("  " + owner + name + "  " + (r.default_branch ?? "").padEnd(14) + "  " + kleur.gray(upd) + (tags ? "  " + tags : ""));
      }
      log.blank();
      continue;
    }

    if (action === "view") {
      const pick = await p.select({
        message: "Select a repo to view:",
        options: repos.map((r) => ({ value: r.full_name, label: repoLine(r), hint: repoHint(r) })),
      });
      if (p.isCancel(pick)) continue;
      const r = repos.find((x) => x.full_name === (pick as string))!;
      log.blank();
      log.table([
        ["Full name:",    r.full_name],
        ["Description:", r.description || kleur.gray("(none)")],
        ["URL:",         r.html_url],
        ["Clone:",       r.clone_url],
        ["SSH:",         r.ssh_url],
        ["Visibility:",  r.private  ? kleur.red("private")   : kleur.green("public")],
        ["Branch:",      r.default_branch],
        ["Mirror:",      r.mirror   ? kleur.cyan("pull mirror enabled") : kleur.gray("no")],
        ["Fork:",        r.fork     ? kleur.yellow("yes") : kleur.gray("no")],
        ["Archived:",    r.archived ? kleur.gray("yes")   : kleur.gray("no")],
        ["Stars:",       String(r.stars_count)],
        ["Forks:",       String(r.forks_count)],
        ["Topics:",      r.topics?.join(", ") || kleur.gray("(none)")],
        ["Updated:",     r.updated_at ? new Date(r.updated_at).toLocaleString() : "?"],
      ]);
      log.blank();
      continue;
    }

    if (action === "edit") {
      const pick = await p.select({
        message: "Select a repo to edit:",
        options: repos.map((r) => ({ value: r.full_name, label: repoLine(r), hint: repoHint(r) })),
      });
      if (p.isCancel(pick)) continue;
      const r = repos.find((x) => x.full_name === (pick as string))!;
      const owner = r.owner.login;
      const name  = r.name;

      const field = await p.select({
        message: `Edit ${kleur.bold(r.full_name)}:`,
        options: [
          { value: "description", label: "Description" },
          { value: "visibility",  label: "Visibility  (public / private)" },
          { value: "rename",      label: "Rename" },
          { value: "archive",     label: r.archived ? "Unarchive" : "Archive" },
          { value: "cancel",      label: "Cancel" },
        ],
      });
      if (p.isCancel(field) || field === "cancel") continue;

      const spinner2 = new Spinner();
      if (field === "description") {
        const desc = await p.text({ message: "New description:", initialValue: r.description ?? "" });
        if (p.isCancel(desc)) continue;
        spinner2.start("Saving...");
        try {
          await cb.updateRepo(owner, name, { description: desc as string });
          spinner.stop(kleur.green("✓ Description updated"));
        } catch (e) {
          spinner2.fail("✗ " + (e instanceof Error ? e.message : String(e)));
        }
      }

      else if (field === "visibility") {
        const vis = await p.select({
          message: "Visibility:",
          options: [
            { value: "false", label: "Public"  },
            { value: "true",  label: "Private" },
          ],
        });
        if (p.isCancel(vis)) continue;
        spinner2.start("Saving...");
        try {
          await cb.updateRepo(owner, name, { private: vis === "true" });
          spinner2.stop(kleur.green(`✓ Now ${vis === "true" ? "private" : "public"}`));
        } catch (e) {
          spinner2.fail("✗ " + (e instanceof Error ? e.message : String(e)));
        }
      }

      else if (field === "rename") {
        const newName = await p.text({
          message:  "New repo name:",
          validate: (v) => (v !== undefined && v.trim().length < 1 ? "Required" : undefined),
        });
        if (p.isCancel(newName)) continue;
        spinner2.start("Renaming...");
        try {
          await cb.updateRepo(owner, name, { name: (newName as string).trim() });
          spinner2.stop(kleur.green(`✓ Renamed to ${newName}`));
        } catch (e) {
          spinner2.fail("✗ " + (e instanceof Error ? e.message : String(e)));
        }
      }

      else if (field === "archive") {
        spinner2.start(r.archived ? "Unarchiving..." : "Archiving...");
        try {
          await cb.updateRepo(owner, name, { archived: !r.archived });
          spinner2.stop(kleur.green(`✓ ${r.archived ? "Unarchived" : "Archived"}`));
        } catch (e) {
          spinner2.fail("✗ " + (e instanceof Error ? e.message : String(e)));
        }
      }
      log.blank();
      continue;
    }

    if (action === "topics") {
      const pick = await p.select({
        message: "Select a repo to edit topics:",
        options: repos.map((r) => ({
          value: r.full_name,
          label: repoLine(r),
          hint: r.topics?.join(", ") || "no topics",
        })),
      });
      if (p.isCancel(pick)) continue;
      const r = repos.find((x) => x.full_name === (pick as string))!;
      const existing = (r.topics ?? []).join(", ");
      const input = await p.text({
        message:     "Topics (comma-separated):",
        initialValue: existing,
        placeholder:  "e.g. rust, cli, tool  (blank = remove all)",
      });
      if (p.isCancel(input)) continue;
      const topics = (input as string).split(",").map((t) => t.trim().toLowerCase()).filter(Boolean);
      const spinner = new Spinner();
      spinner.start("Saving topics...");
      try {
        await cb.updateTopics(r.owner.login, r.name, topics);
        spinner.stop(kleur.green(`✓ Topics updated: ${topics.join(", ") || "(none)"}`));
      } catch (e) {
        spinner.fail("✗ " + (e instanceof Error ? e.message : String(e)));
      }
      continue;
    }

    if (action === "create") {
      const name = await p.text({
        message:  "New repo name:",
        validate: (v) => (v !== undefined && v.trim().length < 1 ? "Required" : undefined),
      });
      if (p.isCancel(name)) continue;
      const desc = await p.text({ message: "Description (optional):", placeholder: "optional" });
      if (p.isCancel(desc)) continue;
      const vis = await p.select({
        message: "Visibility:",
        options: [
          { value: "public",  label: "Public"  },
          { value: "private", label: "Private" },
        ],
      });
      if (p.isCancel(vis)) continue;
      const autoInit = await p.confirm({ message: "Auto-initialize with README?", initialValue: true });

      const spinner2 = new Spinner();
      spinner2.start("Creating...");
      try {
        const created = await cb.createRepo({
          name:        (name as string).trim(),
          description: (desc as string) || "",
          private:     vis === "private",
          auto_init:   !p.isCancel(autoInit) && (autoInit as boolean),
        });
        spinner2.stop(kleur.green(`✓ Created: ${created.html_url}`));
      } catch (e) {
        spinner2.fail("✗ " + (e instanceof Error ? e.message : String(e)));
      }
      continue;
    }

    if (action === "delete") {
      const picks = await p.multiselect<string>({
        message: kleur.red("Select repos to DELETE  (this cannot be undone):"),
        options: repos.map((r) => ({
          value: r.full_name,
          label: repoLine(r),
          hint:  repoHint(r),
        })),
        required: true,
      });
      if (p.isCancel(picks)) continue;
      const toDelete = picks as string[];

      log.blank();
      log.warn(`You are about to permanently delete ${kleur.bold(String(toDelete.length))} repo(s):`);
      for (const n of toDelete) console.log("  " + kleur.red("✗ " + n));
      log.blank();

      const confirm1 = await p.confirm({ message: "Are you sure? This is irreversible.", initialValue: false });
      if (p.isCancel(confirm1) || !confirm1) { log.info("Aborted."); continue; }

      if (toDelete.length > 1) {
        const confirm2 = await p.confirm({
          message: `Type yes to confirm deleting ${toDelete.length} repos (second confirmation):`,
          initialValue: false,
        });
        if (p.isCancel(confirm2) || !confirm2) { log.info("Aborted."); continue; }
      }

      log.blank();
      for (const full of toDelete) {
        const [owner, repoName] = full.split("/") as [string, string];
        const del = new Spinner();
        del.start(`Deleting ${full}...`);
        try {
          await cb.deleteRepo(owner, repoName);
          del.stop(kleur.green(`✓ Deleted: ${full}`));
        } catch (e) {
          del.stop(kleur.red(`✗ Failed: ${full}: ` + (e instanceof Error ? e.message : String(e))));
        }
      }
      log.blank();
      continue;
    }
  }
}

import { readdirSync, readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";

const TEMPLATE_DIR = new URL("../../../.github/ISSUE_TEMPLATE/", import.meta.url);

/**
 * GitHub issue forms need dropdown options to be strings. An unquoted option containing ": " is read by YAML as a
 * one-key map instead, and GitHub then refuses the whole form. This checks the plain-scalar rule without a YAML
 * dependency: every list item under an `options:` key of a dropdown is either quoted or has no ": " in it.
 */
describe("issue form templates", () => {
  const forms = readdirSync(TEMPLATE_DIR).filter((name) => name.endsWith(".yml") && name !== "config.yml");

  it("exist", () => {
    expect(forms.sort()).toEqual(["bug_report.yml", "feature_request.yml"]);
  });

  it.each(forms)("%s keeps every dropdown option a plain string", (name) => {
    const lines = readFileSync(new URL(name, TEMPLATE_DIR), "utf8").split("\n");
    const offenders: string[] = [];
    let inDropdown = false;
    let optionsIndent = -1;
    for (const line of lines) {
      if (/^\s*- type: /.test(line)) {
        inDropdown = /- type: dropdown\s*$/.test(line);
        optionsIndent = -1;
        continue;
      }
      const options = /^(\s*)options:\s*$/.exec(line);
      if (inDropdown && options) {
        optionsIndent = options[1]!.length;
        continue;
      }
      if (optionsIndent < 0) continue;
      const item = /^(\s*)- (.*)$/.exec(line);
      if (!item || item[1]!.length <= optionsIndent) {
        if (line.trim() && !(item && item[1]!.length > optionsIndent)) optionsIndent = -1;
        continue;
      }
      const value = item[2]!.trim();
      const quoted = /^".*"$/.test(value) || /^'.*'$/.test(value);
      if (!quoted && (value.includes(": ") || value.endsWith(":"))) offenders.push(value);
    }
    expect(offenders).toEqual([]);
  });
});

/**
 * The README shows the example files verbatim. The examples are type-checked
 * by npm run lint, and the end-to-end tests run the quickstart, so the README
 * code works as written.
 */
import { readFileSync } from "node:fs";

import { describe, expect, it } from "vitest";

const readme = readFileSync(new URL("../README.md", import.meta.url), "utf8");
const packageJson = JSON.parse(readFileSync(new URL("../package.json", import.meta.url), "utf8")) as {
  version: string;
};

/** The example file from its first import on, without the header comment. */
function exampleCode(name: string): string {
  const text = readFileSync(new URL(`../examples/${name}`, import.meta.url), "utf8");
  return text.slice(text.indexOf("import ")).trimEnd();
}

describe("README", () => {
  it.each(["quickstart.ts", "webhook-handler.ts"])("shows examples/%s as it is", (name) => {
    expect(readme).toContain(`\`\`\`ts\n${exampleCode(name)}\n\`\`\``);
  });

  it("describes the package version", () => {
    expect(readme).toContain(`**${packageJson.version.replace(/\.\d+$/u, ".0")} is a preview (testnet).**`);
  });
});

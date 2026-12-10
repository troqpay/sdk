/**
 * The README shows the example files verbatim. The examples are type-checked
 * by npm run lint, and the end-to-end tests run the quickstart, so the README
 * code works as written.
 */
import { readFileSync } from "node:fs";

import { describe, expect, it } from "vitest";

const readme = readFileSync(new URL("../README.md", import.meta.url), "utf8");

/** The example file from its first import on, without the header comment. */
function exampleCode(name: string): string {
  const text = readFileSync(new URL(`../examples/${name}`, import.meta.url), "utf8");
  return text.slice(text.indexOf("import ")).trimEnd();
}

describe("README", () => {
  it.each(["quickstart.ts", "webhook-handler.ts"])("shows examples/%s as it is", (name) => {
    expect(readme).toContain(`\`\`\`ts\n${exampleCode(name)}\n\`\`\``);
  });

  it("says production is open, and where going live is described", () => {
    expect(readme).toContain("The API is open in production for approved TroqPay accounts");
    expect(readme).toContain("https://docs.troqpay.com/guides/going-live");
    expect(readme).not.toMatch(/is a preview \(testnet\)|Production access is not open yet/u);
  });
});

// Converts the contract (../openapi/openapi.yaml) to JSON for the tests, which
// run inside workerd and validate every response against it.
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";

import yaml from "js-yaml";

const here = dirname(fileURLToPath(import.meta.url));
const source = resolve(here, "../../openapi/openapi.yaml");
const target = resolve(here, "../test/generated/openapi.json");
const document = yaml.load(readFileSync(source, "utf8"));
mkdirSync(dirname(target), { recursive: true });
writeFileSync(target, JSON.stringify(document));
// The shared webhook signature vectors, for the sandbox's own signer.
writeFileSync(
  resolve(dirname(target), "webhook-signature-vectors.json"),
  readFileSync(resolve(here, "../../openapi/webhook-signature-vectors.json"), "utf8"),
);
console.log(`openapi.json: ${Object.keys(document.paths).length} paths`);

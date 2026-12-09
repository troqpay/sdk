/**
 * Starts the offline sandbox once for every end-to-end test. Set
 * TROQPAY_E2E_BASE_URL to run the same tests against another sandbox, such as
 * https://sandbox.troqpay.com.
 */
import type { TestProject } from "vitest/node";

import { startOfflineSandbox } from "./offline-sandbox.js";

declare module "vitest" {
  export interface ProvidedContext {
    /** The sandbox the tests call, without /v1. */
    sandboxUrl: string;
    /** True for the offline sandbox started here, which can reach webhook URLs on this machine. */
    offline: boolean;
  }
}

export default async function setup(project: TestProject): Promise<(() => Promise<void>) | undefined> {
  const external = process.env.TROQPAY_E2E_BASE_URL?.trim();
  if (external) {
    project.provide("sandboxUrl", external);
    project.provide("offline", false);
    return undefined;
  }
  const sandbox = await startOfflineSandbox();
  project.provide("sandboxUrl", sandbox.url);
  project.provide("offline", true);
  return sandbox.stop;
}

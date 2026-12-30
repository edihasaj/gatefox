import { cp } from "node:fs/promises";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

/**
 * Copies this checkout's compiled program to `target`, as an installed release holds it. Compiled tests, type declarations and source
 * maps stay behind: they are nine of ten files in dist, and copying them for every fixture release took tests past their time limits
 * on a busy Mac.
 */
export async function copyRuntime(target: string): Promise<void> {
  const compiled = fileURLToPath(new URL("../", import.meta.url)); const tests = join(compiled, "tests");
  await cp(compiled, target, { recursive: true, filter: source => source !== tests && !/\.(?:d\.ts|map)$/.test(source) });
}

// Guards .github/workflows/gate.yml, the public repository's full gate on a GitHub-hosted runner.
// It keeps the workflow off self-hosted machines, limits it to the owner's own runs, and keeps
// anything sensitive out of its public logs.
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../..");
const text = await readFile(path.join(root, ".github/workflows/gate.yml"), "utf8");
const body = text.split("\n").filter(line => !line.trimStart().startsWith("#")).join("\n");

test("only the owner's pushes to main or production and manual runs trigger it", () => {
  const on = /^on:\n((?: {2}.*\n)+)/m.exec(body)?.[1] ?? "";
  const triggers = [...on.matchAll(/^ {2}([a-z_]+):/gm)].map(match => match[1]);
  assert.deepEqual(triggers, ["push", "workflow_dispatch"]);
  assert.match(on, /^ {4}branches: \[main, production\]$/m);
  assert.doesNotMatch(on, /tags:|paths-ignore|branches-ignore/);
  assert.doesNotMatch(body, /pull_request|issue_comment|workflow_run|repository_dispatch|schedule/);
  assert.match(body, /github\.repository == 'edihasaj\/gatefox'/);
  assert.match(body, /github\.actor == 'edihasaj'/);
  assert.match(body, /github\.triggering_actor == 'edihasaj'/);
});

test("every job runs on a standard GitHub-hosted runner, never a self-hosted machine", () => {
  const runsOn = [...body.matchAll(/^\s+runs-on:\s*(.+)$/gm)].map(match => match[1].trim());
  assert.ok(runsOn.length > 0);
  for (const value of runsOn) assert.equal(value, "ubuntu-24.04-arm");
  assert.doesNotMatch(body, /self-hosted/);
});

test("read-only token, no secrets, no stored credentials and no environment dumps in public logs", () => {
  assert.match(body, /^permissions:\n {2}contents: read\n(?! )/m);
  assert.doesNotMatch(body, /secrets\.|\bwrite\b|id-token/);
  assert.match(body, /persist-credentials: false/);
  assert.doesNotMatch(body, /\b(printenv|env\s*$|set -x|ifconfig|ip addr|hostname|uname -a|cat \/etc)/m);
  for (const use of body.matchAll(/uses:\s*([^\s#]+)/g)) assert.match(use[1], /@[0-9a-f]{40}$/, `pin ${use[1]} to a commit`);
});

import test from "node:test";
import assert from "node:assert/strict";
import { mkdir, mkdtemp, readdir, rm, symlink, utimes, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { sweepStaleStateTemps } from "../state-temp-sweep.js";

test("the service start removes only stale atomic-write leftovers from the state folder", async () => {
  const state = await mkdtemp(join(tmpdir(), "gw-temp-sweep-"));
  try {
    const old = new Date(Date.now() - 2 * 60 * 60 * 1000);
    const file = async (name: string, stale = true) => { await writeFile(join(state, name), "x", { mode: 0o600 }); if (stale) await utimes(join(state, name), old, old); };
    await file("client-token.635b885dba26ab03.tmp");
    await file("service-status.json.a911deefc4eb8b17.tmp");
    await file("desktop-models.json.714cde4a0429ac50.tmp", false); // A writer may still be using it.
    await file("client-token"); await file("service-status.json"); // Real files.
    await file("notes.tmp"); await file("other.ABCDEF0123456789.tmp"); // Not this shape.
    await mkdir(join(state, "folder.0123456789abcdef.tmp"));
    await symlink(join(state, "client-token"), join(state, "link.0123456789abcdef.tmp"));
    assert.equal(await sweepStaleStateTemps(state), 2);
    assert.deepEqual((await readdir(state)).sort(), ["client-token", "desktop-models.json.714cde4a0429ac50.tmp", "folder.0123456789abcdef.tmp",
      "link.0123456789abcdef.tmp", "notes.tmp", "other.ABCDEF0123456789.tmp", "service-status.json"]);
    assert.equal(await sweepStaleStateTemps(join(state, "missing")), 0, "a missing folder is not an error");
  } finally { await rm(state, { recursive: true, force: true }); }
});

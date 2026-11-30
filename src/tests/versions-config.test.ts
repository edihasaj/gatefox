import test from "node:test";
import assert from "node:assert/strict";
import { configArgument } from "../versions.js";

test("a gateway command's --config is read whole, spaces included, and longer flags do not count", () => {
  const managed = "/Users/edi/Library/Application Support/Subscription Gateway/gateway.json";
  assert.equal(configArgument(`node /x/cli.js serve --config ${managed}`), managed);
  assert.equal(configArgument(`node /x/cli.js codex-shim --ssh --config ${managed} --codex /Applications/ChatGPT.app/x -- app-server`), managed);
  assert.equal(configArgument(`node /x/cli.js serve --config=/tmp/gw-fast-8dYMK5/server.json`), "/tmp/gw-fast-8dYMK5/server.json");
  assert.equal(configArgument(`node /x/cli.js codex-shim --config ${managed} -c model="x"`), managed);
  assert.equal(configArgument("native-relay --native-home /n --gateway-config /g.json"), undefined);
  assert.equal(configArgument("node /x/cli.js daemon"), undefined);
});

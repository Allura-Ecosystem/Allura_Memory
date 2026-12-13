import { expect, test } from "bun:test";

// Exercise the standalone operator's exact manifest gate without loading a database
// client, mounting state or adding a test mode to the reviewed executable.
const source = await Bun.file(new URL("./session-policy.js", import.meta.url)).text();
const start = source.indexOf("const n = before.migrations.length;");
const end = source.indexOf("const [roles] =", start);
if (start < 0 || end <= start) throw new Error("missing migration guard");
const gate = source.slice(start, end);

function check(version, changed = 0) {
  const result = Bun.spawnSync([process.execPath, "run", "-"], {
    stdin: Buffer.from(`
      import assert from "node:assert/strict";
      const requireState = assert.ok;
      const make = count => Array.from({length: count}, (_, i) => ({version: i+1, digest: "v"+(i+1)}));
      const before = {migrations: make(${version})};
      if (${changed}) before.migrations[${changed}-1].digest = "changed";
      function readMigrationManifest(...flags) {
        // The image adds 050 and 051 together, followed by optional grants and device lifetime migrations.
        const [semantic, grants, lifetime] = flags.slice(14);
        return make(35 + flags.slice(0, 14).filter(Boolean).length + (semantic ? 2 : 0) + (grants ? 1 : 0) + (lifetime ? 1 : 0));
      }
      ${gate}
    `),
  });
  return result.exitCode;
}

test("session policy accepts supported pilot manifests", () => {
  for (const version of [44, 45, 46, 47, 48, 49, 51, 52, 53]) expect(check(version)).toBe(0);
});

test("session policy rejects incomplete, unknown and altered manifests", () => {
  for (const version of [43, 50, 54]) expect(check(version)).toBe(1);
  for (const version of [51, 52, 53]) expect(check(version, version)).toBe(1);
  expect(check(53, 52)).toBe(1);
});

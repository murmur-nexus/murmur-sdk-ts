import { test } from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { fileURLToPath } from "node:url";

const root = fileURLToPath(new URL("..", import.meta.url));

test("the packed package holds dist without test files", () => {
  const packArgs = ["pack", "--dry-run", "--json", "--ignore-scripts"];
  const npmExecPath = process.env.npm_execpath;
  const stdout =
    npmExecPath !== undefined
      ? execFileSync(process.execPath, [npmExecPath, ...packArgs], { cwd: root, encoding: "utf8" })
      : execFileSync("npm", packArgs, { cwd: root, encoding: "utf8" });
  const result = JSON.parse(stdout) as Array<{ files: Array<{ path: string }> }>;
  const paths = result[0].files.map((f) => f.path);

  for (const p of paths) {
    assert.ok(p === "package.json" || p === "README.md" || p === "LICENSE" || p.startsWith("dist/"), p);
    assert.doesNotMatch(p, /\.test\.|\.testsupport\./);
  }
  for (const target of ["LICENSE", "dist/index.js", "dist/index.d.ts", "dist/a2a/stream.js", "dist/a2a/stream.d.ts"]) {
    assert.ok(paths.includes(target), target);
  }
});

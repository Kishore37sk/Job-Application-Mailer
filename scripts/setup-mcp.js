// Install and build the vendored GSuite MCP server (gsuite-mcp/).
// --ignore-scripts: dependencies are installed without running any package
// lifecycle scripts; the TypeScript build is then run explicitly.

import { execSync } from "node:child_process";
import { existsSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const dir = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..", "gsuite-mcp");
const run = (cmd) => {
  console.log(`> ${cmd}`);
  execSync(cmd, { cwd: dir, stdio: "inherit" });
};

run("npm ci --ignore-scripts");
run("npx tsc");
const out = path.join(dir, "build", "index.js");
if (!existsSync(out)) {
  console.error("Build did not produce build/index.js");
  process.exit(1);
}
console.log(`\nGSuite MCP server built: ${out}`);
console.log("Next: npm run check:mcp");

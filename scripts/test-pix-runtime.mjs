import { readdirSync, readFileSync } from "node:fs";
import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";

const root = new URL("../", import.meta.url);
const runtimeTests = new URL("packages/pix-runtime/test/", root);
const mainTests = new URL("backend/src/main/__tests__/", root);

let failures = 0;
function run(args, cwd) {
  const result = spawnSync(process.execPath, args, { cwd: fileURLToPath(cwd), stdio: "inherit" });
  if (result.error) throw result.error;
  if (result.status !== 0) failures++;
}

function usesNodeTest(file) {
  return /from\s+["']node:test["']/.test(readFileSync(file, "utf8"));
}

function runSuite(dir, cwd) {
  for (const name of readdirSync(dir).filter((file) => file.endsWith(".test.ts")).sort()) {
    const file = new URL(name, dir);
    const path = fileURLToPath(file);
    run(usesNodeTest(file) ? ["--import", "tsx", "--test", path] : ["--import", "tsx", path], cwd);
  }
}

runSuite(runtimeTests, root);
runSuite(mainTests, new URL("backend/", root));
process.exitCode = failures === 0 ? 0 : 1;

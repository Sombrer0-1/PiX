import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { readFileSync, readdirSync } from "node:fs";
import { createRequire } from "node:module";
import { dirname, relative, resolve, sep } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";

const root = fileURLToPath(new URL("../", import.meta.url));
const ts = createRequire(resolve(root, "frontend/package.json"))("typescript");
const load = (path) => JSON.parse(readFileSync(resolve(root, path), "utf8"));
const spec = load("contracts/openapi.json");
const schemas = spec.components.schemas;
const events = load("contracts/events.schema.json");

function sourceImports(directory) {
  const base = resolve(root, directory);
  const imports = [];
  for (const path of readdirSync(base, { recursive: true })) {
    if (!/\.(ts|vue|mjs|js)$/.test(path)) continue;
    const file = resolve(base, path);
    const text = readFileSync(file, "utf8");
    const code = file.endsWith(".vue") ? text.match(/<script[^>]*>([\s\S]*?)<\/script>/)?.[1] ?? "" : text;
    for (const { fileName } of ts.preProcessFile(code, true, true).importedFiles) {
      const target = fileName.startsWith(".")
        ? resolve(dirname(file), fileName)
        : fileName.startsWith("@/") ? resolve(base, "renderer", fileName.slice(2))
        : fileName.startsWith("@shared/") ? resolve(base, "shared", fileName.slice(8)) : undefined;
      imports.push({
        source: relative(root, file).split(sep).join("/"),
        dependency: target ? relative(root, target).split(sep).join("/") : fileName,
      });
    }
  }
  return imports;
}

test("the UI and its tests install without any repository or SDK dependency", () => {
  const manifest = load("frontend/package.json");
  const deps = { ...manifest.dependencies, ...manifest.devDependencies };
  for (const [name, version] of Object.entries(deps)) {
    assert.doesNotMatch(name, /^@earendil-works\//);
    assert.doesNotMatch(version, /^(file|workspace|link):/);
  }
  const imports = sourceImports("frontend/src");
  assert.ok(imports.some(({ source }) => source.endsWith("WorkspacePage.vue")));
  for (const { source, dependency } of imports) {
    if (dependency.startsWith("frontend/src/")) continue;
    if (source.includes("/__tests__/") && dependency.startsWith("node:")) continue;
    const pkg = dependency.split("/").slice(0, dependency.startsWith("@") ? 2 : 1).join("/");
    assert.ok(Object.hasOwn(deps, pkg), source + " crosses the UI boundary via " + dependency);
  }
});

test("the Rust service and engine meet through agent-api in one executable", () => {
  const metadata = JSON.parse(execFileSync("cargo", [
    "metadata", "--format-version", "1", "--no-deps", "--locked", "--manifest-path", "backend/Cargo.toml",
  ], { cwd: root, encoding: "utf8" }));
  const edges = Object.fromEntries(metadata.packages.map((pkg) => [
    pkg.name, pkg.dependencies.filter((dep) => dep.path && dep.kind !== "dev").map((dep) => dep.name).sort(),
  ]));
  assert.deepEqual(edges["agent-api"], []);
  assert.deepEqual(edges.service, ["agent-api", "storage"]);
  assert.deepEqual(edges.storage, ["agent-api"]);
  assert.deepEqual(edges["agent-core"], ["agent-api", "providers", "tools"]);
  assert.deepEqual(edges.providers, ["agent-api"]);
  assert.deepEqual(edges.tools, ["agent-api", "office"]);
  assert.deepEqual(edges.office, []);
  assert.deepEqual(edges["pix-backend"], ["agent-api", "agent-core", "service", "storage"]);
  const binaries = metadata.packages.flatMap((pkg) => pkg.targets.filter((target) => target.kind.includes("bin")));
  assert.deepEqual(binaries.map((target) => target.name), ["pix-backend"]);
});

if (process.env.PIX_CHECK_LEGACY === "1") test("legacy service operations use the agent port, and the agent cannot import the server", () => {
  const shared = /^backend\/src\/shared\/(protocol|fault|web-api)\.js$/;
  const service = sourceImports("backend/src/service");
  assert.ok(service.some(({ dependency }) => dependency === "backend/src/agent/port.js"));
  for (const { source, dependency } of service) {
    assert.ok(dependency.startsWith("backend/src/service/") || dependency.startsWith("node:") ||
      dependency === "backend/src/agent/port.js" || shared.test(dependency), source + " imports " + dependency);
  }
  for (const { source, dependency } of sourceImports("backend/src/agent")) {
    const isSDK = dependency.startsWith("@earendil-works/");
    if (source.endsWith("/port.ts")) assert.equal(isSDK, false, "the public agent port must be SDK-free");
    assert.ok(isSDK || dependency.startsWith("backend/src/agent/") || dependency === "node:fs" ||
      dependency === "backend/src/shared/protocol.js" || dependency === "backend/src/shared/fault.js",
      source + " imports " + dependency);
  }
  for (const { source, dependency } of sourceImports("backend/src")) {
    assert.doesNotMatch(dependency, /^(frontend\/|pix\/|vue$|vuetify$|vite$)/, source);
  }
});

test("HTTP and WebSocket v1 use resolvable schemas, matching command results and distinct event tags", () => {
  function validate(schema) {
    if (!schema || typeof schema !== "object") return;
    if (schema.$ref) {
      assert.match(schema.$ref, /^(?:\.\/openapi\.json)?#\/components\/schemas\/\w+$/);
      assert.ok(schemas[schema.$ref.split("/").at(-1)], schema.$ref);
    }
    if (schema.properties) {
      for (const name of schema.required ?? []) assert.ok(Object.hasOwn(schema.properties, name), name);
    }
    for (const value of Object.values(schema)) validate(value);
  }
  validate(spec);
  validate(events);
  const meta = spec["x-pix"];
  assert.equal(meta.version, 1);
  assert.deepEqual(schemas.ErrorCode.enum, [...meta.httpErrors, ...meta.runErrors]);
  assert.deepEqual(events.oneOf.map((frame) => frame.properties.type.const), ["ready", "run", "refresh"]);
  for (const [name, path] of [["WebCommand", "/api/command"], ["SettingsCommand", "/api/settings"]]) {
    const responses = spec.paths[path].post.responses;
    const results = responses[200].content["application/json"].schema.properties.data.anyOf;
    const seen = new Set();
    for (const entry of schemas[name].oneOf) {
      const command = entry.$ref ? schemas[entry.$ref.split("/").at(-1)] : entry;
      const tag = command.properties.type.const;
      assert.ok(!seen.has(tag), tag);
      seen.add(tag);
      assert.ok(results.some((result) => JSON.stringify(result) === JSON.stringify(command["x-result"])), tag);
    }
  }
});

// Rust embeds openapi.json directly. Only the legacy TS server needs a second generated copy.
// Do not infer optional properties, strings or catch-all objects from unsupported schemas.
import { readFileSync, writeFileSync } from "node:fs";

const load = (name) => JSON.parse(readFileSync(new URL(name, import.meta.url), "utf8"));
const spec = load("./openapi.json");
const events = load("./events.schema.json");
const schemas = spec.components.schemas;
const meta = spec["x-pix"];
const check = process.argv.includes("--check");

function refName(value) {
  const name = value.$ref.split("/").at(-1);
  if (!Object.hasOwn(schemas, name)) throw new Error("Unresolved schema " + value.$ref);
  return name;
}

function declaration(value) {
  if (value.$ref) return refName(value);
  if (Object.hasOwn(value, "const")) return JSON.stringify(value.const);
  if (value.enum) return value.enum.map((option) => JSON.stringify(option)).join(" | ");
  if (value.oneOf || value.anyOf) return (value.oneOf ?? value.anyOf).map(declaration).join(" | ");
  if (value.type === "array") return "Array<" + declaration(value.items) + ">";
  if (value.type === "object") {
    if (value.additionalProperties && !value.properties) return "Record<string, " + declaration(value.additionalProperties) + ">";
    if (!value.properties || value.additionalProperties !== false) throw new Error("Unsupported object shape");
    const fields = Object.entries(value.properties).map(([key, schema]) => {
      const field = value.required?.includes(key) ? key : key + "?";
      return field + ": " + declaration(schema);
    });
    return "{ " + fields.join("; ") + " }";
  }
  if (value.type === "integer") return "number";
  if (["number", "boolean", "string", "null"].includes(value.type)) return value.type;
  if (Object.keys(value).length === 0) return "unknown";
  throw new Error("Unsupported schema " + JSON.stringify(value));
}

const routes = {};
for (const [path, operations] of Object.entries(spec.paths)) {
  for (const { operationId } of Object.values(operations)) routes[operationId] = path;
}
const constants = {
  WEB_TRANSPORT_VERSION: meta.version, SESSION_COOKIE: spec.components.securitySchemes.session.name,
  SENTINEL: meta.sentinel, WEB_API: routes, WEB_LIMITS: meta.limits,
  HTTP_ERROR_CODES: meta.httpErrors, RUN_ERROR_CODES: meta.runErrors,
  ERROR_CODES: schemas.ErrorCode.enum, TERMINAL_PHASES: meta.terminal,
};
const lines = [
  "// Generated from contracts/openapi.json and events.schema.json. Run npm run sync:contracts.",
  ...Object.entries(constants).map(([key, value]) => "export const " + key + " = " + JSON.stringify(value, null, 2) + " as const;"),
  "",
];
for (const [name, schema] of Object.entries({ ...schemas, WebFrame: events })) {
  const type = schema.oneOf ? "\n  | " + schema.oneOf.map(declaration).join("\n  | ") : " " + declaration(schema);
  lines.push("export type " + name + " =" + type + ";");
}
for (const [name, commands] of [["Command", "WebCommand"], ["Settings", "SettingsCommand"]]) {
  lines.push("", "type " + name + "Results = {");
  for (const variant of schemas[commands].oneOf) {
    const command = variant.$ref ? schemas[refName(variant)] : variant;
    lines.push("  " + command.properties.type.const + ": " + declaration(command["x-result"]) + ";");
  }
  lines.push("};", 'export type ' + name + 'Data<C extends ' + commands + '> = ' + name + 'Results[C["type"]];');
}
lines.push("", "export type WebSuccess<T> = { success: true; data: T };", "export type WebResult<T> = WebSuccess<T> | WebFailure;", "");
const source = lines.join("\n");
for (const project of process.argv.includes("--legacy") ? ["frontend", "backend"] : ["frontend"]) {
  const target = new URL("../" + project + "/src/shared/protocol.ts", import.meta.url);
  if (!check) writeFileSync(target, source);
  else if (readFileSync(target, "utf8").replaceAll("\r\n", "\n") !== source) {
    throw new Error(project + " protocol is stale. Run npm run sync:contracts.");
  }
}

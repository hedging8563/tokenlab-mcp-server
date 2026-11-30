#!/usr/bin/env node

import { createHash } from "node:crypto";
import { readFile, writeFile } from "node:fs/promises";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";

import {
  findProviderIncompatibleLiterals,
  projectToolInputSchema,
  schemaBytes,
  schemaDepth,
  TOOL_SCHEMA_MODES,
  withDraft07
} from "../src/tool-schema.js";

const root = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const argv = process.argv.slice(2);
const args = new Map();
for (let index = 0; index < argv.length; index += 1) {
  if (!argv[index].startsWith("--") || argv[index] === "--check") continue;
  args.set(argv[index], argv[index + 1]);
  index += 1;
}

const sourcePath = resolve(root, args.get("--source") || "contract/openapi.json");
const overlayPath = resolve(root, args.get("--overlay") || "contract/mcp-overlay.json");
const outputPath = resolve(root, args.get("--output") || "generated/tools.json");
const publicOutputPath = resolve(root, args.get("--public-output") || "generated/public-contract.json");
const readmePath = resolve(root, args.get("--readme") || "README.md");
const installPath = resolve(root, args.get("--install") || "llms-install.md");
const check = argv.includes("--check");

const [sourceText, overlayText, packageText, serverText, readmeText, installText] = await Promise.all([
  readFile(sourcePath, "utf8"),
  readFile(overlayPath, "utf8"),
  readFile(resolve(root, "package.json"), "utf8"),
  readFile(resolve(root, "server.json"), "utf8"),
  readFile(readmePath, "utf8"),
  readFile(installPath, "utf8")
]);
const spec = JSON.parse(sourceText);
const overlay = JSON.parse(overlayText);
const packageJson = JSON.parse(packageText);
const serverJson = JSON.parse(serverText);

if (packageJson.version !== serverJson.version) {
  throw new Error(`Package version ${packageJson.version} does not match server.json ${serverJson.version}`);
}
for (const registryPackage of serverJson.packages || []) {
  if (registryPackage.identifier === packageJson.name && registryPackage.version !== packageJson.version) {
    throw new Error(`Registry package version ${registryPackage.version} does not match package ${packageJson.version}`);
  }
}

function snakeCase(value) {
  return value
    .replace(/([a-z0-9])([A-Z])/g, "$1_$2")
    .replace(/([A-Za-z])(\d+)/g, "$1_$2")
    .replace(/[^A-Za-z0-9]+/g, "_")
    .replace(/^_+|_+$/g, "")
    .toLowerCase();
}

function getByPointer(pointer) {
  return pointer
    .replace(/^#\//, "")
    .split("/")
    .map((part) => part.replace(/~1/g, "/").replace(/~0/g, "~"))
    .reduce((value, key) => value?.[key], spec);
}

function normalizeSchema(value, stack = []) {
  if (Array.isArray(value)) return value.map((entry) => normalizeSchema(entry, stack));
  if (!value || typeof value !== "object") return value;

  if (value.$ref) {
    if (stack.includes(value.$ref)) {
      return { type: "object", additionalProperties: true };
    }
    const target = getByPointer(value.$ref);
    if (!target) throw new Error(`Unresolved OpenAPI reference: ${value.$ref}`);
    const { $ref, ...rest } = value;
    return {
      ...normalizeSchema(target, [...stack, value.$ref]),
      ...normalizeSchema(rest, stack)
    };
  }

  const normalized = {};
  for (const [key, entry] of Object.entries(value)) {
    if (["example", "examples", "xml", "discriminator", "deprecated", "readOnly", "writeOnly"].includes(key)) continue;
    normalized[key] = normalizeSchema(entry, stack);
  }

  if (normalized.nullable === true) {
    delete normalized.nullable;
    return { anyOf: [normalized, { type: "null" }] };
  }

  return normalized;
}

function operationIndex() {
  const operations = new Map();
  for (const [path, pathItem] of Object.entries(spec.paths || {})) {
    for (const [method, operation] of Object.entries(pathItem)) {
      if (!["get", "post", "put", "patch", "delete"].includes(method)) continue;
      if (!operation.operationId) throw new Error(`${method.toUpperCase()} ${path} has no operationId`);
      if (operations.has(operation.operationId)) throw new Error(`Duplicate operationId: ${operation.operationId}`);
      operations.set(operation.operationId, { path, pathItem, method: method.toUpperCase(), operation });
    }
  }
  return operations;
}

const operations = operationIndex();
const profileEntries = Object.entries(overlay.profiles);
const publicAuth = new Set(overlay.public_auth_operations || []);

for (const [profileName, profile] of profileEntries) {
  if (!TOOL_SCHEMA_MODES.includes(profile.schema_mode)) {
    throw new Error(
      `${profileName} MCP profile schema_mode must be ${TOOL_SCHEMA_MODES.join(" or ")}`
    );
  }
  for (const [name, value] of Object.entries(profile.compatibility_budget || {})) {
    if (!Number.isInteger(value) || value <= 0) {
      throw new Error(`${profileName} MCP compatibility budget ${name} must be a positive integer`);
    }
  }
  for (const operationId of profile.operations || []) {
    if (!operations.has(operationId)) {
      throw new Error(`${profileName} MCP operation is missing from OpenAPI: ${operationId}`);
    }
  }
}
for (const [operationId, variants] of Object.entries(overlay.operation_variants || {})) {
  if (!operations.has(operationId)) {
    throw new Error(`MCP operation variants reference an operation missing from OpenAPI: ${operationId}`);
  }
  if (!Array.isArray(variants) || variants.length === 0) {
    throw new Error(`MCP operation variants for ${operationId} must be a non-empty array`);
  }
  for (const variant of variants) {
    if (!variant.tool_name) throw new Error(`MCP operation variant for ${operationId} is missing tool_name`);
  }
}

function operationProfiles(operationId, tags) {
  return profileEntries
    .filter(([, profile]) => {
      if ((profile.exclude_operations || []).includes(operationId)) return false;
      if ((profile.operations || []).includes(operationId)) return true;
      return tags.some((tag) => (profile.include_tags || []).includes(tag));
    })
    .map(([profileName]) => profileName);
}

function chooseContentTypes(operationId, operation, override) {
  const available = Object.keys(operation.requestBody?.content || {});
  if (available.length === 0) return [null];
  if (override.all_content_types) return available;
  if (override.content_type) {
    if (!available.includes(override.content_type)) {
      throw new Error(`${operationId} does not declare ${override.content_type}`);
    }
    return [override.content_type];
  }
  return [available.includes("application/json") ? "application/json" : available[0]];
}

function requestSchemaForOverride(operationId, media, override) {
  if (!override.request_schema) return media.schema || { type: "object", additionalProperties: true };
  if (typeof override.request_schema === "string") {
    if (!override.request_schema.startsWith("#/")) {
      throw new Error(`${operationId} request_schema must be a local OpenAPI reference`);
    }
    if (!getByPointer(override.request_schema)) {
      throw new Error(`${operationId} request_schema does not resolve: ${override.request_schema}`);
    }
    return { $ref: override.request_schema };
  }
  if (typeof override.request_schema !== "object" || Array.isArray(override.request_schema)) {
    throw new Error(`${operationId} request_schema must be an object or local OpenAPI reference`);
  }
  return override.request_schema;
}

function buildInputSchema(operationId, pathItem, operation, contentType, override) {
  const properties = {};
  const required = [];
  const bindings = { path: [], query: [], header: [], body: [], files: [] };
  const parameters = [...(pathItem.parameters || []), ...(operation.parameters || [])]
    .map((parameter) => normalizeSchema(parameter));

  for (const parameter of parameters) {
    if (!["path", "query", "header"].includes(parameter.in)) continue;
    if (properties[parameter.name]) throw new Error(`Duplicate MCP argument: ${parameter.name}`);
    properties[parameter.name] = {
      ...normalizeSchema(parameter.schema || { type: "string" }),
      ...(parameter.description ? { description: parameter.description } : {})
    };
    bindings[parameter.in].push(parameter.name);
    if (parameter.required) required.push(parameter.name);
  }

  if (contentType) {
    const media = operation.requestBody.content[contentType];
    const bodySchema = normalizeSchema(requestSchemaForOverride(operationId, media, override));
    if (bodySchema.type === "object" || bodySchema.properties) {
      for (const [name, schema] of Object.entries(bodySchema.properties || {})) {
        if (properties[name]) throw new Error(`MCP argument collision for ${operation.operationId}: ${name}`);
        const property = structuredClone(schema);
        const binaryNodes = [];
        const visit = (value) => {
          if (Array.isArray(value)) {
            value.forEach(visit);
            return;
          }
          if (!value || typeof value !== "object") return;
          if (value.format === "binary") {
            delete value.format;
            value.type = "string";
            binaryNodes.push(value);
          }
          Object.values(value).forEach(visit);
        };
        visit(property);
        if (binaryNodes.length > 0) {
          property.description = `${property.description ? `${property.description} ` : ""}Pass local file path${binaryNodes.length > 1 || property.type === "array" ? "s" : ""}.`;
          bindings.files.push(name);
        }
        properties[name] = property;
        bindings.body.push(name);
      }
      for (const name of bodySchema.required || []) required.push(name);
    } else {
      properties.body = bodySchema;
      bindings.body.push("body");
      if (operation.requestBody.required) required.push("body");
    }
  }

  return {
    schema: withDraft07({
      type: "object",
      properties,
      ...(required.length > 0 ? { required: [...new Set(required)] } : {}),
      additionalProperties: false
    }),
    bindings
  };
}

function applyInputOverrides(schema, bindings, override) {
  for (const name of override.omit_arguments || []) {
    if (!schema.properties[name]) throw new Error(`Cannot omit unknown MCP argument: ${name}`);
    delete schema.properties[name];
    if (schema.required) schema.required = schema.required.filter((entry) => entry !== name);
    for (const binding of Object.values(bindings)) {
      const index = binding.indexOf(name);
      if (index >= 0) binding.splice(index, 1);
    }
  }
  for (const [name, patch] of Object.entries(override.input_property_overrides || {})) {
    if (!schema.properties[name]) throw new Error(`Cannot override unknown MCP argument: ${name}`);
    // A null value in the overlay removes that keyword from the property.
    schema.properties[name] = Object.fromEntries(
      Object.entries({ ...schema.properties[name], ...patch }).filter(([, value]) => value !== null)
    );
  }
  for (const [name, value] of Object.entries(override.default_arguments || {})) {
    if (!schema.properties[name]) throw new Error(`Cannot default unknown MCP argument: ${name}`);
    const property = schema.properties[name];
    if (Array.isArray(property.enum) && !property.enum.includes(value)) {
      throw new Error(`Default MCP argument ${name} is outside its enum`);
    }
    if (Object.hasOwn(property, "const") && property.const !== value) {
      throw new Error(`Default MCP argument ${name} does not match its const value`);
    }
    schema.properties[name] = { ...schema.properties[name], default: value };
  }
  for (const [name, value] of Object.entries(override.fixed_arguments || {})) {
    const property = schema.properties[name];
    if (!property) throw new Error(`Cannot fix unknown MCP argument: ${name}`);
    if (Array.isArray(property.enum) && !property.enum.includes(value)) {
      throw new Error(`Fixed MCP argument ${name} is outside its enum`);
    }
    if (Object.hasOwn(property, "const") && property.const !== value) {
      throw new Error(`Fixed MCP argument ${name} does not match its const value`);
    }
    delete schema.properties[name];
    if (schema.required) schema.required = schema.required.filter((entry) => entry !== name);
  }
}

const MCP_PROPERTY_NAME_PATTERN = /^[a-zA-Z0-9_.-]{1,64}$/;

function assertMcpPropertyNames(value, context) {
  if (Array.isArray(value)) {
    value.forEach((entry, index) => assertMcpPropertyNames(entry, `${context}[${index}]`));
    return;
  }
  if (!value || typeof value !== "object") return;

  if (value.properties && typeof value.properties === "object" && !Array.isArray(value.properties)) {
    for (const [name, property] of Object.entries(value.properties)) {
      if (!MCP_PROPERTY_NAME_PATTERN.test(name)) {
        throw new Error(`${context} has an invalid MCP property name: ${JSON.stringify(name)}`);
      }
      assertMcpPropertyNames(property, `${context}.properties.${name}`);
    }
  }

  for (const [key, entry] of Object.entries(value)) {
    if (key === "properties") continue;
    assertMcpPropertyNames(entry, `${context}.${key}`);
  }
}

function mergeOperationOverride(base, variant) {
  return {
    ...base,
    ...variant,
    input_property_overrides: {
      ...(base.input_property_overrides || {}),
      ...(variant.input_property_overrides || {})
    },
    default_arguments: {
      ...(base.default_arguments || {}),
      ...(variant.default_arguments || {})
    },
    fixed_arguments: {
      ...(base.fixed_arguments || {}),
      ...(variant.fixed_arguments || {})
    },
    annotations: {
      ...(base.annotations || {}),
      ...(variant.annotations || {})
    }
  };
}

function annotations(method) {
  return {
    readOnlyHint: method === "GET",
    destructiveHint: ["PUT", "PATCH", "DELETE"].includes(method),
    idempotentHint: ["GET", "PUT", "DELETE"].includes(method),
    openWorldHint: true
  };
}

const tools = [];
for (const [operationId, indexed] of operations) {
  const tags = indexed.operation.tags || [];
  const profiles = operationProfiles(operationId, tags);
  if (profiles.length === 0) continue;

  const baseOverride = overlay.operation_overrides[operationId] || {};
  const configurations = [
    baseOverride,
    ...(overlay.operation_variants?.[operationId] || []).map((variant) => mergeOperationOverride(baseOverride, variant))
  ];
  for (const override of configurations) {
    const contentTypes = chooseContentTypes(operationId, indexed.operation, override);
    for (const contentType of contentTypes) {
      const suffix = contentTypes.length > 1 && contentType !== "application/json"
        ? `_${contentType.split("/").at(-1).replace(/[^A-Za-z0-9]+/g, "_")}`
        : "";
      const toolName = override.tool_names_by_content_type?.[contentType]
        || `${override.tool_name || snakeCase(operationId)}${suffix}`;
      const { schema, bindings } = buildInputSchema(operationId, indexed.pathItem, indexed.operation, contentType, override);
      const contentTypeOmissions = override.omit_arguments_by_content_type?.[contentType] || [];
      applyInputOverrides(schema, bindings, {
        ...override,
        omit_arguments: [...(override.omit_arguments || []), ...contentTypeOmissions],
        input_property_overrides: {
          ...(override.input_property_overrides || {}),
          ...(override.input_property_overrides_by_content_type?.[contentType] || {})
        }
      });
      assertMcpPropertyNames(schema, `${toolName}.input_schema`);
      const description = override.description || [indexed.operation.description || indexed.operation.summary]
        .filter(Boolean)
        .join(" ")
        .replace(/\s+/g, " ")
        .trim();
      const defaultArguments = {
        ...(override.default_arguments || {}),
        ...(override.fixed_arguments || {})
      };

      tools.push({
        name: toolName,
        title: override.title || indexed.operation.summary?.replace(/\s+/g, " ").trim() || toolName,
        operation_id: operationId,
        method: indexed.method,
        path: indexed.path,
        content_type: contentType,
        auth: (indexed.operation.security || spec.security || []).some((requirement) => Object.hasOwn(requirement, "ManagementTokenAuth"))
          ? "management" : publicAuth.has(operationId) ? "optional" : "required",
        tags,
        profiles,
        description,
        input_schema: schema,
        bindings,
        ...(Object.keys(defaultArguments).length > 0 ? { default_arguments: defaultArguments } : {}),
        annotations: { ...annotations(indexed.method), ...(override.annotations || {}) },
        ...(override.task ? { task: override.task } : {})
      });
    }
  }
}

tools.sort((left, right) => left.name.localeCompare(right.name));
const duplicateNames = tools.filter((tool, index) => tools.findIndex((candidate) => candidate.name === tool.name) !== index);
if (duplicateNames.length > 0) throw new Error(`Duplicate MCP tool names: ${duplicateNames.map((tool) => tool.name).join(", ")}`);

const profileConfig = Object.fromEntries(profileEntries.map(([profileName, profile]) => [
  profileName,
  {
    schema_mode: profile.schema_mode,
    compatibility_budget: profile.compatibility_budget
  }
]));
const profileMetrics = Object.fromEntries(profileEntries.map(([profileName, profile]) => {
  const activeTools = tools.filter((tool) => tool.profiles.includes(profileName));
  const projectedSchemas = activeTools.map((tool) => ({
    name: tool.name,
    schema: projectToolInputSchema(tool.input_schema, profile.schema_mode)
  }));
  const literalFindings = projectedSchemas.flatMap(({ name, schema }) => (
    findProviderIncompatibleLiterals(schema).map((finding) => ({ tool: name, ...finding }))
  ));
  if (literalFindings.length > 0) {
    const first = literalFindings[0];
    throw new Error(
      `${profileName} MCP profile exposes provider-incompatible ${first.keyword} at ${first.tool}${first.path.slice(1)}`
    );
  }

  const metrics = {
    endpoint_tools: activeTools.length,
    input_schema_bytes: projectedSchemas.reduce((total, entry) => total + schemaBytes(entry.schema), 0),
    max_input_schema_depth: Math.max(...projectedSchemas.map((entry) => schemaDepth(entry.schema)), 0)
  };
  const budget = profile.compatibility_budget || {};
  const violations = [
    ["max_endpoint_tools", metrics.endpoint_tools],
    ["max_input_schema_bytes", metrics.input_schema_bytes],
    ["max_input_schema_depth", metrics.max_input_schema_depth]
  ].filter(([name, value]) => budget[name] && value > budget[name]);
  if (violations.length > 0) {
    throw new Error(
      `${profileName} MCP compatibility budget exceeded: ${violations.map(([name, value]) => `${name}=${value} > ${budget[name]}`).join(", ")}`
    );
  }
  return [profileName, metrics];
}));

const manifest = {
  schema_version: 1,
  generated_at: null,
  source: {
    url: overlay.openapi_url,
    openapi: spec.openapi,
    title: spec.info?.title,
    version: spec.info?.version,
    sha256: createHash("sha256").update(sourceText).digest("hex")
  },
  default_profile: overlay.default_profile,
  profiles: Object.keys(overlay.profiles),
  profile_config: profileConfig,
  profile_metrics: profileMetrics,
  tool_count: tools.length,
  tools
};
const output = `${JSON.stringify(manifest, null, 2)}\n`;

const publicConfig = overlay.public_contract;
if (!publicConfig) throw new Error("MCP overlay is missing public_contract");

const profileNames = new Set(manifest.profiles);
const generatedToolNames = new Set(tools.map((tool) => tool.name));
const compositeTools = publicConfig.composite_tools || [];
for (const tool of compositeTools) {
  if (generatedToolNames.has(tool.name)) throw new Error(`Composite tool duplicates generated tool: ${tool.name}`);
  for (const profile of tool.profiles || []) {
    if (!profileNames.has(profile)) throw new Error(`Composite tool ${tool.name} references unknown profile ${profile}`);
  }
}

const liveModelContract = publicConfig.live_model_contract;
if (!liveModelContract || liveModelContract.tool !== "get_model" || liveModelContract.endpoint !== "/v1/models/{model}") {
  throw new Error("MCP public contract must use get_model as its live model-contract source");
}
if (!Array.isArray(liveModelContract.fields) || liveModelContract.fields.length === 0) {
  throw new Error("MCP live model contract must list its public fields");
}
if (new Set(liveModelContract.fields).size !== liveModelContract.fields.length) {
  throw new Error("MCP live model contract fields contain duplicates");
}

const profiles = Object.fromEntries(profileEntries.map(([profileName]) => {
  const endpointTools = tools.filter((tool) => tool.profiles.includes(profileName)).map((tool) => tool.name);
  const composite = compositeTools.filter((tool) => tool.profiles.includes(profileName)).map((tool) => tool.name);
  return [profileName, {
    is_default: profileName === overlay.default_profile,
    schema_mode: manifest.profile_config[profileName].schema_mode,
    endpoint_tools: endpointTools.length,
    composite_tools: composite.length,
    total_tools: endpointTools.length + composite.length,
    input_schema_bytes: manifest.profile_metrics[profileName].input_schema_bytes,
    max_input_schema_depth: manifest.profile_metrics[profileName].max_input_schema_depth,
    tool_names: [...endpointTools, ...composite].sort()
  }];
}));

const coreToolNames = new Set(profiles.core?.tool_names || []);
const layerToolNames = [];
const coreToolLayers = (publicConfig.core_tool_layers || []).map((layer) => {
  const toolNames = layer.tool_rows.flat();
  for (const toolName of toolNames) {
    if (!coreToolNames.has(toolName)) throw new Error(`Core layer ${layer.id} references unknown tool ${toolName}`);
    if (layerToolNames.includes(toolName)) throw new Error(`Core tool ${toolName} appears in more than one public layer`);
    layerToolNames.push(toolName);
  }
  return { ...layer, tool_count: toolNames.length };
});
const missingLayerTools = [...coreToolNames].filter((toolName) => !layerToolNames.includes(toolName));
if (missingLayerTools.length > 0) {
  throw new Error(`Core public layers are missing tools: ${missingLayerTools.join(", ")}`);
}

const repositoryUrl = packageJson.repository?.url
  ?.replace(/^git\+/, "")
  .replace(/\.git$/, "");
const publicContract = {
  schema_version: 1,
  generated_at: null,
  asset: {
    id: "tokenlab-mcp-server",
    name: packageJson.name,
    title: serverJson.title,
    version: packageJson.version,
    registry_name: packageJson.mcpName,
    source_url: repositoryUrl,
    landing_url: publicConfig.landing_url,
    docs_url: publicConfig.docs_url,
    recommended_client_name: publicConfig.recommended_client_name,
    transport: "stdio",
    command: "npx",
    args: ["-y", packageJson.name],
    api_key_environment_variable: "TOKENLAB_API_KEY",
    management_token_environment_variable: "TOKENLAB_MANAGEMENT_TOKEN",
    tool_profile_environment_variable: "TOKENLAB_MCP_TOOL_PROFILE",
    tool_schema_mode_environment_variable: "TOKENLAB_MCP_SCHEMA_MODE"
  },
  source: {
    ...manifest.source,
    tool_manifest_sha256: createHash("sha256").update(output).digest("hex")
  },
  profiles,
  core_tool_layers: coreToolLayers,
  features: {
    structured_content: true,
    tool_annotations: true,
    live_model_contract: liveModelContract,
    composite_tools: compositeTools,
    async_delivery_tools: tools.filter((tool) => tool.task).map((tool) => tool.name),
    resources: publicConfig.resources || [],
    prompts: publicConfig.prompts || []
  }
};
const publicOutput = `${JSON.stringify(publicContract, null, 2)}\n`;

function replaceProjection(text, pattern, replacement, label) {
  if (!pattern.test(text)) throw new Error(`Cannot synchronize ${label}`);
  return text.replace(pattern, replacement);
}

const catalogProfile = publicContract.profiles.catalog;
const coreProfile = publicContract.profiles.core;
const fullProfile = publicContract.profiles.full;
let synchronizedReadme = replaceProjection(
  readmeText,
  /Version \d+\.\d+\.\d+ generates \d+ endpoint tools/,
  `Version ${packageJson.version} generates ${tools.length} endpoint tools`,
  "README manifest tool count"
);
synchronizedReadme = replaceProjection(
  synchronizedReadme,
  /the full profile returns \d+ tools/,
  `the full profile returns ${fullProfile.total_tools} tools`,
  "README full profile total"
);
synchronizedReadme = replaceProjection(
  synchronizedReadme,
  /\| `catalog` \| \d+ \| \d+ \|/,
  `| \`catalog\` | ${catalogProfile.endpoint_tools} | ${catalogProfile.total_tools} |`,
  "README catalog profile counts"
);
synchronizedReadme = replaceProjection(
  synchronizedReadme,
  /\| `core` \(default\) \| \d+ \| \d+ \|/,
  `| \`core\` (default) | ${coreProfile.endpoint_tools} | ${coreProfile.total_tools} |`,
  "README core profile counts"
);
synchronizedReadme = replaceProjection(
  synchronizedReadme,
  /\| `full` \| \d+ \| \d+ \|/,
  `| \`full\` | ${fullProfile.endpoint_tools} | ${fullProfile.total_tools} |`,
  "README full profile counts"
);
synchronizedReadme = replaceProjection(
  synchronizedReadme,
  /producing totals of \d+, \d+, and \d+ tools/,
  `producing totals of ${catalogProfile.total_tools}, ${coreProfile.total_tools}, and ${fullProfile.total_tools} tools`,
  "README profile totals"
);
const coreBudget = profileConfig.core.compatibility_budget;
const fullBudget = profileConfig.full.compatibility_budget;
const kilobytes = (bytes) => `${bytes / 1000} KB`;
synchronizedReadme = replaceProjection(
  synchronizedReadme,
  /Compatibility budgets keep `core` at no more than [^.]+ for the complete `tools\/list` response\. Tests also run the full profile through the Google AI SDK version used by the observed OpenCode\/Gemini failure[^.]*\./,
  `Compatibility budgets keep \`core\` at no more than ${kilobytes(coreBudget.max_tools_list_bytes)} and depth ${coreBudget.max_input_schema_depth}, and \`full\` at no more than ${kilobytes(fullBudget.max_tools_list_bytes)} and depth ${fullBudget.max_input_schema_depth} for the complete \`tools/list\` response. Tests also run the full profile through the Google AI SDK version used by the observed OpenCode/Gemini failure and keep its function declarations within ${kilobytes(fullBudget.max_gemini_declarations_bytes)}.`,
  "README compatibility budgets"
);
const synchronizedInstall = replaceProjection(
  installText,
  /The default `core` profile exposes \d+ tools, and `full` exposes \d+\./,
  `The default \`core\` profile exposes ${coreProfile.total_tools} tools, and \`full\` exposes ${fullProfile.total_tools}.`,
  "install profile totals"
);

if (check) {
  const [existing, existingPublic] = await Promise.all([
    readFile(outputPath, "utf8"),
    readFile(publicOutputPath, "utf8")
  ]);
  if (
    existing !== output
    || existingPublic !== publicOutput
    || readmeText !== synchronizedReadme
    || installText !== synchronizedInstall
  ) {
    console.error("Generated MCP contract or documentation projection is stale. Run npm run contract:generate.");
    process.exit(1);
  }
  console.log(`[contract] PASS (${tools.length} generated tools, ${Object.keys(profiles).length} profiles)`);
} else {
  await Promise.all([
    writeFile(outputPath, output),
    writeFile(publicOutputPath, publicOutput),
    writeFile(readmePath, synchronizedReadme),
    writeFile(installPath, synchronizedInstall)
  ]);
  console.log(`[contract] generated ${tools.length} tools and public projection`);
}

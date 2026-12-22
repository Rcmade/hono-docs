// src/utils/requestBody.ts
import { buildSchema } from "./buildSchema";
import { resolveValidatorSchema } from "../schema-resolver/index";
import { logger } from "./logger";
import type { OpenAPIV3 } from "openapi-types";
import type { Project, Type, TypeChecker, Node } from "ts-morph";
import type { CacheManager } from "../cache/index";
import type { OpenAPIVersionAdapter } from "../openapi/adapter";
import { v30Adapter } from "../openapi/adapters/v3-0";

import { MUTATING_METHODS } from "./constants";

export interface GenRequestBodyOptions {
  type: Type;
  typeChecker: TypeChecker;
  contextNode: Node;
  routePath?: string;
  /** Explicit display route path for logger registration and output buffering. */
  displayPath?: string;
  method?: string;
  project?: Project;
  rootPath?: string;
  cacheManager?: CacheManager;
  /** Version adapter for nullable and schema transforms. Defaults to 3.0. */
  adapter?: OpenAPIVersionAdapter;
}

type Schema = OpenAPIV3.SchemaObject | OpenAPIV3.ReferenceObject | boolean;
type EmptyObjectResult = true | false | "unknown";

function hasKnownKeyword(schema: Schema): boolean {
  if (schema === null || typeof schema !== "object" || "$ref" in schema) {
    return false;
  }

  const raw = schema as unknown as Record<string, unknown>;
  return (
    schema.type !== undefined ||
    "properties" in raw ||
    "additionalProperties" in raw ||
    "required" in raw ||
    "minProperties" in raw ||
    "not" in raw ||
    "if" in raw ||
    "const" in raw ||
    "enum" in raw ||
    ["allOf", "anyOf", "oneOf"].some((key) => Array.isArray(raw[key]))
  );
}

function isEmptyObject(value: unknown): boolean {
  return (
    value !== null &&
    typeof value === "object" &&
    !Array.isArray(value) &&
    Object.keys(value).length === 0
  );
}

function acceptsEmptyObject(schema: Schema, depth = 0): EmptyObjectResult {
  if (schema === true) return true;
  if (schema === false) return false;
  if (
    depth > 40 ||
    schema === null ||
    typeof schema !== "object" ||
    "$ref" in schema
  ) {
    return "unknown";
  }
  if (!hasKnownKeyword(schema)) return "unknown";

  let uncertain = false;
  const raw = schema as unknown as Record<string, unknown>;
  const types = Array.isArray(schema.type)
    ? schema.type
    : schema.type
      ? [schema.type]
      : [];
  if (types.length > 0 && !types.includes("object")) return false;

  if ("const" in raw && !isEmptyObject(raw.const)) return false;
  if (Array.isArray(schema.enum) && !schema.enum.some(isEmptyObject)) {
    return false;
  }
  if (Array.isArray(schema.required) && schema.required.length > 0) return false;
  if (typeof schema.minProperties === "number" && schema.minProperties > 0) {
    return false;
  }

  if (schema.not !== undefined) {
    const result = acceptsEmptyObject(schema.not, depth + 1);
    if (result === true) return false;
    if (result === "unknown") uncertain = true;
  }

  if (Array.isArray(schema.allOf)) {
    if (schema.allOf.length === 0) uncertain = true;
    for (const member of schema.allOf) {
      const result = acceptsEmptyObject(member, depth + 1);
      if (result === false) return false;
      if (result === "unknown") uncertain = true;
    }
  }

  if (Array.isArray(schema.anyOf)) {
    let accepted = false;
    let unknown = false;
    for (const member of schema.anyOf) {
      const result = acceptsEmptyObject(member, depth + 1);
      if (result === true) accepted = true;
      else if (result === "unknown") unknown = true;
    }
    if (!accepted) {
      if (unknown) uncertain = true;
      else return false;
    }
  }

  if (Array.isArray(schema.oneOf)) {
    let matches = 0;
    let unknown = false;
    for (const member of schema.oneOf) {
      const result = acceptsEmptyObject(member, depth + 1);
      if (result === true) matches++;
      else if (result === "unknown") unknown = true;
    }
    if (matches > 1) return false;
    if (unknown) uncertain = true;
    else if (matches !== 1) return false;
  }

  if (raw.if !== undefined) {
    const condition = acceptsEmptyObject(raw.if as Schema, depth + 1);
    if (condition === "unknown") {
      uncertain = true;
    } else {
      const branch = condition
        ? (raw.then as Schema | undefined)
        : (raw.else as Schema | undefined);
      if (branch !== undefined) {
        const result = acceptsEmptyObject(branch, depth + 1);
        if (result === false) return false;
        if (result === "unknown") uncertain = true;
      }
    }
  }

  return uncertain ? "unknown" : true;
}

export function schemaRequiresBody(schema: Schema): boolean {
  if (schema === true) return false;
  if (schema === false) return true;
  if (schema !== null && typeof schema === "object" && "$ref" in schema) {
    return true;
  }

  // Unknown schemas remain conservatively required; only definite acceptance
  // allows an optional body.
  return !hasKnownKeyword(schema) || acceptsEmptyObject(schema) !== true;
}

export async function genRequestBody(
  options: GenRequestBodyOptions,
): Promise<OpenAPIV3.RequestBodyObject | null> {
  const {
    type,
    typeChecker,
    contextNode,
    routePath,
    displayPath,
    method,
    project,
    rootPath,
    cacheManager,
    adapter = v30Adapter,
  } = options;
  const logPath = displayPath || routePath;
  const inpProp = type.getProperty("input");
  const inp = inpProp
    ? typeChecker.getTypeOfSymbolAtLocation(inpProp, contextNode)
    : null;

  const content: { [media: string]: OpenAPIV3.MediaTypeObject } = {};

  const isMutating = method ? MUTATING_METHODS.has(method.toLowerCase()) : false;

  // ── JSON body ────────────────────────────────────────────────────────────────
  const jProp = inp ? inp.getProperty("json") : undefined;
  if (!jProp && isMutating && routePath && method && project && rootPath) {
    const resolved = await resolveValidatorSchema(
      routePath,
      method,
      "json",
      project,
      typeChecker,
      rootPath,
      cacheManager,
      adapter,
    );
    if (resolved) {
      content["application/json"] = {
        schema: resolved.schema as OpenAPIV3.SchemaObject,
      };
      if (logPath) logger.record(method, logPath, "json", resolved.library);
    }
  } else if (jProp) {
    const jType = typeChecker.getTypeOfSymbolAtLocation(jProp, contextNode);

    // Attempt runtime schema resolution for higher accuracy
    let jsonSchema: OpenAPIV3.SchemaObject | OpenAPIV3.ReferenceObject | null =
      null;

    if (routePath && method && project && rootPath) {
      const resolved = await resolveValidatorSchema(
        routePath,
        method,
        "json",
        project,
        typeChecker,
        rootPath,
        cacheManager,
        adapter,
      );
      if (resolved) {
        jsonSchema = resolved.schema as OpenAPIV3.SchemaObject;
        if (logPath) logger.record(method, logPath, "json", resolved.library);
      }
    }

    // Fall back to type-based schema if resolution failed or no validator found
    if (!jsonSchema) {
      jsonSchema = buildSchema({
        type: jType,
        typeChecker,
        contextNode,
        adapter,
      });
      if (logPath && method) {
        logger.record(method, logPath, "json", "ts type");
      }
    }

    content["application/json"] = { schema: jsonSchema };
  }

  // ── Form body ────────────────────────────────────────────────────────────────
  const fProp = inp ? inp.getProperty("form") : undefined;
  if (!fProp && isMutating && routePath && method && project && rootPath) {
    const resolved = await resolveValidatorSchema(
      routePath,
      method,
      "form",
      project,
      typeChecker,
      rootPath,
      cacheManager,
      adapter,
    );
    if (resolved) {
      content["multipart/form-data"] = {
        schema: resolved.schema as OpenAPIV3.SchemaObject,
      };
      if (logPath) logger.record(method, logPath, "form", resolved.library);
    }
  } else if (fProp) {
    const fType = typeChecker.getTypeOfSymbolAtLocation(fProp, contextNode);

    let formSchema: OpenAPIV3.SchemaObject | OpenAPIV3.ReferenceObject | null =
      null;

    if (routePath && method && project && rootPath) {
      const resolved = await resolveValidatorSchema(
        routePath,
        method,
        "form",
        project,
        typeChecker,
        rootPath,
        cacheManager,
        adapter,
      );
      if (resolved) {
        formSchema = resolved.schema as OpenAPIV3.SchemaObject;
        if (logPath) logger.record(method, logPath, "form", resolved.library);
      }
    }

    if (!formSchema) {
      formSchema = buildSchema({
        type: fType,
        typeChecker,
        contextNode,
        adapter,
      });
      if (logPath && method) {
        logger.record(method, logPath, "form", "ts type");
      }
    }

    content["multipart/form-data"] = { schema: formSchema };
  }

  if (!Object.keys(content).length) return null;
  return {
    required: Object.values(content).some(
      (media) => !!media.schema && schemaRequiresBody(media.schema),
    ),
    content,
  };
}

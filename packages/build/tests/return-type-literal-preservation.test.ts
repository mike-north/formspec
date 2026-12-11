/**
 * Regression tests for issue #629: return schemas must keep string literal
 * types that reach an inferred return type through a generic instantiation,
 * instead of widening them to the type parameter's constraint.
 */
import * as path from "node:path";
import * as ts from "typescript";
import { describe, expect, it } from "vitest";
import {
  createStaticBuildContext,
  generateSchemasFromReturnType,
  resolveModuleExportDeclaration,
} from "../src/index.js";

const fixturePath = path.join(__dirname, "fixtures", "return-type-literals.ts");

function getTaskMethod(methodName: string) {
  const context = createStaticBuildContext(fixturePath);
  const declaration = resolveModuleExportDeclaration(context);
  if (declaration === null || !ts.isClassDeclaration(declaration)) {
    throw new Error("Task class not found");
  }

  const method = declaration.members.find(
    (member): member is ts.MethodDeclaration =>
      ts.isMethodDeclaration(member) &&
      ts.isIdentifier(member.name) &&
      member.name.text === methodName
  );
  if (method === undefined) {
    throw new Error(`Method "${methodName}" not found`);
  }

  return { context, method };
}

describe("return-type schemas keep nested string literals (#629)", () => {
  it("keeps a literal nested in an inferred, promise-wrapped union return", () => {
    const { context, method } = getTaskMethod("reschedule");

    const schemas = generateSchemasFromReturnType({ context, declaration: method });

    expect(schemas.jsonSchema).toMatchObject({
      anyOf: [
        {
          type: "object",
          properties: {
            fail: {
              type: "object",
              properties: { code: { enum: ["due_in_past"] } },
              required: ["code"],
            },
          },
          required: ["fail"],
        },
        {
          type: "object",
          properties: {
            ok: {
              type: "object",
              properties: { due: { type: "string" } },
              required: ["due"],
            },
          },
          required: ["ok"],
        },
      ],
    });
    expect(JSON.stringify(schemas.jsonSchema)).not.toContain('"code":{"type":"string"}');
  });

  it("keeps a literal nested in an inferred, non-promise return", () => {
    const { context, method } = getTaskMethod("cancel");

    const schemas = generateSchemasFromReturnType({ context, declaration: method });

    expect(schemas.jsonSchema.properties).toMatchObject({
      fail: {
        type: "object",
        properties: { code: { enum: ["already_cancelled"] } },
        required: ["code"],
      },
    });
  });

  it("keeps a literal passed through an unconstrained type parameter", () => {
    const { context, method } = getTaskMethod("label");

    const schemas = generateSchemasFromReturnType({ context, declaration: method });

    expect(schemas.jsonSchema.properties).toMatchObject({
      value: {
        type: "object",
        properties: { tone: { enum: ["warning"] } },
        required: ["tone"],
      },
    });
  });
});

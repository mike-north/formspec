/**
 * Regression tests for issue #627 (duplicate: #630).
 *
 * Static class members belong to the constructor, not to instances, so they
 * must not appear as properties (or `required` entries) in the schema
 * generated for a class's instance shape.
 */
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import * as ts from "typescript";
import { afterAll, describe, expect, it } from "vitest";
import {
  createStaticBuildContextFromProgram,
  generateSchemas,
  generateSchemasFromDeclaration,
  resolveModuleExportDeclaration,
} from "../src/index.js";

const tempDirs: string[] = [];

afterAll(() => {
  for (const dir of tempDirs) {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

function writeTempSource(source: string): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "formspec-static-members-"));
  tempDirs.push(dir);
  const filePath = path.join(dir, "model.ts");
  fs.writeFileSync(filePath, source);
  return filePath;
}

function generateDefaultExportSchema(source: string): Record<string, unknown> {
  const filePath = writeTempSource(source);
  const program = ts.createProgram([filePath], {
    target: ts.ScriptTarget.ES2022,
    module: ts.ModuleKind.NodeNext,
    moduleResolution: ts.ModuleResolutionKind.NodeNext,
    strict: true,
    skipLibCheck: true,
  });
  const context = createStaticBuildContextFromProgram(program, filePath);
  const declaration = resolveModuleExportDeclaration(context);
  if (declaration === null) {
    throw new Error("Expected a default-exported declaration");
  }
  const schemas = generateSchemasFromDeclaration({ context, declaration });
  return schemas.jsonSchema as Record<string, unknown>;
}

describe("static class members (#627)", () => {
  it("omits an initialized static field from the instance schema", () => {
    const schema = generateDefaultExportSchema(
      ["export default class Task {", "  static count = 0;", "}"].join("\n")
    );

    expect(schema["properties"]).toEqual({});
    expect(schema["required"]).toBeUndefined();
  });

  it("omits static fields and static accessors", () => {
    const schema = generateDefaultExportSchema(
      [
        "export default class Entry {",
        "  static count = 0;",
        "  static declare total: number;",
        "  static readonly kind: string = 'entry';",
        '  static get label() { return "static"; }',
        "  static set label(_value: string) {}",
        "  static describe(): string { return 'entry'; }",
        "}",
      ].join("\n")
    );

    expect(schema["properties"]).toEqual({});
    expect(schema["required"]).toBeUndefined();
  });

  it("keeps instance fields when a class mixes instance and static members", () => {
    const schema = generateDefaultExportSchema(
      [
        "export default class Entry {",
        "  declare title: string;",
        "  static count = 0;",
        "  note?: string;",
        "  static #secret = 1;",
        "}",
      ].join("\n")
    );

    expect(Object.keys(schema["properties"] as Record<string, unknown>)).toEqual(["title", "note"]);
    expect(schema["required"]).toEqual(["title"]);
  });

  it("omits static fields through the file-based generateSchemas entry point", () => {
    const filePath = writeTempSource(
      [
        "export class Settings {",
        "  name!: string;",
        "  static defaults = { name: 'x' };",
        "}",
      ].join("\n")
    );

    const result = generateSchemas({
      filePath,
      typeName: "Settings",
      errorReporting: "throw",
    });
    const schema = result.jsonSchema as Record<string, unknown>;

    expect(Object.keys(schema["properties"] as Record<string, unknown>)).toEqual(["name"]);
    expect(schema["required"]).toEqual(["name"]);
    const uiElements = (result.uiSchema as { elements: { scope: string }[] }).elements;
    expect(uiElements.map((element) => element.scope)).toEqual(["#/properties/name"]);
  });

  it("keeps a nested instance field when a static member shares its name", () => {
    const schema = generateDefaultExportSchema(
      [
        "class Inner {",
        "  /** @maximum 9 */ n!: number;",
        '  /** @minimum 5 */ static n: string = "x";',
        "}",
        "export default class Outer {",
        "  inner!: Inner;",
        "}",
      ].join("\n")
    );

    expect(JSON.stringify(schema)).toContain('"maximum":9');
    expect(JSON.stringify(schema)).not.toContain('"minimum"');
  });

  it("emits one UI control when a static member shares an instance field's name", () => {
    const filePath = writeTempSource(
      ["export class Same {", "  n!: number;", '  static n: string = "x";', "}"].join("\n")
    );
    const result = generateSchemas({ filePath, typeName: "Same", errorReporting: "throw" });
    const uiElements = (result.uiSchema as { elements: { scope: string }[] }).elements;
    expect(uiElements.map((element) => element.scope)).toEqual(["#/properties/n"]);
    expect(result.jsonSchema).toMatchObject({ properties: { n: { type: "number" } } });
  });
});

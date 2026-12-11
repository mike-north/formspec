/**
 * Members whose names are computed keys that resolve to a constant (issue #628).
 *
 * `declare [key]: string` with `const key = "title"` declares a property named
 * `title`. The schema generators used to drop such members silently, so the
 * schema accepted objects without the property or with a value of any type.
 */

import * as path from "node:path";
import * as ts from "typescript";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import {
  createStaticBuildContext,
  generateSchemasFromDeclaration,
  generateSchemasFromType,
  resolveModuleExportDeclaration,
} from "../src/index.js";
import {
  createProgramContext,
  findClassByName,
  findTypeAliasByName,
} from "../src/analyzer/program.js";
import { analyzeClassToIR, analyzeTypeAliasToIR } from "../src/analyzer/class-analyzer.js";
import { UNRESOLVABLE_COMPUTED_PROPERTY_NAME_DIAGNOSTIC_CODE } from "../src/analyzer/diagnostics.js";
import { createBuildFixtureDir, type BuildFixtureDir } from "./helpers/build-fixture-dir.js";

let fixture: BuildFixtureDir;

interface ObjectSchema {
  readonly properties?: Record<string, unknown>;
  readonly required?: readonly string[];
  readonly $defs?: Record<string, ObjectSchema>;
}

function schemaFor(relPath: string, content: string, exportName?: string): ObjectSchema {
  fixture.writeFile(relPath, content);
  const context = createStaticBuildContext(path.join(fixture.dirPath, relPath));
  const declaration = resolveModuleExportDeclaration(context, exportName);
  if (declaration === null) {
    throw new Error(`Export not found in ${relPath}`);
  }
  return generateSchemasFromDeclaration({ context, declaration }).jsonSchema as ObjectSchema;
}

beforeAll(() => {
  fixture = createBuildFixtureDir("formspec-computed-names-");
});

afterAll(() => {
  fixture.cleanup();
});

describe("computed property names that resolve to a constant (#628)", () => {
  it("keeps a class field whose computed key is a const string (issue #628 reproduction)", () => {
    const schema = schemaFor(
      "class-const-key.ts",
      `
const key = "title";

export default class Task {
  declare [key]: string;
}
`
    );

    expect(schema.properties).toEqual({ title: { type: "string" } });
    expect(schema.required).toEqual(["title"]);
  });

  it("treats a computed-key field the same as the equivalent identifier field", () => {
    const computed = schemaFor(
      "class-computed-vs-plain-a.ts",
      `
const key = "title";

export default class Entry {
  /**
   * The entry title.
   * @minLength 1
   */
  declare [key]?: string;
}
`
    );
    const plain = schemaFor(
      "class-computed-vs-plain-b.ts",
      `
export default class Entry {
  /**
   * The entry title.
   * @minLength 1
   */
  declare title?: string;
}
`
    );

    expect(computed.properties).toEqual(plain.properties);
    expect(computed.required).toEqual(plain.required);
  });

  it("resolves number, enum-member and const-object keys", () => {
    const schema = schemaFor(
      "class-key-kinds.ts",
      `
const slot = 7;
const names = { label: "label" } as const;
enum Keys {
  Status = "status",
}

export default class Entry {
  declare [slot]: boolean;
  declare [names.label]: string;
  declare [Keys.Status]?: number;
}
`
    );

    expect(schema.properties).toEqual({
      "7": { type: "boolean" },
      label: { type: "string" },
      status: { type: "number" },
    });
    expect(schema.required).toEqual(["7", "label"]);
  });

  it("keeps constant computed-key fields of a nested class", () => {
    const schema = schemaFor(
      "class-nested.ts",
      `
const key = "title";

export class Child {
  /** @minLength 2 */
  declare [key]: string;
}

export default class Parent {
  declare child: Child;
}
`
    );

    const defs = schema.$defs ?? {};
    expect(defs["Child"]?.properties).toEqual({ title: { type: "string", minLength: 2 } });
    expect(defs["Child"]?.required).toEqual(["title"]);
  });

  it("keeps constant computed-key members of interfaces and type literals", () => {
    const schema = schemaFor(
      "interface-const-key.ts",
      `
const key = "title";

export interface Child {
  [key]: string;
}

export default interface Task {
  [key]: string;
  child: Child;
  inline: { [key]: number };
}
`
    );

    const properties = schema.properties ?? {};
    expect(properties["title"]).toEqual({ type: "string" });
    expect(properties["inline"]).toEqual({
      type: "object",
      properties: { title: { type: "number" } },
      required: ["title"],
    });
    expect(schema.required).toEqual(["child", "inline", "title"]);
    const defs = schema.$defs ?? {};
    expect(defs["Child"]?.properties).toEqual({ title: { type: "string" } });
  });

  it("keeps quoted class field names", () => {
    const schema = schemaFor(
      "class-quoted-name.ts",
      `
export default class Entry {
  declare "display-name": string;
}
`
    );

    expect(schema.properties).toEqual({ "display-name": { type: "string" } });
  });

  it("still leaves symbol-keyed and private members out of the schema", () => {
    const schema = schemaFor(
      "class-symbol-key.ts",
      `
const tag = Symbol("tag");

export default class Entry {
  declare [tag]: string;
  #secret = "x";
  declare name: string;
}
`
    );

    expect(schema.properties).toEqual({ name: { type: "string" } });
  });

  it("detects duplicates created by a computed key in an object-like type alias", () => {
    const filePath = path.join(fixture.dirPath, "alias-duplicate.ts");
    fixture.writeFile(
      "alias-duplicate.ts",
      `
const key = "title";

export type Entry = { title: string } & { [key]: number };
`
    );
    const ctx = createProgramContext(filePath);
    const alias = findTypeAliasByName(ctx.sourceFile, "Entry");
    if (alias === null) throw new Error("Entry not found");

    const result = analyzeTypeAliasToIR(alias, ctx.checker, filePath);

    expect(result.ok).toBe(false);
    if (!result.ok) {
      expect(result.kind).toBe("duplicate-properties");
      expect(result.error).toContain("title");
    }
  });
});

describe("computed property names that do not resolve to one literal (#628)", () => {
  // TypeScript 5.7+ accepts these and types each member as an index signature
  // (`[x: string]: string`). FormSpec treats them like an index signature in the
  // same position: they are not emitted as named properties, generation still
  // succeeds, and a warning says why the member is missing.
  function warningsOf(
    diagnostics: readonly { readonly code: string; readonly severity: string }[] | undefined
  ): readonly { readonly code: string; readonly severity: string }[] {
    return (diagnostics ?? []).filter(
      (diagnostic) => diagnostic.code === UNRESOLVABLE_COMPUTED_PROPERTY_NAME_DIAGNOSTIC_CODE
    );
  }

  it("warns at a top-level class member and leaves it out", () => {
    const filePath = path.join(fixture.dirPath, "class-unresolvable.ts");
    fixture.writeFile(
      "class-unresolvable.ts",
      `
declare const wide: string;
declare const either: "a" | "b";

export default class Entry {
  declare [wide]: string;
  declare [either]: string;
  declare name: string;
}
`
    );
    const ctx = createProgramContext(filePath);
    const classDecl = findClassByName(ctx.sourceFile, "Entry");
    if (classDecl === null) throw new Error("Entry not found");

    const analysis = analyzeClassToIR(classDecl, ctx.checker, filePath);

    expect(analysis.fields.map((field) => field.name)).toEqual(["name"]);
    const diagnostics = analysis.diagnostics ?? [];
    expect(diagnostics).toEqual([
      expect.objectContaining({
        code: UNRESOLVABLE_COMPUTED_PROPERTY_NAME_DIAGNOSTIC_CODE,
        severity: "warning",
        primaryLocation: expect.objectContaining({ file: filePath, line: 6 }) as unknown,
        message: expect.stringContaining("[wide]") as unknown as string,
      }),
      expect.objectContaining({
        code: UNRESOLVABLE_COMPUTED_PROPERTY_NAME_DIAGNOSTIC_CODE,
        severity: "warning",
        message: expect.stringContaining("[either]") as unknown as string,
      }),
    ]);
  });

  it("still generates schemas for top-level classes, interfaces and type aliases", () => {
    const declarations = `
declare const wide: string;
`;
    const classSchema = schemaFor(
      "generate-unresolvable-class.ts",
      `${declarations}
export default class Entry {
  declare [wide]: string;
  declare name: string;
}
`
    );
    const interfaceSchema = schemaFor(
      "generate-unresolvable-interface.ts",
      `${declarations}
export default interface Entry {
  [wide]: string;
  name: string;
}
`
    );
    const aliasSchema = schemaFor(
      "generate-unresolvable-alias.ts",
      `${declarations}
export type Entry = {
  [wide]: string;
  name: string;
};
`,
      "Entry"
    );

    for (const schema of [classSchema, interfaceSchema, aliasSchema]) {
      expect(schema.properties).toEqual({ name: { type: "string" } });
      expect(schema.required).toEqual(["name"]);
    }
  });

  it("warns once per member for a nested class, a nested interface and an inline type literal", () => {
    const filePath = path.join(fixture.dirPath, "nested-unresolvable.ts");
    const source = `
declare const wide: string;

export class InnerClass {
  declare [wide]: string;
  declare name: string;
}

export interface InnerInterface {
  [wide]: string;
  name: string;
}

export default class Entry {
  declare inner: InnerClass;
  declare again: InnerClass;
  declare face: InnerInterface;
  declare literal: { [wide]: string; name: string };
}
`;
    fixture.writeFile("nested-unresolvable.ts", source);
    const ctx = createProgramContext(filePath);
    const classDecl = findClassByName(ctx.sourceFile, "Entry");
    if (classDecl === null) throw new Error("Entry not found");

    const analysis = analyzeClassToIR(classDecl, ctx.checker, filePath);

    const warnings = warningsOf(analysis.diagnostics);
    expect(warnings).toHaveLength(3);
    expect(warnings.every((warning) => warning.severity === "warning")).toBe(true);
    expect(
      (analysis.diagnostics ?? []).filter((diagnostic) => diagnostic.severity === "error")
    ).toEqual([]);
  });

  it("generates the same nested schemas as an index signature in that position", () => {
    const nameOnly = {
      type: "object",
      properties: { name: { type: "string" } },
      required: ["name"],
    };
    const schema = schemaFor(
      "generate-nested-unresolvable.ts",
      `
declare const wide: string;

export class InnerClass {
  declare [wide]: string;
  declare name: string;
}

export interface InnerInterface {
  [wide]: string;
  name: string;
}

export default class Entry {
  declare inner: InnerClass;
  declare face: InnerInterface;
  declare literal: { [wide]: string; name: string };
}
`
    );
    const indexSignatureSchema = schemaFor(
      "generate-nested-index-signature.ts",
      `
export class InnerClass {
  [key: string]: string;
  declare name: string;
}

export interface InnerInterface {
  [key: string]: string;
  name: string;
}

export default class Entry {
  declare inner: InnerClass;
  declare face: InnerInterface;
  declare literal: { [key: string]: string; name: string };
}
`
    );

    expect(schema).toEqual(indexSignatureSchema);
    expect(schema.properties?.["literal"]).toEqual(nameOnly);
    expect(schema.$defs?.["InnerClass"]).toEqual(nameOnly);
    expect(schema.$defs?.["InnerInterface"]).toEqual(nameOnly);
  });

  it("does not fail type-driven generation on the warning", () => {
    fixture.writeFile(
      "type-unresolvable.ts",
      `
declare const wide: string;

export declare const value: { [wide]: string; name: string };
`
    );
    const context = createStaticBuildContext(path.join(fixture.dirPath, "type-unresolvable.ts"));
    const declaration = context.sourceFile.statements
      .filter(ts.isVariableStatement)
      .flatMap((statement) => [...statement.declarationList.declarations])
      .find((decl) => ts.isIdentifier(decl.name) && decl.name.text === "value");
    if (declaration === undefined) throw new Error("value not found");

    const schemas = generateSchemasFromType({
      context,
      type: context.checker.getTypeAtLocation(declaration),
      sourceNode: declaration,
      name: "Value",
    });

    expect((schemas.jsonSchema as ObjectSchema).properties).toEqual({ name: { type: "string" } });
  });
});

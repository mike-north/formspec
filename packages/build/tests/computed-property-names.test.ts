/**
 * Members whose names are computed keys that resolve to a constant (issue #628).
 *
 * `declare [key]: string` with `const key = "title"` declares a property named
 * `title`. The schema generators used to drop such members silently, so the
 * schema accepted objects without the property or with a value of any type.
 */

import * as path from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import {
  createStaticBuildContext,
  generateSchemasFromDeclaration,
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
  // TypeScript itself reports TS1166/TS1169 for these, but FormSpec can still
  // be handed a program with type errors; it must not drop the member silently.
  const source = `
declare const wide: string;
declare const either: "a" | "b";

export class Child {
  declare [wide]: string;
}

export default class Entry {
  declare [either]: string;
  declare name: string;
}
`;

  it("reports a diagnostic at the member instead of dropping it", () => {
    const filePath = path.join(fixture.dirPath, "class-unresolvable.ts");
    fixture.writeFile("class-unresolvable.ts", source);
    const ctx = createProgramContext(filePath);
    const classDecl = findClassByName(ctx.sourceFile, "Entry");
    if (classDecl === null) throw new Error("Entry not found");

    const analysis = analyzeClassToIR(classDecl, ctx.checker, filePath);

    expect(analysis.fields.map((field) => field.name)).toEqual(["name"]);
    const diagnostic = analysis.diagnostics?.find(
      (candidate) => candidate.code === UNRESOLVABLE_COMPUTED_PROPERTY_NAME_DIAGNOSTIC_CODE
    );
    expect(diagnostic).toMatchObject({
      severity: "error",
      primaryLocation: { file: filePath, line: 10 },
    });
    expect(diagnostic?.message).toContain("[either]");
  });

  it("fails declaration-driven generation with the diagnostic", () => {
    fixture.writeFile("class-unresolvable-generate.ts", source);
    const context = createStaticBuildContext(
      path.join(fixture.dirPath, "class-unresolvable-generate.ts")
    );
    const declaration = resolveModuleExportDeclaration(context);
    if (declaration === null) throw new Error("default export not found");

    expect(() => generateSchemasFromDeclaration({ context, declaration })).toThrow(
      UNRESOLVABLE_COMPUTED_PROPERTY_NAME_DIAGNOSTIC_CODE
    );
  });
});

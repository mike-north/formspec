/**
 * Class analyzer for extracting fields, types, and JSDoc constraints.
 *
 * Produces `IRClassAnalysis` containing `FieldNode[]` and `typeRegistry`
 * directly from class, interface, or type alias declarations.
 * All downstream generation routes through the canonical FormIR.
 */

import * as ts from "typescript";
import {
  analyzeMetadataForNodeWithChecker,
  collectInheritedTypeAnnotations as collectInheritedTypeAnnotationsImpl,
  extractNamedTypeAnnotations as extractNamedTypeAnnotationsImpl,
  getInheritableAnnotationKeys,
  hasInheritableTypeAnnotation as hasInheritableTypeAnnotationImpl,
  parseCommentBlock,
  type ConstraintSemanticDiagnostic,
  type HeritageAnnotationExtractor,
  type HeritageAnnotationOptions,
  type ParsedCommentTag,
} from "@formspec/analysis/internal";
import type {
  FieldNode,
  TypeNode,
  EnumTypeNode,
  EnumMember,
  ConstraintNode,
  AnnotationNode,
  Provenance,
  ObjectProperty,
  RecordTypeNode,
  TypeDefinition,
  JsonValue,
  ResolvedMetadata,
  ResolvedScalarMetadata,
} from "@formspec/core/internals";
import {
  extractJSDocConstraintNodes,
  extractJSDocAnnotationNodes,
  extractDefaultValueAnnotation,
  extractJSDocParseResult,
} from "./jsdoc-constraints.js";
import { extractDisplayNameMetadata } from "./tsdoc-parser.js";
import type { ExtensionRegistry } from "../extensions/index.js";
import {
  customTypeIdFromLookup,
  resolveCustomTypeFromTsType,
} from "../extensions/resolve-custom-type.js";
import {
  ANONYMOUS_RECURSIVE_TYPE_DIAGNOSTIC_CODE,
  ANONYMOUS_RECURSIVE_TYPE_DIAGNOSTIC_MESSAGE,
  UNRESOLVABLE_COMPUTED_PROPERTY_NAME_DIAGNOSTIC_CODE,
  unresolvableComputedPropertyNameMessage,
} from "./diagnostics.js";
import {
  extractTypeNodeFromSource,
  getTypeAliasDeclarationFromTypeReference,
} from "../extensions/ts-type-utils.js";
import { _isIntegerBrandedType } from "./builtin-brands.js";
import type { MetadataPolicyInput } from "@formspec/core";
import { getDeclarationMetadataPolicy, normalizeMetadataPolicy } from "../metadata/index.js";

// =============================================================================
// TYPE GUARDS
// =============================================================================

/**
 * Type guard for ts.ObjectType — checks that the TypeFlags.Object bit is set.
 */
function isObjectType(type: ts.Type): type is ts.ObjectType {
  return !!(type.flags & ts.TypeFlags.Object);
}

function isIntersectionType(type: ts.Type): type is ts.IntersectionType {
  return !!(type.flags & ts.TypeFlags.Intersection);
}

export function isResolvableObjectLikeAliasTypeNode(typeNode: ts.TypeNode): boolean {
  if (ts.isParenthesizedTypeNode(typeNode)) {
    return isResolvableObjectLikeAliasTypeNode(typeNode.type);
  }

  if (ts.isTypeLiteralNode(typeNode) || ts.isTypeReferenceNode(typeNode)) {
    return true;
  }

  return (
    ts.isIntersectionTypeNode(typeNode) &&
    typeNode.types.length > 0 &&
    typeNode.types.every((member) => isResolvableObjectLikeAliasTypeNode(member))
  );
}

function isSemanticallyPlainObjectLikeType(type: ts.Type, checker: ts.TypeChecker): boolean {
  if (isIntersectionType(type)) {
    return (
      type.types.length > 0 &&
      type.types.every((member) => isSemanticallyPlainObjectLikeType(member, checker))
    );
  }

  return (
    isObjectType(type) &&
    checker.getSignaturesOfType(type, ts.SignatureKind.Call).length === 0 &&
    checker.getSignaturesOfType(type, ts.SignatureKind.Construct).length === 0 &&
    !checker.isArrayType(type) &&
    !checker.isTupleType(type)
  );
}

/**
 * Type guard for ts.TypeReference — checks ObjectFlags.Reference on top of ObjectType.
 * The internal `as` cast is isolated inside this guard and is required because
 * TypeScript's public API does not expose objectFlags on ts.Type directly.
 */
function isTypeReference(type: ts.Type): type is ts.TypeReference {
  // as cast is isolated inside type guard
  return (
    !!(type.flags & ts.TypeFlags.Object) &&
    !!((type as ts.ObjectType).objectFlags & ts.ObjectFlags.Reference)
  );
}

/**
 * Placeholder used while a named object type is still being expanded.
 *
 * The object identity matters: final empty-object schemas are distinct
 * instances, so we can tell an in-progress registry entry from a real one.
 */
const RESOLVING_TYPE_PLACEHOLDER: TypeNode = {
  kind: "object",
  properties: [],
};

function makeParseOptions(
  extensionRegistry: ExtensionRegistry | undefined,
  fieldType?: TypeNode,
  checker?: ts.TypeChecker,
  subjectType?: ts.Type,
  hostType?: ts.Type
): import("./tsdoc-parser.js").ParseTSDocOptions | undefined {
  if (
    extensionRegistry === undefined &&
    fieldType === undefined &&
    checker === undefined &&
    subjectType === undefined &&
    hostType === undefined
  ) {
    return undefined;
  }

  return {
    ...(extensionRegistry !== undefined && { extensionRegistry }),
    ...(fieldType !== undefined && { fieldType }),
    ...(checker !== undefined && { checker }),
    ...(subjectType !== undefined && { subjectType }),
    ...(hostType !== undefined && { hostType }),
  };
}

// =============================================================================
// IR OUTPUT TYPES
// =============================================================================

/**
 * Layout metadata extracted from `@Group` and `@ShowWhen` TSDoc tags.
 * One entry per field, in the same order as `fields`.
 */
export interface FieldLayoutMetadata {
  /** Group label from `@Group("label")`, or undefined if ungrouped. */
  readonly groupLabel?: string;
  /** ShowWhen condition from `@ShowWhen({ field, value })`, or undefined if always visible. */
  readonly showWhen?: { readonly field: string; readonly value: JsonValue };
}

/**
 * Result of analyzing a class/interface/type alias into canonical IR.
 */
export interface IRClassAnalysis {
  /** Type name */
  readonly name: string;
  /** Root-level metadata for the analyzed declaration. */
  readonly metadata?: ResolvedMetadata;
  /** Analyzed fields as canonical IR FieldNodes */
  readonly fields: readonly FieldNode[];
  /** Layout metadata per field (same order/length as `fields`). */
  readonly fieldLayouts: readonly FieldLayoutMetadata[];
  /** Named type definitions referenced by fields */
  readonly typeRegistry: Record<string, TypeDefinition>;
  /** Root-level metadata for the analyzed declaration. */
  readonly annotations?: readonly AnnotationNode[];
  /** Extraction-time diagnostics surfaced before IR validation. */
  readonly diagnostics?: readonly ConstraintSemanticDiagnostic[];
  /** Instance methods (retained for downstream method-schema generation) */
  readonly instanceMethods: readonly MethodInfo[];
  /** Static methods */
  readonly staticMethods: readonly MethodInfo[];
}

type AnalyzeTypeAliasToIRFailureKind = "duplicate-properties" | "not-object-like";

/**
 * Result of analyzing a type alias into IR — either success or error.
 */
export type AnalyzeTypeAliasToIRResult =
  | { readonly ok: true; readonly analysis: IRClassAnalysis }
  | {
      readonly ok: false;
      readonly kind: AnalyzeTypeAliasToIRFailureKind;
      readonly error: string;
    };

export interface DeclarationRootInfo {
  readonly metadata?: ResolvedMetadata;
  readonly annotations: readonly AnnotationNode[];
  readonly diagnostics: readonly ConstraintSemanticDiagnostic[];
}

/**
 * Discriminator-specific schema generation options.
 *
 * @public
 */
export interface DiscriminatorResolutionOptions {
  /**
   * Optional prefix applied only to metadata-derived discriminator values.
   *
   * Literal discriminator identities taken directly from a bound type remain
   * unchanged.
   */
  readonly apiNamePrefix?: string | undefined;
}

interface DiscriminatorDirective {
  readonly fieldName: string;
  readonly typeParameterName: string;
  readonly provenance: Provenance;
}

interface AnalyzerMetadataPolicy {
  readonly raw: MetadataPolicyInput | undefined;
  readonly normalized: ReturnType<typeof normalizeMetadataPolicy>;
  readonly discriminator: DiscriminatorResolutionOptions | undefined;
}

export function createAnalyzerMetadataPolicy(
  input?: MetadataPolicyInput,
  discriminator?: DiscriminatorResolutionOptions
): AnalyzerMetadataPolicy {
  return {
    raw: input,
    normalized: normalizeMetadataPolicy(input),
    discriminator,
  };
}

/**
 * Diagnostic codes eligible for deduplication by `deduplicateDiagnostics`.
 *
 * Only setup diagnostics are safe to dedup by `code + message` because every
 * copy shares the same `primaryLocation` (the registry-level
 * `{surface:"extension", line:1, column:0}` anchor). Per-field diagnostics —
 * e.g., two fields producing the same `INVALID_TAG_PLACEMENT` message at
 * different file positions — must not be merged because their
 * `primaryLocation` values differ and losing one would silently hide a
 * legitimate per-field error.
 */
const DEDUPLICATABLE_DIAGNOSTIC_CODES: ReadonlySet<string> = new Set([
  "SYNTHETIC_SETUP_FAILURE",
  "UNSUPPORTED_CUSTOM_TYPE_OVERRIDE",
]);

/**
 * Removes duplicate setup diagnostics from an accumulated array, leaving
 * non-setup diagnostics unchanged.
 *
 * Phase 4 Slice C: when an extension registry has setup failures, each field
 * node in a class/interface calls {@link parseTSDocTags} independently, and
 * each call returns the same setup diagnostic (anchored at the extension
 * registration site). Without deduplication, an N-field declaration would
 * produce N identical setup diagnostics. We deduplicate by `code + message`
 * (`\0`-separated to prevent collisions between a code value that matches a
 * message prefix and an actual message) because all copies of a setup
 * diagnostic share the same `primaryLocation` provenance.
 *
 * Dedup is restricted to {@link DEDUPLICATABLE_DIAGNOSTIC_CODES} so that
 * per-field diagnostics with identical messages but distinct locations are
 * always retained — otherwise the helper would silently drop legitimate
 * errors on sibling fields that happen to share a diagnostic code+message.
 *
 * TODO: root fix — instead of deduplicating after accumulation, inject setup
 * diagnostics ONCE at the class/interface/type-alias entry in
 * `analyzeClassToIR` / `analyzeInterfaceToIR` / `analyzeTypeAliasToIR`,
 * before iterating fields. When `extensionRegistry.setupDiagnostics` is
 * non-empty, emit them once and pass `undefined` as the extension registry to
 * per-field `parseTSDocTags` calls so they perform no setup-diag re-emission.
 * That eliminates the need for this deduplication pass entirely.
 * Tracked in
 * `docs/refactors/phase-4-slice-c-deduplicate-diagnostics-root-fix.md`.
 */
export function deduplicateDiagnostics(
  diagnostics: readonly ConstraintSemanticDiagnostic[]
): readonly ConstraintSemanticDiagnostic[] {
  if (diagnostics.length <= 1) return diagnostics;
  const seen = new Set<string>();
  return diagnostics.filter((d) => {
    if (!DEDUPLICATABLE_DIAGNOSTIC_CODES.has(d.code)) return true;
    // `\0` separator prevents collisions where a code string is a prefix of a
    // message string (e.g., code = "FOO", message = "BAR" must not collide
    // with code = "FOO\0BAR", message = "").
    const key = `${d.code}\0${d.message}`;
    if (seen.has(key)) return false;
    seen.add(key);
    return true;
  });
}

function resolveNodeMetadata(
  metadataPolicy: AnalyzerMetadataPolicy,
  declarationKind: "type" | "field" | "method",
  logicalName: string,
  node: ts.Node,
  checker: ts.TypeChecker,
  extensionRegistry?: ExtensionRegistry,
  buildContext?: unknown
): ResolvedMetadata | undefined {
  const analysis = analyzeMetadataForNodeWithChecker({
    checker,
    node,
    logicalName,
    metadata: metadataPolicy.raw,
    extensions: extensionRegistry?.extensions,
    ...(buildContext !== undefined && { buildContext }),
  });
  const resolvedMetadata = analysis?.resolvedMetadata;
  const declarationPolicy = getDeclarationMetadataPolicy(
    metadataPolicy.normalized,
    declarationKind
  );

  if (
    resolvedMetadata?.apiName === undefined &&
    declarationPolicy.apiName.mode === "require-explicit"
  ) {
    throw new Error(
      `Metadata policy requires explicit apiName for ${declarationKind} "${logicalName}" on the tsdoc surface.`
    );
  }
  if (
    resolvedMetadata?.displayName === undefined &&
    declarationPolicy.displayName.mode === "require-explicit"
  ) {
    throw new Error(
      `Metadata policy requires explicit displayName for ${declarationKind} "${logicalName}" on the tsdoc surface.`
    );
  }
  if (
    resolvedMetadata?.apiNamePlural === undefined &&
    declarationPolicy.apiName.pluralization.mode === "require-explicit"
  ) {
    throw new Error(
      `Metadata policy requires explicit apiNamePlural for ${declarationKind} "${logicalName}" on the tsdoc surface.`
    );
  }
  if (
    resolvedMetadata?.displayNamePlural === undefined &&
    declarationPolicy.displayName.pluralization.mode === "require-explicit"
  ) {
    throw new Error(
      `Metadata policy requires explicit displayNamePlural for ${declarationKind} "${logicalName}" on the tsdoc surface.`
    );
  }

  return resolvedMetadata;
}

// =============================================================================
// HERITAGE-BASED ANNOTATION INHERITANCE (issue #367)
//
// The walk itself lives in @formspec/analysis (issue #379) so IDE surfaces
// can reuse it without depending on @formspec/build. Build supplies the
// JSDoc-extraction callback because the build TSDoc parser knows about the
// extension registry — analysis stays parser-agnostic.
//
// The thin adapters below preserve the historical `(decl, ..., extensionRegistry)`
// signatures so the ~10 existing call sites within this analyzer don't need
// to repeat the closure-construction boilerplate.
// =============================================================================

/**
 * Builds a {@link HeritageAnnotationExtractor} that delegates to build's
 * TSDoc parser, with the active extension registry baked in. Used to feed
 * the heritage helpers in `@formspec/analysis`.
 */
function makeHeritageAnnotationExtractor(
  extensionRegistry: ExtensionRegistry | undefined
): HeritageAnnotationExtractor {
  const parseOptions = makeParseOptions(extensionRegistry);
  return (decl, file) => extractJSDocAnnotationNodes(decl, file, parseOptions);
}

function makeHeritageAnnotationOptions(
  extensionRegistry: ExtensionRegistry | undefined
): HeritageAnnotationOptions {
  return extensionRegistry === undefined
    ? {}
    : { inheritableAnnotationKeys: getInheritableAnnotationKeys(extensionRegistry.extensions) };
}

function collectInheritedTypeAnnotations(
  derivedDecl: ts.ClassDeclaration | ts.InterfaceDeclaration | ts.TypeAliasDeclaration,
  existingAnnotations: readonly AnnotationNode[],
  checker: ts.TypeChecker,
  extensionRegistry: ExtensionRegistry | undefined
): readonly AnnotationNode[] {
  return collectInheritedTypeAnnotationsImpl(
    derivedDecl,
    existingAnnotations,
    checker,
    makeHeritageAnnotationExtractor(extensionRegistry),
    makeHeritageAnnotationOptions(extensionRegistry)
  );
}

function extractNamedTypeAnnotations(
  namedDecl: ts.ClassDeclaration | ts.InterfaceDeclaration | ts.TypeAliasDeclaration,
  checker: ts.TypeChecker,
  file: string,
  extensionRegistry: ExtensionRegistry | undefined
): readonly AnnotationNode[] {
  return extractNamedTypeAnnotationsImpl(
    namedDecl,
    checker,
    file,
    makeHeritageAnnotationExtractor(extensionRegistry),
    makeHeritageAnnotationOptions(extensionRegistry)
  );
}

export function analyzeDeclarationRootInfo(
  declaration: ts.ClassDeclaration | ts.InterfaceDeclaration | ts.TypeAliasDeclaration,
  checker: ts.TypeChecker,
  file = "",
  extensionRegistry?: ExtensionRegistry,
  metadataPolicy?: MetadataPolicyInput
): DeclarationRootInfo {
  const normalizedMetadataPolicy = createAnalyzerMetadataPolicy(metadataPolicy);
  const declarationType = checker.getTypeAtLocation(declaration);
  const logicalName = ts.isClassDeclaration(declaration)
    ? (declaration.name?.text ?? "AnonymousClass")
    : declaration.name.text;
  const docResult = extractJSDocParseResult(
    declaration,
    file,
    makeParseOptions(extensionRegistry, undefined, checker, declarationType, declarationType)
  );
  const metadata = resolveNodeMetadata(
    normalizedMetadataPolicy,
    "type",
    logicalName,
    declaration,
    checker,
    extensionRegistry,
    {
      checker,
      declaration,
      subjectType: declarationType,
      hostType: declarationType,
    }
  );

  return {
    ...(metadata !== undefined && { metadata }),
    annotations: docResult.annotations,
    diagnostics: docResult.diagnostics,
  };
}

// =============================================================================
// IR ANALYSIS — PUBLIC API
// =============================================================================

/**
 * Returns true when a class member is declared `static`.
 */
function isStaticClassMember(member: ts.ClassElement): boolean {
  return (
    ts.canHaveModifiers(member) &&
    (ts.getModifiers(member)?.some((modifier) => modifier.kind === ts.SyntaxKind.StaticKeyword) ??
      false)
  );
}

/**
 * Analyzes a class declaration and produces canonical IR FieldNodes.
 */
export function analyzeClassToIR(
  classDecl: ts.ClassDeclaration,
  checker: ts.TypeChecker,
  file = "",
  extensionRegistry?: ExtensionRegistry,
  metadataPolicy?: MetadataPolicyInput,
  discriminatorOptions?: DiscriminatorResolutionOptions
): IRClassAnalysis {
  const normalizedMetadataPolicy = createAnalyzerMetadataPolicy(
    metadataPolicy,
    discriminatorOptions
  );
  const name = classDecl.name?.text ?? "AnonymousClass";
  const fields: FieldNode[] = [];
  const fieldLayouts: FieldLayoutMetadata[] = [];
  const typeRegistry: Record<string, TypeDefinition> = {};
  const diagnostics: ConstraintSemanticDiagnostic[] = [];
  const classType = checker.getTypeAtLocation(classDecl);
  const classDoc = extractJSDocParseResult(
    classDecl,
    file,
    makeParseOptions(extensionRegistry, undefined, checker, classType, classType)
  );
  // Issue #367: type-level annotations (e.g., @format) declared on a base
  // class flow to derived classes unless the derived class overrides them.
  const inheritedClassAnnotations = collectInheritedTypeAnnotations(
    classDecl,
    classDoc.annotations,
    checker,
    extensionRegistry
  );
  const annotations: AnnotationNode[] = [...classDoc.annotations, ...inheritedClassAnnotations];
  diagnostics.push(...classDoc.diagnostics);
  const visiting = new Set<ts.Type>();
  const instanceMethods: MethodInfo[] = [];
  const staticMethods: MethodInfo[] = [];

  for (const member of classDecl.members) {
    // Issue #627: static members belong to the constructor, not to instances,
    // so they never contribute fields to the instance schema.
    if (ts.isPropertyDeclaration(member) && !isStaticClassMember(member)) {
      const fieldNode = analyzeFieldToIR(
        member,
        checker,
        file,
        typeRegistry,
        visiting,
        diagnostics,
        classType,
        normalizedMetadataPolicy,
        extensionRegistry
      );
      if (fieldNode) {
        fields.push(fieldNode);
        fieldLayouts.push({});
      }
    } else if (ts.isMethodDeclaration(member)) {
      const methodInfo = analyzeMethod(member, checker);
      if (methodInfo) {
        if (isStaticClassMember(member)) {
          staticMethods.push(methodInfo);
        } else {
          instanceMethods.push(methodInfo);
        }
      }
    }
  }

  const specializedFields = applyDeclarationDiscriminatorToFields(
    fields,
    classDecl,
    classType,
    checker,
    file,
    diagnostics,
    normalizedMetadataPolicy
  );
  const metadata = resolveNodeMetadata(
    normalizedMetadataPolicy,
    "type",
    name,
    classDecl,
    checker,
    extensionRegistry,
    {
      checker,
      declaration: classDecl,
      subjectType: classType,
      hostType: classType,
    }
  );

  const deduplicatedDiagnostics = deduplicateDiagnostics(diagnostics);
  return {
    name,
    ...(metadata !== undefined && { metadata }),
    fields: specializedFields,
    fieldLayouts,
    typeRegistry,
    ...(annotations.length > 0 && { annotations }),
    ...(deduplicatedDiagnostics.length > 0 && { diagnostics: deduplicatedDiagnostics }),
    instanceMethods,
    staticMethods,
  };
}

/**
 * Analyzes an interface declaration and produces canonical IR FieldNodes.
 */
export function analyzeInterfaceToIR(
  interfaceDecl: ts.InterfaceDeclaration,
  checker: ts.TypeChecker,
  file = "",
  extensionRegistry?: ExtensionRegistry,
  metadataPolicy?: MetadataPolicyInput,
  discriminatorOptions?: DiscriminatorResolutionOptions
): IRClassAnalysis {
  const normalizedMetadataPolicy = createAnalyzerMetadataPolicy(
    metadataPolicy,
    discriminatorOptions
  );
  const name = interfaceDecl.name.text;
  const fields: FieldNode[] = [];
  const typeRegistry: Record<string, TypeDefinition> = {};
  const diagnostics: ConstraintSemanticDiagnostic[] = [];
  const interfaceType = checker.getTypeAtLocation(interfaceDecl);
  const interfaceDoc = extractJSDocParseResult(
    interfaceDecl,
    file,
    makeParseOptions(extensionRegistry, undefined, checker, interfaceType, interfaceType)
  );
  // Issue #367: type-level annotations (e.g., @format) declared on a base
  // interface flow to derived interfaces unless the derived interface
  // overrides them.
  const inheritedInterfaceAnnotations = collectInheritedTypeAnnotations(
    interfaceDecl,
    interfaceDoc.annotations,
    checker,
    extensionRegistry
  );
  const annotations: AnnotationNode[] = [
    ...interfaceDoc.annotations,
    ...inheritedInterfaceAnnotations,
  ];
  diagnostics.push(...interfaceDoc.diagnostics);
  const visiting = new Set<ts.Type>();

  for (const member of interfaceDecl.members) {
    if (ts.isPropertySignature(member)) {
      const fieldNode = analyzeInterfacePropertyToIR(
        member,
        checker,
        file,
        typeRegistry,
        visiting,
        diagnostics,
        interfaceType,
        normalizedMetadataPolicy,
        extensionRegistry
      );
      if (fieldNode) {
        fields.push(fieldNode);
      }
    }
  }

  const specializedFields = applyDeclarationDiscriminatorToFields(
    fields,
    interfaceDecl,
    interfaceType,
    checker,
    file,
    diagnostics,
    normalizedMetadataPolicy
  );
  const fieldLayouts: FieldLayoutMetadata[] = specializedFields.map(() => ({}));
  const metadata = resolveNodeMetadata(
    normalizedMetadataPolicy,
    "type",
    name,
    interfaceDecl,
    checker,
    extensionRegistry,
    {
      checker,
      declaration: interfaceDecl,
      subjectType: interfaceType,
      hostType: interfaceType,
    }
  );

  const deduplicatedDiagnostics = deduplicateDiagnostics(diagnostics);
  return {
    name,
    ...(metadata !== undefined && { metadata }),
    fields: specializedFields,
    fieldLayouts,
    typeRegistry,
    ...(annotations.length > 0 && { annotations }),
    ...(deduplicatedDiagnostics.length > 0 && { diagnostics: deduplicatedDiagnostics }),
    instanceMethods: [],
    staticMethods: [],
  };
}

/**
 * Analyzes a type alias declaration and produces canonical IR FieldNodes.
 */
export function analyzeTypeAliasToIR(
  typeAlias: ts.TypeAliasDeclaration,
  checker: ts.TypeChecker,
  file = "",
  extensionRegistry?: ExtensionRegistry,
  metadataPolicy?: MetadataPolicyInput,
  discriminatorOptions?: DiscriminatorResolutionOptions
): AnalyzeTypeAliasToIRResult {
  const members = getObjectLikeTypeAliasMembers(typeAlias.type);
  if (members === null) {
    const sourceFile = typeAlias.getSourceFile();
    const { line } = sourceFile.getLineAndCharacterOfPosition(typeAlias.getStart());
    // eslint-disable-next-line @typescript-eslint/no-unnecessary-condition -- enum reverse mapping can be undefined for compiler-internal kinds
    const kindDesc = ts.SyntaxKind[typeAlias.type.kind] ?? "unknown";
    return {
      ok: false,
      kind: "not-object-like",
      error: `Type alias "${typeAlias.name.text}" at line ${String(line + 1)} is not an object-like type alias (found ${kindDesc})`,
    };
  }

  const normalizedMetadataPolicy = createAnalyzerMetadataPolicy(
    metadataPolicy,
    discriminatorOptions
  );
  const name = typeAlias.name.text;
  const duplicatePropertyNames = findDuplicateObjectLikeTypeAliasPropertyNames(members, checker);
  if (duplicatePropertyNames.length > 0) {
    const sourceFile = typeAlias.getSourceFile();
    const { line } = sourceFile.getLineAndCharacterOfPosition(typeAlias.getStart());
    return {
      ok: false,
      kind: "duplicate-properties",
      error: `Type alias "${name}" at line ${String(line + 1)} contains duplicate property names across object-like members: ${duplicatePropertyNames.join(", ")}`,
    };
  }

  const fields: FieldNode[] = [];
  const typeRegistry: Record<string, TypeDefinition> = {};
  const diagnostics: ConstraintSemanticDiagnostic[] = [];
  const aliasType = checker.getTypeAtLocation(typeAlias);
  const typeAliasDoc = extractJSDocParseResult(
    typeAlias,
    file,
    makeParseOptions(extensionRegistry, undefined, checker, aliasType, aliasType)
  );
  const annotations = [...typeAliasDoc.annotations];
  diagnostics.push(...typeAliasDoc.diagnostics);
  const visiting = new Set<ts.Type>();

  for (const member of members) {
    if (ts.isPropertySignature(member)) {
      const fieldNode = analyzeInterfacePropertyToIR(
        member,
        checker,
        file,
        typeRegistry,
        visiting,
        diagnostics,
        aliasType,
        normalizedMetadataPolicy,
        extensionRegistry
      );
      if (fieldNode) {
        fields.push(fieldNode);
      }
    }
  }

  const specializedFields = applyDeclarationDiscriminatorToFields(
    fields,
    typeAlias,
    aliasType,
    checker,
    file,
    diagnostics,
    normalizedMetadataPolicy
  );
  const metadata = resolveNodeMetadata(
    normalizedMetadataPolicy,
    "type",
    name,
    typeAlias,
    checker,
    extensionRegistry,
    {
      checker,
      declaration: typeAlias,
      subjectType: aliasType,
      hostType: aliasType,
    }
  );

  const deduplicatedDiagnostics = deduplicateDiagnostics(diagnostics);
  return {
    ok: true,
    analysis: {
      name,
      ...(metadata !== undefined && { metadata }),
      fields: specializedFields,
      fieldLayouts: specializedFields.map(() => ({})),
      typeRegistry,
      ...(annotations.length > 0 && { annotations }),
      ...(deduplicatedDiagnostics.length > 0 && { diagnostics: deduplicatedDiagnostics }),
      instanceMethods: [],
      staticMethods: [],
    },
  };
}

// =============================================================================
// DISCRIMINATOR HELPERS
// =============================================================================

type DiscriminatorDeclarationNode =
  | ts.ClassDeclaration
  | ts.InterfaceDeclaration
  | ts.TypeAliasDeclaration;

interface ResolvedDiscriminatorProperty {
  readonly declaration: ts.Declaration | undefined;
  readonly type: ts.Type;
  readonly optional: boolean;
}

const UNION_VALUED_DISCRIMINATOR_PROPERTY: unique symbol = Symbol(
  "union-valued discriminator property"
);

type LiteralDiscriminatorPropertyValue =
  | string
  | typeof UNION_VALUED_DISCRIMINATOR_PROPERTY
  | undefined;

function makeAnalysisDiagnostic(
  code: string,
  message: string,
  primaryLocation: Provenance,
  relatedLocations: readonly Provenance[] = []
): ConstraintSemanticDiagnostic {
  return {
    code,
    message,
    severity: "error",
    primaryLocation,
    relatedLocations,
  };
}

function sameProvenance(left: Provenance, right: Provenance): boolean {
  return (
    left.surface === right.surface &&
    left.file === right.file &&
    left.line === right.line &&
    left.column === right.column &&
    left.tagName === right.tagName
  );
}

function pushAnonymousRecursiveTypeDiagnostic(
  diagnostics: ConstraintSemanticDiagnostic[],
  primaryLocation: Provenance
): void {
  const alreadyReported = diagnostics.some(
    (diagnostic) =>
      diagnostic.code === ANONYMOUS_RECURSIVE_TYPE_DIAGNOSTIC_CODE &&
      sameProvenance(diagnostic.primaryLocation, primaryLocation)
  );
  if (alreadyReported) {
    return;
  }

  diagnostics.push(
    makeAnalysisDiagnostic(
      ANONYMOUS_RECURSIVE_TYPE_DIAGNOSTIC_CODE,
      ANONYMOUS_RECURSIVE_TYPE_DIAGNOSTIC_MESSAGE,
      primaryLocation
    )
  );
}

function getLeadingParsedTags(node: ts.Node): readonly ParsedCommentTag[] {
  const sourceFile = node.getSourceFile();
  const sourceText = sourceFile.getFullText();
  const commentRanges = ts.getLeadingCommentRanges(sourceText, node.getFullStart());
  if (commentRanges === undefined) {
    return [];
  }

  const parsedTags: ParsedCommentTag[] = [];
  for (const range of commentRanges) {
    if (range.kind !== ts.SyntaxKind.MultiLineCommentTrivia) {
      continue;
    }
    const commentText = sourceText.slice(range.pos, range.end);
    if (!commentText.startsWith("/**")) {
      continue;
    }
    parsedTags.push(...parseCommentBlock(commentText, { offset: range.pos }).tags);
  }

  return parsedTags;
}

function resolveDiscriminatorProperty(
  node: DiscriminatorDeclarationNode,
  checker: ts.TypeChecker,
  fieldName: string
): ResolvedDiscriminatorProperty | null {
  const subjectType = checker.getTypeAtLocation(node);
  const propertySymbol = subjectType.getProperty(fieldName);
  if (propertySymbol === undefined) {
    return null;
  }

  const declaration =
    propertySymbol.valueDeclaration ??
    propertySymbol.declarations?.find(
      (candidate) => ts.isPropertyDeclaration(candidate) || ts.isPropertySignature(candidate)
    ) ??
    propertySymbol.declarations?.[0];

  return {
    declaration,
    type: checker.getTypeOfSymbolAtLocation(propertySymbol, declaration ?? node),
    optional:
      !!(propertySymbol.flags & ts.SymbolFlags.Optional) ||
      (declaration !== undefined &&
        "questionToken" in declaration &&
        declaration.questionToken !== undefined),
  };
}

function isLocalTypeParameterName(
  node: DiscriminatorDeclarationNode,
  typeParameterName: string
): boolean {
  return (
    node.typeParameters?.some((typeParameter) => typeParameter.name.text === typeParameterName) ??
    false
  );
}

function isNullishSemanticType(type: ts.Type): boolean {
  if (
    type.flags &
    (ts.TypeFlags.Null |
      ts.TypeFlags.Undefined |
      ts.TypeFlags.Void |
      ts.TypeFlags.Unknown |
      ts.TypeFlags.Any)
  ) {
    return true;
  }

  return type.isUnion() && type.types.some((member) => isNullishSemanticType(member));
}

function isStringLikeSemanticType(
  type: ts.Type,
  checker: ts.TypeChecker,
  seen = new Set<ts.Type>()
): boolean {
  if (seen.has(type)) {
    return false;
  }
  seen.add(type);

  if (type.flags & ts.TypeFlags.StringLike) {
    return true;
  }

  if (type.isUnion()) {
    return (
      type.types.length > 0 &&
      type.types.every((member) => isStringLikeSemanticType(member, checker, seen))
    );
  }

  const baseConstraint = checker.getBaseConstraintOfType(type);
  if (baseConstraint !== undefined && baseConstraint !== type) {
    return isStringLikeSemanticType(baseConstraint, checker, seen);
  }

  return false;
}

function getObjectLikeTypeAliasMembers(typeNode: ts.TypeNode): readonly ts.TypeElement[] | null {
  if (ts.isParenthesizedTypeNode(typeNode)) {
    return getObjectLikeTypeAliasMembers(typeNode.type);
  }

  if (ts.isTypeLiteralNode(typeNode)) {
    return [...typeNode.members];
  }

  if (ts.isIntersectionTypeNode(typeNode)) {
    const members: ts.TypeElement[] = [];
    for (const intersectionMember of typeNode.types) {
      const resolvedMembers = getObjectLikeTypeAliasMembers(intersectionMember);
      if (resolvedMembers === null) {
        return null;
      }
      members.push(...resolvedMembers);
    }
    return members;
  }

  return null;
}

function extractDiscriminatorDirective(
  node: DiscriminatorDeclarationNode,
  file: string,
  diagnostics: ConstraintSemanticDiagnostic[]
): DiscriminatorDirective | null {
  const discriminatorTags = getLeadingParsedTags(node).filter(
    (tag) => tag.normalizedTagName === "discriminator"
  );
  if (discriminatorTags.length === 0) {
    return null;
  }

  const [firstTag, ...duplicateTags] = discriminatorTags;
  for (const _duplicateTag of duplicateTags) {
    diagnostics.push(
      makeAnalysisDiagnostic(
        "DUPLICATE_TAG",
        'Duplicate "@discriminator" tag. Only one discriminator declaration is allowed per declaration.',
        provenanceForNode(node, file)
      )
    );
  }

  if (firstTag === undefined) {
    return null;
  }

  const firstTarget = firstTag.target;
  if (firstTarget?.path === null || firstTarget?.valid !== true) {
    diagnostics.push(
      makeAnalysisDiagnostic(
        "INVALID_TAG_ARGUMENT",
        'Tag "@discriminator" requires a direct path target like ":kind".',
        provenanceForNode(node, file)
      )
    );
    return null;
  }

  if (firstTarget.path.segments.length !== 1) {
    diagnostics.push(
      makeAnalysisDiagnostic(
        "INVALID_TAG_ARGUMENT",
        'Tag "@discriminator" only supports direct property targets in v1; nested paths are out of scope.',
        provenanceForNode(node, file)
      )
    );
    return null;
  }

  const typeParameterName = firstTag.argumentText.trim();
  if (!/^[A-Za-z_$][\w$]*$/u.test(typeParameterName)) {
    diagnostics.push(
      makeAnalysisDiagnostic(
        "INVALID_TAG_ARGUMENT",
        'Tag "@discriminator" requires a local type parameter name as its source operand.',
        provenanceForNode(node, file)
      )
    );
    return null;
  }

  return {
    fieldName: firstTarget.path.segments[0] ?? firstTarget.rawText,
    typeParameterName,
    provenance: provenanceForNode(node, file),
  };
}

function validateDiscriminatorDirective(
  node: DiscriminatorDeclarationNode,
  checker: ts.TypeChecker,
  file: string,
  diagnostics: ConstraintSemanticDiagnostic[]
): DiscriminatorDirective | null {
  const directive = extractDiscriminatorDirective(node, file, diagnostics);
  if (directive === null) {
    return null;
  }

  if (!isLocalTypeParameterName(node, directive.typeParameterName)) {
    diagnostics.push(
      makeAnalysisDiagnostic(
        "INVALID_TAG_ARGUMENT",
        `Tag "@discriminator" references "${directive.typeParameterName}", but the source operand must be a type parameter declared on the same declaration.`,
        directive.provenance
      )
    );
    return null;
  }

  const property = resolveDiscriminatorProperty(node, checker, directive.fieldName);
  if (property === null) {
    diagnostics.push(
      makeAnalysisDiagnostic(
        "UNKNOWN_PATH_TARGET",
        `Tag "@discriminator" targets "${directive.fieldName}", but no direct property with that name exists on this declaration.`,
        directive.provenance
      )
    );
    return null;
  }

  if (property.optional) {
    diagnostics.push(
      makeAnalysisDiagnostic(
        "TYPE_MISMATCH",
        `Discriminator field "${directive.fieldName}" must be required; optional discriminator fields are not supported.`,
        directive.provenance,
        property.declaration !== undefined ? [provenanceForNode(property.declaration, file)] : []
      )
    );
    return null;
  }

  if (isNullishSemanticType(property.type)) {
    diagnostics.push(
      makeAnalysisDiagnostic(
        "TYPE_MISMATCH",
        `Discriminator field "${directive.fieldName}" must not be nullable.`,
        directive.provenance,
        property.declaration !== undefined ? [provenanceForNode(property.declaration, file)] : []
      )
    );
    return null;
  }

  if (!isStringLikeSemanticType(property.type, checker)) {
    diagnostics.push(
      makeAnalysisDiagnostic(
        "TYPE_MISMATCH",
        `Discriminator field "${directive.fieldName}" must be string-like.`,
        directive.provenance,
        property.declaration !== undefined ? [provenanceForNode(property.declaration, file)] : []
      )
    );
    return null;
  }

  return directive;
}

function getConcreteTypeArgumentForDiscriminator(
  node: DiscriminatorDeclarationNode,
  subjectType: ts.Type,
  checker: ts.TypeChecker,
  typeParameterName: string
): ts.Type | null {
  const typeParameterIndex =
    node.typeParameters?.findIndex(
      (typeParameter) => typeParameter.name.text === typeParameterName
    ) ?? -1;
  if (typeParameterIndex < 0) {
    return null;
  }

  const referenceTypeArguments =
    (isTypeReference(subjectType) ? subjectType.typeArguments : undefined) ??
    (subjectType as ts.Type & { aliasTypeArguments?: readonly ts.Type[] }).aliasTypeArguments;
  if (referenceTypeArguments?.[typeParameterIndex] !== undefined) {
    return referenceTypeArguments[typeParameterIndex] ?? null;
  }

  const localTypeParameter = node.typeParameters?.[typeParameterIndex];
  return localTypeParameter === undefined ? null : checker.getTypeAtLocation(localTypeParameter);
}

function resolveLiteralDiscriminatorPropertyValue(
  boundType: ts.Type,
  propertyName: string,
  checker: ts.TypeChecker
): LiteralDiscriminatorPropertyValue {
  const propertySymbol = boundType.getProperty(propertyName);
  if (propertySymbol === undefined) {
    return undefined;
  }

  const declaration = propertySymbol.valueDeclaration ?? propertySymbol.declarations?.[0];
  const anchorNode = declaration ?? boundType.symbol.declarations?.[0] ?? null;
  const resolvedAnchorNode = anchorNode ?? resolveNamedDiscriminatorDeclaration(boundType, checker);
  if (resolvedAnchorNode === null) {
    return undefined;
  }
  const propertyType = checker.getTypeOfSymbolAtLocation(propertySymbol, resolvedAnchorNode);

  if (propertyType.isStringLiteral()) {
    return propertyType.value;
  }

  if (propertyType.isUnion()) {
    const nonNullMembers = propertyType.types.filter(
      (member) => !(member.flags & (ts.TypeFlags.Null | ts.TypeFlags.Undefined))
    );
    if (nonNullMembers.length > 0 && nonNullMembers.every((member) => member.isStringLiteral())) {
      return UNION_VALUED_DISCRIMINATOR_PROPERTY;
    }
  }

  return undefined;
}

function getDiscriminatorIdentityPropertyNames(fieldName: string): readonly string[] {
  return fieldName === "object" ? ["object"] : [fieldName, "object"];
}

function resolveDiscriminatorApiName(
  boundType: ts.Type,
  checker: ts.TypeChecker,
  metadataPolicy: AnalyzerMetadataPolicy
): ResolvedScalarMetadata | undefined {
  const declaration = resolveNamedDiscriminatorDeclaration(boundType, checker);
  if (declaration === null) {
    return undefined;
  }

  const metadata = resolveNodeMetadata(
    metadataPolicy,
    "type",
    getDiscriminatorLogicalName(boundType, declaration, checker),
    declaration,
    checker,
    undefined,
    {
      checker,
      declaration,
      subjectType: boundType,
    }
  );
  return metadata?.apiName;
}

function applyDiscriminatorApiNamePrefix(
  value: string,
  discriminatorOptions: DiscriminatorResolutionOptions | undefined
): string {
  const prefix = discriminatorOptions?.apiNamePrefix;
  return prefix === undefined || prefix === "" ? value : `${prefix}${value}`;
}

function resolveNamedDiscriminatorDeclaration(
  type: ts.Type,
  checker: ts.TypeChecker,
  seen = new Set<ts.Type>()
): ts.Declaration | null {
  if (seen.has(type)) {
    return null;
  }
  seen.add(type);

  const symbol = type.aliasSymbol ?? type.getSymbol();
  if (symbol !== undefined) {
    const aliased =
      symbol.flags & ts.SymbolFlags.Alias ? checker.getAliasedSymbol(symbol) : undefined;
    const targetSymbol = aliased ?? symbol;
    const declaration = targetSymbol.declarations?.find(
      (candidate) =>
        ts.isClassDeclaration(candidate) ||
        ts.isInterfaceDeclaration(candidate) ||
        ts.isTypeAliasDeclaration(candidate) ||
        ts.isEnumDeclaration(candidate)
    );
    if (declaration !== undefined) {
      if (
        ts.isTypeAliasDeclaration(declaration) &&
        ts.isTypeReferenceNode(declaration.type) &&
        checker.getTypeFromTypeNode(declaration.type) !== type
      ) {
        return resolveNamedDiscriminatorDeclaration(
          checker.getTypeFromTypeNode(declaration.type),
          checker,
          seen
        );
      }
      return declaration;
    }
  }

  return null;
}

function resolveDiscriminatorValue(
  boundType: ts.Type | null,
  fieldName: string,
  checker: ts.TypeChecker,
  provenance: Provenance,
  diagnostics: ConstraintSemanticDiagnostic[],
  metadataPolicy: AnalyzerMetadataPolicy,
  allowObjectFallbackForUnionTypeIdentity: boolean
): string | null {
  if (boundType === null) {
    diagnostics.push(
      makeAnalysisDiagnostic(
        "INVALID_TAG_ARGUMENT",
        "Discriminator resolution failed because no concrete type argument is available for the referenced type parameter.",
        provenance
      )
    );
    return null;
  }

  if (boundType.isStringLiteral()) {
    return boundType.value;
  }

  if (boundType.isUnion()) {
    const nonNullMembers = boundType.types.filter(
      (member) => !(member.flags & (ts.TypeFlags.Null | ts.TypeFlags.Undefined))
    );
    if (nonNullMembers.every((member) => member.isStringLiteral())) {
      diagnostics.push(
        makeAnalysisDiagnostic(
          "INVALID_TAG_ARGUMENT",
          "Discriminator resolution for unions of string literals is out of scope for v1.",
          provenance
        )
      );
      return null;
    }
  }

  let sawUnionValuedIdentityProperty = false;
  for (const identityPropertyName of getDiscriminatorIdentityPropertyNames(fieldName)) {
    const literalIdentityValue = resolveLiteralDiscriminatorPropertyValue(
      boundType,
      identityPropertyName,
      checker
    );
    if (literalIdentityValue === UNION_VALUED_DISCRIMINATOR_PROPERTY) {
      // `@discriminator :type T` prefers T.type when it is a singleton literal,
      // but Ref<T>-style wrappers may bind Stripe-like targets whose unrelated
      // `type` field is a union. Defer the v1 union diagnostic until the fallback
      // `object` identity property has had a chance to resolve.
      if (!allowObjectFallbackForUnionTypeIdentity || identityPropertyName !== "type") {
        diagnostics.push(
          makeAnalysisDiagnostic(
            "INVALID_TAG_ARGUMENT",
            "Discriminator resolution for union-valued identity properties is out of scope for v1.",
            provenance
          )
        );
        return null;
      }
      sawUnionValuedIdentityProperty = true;
      continue;
    }
    if (literalIdentityValue !== undefined) {
      return literalIdentityValue;
    }
  }

  if (sawUnionValuedIdentityProperty) {
    diagnostics.push(
      makeAnalysisDiagnostic(
        "INVALID_TAG_ARGUMENT",
        "Discriminator resolution for union-valued identity properties is out of scope for v1.",
        provenance
      )
    );
    return null;
  }

  const apiName = resolveDiscriminatorApiName(boundType, checker, metadataPolicy);
  if (apiName?.source === "explicit") {
    return applyDiscriminatorApiNamePrefix(apiName.value, metadataPolicy.discriminator);
  }
  if (apiName?.source === "inferred") {
    return applyDiscriminatorApiNamePrefix(apiName.value, metadataPolicy.discriminator);
  }

  diagnostics.push(
    makeAnalysisDiagnostic(
      "INVALID_TAG_ARGUMENT",
      "Discriminator resolution could not derive a JSON-facing discriminator value from the referenced type argument.",
      provenance
    )
  );
  return null;
}

function discriminatorFieldAllowsObjectFallback(
  node: DiscriminatorDeclarationNode,
  checker: ts.TypeChecker,
  directive: DiscriminatorDirective
): boolean {
  if (directive.fieldName !== "type") {
    return false;
  }

  const property = resolveDiscriminatorProperty(node, checker, directive.fieldName);
  const propertyTypeNode = getDeclarationTypeNode(property?.declaration);
  return (
    propertyTypeNode !== undefined &&
    isObjectIdentityExtractorTypeNode(propertyTypeNode, checker, directive.typeParameterName)
  );
}

function getDeclarationTypeNode(declaration: ts.Declaration | undefined): ts.TypeNode | undefined {
  if (declaration === undefined) {
    return undefined;
  }

  if (
    (ts.isPropertySignature(declaration) ||
      ts.isPropertyDeclaration(declaration) ||
      ts.isParameter(declaration)) &&
    declaration.type !== undefined
  ) {
    return declaration.type;
  }

  return undefined;
}

function isObjectIdentityExtractorTypeNode(
  typeNode: ts.TypeNode,
  checker: ts.TypeChecker,
  typeParameterName: string,
  seenAliases: Set<ts.TypeAliasDeclaration> = new Set<ts.TypeAliasDeclaration>()
): boolean {
  if (ts.isParenthesizedTypeNode(typeNode)) {
    return isObjectIdentityExtractorTypeNode(
      typeNode.type,
      checker,
      typeParameterName,
      seenAliases
    );
  }

  if (isObjectIndexedAccessTypeNode(typeNode, typeParameterName)) {
    return true;
  }

  if (isObjectConditionalExtractorTypeNode(typeNode, typeParameterName)) {
    return true;
  }

  if (!ts.isTypeReferenceNode(typeNode)) {
    return false;
  }

  const aliasDecl = getTypeAliasDeclarationFromTypeReference(typeNode, checker);
  if (aliasDecl === undefined || seenAliases.has(aliasDecl)) {
    return false;
  }

  const [aliasTypeParameter] = aliasDecl.typeParameters ?? [];
  const [aliasArgument] = typeNode.typeArguments ?? [];
  if (
    aliasTypeParameter === undefined ||
    aliasArgument === undefined ||
    !typeNodeReferencesTypeParameter(aliasArgument, typeParameterName)
  ) {
    return false;
  }

  seenAliases.add(aliasDecl);
  return isObjectIdentityExtractorTypeNode(
    aliasDecl.type,
    checker,
    aliasTypeParameter.name.text,
    seenAliases
  );
}

function isObjectIndexedAccessTypeNode(typeNode: ts.TypeNode, typeParameterName: string): boolean {
  if (!ts.isIndexedAccessTypeNode(typeNode)) {
    return false;
  }

  return (
    typeNodeReferencesTypeParameter(typeNode.objectType, typeParameterName) &&
    isObjectStringLiteralTypeNode(typeNode.indexType)
  );
}

function isObjectConditionalExtractorTypeNode(
  typeNode: ts.TypeNode,
  typeParameterName: string
): boolean {
  if (!ts.isConditionalTypeNode(typeNode)) {
    return false;
  }

  return (
    typeNodeReferencesTypeParameter(typeNode.checkType, typeParameterName) &&
    typeNodeHasObjectProperty(typeNode.extendsType) &&
    typeNodeContainsInferTypeNode(typeNode.extendsType)
  );
}

function typeNodeReferencesTypeParameter(
  typeNode: ts.TypeNode,
  typeParameterName: string
): boolean {
  if (ts.isParenthesizedTypeNode(typeNode)) {
    return typeNodeReferencesTypeParameter(typeNode.type, typeParameterName);
  }

  return ts.isTypeReferenceNode(typeNode)
    ? ts.isIdentifier(typeNode.typeName) && typeNode.typeName.text === typeParameterName
    : false;
}

function isObjectStringLiteralTypeNode(typeNode: ts.TypeNode): boolean {
  return (
    ts.isLiteralTypeNode(typeNode) &&
    ts.isStringLiteral(typeNode.literal) &&
    typeNode.literal.text === "object"
  );
}

function typeNodeHasObjectProperty(typeNode: ts.TypeNode): boolean {
  if (ts.isParenthesizedTypeNode(typeNode)) {
    return typeNodeHasObjectProperty(typeNode.type);
  }

  if (ts.isIntersectionTypeNode(typeNode)) {
    return typeNode.types.some(typeNodeHasObjectProperty);
  }

  if (!ts.isTypeLiteralNode(typeNode)) {
    return false;
  }

  return typeNode.members.some(
    (member) =>
      ts.isPropertySignature(member) &&
      getAnalyzableObjectLikePropertyName(member.name) === "object"
  );
}

function typeNodeContainsInferTypeNode(typeNode: ts.TypeNode): boolean {
  if (ts.isInferTypeNode(typeNode)) {
    return true;
  }

  let found = false;
  const visit = (node: ts.Node): void => {
    if (found) {
      return;
    }
    if (ts.isInferTypeNode(node)) {
      found = true;
      return;
    }
    ts.forEachChild(node, visit);
  };
  visit(typeNode);
  return found;
}

function getDeclarationName(node: ts.Declaration): string {
  if (
    ts.isClassDeclaration(node) ||
    ts.isInterfaceDeclaration(node) ||
    ts.isTypeAliasDeclaration(node) ||
    ts.isEnumDeclaration(node)
  ) {
    return node.name?.text ?? "anonymous";
  }

  return "anonymous";
}

function getResolvedTypeArguments(type: ts.Type): readonly ts.Type[] {
  return (
    (isTypeReference(type) ? type.typeArguments : undefined) ??
    (type as ts.Type & { aliasTypeArguments?: readonly ts.Type[] }).aliasTypeArguments ??
    []
  );
}

function getDiscriminatorLogicalName(
  type: ts.Type,
  declaration: ts.Declaration,
  checker: ts.TypeChecker
): string {
  const baseName = getDeclarationName(declaration);
  const typeArguments = getResolvedTypeArguments(type);
  return typeArguments.length === 0
    ? baseName
    : buildInstantiatedReferenceName(baseName, typeArguments, checker);
}

function applyDeclarationDiscriminatorToFields(
  fields: readonly FieldNode[],
  node: DiscriminatorDeclarationNode,
  subjectType: ts.Type,
  checker: ts.TypeChecker,
  file: string,
  diagnostics: ConstraintSemanticDiagnostic[],
  metadataPolicy: AnalyzerMetadataPolicy
): FieldNode[] {
  const directive = validateDiscriminatorDirective(node, checker, file, diagnostics);
  if (directive === null) {
    return [...fields];
  }

  const discriminatorValue = resolveDiscriminatorValue(
    getConcreteTypeArgumentForDiscriminator(
      node,
      subjectType,
      checker,
      directive.typeParameterName
    ),
    directive.fieldName,
    checker,
    directive.provenance,
    diagnostics,
    metadataPolicy,
    discriminatorFieldAllowsObjectFallback(node, checker, directive)
  );
  if (discriminatorValue === null) {
    return [...fields];
  }

  return fields.map((field) =>
    field.name === directive.fieldName
      ? {
          ...field,
          type: {
            kind: "enum",
            members: [{ value: discriminatorValue }],
          },
        }
      : field
  );
}

function buildInstantiatedReferenceName(
  baseName: string,
  typeArguments: readonly ts.Type[],
  checker: ts.TypeChecker
): string {
  const renderedArguments = typeArguments
    .map((typeArgument) =>
      checker
        .typeToString(typeArgument)
        .replace(/[^A-Za-z0-9]+/g, "_")
        .replace(/^_+|_+$/g, "")
    )
    .filter((value) => value !== "");

  return renderedArguments.length === 0 ? baseName : `${baseName}__${renderedArguments.join("__")}`;
}

function extractReferenceTypeArguments(
  type: ts.Type,
  checker: ts.TypeChecker,
  file: string,
  typeRegistry: Record<string, TypeDefinition>,
  visiting: Set<ts.Type>,
  sourceNode: ts.Node | undefined,
  metadataPolicy: AnalyzerMetadataPolicy,
  extensionRegistry: ExtensionRegistry | undefined,
  diagnostics: ConstraintSemanticDiagnostic[] | undefined
): readonly { readonly tsType: ts.Type; readonly typeNode: TypeNode }[] {
  const sourceTypeNode =
    sourceNode === undefined ? undefined : extractTypeNodeFromSource(sourceNode);
  if (sourceTypeNode === undefined) {
    return [];
  }

  const unwrapParentheses = (typeNode: ts.TypeNode): ts.TypeNode =>
    ts.isParenthesizedTypeNode(typeNode) ? unwrapParentheses(typeNode.type) : typeNode;

  const directTypeNode = unwrapParentheses(sourceTypeNode);
  const referenceTypeNode = ts.isTypeReferenceNode(directTypeNode)
    ? directTypeNode
    : (() => {
        const resolvedTypeNode = resolveAliasedTypeNode(directTypeNode, checker);
        return ts.isTypeReferenceNode(resolvedTypeNode) ? resolvedTypeNode : null;
      })();
  if (referenceTypeNode?.typeArguments === undefined) {
    return [];
  }

  return referenceTypeNode.typeArguments.map((argumentNode) => {
    const argumentType = checker.getTypeFromTypeNode(argumentNode);

    // If the type argument is a named type declared outside the current
    // analysis root file, emit a synthetic opaque reference TypeNode
    // instead of recursing into its declaration. This preserves the name
    // for buildInstantiatedReferenceName while avoiding stack overflows on
    // deeply-nested types (e.g. Stripe.Customer) used as phantom parameters
    // (e.g. Ref<T>). Note: this path does NOT populate typeRegistry —
    // callers that need a resolved $defs entry must get it via the parent
    // type's property walk.
    const baseSymbol = argumentType.aliasSymbol ?? argumentType.getSymbol();
    const argumentSymbol =
      baseSymbol !== undefined && baseSymbol.flags & ts.SymbolFlags.Alias
        ? checker.getAliasedSymbol(baseSymbol)
        : baseSymbol;
    const argumentDecl = argumentSymbol?.declarations?.[0];
    if (argumentDecl !== undefined && argumentDecl.getSourceFile().fileName !== file) {
      const argumentName = argumentSymbol?.getName() ?? baseSymbol?.getName();
      if (argumentName !== undefined) {
        return {
          tsType: argumentType,
          typeNode: {
            kind: "reference",
            name: argumentName,
            typeArguments: [],
          },
        };
      }
    }

    return {
      tsType: argumentType,
      typeNode: resolveTypeNode(
        argumentType,
        checker,
        file,
        typeRegistry,
        visiting,
        argumentNode,
        metadataPolicy,
        extensionRegistry,
        diagnostics
      ),
    };
  });
}

function applyDiscriminatorToObjectProperties(
  properties: readonly ObjectProperty[],
  node: DiscriminatorDeclarationNode,
  subjectType: ts.Type,
  checker: ts.TypeChecker,
  file: string,
  diagnostics: ConstraintSemanticDiagnostic[],
  metadataPolicy: AnalyzerMetadataPolicy
): readonly ObjectProperty[] {
  const directive = validateDiscriminatorDirective(node, checker, file, diagnostics);
  if (directive === null) {
    return properties;
  }

  const discriminatorValue = resolveDiscriminatorValue(
    getConcreteTypeArgumentForDiscriminator(
      node,
      subjectType,
      checker,
      directive.typeParameterName
    ),
    directive.fieldName,
    checker,
    directive.provenance,
    diagnostics,
    metadataPolicy,
    discriminatorFieldAllowsObjectFallback(node, checker, directive)
  );
  if (discriminatorValue === null) {
    return properties;
  }

  return properties.map((property) =>
    property.name === directive.fieldName
      ? {
          ...property,
          type: {
            kind: "enum",
            members: [{ value: discriminatorValue }],
          },
        }
      : property
  );
}

// =============================================================================
// IR FIELD ANALYSIS — PRIVATE
// =============================================================================

/**
 * Analyzes a class property declaration into a canonical IR FieldNode.
 */
function analyzeFieldToIR(
  prop: ts.PropertyDeclaration,
  checker: ts.TypeChecker,
  file: string,
  typeRegistry: Record<string, TypeDefinition>,
  visiting: Set<ts.Type>,
  diagnostics: ConstraintSemanticDiagnostic[],
  hostType: ts.Type,
  metadataPolicy: AnalyzerMetadataPolicy,
  extensionRegistry?: ExtensionRegistry
): FieldNode | null {
  const name = resolveAnalyzedMemberName(prop, checker, file, diagnostics);
  if (name === null) {
    return null;
  }

  const tsType = checker.getTypeAtLocation(prop);
  const optional = prop.questionToken !== undefined;
  const provenance = provenanceForNode(prop, file);

  // Resolve ts.Type → TypeNode
  let type = resolveTypeNode(
    tsType,
    checker,
    file,
    typeRegistry,
    visiting,
    prop,
    metadataPolicy,
    extensionRegistry,
    diagnostics
  );

  // Collect constraints
  const constraints: ConstraintNode[] = [];

  // Inherit constraints from type alias declarations (lower precedence)
  if (prop.type && !shouldEmitPrimitiveAliasDefinition(prop.type, checker)) {
    constraints.push(
      ...extractTypeAliasConstraintNodes(prop.type, checker, file, extensionRegistry)
    );
  }

  // Extract JSDoc constraints
  const docResult = extractJSDocParseResult(
    prop,
    file,
    makeParseOptions(extensionRegistry, type, checker, tsType, hostType)
  );
  constraints.push(...docResult.constraints);
  diagnostics.push(...docResult.diagnostics);

  // Collect annotations
  let annotations: AnnotationNode[] = [];

  // JSDoc annotations (@displayName, @deprecated, summary, @remarks)
  annotations.push(...docResult.annotations);

  // Default value annotation
  const defaultAnnotation = extractDefaultValueAnnotation(prop.initializer, file);
  if (defaultAnnotation && !annotations.some((a) => a.annotationKind === "defaultValue")) {
    annotations.push(defaultAnnotation);
  }

  ({ type, annotations } = applyEnumMemberDisplayNames(type, annotations));
  const metadata = resolveNodeMetadata(
    metadataPolicy,
    "field",
    name,
    prop,
    checker,
    extensionRegistry,
    {
      checker,
      declaration: prop,
      subjectType: tsType,
      hostType,
    }
  );

  return {
    kind: "field",
    name,
    ...(metadata !== undefined && { metadata }),
    type,
    required: !optional,
    constraints,
    annotations,
    provenance,
  };
}

/**
 * Analyzes an interface/type-alias property signature into a canonical IR FieldNode.
 */
function analyzeInterfacePropertyToIR(
  prop: ts.PropertySignature,
  checker: ts.TypeChecker,
  file: string,
  typeRegistry: Record<string, TypeDefinition>,
  visiting: Set<ts.Type>,
  diagnostics: ConstraintSemanticDiagnostic[],
  hostType: ts.Type,
  metadataPolicy: AnalyzerMetadataPolicy,
  extensionRegistry?: ExtensionRegistry
): FieldNode | null {
  const name = resolveAnalyzedMemberName(prop, checker, file, diagnostics);
  if (name === null) {
    return null;
  }
  const tsType = checker.getTypeAtLocation(prop);
  const optional = prop.questionToken !== undefined;
  const provenance = provenanceForNode(prop, file);

  // Resolve ts.Type → TypeNode
  let type = resolveTypeNode(
    tsType,
    checker,
    file,
    typeRegistry,
    visiting,
    prop,
    metadataPolicy,
    extensionRegistry,
    diagnostics
  );

  // Collect constraints
  const constraints: ConstraintNode[] = [];

  // Inherit constraints from type alias declarations
  if (prop.type && !shouldEmitPrimitiveAliasDefinition(prop.type, checker)) {
    constraints.push(
      ...extractTypeAliasConstraintNodes(prop.type, checker, file, extensionRegistry)
    );
  }

  // JSDoc constraints
  const docResult = extractJSDocParseResult(
    prop,
    file,
    makeParseOptions(extensionRegistry, type, checker, tsType, hostType)
  );
  constraints.push(...docResult.constraints);
  diagnostics.push(...docResult.diagnostics);

  // Collect annotations
  let annotations: AnnotationNode[] = [];

  // JSDoc annotations (@displayName, @deprecated, summary, @remarks)
  annotations.push(...docResult.annotations);

  ({ type, annotations } = applyEnumMemberDisplayNames(type, annotations));
  const metadata = resolveNodeMetadata(
    metadataPolicy,
    "field",
    name,
    prop,
    checker,
    extensionRegistry,
    {
      checker,
      declaration: prop,
      subjectType: tsType,
      hostType,
    }
  );

  return {
    kind: "field",
    name,
    ...(metadata !== undefined && { metadata }),
    type,
    required: !optional,
    constraints,
    annotations,
    provenance,
  };
}

function findDuplicateObjectLikeTypeAliasPropertyNames(
  members: readonly ts.TypeElement[],
  checker: ts.TypeChecker
): string[] {
  const seen = new Set<string>();
  const duplicates = new Set<string>();

  for (const member of members) {
    if (!ts.isPropertySignature(member)) {
      continue;
    }

    const name = getAnalyzableObjectLikePropertyName(member.name, checker);
    if (name === null) {
      continue;
    }

    if (seen.has(name)) {
      duplicates.add(name);
      continue;
    }

    seen.add(name);
  }

  return [...duplicates].sort();
}

/**
 * How a declared member name maps onto a schema property name.
 *
 * - `resolved`: the member becomes a property with this name.
 * - `excluded`: the member is intentionally left out of the schema (private
 *   identifiers and symbol keys, which JSON cannot represent).
 * - `unresolvable`: a computed name whose type is not a single string or number
 *   literal, so no property name can be derived. TypeScript types such a member
 *   as an index signature, so it is handled like one, and callers report a
 *   warning rather than leaving it out silently (issue #628).
 */
type AnalyzableMemberName =
  | { readonly kind: "resolved"; readonly name: string }
  | { readonly kind: "excluded" }
  | { readonly kind: "unresolvable" };

function classifyAnalyzableMemberName(
  name: ts.PropertyName,
  checker: ts.TypeChecker | undefined
): AnalyzableMemberName {
  if (ts.isIdentifier(name) || ts.isStringLiteral(name) || ts.isNumericLiteral(name)) {
    return { kind: "resolved", name: name.text };
  }

  if (!ts.isComputedPropertyName(name)) {
    return { kind: "excluded" };
  }

  if (checker === undefined) {
    return { kind: "unresolvable" };
  }

  // Issue #628: `declare [key]: string` with `const key = "title"` names the
  // property `title`. The checker knows the key's literal type, so use it.
  const keyType = checker.getTypeAtLocation(name.expression);
  if (keyType.isStringLiteral()) {
    return { kind: "resolved", name: keyType.value };
  }
  if (keyType.isNumberLiteral()) {
    return { kind: "resolved", name: String(keyType.value) };
  }
  if (keyType.flags & ts.TypeFlags.ESSymbolLike) {
    return { kind: "excluded" };
  }

  return { kind: "unresolvable" };
}

/**
 * Returns the schema property name for a declared member name, or `null` when
 * the member is not emitted. Computed names are resolved through `checker`
 * when it is provided.
 */
export function getAnalyzableObjectLikePropertyName(
  name: ts.PropertyName,
  checker?: ts.TypeChecker
): string | null {
  const classified = classifyAnalyzableMemberName(name, checker);
  return classified.kind === "resolved" ? classified.name : null;
}

/**
 * Resolves the schema property name of a class property or property
 * signature. When a computed name cannot be resolved to one literal, reports
 * a warning and returns `null`: TypeScript types the member as an index
 * signature, and index signatures next to named properties are not emitted.
 */
function resolveAnalyzedMemberName(
  member: ts.PropertyDeclaration | ts.PropertySignature,
  checker: ts.TypeChecker,
  file: string,
  diagnostics: ConstraintSemanticDiagnostic[]
): string | null {
  const classified = classifyAnalyzableMemberName(member.name, checker);
  switch (classified.kind) {
    case "resolved":
      return classified.name;
    case "excluded":
      return null;
    case "unresolvable":
      pushUnresolvableComputedPropertyNameWarning(member, file, diagnostics);
      return null;
  }
}

function pushUnresolvableComputedPropertyNameWarning(
  member: ts.PropertyDeclaration | ts.PropertySignature,
  file: string,
  diagnostics: ConstraintSemanticDiagnostic[]
): void {
  const expression = ts.isComputedPropertyName(member.name)
    ? member.name.expression.getText()
    : member.name.getText();
  diagnostics.push({
    ...makeAnalysisDiagnostic(
      UNRESOLVABLE_COMPUTED_PROPERTY_NAME_DIAGNOSTIC_CODE,
      unresolvableComputedPropertyNameMessage(expression),
      provenanceForNode(member, file)
    ),
    severity: "warning",
  });
}

/**
 * Reports the issue #628 warning for members of an inline type literal. Inline
 * literals have no named declaration to build a field map from, so their
 * members never pass through {@link resolveAnalyzedMemberName}.
 */
function reportUnresolvableComputedMemberNames(
  members: readonly ts.TypeElement[],
  checker: ts.TypeChecker,
  file: string,
  diagnostics: ConstraintSemanticDiagnostic[]
): void {
  for (const member of members) {
    if (
      ts.isPropertySignature(member) &&
      classifyAnalyzableMemberName(member.name, checker).kind === "unresolvable"
    ) {
      pushUnresolvableComputedPropertyNameWarning(member, file, diagnostics);
    }
  }
}

/**
 * Rewrites enum-member display-name annotations into EnumMember.label
 * values and strips those annotations from the field-level annotation list.
 *
 * The TSDoc surface uses `@displayName :value Label` for enum member labels.
 * Plain `@displayName Label` annotations remain as field-level titles.
 */
function applyEnumMemberDisplayNames(
  type: TypeNode,
  annotations: readonly AnnotationNode[]
): { type: TypeNode; annotations: AnnotationNode[] } {
  if (
    !annotations.some(
      (annotation) =>
        annotation.annotationKind === "displayName" && annotation.value.trim().startsWith(":")
    )
  ) {
    return { type, annotations: [...annotations] };
  }

  const consumed = new Set<AnnotationNode>();
  const nextType = rewriteEnumDisplayNames(type, annotations, consumed);

  if (consumed.size === 0) {
    return { type, annotations: [...annotations] };
  }

  return {
    type: nextType,
    annotations: annotations.filter((annotation) => !consumed.has(annotation)),
  };
}

function rewriteEnumDisplayNames(
  type: TypeNode,
  annotations: readonly AnnotationNode[],
  consumed: Set<AnnotationNode>
): TypeNode {
  switch (type.kind) {
    case "enum":
      return applyEnumMemberDisplayNamesToEnum(type, annotations, consumed);

    case "union": {
      return {
        ...type,
        members: type.members.map((member) =>
          rewriteEnumDisplayNames(member, annotations, consumed)
        ),
      };
    }

    default:
      return type;
  }
}

function applyEnumMemberDisplayNamesToEnum(
  type: EnumTypeNode,
  annotations: readonly AnnotationNode[],
  consumed: Set<AnnotationNode>
): EnumTypeNode {
  const labels = new Map<string, string>();

  for (const annotation of annotations) {
    if (annotation.annotationKind !== "displayName") continue;

    const parsed = parseEnumMemberDisplayName(annotation.value);
    if (!parsed) continue;

    // Once parsed as a member-target display name, never let it fall back to a
    // field-level title, even if the target value does not exist.
    consumed.add(annotation);

    const member = type.members.find((m) => String(m.value) === parsed.value);
    if (!member) continue;

    labels.set(String(member.value), parsed.label);
  }

  if (labels.size === 0) {
    return type;
  }

  return {
    ...type,
    members: type.members.map((member) => {
      const label = labels.get(String(member.value));
      return label !== undefined ? { ...member, label } : member;
    }),
  };
}

function parseEnumMemberDisplayName(value: string): { value: string; label: string } | null {
  const trimmed = value.trim();
  const match = /^:([^\s]+)\s+([\s\S]+)$/.exec(trimmed);
  if (!match?.[1] || !match[2]) return null;

  const label = match[2].trim();
  if (label === "") return null;

  return { value: match[1], label };
}

// =============================================================================
// TYPE RESOLUTION — ts.Type → TypeNode
// =============================================================================

/**
 * Resolves a TypeScript type to a canonical IR TypeNode.
 */
export function resolveTypeNode(
  type: ts.Type,
  checker: ts.TypeChecker,
  file: string,
  typeRegistry: Record<string, TypeDefinition>,
  visiting: Set<ts.Type>,
  sourceNode?: ts.Node,
  metadataPolicy: AnalyzerMetadataPolicy = createAnalyzerMetadataPolicy(undefined),
  extensionRegistry?: ExtensionRegistry,
  diagnostics?: ConstraintSemanticDiagnostic[]
): TypeNode {
  // Unified custom-type resolution: tries name → symbol → brand in sequence,
  // strips nullish unions, and returns the first match. Shared with
  // `tsdoc-parser.ts`'s path-target broadening check.
  const customTypeLookup = resolveCustomTypeFromTsType(
    type,
    checker,
    extensionRegistry,
    sourceNode
  );
  if (customTypeLookup !== null) {
    return {
      kind: "custom",
      typeId: customTypeIdFromLookup(customTypeLookup),
      payload: null,
    };
  }
  const primitiveAlias = tryResolveNamedPrimitiveAlias(
    type,
    checker,
    file,
    typeRegistry,
    visiting,
    sourceNode,
    metadataPolicy,
    extensionRegistry,
    diagnostics
  );
  if (primitiveAlias) {
    return primitiveAlias;
  }

  // --- Integer-branded types (must check before Number) ---
  if (_isIntegerBrandedType(type)) {
    return { kind: "primitive", primitiveKind: "integer" };
  }

  // --- Primitives ---
  if (type.flags & ts.TypeFlags.String) {
    return { kind: "primitive", primitiveKind: "string" };
  }
  if (type.flags & ts.TypeFlags.Number) {
    return { kind: "primitive", primitiveKind: "number" };
  }
  if (type.flags & (ts.TypeFlags.BigInt | ts.TypeFlags.BigIntLiteral)) {
    return { kind: "primitive", primitiveKind: "bigint" };
  }
  if (type.flags & ts.TypeFlags.Boolean) {
    return { kind: "primitive", primitiveKind: "boolean" };
  }
  if (type.flags & ts.TypeFlags.Null) {
    return { kind: "primitive", primitiveKind: "null" };
  }
  if (type.flags & ts.TypeFlags.Undefined) {
    // Undefined maps to null for nullable semantics in JSON Schema
    return { kind: "primitive", primitiveKind: "null" };
  }
  if (type.flags & ts.TypeFlags.Void) {
    // Void (e.g. `Promise<void>` return types) maps to null — matches the
    // treatment of `undefined` and avoids collisions with actual `string` types.
    return { kind: "primitive", primitiveKind: "null" };
  }

  // --- String and number literals ---
  // A single literal is a one-member enum. Apply a member label
  // (`@displayName :value Label`) from the source declaration the same way
  // union-of-literal enums do, so a property typed by a generic parameter that
  // was instantiated with one literal keeps its label (issue #629).
  if (type.isStringLiteral() || type.isNumberLiteral()) {
    const label =
      sourceNode === undefined
        ? undefined
        : extractDisplayNameMetadata(sourceNode).memberDisplayNames.get(String(type.value));
    return {
      kind: "enum",
      members: [label !== undefined ? { value: type.value, label } : { value: type.value }],
    };
  }

  // --- Union types ---
  if (type.isUnion()) {
    return resolveUnionType(
      type,
      checker,
      file,
      typeRegistry,
      visiting,
      sourceNode,
      metadataPolicy,
      extensionRegistry,
      diagnostics
    );
  }

  // --- Array types ---
  if (checker.isArrayType(type)) {
    return resolveArrayType(
      type,
      checker,
      file,
      typeRegistry,
      visiting,
      sourceNode,
      metadataPolicy,
      extensionRegistry,
      diagnostics
    );
  }

  if (isIntersectionType(type)) {
    const sourceTypeNode =
      sourceNode === undefined ? undefined : extractTypeNodeFromSource(sourceNode);
    const resolvedSourceTypeNode =
      sourceTypeNode === undefined ? undefined : resolveAliasedTypeNode(sourceTypeNode, checker);
    if (
      resolvedSourceTypeNode !== undefined &&
      getObjectLikeTypeAliasMembers(resolvedSourceTypeNode) !== null
    ) {
      return resolveObjectType(
        type,
        checker,
        file,
        typeRegistry,
        visiting,
        sourceNode,
        metadataPolicy,
        extensionRegistry,
        diagnostics
      );
    }

    if (
      resolvedSourceTypeNode !== undefined &&
      isResolvableObjectLikeAliasTypeNode(resolvedSourceTypeNode) &&
      isSemanticallyPlainObjectLikeType(type, checker)
    ) {
      return resolveObjectType(
        type,
        checker,
        file,
        typeRegistry,
        visiting,
        sourceNode,
        metadataPolicy,
        extensionRegistry,
        diagnostics
      );
    }
  }

  // --- Object types ---
  if (isObjectType(type)) {
    return resolveObjectType(
      type,
      checker,
      file,
      typeRegistry,
      visiting,
      sourceNode,
      metadataPolicy,
      extensionRegistry,
      diagnostics
    );
  }

  // --- Fallback: treat any/unknown/unresolved types as string ---
  // This includes `any`, `unknown`, type parameters (e.g. `payload: T` inside
  // `Envelope<T>` when walking the declaration), conditional types, indexed
  // access types, and other patterns the analyzer cannot represent in the
  // canonical IR. Promise-unwrapping failures (see `unwrapPromiseType` in
  // `packages/build/src/generators/discovered-schema.ts`) are caught separately
  // to surface the most common cause of silent data loss.
  return { kind: "primitive", primitiveKind: "string" };
}

function tryResolveNamedPrimitiveAlias(
  type: ts.Type,
  checker: ts.TypeChecker,
  file: string,
  typeRegistry: Record<string, TypeDefinition>,
  visiting: Set<ts.Type>,
  sourceNode?: ts.Node,
  metadataPolicy: AnalyzerMetadataPolicy = createAnalyzerMetadataPolicy(undefined),
  extensionRegistry?: ExtensionRegistry,
  diagnostics?: ConstraintSemanticDiagnostic[]
): TypeNode | null {
  if (
    !(
      type.flags &
      (ts.TypeFlags.String |
        ts.TypeFlags.Number |
        ts.TypeFlags.BigInt |
        ts.TypeFlags.BigIntLiteral |
        ts.TypeFlags.Boolean |
        ts.TypeFlags.Null)
    ) &&
    !_isIntegerBrandedType(type)
  ) {
    return null;
  }

  const aliasDecl =
    type.aliasSymbol?.declarations?.find(ts.isTypeAliasDeclaration) ??
    getReferencedTypeAliasDeclaration(sourceNode, checker);
  if (!aliasDecl) {
    return null;
  }

  const aliasName = aliasDecl.name.text;
  const aliasProvenance = provenanceForDeclaration(aliasDecl, file);
  assertTypeRegistryDeclarationSource(typeRegistry, aliasName, aliasProvenance);
  if (!typeRegistry[aliasName]) {
    const aliasType = checker.getTypeFromTypeNode(aliasDecl.type);
    const constraints = [
      ...extractJSDocConstraintNodes(aliasDecl, file, makeParseOptions(extensionRegistry)),
      ...extractTypeAliasConstraintNodes(aliasDecl.type, checker, file, extensionRegistry),
    ];
    // Issue #374: collect inheritable annotations (e.g., @format) from the
    // type-alias derivation chain so that `type WorkEmail = BaseEmail` inherits
    // `@format email` from `BaseEmail`.
    const localAnnotations = extractJSDocAnnotationNodes(
      aliasDecl,
      file,
      makeParseOptions(extensionRegistry)
    );
    const inheritedAnnotations = collectInheritedTypeAnnotations(
      aliasDecl,
      localAnnotations,
      checker,
      extensionRegistry
    );
    const annotations = [...localAnnotations, ...inheritedAnnotations];
    const metadata = resolveNodeMetadata(
      metadataPolicy,
      "type",
      aliasName,
      aliasDecl,
      checker,
      extensionRegistry,
      {
        checker,
        declaration: aliasDecl,
        subjectType: aliasType,
      }
    );
    typeRegistry[aliasName] = {
      name: aliasName,
      ...(metadata !== undefined && { metadata }),
      type: resolveAliasedPrimitiveTarget(
        aliasType,
        checker,
        file,
        typeRegistry,
        visiting,
        metadataPolicy,
        extensionRegistry,
        diagnostics
      ),
      ...(constraints.length > 0 && { constraints }),
      ...(annotations.length > 0 && { annotations }),
      provenance: aliasProvenance,
    };
  }

  return { kind: "reference", name: aliasName, typeArguments: [] };
}

function getReferencedTypeAliasDeclaration(
  sourceNode: ts.Node | undefined,
  checker: ts.TypeChecker
): ts.TypeAliasDeclaration | undefined {
  const typeNode =
    sourceNode &&
    (ts.isPropertyDeclaration(sourceNode) ||
      ts.isPropertySignature(sourceNode) ||
      ts.isParameter(sourceNode))
      ? sourceNode.type
      : undefined;
  if (!typeNode || !ts.isTypeReferenceNode(typeNode)) {
    return undefined;
  }

  return getTypeAliasDeclarationFromTypeReference(typeNode, checker);
}

/**
 * Attempts to recover the original type alias name and declaration for a type
 * that may have lost its `aliasSymbol` due to TypeScript synthesizing a wrapper
 * union (e.g. `Currency | undefined` for an optional property `currency?: Currency`).
 *
 * First tries the standard `getNamedTypeName` / `getNamedTypeDeclaration` lookup.
 * When that fails (returns null), falls back to inspecting the source node's type
 * annotation via `getReferencedTypeAliasDeclaration`.
 *
 * The caller decides what to do with the recovered declaration — this function
 * does NOT filter by whether the alias's underlying type is a union, object, or
 * anything else. That keeps the helper generic and lets callers apply their own
 * constraints.
 *
 * Returns `{ typeName, namedDecl }` on success, or `null` if no alias can be found.
 */
function resolveNamedTypeWithSourceRecovery(
  type: ts.Type,
  sourceNode: ts.Node | undefined,
  checker: ts.TypeChecker
): {
  typeName: string;
  namedDecl: ts.ClassDeclaration | ts.InterfaceDeclaration | ts.TypeAliasDeclaration;
} | null {
  const typeName = getNamedTypeName(type);
  const namedDecl = getNamedTypeDeclaration(type);

  if (typeName !== null && namedDecl !== undefined) {
    return { typeName, namedDecl };
  }

  if (sourceNode === undefined) {
    return null;
  }

  const refAliasDecl = getReferencedTypeAliasDeclaration(sourceNode, checker);
  if (refAliasDecl === undefined) {
    return null;
  }

  return { typeName: refAliasDecl.name.text, namedDecl: refAliasDecl };
}

function shouldEmitPrimitiveAliasDefinition(
  typeNode: ts.TypeNode,
  checker: ts.TypeChecker
): boolean {
  if (!ts.isTypeReferenceNode(typeNode)) {
    return false;
  }

  const aliasDecl = getTypeAliasDeclarationFromTypeReference(typeNode, checker);
  if (!aliasDecl) {
    return false;
  }

  const resolved = checker.getTypeFromTypeNode(aliasDecl.type);
  return !!(
    resolved.flags &
    (ts.TypeFlags.String |
      ts.TypeFlags.Number |
      ts.TypeFlags.BigInt |
      ts.TypeFlags.BigIntLiteral |
      ts.TypeFlags.Boolean |
      ts.TypeFlags.Null)
  );
}

function resolveAliasedPrimitiveTarget(
  type: ts.Type,
  checker: ts.TypeChecker,
  file: string,
  typeRegistry: Record<string, TypeDefinition>,
  visiting: Set<ts.Type>,
  metadataPolicy: AnalyzerMetadataPolicy = createAnalyzerMetadataPolicy(undefined),
  extensionRegistry?: ExtensionRegistry,
  diagnostics?: ConstraintSemanticDiagnostic[],
  visitedAliases: Set<ts.TypeAliasDeclaration> = new Set<ts.TypeAliasDeclaration>()
): TypeNode {
  const nestedAliasDecl = type.aliasSymbol?.declarations?.find(ts.isTypeAliasDeclaration);
  if (nestedAliasDecl !== undefined && !visitedAliases.has(nestedAliasDecl)) {
    visitedAliases.add(nestedAliasDecl);
    return resolveAliasedPrimitiveTarget(
      checker.getTypeFromTypeNode(nestedAliasDecl.type),
      checker,
      file,
      typeRegistry,
      visiting,
      metadataPolicy,
      extensionRegistry,
      diagnostics,
      visitedAliases
    );
  }

  if (_isIntegerBrandedType(type)) {
    return { kind: "primitive", primitiveKind: "integer" };
  }
  if (type.flags & ts.TypeFlags.String) {
    return { kind: "primitive", primitiveKind: "string" };
  }
  if (type.flags & ts.TypeFlags.Number) {
    return { kind: "primitive", primitiveKind: "number" };
  }
  if (type.flags & (ts.TypeFlags.BigInt | ts.TypeFlags.BigIntLiteral)) {
    return { kind: "primitive", primitiveKind: "bigint" };
  }
  if (type.flags & ts.TypeFlags.Boolean) {
    return { kind: "primitive", primitiveKind: "boolean" };
  }
  if (type.flags & ts.TypeFlags.Null) {
    return { kind: "primitive", primitiveKind: "null" };
  }

  return resolveTypeNode(
    type,
    checker,
    file,
    typeRegistry,
    visiting,
    undefined,
    metadataPolicy,
    extensionRegistry,
    diagnostics
  );
}

function resolveUnionType(
  type: ts.UnionType,
  checker: ts.TypeChecker,
  file: string,
  typeRegistry: Record<string, TypeDefinition>,
  visiting: Set<ts.Type>,
  sourceNode?: ts.Node,
  metadataPolicy: AnalyzerMetadataPolicy = createAnalyzerMetadataPolicy(undefined),
  extensionRegistry?: ExtensionRegistry,
  diagnostics?: ConstraintSemanticDiagnostic[]
): TypeNode {
  // Recovery for optional properties: TypeScript synthesizes e.g. `Currency | undefined`
  // for `currency?: Currency`, or `Address | undefined` for `addr?: Address`. The
  // synthesized wrapper union loses the `aliasSymbol` from the original alias, so
  // `getNamedTypeName` returns null and the type gets inlined at every usage site
  // instead of being deduplicated into `$defs`.
  //
  // We use the centralized helper to fall back to the source node's type annotation.
  // We then accept the recovery only when the alias's underlying type is a union or an
  // object shape — both cases that `resolveUnionType` handles. Primitive-alias cases
  // (plain primitive flags) and branded intersection types (e.g. `Integer`) are excluded
  // because they are handled by `tryResolveNamedPrimitiveAlias` on a per-member basis.
  // See `resolveNamedTypeWithSourceRecovery` for the fallback mechanism.
  const recovered = resolveNamedTypeWithSourceRecovery(type, sourceNode, checker);
  let typeName: string | null = null;
  let namedDecl:
    | ts.ClassDeclaration
    | ts.InterfaceDeclaration
    | ts.TypeAliasDeclaration
    | undefined;
  if (recovered !== null) {
    const recoveredAliasDecl = ts.isTypeAliasDeclaration(recovered.namedDecl)
      ? recovered.namedDecl
      : undefined;
    if (recoveredAliasDecl !== undefined) {
      const aliasUnderlyingType = checker.getTypeFromTypeNode(recoveredAliasDecl.type);
      // Accept recovery only for non-generic union or object-shape aliases.
      // - Generic aliases (e.g. `Ref<T>`) are excluded because recovering the raw alias
      //   name loses type arguments, which would produce an incorrect $ref.
      // - Primitive-alias and branded intersection types (e.g. `Integer`) are excluded
      //   because `tryResolveNamedPrimitiveAlias` handles them on a per-member basis.
      const isNonGeneric =
        recoveredAliasDecl.typeParameters === undefined ||
        recoveredAliasDecl.typeParameters.length === 0;
      if (isNonGeneric && (aliasUnderlyingType.isUnion() || isObjectType(aliasUnderlyingType))) {
        typeName = recovered.typeName;
        namedDecl = recovered.namedDecl;
      }
    } else {
      // Non-alias declarations (interfaces, classes): always accept since these
      // have proper symbol-based names and are not primitive aliases.
      typeName = recovered.typeName;
      namedDecl = recovered.namedDecl;
    }
  }

  if (typeName && typeName in typeRegistry) {
    assertTypeRegistryDeclarationSource(
      typeRegistry,
      typeName,
      provenanceForDeclaration(namedDecl ?? sourceNode, file)
    );
    return { kind: "reference", name: typeName, typeArguments: [] };
  }

  const allTypes = type.types;
  const unionMemberTypeNodes = extractUnionMemberTypeNodes(sourceNode, checker);
  const nonNullSourceNodes = unionMemberTypeNodes.filter(
    (memberTypeNode) => !isNullishTypeNode(resolveAliasedTypeNode(memberTypeNode, checker))
  );
  const nonNullTypes = allTypes.filter(
    (memberType) => !(memberType.flags & (ts.TypeFlags.Null | ts.TypeFlags.Undefined))
  );
  const nonNullMembers = nonNullTypes.map((memberType, index) => ({
    memberType,
    sourceNode:
      nonNullSourceNodes.length === nonNullTypes.length ? nonNullSourceNodes[index] : undefined,
  }));
  const hasNull = allTypes.some((t) => t.flags & ts.TypeFlags.Null);
  const memberDisplayNames = new Map<string, string>();
  if (namedDecl) {
    for (const [value, label] of extractDisplayNameMetadata(namedDecl).memberDisplayNames) {
      memberDisplayNames.set(value, label);
    }
  }
  if (sourceNode) {
    for (const [value, label] of extractDisplayNameMetadata(sourceNode).memberDisplayNames) {
      memberDisplayNames.set(value, label);
    }
  }

  const registerNamed = (result: TypeNode): TypeNode => {
    if (!typeName) {
      return result;
    }
    // If the inner resolution (e.g. resolveObjectType on a recursive alias) already
    // finalized a proper body under this name, don't overwrite it with the reference
    // node we synthesized here — that would destroy the real `$defs` entry and leave
    // a dangling self-reference like `{ "Tree": { "$ref": "#/$defs/Tree" } }`.
    const existing = typeRegistry[typeName];
    const typeProvenance = provenanceForDeclaration(namedDecl ?? sourceNode, file);
    assertTypeRegistryDeclarationSource(typeRegistry, typeName, typeProvenance);
    if (existing !== undefined && existing.type !== RESOLVING_TYPE_PLACEHOLDER) {
      return { kind: "reference", name: typeName, typeArguments: [] };
    }
    const annotations = namedDecl
      ? extractNamedTypeAnnotations(namedDecl, checker, file, extensionRegistry)
      : undefined;
    const metadata =
      namedDecl !== undefined
        ? resolveNodeMetadata(
            metadataPolicy,
            "type",
            typeName,
            namedDecl,
            checker,
            extensionRegistry,
            {
              checker,
              declaration: namedDecl,
              subjectType: type,
            }
          )
        : undefined;
    typeRegistry[typeName] = {
      name: typeName,
      ...(metadata !== undefined && { metadata }),
      type: result,
      ...(annotations !== undefined && annotations.length > 0 && { annotations }),
      provenance: typeProvenance,
    };
    return { kind: "reference", name: typeName, typeArguments: [] };
  };

  const applyMemberLabels = (members: readonly (string | number)[]): EnumMember[] =>
    members.map((value) => {
      const label = memberDisplayNames.get(String(value));
      return label !== undefined ? { value, label } : { value };
    });

  const isBooleanUnion =
    nonNullTypes.length === 2 && nonNullTypes.every((t) => t.flags & ts.TypeFlags.BooleanLiteral);

  if (isBooleanUnion) {
    const boolNode: TypeNode = { kind: "primitive", primitiveKind: "boolean" };
    const result: TypeNode = hasNull
      ? {
          kind: "union",
          members: [boolNode, { kind: "primitive", primitiveKind: "null" }],
        }
      : boolNode;
    return registerNamed(result);
  }

  const allStringLiterals = nonNullTypes.every((t) => t.isStringLiteral());
  if (allStringLiterals && nonNullTypes.length > 0) {
    const stringTypes = nonNullTypes.filter((t): t is ts.StringLiteralType => t.isStringLiteral());
    const enumNode: TypeNode = {
      kind: "enum",
      members: applyMemberLabels(stringTypes.map((t) => t.value)),
    };
    const result: TypeNode = hasNull
      ? {
          kind: "union",
          members: [enumNode, { kind: "primitive", primitiveKind: "null" }],
        }
      : enumNode;
    return registerNamed(result);
  }

  const allNumberLiterals = nonNullTypes.every((t) => t.isNumberLiteral());
  if (allNumberLiterals && nonNullTypes.length > 0) {
    const numberTypes = nonNullTypes.filter((t): t is ts.NumberLiteralType => t.isNumberLiteral());
    const enumNode: TypeNode = {
      kind: "enum",
      members: applyMemberLabels(numberTypes.map((t) => t.value)),
    };
    const result: TypeNode = hasNull
      ? {
          kind: "union",
          members: [enumNode, { kind: "primitive", primitiveKind: "null" }],
        }
      : enumNode;
    return registerNamed(result);
  }

  if (nonNullMembers.length === 1 && nonNullMembers[0]) {
    const inner = resolveTypeNode(
      nonNullMembers[0].memberType,
      checker,
      file,
      typeRegistry,
      visiting,
      nonNullMembers[0].sourceNode ?? sourceNode,
      metadataPolicy,
      extensionRegistry,
      diagnostics
    );
    const result: TypeNode = hasNull
      ? {
          kind: "union",
          members: [inner, { kind: "primitive", primitiveKind: "null" }],
        }
      : inner;
    return registerNamed(result);
  }

  const members = nonNullMembers.map(({ memberType, sourceNode: memberSourceNode }) =>
    resolveTypeNode(
      memberType,
      checker,
      file,
      typeRegistry,
      visiting,
      memberSourceNode ?? sourceNode,
      metadataPolicy,
      extensionRegistry,
      diagnostics
    )
  );
  if (hasNull) {
    members.push({ kind: "primitive", primitiveKind: "null" });
  }
  return registerNamed({ kind: "union", members });
}

function resolveArrayType(
  type: ts.Type,
  checker: ts.TypeChecker,
  file: string,
  typeRegistry: Record<string, TypeDefinition>,
  visiting: Set<ts.Type>,
  sourceNode?: ts.Node,
  metadataPolicy: AnalyzerMetadataPolicy = createAnalyzerMetadataPolicy(undefined),
  extensionRegistry?: ExtensionRegistry,
  diagnostics?: ConstraintSemanticDiagnostic[]
): TypeNode {
  const typeArgs = isTypeReference(type) ? type.typeArguments : undefined;
  const elementType = typeArgs?.[0];
  const elementSourceNode = extractArrayElementTypeNode(sourceNode, checker);

  const items = elementType
    ? resolveTypeNode(
        elementType,
        checker,
        file,
        typeRegistry,
        visiting,
        elementSourceNode,
        metadataPolicy,
        extensionRegistry,
        diagnostics
      )
    : ({ kind: "primitive", primitiveKind: "string" } satisfies TypeNode);

  return { kind: "array", items };
}

/**
 * Returns a `RecordTypeNode` if `type` is a pure dictionary type (string index
 * signature with no named properties), or `null` otherwise.
 *
 * This handles both `Record<string, T>` (a mapped/aliased type) and inline
 * `{ [k: string]: T }` index signature types per spec 003 §2.5.
 */
function tryResolveRecordType(
  type: ts.ObjectType,
  checker: ts.TypeChecker,
  file: string,
  typeRegistry: Record<string, TypeDefinition>,
  visiting: Set<ts.Type>,
  metadataPolicy: AnalyzerMetadataPolicy = createAnalyzerMetadataPolicy(undefined),
  extensionRegistry?: ExtensionRegistry,
  diagnostics?: ConstraintSemanticDiagnostic[]
): RecordTypeNode | null {
  // Only types with no named properties qualify as pure dictionaries.
  if (type.getProperties().length > 0) {
    return null;
  }
  const indexInfo = checker.getIndexInfoOfType(type, ts.IndexKind.String);
  if (!indexInfo) {
    return null;
  }

  const valueType = resolveTypeNode(
    indexInfo.type,
    checker,
    file,
    typeRegistry,
    visiting,
    undefined,
    metadataPolicy,
    extensionRegistry,
    diagnostics
  );
  return { kind: "record", valueType };
}

function typeNodeContainsReference(type: TypeNode, targetName: string): boolean {
  switch (type.kind) {
    case "reference":
      return type.name === targetName;
    case "array":
      return typeNodeContainsReference(type.items, targetName);
    case "record":
      return typeNodeContainsReference(type.valueType, targetName);
    case "union":
      return type.members.some((member) => typeNodeContainsReference(member, targetName));
    case "object":
      return type.properties.some((property) =>
        typeNodeContainsReference(property.type, targetName)
      );
    case "primitive":
    case "enum":
    case "dynamic":
    case "custom":
      return false;
    default: {
      const _exhaustive: never = type;
      return _exhaustive;
    }
  }
}

/**
 * Determines which resolved object properties are emitted into the Canonical IR.
 * Properties starting with `__` are excluded — they are reserved for phantom/brand type markers
 * (e.g., `__type` in `Ref<T>`) that carry type information at the TypeScript level but must not
 * appear in generated JSON Schema. This also excludes symbol-keyed properties, which TypeScript
 * represents internally with `__@`-prefixed names. The declaration-name checks below handle
 * other computed, private, or otherwise unsupported property name forms.
 */
function shouldEmitResolvedObjectProperty(
  property: ts.Symbol,
  declaration: ts.Declaration | undefined
): boolean {
  if (property.name.startsWith("__")) {
    return false;
  }

  if (declaration !== undefined && "name" in declaration && declaration.name !== undefined) {
    const name = declaration.name as ts.PropertyName;
    if (ts.isPrivateIdentifier(name)) {
      return false;
    }

    // Computed names reach this point only when the checker resolved them to a
    // concrete property name (issue #628); symbol keys and unresolvable
    // computed names carry `__`-prefixed internal names and were excluded above.
    if (
      !ts.isIdentifier(name) &&
      !ts.isStringLiteral(name) &&
      !ts.isNumericLiteral(name) &&
      !ts.isComputedPropertyName(name)
    ) {
      return false;
    }
  }

  return true;
}

/**
 * If `sourceNode` carries a type annotation that is a "pass-through" type
 * alias whose identity should be preserved in `$defs`, returns the alias's
 * name and declaration. Returns `undefined` otherwise.
 *
 * A pass-through alias is one whose body is a `TypeReference` (`type Foo =
 * Bar`) rather than a structural type (type literal, intersection, etc.).
 * Structural aliases are already handled via the normal registration path.
 *
 * Identity preservation is gated on the alias carrying an **inheritable
 * type-level annotation** (either locally or inherited through the alias
 * chain) — today that means `@format` (issue #374). Aliases with only
 * path-targeted constraints like `@minimum :field N` (issue #364) collapse
 * to the base type so sibling-keyword composition works against the base's
 * `$defs` entry.
 */
function getPassThroughTypeAliasFromSourceNode(
  sourceNode: ts.Node | undefined,
  checker: ts.TypeChecker,
  extensionRegistry: ExtensionRegistry | undefined,
  resolvedTypeName: string | undefined
): { aliasName: string; aliasDecl: ts.TypeAliasDeclaration } | undefined {
  const aliasDecl = getReferencedTypeAliasDeclaration(sourceNode, checker);
  if (!aliasDecl) return undefined;

  const aliasName = aliasDecl.name.text;
  // Skip if the alias name already matches the resolved type name — no wrapping needed.
  if (aliasName === resolvedTypeName) return undefined;

  // Only treat as pass-through if the alias body is itself a type reference
  // (not a structural type like `type Foo = { ... }` or `type Foo = A & B`).
  if (!ts.isTypeReferenceNode(aliasDecl.type)) return undefined;

  // Preserve alias identity only when the alias carries an inheritable
  // type-level annotation (local or inherited). Aliases that carry only
  // path-targeted constraints must collapse to the base so #364's $ref +
  // sibling composition still resolves against the base's $defs entry.
  if (!hasInheritableTypeAnnotation(aliasDecl, checker, extensionRegistry)) {
    return undefined;
  }

  return { aliasName, aliasDecl };
}

/**
 * Build-side adapter for the inheritable-annotation predicate in
 * `@formspec/analysis`. Used to decide whether a pass-through alias
 * warrants its own `$defs` entry (issue #374) or should collapse to the
 * base type (issue #364 sibling-keyword composition).
 */
function hasInheritableTypeAnnotation(
  aliasDecl: ts.TypeAliasDeclaration,
  checker: ts.TypeChecker,
  extensionRegistry: ExtensionRegistry | undefined
): boolean {
  const file = aliasDecl.getSourceFile().fileName;
  return hasInheritableTypeAnnotationImpl(
    aliasDecl,
    checker,
    file,
    makeHeritageAnnotationExtractor(extensionRegistry),
    makeHeritageAnnotationOptions(extensionRegistry)
  );
}

function resolveObjectType(
  type: ts.Type,
  checker: ts.TypeChecker,
  file: string,
  typeRegistry: Record<string, TypeDefinition>,
  visiting: Set<ts.Type>,
  sourceNode?: ts.Node,
  metadataPolicy: AnalyzerMetadataPolicy = createAnalyzerMetadataPolicy(undefined),
  extensionRegistry?: ExtensionRegistry,
  diagnostics?: ConstraintSemanticDiagnostic[]
): TypeNode {
  const collectedDiagnostics = diagnostics ?? [];
  const typeName = getNamedTypeName(type);
  const namedTypeName = typeName ?? undefined;
  const namedDecl = getNamedTypeDeclaration(type);

  // Issue #374: if the source node carries a "pass-through" type alias
  // (e.g. `type PositiveMonetaryAmount = MonetaryAmount`) that carries an
  // inheritable type-level annotation (e.g. `@format`) either locally or
  // via its alias chain, prefer the alias name and declaration as the
  // registry identity. This preserves alias identity in `$defs` and lets
  // annotation inheritance flow from the chain (see
  // `extractNamedTypeAnnotations`). Aliases with only path-targeted
  // constraints intentionally collapse to the base so issue #364's
  // $ref + sibling-keyword composition resolves against the base's
  // $defs entry.
  const passThroughAlias = getPassThroughTypeAliasFromSourceNode(
    sourceNode,
    checker,
    extensionRegistry,
    namedTypeName
  );
  const effectiveTypeName = passThroughAlias?.aliasName ?? namedTypeName;
  const effectiveNamedDecl = passThroughAlias?.aliasDecl ?? namedDecl;
  const referenceTypeArguments = extractReferenceTypeArguments(
    type,
    checker,
    file,
    typeRegistry,
    visiting,
    sourceNode,
    metadataPolicy,
    extensionRegistry,
    collectedDiagnostics
  );
  const instantiatedTypeName =
    effectiveTypeName !== undefined && referenceTypeArguments.length > 0
      ? buildInstantiatedReferenceName(
          effectiveTypeName,
          referenceTypeArguments.map((argument) => argument.tsType),
          checker
        )
      : undefined;
  const registryTypeName = instantiatedTypeName ?? effectiveTypeName;
  const shouldRegisterNamedType =
    registryTypeName !== undefined &&
    !(registryTypeName === "Record" && effectiveNamedDecl?.getSourceFile().fileName !== file);
  const clearNamedTypeRegistration = (): void => {
    if (registryTypeName === undefined || !shouldRegisterNamedType) {
      return;
    }
    Reflect.deleteProperty(typeRegistry, registryTypeName);
  };

  if (visiting.has(type)) {
    // Recursive object expansion is deferred through the named-type registry.
    if (registryTypeName !== undefined && shouldRegisterNamedType) {
      return {
        kind: "reference",
        name: registryTypeName,
        typeArguments: referenceTypeArguments.map((argument) => argument.typeNode),
      };
    }
    pushAnonymousRecursiveTypeDiagnostic(
      collectedDiagnostics,
      provenanceForDeclaration(sourceNode, file)
    );
    return { kind: "object", properties: [], additionalProperties: false };
  }

  // Seed the registry with a placeholder before traversing children so any
  // recursive property reference can resolve to a stable `$ref`.
  if (
    registryTypeName !== undefined &&
    shouldRegisterNamedType &&
    typeRegistry[registryTypeName] !== undefined
  ) {
    assertTypeRegistryDeclarationSource(
      typeRegistry,
      registryTypeName,
      provenanceForDeclaration(effectiveNamedDecl, file)
    );
  }
  if (
    registryTypeName !== undefined &&
    shouldRegisterNamedType &&
    !typeRegistry[registryTypeName]
  ) {
    const typeProvenance = provenanceForDeclaration(effectiveNamedDecl, file);
    typeRegistry[registryTypeName] = {
      name: registryTypeName,
      type: RESOLVING_TYPE_PLACEHOLDER,
      provenance: typeProvenance,
    };
  }

  visiting.add(type);

  // Detect previously resolved named types before walking the object body.
  if (
    registryTypeName !== undefined &&
    shouldRegisterNamedType &&
    typeRegistry[registryTypeName]?.type !== undefined
  ) {
    if (typeRegistry[registryTypeName].type !== RESOLVING_TYPE_PLACEHOLDER) {
      visiting.delete(type);
      return {
        kind: "reference",
        name: registryTypeName,
        typeArguments: referenceTypeArguments.map((argument) => argument.typeNode),
      };
    }
  }

  // Detect pure dictionary types (Record<string, T> or { [k: string]: T })
  // after the recursion guard/placeholder setup so recursive records can point
  // back at the named type instead of collapsing to an empty object.
  const recordNode = isObjectType(type)
    ? tryResolveRecordType(
        type,
        checker,
        file,
        typeRegistry,
        visiting,
        metadataPolicy,
        extensionRegistry,
        collectedDiagnostics
      )
    : null;
  if (recordNode) {
    visiting.delete(type);
    if (registryTypeName !== undefined && shouldRegisterNamedType) {
      const isRecursiveRecord = typeNodeContainsReference(recordNode.valueType, registryTypeName);
      if (!isRecursiveRecord) {
        clearNamedTypeRegistration();
        return recordNode;
      }
      const annotations = effectiveNamedDecl
        ? extractNamedTypeAnnotations(effectiveNamedDecl, checker, file, extensionRegistry)
        : undefined;
      const metadata =
        effectiveNamedDecl !== undefined
          ? resolveNodeMetadata(
              metadataPolicy,
              "type",
              registryTypeName,
              effectiveNamedDecl,
              checker,
              extensionRegistry,
              {
                checker,
                declaration: effectiveNamedDecl,
                subjectType: type,
              }
            )
          : undefined;
      const typeProvenance = provenanceForDeclaration(effectiveNamedDecl, file);
      assertTypeRegistryDeclarationSource(typeRegistry, registryTypeName, typeProvenance);
      typeRegistry[registryTypeName] = {
        name: registryTypeName,
        ...(metadata !== undefined && { metadata }),
        type: recordNode,
        ...(annotations !== undefined && annotations.length > 0 && { annotations }),
        provenance: typeProvenance,
      };
      return {
        kind: "reference",
        name: registryTypeName,
        typeArguments: referenceTypeArguments.map((argument) => argument.typeNode),
      };
    }
    return recordNode;
  }

  const properties: ObjectProperty[] = [];

  // Get FieldInfo-level analysis from named type declarations for constraint propagation
  const fieldInfoMap = getNamedTypeFieldNodeInfoMap(
    type,
    checker,
    file,
    typeRegistry,
    visiting,
    metadataPolicy,
    collectedDiagnostics,
    extensionRegistry
  );

  for (const prop of type.getProperties()) {
    const declaration = prop.valueDeclaration ?? prop.declarations?.[0];
    if (!declaration) continue;
    if (!shouldEmitResolvedObjectProperty(prop, declaration)) continue;

    const propType = checker.getTypeOfSymbolAtLocation(prop, declaration);
    const optional = !!(prop.flags & ts.SymbolFlags.Optional);
    const propTypeNode = resolveTypeNode(
      propType,
      checker,
      file,
      typeRegistry,
      visiting,
      declaration,
      metadataPolicy,
      extensionRegistry,
      collectedDiagnostics
    );

    // Get constraints and annotations from the declaration if available
    const fieldNodeInfo = fieldInfoMap?.get(prop.name);
    const inlineFieldNodeInfo =
      fieldNodeInfo === undefined
        ? ts.isPropertySignature(declaration)
          ? analyzeInterfacePropertyToIR(
              declaration,
              checker,
              file,
              typeRegistry,
              visiting,
              collectedDiagnostics,
              type,
              metadataPolicy,
              extensionRegistry
            )
          : ts.isPropertyDeclaration(declaration)
            ? analyzeFieldToIR(
                declaration,
                checker,
                file,
                typeRegistry,
                visiting,
                collectedDiagnostics,
                type,
                metadataPolicy,
                extensionRegistry
              )
            : null
        : null;
    const resolvedFieldNodeInfo = fieldNodeInfo ?? inlineFieldNodeInfo;
    // The inline analysis resolves the property from its declaration node. When
    // the object is an instantiation of a generic declaration (for example the
    // `{ code: C }` returned by `refuse<C extends string>(code: C)`), the
    // declaration only knows the type parameter, so its type would widen to the
    // parameter's constraint. Keep the instantiated property type in that case
    // so literals such as `"due_in_past"` survive (issue #629).
    const resolvedPropertyType =
      inlineFieldNodeInfo !== null && checker.getTypeAtLocation(declaration) === propType
        ? inlineFieldNodeInfo.type
        : propTypeNode;

    properties.push({
      name: prop.name,
      ...(resolvedFieldNodeInfo?.metadata !== undefined && {
        metadata: resolvedFieldNodeInfo.metadata,
      }),
      type: resolvedPropertyType,
      optional,
      constraints: resolvedFieldNodeInfo?.constraints ?? [],
      annotations: resolvedFieldNodeInfo?.annotations ?? [],
      provenance: resolvedFieldNodeInfo?.provenance ?? provenanceForFile(file),
    });
  }

  visiting.delete(type);

  const objectNode: TypeNode = {
    kind: "object",
    properties:
      effectiveNamedDecl !== undefined &&
      (ts.isClassDeclaration(effectiveNamedDecl) ||
        ts.isInterfaceDeclaration(effectiveNamedDecl) ||
        ts.isTypeAliasDeclaration(effectiveNamedDecl))
        ? applyDiscriminatorToObjectProperties(
            properties,
            effectiveNamedDecl,
            type,
            checker,
            file,
            collectedDiagnostics,
            metadataPolicy
          )
        : properties,
  };

  // Register named types
  if (registryTypeName !== undefined && shouldRegisterNamedType) {
    const annotations = effectiveNamedDecl
      ? extractNamedTypeAnnotations(effectiveNamedDecl, checker, file, extensionRegistry)
      : undefined;
    const metadata =
      effectiveNamedDecl !== undefined
        ? resolveNodeMetadata(
            metadataPolicy,
            "type",
            registryTypeName,
            effectiveNamedDecl,
            checker,
            extensionRegistry,
            {
              checker,
              declaration: effectiveNamedDecl,
              subjectType: type,
            }
          )
        : undefined;
    const typeProvenance = provenanceForDeclaration(effectiveNamedDecl, file);
    assertTypeRegistryDeclarationSource(typeRegistry, registryTypeName, typeProvenance);
    typeRegistry[registryTypeName] = {
      name: registryTypeName,
      ...(metadata !== undefined && { metadata }),
      type: objectNode,
      ...(annotations !== undefined && annotations.length > 0 && { annotations }),
      provenance: typeProvenance,
    };
    return {
      kind: "reference",
      name: registryTypeName,
      typeArguments: referenceTypeArguments.map((argument) => argument.typeNode),
    };
  }

  return objectNode;
}

// =============================================================================
// NAMED TYPE FIELD INFO MAP — for nested constraint propagation
// =============================================================================

interface FieldNodeInfo {
  readonly metadata?: ResolvedMetadata;
  readonly constraints: readonly ConstraintNode[];
  readonly annotations: readonly AnnotationNode[];
  readonly provenance: Provenance;
}

/**
 * Builds a map from property name to constraint/annotation info for named types.
 * This enables propagating TSDoc constraints from nested type declarations.
 */
function getNamedTypeFieldNodeInfoMap(
  type: ts.Type,
  checker: ts.TypeChecker,
  file: string,
  typeRegistry: Record<string, TypeDefinition>,
  visiting: Set<ts.Type>,
  metadataPolicy: AnalyzerMetadataPolicy,
  diagnostics: ConstraintSemanticDiagnostic[],
  extensionRegistry?: ExtensionRegistry
): Map<string, FieldNodeInfo> | null {
  const symbols = [type.getSymbol(), type.aliasSymbol].filter(
    (s): s is ts.Symbol => s?.declarations != null && s.declarations.length > 0
  );

  for (const symbol of symbols) {
    const declarations = symbol.declarations;
    if (!declarations) continue;

    // Try class declaration
    const classDecl = declarations.find(ts.isClassDeclaration);
    if (classDecl) {
      const map = new Map<string, FieldNodeInfo>();
      const hostType = checker.getTypeAtLocation(classDecl);
      for (const member of classDecl.members) {
        if (ts.isPropertyDeclaration(member) && !isStaticClassMember(member)) {
          const fieldNode = analyzeFieldToIR(
            member,
            checker,
            file,
            typeRegistry,
            visiting,
            diagnostics,
            hostType,
            metadataPolicy,
            extensionRegistry
          );
          if (fieldNode) {
            map.set(fieldNode.name, {
              ...(fieldNode.metadata !== undefined && { metadata: fieldNode.metadata }),
              constraints: [...fieldNode.constraints],
              annotations: [...fieldNode.annotations],
              provenance: fieldNode.provenance,
            });
          }
        }
      }
      return map;
    }

    // Try interface declaration
    const interfaceDecl = declarations.find(ts.isInterfaceDeclaration);
    if (interfaceDecl) {
      return buildFieldNodeInfoMap(
        interfaceDecl.members,
        checker,
        file,
        typeRegistry,
        visiting,
        metadataPolicy,
        checker.getTypeAtLocation(interfaceDecl),
        diagnostics,
        extensionRegistry
      );
    }

    // Try type alias with type literal body
    const typeAliasDecl = declarations.find(ts.isTypeAliasDeclaration);
    const typeAliasMembers =
      typeAliasDecl === undefined ? null : getObjectLikeTypeAliasMembers(typeAliasDecl.type);
    if (typeAliasDecl && typeAliasMembers !== null) {
      return buildFieldNodeInfoMap(
        typeAliasMembers,
        checker,
        file,
        typeRegistry,
        visiting,
        metadataPolicy,
        checker.getTypeAtLocation(typeAliasDecl),
        diagnostics,
        extensionRegistry
      );
    }

    const typeLiteral = declarations.find(ts.isTypeLiteralNode);
    if (typeLiteral) {
      reportUnresolvableComputedMemberNames(typeLiteral.members, checker, file, diagnostics);
    }
  }

  return null;
}

function extractArrayElementTypeNode(
  sourceNode: ts.Node | undefined,
  checker: ts.TypeChecker
): ts.TypeNode | undefined {
  const typeNode = sourceNode === undefined ? undefined : extractTypeNodeFromSource(sourceNode);
  if (typeNode === undefined) {
    return undefined;
  }
  const resolvedTypeNode = resolveAliasedTypeNode(typeNode, checker);
  if (ts.isArrayTypeNode(resolvedTypeNode)) {
    return resolvedTypeNode.elementType;
  }
  if (
    ts.isTypeReferenceNode(resolvedTypeNode) &&
    ts.isIdentifier(resolvedTypeNode.typeName) &&
    resolvedTypeNode.typeName.text === "Array" &&
    resolvedTypeNode.typeArguments?.[0]
  ) {
    return resolvedTypeNode.typeArguments[0];
  }
  return undefined;
}

function extractUnionMemberTypeNodes(
  sourceNode: ts.Node | undefined,
  checker: ts.TypeChecker
): readonly ts.TypeNode[] {
  const typeNode = sourceNode === undefined ? undefined : extractTypeNodeFromSource(sourceNode);
  if (!typeNode) {
    return [];
  }
  const resolvedTypeNode = resolveAliasedTypeNode(typeNode, checker);
  return ts.isUnionTypeNode(resolvedTypeNode) ? [...resolvedTypeNode.types] : [];
}

function resolveAliasedTypeNode(
  typeNode: ts.TypeNode,
  checker: ts.TypeChecker,
  visited: Set<ts.TypeAliasDeclaration> = new Set<ts.TypeAliasDeclaration>()
): ts.TypeNode {
  if (ts.isParenthesizedTypeNode(typeNode)) {
    return resolveAliasedTypeNode(typeNode.type, checker, visited);
  }

  if (!ts.isTypeReferenceNode(typeNode) || !ts.isIdentifier(typeNode.typeName)) {
    return typeNode;
  }

  const aliasDecl = getTypeAliasDeclarationFromTypeReference(typeNode, checker);
  if (aliasDecl === undefined || visited.has(aliasDecl)) {
    return typeNode;
  }

  visited.add(aliasDecl);
  return resolveAliasedTypeNode(aliasDecl.type, checker, visited);
}

function isNullishTypeNode(typeNode: ts.TypeNode): boolean {
  if (
    typeNode.kind === ts.SyntaxKind.NullKeyword ||
    typeNode.kind === ts.SyntaxKind.UndefinedKeyword
  ) {
    return true;
  }

  return (
    ts.isLiteralTypeNode(typeNode) &&
    (typeNode.literal.kind === ts.SyntaxKind.NullKeyword ||
      typeNode.literal.kind === ts.SyntaxKind.UndefinedKeyword)
  );
}

function buildFieldNodeInfoMap(
  members: readonly ts.TypeElement[],
  checker: ts.TypeChecker,
  file: string,
  typeRegistry: Record<string, TypeDefinition>,
  visiting: Set<ts.Type>,
  metadataPolicy: AnalyzerMetadataPolicy,
  hostType: ts.Type,
  diagnostics: ConstraintSemanticDiagnostic[],
  extensionRegistry?: ExtensionRegistry
): Map<string, FieldNodeInfo> {
  const map = new Map<string, FieldNodeInfo>();
  for (const member of members) {
    if (ts.isPropertySignature(member)) {
      const fieldNode = analyzeInterfacePropertyToIR(
        member,
        checker,
        file,
        typeRegistry,
        visiting,
        diagnostics,
        hostType,
        metadataPolicy,
        extensionRegistry
      );
      if (fieldNode) {
        map.set(fieldNode.name, {
          ...(fieldNode.metadata !== undefined && { metadata: fieldNode.metadata }),
          constraints: [...fieldNode.constraints],
          annotations: [...fieldNode.annotations],
          provenance: fieldNode.provenance,
        });
      }
    }
  }
  return map;
}

// =============================================================================
// TYPE ALIAS CONSTRAINT PROPAGATION
// =============================================================================

/** Maximum depth for transitive type alias constraint propagation. */
const MAX_ALIAS_CHAIN_DEPTH = 8;

/**
 * Given a type node referencing a type alias, extracts IR ConstraintNodes
 * from the alias declaration's JSDoc tags.
 *
 * Follows alias chains transitively: if `type Percentage = Integer` and
 * `type Integer = number`, constraints from both `Percentage` and `Integer`
 * are collected. Constraints from closer aliases appear first in the result
 * (higher precedence). Recursion is capped at {@link MAX_ALIAS_CHAIN_DEPTH}
 * levels; exceeding the limit throws to surface pathological alias chains.
 */
function extractTypeAliasConstraintNodes(
  typeNode: ts.TypeNode,
  checker: ts.TypeChecker,
  file: string,
  extensionRegistry?: ExtensionRegistry,
  depth = 0
): ConstraintNode[] {
  if (!ts.isTypeReferenceNode(typeNode)) return [];

  if (depth >= MAX_ALIAS_CHAIN_DEPTH) {
    const aliasName = typeNode.typeName.getText();
    throw new Error(
      `Type alias chain exceeds maximum depth of ${String(MAX_ALIAS_CHAIN_DEPTH)} ` +
        `at alias "${aliasName}" in ${file}. ` +
        `Simplify the alias chain or check for circular references.`
    );
  }

  const aliasDecl = getTypeAliasDeclarationFromTypeReference(typeNode, checker);
  if (!aliasDecl) return [];

  // Don't extract from object type aliases
  if (ts.isTypeLiteralNode(aliasDecl.type)) return [];

  const aliasFieldType = resolveTypeNode(
    checker.getTypeAtLocation(aliasDecl.type),
    checker,
    file,
    {},
    new Set<ts.Type>(),
    aliasDecl.type,
    undefined,
    extensionRegistry
  );
  const constraints = extractJSDocConstraintNodes(
    aliasDecl,
    file,
    makeParseOptions(extensionRegistry, aliasFieldType)
  );

  // Transitively follow alias chains (e.g., Percentage → Integer → number)
  // Constraints from parent aliases are appended after the immediate alias's
  // constraints, giving the immediate alias higher precedence.
  constraints.push(
    ...extractTypeAliasConstraintNodes(aliasDecl.type, checker, file, extensionRegistry, depth + 1)
  );

  return constraints;
}

// =============================================================================
// PROVENANCE HELPERS
// =============================================================================

function provenanceForNode(node: ts.Node, file: string): Provenance {
  const sourceFile = node.getSourceFile();
  const { line, character } = sourceFile.getLineAndCharacterOfPosition(node.getStart());
  return {
    surface: "tsdoc",
    file,
    line: line + 1,
    column: character,
  };
}

function provenanceForFile(file: string): Provenance {
  return { surface: "tsdoc", file, line: 0, column: 0 };
}

function provenanceForDeclaration(node: ts.Node | undefined, file: string): Provenance {
  if (!node) {
    return provenanceForFile(file);
  }
  return provenanceForNode(node, node.getSourceFile().fileName);
}

function assertTypeRegistryDeclarationSource(
  typeRegistry: Record<string, TypeDefinition>,
  typeName: string,
  provenance: Provenance
): void {
  const existing = typeRegistry[typeName];
  if (existing === undefined || isSameTypeRegistryDeclaration(existing.provenance, provenance)) {
    return;
  }

  // The registry is keyed by unqualified type names, so cross-file collisions
  // would otherwise make one declaration silently stand in for another.
  throw new Error(
    `Type registry collision: "${typeName}" was already registered from ${formatProvenanceLocation(existing.provenance)}; ` +
      `cannot re-register from a different declaration location (${formatProvenanceLocation(provenance)}). ` +
      "Rename one of the conflicting types."
  );
}

function formatProvenanceLocation(provenance: Provenance): string {
  return `${provenance.file}:${String(provenance.line)}:${String(provenance.column)}`;
}

function isSameTypeRegistryDeclaration(left: Provenance, right: Provenance): boolean {
  return (
    left.surface === right.surface &&
    left.file === right.file &&
    left.line === right.line &&
    left.column === right.column
  );
}

// =============================================================================
// NAMED TYPE HELPERS
// =============================================================================

/**
 * Extracts a stable type name from a ts.Type when it originates from
 * a named declaration (class, interface, or type alias).
 */
function getNamedTypeName(type: ts.Type): string | null {
  const symbol = type.getSymbol();
  if (symbol?.declarations) {
    const decl = symbol.declarations[0];
    if (
      decl &&
      (ts.isClassDeclaration(decl) ||
        ts.isInterfaceDeclaration(decl) ||
        ts.isTypeAliasDeclaration(decl))
    ) {
      const name = ts.isClassDeclaration(decl) ? decl.name?.text : decl.name.text;
      if (name) return name;
    }
  }

  const aliasSymbol = type.aliasSymbol;
  if (aliasSymbol?.declarations) {
    const aliasDecl = aliasSymbol.declarations.find(ts.isTypeAliasDeclaration);
    if (aliasDecl) {
      return aliasDecl.name.text;
    }
  }

  return null;
}

/**
 * Returns the declaration that defines a named type, if available.
 */
function getNamedTypeDeclaration(
  type: ts.Type
): ts.ClassDeclaration | ts.InterfaceDeclaration | ts.TypeAliasDeclaration | undefined {
  const symbol = type.getSymbol();
  if (symbol?.declarations) {
    const decl = symbol.declarations[0];
    if (
      decl &&
      (ts.isClassDeclaration(decl) ||
        ts.isInterfaceDeclaration(decl) ||
        ts.isTypeAliasDeclaration(decl))
    ) {
      return decl;
    }
  }

  const aliasSymbol = type.aliasSymbol;
  if (aliasSymbol?.declarations) {
    return aliasSymbol.declarations.find(ts.isTypeAliasDeclaration);
  }

  return undefined;
}

// =============================================================================
// SHARED OUTPUT TYPES
// =============================================================================

/**
 * Analyzed method information.
 */
export interface MethodInfo {
  /** Method name */
  name: string;
  /** Method parameters */
  parameters: ParameterInfo[];
  /** Return type node */
  returnTypeNode: ts.TypeNode | undefined;
  /** Resolved return type */
  returnType: ts.Type;
}

/**
 * Analyzed parameter information.
 */
export interface ParameterInfo {
  /** Parameter name */
  name: string;
  /** TypeScript type node */
  typeNode: ts.TypeNode | undefined;
  /** Resolved type */
  type: ts.Type;
  /** If this is InferSchema<typeof X>, the export name X */
  formSpecExportName: string | null;
  /** Whether the parameter is optional (has ? or default value) */
  optional: boolean;
}

// =============================================================================
// SHARED HELPERS
// =============================================================================

/**
 * Analyzes a method declaration to extract method info.
 * Shared between IR and legacy paths.
 */
function analyzeMethod(method: ts.MethodDeclaration, checker: ts.TypeChecker): MethodInfo | null {
  if (!ts.isIdentifier(method.name)) {
    return null;
  }

  const name = method.name.text;
  const parameters: ParameterInfo[] = [];

  for (const param of method.parameters) {
    if (ts.isIdentifier(param.name)) {
      const paramInfo = analyzeParameter(param, checker);
      parameters.push(paramInfo);
    }
  }

  const returnTypeNode = method.type;
  const signature = checker.getSignatureFromDeclaration(method);
  const returnType = signature
    ? checker.getReturnTypeOfSignature(signature)
    : checker.getTypeAtLocation(method);

  return { name, parameters, returnTypeNode, returnType };
}

function analyzeParameter(param: ts.ParameterDeclaration, checker: ts.TypeChecker): ParameterInfo {
  const name = ts.isIdentifier(param.name) ? param.name.text : "param";
  const typeNode = param.type;
  const type = checker.getTypeAtLocation(param);
  const formSpecExportName = detectFormSpecReference(typeNode);
  const optional = param.questionToken !== undefined || param.initializer !== undefined;

  return { name, typeNode, type, formSpecExportName, optional };
}

function detectFormSpecReference(typeNode: ts.TypeNode | undefined): string | null {
  if (!typeNode) return null;

  if (!ts.isTypeReferenceNode(typeNode)) return null;

  const typeName = ts.isIdentifier(typeNode.typeName)
    ? typeNode.typeName.text
    : ts.isQualifiedName(typeNode.typeName)
      ? typeNode.typeName.right.text
      : null;

  if (typeName !== "InferSchema" && typeName !== "InferFormSchema") return null;

  const typeArg = typeNode.typeArguments?.[0];
  if (!typeArg || !ts.isTypeQueryNode(typeArg)) return null;

  if (ts.isIdentifier(typeArg.exprName)) {
    return typeArg.exprName.text;
  }

  if (ts.isQualifiedName(typeArg.exprName)) {
    return typeArg.exprName.right.text;
  }

  return null;
}

# 002 — TSDoc Tag Grammar & Extraction

This document specifies the complete grammar for TSDoc tags that FormSpec recognizes, how each tag is extracted from the TypeScript AST, and how extracted data maps to canonical IR nodes. It covers strategic workstream D.

---

## 1. Overview

### Principles Satisfied

| Principle                                         | How this document satisfies it                                                                                                                                                                                                    |
| ------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| **PP1** (TypeScript-native authoring)             | Tags are valid TSDoc — they pass `tsc` and are rendered by documentation generators without special tooling                                                                                                                       |
| **PP2** (Inference over declaration)              | Tags are only required when the type system cannot infer the information. `@minimum` on a `number` field adds information TypeScript cannot represent; `@deprecated` on a field already deprecated via `@deprecated` is redundant |
| **S4** (Type determines applicable constraints)   | The extractor validates that each tag is applied to a compatible type; applying `@minLength` to a `number` field is a static error (D-class diagnostic)                                                                           |
| **S5** (Few tags, composable grammar)             | Path-target syntax (`:fieldName`) and member-target syntax work across all tags. Declaration-level specialization is added only when the declaration itself carries semantics that cannot be expressed as a field tag             |
| **S6** (Reuse ecosystem tags)                     | `@defaultValue`, `@deprecated`, `@example`, `@remarks`, `@see` are standard TSDoc tags reused without modification. FormSpec-specific tags are reserved for concepts with no ecosystem equivalent                                 |
| **S7** (Embrace TypeScript's full expressiveness) | All four enum patterns (`const enum`, `enum`, string-literal union, `as const` array) are recognized. Tags apply wherever the semantics make sense                                                                                |
| **PP9** (Configurable surface area)               | Every FormSpec-specific tag can be disabled via `.formspec.yml`. Disabled tags are treated as unknown and produce D4-class warnings if present                                                                                    |
| **PP10** (White-labelable)                        | Diagnostic code prefixes are configurable; no hard-coded "formspec" text in error messages                                                                                                                                        |
| **D1–D6** (Diagnostic properties)                 | Each parse error taxonomy entry maps to a structured, source-located, actionable diagnostic                                                                                                                                       |

### Relationship to 001 (Canonical IR)

TSDoc extraction is the first phase of the pipeline for the type-annotation authoring surface. The extractor produces IR nodes — constraint nodes and annotation nodes — that feed into the canonical IR alongside equivalent nodes produced by the chain DSL. See document 001 for IR type definitions. This document uses IR type names as defined there (e.g., `ConstraintNode`, `AnnotationNode`, `FieldIRNode`).

---

## 2. Tag Name Inventory

Tags are organized into four categories: **constraint tags** (set-influencing, per C1), **annotation tags** (value-influencing, per C1), **structure tags** (control presentation without affecting data schema), and **ecosystem tags** (standard TSDoc reused without modification). FormSpec also recognizes **declaration tags** that attach semantics to an object-like declaration itself rather than to a field.

### 2.1 Constraint Tags

Constraint tags narrow the set of valid values for a field. Per S1, constraints can only narrow — an attempt to broaden a constraint inherited from a base type is a static error. Per S4, each tag is only valid on fields whose type is compatible with the constraint. Per C1, multiple constraint tags on the same field compose by intersection.

| Tag                                  | Applicable types                                        | IR node kind                 | JSON Schema validation keyword     |
| ------------------------------------ | ------------------------------------------------------- | ---------------------------- | ---------------------------------- |
| `@minimum`                           | `number`, `bigint` (extensible to custom numeric types) | `NumericBoundConstraint`     | `minimum`                          |
| `@maximum`                           | `number`, `bigint` (extensible to custom numeric types) | `NumericBoundConstraint`     | `maximum`                          |
| `@exclusiveMinimum`                  | `number`, `bigint` (extensible to custom numeric types) | `NumericBoundConstraint`     | `exclusiveMinimum`                 |
| `@exclusiveMaximum`                  | `number`, `bigint` (extensible to custom numeric types) | `NumericBoundConstraint`     | `exclusiveMaximum`                 |
| `@multipleOf`                        | `number`, `bigint` (extensible to custom numeric types) | `MultipleOfConstraint`       | `multipleOf`                       |
| `@minLength`                         | `string`                                                | `StringLengthConstraint`     | `minLength`                        |
| `@maxLength`                         | `string`                                                | `StringLengthConstraint`     | `maxLength`                        |
| `@pattern`                           | `string`                                                | `PatternConstraint`          | `pattern`                          |
| `@minItems`                          | `T[]`                                                   | `ArrayLengthConstraint`      | `minItems`                         |
| `@maxItems`                          | `T[]`                                                   | `ArrayLengthConstraint`      | `maxItems`                         |
| `@uniqueItems`                       | `T[]`                                                   | `UniquenessConstraint`       | `uniqueItems`                      |
| `@maxSigFig` (example extension tag) | extension-defined numeric-like types                    | `DecimalPrecisionConstraint` | `x-<vendor>-max-sig-fig` (see 003) |
| `@const`                             | any                                                     | `ConstConstraint`            | `const`                            |

**Note on integer representation:** There is no `@integer` tag. FormSpec supports `integer` as a first-class data type in the canonical model and JSON Schema output, but TypeScript has no native integer type. On TSDoc-authored TypeScript surfaces, the common pattern is a `number` alias constrained with `@multipleOf 1`; the analyzer canonicalizes that pattern to integer semantics (see 003 §2.1 and 005 §2). Chain DSL may also author integer fields directly.

**Note on `@maxSigFig`:** `@maxSigFig` is included here as a canonical example of an extension-defined constraint tag, not as a required core built-in. It demonstrates the shape of a downstream tag that introduces a custom numeric constraint, a custom IR node kind, and a custom JSON Schema vocabulary keyword via the extension API.

**Note on date range constraints (`@before`, `@after`):** These tags are not built into FormSpec core. They are introduced by a date extension via the extension API (E1, E5), following the same extension pattern illustrated by `@maxSigFig`. A downstream consumer registers the tags, provides the IR node kind, the JSON Schema vocabulary keyword, and any validator/runtime support needed for executable enforcement. The FormSpec test suite uses a date extension as a fixture to validate this extensibility path.

**Note on `decimal`:** FormSpec does not ship a built-in `decimal` type. Decimal is a downstream concern — consumers define their own string-backed decimal type (e.g., `type Decimal = string`) with custom serialization logic. This is an intentional extensibility pressure test (E1, E5): a consumer adding decimal support must be able to (1) define a new type, (2) register a tag such as `@maxSigFig`, (3) make tooling understand that tag is valid on the custom type, and (4) provide custom serialization from the decimal representation to a JSON Schema string. All of these should be achievable through FormSpec's extension API without forking the core.

### 2.2 Metadata and Annotation Tags

FormSpec distinguishes between:

- **identity metadata tags** — `@apiName` and `@displayName`, which contribute explicit inputs to metadata-policy resolution and populate `ResolvedMetadata`
- **annotation tags** — tags such as `@placeholder`, `@format`, and `@order`, which canonicalize directly to `AnnotationNode`s and compose by override per C1

Identity metadata does not affect the valid value set, but it is not modeled as an ordinary `AnnotationNode` in the canonical IR.

| Tag                | Canonical treatment                  | Primary schema/UI target                 | Notes                                                                                                                                                                           |
| ------------------ | ------------------------------------ | ---------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `@displayName`     | explicit input to `ResolvedMetadata` | JSON Schema `title`, UI Schema label     | Per-field, per-member (`:member` syntax), per-variant on classes and array fields, singular-only on interfaces/type aliases                                                     |
| `@apiName`         | explicit input to `ResolvedMetadata` | JSON Schema property names, `$defs` keys | Controls JSON representation names. Per-variant (`:plural`, `:singular`) on classes; bare on fields                                                                             |
| ~~`@description`~~ | ~~`DescriptionAnnotation`~~          | ~~JSON Schema `description`~~            | **Removed.** Not a standard TSDoc tag; invisible to API Documenter; requires `tsdoc.json` registration. Use summary text instead. See §2.3 for the replacement precedence rule. |
| `@placeholder`     | `PlaceholderAnnotation`              | UI Schema only (`options.placeholder`)   | Not a JSON Schema concept                                                                                                                                                       |
| `@format`          | `FormatAnnotation`                   | JSON Schema `format`                     | Standard JSON Schema formats (`date`, `email`, `uri`, etc.) plus renderer hints                                                                                                 |
| `@order`           | `FieldOrderAnnotation`               | UI Schema element order                  | Integer; lower values appear first                                                                                                                                              |

### 2.3 Ecosystem Tags (Reused Without Modification)

These are standard TSDoc or JSDoc tags with well-defined semantics. FormSpec extracts and records them but does not invent FormSpec-specific equivalents (per S6).

| Tag             | Source standard | IR treatment                                                                                       | Output                                                |
| --------------- | --------------- | -------------------------------------------------------------------------------------------------- | ----------------------------------------------------- |
| `@defaultValue` | TSDoc           | `DefaultValueAnnotation`                                                                           | JSON Schema `default`                                 |
| `@deprecated`   | TSDoc / JSDoc   | `DeprecatedAnnotation`                                                                             | JSON Schema `deprecated: true`, diagnostic hint in UI |
| `@example`      | TSDoc           | `ExampleAnnotation`                                                                                | JSON Schema `examples` array                          |
| `@remarks`      | TSDoc           | `RemarksAnnotation` — programmatic-persona documentation carried via JSON Schema extension keyword | `x-<vendor>-remarks` (see 003 §3.2)                   |
| `@see`          | TSDoc / JSDoc   | Recorded in provenance, not emitted to schemas                                                     | Tooling use only                                      |
| `@param`        | TSDoc           | Not extracted for form fields (applies to methods)                                                 | N/A                                                   |
| `@returns`      | TSDoc           | Not extracted for form fields                                                                      | N/A                                                   |

**Description and remarks:** FormSpec uses two distinct channels from TSDoc comments, each serving a different audience:

1. **Summary text** (bare text before the first block tag) → JSON Schema `description`. This is the universal description visible to both GUI personas (Dashboard form help text) and programmatic personas (VS Code tooltips, API Documenter brief, OpenAPI, generated SDKs). Multi-line by nature.
2. **`@remarks`** → JSON Schema `x-<vendor>-remarks`. Programmatic-persona-only documentation carried as structured metadata. SDK codegen can include it in doc comments; API Documenter renders it in a dedicated Remarks section. Not surfaced to GUI personas.

`@description` is **not supported**. It is not a standard TSDoc tag, API Extractor rejects it without custom `tsdoc.json` registration, and API Documenter silently drops it even when registered. Authors should use summary text instead — it populates JSON Schema `description` without naming dissonance.

A D4-class diagnostic is emitted when `@remarks` is present but no summary text exists, advising the author to add summary text so that JSON Schema `description`, VS Code tooltips, and Dashboard help text are populated.

### 2.4 Structure Tags

Structure tags control UI presentation without affecting the data schema (per C2).

| Tag            | IR node kind            | Notes                                                                                                    |
| -------------- | ----------------------- | -------------------------------------------------------------------------------------------------------- |
| `@group`       | `GroupAnnotation`       | Assign this field to a named visual group. String argument is the group name                             |
| `@showWhen`    | `ConditionalAnnotation` | Conditional visibility rule — SHOW effect (see §3.4 for argument grammar)                                |
| `@hideWhen`    | `ConditionalAnnotation` | Conditional visibility rule — HIDE effect; mutually exclusive with `@showWhen` on the same field         |
| `@enableWhen`  | `ConditionalAnnotation` | Conditional interactivity rule — ENABLE effect (see §3.4 for argument grammar)                           |
| `@disableWhen` | `ConditionalAnnotation` | Conditional interactivity rule — DISABLE effect; mutually exclusive with `@enableWhen` on the same field |

**Note on JSON Forms layout types:** JSON Forms supports several layout types (`VerticalLayout`, `HorizontalLayout`, `Categorization`, `Category`). These are deliberately **not** represented as TSDoc tags. Layout type selection is a generation-time configuration concern — for example, a consumer can configure FormSpec to wrap all top-level elements in a `VerticalLayout` at build time. This keeps the authoring surface focused on data semantics and constraints, and moves presentational framing to the build configuration where each consumer can make their own choices (per C2, PP9). Layout tags may be added in a future version if authoring-time layout control proves necessary.

### 2.5 Declaration Tags

Declaration tags attach semantics to the object-like declaration itself. They are not field annotations, and they do not introduce a separate IR node kind in the canonical model. Instead, they carry declaration-level metadata that is applied during object lowering.

| Tag              | Applicable declarations                                                     | Semantics                                                                                              | Notes                                                                                                    |
| ---------------- | --------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------ | -------------------------------------------------------------------------------------------------------- |
| `@discriminator` | class/interface/type alias declarations whose analyzed shape is object-like | Specializes one direct property of the declaration from a generic type parameter into a singleton enum | `:fieldName` is a path-target token; direct properties only in v1; source must be a local type parameter |

**`@discriminator` rules:**

- The declaration must analyze to an object-like shape.
- At most one `@discriminator` tag is allowed per declaration.
- The target must be a direct property of the declaration.
- Nested path targets are out of scope for v1.
- The referenced operand must be a single type parameter declared directly on the same declaration.
- The targeted property must be required, non-nullable, and string-like.
- No special discriminator keyword or provenance marker is emitted in the JSON Schema output.

### 2.6 Boundary: Dynamic Runtime Capabilities

Dynamic runtime capabilities are intentionally outside the TSDoc comment surface in this revision.

This includes:

- runtime option retrieval for a statically known field
- runtime-discovered JSON Schema
- runtime-discovered UI schema

The reason is architectural, not cosmetic: comment tags are inert. They can describe static metadata, but they do not provide an executable attachment point for resolver registration, lifecycle, caching, or transport. Rather than define half of that story in TSDoc and the other half elsewhere, FormSpec assigns these runtime-capable features to the chain DSL surface.

**Normative boundary:**

- TSDoc remains the static declarative surface.
- Chain DSL owns runtime-capable field behavior.
- Mixed-authoring composition is the supported path when a form is mostly derived from a TSDoc-annotated type but one or more fields need chain-DSL-only runtime behavior.
- Decorators are not the escape hatch for this. The legacy decorator DSL remains out of scope (NP1).

---

## 3. Argument Grammar Per Tag

### 3.1 Grammar Notation

The grammar below uses a simplified EBNF-like notation:

```
tag         ::= "@" tagname [ " " modifier ] [ " " value ]
modifier    ::= path-target | member-target
path-target ::= ":" identifier
member-target ::= ":" ( identifier | string-literal )
value       ::= number-literal | string-literal | boolean-literal | regex-literal | json-value
```

Whitespace between tokens is significant only as a separator; leading and trailing whitespace in the tag's comment text is trimmed before parsing.

### 3.2 Per-Tag Value Grammar

#### Numeric constraint tags

`@minimum`, `@maximum`, `@exclusiveMinimum`, `@exclusiveMaximum`, `@multipleOf`

```
value ::= number-literal
number-literal ::= [ "-" ] ( integer-part [ "." fraction-part ] [ exponent ] )
integer-part   ::= [0-9]+
fraction-part  ::= [0-9]+
exponent       ::= ( "e" | "E" ) [ "+" | "-" ] [0-9]+
```

The grammar supports values of arbitrary magnitude and precision — the same literal syntax works whether the target field is `number` or `bigint`. The parser preserves the literal text for `bigint` fields to avoid precision loss (B3); for `number` fields it parses with JavaScript's `Number()`. Values that produce `NaN` or `Infinity` are parse errors (`INVALID_NUMERIC_VALUE`). Custom numeric types registered via extensions (e.g., a string-backed decimal) can also opt into these constraint tags — the extension declares which tags are applicable and how literal values are parsed.

Examples:

```typescript
/** @minimum 0 */
/** @maximum 1_000_000 */ // underscore separators NOT supported — parse error
/** @minimum -3.14 */
/** @exclusiveMinimum 0 */
/** @multipleOf 0.01 */

// bigint fields — value can exceed Number.MAX_SAFE_INTEGER
/** @minimum 0 */
/** @maximum 9999999999999999999 */
count: bigint;

// custom numeric types (e.g., string-backed decimal via extension)
// extensions declare which constraint tags apply and how values are parsed
/** @minimum 0.01 */
/** @maximum 999999.99 */
amount: Decimal; // consumer-defined type, not built-in
```

**With path-target syntax** (see §4 for full path-target specification):

Numeric constraints can target a subfield of a complex type using the `:property` modifier. The constraint is validated against the subfield's type, not the parent field's type (S4).

```typescript
interface MonetaryAmount {
  value: number;
  currency: string;
}

interface CartDiscount {
  /** @maxLength 50 */
  reason: string;

  /**
   * @minimum :value 0
   */
  amount: MonetaryAmount; // only allows positive monetary amounts
}
```

This also works with string constraints on subfields:

```typescript
interface Invoice {
  /**
   * @minimum :value 0.01
   * @maximum :value 9999999.99
   * @pattern :currency ^[A-Z]{3}$
   */
  total: MonetaryAmount;
}
```

#### String length constraint tags

`@minLength`, `@maxLength`

```
value ::= non-negative-integer
non-negative-integer ::= "0" | [1-9][0-9]*
```

Non-integer or negative values are parse errors (`INVALID_NON_NEGATIVE_INTEGER`).

#### `@minItems`, `@maxItems`

Same grammar as string length — non-negative integer only.

#### `@uniqueItems`

Bare marker tag. No argument. If an argument is provided, it is silently ignored with an info diagnostic.

```typescript
/** @uniqueItems */
tags: string[];
```

#### `@pattern`

```
value ::= regex-string
```

The value is the entire remaining comment text after trimming. It is treated as an ECMAScript regex pattern string. The extractor validates that it compiles without error (via `new RegExp(value)`); invalid patterns are parse errors (`INVALID_REGEX_PATTERN`).

#### `@maxSigFig`

Same grammar as `@minLength`/`@maxLength` — positive integer only. Zero is a parse error (`INVALID_NON_NEGATIVE_INTEGER`) because zero significant figures is meaningless.

**Extension note:** `@maxSigFig` is a canonical example of an extension-defined constraint tag. It is included here so the grammar can show what a downstream extension tag looks like, not because core FormSpec is required to ship decimal precision semantics.

**Note:** There is no `@minSigFig` tag. Minimum precision requirements are better expressed via `@minimum`/`@maximum` value bounds or `@pattern` constraints on the string representation. `@maxSigFig` constrains the maximum precision a value may carry, which is the meaningful direction for precision control (e.g., "at most 2 significant figures for currency").

#### `@const`

```
value ::= json-value
json-value ::= string-literal | number-literal | boolean-literal | "null" | json-object | json-array
```

The entire remaining comment text is parsed as JSON. Parse failures are `INVALID_JSON_VALUE`.

**Note on enum member display names:** There is no `@enumOptions` tag. String literal unions use `@displayName` with member-target syntax. `enum` and `const enum` declarations annotate members directly at the declaration site (see §9.4). This avoids introducing a bespoke tag with its own `key=value` or JSON syntax.

#### `@discriminator`

```
@discriminator :fieldName T
```

`@discriminator` is a declaration-level tag used on object-like declarations to specialize one direct property from the instantiated type argument bound to `T`.

```typescript
/**
 * @discriminator :kind T
 */
interface TaggedValue<T> {
  kind: string;
  id: string;
  url: string;
}
```

Rules:

- `:fieldName` uses path-target syntax, but only direct properties are allowed in v1.
- `T` must be a type parameter declared directly on the same declaration.
- Arbitrary type expressions such as `Foo<T>` are out of scope for v1.
- The targeted field must be required, non-nullable, and string-like.
- If `T` resolves to a string literal, that literal is used directly.
- If `T` resolves to a named declaration, its resolved JSON-facing singular name is used: explicit `@apiName` first, then any inferred `apiName` produced by the active metadata policy, and finally the logical declaration name if no resolved `apiName` exists.
- If `T` resolves to a union of string literals or any other unsupported shape, emit a diagnostic rather than partially succeeding.
- The rest of the object schema remains unchanged.
- No new JSON Schema keyword is introduced; the target field is emitted as a one-element `enum`.

#### `@displayName`

```
value ::= text-until-end-of-line
```

The entire remaining comment text after the modifier (if any) is the display name. HTML tags are not stripped; the value is stored as-is. Maximum length is configurable (per PP9) — consumers set a project-level limit and values exceeding it produce a lint error.

`@displayName` contributes **explicit** naming metadata. Final resolved singular/plural display labels are determined after metadata-policy resolution (see [001-canonical-ir.md](/Users/mnorth/Development/formspec/docs/001-canonical-ir.md) §4.5-§4.7). Under the default disabled policy, no display label is inferred unless the consumer opts into inference.

```typescript
/** @displayName Payment Amount */
amount: MonetaryAmount;
```

With member-target syntax (for string-literal union members):

```typescript
/**
 * @displayName :sync Synchronous
 * @displayName :async Asynchronous
 */
mode: "sync" | "async";
```

**Variant qualifiers** — `:singular` and `:plural` — provide context-specific display names for array fields and class declarations. Classes can represent API resources that need both singular and plural human-readable names. Interfaces and type aliases accept only the singular form, either bare or via `:singular`.

```typescript
/**
 * A car rental
 * @displayName Car Rental
 */
class VehicleRental { ... }

/**
 * @displayName :singular Line Item
 * @displayName :plural Line Items
 */
items: LineItem[];
```

**Resolution under metadata policy** (per PP2 and PP11):

Display names follow different resolution rules depending on the declaration surface and the active metadata policy.

**Classes/interfaces:**

1. **Fully implicit with default policy** — no `@displayName` tag and no inference policy. No resolved singular display name is produced.

2. **Fully implicit with `infer-if-missing`** — no `@displayName` tag, but the consumer enables type-level display-name inference. The configured inference function derives a singular display name from the identifier (for example, `HouseLocation` → `"House Location"`).

3. **Bare `@displayName`** — explicit singular. `@displayName Home` sets the singular display name to `"Home"`. On classes/interfaces, this bare form is equivalent to `@displayName :singular Home`.

4. **Explicit singular** — `@displayName :singular Home`. This is equivalent to the bare form and exists for explicitness and consistency with array-field variant syntax.

```typescript
class HouseLocation {}
// → no resolved display name unless a displayName inference policy is enabled

/** @displayName Home */
class HouseLocation {}
// → explicit singular "Home"

/** @displayName :singular Home */
class HouseLocation {}
// → explicit singular "Home"

/**
 * @displayName :singular Product
 * @displayName :plural Products
 */
class Product {}
// → fully explicit singular/plural class display names
```

With type-level `displayName: { mode: "infer-if-missing", infer(...) }`, the first example instead resolves to an inferred singular display name.

**Array fields:**

Array fields retain the full singular/plural distinction because they can naturally represent both “one item” and “many items”.

1. **Fully implicit with default policy** — no `@displayName` tag and no inference policy. No resolved singular or plural display labels are produced.

2. **Fully implicit with `infer-if-missing`** — no `@displayName` tag, but the consumer enables field-level display-name inference and pluralization. The configured inference function derives the singular form and the configured inflector derives the plural form.

3. **Bare `@displayName`** — explicit singular. A plural form is only resolved if pluralization policy is also enabled for `displayName`.

4. **Explicit variants** — `@displayName :singular Home` + `@displayName :plural Properties`. No inference is needed; both forms are author-specified.

Using `:plural` on interfaces, type aliases, primitive fields, or other non-array non-class contexts is a static error. Using `:singular` outside classes, interfaces, type aliases, and array fields is also a static error.

**Schema mapping:** On classes/interfaces, the singular display name is used for the root schema's `"title"`. This means `@displayName Insurance Plan` and `@displayName :singular Insurance Plan` both yield a root schema title of `"Insurance Plan"`. A class-level plural display name is metadata for consumers that need collection labels; it does not replace the root schema title.

**Lint diagnostics for display name number agreement:**

- **Warning** if a bare `@displayName` on a class/interface appears to be plural — suggests correcting it to the singular form.
- **Warning** if `@displayName :singular` appears to be plural — likely a copy-paste mistake.
- **Warning** if `@displayName :plural` on an array field or class declaration appears to be singular — likely a mistake in the other direction.
- All three warnings are configurable (severity can be set to `off` per PP9) and bypassable with an inline suppression comment. These are intended to catch mistakes, not enforce a naming convention.

#### `@apiName`

```
value ::= api-identifier
api-identifier ::= [a-z][a-z0-9_]*[a-z0-9]   // default validation; configurable
```

Controls the JSON representation name — the property key used in generated JSON Schema and the key used in `$defs` for named types. When `apiName` inference is enabled, consumers may choose any transformation function consistent with project policy (for example, `firstName` → `first_name`, `HouseLocation` → `house_location`) per PP11.

`@apiName` contributes **explicit** serialized naming metadata. Final resolved serialized names are produced after metadata-policy resolution (see [001-canonical-ir.md](/Users/mnorth/Development/formspec/docs/001-canonical-ir.md) §4.5-§4.7). Under the default disabled policy, logical field/type names remain unchanged unless an explicit `@apiName` tag or an opt-in inference policy supplies a serialized name.

**Validation rules** (configurable per PP9):

- Default format: `snake_case` — lowercase letters, digits, and underscores (`[a-z0-9_]+`)
- Cannot begin or end with `_`
- Maximum length configurable (e.g., 40 characters)
- Consumers can override the validation pattern (e.g., allow `camelCase` or `kebab-case`)

**Lint diagnostics:**

- Error if the value violates the configured format rules
- Warning if a bare `@apiName` (singular context) appears to be plural — suggests using `:singular` explicitly or reviewing the name
- Warning if `@apiName :plural` appears to be singular

**On fields** — bare form only, no specifiers:

```typescript
interface User {
  /** @apiName first_name */
  firstName: string; // JSON Schema property key: "first_name"

  lastName: string; // JSON Schema property key stays "lastName" unless apiName inference is enabled
}
```

**On classes** — same metadata-policy resolution model as `@displayName`, with `:singular` and `:plural` variants. The singular form controls the `$defs` key and single-object references; the plural form controls array/collection contexts when pluralization is in use:

```typescript
class HouseLocation {}
// → "$defs" key remains "HouseLocation" unless apiName inference is enabled

/** @apiName home */
class HouseLocation {}
// → explicit singular "home"; plural only resolves if pluralization is enabled or authored explicitly

/**
 * @apiName :singular home
 * @apiName :plural properties
 */
class HouseLocation {}
// → fully explicit, no inference
```

With type-level `apiName: { mode: "infer-if-missing", infer(...) }`, the first example resolves an inferred singular API name. With pluralization enabled, a corresponding inferred plural may also be resolved from the singular value.

Using `:singular` or `:plural` on a primitive field, interface, or type alias is a static error. Array fields may use both variants for item and collection names.

**Lint diagnostics for API name number agreement:**

- **Warning** if a bare `@apiName` (no specifier) appears to be plural — the inflector checks and suggests using `:plural` if intentional, or correcting to the singular form.
- **Warning** if `@apiName :singular` appears to be plural.
- **Warning** if `@apiName :plural` appears to be singular.
- All configurable/bypassable, same as `@displayName` (see above).

#### `@description` — **REMOVED**

This tag is no longer supported. It was not a standard TSDoc tag (JSDoc only), required custom `tsdoc.json` registration to pass API Extractor, and was silently dropped by API Documenter. Authors should use summary text (bare text before the first block tag) instead, which populates JSON Schema `description` and is natively visible in VS Code tooltips and API Documenter output.

**Known limitation — per-member descriptions on string literal unions:** The removal of `@description` also removes the ability to attach per-member descriptions to string literal union members via `@description :member` syntax. Summary text cannot use member-target syntax. Per-member `@displayName :member` still works for labeling. Per-member descriptions are deferred to a future revision if demand arises.

#### `@placeholder`

Same grammar as `@displayName`. Maximum length is configurable (per PP9) — typically shorter than display names since placeholder text must fit within input fields.

#### `@format`

```
value ::= identifier
```

Known JSON Schema format values: `date`, `time`, `date-time`, `duration`, `email`, `idn-email`, `hostname`, `idn-hostname`, `ipv4`, `ipv6`, `uri`, `uri-reference`, `iri`, `iri-reference`, `uuid`, `regex`, `json-pointer`, `relative-json-pointer`.

Unknown format values are accepted (with an info diagnostic D4) for extensibility, as JSON Schema itself allows unknown formats.

**Note on widget hints:** Renderer-specific widget selection (e.g., "use a slider" or "use radio buttons") is the renderer's responsibility, informed by the field type, constraints, and `@format`. A `@uiWidget` tag can be added as an extension in a future version if needed.

**Note on read-only fields:** TypeScript's `readonly` modifier already conveys read-only semantics and is inferred by the analyzer (PP2). A separate `@readOnly` tag is unnecessary. `@writeOnly` is a rare use case that can be added in a future version if demand materializes.

##### Inheritance through `extends` heritage

Type-level annotations that opt in to inheritance flow from a base declaration to a derived class or interface along `extends` clauses. This lets authors declare semantic metadata such as a JSON Schema format, deprecation guidance, or extension annotation once on a domain base and have every derived narrowing type carry it through without repetition.

**Allow-list:** Only annotations whose registration opts in to type-level heritage inheritance participate. The inheriting built-in annotations are `@format` and `@deprecated`. Extension-defined custom annotations may opt in by setting `inheritFromBase: "local-wins"` on their `defineAnnotation()` registration. Other built-in type-level annotations — `@remarks`, `@displayName`, `@placeholder`, `@defaultValue`, `@description` (via summary text) — do **not** inherit through `extends`.

`@deprecated` uses the same local-wins policy as `@format`: a derived type inherits the nearest base declaration's deprecation message unless the derived type declares its own non-empty message. A presence-only tag such as `/** @deprecated */`, or a whitespace-only payload, confirms that the derived type is deprecated but does not suppress the base's specific migration guidance.

**Scope — `extends` only:**

- Interface `extends` interface / class `extends` class: inheritable annotations on the base flow to the derived type's `$defs` entry.
- Interface `extends` type-alias (whose resolved type is object-shaped or an intersection): inheritable annotations on the type alias flow to the derived interface's `$defs` entry. The walker follows the alias's RHS when it is a type reference, so aliases-of-interfaces and multi-level alias chains are covered.
- Type alias RHS chains: inheritable annotations flow through `type Derived = Base` chains when the build pipeline analyzes a named alias entry point.
- Class `implements` interface: annotations do **not** inherit. `implements` is a structural-conformance assertion, not a semantic-adoption declaration, and silently merging annotations across unrelated nominal types would be misleading.

**Precedence — "nearest annotation by BFS wins, ties broken by declaration order":**

The analyzer walks the heritage graph breadth-first from the derived type. The walker maintains a shared `seen` set, so each declaration is visited at most once. As annotations are found, the annotation identities that still need values are tracked in a `needed` set; once an identity is filled, the walker never overwrites it later in the walk. Built-ins use their annotation kind as the identity, while custom annotations use their extension-qualified annotation identity so one custom annotation never suppresses another.

Consequences:

1. A shallower annotation always beats a deeper one. If a directly-listed base provides `@format`, deeper ancestors reachable through an earlier-listed but un-annotated base do **not** overwrite it.
2. At equal depth, declaration order in the `extends` clause is the tie-breaker — the first-listed base's `@format` wins.
3. A local annotation with the same identity on the derived type always wins — inheritance only fills in missing identities on the derived declaration itself.
4. A local inheritable annotation with an empty or whitespace-only string value is **not** an override; the base-declared value still flows through. This lets authors retain the tag's location (for intent signaling) without dropping the inherited value.

**Worked example (asymmetric diamond):**

```ts
/** @format deep-A */
interface A {}

interface B extends A {} // no local @format

/** @format direct-C */
interface C {}

interface D extends B, C {}
// D.format === "direct-C"  — C is directly listed at depth 1, A is depth 2
```

**Known limitations:**

- Among built-ins, only `@format` and `@deprecated` currently participate. Extension custom annotations participate only when their registration sets `inheritFromBase: "local-wins"`. This is semantic inheritance, not schema serialization; output behavior remains controlled separately.
- Property-level annotation inheritance and metadata-slot inheritance are out of scope for this type-level heritage rule.

#### `@defaultValue`

```
value ::= json-value | text-until-end-of-line
```

**Important distinction:** `@defaultValue` documents the value that the system will _imply_ when the property is not explicitly set. This is a schema-level concept — "if this optional field is absent, treat it as X" — not a TypeScript runtime initializer. It appears in the generated JSON Schema as the `default` keyword.

```typescript
interface Settings {
  /** @defaultValue false */
  optIn?: boolean; // absent → system assumes false
}
```

This is distinct from a TypeScript class field initializer (`optIn = false`), which sets a runtime value in memory. The two concepts may coincide, but they serve different audiences: `@defaultValue` informs consumers of the schema (API callers, form renderers, documentation generators), while a field initializer informs the TypeScript runtime.

Parsing is type-directed against the resolved target type (the field itself, or the targeted subfield when path-target syntax is used).

- Quoted JSON strings are always explicit strings.
- For unquoted values, the extractor first attempts to coerce to a valid non-string type permitted by the resolved target type.
- Only if no valid non-string interpretation fits does the extractor fall back to string.
- If multiple non-string interpretations would be valid and ambiguous, explicit JSON syntax is required.

```typescript
/** @defaultValue 0 */ // number default
/** @defaultValue "pending" */ // string default (JSON string)
/** @defaultValue pending */ // string default when no valid non-string interpretation fits
/** @defaultValue false */ // boolean default
/** @defaultValue "6" */ // explicit string, even for a target like string | number
```

**Lint diagnostics:**

- **Error** if `@defaultValue` is applied to a non-optional field. A required field must be explicitly provided — documenting an implied default is contradictory (S8 — optionality is orthogonal to constraints, but a default only makes sense when absence is possible).
- **Warning** if a class field has both a `@defaultValue` tag and a property initializer, and the two values disagree. This catches accidental drift between documented and actual defaults.

**Documentation priority:** This distinction between `@defaultValue` (schema-level "implied if absent"), JSON Schema `default` (annotation for consumers), TypeScript property initializers (runtime value in memory), and default function argument values is a known source of confusion. User-facing documentation must explain this clearly with side-by-side examples showing when these concepts coincide and when they diverge. Expect developers coding hastily to conflate them — the lint rule above catches the most dangerous case (disagreement), but clear docs and prominent callouts in the getting-started guide are the primary defense.

#### `@deprecated`

```
value ::= text-until-end-of-line?
```

The optional text is the deprecation message. When present, it is stored in the `DeprecatedAnnotation`, may be surfaced in IDE hover text, and is emitted to JSON Schema using the vendor-prefixed annotation keyword `x-<vendor>-deprecation-description` alongside the standard `"deprecated": true` keyword.

```typescript
/** @deprecated Use paymentMethod instead */
cardNumber?: string;
```

#### `@example`

```
value ::= text-until-end-of-line | fenced-code-block
```

Multiple `@example` tags on the same field each add an entry to the `examples` array in the IR. The value of each entry is parsed as JSON; if JSON parsing fails, the text is stored as a string.

#### No built-in TSDoc tags for runtime option or schema providers

FormSpec intentionally defines no built-in TSDoc tags for:

- runtime option-provider lookup
- runtime schema-provider lookup
- runtime UI-schema-provider lookup

Those behaviors are authored through the chain DSL and then composed with static type-derived form structure where needed. This keeps the comment surface fully static and avoids reintroducing decorator-style runtime hooks through a different syntax.

#### `@group`

```
value ::= text-until-end-of-line
```

The group name. Fields with the same group name are visually co-located in the UI Schema. This does not affect the JSON Schema structure (per C2).

#### `@showWhen`, `@hideWhen`, `@enableWhen`, `@disableWhen`

All four tags share the same condition grammar, corresponding to the four JSON Forms rule effects (`SHOW`, `HIDE`, `ENABLE`, `DISABLE`):

```
value ::= ":" scope "{@link" type-ref "}"
scope ::= identifier              // field name on the enclosing type
type-ref ::= identifier           // name of a type/interface describing the condition schema
```

- `@showWhen` / `@hideWhen` — control **visibility**. The field is present or absent from the rendered form based on the condition.
- `@enableWhen` / `@disableWhen` — control **interactivity**. The field is always visible but becomes read-only/non-interactive when the condition is (not) met.

The condition is expressed as a **type reference** wrapped in `{@link}` that compiles to a JSON Schema via the same pipeline as any other type. This aligns directly with JSON Forms' [`SchemaBasedCondition`](https://jsonforms.io/api/core/interfaces/schemabasedcondition.html) — the scope maps to the JSON pointer for the referenced field, and the type compiles to the condition schema. No expression language, no JSON in comments — conditions are TypeScript types.

The `{@link}` wrapper is required. It provides IDE support (go-to-definition, hover, rename refactoring) via TypeScript's language service, and renders as a clickable hyperlink in API Documenter output. The TSDoc parser resolves the content as a `codeDestination` with a `memberIdentifier`, giving the extractor a structured reference rather than raw text to parse.

**FOLLOW-ON:** Explore language server support (A7) for resolving condition type references natively, which would allow an alternative syntax without `{@link}`. However, `{@link}` would remain supported regardless — it provides value as a clickable documentation link even when the language server is available.

```typescript
// Condition schemas — just types that compile to JSON Schema
interface IsSent { const: "sent" }
interface IsSentOrPaid { enum: ["sent", "paid"] }
interface HasValue { minLength: 1 }  // non-empty string

/** @showWhen :status {@link IsSent} */
trackingNumber?: string;

/** @showWhen :status {@link IsSentOrPaid} */
shippingAddress?: Address;

/** @showWhen :country {@link HasValue} */
region?: string;  // only shown once a country is selected

/** @disableWhen :status {@link IsSent} */
amount?: number;  // visible but non-editable once sent
```

The `scope` must resolve to a field on the same enclosing type. The extractor validates this as a target-resolution error. The `{@link}` must resolve to a type in scope; the extractor compiles it to JSON Schema and validates it is a valid condition schema.

**Stacking rules (AND semantics):**

Multiple rule tags of the same kind on a single field are ANDed — all conditions must be true for the effect to apply. The generator compiles them into a single JSON Forms rule using `allOf` in the condition schema.

```typescript
/**
 * @showWhen :country {@link HasValue}
 * @showWhen :state {@link HasValue}
 */
city?: string;  // only shown when both country AND state are selected
```

**Invalid combinations (lint errors):**

| Combination                                  | Why invalid                                            | Decidable?             |
| -------------------------------------------- | ------------------------------------------------------ | ---------------------- |
| `@showWhen` + `@hideWhen` on same field      | Contradictory effects on the same axis (visibility)    | Yes — static tag check |
| `@enableWhen` + `@disableWhen` on same field | Contradictory effects on the same axis (interactivity) | Yes — static tag check |

**Valid combinations within the current spec revision:**

| Combination                           | Semantics                         | Notes                         |
| ------------------------------------- | --------------------------------- | ----------------------------- |
| Multiple `@showWhen` on same field    | AND — all must be true to show    | Compiles to `allOf` condition |
| Multiple `@disableWhen` on same field | AND — all must be true to disable | Compiles to `allOf` condition |

**Cross-axis combinations are invalid in this revision.** A field may use at most one conditional rule axis. Combinations such as `@showWhen` + `@disableWhen` are deferred future work and should currently produce a static error rather than being treated as partially supported behavior.

Per C3, all four rule types affect **presentation only** — the field is always present in the JSON Schema regardless of the rule effect. Per C2, no rule alters the schema shape.

---

## 4. Path-Target Syntax

### 4.1 Motivation

Path-target syntax allows a tag applied to a complex-typed field to target a specific subfield. This is the mechanism described in S5 — grammar features that unlock expressiveness across many tags without inventing new ones.

Without path-target syntax, there would be no way to constrain the `value` subfield of a `MonetaryAmount` without creating a separate annotated type alias for every combination of currency and value range. With path-target syntax, constraints are expressed inline at the point of use.

### 4.2 Syntax

A path-target modifier is a `:` followed by an identifier immediately before the tag's value argument:

```
path-modifier ::= ":" path
path ::= identifier ( "." identifier )*
```

The path is a dot-separated property chain rooted at the field's type. For example, `:address.street` targets the `street` property of the `address` property.

### 4.3 Semantics

When a path-target modifier is present:

1. The extractor resolves the field's type to its declaration. **For array fields**, the extractor resolves through the array to the item type — the array is transparent for path targeting, similar to how groups are transparent for schema (C2).
2. It walks the path one segment at a time.
3. At each step, it looks up the named subproperty on the current type (or on the current array item type).
4. It validates that the final resolved target type is compatible with the tag (S4).
5. It creates a `ConstraintNode` targeted at the resolved subfield path, not just the outer field.

If any segment does not resolve, the analyzer emits `UNKNOWN_PATH_TARGET` naming the full path and the segment where resolution failed.

**Array field behavior:**

Constraints on array fields fall into two categories:

- **Array-level constraints** (`@minItems`, `@maxItems`, `@uniqueItems`) — constrain the array itself (length, uniqueness). No path target is needed when the field itself is an array, but path-target syntax is allowed when it resolves to an array-valued nested field inside a structured type.
- **Item-level constraints** (all other constraint tags) — apply uniformly to every element of the array. There is no per-index targeting; a constraint applies to all items or none.

When both appear on the same array field, the distinction is:

- An untargeted array-level constraint applies to the **outer array field itself**.
- A path-targeted array-level constraint applies to the **nested array-valued property on each array item**.

For example, given `orders: Order[]` where `Order` has `lineItems: LineItem[]`:

```typescript
/**
 * @minItems 1
 * @maxItems 100
 * @minItems :lineItems 1
 * @maxItems :lineItems 25
 */
orders!: Order[];
```

The semantics are:

- `@minItems 1` / `@maxItems 100` constrain the number of `orders`
- `@minItems :lineItems 1` / `@maxItems :lineItems 25` constrain the length of `lineItems` on every `Order` in `orders`

This is valid because array fields are transparent for path targeting: the path target resolves against the item type (`Order`), and the resolved property (`lineItems`) is itself an array-valued field.

For primitive arrays, item constraints are applied directly — no path target needed since there's no subfield to navigate:

```typescript
/** @maxLength 50 */
tags: string[];  // each tag has maxLength 50 → items: { maxLength: 50 }
```

For complex-typed arrays, path targets navigate into each item's properties:

```typescript
/**
 * @minimum :value 0
 * @pattern :currency ^[A-Z]{3}$
 */
lineItems: MonetaryAmount[];
// → items: { properties: { value: { minimum: 0 }, currency: { pattern: "^[A-Z]{3}$" } } }
```

This compiles to JSON Schema's `items` keyword, which applies its schema to every array element.

For arrays of objects that themselves contain arrays, the generated schema composes both levels:

```typescript
interface Order {
  lineItems: string[];
}

class CheckoutBatch {
  /**
   * @minItems 1
   * @maxItems 100
   * @minItems :lineItems 1
   * @maxItems :lineItems 25
   * @uniqueItems :lineItems
   */
  orders!: Order[];
}
```

This yields outer-array constraints on `orders`, plus nested constraints under `items.properties.lineItems`:

```json
{
  "type": "array",
  "minItems": 1,
  "maxItems": 100,
  "items": {
    "type": "object",
    "properties": {
      "lineItems": {
        "type": "array",
        "minItems": 1,
        "maxItems": 25,
        "uniqueItems": true
      }
    }
  }
}
```

Single-level path-target syntax still applies: `:lineItems` is valid because it is a direct property of the item type. Deeper forms such as `:lineItems.skuCodes` remain out of scope in this revision.

In the IR, path-targeted constraints are stored as children of the field's IR node under the `subfield` key, keyed by property name:

```typescript
// IR sketch (see 001 for authoritative types)
{
  kind: "field",
  name: "discount",
  type: { kind: "named", name: "MonetaryAmount" },
  subfieldConstraints: {
    value: [
      { kind: "NumericBoundConstraint", bound: "minimum", value: 4, provenance: { ... } }
    ]
  }
}
```

### 4.4 Examples

```typescript
interface MonetaryAmount {
  value: number;
  currency: string;
}

interface LineItem {
  /**
   * @minimum :value 0
   * @maximum :value 9999999.99
   * @minLength :currency 3
   * @maxLength :currency 3
   * @pattern :currency ^[A-Z]{3}$
   */
  price: MonetaryAmount;
}
```

### 4.5 Interaction with Inheritance

Path-targeted constraints on a base type's field are inherited by derived types that include the same field. If a derived type adds additional path-targeted constraints on the same subfield, they narrow further (per S1). Contradiction detection (S2) applies across inherited and local constraints.

### 4.6 Tags That Accept Path-Target Syntax

Path-target syntax is for **constraint tags and declaration-level specialization tags**. Annotations (display names, descriptions, defaults, etc.) describe the field itself, not its subfields' values. If a subfield needs annotation, annotate it on the type definition where it's declared.

The following tags accept path-target syntax:

- All constraint tags: `@minimum`, `@maximum`, `@exclusiveMinimum`, `@exclusiveMaximum`, `@multipleOf`, `@minLength`, `@maxLength`, `@pattern`, `@minItems`, `@maxItems`, `@uniqueItems`, `@const`, plus extension-defined tags such as `@maxSigFig`
- Declaration-level specialization tags: `@discriminator`

The following tags do **not** accept path-target syntax:

- All annotation tags: `@displayName`, `@placeholder`, `@format`, `@defaultValue`, `@order` (annotations describe the field, not subfield values — annotate subfields on their type definition instead)
- `@deprecated`, `@example`, `@remarks`, `@see` (documentation tags on the field itself)
- `@group` (structural assignment of the field, not its subfields)
- `@showWhen`, `@hideWhen`, `@enableWhen`, `@disableWhen` (conditional logic applies to the field itself, not a subfield)
- `@discriminator` does **not** accept member-target syntax; it is declaration-level only and uses a direct-property path target plus a local type-parameter source operand.

---

## 5. Member-Target Syntax

### 5.1 Motivation

Member-target syntax allows a tag to annotate a specific member of a string literal union. Like path-target syntax, it uses the `:` prefix — the grammar is identical, but the semantics differ: path-target navigates into an object's subfield, while member-target selects a variant of a union.

The two syntaxes are distinguished at resolution time: if the field's type is an object (interface, class, type alias with object literal body), `:name` is resolved as a path-target. If the field's type is a string-literal union, `:name` is resolved as a member-target.

**Decision:** Keep a single `:` modifier syntax. The colon should be understood as a general "modifier/option" slot whose meaning is determined by the tag and the declaration context. This keeps the grammar compact and makes the authoring surface more uniform.

**Known limitation:** Because `:` is shared by multiple modifier forms, reserved qualifier names such as `:singular` and `:plural` must not be introduced on declaration surfaces that also support member-target syntax. In practice:

- `:singular` / `:plural` are valid only where the spec explicitly defines them as variant qualifiers
- member-target syntax remains the meaning of `:name` on string-literal unions
- the two namespaces must remain non-intersecting on any given declaration surface

If a future feature would introduce a collision between reserved qualifiers and member names on the same surface, the implementation should:

1. lint the ambiguous form as an error
2. require authors to use a new non-colliding syntax
3. treat the migration as a mechanical source rewrite, not a semantic behavior change

This means the current revision intentionally does **not** support singular/plural qualifier syntax on string-literal union surfaces that use `:member`.

### 5.2 Syntax

Same as path-target — `:` followed by an identifier:

```typescript
/**
 * @displayName :sync Synchronous Processing
 * @displayName :async Asynchronous Processing
 */
mode: "sync" | "async";
```

This syntax is not used for `enum` or `const enum`. Those types annotate members directly at the declaration site instead (see §9.4).

### 5.3 Semantics

Member-target constraints and display labels are stored on the enum/union member entries themselves:

```typescript
// IR sketch
{
  kind: "field",
  name: "mode",
  type: {
    kind: "enum",
    members: [
      { value: "sync", label: "Synchronous Processing" },
      { value: "async", label: "Asynchronous Processing" }
    ]
  }
}
```

### 5.4 Validation

The extractor validates that the member identifier after `:` is a recognized member of the field's string literal union type. Unrecognized member names produce `UNKNOWN_MEMBER_TARGET`. This catches typos at build time, satisfying D4 (actionable diagnostics).

### 5.5 Tags That Accept Member-Target Syntax

The following tags accept `:member` syntax. This syntax is **only valid on string literal union types** (on fields or type aliases) — `enum` and `const enum` types should annotate members directly at the declaration site instead (see §9.4).

| Tag            | Use case                                   | Example                                  |
| -------------- | ------------------------------------------ | ---------------------------------------- |
| `@displayName` | Labeling union members for UI              | `@displayName :draft Draft`              |
| `@deprecated`  | Deprecating individual members             | `@deprecated :draft Use pending instead` |
| `@apiName`     | Overriding JSON representation of a member | `@apiName :draft pending_draft`          |

**ESLint enforcement:** Using `:member` syntax with any tag not in this list is a static error. Additionally, using `:member` syntax on a field whose type is not a string literal union is a static error — for `enum`/`const enum`, annotate members at the declaration site.

The following tags explicitly **do not** accept member-target syntax:

- All constraint tags (`@minimum`, `@maximum`, etc.) — constraints apply to the field's value as a whole, not per-member
- `@defaultValue` — the default is a specific value (`@defaultValue "draft"`), not a per-member annotation
- `@placeholder`, `@format`, `@order` — field-level annotations
- `@showWhen`, `@hideWhen`, `@enableWhen`, `@disableWhen` — conditional rules apply to the field, not members
- `@group` — structural assignment

---

## 6. Parse Error Taxonomy and Diagnostics

Diagnostic codes are symbolic machine-readable identifiers. The diagnostic structure satisfies D1 (structured), D2 (source-located), D3 (deterministic), D4 (actionable), and D6 (machine-consumable).

The following categories group the symbolic codes conceptually:

| Diagnostic category   | Meaning                                                                     |
| --------------------- | --------------------------------------------------------------------------- |
| Tag recognition       | Unknown tags, missing arguments, disabled tags, invalid extension overrides |
| Value parsing         | Malformed numeric, regex, JSON, or date values                              |
| Type compatibility    | Tags applied to incompatible types                                          |
| Target resolution     | Invalid path-target, member-target, or scope references                     |
| Constraint validation | Contradictions, duplicates, conflicts                                       |

---

### Tag recognition

**`UNKNOWN_TAG`: Unknown tag**
**Severity:** warning (configurable to error or off per PP9)
**Condition:** A tag is encountered that matches FormSpec's `@` prefix convention but is not in the recognized tag inventory.
**Message:** `Unknown FormSpec tag "@{tagName}". Did you mean "@{suggestion}"?`
**Auto-fix (D5):** If a known tag with edit distance ≤ 2 exists, offer to replace.

**`MISSING_TAG_ARGUMENT`: Missing required tag argument**
**Severity:** error
**Condition:** A tag that requires an argument (e.g., `@minimum`) has an empty comment body.
**Message:** `"@{tagName}" requires an argument but none was provided.`
**Auto-fix:** None.

**`TAG_DISABLED`: Tag disabled by project configuration**
**Severity:** As configured in `.formspec.yml` (warning by default)
**Condition:** A tag is present but has been disabled via project constraints (PP9).
**Message:** `"@{tagName}" is disabled in this project's FormSpec configuration. Remove the tag or update .formspec.yml.`
**Auto-fix (D5):** Offer to remove the tag from the source.

**`UNSUPPORTED_CUSTOM_TYPE_OVERRIDE`: Unsupported custom type override**
**Severity:** error
**Condition:** An extension registers a `tsTypeName` that conflicts with a TypeScript global built-in type whose override semantics FormSpec does not yet support.
**Message:** `Custom type name "{typeName}" registered by extension "{extensionId}" conflicts with a TypeScript global built-in type that FormSpec does not yet support overriding. Rename the custom type to a non-conflicting name.`
**Auto-fix:** None.

**`SYNTHETIC_SETUP_FAILURE`: Synthetic setup failure**
**Severity:** error
**Condition:** Compiler-backed synthetic validation cannot build or configure its synthetic TypeScript program because of invalid or conflicting extension custom type registrations or another setup error unrelated to a specific tag's type compatibility.
**Message:** The original setup failure message is surfaced directly so the invalid extension configuration can be fixed at the source.
**Auto-fix:** None.

---

### Value parsing

**`INVALID_NUMERIC_VALUE`: Invalid numeric value**
**Severity:** error
**Condition:** A numeric tag receives a value that does not parse as a finite number (`NaN`, `Infinity`, or non-numeric text).
**Message:** `"@{tagName}" expects a finite number, but received "{value}".`
**Auto-fix:** None (intent is unclear).

**`INVALID_NON_NEGATIVE_INTEGER`: Invalid non-negative integer**
**Severity:** error
**Condition:** A tag expecting a non-negative integer (`@minLength`, `@maxLength`, `@minItems`, `@maxItems`, and extension-defined tags such as `@maxSigFig`) receives a fractional, negative, or non-numeric value.
**Message:** `"@{tagName}" expects a non-negative integer, but received "{value}".`
**Auto-fix (D5):** If the value is a non-negative float (e.g., `1.0`), offer to truncate to integer.

**`INVALID_REGEX_PATTERN`: Invalid regex pattern**
**Severity:** error
**Condition:** The value of `@pattern` does not compile as an ECMAScript regex.
**Message:** `"@pattern" value "{value}" is not a valid ECMAScript regex: {regexError}.`
**Auto-fix:** None.

**`INVALID_JSON_VALUE`: Invalid JSON value**
**Severity:** error
**Condition:** A tag expecting a JSON value (`@const`, `@defaultValue` in JSON mode) receives text that is not valid JSON.
**Message:** `"@{tagName}" value is not valid JSON: {jsonError}. Received: "{value}".`
**Auto-fix:** None.

**`DEFAULT_VALUE_TYPE_MISMATCH`: Default value does not fit the field type**
**Severity:** error
**Condition:** No interpretation of a `@defaultValue` payload under §3.2's type-directed parse fits the field's resolved target type (and the target type does not accept the string fallback). The tag produces no `default` keyword.
**Message:** `@defaultValue value "{value}" has no valid interpretation for target type "{targetType}" (spec 002 §3.2). Provide a value compatible with the field's type{quoteHint}.`
**Auto-fix:** None.

---

### Type compatibility

**`TYPE_MISMATCH`: Tag not applicable to field type**
**Severity:** error
**Condition:** A constraint tag is applied to a field whose TypeScript type is not compatible (S4). For example, `@minLength` on a `number` field.
**Message:** `"@{tagName}" cannot be applied to a field of type "{typeName}". Valid types: {validTypes}.`
**Auto-fix:** None (the author must either change the field type or remove the tag).

**`ANONYMOUS_RECURSIVE_TYPE`: Anonymous recursive type shape**
**Severity:** error
**Condition:** A recursive object shape is encountered without a named class, interface, or type alias that can seed the type registry for `$ref` emission.
**Message:** `Anonymous recursive type detected. Extract this type to a named class, interface, or type alias to enable recursive $ref emission.`
**Auto-fix:** None. Extraction requires choosing a stable type name and declaration scope, so the author must make that design choice.

**`UNRESOLVABLE_COMPUTED_PROPERTY_NAME`: Computed property name has no single literal value**
**Severity:** warning
**Condition:** A class property, interface member, or type-literal member, at the top level or in a nested type, is declared with a computed name (`[expression]`) whose type is not a single string or number literal. TypeScript types such a member as an index signature, so it has no property name to emit. The member is left out and the schema is the same as for an equivalent index signature in that position. Generation continues. Computed names that resolve to one string or number literal (for example `const key = "title"`, an enum member, or an `as const` object property) become that property name. Symbol keys are not representable in JSON and are left out without a diagnostic ([#628](https://github.com/mike-north/formspec/issues/628)).
**Message:** `Computed property name [{expression}] does not resolve to a single string or number literal. TypeScript treats this member as an index signature, so it is not emitted as a named schema property. Use a constant string or number key, such as a \`const\` declared with a literal value, to make it a property.`
**Auto-fix:** None.

---

### Target resolution

**`UNKNOWN_PATH_TARGET`: Unknown path-target identifier**
**Severity:** error
**Condition:** A path-target `:name` does not correspond to a property of the field's object type (or array item type).
**Message:** `":{propName}" is not a property of type "{typeName}". Known properties: {properties}.`
**Auto-fix (D5):** If a property with edit distance ≤ 2 exists, offer to replace.

**`UNKNOWN_MEMBER_TARGET`: Unknown member-target identifier**
**Severity:** error
**Condition:** A member-target `:name` does not correspond to a recognized member of the field's string literal union type.
**Message:** `":{memberName}" is not a member of type "{typeName}". Known members: {members}.`
**Auto-fix (D5):** If a member with edit distance ≤ 2 exists, offer to replace.

**`UNSUPPORTED_TARGETING_SYNTAX`: Tag does not accept targeting syntax**
**Severity:** error
**Condition:** A path-target or member-target modifier is used on a tag that does not accept it (see §4.6 and §5.5).
**Message:** `"@{tagName}" does not support the ":{modifier}" targeting syntax.`
**Auto-fix (D5):** Offer to remove the modifier.

**`MEMBER_TARGET_ON_NON_UNION`: Member-target on non-union type**
**Severity:** error
**Condition:** A member-target `:name` is used on a field whose type is not a string literal union.
**Message:** `":{memberName}" member-target syntax is only valid on string literal union types. For enum/const enum, annotate members at the declaration site.`
**Auto-fix:** None.

---

### Discriminator specialization

**`INVALID_DISCRIMINATOR_DECLARATION`: Invalid declaration kind for `@discriminator`**
**Severity:** error
**Condition:** `@discriminator` is applied to a declaration that is not a class, interface, or object-like type alias.
**Message:** `"@discriminator" can only be used on object-like class, interface, or type-alias declarations.`
**Auto-fix:** None.

**`DUPLICATE_DISCRIMINATOR_TAG`: Duplicate `@discriminator` tag**
**Severity:** error
**Condition:** More than one `@discriminator` tag appears on the same declaration.
**Message:** `Duplicate "@discriminator" tag. Only one discriminator declaration is allowed per type.`
**Auto-fix:** None.

**`INVALID_DISCRIMINATOR_TARGET`: Invalid discriminator target**
**Severity:** error
**Condition:** The `:fieldName` target is malformed for the declaration surface, or it resolves to a nested path rather than a direct property.
**Message:** `"@discriminator" requires a direct property target such as ":kind". Nested paths are not supported in this revision.`
**Auto-fix:** None.

**`UNKNOWN_DISCRIMINATOR_TARGET`: Unknown discriminator field**
**Severity:** error
**Condition:** The named target property does not exist on the declaration's object shape.
**Message:** `":{fieldName}" is not a property of this declaration's object shape.`
**Auto-fix:** None.

**`DISCRIMINATOR_TARGET_NOT_REQUIRED`: Optional discriminator field**
**Severity:** error
**Condition:** The targeted field is optional.
**Message:** `":{fieldName}" must be required when used as a discriminator field.`
**Auto-fix:** None.

**`DISCRIMINATOR_TARGET_NULLABLE`: Nullable discriminator field**
**Severity:** error
**Condition:** The targeted field can be `null` (or otherwise includes a nullable union).
**Message:** `":{fieldName}" must not be nullable when used as a discriminator field.`
**Auto-fix:** None.

**`DISCRIMINATOR_TARGET_NOT_STRING_LIKE`: Non-string-like discriminator field**
**Severity:** error
**Condition:** The targeted field is not string-like.
**Message:** `":{fieldName}" must be string-like when used as a discriminator field.`
**Auto-fix:** None.

**`DISCRIMINATOR_SOURCE_NOT_TYPE_PARAMETER`: Non-type-parameter discriminator source**
**Severity:** error
**Condition:** The source operand after `@discriminator` is not a type parameter identifier.
**Message:** `"@discriminator" expects a local type-parameter name after the direct-property target.`
**Auto-fix:** None.

**`DISCRIMINATOR_SOURCE_NOT_LOCAL_TYPE_PARAMETER`: Non-local discriminator source**
**Severity:** error
**Condition:** The referenced type parameter is not declared directly on the same declaration.
**Message:** `"@discriminator" can only reference a type parameter declared on the same declaration.`
**Auto-fix:** None.

**`DISCRIMINATOR_SOURCE_UNSUPPORTED_SHAPE`: Unsupported discriminator source shape**
**Severity:** error
**Condition:** The resolved type argument is a union or another shape that cannot produce a single discriminator value in v1.
**Message:** `"@discriminator" does not support this instantiation shape in v1. Use a single string literal or a named declaration that resolves to one value.`
**Auto-fix:** None.

**`DISCRIMINATOR_VALUE_UNRESOLVABLE`: Unresolvable discriminator value**
**Severity:** error
**Condition:** The type argument satisfies the syntactic rules but no discriminator value can be derived.
**Message:** `"@discriminator" could not derive a discriminator value from the instantiated type argument.`
**Auto-fix:** None.

---

### Constraint validation

**`CONSTRAINT_CONTRADICTION`: Constraint contradiction**
**Severity:** error
**Condition:** Two or more constraints on the same field (or subfield) produce a provably empty valid set (S2). For example, `@minimum 10` and `@maximum 5` on the same field.
**Message:** `Constraint contradiction: "@minimum {a}" and "@maximum {b}" cannot both be satisfied ({a} > {b}).`
**Notes:** The diagnostic references both source locations (D2). Both constraint provenance records are included in the structured diagnostic output (D6).

**`DUPLICATE_TAG`: Duplicate tag**
**Severity:** warning (configurable to error)
**Condition:** The same tag appears more than once on a field where only one instance is meaningful (e.g., two `@minimum` tags without different path/member targets).
**Message:** `Duplicate "@{tagName}" tag. The second occurrence at {location} will be used; the first at {location} is ignored.`
**Auto-fix (D5):** Offer to remove the first occurrence.

**`REMARKS_WITHOUT_SUMMARY`: Remarks without summary text**
**Severity:** info. ESLint projects this as `warn` because ESLint flat config has no `info` severity.
**Condition:** `@remarks` is present but no summary text (bare text before the first block tag) exists on the same declaration.
**Message:** `"@remarks" is present but no summary text was found. Add summary text before the first tag so that JSON Schema "description", VS Code tooltips, and Dashboard form help text are populated.`
**Auto-fix (D5):** None (the author must write summary text).

**`UNSUPPORTED_DESCRIPTION_TAG`: @description tag not supported**
**Severity:** error
**Condition:** `@description` tag is present on any declaration.
**Message:** `"@description" is not a standard TSDoc tag and is not supported. Move the description text before the first tag as summary text.`
**Auto-fix (D5):** Offer to move `@description` content to the summary position.

**`CONTRADICTORY_RULE_EFFECTS`: Contradictory rule effects**
**Severity:** error
**Condition:** `@showWhen` + `@hideWhen` or `@enableWhen` + `@disableWhen` on the same field.
**Message:** `Contradictory rule effects: "@{tagA}" and "@{tagB}" cannot both apply to the same field.`
**Auto-fix:** None (the author must choose one).

---

## 7. Access Modifier Semantics

TypeScript access modifiers control the schema extraction boundary:

- **`public` members** (the default) — included in schema extraction. These are the DSL surface.
- **`private` and `protected` members** — invisible to schema extraction. These are "just TypeScript" — helper methods, computed properties, internal state. The analyzer skips them entirely.

This means developers can use private/protected space freely for implementation concerns without worrying about schema impact. Promoting a private member to the schema surface is a matter of changing the access modifier.

```typescript
interface OrderFields {
  subtotalCents: USDCents;     // in schema
  taxCents: USDCents;          // in schema

  // NOT in schema — TypeScript-only convenience
  private get totalCents(): number {
    return this.subtotalCents + this.taxCents;
  }
}
```

---

## 8. How Extraction Maps to Canonical IR Nodes

This section specifies the mapping from parsed tag data to IR node types (as defined in document 001). The extraction pipeline produces a flat list of IR nodes per field, which the canonicalization phase merges and validates.

### 7.1 Constraint tag → `ConstraintNode`

Each constraint tag instance produces one `ConstraintNode`:

```typescript
// Conceptual mapping (see 001 for authoritative IR types)
interface ConstraintNode {
  kind: ConstraintKind; // e.g., "NumericBound", "StringLength", "Pattern"
  bound?: "minimum" | "maximum" | "exclusive-minimum" | "exclusive-maximum";
  value: number | string | boolean | null;
  path?: string; // Present when path-target syntax used
  member?: string; // Present when member-target syntax used
  provenance: ProvenanceRecord;
}

interface ProvenanceRecord {
  surface: "tsdoc"; // vs "chain-dsl"
  file: string;
  line: number;
  column: number;
  tagName: string; // e.g., "@minimum"
}
```

### 7.2 Non-identity annotation tag → `AnnotationNode`

Each non-identity annotation tag instance produces one `AnnotationNode`:

```typescript
interface AnnotationNode {
  kind: AnnotationKind; // e.g., "DisplayName", "Description", "Placeholder"
  value: string | boolean | unknown;
  path?: string; // Present when path-target syntax used
  member?: string; // Present when member-target syntax used
  provenance: ProvenanceRecord;
}
```

`@apiName` and `@displayName` are excluded from this rule. They are explicit metadata inputs that participate in metadata-policy resolution and populate `ResolvedMetadata` rather than canonicalizing as ordinary annotation nodes.

### 7.3 Ecosystem tag → specialized nodes

- `@deprecated` → `DeprecatedAnnotation` (boolean + optional message string)
- `@defaultValue` → `DefaultValueAnnotation` (parsed value; type must be assignable to field type — type mismatch otherwise)
- `@example` → appended to `ExampleAnnotation[]`

### 7.4 Declaration tag → object specialization

`@discriminator` does not produce a standalone IR node kind. The declaration-level metadata is applied during object lowering: when the declaration is instantiated, the targeted direct property is specialized to a singleton enum derived from the bound type argument.

If the declaration is not object-like, or if the target/source rules in §2.5 are violated, the analyzer emits a diagnostic instead of inventing a separate IR representation.

### 7.5 Composition in the IR (per C1)

**Constraints compose by intersection.** When the canonicalization phase encounters multiple `ConstraintNode`s of the same kind on the same field/subfield/member, it:

1. Validates that they do not contradict (S2 — emits `CONSTRAINT_CONTRADICTION` if they do)
2. Keeps all constraints (they all apply — the valid set is their intersection)
3. Records both provenance entries in the combined node

**Non-identity annotations compose by override.** When multiple `AnnotationNode`s of the same kind exist on the same field, the most-specific one wins. Specificity order (from most to least specific):

1. Tag on the field property declaration itself
2. Tag on the field's type alias (if the field's type is a type alias)
3. Tag on the field's interface/class definition (if the field's type is an interface or class)
4. Tag on a base type (if the type extends or intersects with another type)

---

## 9. Examples

### 9.1 Type Alias Constraint Chains

Type aliases carry TSDoc constraints that compose naturally when used on fields (PP3 — constraint model mirrors TypeScript's type theory). This is the same mental model from primitive type aliases all the way up to complex types.

```typescript
type Integer = number; // special type where we enforce rounding to nearest integer

/** @minimum 0 */
type USDCents = Integer;

/** @minimum 0 @maximum 100 */
type Percent = Integer;

/**
 * @displayName :active   Active
 * @displayName :suspended Suspended
 * @displayName :cancelled Cancelled
 */
type PlanStatus = "active" | "suspended" | "cancelled";
```

These compose when used on fields — the field inherits all constraints from the type alias chain:

```typescript
interface PlanFields {
  premiumCents: USDCents; // inherits @minimum 0 from USDCents
  discountPct: Percent; // inherits @minimum 0, @maximum 100 from Percent
  status: PlanStatus; // enum values + display names from the type
}
```

A field can further narrow inherited constraints (S1), but never broaden:

```typescript
interface SpecialPlan {
  /** @maximum 50 */
  discountPct: Percent; // valid: narrows to [0, 50] from [0, 100]

  /** @minimum -10 */
  premiumCents: USDCents; // ERROR: broadens @minimum 0 inherited from USDCents
}
```

### 9.2 MonetaryAmount with Subfield Constraints

```typescript
interface MonetaryAmount {
  value: number;
  currency: string;
}

interface PaymentForm {
  /**
   * The total amount to charge, including tax.
   * @displayName Payment Amount
   * @minimum :value 0.01
   * @maximum :value 999999.99
   * @multipleOf :value 0.01
   * @minLength :currency 3
   * @maxLength :currency 3
   * @pattern :currency ^[A-Z]{3}$
   */
  amount: MonetaryAmount;
}
```

IR produced (abbreviated):

```
FieldIRNode "amount"
  metadata:
    displayName: { value: "Payment Amount", source: "explicit" }
  type: NamedTypeRef "MonetaryAmount"
  annotations:
    DescriptionAnnotation { value: "The total amount to charge, including tax." }
  subfieldConstraints:
    "value":
      NumericBoundConstraint { bound: "minimum", value: 0.01 }
      NumericBoundConstraint { bound: "maximum", value: 999999.99 }
      MultipleOfConstraint { value: 0.01 }
    "currency":
      StringLengthConstraint { bound: "minLength", value: 3 }
      StringLengthConstraint { bound: "maxLength", value: 3 }
      PatternConstraint { pattern: "^[A-Z]{3}$" }
```

### 9.3 User-Defined Constrained Type Alias

Percent is not a built-in — it's a user-defined type alias with constraints, demonstrating how FormSpec consumers build their own domain types (PP8, PP9):

```typescript
/** @minimum 0 @maximum 100 */
type Percent = number;

interface DiscountConfig {
  /**
   * @displayName Discount Percentage
   * @multipleOf 0.5
   * @defaultValue 0
   */
  discountPct: Percent; // inherits [0, 100] from Percent
}
```

### 9.4 Enum Display Names — `enum` and `const enum`

For `enum` and `const enum` types, display names are annotated directly on each member inside the declaration — co-located with the value they describe:

```typescript
enum PaymentCardBrand {
  /** @displayName Visa */
  VISA = "visa",
  /** @displayName MasterCard */
  MASTERCARD = "mc",
  /** @displayName American Express */
  AMEX = "amex",
}

const enum OrderStatus {
  /** @displayName Awaiting Processing */
  Pending = "pending",
  /** @displayName In Progress */
  Processing = "processing",
  /**
   * @displayName On Its Way
   * @deprecated Use Delivered instead
   */
  Shipped = "shipped",
  /** @displayName Complete */
  Delivered = "delivered",
}
```

This is the preferred form for `enum` and `const enum` — the metadata lives next to the member it describes, just like JSDoc on any other declaration.

### 9.5 Enum Display Names — String Literal Union

String literal unions don't have declaration sites for individual members, so the `:member` syntax on the field or type alias is the only option:

```typescript
/**
 * @displayName Processing Mode
 * @displayName :sync Synchronous
 * @displayName :async Asynchronous
 * @displayName :batch Batch Processing
 */
mode: "sync" | "async" | "batch";
```

The `:member` syntax also works on type alias unions:

```typescript
/**
 * @displayName :active Active
 * @displayName :suspended Suspended
 * @displayName :cancelled Cancelled
 */
type PlanStatus = "active" | "suspended" | "cancelled";
```

**Summary:** For `enum`/`const enum`, annotate members directly at their declaration site — no `:member` syntax needed. The `:member` syntax exists specifically for string literal unions, which have no per-member declaration site. Both approaches produce the same IR.

### 9.6 Array Field with Item Constraints

```typescript
interface Tag {
  name: string;
  color: string;
}

/**
 * @displayName Tags
 * @minItems 1
 * @maxItems 10
 * @uniqueItems
 * @minLength :name 1
 * @maxLength :name 50
 * @pattern :color ^#[0-9a-fA-F]{6}$
 */
tags: Tag[];
```

---

## Appendix A: Tag Quick Reference

| Tag                                  | Category       | Argument        | Path?  | Member? |
| ------------------------------------ | -------------- | --------------- | ------ | ------- |
| `@minimum`                           | constraint     | numeric literal | yes    | no      |
| `@maximum`                           | constraint     | numeric literal | yes    | no      |
| `@exclusiveMinimum`                  | constraint     | numeric literal | yes    | no      |
| `@exclusiveMaximum`                  | constraint     | numeric literal | yes    | no      |
| `@multipleOf`                        | constraint     | numeric literal | yes    | no      |
| `@minLength`                         | constraint     | non-neg int     | yes    | no      |
| `@maxLength`                         | constraint     | non-neg int     | yes    | no      |
| `@pattern`                           | constraint     | regex string    | yes    | no      |
| `@minItems`                          | constraint     | non-neg int     | yes    | no      |
| `@maxItems`                          | constraint     | non-neg int     | yes    | no      |
| `@uniqueItems`                       | constraint     | none (marker)   | yes    | no      |
| `@maxSigFig` (example extension tag) | constraint     | pos int         | yes    | no      |
| `@const`                             | constraint     | JSON value      | no     | no      |
| `@displayName`                       | metadata       | text            | no     | yes     |
| `@apiName`                           | metadata       | identifier      | no     | yes     |
| ~~`@description`~~                   | ~~annotation~~ | ~~text~~        | ~~no~~ | ~~yes~~ |
| `@placeholder`                       | annotation     | text            | no     | no      |
| `@format`                            | annotation     | identifier      | yes    | no      |
| `@order`                             | annotation     | integer         | no     | no      |
| `@defaultValue`                      | ecosystem      | JSON/text       | yes    | no      |
| `@deprecated`                        | ecosystem      | text?           | no     | yes     |
| `@example`                           | ecosystem      | JSON/text       | no     | no      |
| `@remarks`                           | ecosystem      | text            | no     | no      |
| `@see`                               | ecosystem      | text            | no     | no      |
| `@group`                             | structure      | text            | no     | no      |
| `@showWhen`                          | structure      | field=value     | no     | no      |
| `@hideWhen`                          | structure      | field=value     | no     | no      |
| `@enableWhen`                        | structure      | field=value     | no     | no      |
| `@disableWhen`                       | structure      | field=value     | no     | no      |

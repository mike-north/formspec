/**
 * Shared analyzer diagnostic codes and default messages.
 *
 * Keeping analyzer-owned codes in one module gives analyzer tests and
 * diagnostic emitters a single source of truth without widening the package
 * entry-point surface.
 */

export const ANONYMOUS_RECURSIVE_TYPE_DIAGNOSTIC_CODE = "ANONYMOUS_RECURSIVE_TYPE" as const;

export const ANONYMOUS_RECURSIVE_TYPE_DIAGNOSTIC_MESSAGE =
  "Anonymous recursive type detected. Extract this type to a named class, interface, or type alias to enable recursive $ref emission.";

export const UNRESOLVABLE_COMPUTED_PROPERTY_NAME_DIAGNOSTIC_CODE =
  "UNRESOLVABLE_COMPUTED_PROPERTY_NAME" as const;

/**
 * Builds the message for a member whose computed name does not resolve to one
 * string or number literal (issue #628).
 */
export function unresolvableComputedPropertyNameMessage(expressionText: string): string {
  return `Computed property name [${expressionText}] does not resolve to a single string or number literal, so the property cannot be included in the schema. Use a constant string or number key, such as a \`const\` declared with a literal value.`;
}

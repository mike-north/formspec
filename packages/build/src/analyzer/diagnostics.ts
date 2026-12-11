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
 * string or number literal (issue #628). TypeScript types such a member as an
 * index signature, so FormSpec treats it the same way as an index signature
 * written in that position and reports this as a warning.
 */
export function unresolvableComputedPropertyNameMessage(expressionText: string): string {
  return `Computed property name [${expressionText}] does not resolve to a single string or number literal. TypeScript treats this member as an index signature, so it is not emitted as a named schema property. Use a constant string or number key, such as a \`const\` declared with a literal value, to make it a property.`;
}

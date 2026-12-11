---
"@formspec/build": patch
"@formspec/cli": patch
"@formspec/eslint-plugin": patch
"formspec": patch
---

Keep string literal types nested in inferred return types. When an anonymous object type came from a generic declaration, such as the `{ fail: { code: C } }` returned by `refuse<C extends string>(code: C)`, its properties were resolved from the declaration's type parameter and widened to its constraint, so `generateSchemasFromReturnType` emitted `{ "type": "string" }` instead of `{ "enum": ["due_in_past"] }` and accepted codes the method never returns. The instantiated property type is now kept.

A property typed by a single string or number literal now also carries its enum member label (`@displayName :value Label`) as `x-formspec-display-names`, as unions of literals already did. This covers generic properties instantiated with one literal and non-generic single-literal properties alike.

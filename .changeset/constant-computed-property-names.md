---
"@formspec/build": patch
"@formspec/cli": patch
"@formspec/eslint-plugin": patch
"formspec": patch
---

Keep members whose computed key resolves to a constant in generated schemas. A class field, interface member or type-literal member declared as `[key]: string` with `const key = "title"` now produces a `title` property, the same as `title: string`, instead of being dropped. Number literal, enum member and `as const` object keys resolve the same way, and quoted class field names such as `"display-name"` are kept too. A computed key that does not resolve to one string or number literal is still left out, the same way TypeScript treats it as an index signature, but it now reports an `UNRESOLVABLE_COMPUTED_PROPERTY_NAME` warning instead of being dropped silently. Generation does not fail on that warning. Symbol keys and private fields are still left out.

---
"@formspec/build": patch
"@formspec/cli": patch
"@formspec/eslint-plugin": patch
"formspec": patch
---

Skip `static` class members when collecting a class's instance fields. Static properties (including ones with initializers) were emitted as required instance properties of the generated JSON Schema and UI Schema, so valid instances were rejected. Static getters, setters and methods were already excluded and are now covered by tests.

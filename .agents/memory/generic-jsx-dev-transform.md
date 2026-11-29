---
name: Generic JSX in development
description: Development-only instrumentation can misparse explicit JSX type arguments.
---

Prefer generic inference from typed props or callbacks over explicit JSX type arguments when the development preview transform misparses a component invocation.

**Why:** An explicit generic JSX invocation produced invalid transformed JavaScript and a blank development app, while the production build still succeeded. This was a development instrumentation issue, not a broken component implementation.

**How to apply:** Inspect the transformed module response and development logs when a preview is blank despite a successful production build. Keep the generic component definition; supply callback or prop types that preserve inference without explicit JSX type arguments. Verify the development module and browser rendering, not only the production bundle.

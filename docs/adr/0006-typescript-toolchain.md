# ADR 0006: TypeScript toolchain: Node runs `.ts` directly, `tsc` only type-checks

- **Status:** Accepted
- **Date:** 2026-12-05

## Context

The API and the shared package are written in TypeScript. Two questions need answers:

1. **Which TypeScript version?** TypeScript 7.0 (the compiler rewritten in Go, much faster) is the latest release. But `typescript-eslint`, which powers our type-aware lint rules, needs TypeScript's JavaScript compiler API, and TypeScript 7 does not have one yet. `typescript-eslint` 8.74 supports TypeScript `>=4.8.4 <6.1.0`. Its TypeScript 7 support is tracked upstream and depends on a stable API in TypeScript 7.1 or later.
2. **How does the code run?** Traditionally TypeScript is compiled to JavaScript (`tsc` → `dist/`), or run in development through a loader such as `tsx` or `ts-node`.

Node.js can now run TypeScript files itself by **type stripping**: it deletes the type annotations (replacing them with spaces) and runs what is left. It is enabled by default and marked stable since Node 24.13 LTS and Node 25.2. Type stripping only handles syntax that can be _erased_. TypeScript features that generate code (`enum`, `namespace` with values, constructor parameter properties) are rejected. Node also does not read `tsconfig.json`, so import paths must be real file paths with the `.ts` extension.

We verified on Node 26.14 that `node src/main.ts` runs code importing a workspace package (`@stockroom/shared`) through pnpm's symlinks. Node resolves the symlink to its real path, which is outside `node_modules`, so the package's `.ts` files are stripped too. An `enum` fails with a syntax error, as expected.

## Decision

- **TypeScript `~6.0.3`** (pinned to 6.0.x). TypeScript 6.0 is the bridge release designed to behave like 7.0, so moving later should be small. Revisit when `typescript-eslint` supports TypeScript 7.
- **The API and `packages/shared` run as `.ts` source, in development and production, with no build step.**
  - Development: `node --watch --env-file=.env src/server.ts`.
  - Production: `node src/server.ts`.
- **`tsc` is used only as a type checker** (`noEmit: true`), in the editor and in CI.
- **`apps/web` is built by Vite**, which handles TypeScript for the browser on its own.
- `tsconfig.base.json` turns on the options that make `tsc` enforce what Node can run:
  - `erasableSyntaxOnly`: `tsc` reports an error for `enum`, value `namespace`s and parameter properties. Use `as const` objects or zod enums instead of `enum`.
  - `verbatimModuleSyntax`: type-only imports must be written `import type`, so it is obvious which imports disappear at runtime.
  - `allowImportingTsExtensions`: relative imports are written with `.ts` (`import { env } from './config/env.ts'`), which is what Node needs.
  - `module: nodenext`: `tsc` resolves modules the same way Node does.

## Alternatives considered

- **Compile with `tsc` to `dist/` and run JavaScript in production.** The traditional approach. Adds a build step, an output folder, source maps to read stack traces, and a second module-resolution setup for the shared package. Nothing in our code needs what it buys (enums or downlevelling for old runtimes).
- **`tsx` for development, `tsc` build for production.** Development and production would run code through different tools, which can behave differently. Also one more dependency.
- **A bundler (tsup, esbuild) for the API.** Fast, but adds tooling and makes production stack traces refer to a bundled file.
- **TypeScript 7 for type checking plus TypeScript 6 only for ESLint.** Possible (install 7 under an alias), but two compilers can disagree about the same code, and type checking is not yet our bottleneck.

## Consequences

- The code that runs in production is exactly the code in the repository. Because types are replaced with spaces, line and column numbers in stack traces match the source without source maps.
- No `dist/` folder and no build step for the API, so less configuration and faster deploys.
- Some TypeScript syntax is off limits (enums, parameter properties, value namespaces). `tsc` enforces this, so mistakes show up in the editor rather than at runtime.
- `tsconfig` `paths` aliases (for example `@/lib/...`) cannot be used in Node code, because Node does not read `tsconfig.json`. We use relative imports and workspace packages instead.
- Type errors never stop the app from running: Node does not check types. **CI must run `tsc`**, and a failing type check must block the merge.
- Each process start strips types from every file it loads. Measured cost is small, but it is a cost on cold start.
- Depends on a Node feature; pinned by `.nvmrc` and `engines`.

## Sources

- typescript-eslint and TypeScript 7: <https://github.com/typescript-eslint/typescript-eslint/issues/12518>, <https://marufhasan.dev/blog/typescript-eslint-typescript-7>
- TypeScript 6.0 release notes: <https://devblogs.microsoft.com/typescript/announcing-typescript-6-0/>
- Type stripping stable: <https://www.infoq.com/news/2025/08/node-amaro-stable-ts-support>, Node.js v24.13.0 changelog

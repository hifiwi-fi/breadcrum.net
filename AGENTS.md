# Agent Development Notes

Write Markdown prose in markdown files with one sentence per source line.
Use one newline between sentences to keep them in the same paragraph.
Use two newlines to start a new paragraph.

When writing github comments or pr descriptions in markdown, do NOT write with one sentence per line since github treats markdown in these contexts differently than it does in markdown files.

This is a TypeScript-in-JavaScript type checked codebase.
All code uses JSDoc comments for type annotations and is type-checked by TypeScript without requiring .ts files.

## Package and runtime layout

Use Node.js 26+ and pnpm 10.x from the repository root.
`package.json` pins pnpm 10.34.6 in `packageManager` because [Dependabot currently supports pnpm through v10](https://docs.github.com/en/code-security/dependabot/ecosystems-supported-by-dependabot/supported-ecosystems-and-repositories); GitHub Actions reads the exact version through `pnpm/action-setup` with `run_install: false`, and dependency installation stays explicit.
There is one private ESM package and one root lockfile; do not use workspace recursion or package filters.
Keep `pnpm-workspace.yaml` for native patches, package extensions, release-age rules, and approved build-script policy.
Install reproducibly with `pnpm install --frozen-lockfile`.

Application and browser source live under root `src/`: routes in `src/routes/`, utilities in `src/lib/`, workers in `src/workers/`, shared domain/queue code in `src/resources/`, and browser code in `src/client/`.
Use the single `src/app.js` application composition with Fastify CLI startup and graceful close, not a custom `main.js` bootstrap or inspector.
The latest CLI contract supersedes the earlier instructions to retain `main.js` and remove the CLI helpers.
Export lazy CLI server options from `src/config/server-options.js` through `src/app.js`.
Keep `src/config/fastify-cli.js` as the shared CLI config, reading `loadRuntimeConfig` for `address`, `port`, and `closeGraceDelay`, with `options: true`.
Do not reintroduce `api/`, `api/app.js`, `worker/app.js`, `main.js`, or `scripts/inspect-app.js`.
Keep plugins under `src/plugins/`, imported across areas through `#plugins/*`.
Use `src/plugins/shared/` for env, PostgreSQL, Redis, cache, metrics, health, queues, sensible, and Sentry; `src/plugins/api/` for auth, static serving, flags, and other API-only plugins; and `src/plugins/worker/` for pg-boss consumer registration.
Keep shared environment schema composition, loading, role defaults, and application options in `src/config/`, imported across areas through `#config/*`.
Co-locate plugin-owned environment schema fragments with their plugins in data-only `<plugin>.env-schema.js` files; do not consolidate their definitions into a central fragments file.
`src/config/env-schema.js` imports and composes those fragments through `#plugins/*`, and plugin modules re-export their own fragment through a local sibling import.
JSDoc `@import` declarations are type-only and do not load modules at runtime; they are not a reason to move schemas away from their owning plugins.
Keep the early configuration graph free of plugin runtime imports, and exclude `*.env-schema.js` files from Fastify plugin autoload.
Do not introduce separate API or worker config folders.
SQL migrations stay in root `migrations/`; maintenance scripts live in `src/scripts/`; generated assets stay in root `public/`.
Runtime uses `node --import ./src/otel.js node_modules/fastify-cli/cli.js start --config ./src/config/fastify-cli.js src/app.js`.
The Node preload initializes telemetry before Fastify loads; the watch parent skips telemetry and its application child inherits the preload.
Development selects `APP_ROLE=all` for one backend application process; production explicitly selects `APP_ROLE=api` or `APP_ROLE=worker` from the same image.
`APP_ROLE` is required and must be `api`, `worker`, or `all`; missing/unknown roles fail startup, and `--role` flags are unsupported.
Reject `all` when either `NODE_ENV=production` or `ENV=production`.
The runtime image runs the direct Node CLI command above without an implicit role default; callers must supply `APP_ROLE`.
Fly process commands prefix that same command with `env APP_ROLE=api` and `env APP_ROLE=worker`; never set a global Fly `APP_ROLE` default.
Only the `app` Fly process group is publicly routed; the worker group stays internal and continuously running.

Use one root local `.env` and never automatically overwrite existing files or env symlink targets.
Deployments, production migrations, secret changes, and worker cutover require explicit authorization.
Do not run `src/scripts/deploy-with-sentry.sh` to validate configuration: it performs real external writes.

## JSDoc Typing Patterns

### Avoid any types

Never use `any` types - always use specific types that describe the actual data structure. Instead of:

```javascript
// ❌ Avoid
const data: any = {...}

// ❌ Avoid
function process(item: any) {...}
```

Use specific types:

```javascript
// ✅ Good
const data: { id: number, name: string } = {...}

// ✅ Good
function process(item: { id: number, name: string }) {...}
```

### Prefer type updates over conditional object spreads

When `exactOptionalPropertyTypes` reports that a caller passes `T | undefined` to an optional property, update the declared type to accept explicit `undefined` when that matches the function's runtime behavior.
Do not add conditional object spreads solely to satisfy the type checker.

```javascript
// ❌ Avoid type-driven object construction noise
await createBookmark({
  url,
  ...(note !== undefined ? { note } : {}),
  ...(summary !== undefined ? { summary } : {}),
})

// ✅ Prefer an accurate parameter declaration
/**
 * @param {Object} params
 * @param {string} params.url
 * @param {string | undefined} [params.note]
 * @param {string | undefined} [params.summary]
 */
async function createBookmark ({ url, note, summary }) {
  // ...
}

await createBookmark({ url, note, summary })
```

Use a conditional spread only when the runtime behavior intentionally distinguishes an absent property from a property whose value is `undefined`, such as serialization, defaulting, or merge semantics.
Undici request headers are a concrete exception because header values cannot be `undefined`; conditionally omit an optional header instead of passing an undefined value.

```javascript
const response = await request(url, {
  headers: {
    Accept: 'application/json',
    ...(parentRequestId
      ? { 'X-Breadcrum-Request-Id': parentRequestId }
      : {}),
  },
})
```

### Use @ts-expect-error over @ts-ignore

Always use `@ts-expect-error` instead of `@ts-ignore` for TypeScript error suppression:

```javascript
// ✅ Good - will fail if error is fixed, alerting us to remove the comment
// @ts-expect-error - No type definitions available for @breadcrum/bookmarklet
import getBookmarklet from '@breadcrum/bookmarklet'

// ❌ Avoid - continues to suppress even when unnecessary
// @ts-ignore - No type definitions available for @breadcrum/bookmarklet
import getBookmarklet from '@breadcrum/bookmarklet'
```

This ensures error suppressions are removed when they become obsolete.

### Use newer @import syntax in jsdoc/ts-in-js for types only

The @import syntax is for TYPE IMPORTS ONLY. Regular imports (functions, classes, values) still use standard ES module import syntax.

Avoid inline type imports and prefer the newer @import syntax placed near the top level imports.

Instead of this:

```javascript
/** @import {QueryResult} from 'pg' */
/** @type {QueryResult<TypeUserRead>} */
const results = await client.query(query)
```

Do this

```javascript
/** @import {QueryResult} from 'pg' */

// Other imports/code...

/** @type {QueryResult<TypeUserRead>} */
const results = await client.query(query)
```

Note: Only use @import for types. Regular imports use standard syntax:

```javascript
/** @import {QueryResult} from 'pg' */  // Type import
import { Pool } from 'pg'  // Regular import for the actual Pool class
```

### Import Consolidation

**Consolidate type imports from the same module** - combine multiple type imports from the same module into a single @import statement:

```javascript
// ❌ Avoid separate type imports from same module
/** @import { FunctionComponent } from 'preact' */
/** @import { ComponentChild } from 'preact' */
/** @import { QueryResult } from 'pg' */
/** @import { Pool } from 'pg' */

// ✅ Consolidate type imports from same module
/** @import { FunctionComponent, ComponentChild } from 'preact' */
/** @import { QueryResult, Pool } from 'pg' */
```

Remember: @import is for types only. Regular imports still use standard ES module syntax and should be consolidated using standard import syntax:

```javascript
// ✅ Regular imports consolidated normally
import { render, hydrate } from 'preact'
import { Pool, Client } from 'pg'
```

### Package Import Aliases

Use package `imports` aliases for cross-area imports that would otherwise require deep `../../../` paths. Keep relative imports for nearby sibling files in the same feature folder.

Common aliases:

```javascript
// ✅ Cross-area imports use package aliases
import { build } from '#test/helper.js'
import { defaultFrontendFlags } from '#plugins/api/flags/frontend-flags.js'
/** @import { TypeUserRead } from '#routes/api/user/schemas/schema-user-read.js' */

// ✅ Local sibling imports stay relative
import { getSearchBookmarksQuery } from './get-search-bookmarks-query.js'
```

When a package import maps to a TypeScript source file, import it with its runtime `.js` specifier, and let `package.json#imports` map it to the `.ts` source for type checking:

```javascript
/** @import { ExtractKnownResponseType } from '#types/fastify-utils.js' */
```

### Preact Component Type Import Syntax

For preact component types, always use the @import syntax at the top of the file:

```javascript
/**
 * @import { FunctionComponent, ComponentChild, JSX } from 'preact'
 */
```

Never use inline import syntax like `import('preact').ComponentChild` - always use the @import syntax for types:

```javascript
// ❌ Avoid inline type imports
legend?: string | import('preact').ComponentChild

// ✅ Use @import syntax for types
/** @import { ComponentChild } from 'preact' */
legend?: string | ComponentChild
```

For actual preact functions/components, use regular imports:

```javascript
/** @import { FunctionComponent } from 'preact' */  // Type import
import { render } from 'preact'  // Regular import
import { html } from 'htm/preact'  // Regular import
```

### Prefer Schema-Based Types

Always import types from schema files instead of redefining them manually:

```javascript
// ✅ Good - import from schema
/** @import { TypeArchiveReadClient } from '../../../routes/api/archives/schemas/schema-archive-read.js' */

archive: TypeArchiveReadClient

// ❌ Avoid - manual type definition
archive: {
  id: string,
  title: string,
  url: string,
  // ... many more fields
}
```

This ensures:
- Single source of truth for types
- Automatic updates when schemas change
- Consistency across components

### Form Element Access Pattern

When accessing form elements through refs, use proper type casting with null checks:

```javascript
const form = /** @type {HTMLFormElement | null} */ (/** @type {unknown} */ (formRef.current))
if (!form) return

const titleElement = /** @type {HTMLInputElement | null} */ (form.elements.namedItem('title'))
if (!titleElement) return
const title = titleElement.value
```

### Error Handling in Components

Always type-cast errors and check for optional callbacks:

```javascript
try {
  if (onSave) await onSave(formState)
} catch (err) {
  setError(/** @type {Error} */(err))
}
```

### Typing Database Query Results

When working with PostgreSQL queries using `pg`, you can type the query results without casting by declaring the type on the variable:

```javascript
/** @import {QueryResult} from 'pg' */

/** @type {QueryResult<TypeUserRead>} */
const results = await client.query(query)
return results.rows[0] // Automatically typed as TypeUserRead | undefined
```

This pattern avoids the need for type casting and provides proper typing for:
- `results.rows` - typed as `TypeUserRead[]`
- `results.rows[0]` - typed as `TypeUserRead | undefined`
- Other QueryResult properties like `rowCount`, `fields`, etc.

This is preferable to casting the return value:
```javascript
// Avoid this pattern when possible
const results = await client.query(query)
return /** @type {TypeUserRead | undefined} */ (results.rows[0])
```

### API Route Typing Patterns

When working with Fastify routes, use proper schema validation and type extraction:

#### Schema-Based Route Definitions

Always import and use predefined schemas instead of inline definitions:

```javascript
// ✅ Good - use imported schemas
import { schemaUserRead } from './schemas/schema-user-read.js'

/**
 * @type {FastifyPluginAsyncJsonSchemaToTs<{
 *   SerializerSchemaOptions: {
 *     deserialize: [{ pattern: { type: 'string'; format: 'date-time'; }; output: Date; }]
 *   }
 * }>}
 */
export async function getUser (fastify, _opts) {
  fastify.get('/', {
    schema: {
      response: {
        200: schemaUserRead
      }
    }
  }, async function getUserHandler (request, reply) {
    // handler implementation
  })
}
```

#### Date Deserialization

Use the `SerializerSchemaOptions.deserialize` option to automatically convert date-time strings to Date objects on the server side:

```javascript
/**
 * @type {FastifyPluginAsyncJsonSchemaToTs<{
 *   SerializerSchemaOptions: {
 *     deserialize: [{ pattern: { type: 'string'; format: 'date-time'; }; output: Date | null; }]
 *   }
 * }>}
 */
```

This ensures that date-time fields in responses are properly typed as `Date | null` objects for nullable fields, or `Date` for non-nullable fields. Use `Date | null` in the output type to handle nullable date fields properly.

#### Response Type Extraction

Extract response types using `ExtractResponseType` with the specific status code:

```javascript
/**
 * @import { ExtractResponseType } from '../../../../types/fastify-utils.js'
 */

async function handler (request, reply) {
  /** @typedef {ExtractResponseType<typeof reply.code<200>>} ReturnBody */

  /** @type {ReturnBody} */
  const returnBody = {
    // properly typed response data
  }

  return reply.code(200).send(returnBody)
}
```

#### Return Value Pattern

Always use `reply.code().send()` for explicit status codes and proper type narrowing:

```javascript
// ✅ Good - explicit status code with send
return reply.code(201).send({
  token,
  auth_token: authToken,
})

// ❌ Avoid - implicit return without status code
return {
  token,
  auth_token: authToken,
}
```

This pattern ensures:
- Explicit HTTP status codes
- Proper type extraction with `ExtractResponseType`
- Type safety for response bodies
- Consistent error handling

#### Nullable Fields in Schemas

For nullable fields in JSON schemas, use the `nullable: true` property instead of type arrays:

```javascript
// ✅ Good - use nullable property
{
  type: 'string',
  nullable: true,
  format: 'date-time',
  description: 'Optional date field'
}

// ❌ Avoid - type arrays for nullable
{
  type: ['string', 'null'],
  format: 'date-time',
  description: 'Optional date field'
}
```

This ensures proper JSON Schema validation and TypeScript type generation.

#### Required Nullable Fields vs Optional Fields

Prefer required nullable fields over optional fields in schemas for consistency and clarity:

```javascript
// ✅ Good - required nullable field
{
  type: 'object',
  required: ['id', 'name', 'updated_at'],
  properties: {
    id: { type: 'string' },
    name: { type: 'string' },
    updated_at: {
      type: 'string',
      nullable: true,
      format: 'date-time'
    }
  }
}

// ❌ Avoid - optional field
{
  type: 'object',
  required: ['id', 'name'],
  properties: {
    id: { type: 'string' },
    name: { type: 'string' },
    updated_at: {
      type: 'string',
      format: 'date-time'
    }
  }
}
```

This pattern ensures:
- Consistent handling of null vs undefined
- Better alignment with database query results
- Clearer API contracts

#### Schema Type Exports

Where you define schemas, always export a `FromSchema` type without deserialization options for use in other parts of the application:

```javascript
/**
 * @import { JSONSchema, FromSchema } from 'json-schema-to-ts'
 * @typedef {typeof schemaUserRead} SchemaUserRead
 * @typedef {FromSchema<SchemaUserRead>} TypeUserRead
 */

export const schemaUserRead = /** @type {const} @satisfies {JSONSchema} */ ({
  type: 'object',
  // ... schema definition
})
```

This provides a base type that can be imported and used throughout the application without route-specific deserialization transformations.

#### Database Query Types

Define query result types next to your queries, separate from schemas, to ensure query types align with schema types:

```javascript
/**
 * @typedef {Object} UserRow
 * @property {string} id - User UUID
 * @property {string} name - User name
 * @property {Date|null} updated_at - Last update time
 * @property {string} email - User email
 */

const getUserQuery = SQL`
  SELECT id, name, updated_at, email
  FROM users
  WHERE id = ${userId}
`

/** @type {QueryResult<UserRow>} */
const result = await fastify.pg.query(getUserQuery)
```

This pattern ensures:
- Query types are maintained alongside query definitions
- Easy verification that database types match schema expectations
- Clear documentation of what the database returns

## SQL

- Breadcrum uses postgres
- Use `FETCH FIRST n ROWS ONLY` over `LIMIT`
- Use lowercase SQL keywords and identifiers (e.g., `alter table`, `drop column`, `create index`)
- SQL files should follow lowercase style consistently

## Testing

- Unit and integration tests use the built-in Node.js test runner.
- Default to the dot reporter for console test output, including direct test commands; preserve machine-readable reporters used by test fixtures.
- Run specific test files directly: `node --test --test-reporter=dot path/to/test.js`
- Run multiple test files with glob: `node --test --test-reporter=dot path/**/*.test.js`
- Tests are usually in the same directory as the code they test
- Browser tests use the Playwright test runner and live in `playwright/` as `*.spec.js` files.
- Use `node --test --test-reporter=dot --test-name-pattern="pattern"` to filter Node.js tests by name.
- Use the root `package.json` test scripts, or pass a file to the appropriate runner to select an individual suite.
- **Always check editor diagnostics before running unit tests** - fix any TypeScript/JSDoc errors first to avoid test failures
- **Test resource cleanup**: Tests that create resources (users, tokens, etc.) should clean them up using appropriate test lifecycle hooks (`t.after()`)
- **Database cascade deletes**: Resources should be designed with proper foreign key constraints and cascade deletes to automatically clean up dependent resources
- **Auto-formatting**: Use `pnpm run test:eslint --fix` to automatically fix ESLint formatting errors
- **Documentation lookup**: Use context7 with discovered library IDs (e.g., `/nodejs/node`, `/bcomnes/domstack`) to skip the resolve step and look up docs directly
- Avoid branching or skipping tests. If something isn't right fail the tests.
- Avoid using console debugging in tests when an asserts can be used instead, unless you are solving a problem and just need console output short term.

## Client-Side Code

- Client-side code is written using @domstack/static in the root `client` folder
- All client-side code is directly runnable in Node.js and browsers via esbuild
- Client-side JavaScript bundles are built using @domstack/static's build system with esbuild
- Page-specific client code goes in `client.js` files alongside page files.
- Layout-specific client code goes in `.layout.client.js` files
- Global client code goes in `global.client.js`
- All client code supports ESM imports and can import from npm packages
- When working on client side code (anything that runs in the browser) in the root `client` folder, always ensure we set the following headers/pragma:

```js
/// <reference lib="dom" />
```

### DOMStack v12 contracts

Keep `@domstack/static` exactly pinned while using a prerelease.
Import public DOMStack types from `@domstack/static/types.js`.
Register actual layout exports in `src/client/layout-registry.d.ts` and use `SitePage` / `SitePageVars` from `#client/types/site-page.js` for page contracts.
Use the named `parentLayout` export for nesting, without duplicate manual parent calls or parent stylesheet imports.
Keep each layout's `dataDeps` independent; DOMStack unions subscriptions across the resolved chain.

`src/client/globals/global.data.js` owns source-page collation and progressive state through `previousState`, `changes`, and `setState`.
Store cloneable projections keyed by source ID, preserve the last successful state on failure, and avoid feed rendering for unrelated edits.
Keep focused consumer types and explicit `dataDeps`; derived data belongs in `data`, not `vars`.
`src/client/blog/archives.pages.js` owns generated year indexes, including preserved published archive URLs; do not add manual year placeholders.

Use the native `src/client/service-worker.js` entrypoint and keep the webmanifest in its separate template.
The worker remains network-only, with no offline caching or fetch interception.
Do not enable the DOMStack manifest pipeline or generate an asset inventory; the existing PWA webmanifest is separate and remains enabled.
Run `node --test --test-reporter=dot src/client src/test/client-build.test.js` for isolated collection, full-build, and watch regression coverage.

## Preact/HTM Template Constraints

HTM is JSX-like syntax in plain JavaScript with no transpiler necessary. It uses standard JavaScript Tagged Templates.

### HTM Syntax Features

- **Single interpolation per attribute**: htm only supports one tagged template interpolation per HTML attribute
  ```javascript
  // ❌ Won't work - multiple interpolations
  class="${someClass} ${anotherClass}"

  // ✅ Works - single interpolation
  class="${`${someClass} ${anotherClass}`}"
  class="${someClass + ' ' + anotherClass}"
  ```

- **Use classnames for conditional classes**: Import and use `classnames` as `cn` for class attribute toggles
  ```javascript
  import cn from 'classnames'

  // Use cn for conditional classes
  class="${cn({
    'bc-item': true,
    'bc-item-active': isActive,
    'bc-item-disabled': isDisabled
  })}"
  ```

- **Spread props**: `<div ...${props}>` (note the three dots inside the interpolation)

- **Self-closing tags**: `<div />`

- **Components**: `<${Foo}>` where `Foo` is a component reference

- **Boolean attributes**: `<div draggable />` (no value needed)

- **HTML's optional quotes**: `<div class=foo>` (quotes optional for simple values)

- **Component end-tags**: `<${Footer}>footer content<//>` or `<${Footer}>footer content<//>`

  **Note**: Use `<//>` as the preferred closing tag syntax for HTM components. While `<//` works, `<//>` is more consistent with JSX conventions.

- **Multiple root elements** (fragments): `<div /><div />`

- **HTML-style comments**: `<div><!-- comment --></div>`

- **Standard JSX event handlers**: `<button onClick=${handleClick}>Click me</button>`

### Handling String Content in Layouts

When working with string HTML content in layouts, there are two main approaches depending on the context:

#### For Single Element Containers
Use `dangerouslySetInnerHTML` when rendering into a single element:

```js
${typeof children === 'string'
  ? html`<section class="content" dangerouslySetInnerHTML="${{ __html: children }}" />`
  : html`<section class="content">${children}</section>`
}
```

#### For Multi-Child Fragments or String Concatenation
When you need to mix string content with other components in a fragment, use `preact-render-to-string` for string concatenation:

```js
import { render } from 'preact-render-to-string'

// Render components to strings and concatenate
const headerContent = html`
  <h1>${args.vars.title}</h1>
  <nav>Navigation here</nav>
`

const wrappedChildren = typeof children === 'string'
  ? render(headerContent) + children  // String concatenation
  : html`
      ${headerContent}
      ${children}
    `
```

This technique is necessary because the `html` tagged template function expects proper template syntax, not arbitrary string interpolation. String rendering and concatenation is the correct approach when you need to combine rendered components with string HTML content.

### HTM Template Guidelines

- **Single interpolation per attribute**: htm only supports one template interpolation per HTML attribute
  ```js
  // ❌ Wrong - multiple interpolations
  class="${someClass} ${anotherClass}"

  // ✅ Correct - single interpolation
  class="${`${someClass} ${anotherClass}`}"
  ```
- **Use classnames for class toggles**: Always import and use `classnames` as `cn` for conditional classes
  ```js
  import cn from 'classnames'
  ```
- **HTML comments**: Use HTML-style comments for TODO items or disabled functionality
  ```js
  <!-- TODO: Add Edit button when editing is supported -->
  ```

## Component Naming Convention

**FunctionComponents should use capitalized function names** (class name style):
```js
// ✅ Good - capitalized component names
export const ArticleHeader = ({ title, publishDate }) => { ... }
export const Breadcrumb = ({ pathSegments }) => { ... }

// ❌ Avoid - lowercase function names
export const articleHeader = ({ title, publishDate }) => { ... }
export const breadcrumb = ({ pathSegments }) => { ... }
```

This follows React/Preact conventions and makes it clear these are components, not regular functions.

### Component Syntax

**🚨 CRITICAL: NEVER call Preact function components directly** - they break component identity and reconciliation:
```js
// ❌ DANGEROUS - breaks React/Preact reconciliation and hooks
${MyComponent({ prop: value })}

// ❌ DANGEROUS - direct function calls break everything
MyComponent()

// ❌ DANGEROUS - even in tests and page wrappers
export default () => {
  return Page()  // This breaks hooks!
}
```

**⚠️ This applies EVERYWHERE**: Tests, page wrappers, component composition - components must ALWAYS be called through HTM syntax, never as direct function calls.

**✅ Use HTM component syntax** for proper component mounting:
```js
// ✅ Correct - proper component identity
<${MyComponent} prop=${value} />
```

**✅ For type safety, use a typed component helper**:
```js
/**
 * Typed component helper for better type checking with HTM
 * @template T
 * @param {FunctionComponent<T>} component
 * @param {T} props
 */
export const tc = (component, props) =>
  html`<${component} ...${props} />`

// Usage with full type checking:
${tc(MyComponent, { prop: value, onSave: handler })}
```

**When to use each approach:**
- **HTM component syntax**: Use for simple props (better performance)
  ```js
  <${Header} />
  <${Breadcrumb} pathSegments=${pathSegments} />
  ```
- **tc**: Use for complex props (better type checking)
  ```js
  ${tc(ArticleHeader, {
    title: vars.title,
    authorImgUrl: null,
    authorImgAlt: null,
    publishDate: vars.publishDate,
    updatedDate: vars.updatedDate
  })}
  ```

**Why direct function calls are dangerous:**
- Break component identity (React/Preact can't track components properly)
- Prevent proper reconciliation and diffing
- Can cause hooks to reset unexpectedly
- Break React DevTools component tree
- Prevent optimizations like memoization

## Package.json Scripts

Scripts use `npm-run-all2` (run-s for sequential, run-p for parallel). Scripts with `:` separator (e.g., `test:node`, `test:eslint`) are used in glob patterns like `run-s test:*`. Individual steps can also be run directly. This repo will follow this pattern strictly.

### Root scripts

- `pnpm test` - Run root lint, type, Node.js tests, dependency checks, and Playwright browser tests.
- `pnpm run test:node` - Run the Node.js suites with dot console output and LCOV coverage in `lcov.info`.
- `pnpm run test:playwright` - Run the Chromium suites in `playwright/` against the real Fastify app with a temporary build, disposable PostgreSQL database, and isolated Redis process.
- `pnpm run test:eslint` - Run ESLint.
- `pnpm run test:tsc` - Run the TypeScript/JSDoc check.
- `pnpm run watch` / `pnpm start` - Run the combined development backend and asset watcher.
- `pnpm run watch:server` - Run `APP_ROLE=all node --import ./src/otel.js node_modules/fastify-cli/cli.js start --config ./src/config/fastify-cli.js --watch -P --ignore-watch='src/client public data .tap' src/app.js`.
- `pnpm run start:api` / `pnpm run start:worker` - Prefix the runtime Node CLI command with `APP_ROLE=api` / `APP_ROLE=worker` without watching.
- `pnpm run build` - Build root browser assets with @domstack/static.
- `pnpm run migrate` - Run root Postgrator migrations without booting application roles.
- `pnpm run generate-default-env` - Create root development defaults without replacing existing env files.
- `pnpm run print-routes` / `pnpm run print-plugins` - Run `APP_ROLE=api fastify print-routes src/app.js` / `APP_ROLE=api fastify print-plugins src/app.js`, without the telemetry preload or a custom inspector.
- `pnpm run deploy` - Explicitly deploy the shared image to both Fly groups, only when authorized.


Inspection loads and closes `src/app.js` and its pools without starting HTTP listeners or exporting telemetry, but still initializes configured dependencies; use local services, valid API configuration, and applicable built assets.
CLI inspection omits exported application options; the app rejects `worker` and `all` without configured startup before opening connections.
Keep this guard covered by real CLI tests.
Fastify CLI watch ignores `src/client public data .tap` in addition to its own default `.git` and `node_modules` exclusions.
Zed debug configurations launch `node_modules/fastify-cli/cli.js`, use `runtimeArgs: ['--import', './src/otel.js']` and `args: ['start', '--config', './src/config/fastify-cli.js', 'src/app.js']`, and select `APP_ROLE` through `env`, never role arguments.
Keep native pnpm patches enabled in frozen installs and production dependency installs.
Do not introduce workspace `pnpm deploy`, package filters, or separate per-role images.

## pnpm workspace catalog

If a package is used in more than one workspace, it should be moved to the `catalog:` in `pnpm-workspace.yaml` and referenced as `"catalog:"` in the consuming workspace `package.json` files. This keeps versions in sync across the monorepo.

## Lockfile

After modifying any `package.json` or `pnpm-workspace.yaml` dependencies, run `pnpm install` to update the lockfile.

## External package availability

If we need to work on an external package, you can likely find it in the ~/Developer directory. Packages by HifWifi, bomnes or bret are also available on GitHub.

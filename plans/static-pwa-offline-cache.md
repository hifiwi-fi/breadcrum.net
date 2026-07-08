# Static PWA offline cache

The active branch is `pwa-cache-only-vanilla`.
The Workbox implementation is preserved in `pwa-cache-only-reference`; the older offline user-data experiment is in `offline-pwa-reference`.
Breadcrum uses the vanilla Cache Storage pattern from DOMStack's `examples/static-mpa-offline` without progressive runtime caching or background sync.

## Build and runtime

`src/client/globals/domstack-manifest/domstack-manifest.settings.js` enables the manifest pipeline for one-shot builds without publishing `domstack-manifest.json`.
The `manifestBuilt` hook injects the filtered, finalized precache policy into the native `/service-worker.js` bundle.
The PWA webmanifest remains a separate output.

The worker precaches static pages and their eligible assets; it never writes API responses, admin pages, or user data into Cache Storage.
Uncached navigations can use `/offline/` when the network fails, except API and admin requests, which bypass the worker altogether.
Watch mode does not inject policy and removes Breadcrum-owned offline caches.

## Browser checks

- Run `pnpm run test:playwright` to check installation, offline shell reload, fallback, and network-only API and admin requests against the built site.
- For manual checks, build with `pnpm run build` and serve with a locally configured `pnpm run start:api`.
- Build a changed site while an existing tab is controlled, then verify that a waiting worker prompts for an update and that **Apply now** reloads with the new version.
- Open `/?reset-sw=1` online to remove the current registration and owned caches before reloading; the built site may immediately install a fresh worker.
- After switching to watch mode, verify that the worker has no fetch handler and owned offline caches are gone.

Keep persistent private user data and queued writes out of the static cache milestone.

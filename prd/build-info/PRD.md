# Build info: the running version and commit (issue #208)

**Status:** built on branch `feat/build-version-208` ([issue #208](https://github.com/revenuedot/revenuedot/issues/208)).

## Users and jobs
- **A developer on RevenueDot Cloud** checks whether a fix has reached the server that answers their app, and reads the matching source.
- **A self-hoster** reports a bug with the exact revision their image runs.

## What ships
- **`GET /v1/version`** (no API key, `cache-control: no-store`, on every host) answers `version` (the release tag the build was made from), `commit` (40 characters), `commit_short` (7), `built_at` (ISO 8601) and `commit_url` (`https://github.com/revenuedot/revenuedot/commit/<sha>`). Nothing else: no environment, hosts or secrets.
- **The values are set when the build is made, never looked up.** RevenueDot Cloud: `scripts/deploy-cloud.sh` reads `git rev-parse HEAD`, `git describe --tags --exact-match` and the time, and passes them to the Worker as text bindings (`REVENUEDOT_BUILD_COMMIT`, `_VERSION`, `_TIME`) and to the dashboard build. A tree with uncommitted changes reports its commit as unknown. Docker: the same three build args (`publish-image.yml` passes them; the image keeps them as environment variables). Anything missing or malformed is `"unknown"` (`commit_url` null).
- **Dashboard:** Account settings → General → Build. The API's revision is read from the running server: the short commit with a copy button for the full one, "View commit" on GitHub, the version and the build time. The dashboard bundle bakes its own revision in at build time; when it differs from the API's (a separate deploy or a stale cached page) a second row, "Dashboard", shows it.
- **Checks:** the production deploy waits until `api.revenuedot.app/v1/version` reports the commit it deployed; the CI Docker job and the published image's smoke test check the image reports the commit it was built from.

A displayed commit is informational. It is not cryptographic proof that the running code matches the repository.

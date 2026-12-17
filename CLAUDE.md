# JMX-QUERY MCP server

Counterpart: the Business Central extension AL-JMX-QUERY (repository `AL-JMX.QUERY`), which
provides the OData actions this server calls (`JMXQ_ApiService`, `JMXQ_ApiInfoService`).

## Versioning and changelog

- `package.json` is the only place the version is set (`npm version <x.y.z> --no-git-tag-version`).
  `src/version.ts` reads it; never write the version anywhere else.
- Semantic versioning: new tool, parameter or behaviour = minor; fix = patch; a change that
  breaks existing MCP clients or stored data = major.
- Every user-visible change gets an entry in `CHANGELOG.md` under the new version
  (Added / Changed / Fixed, newest first, English, written for an admin, not for a developer).
- `build/` is tracked: run `npm run build` before committing.
- Release commit is tagged `v<version>`. Commit, tag and push only when the user asks.

## Compatibility with the extension

The rules are in the header of `src/compatibility.ts`. In short:

- The server checks **capabilities** the extension reports in `GetApiInfo`, never version numbers.
- A server function that needs something new in the extension gets an entry in
  `FEATURE_CAPABILITIES`; the extension must list the same capability name
  (`AddApiCapabilities` in `Cod.JMXQ_ApiInfoService.al`). Change both repositories together and
  name the required extension version in both changelogs.
- Never block or pre-check normal calls and do not cache the API info: the server is stateless.
  Try the call first; only after a Business Central HTTP error ask `GetApiInfo` and replace the
  error with a clear message (see `jmxq_executeScript` in `src/mcp/tools.ts`).
- Everything an older extension can do must keep working. Extensions before 1.0.3.3 have no
  `GetApiInfo`; that is reported as "unknown", not as an error.
- `SUPPORTED_API_LEVEL` is only raised together with `GetApiLevel` in the extension, for an
  incompatible change of an existing action.

## Before finishing a change

`npx tsc --noEmit`, `npm test`, `npm run build`. New behaviour gets a test in `test/`.

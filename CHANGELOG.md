# Changelog

All notable changes to the JMX-QUERY MCP server are listed here, newest version first.
The version is the one in `package.json`. The server reports it to MCP clients and shows it in
the sidebar of the Admin page.

## 1.1.0 - 2026-12-17

### Added

- **Dry run for `jmxq_executeScript`.** With `simulate: true` the script is checked like a real
  run (permissions, record limits, value conversion, field validation) and INSERT, MODIFY and
  DELETE report the records they would affect, but nothing is written. `RUN CODEUNIT` cannot be
  simulated. Requires JMX-QUERY extension 1.0.3.2 or later on the instance; without `simulate`
  the tool works with older extensions as before.
- **Server version.** `package.json` is the single source. The server reports the version to MCP
  clients and the Admin page shows it in the sidebar.
- **Server instructions** now tell clients to simulate larger writes first and to use Option/Enum
  member names from `optionValues` in `jmxq_describeTableFields`.

### Changed

- The description of `jmxq_executeScript` states that a call with several scripts runs as one
  transaction.
- A `simulate` value that is not a boolean is rejected, so a requested dry run can never
  silently become a real run.

## 1.0.0

First version: MCP tools for JMX-QUERY, instance registry, Admin page, audit log,
Windows service scripts.

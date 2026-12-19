# Changelog

All notable changes to the NOVA extension are documented here. The format follows [Keep a Changelog](https://keepachangelog.com/en/1.1.0/), and the project uses [Semantic Versioning](https://semver.org/).

## [Unreleased]

## [0.4.1] - 2026-12-19

### Changed

- Bundled `nvf-lsp` updated from 0.8.0 to 0.8.4, which adds sealed values (proposal 0012) and `@file`/`@env` references (proposal 0013). See the nova release notes for 0.8.1 to 0.8.4.

### Added

- Sealed values (NOVA proposal 0012): **NOVA: Seal Secrets**, **NOVA: Edit Sealed Values** (a clear copy in an in-memory tab that reseals on save) and **NOVA: Set Secret…** (a password box), quick fixes for the `classified-in-clear` lint, and an optional **Reveal** link on hovered sealed values (`novafile.sealed.revealInHover`). The age identity comes from `NOVA_IDENTITY` or `~/.config/nova/identities`; the language server does the cryptography, so a native server set by `novafile.server.path` or on `PATH` must be `nvf-lsp` 0.8.4 or later.
- Highlighting of `@sealed("…")` values and `@seal` header lines.
- Highlighting of `@file("…")` and `@env("…")` references (NOVA proposal 0013); hovers name the file or variable they are read from.
- The clear tab blacks out classified values until selected (`novafile.sealed.blackout`), and sealing asks before using a data key other than the one last used for the document.
- `scripts/e2e.sh`: an end-to-end test of the sealing commands in the installed VS Code.
- Published to [Open VSX](https://open-vsx.org/extension/novafile/vscode-novafile) as well, for VSCodium, Cursor, Eclipse Theia and other editors that install from there.

## [0.4.0] - 2026-11-27

### Changed

- Bundled `nvf-lsp` updated from 0.3.0 to 0.8.0, which understands what the highlighting below covers: string patterns and literal types, qualified schema names, catalogs and schema lookup, schema imports and the standard library (`std` 0.2.0 with `std.Url`), classified values and redaction, schema documentation, record rules and partial validation, template language 0.2, and quoted variant tags. See the nova release notes for 0.4.0 to 0.8.0.

### Added

- Template language 0.2 (proposal 0006): calls (`$lower($x)`, and `${upper(name)}` in interpolations), `$( … )`, comparison and arithmetic operators, comprehensions (`[for x in $xs if …: …]`, `{for k, v in $m: …}`) and `@def` functions are highlighted, in value positions that begin with `$`, conditions, `@for` sources and interpolations.
- Schemas: qualified schema names (`@schema novafile.dev/std@0.2.0`, also in data documents), `@import name@version[#fingerprint] as alias`, imported types (`std.Uuid`), record rules (`@one_of(a, b)`, `@together`, `@any_of`) and classes on `record` and `enum` heads (`@secret`, `@personal`) are highlighted. Before, a qualified name or an attribute other than `@open` left the whole line unhighlighted.
- Quoted variant tags (`!"at start"(…)`, `!"="`) are highlighted as variants in documents, and quoted enum variant names (`enum Op = "="(T) | "at start"(T)`) in schemas, in both enum forms.

## [0.3.0] - 2026-11-19

### Changed

- Bundled `nvf-lsp` updated to 0.3.0: schemas support ordered unions (`A | B`) and quoted field names, and the server warns about union members in a questionable order.
- The schema grammar highlights `|` in type expressions (aliases, field types, enum variant payloads).

## [0.2.0] - 2026-11-18

### Added

- Bundled WebAssembly (WASI) build of `nvf-lsp` 0.2.0, used when no native server is configured or on `PATH`. The language server now also works in VS Code for the Web. Requires the `ms-vscode.wasm-wasi-core` extension, which is installed as a dependency.

### Changed

- `novafile.server.path` and `novafile.server.args` are read from user settings only (scope `machine`); workspace settings can no longer choose the server binary. Relative paths are rejected. The default for `novafile.server.path` is now empty.
- Requires VS Code 1.91 or newer.

## [0.1.0] - 2026-11-18

### Added

- Languages `nova` (`.nova`), `nova-schema` (`.novs`) and `nova-patch` (`.patch` files that start with `@patch`, detected by content, and `.nova-patch`).
- TextMate grammars for documents (including templates, queries, tables, block strings and the positional profile), patches and schemas, with grammar tests.
- Language configuration: `#` comments, bracket pairs, auto-closing, 2-space indentation and on-enter rules, indentation-based folding.
- Language client for the `nvf-lsp` server (diagnostics, hover, document symbols, completion, formatting), with the settings `novafile.server.path`, `novafile.server.args`, `novafile.server.enable` and `novafile.trace.server`, plus install instructions when the binary is missing.
- Commands **NOVA: Restart Language Server** and **NOVA: Show Language Server Output**.

[Unreleased]: https://github.com/novafile/vscode-novafile/compare/v0.4.1...HEAD
[0.4.1]: https://github.com/novafile/vscode-novafile/compare/v0.4.0...v0.4.1
[0.4.0]: https://github.com/novafile/vscode-novafile/compare/v0.3.0...v0.4.0
[0.3.0]: https://github.com/novafile/vscode-novafile/compare/v0.2.0...v0.3.0
[0.2.0]: https://github.com/novafile/vscode-novafile/compare/v0.1.0...v0.2.0
[0.1.0]: https://github.com/novafile/vscode-novafile/releases/tag/v0.1.0

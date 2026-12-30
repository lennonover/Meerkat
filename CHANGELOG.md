# Changelog

All notable changes to Meerkat are documented here. Format follows
[Keep a Changelog](https://keepachangelog.com/en/1.1.0/), and this project adheres to
[Semantic Versioning](https://semver.org/).

## [0.1.0] - 2026-12-30

First public release: R0–R8 complete. Five packages published in dependency order:
`@meerkat-labs/core`, `@meerkat-labs/contracts`, `@meerkat-labs/formats`, `@meerkat-labs/report`, `@meerkat-labs/cli`
(bin `meerkat`).

### Added

- **Evaluation pipeline (R0/R1/R2.5)**: JSONL event model (action / failure / claim / cost frames),
  timeline with dedupe / ordering / gap detection, deterministic `verify` with evidence locators,
  call guards, tool-name normalization, usage budgets, redaction and large-output protection.
- **Capture importers (R2/R7)**: Claude Code hooks (`meerkat init` + `hook.mjs`), pi session,
  OTel GenAI spans (`import --format otel`, OTLP JSON / span JSONL) with honest manifests
  (`claims=false`, `toolCalls=false`).
- **Trust loop (R4/R5/R5.5/R6)**: `audit` rule-level bidirectional contrast on gold sets with
  bias direction and Wilson bounds (never extrapolated), `signals` trajectory screening,
  `mine` + `gold` draft → human sign-off, `synthesize` one-sentence → benchmark draft,
  `compare` paired runs with McNemar exact test, MDD, order/margin/reversal, failure clusters, pass^k.
- **Report (R3)**: `report` terminal summary + deterministic single-file HTML (no scripts, no external links).
- **Freeze, OTel, semantic checks (R7)**: `freeze` contract draft with four anti-abuse gates
  (draft / human confirm / never on source execution / never overwrite), `semantic` 0–5 scoring
  with Cohen's kappa and quadratic weighted kappa reported separately from `verify`.
- **Open-source packaging (R8)**: `meerkat demo` with self-contained fixtures (zero config, ~2s),
  publishable packages, GitHub Actions CI + publish workflow, English and Chinese READMEs,
  `CONTRIBUTING.md`.

[0.1.0]: https://github.com/lennonover/Meerkat/releases/tag/v0.1.0

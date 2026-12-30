# Contributing to Meerkat

Thanks for helping make agent evals trustworthy. Before opening a PR, please read the
[invariants](#invariants) below — they are the project's definition of correctness, not style advice.

[简体中文](#参与贡献)

## Development setup

Requires Node ≥ 22 and pnpm.

```bash
git clone git@github.com:lennonover/Meerkat.git
cd Meerkat
pnpm install
pnpm typecheck
pnpm build
pnpm test
npx meerkat demo
```

`pnpm test` runs Vitest across `packages/*/src/**/*.test.ts`. CI runs typecheck, build, test,
`npx meerkat demo`, and a publishable-tarball smoke test on every push and PR.

## Layout

| Package | Responsibility |
|---|---|
| `@meerkat-labs/core` | Pure functions: event model, timeline, contract schema, verifier, audit, signals, metrics, compare, freeze inference, semantic scale/kappa. Zero I/O. |
| `@meerkat-labs/contracts` | Contract YAML parse/dump with field path + line number, draft/confirmed metadata, freeze source tags |
| `@meerkat-labs/formats` | Claude Code hooks / pi session / OTel GenAI spans → Meerkat events; evidence locator resolution |
| `@meerkat-labs/report` | Pure rendering: report model, terminal summary, single-file HTML |
| `@meerkat-labs/cli` | Command entry (`demo` / `timeline` / `verify` / `audit` / `signals` / `mine` / `gold` / `synthesize` / `compare` / `report` / `import` / `freeze` / `semantic` / `init`) |

## Invariants

Every PR must preserve these. A change that violates one is a bug, even if tests pass.

1. **`unsupported` never silently passes.** A check whose evidence the adapter cannot observe yields `INCONCLUSIVE`, never `VERIFIED`. Missing tool spans in OTel declare `toolCalls=false`; missing claim semantics declare `claims=false`.
2. **Gaps are exposed, never smoothed over.** Missing sequence ranges are reported, and checks depending on them become `INCONCLUSIVE`.
3. **Grader error is never extrapolated.** Gold-set error rates are sensitivity bounds only. When grader error exceeds the observed delta, say "cannot determine" (McNemar / MDD / sample-size floors).
4. **Scoring stays a pure function.** LLMs only appear on the "build the eval" side; their output is always a `draft` requiring human sign-off, and is never used on the execution it was inferred from.
5. **Semantic checks never enter deterministic metrics.** `meerkat semantic` reports 0–5 scores and Cohen's kappa separately; `verify` never scores semantics.
6. **Reports are deterministic and self-contained.** Single-file HTML: zero scripts, zero external links, inline CSS, escaped dynamic text, byte-identical across identical inputs.
7. **Errors name the file, line, and fix.** Prefer fail-closed behavior over permissive defaults.

## Pull requests

- Add or update unit tests for any behavioral change in `core` / `contracts` / `formats` / `report`.
- Validate real recordings in `examples/` when changing an importer or CLI command; fixtures alone are not enough.
- Do not commit secrets, tokens, `.env`, or private traces. Redaction is on by default in importers.
- Keep `README.md` and `README.zh-CN.md` in sync when adding user-facing commands, and add an entry to `CHANGELOG.md` for releases.

## 参与贡献

开始开发：Node ≥ 22 + pnpm，依次运行 `pnpm install`、`pnpm typecheck`、`pnpm build`、`pnpm test`、`npx meerkat demo`。

PR 必须守住上面的七条不变量，核心是：**`unsupported` 绝不静默通过、缺口绝不抹平、判分器误差绝不外推、打分保持纯函数、语义分不进确定性指标、报告确定性单文件、错误信息给出文件/行号/修法**。改导入器或 CLI 时请用 `examples/` 里的真实录像验证，不要只过 fixture。

## License

By contributing you agree that your contributions are licensed under the [MIT License](LICENSE).

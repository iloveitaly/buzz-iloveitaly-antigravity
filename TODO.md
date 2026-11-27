# TODO

- [ ] Check if `agy models` adds a `--json` flag in a future CLI release (currently `agy models --help` only supports `-h`/`--help` and outputs TSV when piped). If added, update `manifest.json` (`agy-models` command args) and `src/provider.ts` (`parseAgyModelsTsv` / fallback model discovery) to consume structured JSON instead of parsing TSV.

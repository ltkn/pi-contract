# Changelog

## Unreleased

- Initial release of the spec-first flow: planning mode in the current
  conversation (planner prompt carried over from pi-plan-build, file writes
  refused, shell sandboxed or asked about), `ct_try` experiments in a scratch
  copy, spec freeze via `ct_spec`, a fresh build session from `contract.md`
  alone, and a programmatic gate (format/build/test/lint, hygiene, weakened
  tests, fail-before proof) behind `ct_done`.

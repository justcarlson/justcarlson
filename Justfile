# Deterministic, token-free checks. CI runs nothing on PRs; run this locally.
export PYTHONDONTWRITEBYTECODE := "1"

default: check

# Lint workflows, then run the script and preview tests.
check:
    actionlint .github/workflows/*.yml
    python3 -m py_compile scripts/add-genesis-footer.py scripts/test-genesis-footer.py
    python3 scripts/test-genesis-footer.py
    node --test tests/preview-theme-toggle.test.mjs

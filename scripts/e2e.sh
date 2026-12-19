#!/usr/bin/env bash
# Runs test/e2e in the installed VS Code (`code`) against a native nvf-lsp, with a
# fresh profile, a throwaway age identity and a copy of nova/examples/sealed.
#   NVF_LSP=/path/to/nvf-lsp NOVA_EXAMPLES=/path/to/nova/examples scripts/e2e.sh
#   NOVA_EXAMPLES=… scripts/e2e.sh   # the bundled WASI server (needs nvf-lsp on PATH to be absent)
# Headless: prefix with `xvfb-run -a`. Needs `nvf` (for the key) on PATH or in NVF.
set -euo pipefail
here=$(cd "$(dirname "$0")/.." && pwd)
work=$(mktemp -d)
trap '[ -n "${E2E_KEEP-}" ] && echo "kept $work" || rm -rf "$work"' EXIT
mkdir -p "$work/user/User" "$work/extensions" "$work/ws"
cp "${NOVA_EXAMPLES:?}/sealed/"{app.nova,app.novs,nova-catalog.nova} "$work/ws/"
# NVF_LSP empty: the bundled server/nvf-lsp.wasm under the WASI host, as by default.
printf '{"novafile.server.path": "%s", "security.workspace.trust.enabled": false}\n' "${NVF_LSP-}" > "$work/user/User/settings.json"
# The WASI host extension, which the extension depends on, from the user's install.
for d in "$HOME"/.vscode/extensions/ms-vscode.wasm-wasi-core-*; do ln -s "$d" "$work/extensions/"; done
NOVA_AGENT=off "${NVF:-nvf}" keygen -o "$work/identity" >/dev/null 2>&1
E2E_PROFILE="$work/user" E2E_RESULT="$work/result" NOVA_IDENTITY="$work/identity" code --wait --new-window \
  --user-data-dir "$work/user" --extensions-dir "$work/extensions" \
  --extensionDevelopmentPath="$here" --extensionTestsPath="$here/test/e2e/sealed.cjs" "$work/ws"
if [ "$(cat "$work/result" 2>/dev/null)" = ok ]; then
  echo "e2e: ok"
else
  echo "e2e: failed" >&2
  cat "$work/result" >&2 2>/dev/null || echo "(the test did not run)" >&2
  exit 1
fi

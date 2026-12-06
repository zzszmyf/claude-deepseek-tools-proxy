#!/usr/bin/env bash
set -euo pipefail

REPO_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"

echo "Installing claude-deepseek-tools-proxy from: $REPO_DIR"

if [ ! -f "$REPO_DIR/.env" ]; then
  cp "$REPO_DIR/.env.example" "$REPO_DIR/.env"
  echo "Created .env from .env.example — please set your DEEPSEEK_API_KEY in $REPO_DIR/.env"
fi

chmod +x "$REPO_DIR/bin/ds-tool.mjs" "$REPO_DIR/hooks/webfetch-hook.mjs" "$REPO_DIR/src/mcp.mjs"

echo "Linking ds-tool globally via npm link..."
(cd "$REPO_DIR" && npm link)

mkdir -p "$HOME/.claude/skills"
ln -sfn "$REPO_DIR/skills/deepseek-tools" "$HOME/.claude/skills/deepseek-tools"
echo "Installed Claude Code skill: $HOME/.claude/skills/deepseek-tools"

if [ -d "$HOME/.agents/skills" ]; then
  ln -sfn "$REPO_DIR/skills/deepseek-tools" "$HOME/.agents/skills/deepseek-tools"
  echo "Installed shared Agent skill: $HOME/.agents/skills/deepseek-tools"
fi

cat <<'EOF'

Done! Next steps:
1. Ensure DEEPSEEK_API_KEY is set in .env (or export DEEPSEEK_API_KEY in your shell).
2. Add the following permissions block to ~/.claude/settings.json (keeps your existing env/base URL untouched):

  "permissions": {
    "deny": ["WebSearch", "WebFetch"],
    "allow": ["Bash(ds-tool *)"]
  }

3. Verify in your terminal:
   ds-tool search "DeepSeek API documentation" --count 2
EOF

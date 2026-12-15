---
description: Put the bundled ccalyze CLI on your PATH (symlink, no npm needed)
version: 0.10.0
argument-hint: "[install-dir]"
examples:
  - "/ccalyze:install-cli"
  - "/ccalyze:install-cli ~/bin"
  - "put ccalyze on my PATH so I can run it in the terminal"
---

Install the `ccalyze` command onto the user's PATH using the self-contained CLI
bundled with this plugin. No npm, no clone, no build — the bundle is plain
dependency-free JavaScript. For anyone who uses Claude Code, in any department
— not just R&D.

**Inputs:** none required. Optional: an install directory (default `~/.local/bin`).

Steps:

1. If `command -v ccalyze` already resolves, tell the user it's already installed
   (show the path and `ccalyze --version`) and stop.
2. Check `node` is available (`command -v node`). If not, stop and tell the user
   to install Node.js (any current LTS) and re-run; do not install it for them.
3. The bundled CLI lives at `${CLAUDE_PLUGIN_ROOT}/skills/ccalyze/bin/cli.js`.
   Verify it runs: `node "${CLAUDE_PLUGIN_ROOT}/skills/ccalyze/bin/cli.js" --version`.
   If the file is missing or the command fails, the plugin cache was likely moved
   or updated: tell the user to restart Claude Code (or reinstall the ccalyze
   plugin) and re-run. Do not link a path you could not verify.
4. Pick the install dir: the given one, else `~/.local/bin` if it exists or can be
   created, else ask. If it is not writable, say so and ask for another dir
   (never use `sudo`). Before linking, inspect the target `<dir>/ccalyze`:
   - absent → link it;
   - a symlink → `ln -sf` may repoint it (say where it pointed before);
   - a regular file or directory → do not overwrite it; show it and ask.

   ```bash
   mkdir -p ~/.local/bin
   ln -sf "${CLAUDE_PLUGIN_ROOT}/skills/ccalyze/bin/cli.js" ~/.local/bin/ccalyze
   ```

5. If the install dir is not on the user's PATH, say so and show the line to add
   to their shell rc (e.g. `export PATH="$HOME/.local/bin:$PATH"`) — do not edit
   their rc file without asking.
6. Verify: `ccalyze --version` (or `<dir>/ccalyze --version` if PATH not yet
   reloaded) and report the version. If it fails, report the error and the
   link target; do not claim success.

What you get:

- Installed path: `<dir>/ccalyze` → the bundled `cli.js`
- Version: output of `ccalyze --version`
- PATH line to add, only if the dir is not already on PATH

Note: the plugin cache is version-stamped, so the symlink pins the plugin
version installed right now — after a plugin update, tell the user to re-run
`/ccalyze:install-cli` to repoint it. If the user uninstalls the plugin, the
symlink dangles — removing it is `rm ~/.local/bin/ccalyze`.

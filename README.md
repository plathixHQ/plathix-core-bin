# core-bin

Build and release tooling shared by the Plathix Free and PRO repositories. Node scripts, one npm package, attached to both products as a **dev dependency** (never part of a plugin ZIP). Tests and gates live in `core-tests` (PHP, composer); the tests of these scripts live there too and run them as external programs.

| Command | What it does |
|---|---|
| `bump-version <repo> X.Y.Z` | Sets the plugin version in the main file header, the version constant in `includes/bootstrap.php` and, where the plugin has one, the `Stable tag` in `readme.txt`. Exit 0: done, 2: refused (bad version, missing file, nothing to replace); on refusal no file is changed. |
| `build-i18n <repo> [--update-catalog\|--check\|--out=<dir>]` | Translation generator: rewrites `languages/<domain>-<locale>.po` in canonical form (default), verifies the repository catalogs against what the generator would write and that git tracks only catalogs under `languages/` (`--check`), or builds the full set (`.po`, per-bundle `.json`, `.mo`) into a directory (`--out=`). Needs WP-CLI with i18n-command >= 2.7 and GNU gettext. Exit 2: bad arguments, missing config or tools. |

Differences between Free and PRO live in one place: `src/lib/plugin-context.js`.

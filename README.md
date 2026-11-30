# core-bin

Build and release tooling shared by the Plathix Free and PRO repositories. Node scripts, one npm package, attached to both products as a **dev dependency** (never part of a plugin ZIP). Tests and gates live in `core-tests` (PHP, composer); the tests of these scripts live there too and run them as external programs.

| Command | What it does |
|---|---|
| `bump-version <repo> X.Y.Z` | Sets the plugin version in the main file header, the version constant in `includes/bootstrap.php` and, where the plugin has one, the `Stable tag` in `readme.txt`. Exit 0: done, 2: refused (bad version, missing file, nothing to replace); on refusal no file is changed. |
| `build-i18n <repo> [--update-catalog\|--check\|--out=<dir>]` | Translation generator: rewrites `languages/<domain>-<locale>.po` in canonical form (default), verifies the repository catalogs against what the generator would write and that git tracks only catalogs under `languages/` (`--check`), or builds the full set (`.po`, per-bundle `.json`, `.mo`) into a directory (`--out=`). Needs WP-CLI with i18n-command >= 2.7 and GNU gettext. Exit 2: bad arguments, missing config or tools. |
| `wp-cli-local <wp args>` | Runs the repository's WP-CLI: `vendor/bin/wp` (pinned by composer), else the local phar `.local-tools/wp-cli/wp-cli.phar`, else a system `wp` (with a warning). Root is `WP_CLI_ROOT` (default: the current directory); an explicit `WP_CLI_BIN` wins. Arguments and the exit code pass through. Exit 1: no WP-CLI found. |
| `ci-wp-env-start [--config <file>]` | The single owner of starting wp-env in CI: retries only on infrastructure failures of the image build (lease, apk, TLS/timeouts), `CI_WP_ENV_ATTEMPTS` times (3) with `CI_WP_ENV_PAUSE` seconds (20). Exit 0: started; wp-env's code on a non-infrastructure failure or when attempts run out; 2: no pnpm or bad arguments. |
| `ci-wp-core-snapshot --ref <owner/repo[#tag]> --dest <dir>` | Shared read-only snapshot of WordPress core between CI runners of one machine (`CI_WP_CORE_SNAPSHOT_BASE_DIR`, default `/opt/wp-env-core-cache`): copies an existing snapshot without touching git, otherwise clones, publishes by atomic rename and copies; a runner that loses the publish race uses the winner's snapshot. Exit 1: clone/fetch/checkout failed; 2: bad arguments. |
| `ci-node-modules-sync` | In a CI job fills `node_modules` from the shared per-lockfile slice (hard links via `cp -al`, keyed by the sha256 of `pnpm-lock.yaml`), otherwise falls back to `pnpm install --frozen-lockfile`. Slice base: `CI_NODE_MODULES_SLICE_DIR`, or in CI `<runner work root>/.ci-cache/node-modules-slice-<ci_cache_leaf from the product profile>`; no guessing of host paths. Exit 2: no lockfile, unreadable or unknown slice base. |

Product differences live in the product's own `bin/product-profile.json`, read in one place: `src/lib/plugin-context.js`. This package knows no product.


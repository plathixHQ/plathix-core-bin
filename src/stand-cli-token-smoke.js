'use strict';

const { spawnSync } = require('node:child_process');

const EDITIONS = {
  free: { repo: '\\Plathix\\Http\\ServiceTokenRepository', rest: true },
  pro: { repo: '\\PlathixPro\\Modules\\ApiKey\\ServiceTokenRepository', rest: false },
};

class Failure extends Error {}

/** Quotes a string for a POSIX shell (single quotes). */
function shellQuote(text) {
  return /^[A-Za-z0-9_@%+=:,./-]+$/.test(text) ? text : `'${text.replace(/'/g, `'"'"'`)}'`;
}

/** The stand is described by the environment only: no address is written in the code. */
class Stand {
  constructor(env, edition) {
    this.target = env.SSH_TARGET || '';
    this.wpPath = env.WP_PATH || '/var/www/html';
    this.php = env.PHP_BIN || 'php';
    this.wp = env.WP_BIN || 'wp';
    this.container = env.DOCKER_CONTAINER || '';
    this.rest = env.REST_MEDIA || 'http://localhost/wp-json/plathix/v1/media-grid';
    this.repo = EDITIONS[edition].repo;
  }

  remote(command) {
    const inner = `cd ${this.wpPath} && ${command}`;
    const remote = this.container ? `docker exec ${this.container} sh -lc ${shellQuote(inner)}` : inner;
    const r = spawnSync('ssh', ['-o', 'BatchMode=yes', '-o', 'ConnectTimeout=10', this.target, remote], { encoding: 'utf8' });
    if (r.error) {
      throw new SshError(`ssh did not run: ${r.error.message}`);
    }
    return { stdout: r.stdout || '' };
  }

  wpCommand(args) {
    return this.remote(`${this.php} ${this.wp} --allow-root ${args}`);
  }

  /**
   * PHP goes through base64 into a file with `<?php` and `wp eval-file`: it bypasses the ssh -> docker -> wp quoting. The temporary file on the stand is
   * removed by a trap set BEFORE its creation (EXIT and HUP/INT/TERM, an ssh drop) and carries the PID in its name, so parallel runs do not collide.
   */
  evaluate(phpCode) {
    const payload = Buffer.from(`<?php\n${phpCode}`).toString('base64');
    const script = `f=/tmp/plx_smoke_$$.php; trap "rm -f $f" EXIT HUP INT TERM; echo ${payload} | base64 -d > $f && ${this.php} ${this.wp} --allow-root eval-file $f`;
    return this.remote(script).stdout.trim();
  }

  curlStatus(header = '') {
    return this.remote(`curl -s -o /dev/null -w "%{http_code}" ${header} "${this.rest}"`).stdout.trim();
  }

  /** Idempotent teardown: removes every test token (label prefix E2E-SMOKE). */
  cleanup() {
    try {
      this.evaluate(
        `$repo = new ${this.repo}();\nforeach ( $repo->all() as $id => $cfg ) {\n    if ( str_starts_with( (string) ( $cfg['label'] ?? '' ), 'E2E-SMOKE' ) ) {\n        $repo->delete( $id );\n    }\n}\n`,
      );
    } catch (e) {
      if (e instanceof SshError) {
        throw e;
      }
    }
  }
}

class SshError extends Error {}

function expectEqual(actual, wanted, message) {
  if (actual !== wanted) {
    throw new Failure(message.replace('%s', actual));
  }
}

function runMatrix(stand, edition, say) {
  const repo = stand.repo;
  stand.cleanup();
  stand.wpCommand("plathix service-token generate --level=view --label='E2E-SMOKE-1'");
  expectEqual(stand.evaluate(`echo count( ( new ${repo}() )->all() );`), '1', 'after generate stored=%s, expected 1 (create did not persist — root bug)');
  say('OK:   generate -> stored=1');
  stand.wpCommand("plathix service-token generate --level=upload --label='E2E-SMOKE-2'");
  expectEqual(stand.evaluate(`echo count( ( new ${repo}() )->all() );`), '2', 'after generate x2 stored=%s, expected 2 (the update path does not write)');
  say('OK:   generate x2 -> stored=2');
  const deleted = stand.evaluate(
    `$repo = new ${repo}();\n$issued = $repo->issue( 'view', 'attachment', 'E2E-SMOKE-DEL' );\n$repo->delete( $issued['token_id'] );\necho array_key_exists( $issued['token_id'], $repo->all() ) ? 'present' : 'gone';`,
  );
  expectEqual(deleted, 'gone', "delete -> token '%s', expected 'gone' (revoke is fictitious)");
  say('OK:   delete -> token gone');
  const lastUsed = stand.evaluate(
    `$repo = new ${repo}();\n$issued = $repo->issue( 'view', 'attachment', 'E2E-SMOKE-LU' );\n$repo->record_last_used( $issued['token_id'] );\n$cfg = $repo->all()[ $issued['token_id'] ] ?? [];\necho empty( $cfg['last_used_at'] ) ? 'empty' : 'set';`,
  );
  expectEqual(lastUsed, 'set', 'record_last_used -> last_used_at=%s, expected set (metadata is not persisted)');
  say('OK:   record_last_used -> timestamp set');
  if (EDITIONS[edition].rest) {
    expectEqual(stand.curlStatus(), '401', 'REST without a token -> %s, expected 401 (the barrier is broken)');
    say('OK:   REST without a token -> 401');
    const token = stand.wpCommand("plathix service-token generate --level=view --label='E2E-SMOKE-VIEW'").stdout.trim().split('\n').filter((l) => l !== '');
    const view = stand.curlStatus(`-H "X-Plathix-Key: ${token.length > 0 ? token[token.length - 1].trim() : ''}"`);
    expectEqual(view, '200', 'view token GET media-grid -> %s, expected 200 (cap_map regression: does view require upload_files again?)');
    say('OK:   REST view token -> 200 (media-grid is readable)');
  }
}

/**
 * `stand-cli-token-smoke --edition free|pro`: the PRIMARY PROOF that a service token persists on a live stand. The bug only reproduces in a
 * long-lived process (wp-cli), where update_option compares through a frozen autoload cache and does not write; a single-process unit test
 * structurally cannot reproduce it. The command drives a real wp-cli on the stand over ssh.
 * Matrix: generate -> stored=1; generate x2 -> 2; delete -> the token is gone; record_last_used -> timestamp set. Free also: REST without a token
 * -> 401 and a view token -> GET media-grid = 200.
 * Environment: SSH_TARGET (required, user@host), WP_PATH (/var/www/html), PHP_BIN (php), WP_BIN (wp), DOCKER_CONTAINER (route through `docker exec`),
 * REST_MEDIA (Free). Exit: 0 — green; 1 — an invariant is violated; 2 — no setup or ssh failed.
 */
function run(argv, out, err, env = process.env) {
  const at = argv.indexOf('--edition');
  const edition = at === -1 ? '' : argv[at + 1];
  if (!Object.prototype.hasOwnProperty.call(EDITIONS, edition)) {
    err.write('usage: stand-cli-token-smoke --edition free|pro\n');
    return 2;
  }
  if (!env.SSH_TARGET) {
    err.write('stand-cli-token-smoke: SSH_TARGET is required, for example user@host\n');
    return 2;
  }
  const stand = new Stand(env, edition);
  const say = (text) => out.write(`${text}\n`);
  say(`=== stand-cli-token-smoke (${edition}): start (stand ${stand.target}) ===`);
  try {
    runMatrix(stand, edition, say);
    stand.cleanup();
  } catch (e) {
    if (e instanceof SshError) {
      err.write(`stand-cli-token-smoke: ${e.message}\n`);
      return 2;
    }
    if (!(e instanceof Failure)) {
      throw e;
    }
    err.write(`FAIL: ${e.message}\n`);
    try {
      stand.cleanup();
    } catch {
      /* the verdict is already red */
    }
    return 1;
  }
  say(`=== CLI PERSISTENCE${EDITIONS[edition].rest ? ' + REST (barrier + view positive)' : ''}: GREEN ===`);
  return 0;
}

module.exports = { run };

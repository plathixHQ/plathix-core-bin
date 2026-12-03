'use strict';

const fs = require('node:fs');
const path = require('node:path');
const { detect } = require('./lib/plugin-context');
const { exec, requireDelivered, buildInfo, installViaWpCli } = require('./lib/deploy');
const { ciVerdict } = require('./lib/mirror-publish');

/**
 * `deploy-instance <корень репозитория> <установка> <zip>`: ставит доставленный сборкой ZIP на установку (стенд или
 * прод). Установка — файл `${PLATHIX_SECRETS_DIR}/wp_env_<установка>` вне репозиториев: строки `ключ=значение`, читаются
 * как данные. Метод — поле `method`:
 *   `wp_cli`    — стенд с WordPress в docker-контейнере: `ssh` (`пользователь@хост`), `plugin_root`, `container`
 *                 (то же, что `deploy-stand`);
 *   `scp_unzip` — хостинг, где PHP командной строки ниже нужного WP-CLI: `url`, `host`, `user`, `pass`, `wp_path`; архив
 *                 копируется, распаковывается рядом с живым плагином, главный файл и BUILD_INFO проверяются ДО замены,
 *                 замена атомарная (иначе двумя переименованиями), затем сайт по `url` не должен отвечать 5xx; провал
 *                 замены или 5xx — откат к прежнему плагину.
 * Перед `scp_unzip` печатается статус CI коммита архива (по origin репозитория): сигнал человеку, не стоп — деплой бывает
 * откатом; красный CI в терминале спрашивает подтверждение, без терминала — предупреждение. `PLX_DEPLOY_SKIP_CI_CHECK=1`
 * — без проверки. Выход: 0 — стоит этот ZIP; 1 — нет (или откачено); 2 — не запускался.
 */
function main(args, out, err) {
  if (args.length !== 3) {
    err.write('Usage: deploy-instance <корень репозитория> <установка> <zip>\n');
    return 2;
  }
  const [root, id, zipArg] = args;
  const secrets = process.env.PLATHIX_SECRETS_DIR;
  if (!secrets) {
    err.write('deploy-instance: не задан PLATHIX_SECRETS_DIR\n');
    return 2;
  }
  let slug;
  try {
    slug = detect(root).slug;
  } catch (e) {
    err.write(`deploy-instance: ${e.message}\n`);
    return 2;
  }
  const file = path.join(secrets, `wp_env_${id}`);
  if (!fs.existsSync(file)) {
    const known = fs.existsSync(secrets) ? fs.readdirSync(secrets).filter((n) => n.startsWith('wp_env_')).map((n) => n.slice(7)) : [];
    err.write(`deploy-instance: неизвестная установка ${id} (нет ${file}); известные: ${known.join(', ') || 'нет'}\n`);
    return 2;
  }
  const fields = readFields(file);
  const need = { wp_cli: ['ssh', 'plugin_root', 'container'], scp_unzip: ['url', 'host', 'user', 'pass', 'wp_path'] }[fields.method];
  if (!need) {
    err.write(`deploy-instance: установка ${id}: метод '${fields.method || ''}' не поддержан (wp_cli, scp_unzip) — поле method= в ${file}\n`);
    return 2;
  }
  const absent = need.filter((k) => !fields[k]);
  if (absent.length > 0) {
    err.write(`deploy-instance: установка ${id}: для method=${fields.method} не хватает полей ${absent.join(', ')} в ${file}\n`);
    return 2;
  }
  const zip = path.resolve(zipArg);
  const refused = requireDelivered(root, zip, zipArg, err);
  if (refused !== null) {
    return refused;
  }
  if (fields.method === 'wp_cli') {
    return installViaWpCli({ slug, zip, host: fields.ssh, pluginRoot: fields.plugin_root, container: fields.container }, out, err);
  }
  if (!ciWarning(root, zip, slug, out, err)) {
    return 1;
  }
  return scpUnzip({ slug, zip, ...fields }, out, err);
}

/** Поля файла установки: `ключ=значение` построчно; значение — всё после первого `=` (пароль может содержать `=`). */
function readFields(file) {
  const fields = {};
  for (const line of fs.readFileSync(file, 'utf8').split('\n')) {
    const at = line.indexOf('=');
    if (at > 0) {
      fields[line.slice(0, at).trim()] = line.slice(at + 1).replace(/\r$/, '');
    }
  }
  return fields;
}

/** Статус CI коммита архива. false — оператор в терминале отказался ставить сборку с красным CI. */
function ciWarning(root, zip, slug, out, err) {
  if (process.env.PLX_DEPLOY_SKIP_CI_CHECK === '1') {
    out.write('>> CI check skipped (PLX_DEPLOY_SKIP_CI_CHECK=1)\n');
    return true;
  }
  const info = buildInfo(zip, slug) || '';
  const commit = (/^commit=([0-9a-f]{40})$/m.exec(info) || [])[1];
  if (/^dirty=true$/m.test(info)) {
    err.write(`>> WARNING: artifact built from a DIRTY tree (commit=${commit || 'unknown'}) — CI status does not describe this ZIP\n`);
  }
  if (!commit) {
    err.write('>> WARNING: no CI signal — no valid commit in BUILD_INFO\n');
    return true;
  }
  const ci = ciVerdict(root, commit);
  if (ci.ok) {
    out.write(`>> CI: ok ${commit} (${ci.reason})\n`);
    return true;
  }
  err.write(`>> WARNING: ${ci.reason} (commit=${commit})\n`);
  if (!process.stdin.isTTY) {
    err.write('>> WARNING: non-interactive run — continuing despite the CI signal\n');
    return true;
  }
  err.write('>> deploy anyway? [y/N] ');
  const buf = Buffer.alloc(16);
  let answer = '';
  try {
    answer = buf.toString('utf8', 0, fs.readSync(0, buf, 0, 16, null)).trim();
  } catch {
    answer = '';
  }
  if (!/^[yY]$/.test(answer)) {
    err.write('>> deploy aborted by operator (red CI)\n');
    return false;
  }
  return true;
}

/** Атомарный обмен каталогов на машине установки (renameat2 RENAME_EXCHANGE через perl); код 2 — недоступен. */
const EXCHANGE = `exchange() {
  command -v perl >/dev/null 2>&1 || return 2
  perl -MPOSIX -e 'my %nr = (x86_64 => 316, aarch64 => 276, i386 => 353, i686 => 353); my $n = $nr{ (POSIX::uname())[4] } // exit 2; exit(syscall($n, -100, $ARGV[0], -100, $ARGV[1], 2) == 0 ? 0 : 1);' "$1" "$2"
}
`;

const SWAP = `${EXCHANGE}set -u
plugins="$1/wp-content/plugins"; slug="$2"; zip="$3"; backup="$4"; incoming="$5"
cd "$plugins" || { echo "ERROR: no plugins dir $plugins"; exit 2; }
rm -rf "$incoming"; mkdir "$incoming" || exit 2
if ! unzip -q "$zip" -d "$incoming"; then rm -rf "$incoming" "$zip"; echo "PRECHECK_FAILED=unzip"; exit 3; fi
new="$incoming/$slug"
if [ ! -f "$new/$slug.php" ]; then rm -rf "$incoming" "$zip"; echo "PRECHECK_FAILED=main-file"; exit 3; fi
if [ "$(unzip -p "$zip" "$slug/BUILD_INFO" 2>/dev/null)" != "$(cat "$new/BUILD_INFO" 2>/dev/null)" ]; then
  rm -rf "$incoming" "$zip"; echo "PRECHECK_FAILED=build-info"; exit 3
fi
rm -f "$zip"
if [ -d "$slug" ]; then
  if exchange "$new" "$slug"; then
    mv "$new" "$backup" || exit 4
    echo "SWAP_MODE=exchange"
  else
    mv "$slug" "$backup" || exit 4
    if ! mv "$new" "$slug"; then mv "$backup" "$slug"; echo "SWAP_FAILED=rename"; exit 4; fi
    echo "SWAP_MODE=rename2"
  fi
  echo "BACKUP=$backup"
else
  mv "$new" "$slug" || exit 4
  echo "SWAP_MODE=fresh"
fi
rmdir "$incoming" 2>/dev/null || rm -rf "$incoming"
if [ ! -f "$slug/$slug.php" ]; then echo "POSTCHECK_FAILED=main-file"; exit 5; fi
if [ -f "$slug/BUILD_INFO" ]; then sed -n 's/^commit=/DEPLOYED_COMMIT=/p' "$slug/BUILD_INFO" | head -1; fi
exit 0
`;

const ROLLBACK = `${EXCHANGE}set -u
plugins="$1/wp-content/plugins"; slug="$2"; backup="$3"; failed="$4"
cd "$plugins" || exit 2
[ -d "$backup" ] || { echo "ROLLBACK_FAILED=no-backup"; exit 6; }
if [ -d "$slug" ] && exchange "$backup" "$slug"; then
  mv "$backup" "$failed" || true
  echo "ROLLBACK=exchange"
else
  [ -e "$slug" ] && { mv "$slug" "$failed" || { echo "ROLLBACK_FAILED=move-failed"; exit 6; }; }
  mv "$backup" "$slug" || { echo "ROLLBACK_FAILED=restore"; exit 6; }
  echo "ROLLBACK=rename2"
fi
[ -f "$slug/$slug.php" ] || { echo "ROLLBACK_FAILED=main-file"; exit 6; }
exit 0
`;

function scpUnzip({ slug, zip, url, host, user, pass, wp_path: wpPath }, out, err) {
  const sshOpts = ['-o', 'StrictHostKeyChecking=no', '-o', 'UserKnownHostsFile=/dev/null', '-o', 'ConnectTimeout=20', '-o', 'LogLevel=ERROR'];
  const env = { SSHPASS: pass };
  const ts = new Date().toISOString().replace(/[-:T]/g, '').slice(0, 14);
  const remoteZip = `/tmp/${slug}-deploy-instance-${ts}.zip`;
  const backup = `.${slug}-backup-old-${ts}`;
  const incoming = `.${slug}-incoming-${ts}`;
  out.write(`>> host=${host} user=${user} wp=${wpPath} method=scp-unzip\n`);
  const copy = exec('sshpass', ['-e', 'scp', ...sshOpts, zip, `${user}@${host}:${remoteZip}`], { env });
  if (copy.code !== 0) {
    err.write(`ERROR: архив не скопирован: ${copy.out.trim()}\n`);
    return 1;
  }
  const remote = (script, ...args) => exec('sshpass', ['-e', 'ssh', ...sshOpts, `${user}@${host}`, 'sh', '-s', '--', ...args], { input: script, env });
  const swap = remote(SWAP, wpPath, slug, remoteZip, backup, incoming);
  out.write(swap.out);
  if (swap.code === 3) {
    err.write(`ERROR: новая сборка ${slug} не прошла проверку ДО замены — живой плагин не тронут.\n`);
    return 1;
  }
  const kept = (/^BACKUP=(.+)$/m.exec(swap.stdout) || [])[1] || '';
  let rollback = false;
  if (swap.code !== 0) {
    err.write(`ERROR: шаг замены не удался (rc=${swap.code}).\n`);
    rollback = true;
  } else {
    const probe = exec('curl', ['-s', '-o', '/dev/null', '-w', '%{http_code}', url]);
    const httpCode = probe.code === 0 ? probe.stdout.trim() : '000';
    out.write(`>> http_code=${httpCode}\n`);
    if (/^5/.test(httpCode)) {
      err.write('ERROR: сайт отвечает 5xx после деплоя.\n');
      rollback = true;
    }
  }
  if (!rollback) {
    out.write(`>> deployed_commit=${(/^DEPLOYED_COMMIT=(.+)$/m.exec(swap.stdout) || [])[1] || 'unknown (BUILD_INFO missing)'}\n`);
    return 0;
  }
  if (!kept) {
    err.write(`ERROR: прежнего ${slug} не было (первая установка) — откатывать не к чему; проверьте ${wpPath}/wp-content/plugins/${slug}.\n`);
    return 1;
  }
  const failed = `.${slug}-failed-${ts}`;
  const back = remote(ROLLBACK, wpPath, slug, kept, failed);
  out.write(back.out);
  if (back.code !== 0) {
    err.write(`ERROR: автоматический откат НЕ удался (rc=${back.code}). Вручную на ${host}:\n`
      + `  cd '${wpPath}/wp-content/plugins' && mv '${slug}' '${failed}'; mv '${kept}' '${slug}'\n`);
    return 1;
  }
  err.write(`ERROR: деплой откачен к прежнему ${slug}; провалившаяся сборка оставлена как ${failed}.\n`);
  return 1;
}

module.exports = { run: main, readFields, SWAP, ROLLBACK };

'use strict';

const { stageTrackedTree, removeTestFiles, removeSourceOnlyFiles, DEFAULT_SOURCE_ONLY_GLOBS } = require('./lib/stage-tree');

/**
 * `stage-tree <источник> <назначение> [--delete] [--exclude=ШАБЛОН]... [--strip-tests] [--strip-source-only[=ШАБЛОН]...]`:
 * копирует отслеживаемые git файлы источника в назначение (stage), кроме исключённых (первая часть пути, имя или весь
 * путь совпадают с шаблоном оболочки); `--strip-tests` убирает тестовые файлы, `--strip-source-only` — исходные ресурсы
 * модулей. Выход: 0 — готово; 1 — git недоступен или после удаления что-то осталось; 2 — плохие аргументы.
 */
function run(argv, out, err) {
  const positional = [];
  const excludes = [];
  const sourceOnly = [];
  let deleteMode = false;
  let stripTests = false;
  let stripSource = false;
  for (const arg of argv) {
    if (arg === '--delete') {
      deleteMode = true;
    } else if (arg.startsWith('--exclude=')) {
      excludes.push(arg.slice(10));
    } else if (arg === '--strip-tests') {
      stripTests = true;
    } else if (arg === '--strip-source-only') {
      stripSource = true;
    } else if (arg.startsWith('--strip-source-only=')) {
      stripSource = true;
      sourceOnly.push(arg.slice(20));
    } else if (arg.startsWith('--')) {
      err.write(`stage-tree: unknown option ${arg}\n`);
      return 2;
    } else {
      positional.push(arg);
    }
  }
  if (positional.length !== 2) {
    err.write('Usage: stage-tree <source> <dest> [--delete] [--exclude=PATTERN]... [--strip-tests] [--strip-source-only[=GLOB]]\n');
    return 2;
  }
  try {
    const kept = stageTrackedTree(positional[0], positional[1], { deleteMode, excludes });
    if (stripTests) {
      removeTestFiles(positional[1]);
    }
    if (stripSource) {
      removeSourceOnlyFiles(positional[1], sourceOnly.length > 0 ? sourceOnly : DEFAULT_SOURCE_ONLY_GLOBS);
    }
    out.write(`stage-tree: staged ${kept.length} tracked files into ${positional[1]}\n`);
    return 0;
  } catch (e) {
    err.write(`${e.message}\n`);
    return 1;
  }
}

module.exports = { run };

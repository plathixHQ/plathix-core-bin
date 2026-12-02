'use strict';

const fs = require('node:fs');
const path = require('node:path');

/**
 * Команда проверки продукта (из `core-tests`): ищется в каталогах `PLX_GATES_PATH` (через `:`), затем в `vendor/bin` корня
 * продукта. Единственное место, где записан этот поиск. Возвращает путь (или `undefined`) и все места, где искали.
 */
function findGate(root, name) {
  const dirs = [...(process.env.PLX_GATES_PATH || '').split(':').filter(Boolean), path.join(root, 'vendor/bin')];
  const candidates = dirs.map((d) => path.join(d, name));
  return { command: candidates.find((f) => fs.existsSync(f)), candidates };
}

module.exports = { findGate };

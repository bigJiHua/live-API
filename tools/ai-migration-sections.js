// 018~025 合并迁移的段落读取：运维工具只执行自己那一段，不整包执行。
// 段落由合并文件中的 `-- @@section <name>` 标记切分，语句拆分口径与 migrationRunner 一致。
const fs = require('fs');
const path = require('path');

const FILE = '018_consolidated_20261212.sql';
const SECTION = /^--\s*@@section\s+([a-z0-9-]+)\s*$/i;

function migrationPath() {
  return path.join(__dirname, '../mysql/migrations', FILE);
}

function statementsOf(text) {
  return text.replace(/\r\n/g, '\n')
    .split(/;\s*(?:\n|$)/)
    .map(part => part.split('\n').filter(line => !line.trim().startsWith('--')).join('\n').trim())
    .filter(Boolean);
}

function readSection(name) {
  const lines = fs.readFileSync(migrationPath(), 'utf8').replace(/\r\n/g, '\n').split('\n');
  const picked = [];
  let active = false;
  for (const line of lines) {
    const mark = line.match(SECTION);
    if (mark) { active = mark[1].toLowerCase() === String(name).toLowerCase(); continue; }
    if (active) picked.push(line);
  }
  if (!picked.length) throw new Error(`Migration section not found: ${name}`);
  return statementsOf(picked.join('\n'));
}

module.exports = { FILE, migrationPath, statementsOf, readSection };

// A provider-selected ref proves ownership, not a uniquely requested target.
// Source-window truncation prevents uniqueness proof; display-only truncation
// may still be checked against the complete owner-bound raw candidate set.
const TARGET_GROUP = { todo: 'todos', fund: 'funds', fixedAsset: 'fixedAssets', card: 'cards', category: 'categories' };
// 分类没有专用数据集（仅 list_choices 候选），coverage 由候选总数自证。
const TARGET_DATASET = { todo: 'todo-events', fund: 'fund-holdings', fixedAsset: 'fixedAsset-saved', card: 'card-cards' };
// 2026-11-22 数据策略：候选行 name 是「银行·卡类型·尾号」，用户原话不会包含整串 → 卡片目标
// 按新识别口径（尾号 > 银行(+卡类型) > 别名）判定「用户确实指认了这张卡」。
const { toCardIdentityRows, matchByIdentity } = require('./cardIdentity');
function uniqueBusinessTarget(ref, kind, snapshots, message, isRejectedSelection) {
  const group = TARGET_GROUP[kind], datasetId = TARGET_DATASET[kind];
  if (!ref || !group || typeof message !== 'string') return false;
  const source = snapshots.find(snapshot => snapshot.refMap?.[ref]?.kind === kind);
  if (!source) return false;
  const id = source.refMap[ref].id, coverage = source.choiceCoverage?.[group];
  const sourceDatasets = (source.rawDatasets || []).filter(dataset => dataset.datasetId === datasetId);
  if (coverage?.total === null || sourceDatasets.some(dataset => dataset.truncated === true)) return false;
  const complete = coverage && Number.isSafeInteger(coverage.total)
    || sourceDatasets.some(dataset => dataset.truncated === false);
  if (!complete) return false;
  const rawCandidates = new Map();
  const add = row => {
    const targetId = row?.id || (kind === 'card' ? row?.cardId : kind === 'fund' ? row?.fundId : null);
    const name = row?.name || (kind === 'todo' ? row?.content : kind === 'fixedAsset' ? row?.info : '');
    if (!targetId || !name || kind === 'card' && /^virtual_/.test(row?.type || row?.cardType || '')) return;
    // 合并而不是覆盖：清单行带别名、数据集行不带，别名不能被后写入的数据集行冲掉。
    rawCandidates.set(targetId, { ...(rawCandidates.get(targetId) || {}), ...row, id: targetId, name });
  };
  // The selected read's full owner-bound candidates determine uniqueness.
  // Unrelated snapshots must not broaden or narrow this particular selection.
  for (const row of source.rawChoices?.[group] || []) add(row);
  for (const dataset of sourceDatasets) for (const row of dataset.rows || []) add(row);
  const selected = rawCandidates.get(id); if (!selected) return false;
  const sameName = [...rawCandidates.values()].filter(row => row.name === selected.name);
  if (sameName.length !== 1) return false;
  if (kind === 'card' && typeof isRejectedSelection === 'function' && isRejectedSelection(selected, [message], [...rawCandidates.values()])) return false;
  if (kind !== 'card' && message.split(/[，,。；;\n]/).some(clause => {
    const index = clause.indexOf(selected.name);
    return index >= 0 && /(?:不是|不要|不用|不选|别|禁止|不允许)[^，,。；;\n]{0,16}$/.test(clause.slice(0, index));
  })) return false;
  const approved = (source.snapshot?.choices?.[group] || []).find(row => row.ref === ref)
    || (source.snapshot?.datasets || []).filter(dataset => dataset.datasetId === datasetId)
      .flatMap(dataset => dataset.rows || []).find(row => row.ref === ref || row[`${kind}Ref`] === ref);
  const approvedName = approved?.name || (kind === 'todo' ? approved?.content : '');
  if (!approvedName) return false;
  // 用户是否用新识别口径指认了它（尾号 / 银行+卡类型 / 别名）。
  const identityRows = toCardIdentityRows([...rawCandidates.values()].map(row => ({
    id: row.id, name: row.name, bankName: row.bankName, cardType: row.cardType || row.type,
    tail: row.tail, alias: row.alias,
  })));
  const identifiedByIdentity = kind === 'card' && matchByIdentity(message, identityRows)?.id === id;
  // A sole loaded row is not a substitute for a different explicitly quoted target.
  if (!identifiedByIdentity && !message.includes(approvedName) && /「[^」]+」|“[^”]+”|"[^"\n]+"/.test(message)) return false;
  return rawCandidates.size === 1 || identifiedByIdentity || message.includes(approvedName);
}
module.exports = { uniqueBusinessTarget };

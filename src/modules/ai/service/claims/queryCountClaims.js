// Count claims must match their meaning; an equal monetary value is not evidence.
const { namedRowCountEvidence, validTypedRowCountClaims, validFundRecordCountClaims } = require('./queryRowCountClaims');
function validCountClaims(sentence, datasets = [], derivedValues = []) {
  if (!validTypedRowCountClaims(sentence, datasets) || !validFundRecordCountClaims(sentence, datasets)) return false;
  const finance = datasets.filter(dataset => dataset.domain === 'finance');
  const derived = derivedValues instanceof Set ? derivedValues : new Set(derivedValues);
  if (!finance.length) return true;
  const pattern = /((?:\d{1,3}(?:,\d{3})+|\d+)(?:\.\d+)?)\s*(笔|条|行|组)/g;
  for (const token of sentence.matchAll(pattern)) {
    const value = Number(token[1].replace(/,/g, ''));
    if (!Number.isSafeInteger(value)) return false;
    const before = sentence.slice(0, token.index);
    if (/[-−负]\s*$/.test(before)) return false;
    const prefix = before.split(/[，,。；;！？\n]/).at(-1).trim();
    const after = sentence.slice(token.index + token[0].length);
    const returnedMatch = /(?:返回|展示|显示|列出|截取|这|本轮|本次|已取到|已拿到|已加载)(?:了|的)?\s*(支出|收入)?\s*(?:前|最近)?\s*(?:共|共有|总共)?\s*$/.exec(prefix);
    // 2026-11-16（域7 复现）：「本次匹配 7 行、返回 7 行」「分两页返回 50 + 13 行」都是**读取口径**
    // （本轮匹配/返回了多少行），证据来自任何数据集的匹配/返回行数。此前判定要求读取词紧贴数量，
    // 「本次匹配 7 行」这类自然写法识别不到，于是卡片清单的匹配行数永远证明不了。
    // 口径：前缀里最后一个读取词属于读取类时按读取口径判定；「匹配总数/共/一共」仍按总数口径。
    const readingWords = [...prefix.matchAll(/返回|展示|显示|列出|截取|已取到|已拿到|已加载|本次|本轮|这/g)];
    const totalWords = [...prefix.matchAll(/匹配总数|总数|共|一共|总共|合计/g)];
    const readingContext = readingWords.length
      && (!totalWords.length || totalWords[totalWords.length - 1].index < readingWords[readingWords.length - 1].index);
    const returned = Boolean(returnedMatch) || Boolean(readingContext);
    const direction = returnedMatch?.[1]
      || returned && /(支出|收入)\s*(?:已|本次|本轮)?\s*(?:返回|展示|显示|列出|截取)/.exec(prefix)?.[1]
      || /(支出|收入)(?:流水|记录|明细)?\s*(?:笔数)?\s*(?:共|共有|一共|共计|有|为|是)?\s*$/.exec(prefix)?.[1]
      || /^\s*(支出|收入)/.exec(after)?.[1]
      // 2026-11-16（域7 复现）：表格形态「| 收入 | 9500.00 元（2 笔）|」里方向词与数量之间
      // 隔着金额，原方向推断抓不到「收入」→ 「2 笔」被当成来源条数而判错。兜底取小句里最后一个方向词。
      || (() => { const found = [...prefix.matchAll(/(支出|收入)/g)]; return found.length ? found[found.length - 1][1] : undefined; })();
    // Range endpoints identify a whole query, not the final monthly row. A
    // later explicit "10月共..." still binds its own row count.
    const rangePattern = /\b(20\d{2}-\d{2}-\d{2})\s*(?:至|到|～|~|—|–)\s*(20\d{2}-\d{2}-\d{2})\b/g;
    const ranges = [...before.matchAll(rangePattern)];
    const countBefore = ranges.length ? before.replace(rangePattern, ' ')
      .replace(/(?:\d{1,2}\s*月\s*)?仅统计(?:到|至)\s*\d{1,2}\s*日/g, ' ') : before;
    const month = [...countBefore.matchAll(/(?:(20\d{2})\s*年\s*)?(\d{1,2})\s*月|((?:20\d{2})-\d{2})-\d{2}/g)].at(-1);
    // 2026-11-16（域7 复现）：数量断言的证据集此前限定在 finance 域，
    // 于是卡片清单的「匹配 7 行」「匹配 1 行」「共有 3 笔」永远证明不了。
    // 现在证据集是本轮全部数据集，期望值仍按语境取：读取口径取返回行数，
    // 「匹配/共 N 笔」取匹配数或来源条数。
    const candidates = datasets.filter(dataset => {
      if (ranges.length && !ranges.every(range => dataset.queryMeta?.effectiveScope.startDate === range[1]
        && dataset.queryMeta?.effectiveScope.endDate === range[2])) return false;
      if (!month || !dataset.queryMeta) return true;
      const start = dataset.queryMeta.effectiveScope.startDate.slice(0, 7), end = dataset.queryMeta.effectiveScope.endDate.slice(0, 7);
      const target = month[3] || `${month[1] || start.slice(0, 4)}-${month[2].padStart(2, '0')}`;
      return start <= target && target <= end;
    });
    const financeCandidates = candidates.filter(dataset => dataset.domain === 'finance');
    const rowEvidence = returned ? null : namedRowCountEvidence(countBefore, after, candidates, value, token[2], null, month);
    if (rowEvidence === true) continue;
    if (rowEvidence === false) return false;
    const sourceWords = /^(?:\s*的)?\s*(?:流水|交易|收支|记录|明细)/.test(after);
    const supported = candidates.some(dataset => {
      const meta = dataset.queryMeta, summary = dataset.summary || {};
      let expected;
      if (returned) {
        if (!meta || (token[2] === '笔' || token[2] === '条' && sourceWords) && dataset.datasetId !== 'finance-transactions'
          || token[2] === '组' && dataset.datasetId !== 'finance-categories') return false;
        if (direction) {
          const wanted = direction === '支出' ? 'expense' : 'income';
          const code = direction === '支出' ? 0 : 1;
          if (meta.filters.direction !== wanted && !(dataset.rows.length > 0 && dataset.rows.every(row => row.direction === code))) return false;
        }
        expected = meta.returnedRowCount;
      } else if (direction && ['笔', '条'].includes(token[2])) {
        expected = summary[direction === '支出' ? 'expenseCount' : 'incomeCount'];
      } else if (token[2] === '笔' || token[2] === '条' && (sourceWords || dataset.datasetId === 'finance-transactions')) {
        expected = meta ? meta.sourceRecordCount : summary.count;
        if (month && dataset.datasetId === 'finance-monthly') {
          const target = month[3] || `${month[1] || meta?.effectiveScope.startDate.slice(0, 4) || ''}-${month[2].padStart(2, '0')}`;
          const rows = dataset.rows.filter(row => row.month === target);
          if (rows.length === 1) expected = rows[0].count;
        }
      } else {
        if (token[2] === '组' && dataset.datasetId !== 'finance-categories') return false;
        expected = meta ? meta.matchedRowCount : !dataset.truncated ? dataset.rows.length : null;
      }
      // 2026-11-16（域7 复现）：方向不明时（「拿 3 笔和 61 笔对比」）只要数值与回执里的
      // 收入/支出笔数字段精确一致，就算有据；仍不匹配才算失败。
      // 读取口径（「已返回 N 笔」）不走这条兜底：返回数只能来自 returnedRowCount，
      // 不能用来源数或汇总笔数字段顶替（仓库既有契约：来源数不能为虚高的返回数背书）。
      if (expected != null && Number(expected) === value) return true;
      if (direction || returned) return false;
      return [summary.expenseCount, summary.incomeCount, summary.count]
        .some(item => item != null && Number(item) === value);
    });
    if (supported) continue;
    // 2026-11-15（域7 复现）：卡维度等非 finance 域同样有真实记录数。finance 域读不到东西时
    // （筛选无结果的空结果集），「这张卡共 3 笔」此前永远证明不了 → 整轮耗尽。
    // 这里只认本轮确实读到行的数据集：优先该行自身的 count 字段，其次来源条数。
    const others = datasets.filter(dataset => dataset.domain !== 'finance'
      && Number(dataset.queryMeta?.returnedRowCount ?? (dataset.rows || []).length) > 0);
    const otherSupported = others.some(dataset => {
      // 只认行内发布出来的数量字段（count/unpricedCount/missingSnapshots）：
      // 「本轮返回行数」不能证明「你一共几张卡」这类实体总数断言。
      return (dataset.rows || []).some(row => ['count', 'unpricedCount', 'missingSnapshots']
        .some(key => row[key] != null && Number(row[key]) === value));
    });
    if (!otherSupported) {
      // 2026-11-16（域7 复现）：本轮 calculate 求出的差额（如 61−3=58 笔）也是本轮真实结论，
      // 数量断言应当接受它作为证据，而不是要求它出现在数据集行里。
      if ([...derived].some(item => Number(item) === value)) continue;
      return false;
    }
  }
  return true;
}

module.exports = { validCountClaims };

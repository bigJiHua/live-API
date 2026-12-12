// V4 确定性提取层（2026-11-25）：金额 / 日期 / 分类的服务器权威口径。
// 目标：原话有明确线索时 100% 命中；没有线索或存在多义时返回 null（交给卡片问），不猜。
const { extractTransactionAmounts, analyzeTransactionAmounts, extractTransactionDate, extractSharedDate, hasDateExpression, matchUniqueCategory,
  CATEGORY_SYNONYMS } = require('../../src/modules/ai/v4/extract');

const TODAY = '2026-11-25'; // 周三
const amounts = (message, options = {}) => extractTransactionAmounts(message, options).map(item => item.amount);

test('金额：阿拉伯/中文数字、块毛角、省略单位与合计剔除', () => {
  expect(amounts('买菜花了三十八元')).toEqual(['38']);
  expect(amounts('花了一百二')).toEqual(['120']);
  expect(amounts('三块八')).toEqual(['3.8']);
  expect(amounts('三块八毛五')).toEqual(['3.85']);
  // 元/块 后接角分：中文与阿拉伯混用不能拆成两笔（「三元5角」曾解析成 35）
  expect(amounts('3元五角八分')).toEqual(['3.58']);
  expect(amounts('3元5角8分')).toEqual(['3.58']);
  expect(amounts('三元五角八分')).toEqual(['3.58']);
  expect(amounts('三元5角')).toEqual(['3.5']);
  expect(amounts('五元2毛')).toEqual(['5.2']);
  expect(amounts('三元半')).toEqual(['3.5']);
  expect(amounts('3元八分')).toEqual(['3.08']);
  expect(amounts('3元15分')).toEqual(['3.15']);
  expect(amounts('3块85')).toEqual(['3.85']);
  expect(amounts('花了三十八点五')).toEqual(['38.5']);
  expect(amounts('下午三点八分开会')).toEqual([]);
  expect(amounts('十块')).toEqual(['10']);
  expect(amounts('交房租 3500，买菜 3.8')).toEqual(['3500', '3.8']);
  // 合计不是另一笔
  expect(amounts('买菜3.8，喝茶38，小鸡2.5，一共44.3')).toEqual(['3.8', '38', '2.5']);
});

test('金额：日期/时间/卡尾号/量词里的数字不算金额', () => {
  expect(amounts('11月22号买菜花了3.8，用工商银行信用卡6036付的', { tails: ['6036'] })).toEqual(['3.8']);
  expect(amounts('2026-11-22 10:30 买菜花了 38.62 元')).toEqual(['38.62']);
  expect(amounts('买了38个鸡蛋，花了20元')).toEqual(['20']);
  expect(amounts('余额还有1000，今天花了38')).toEqual(['38']);
  expect(amounts('3点8分买菜花了38')).toEqual(['38']);
  expect(amounts('帮我记一下三十八')).toEqual(['38']);
  expect(amounts('不是38，是28')).toEqual(['28']);
  expect(amounts('原价100优惠20实付80')).toEqual(['80']);
  expect(amounts('优惠后80')).toEqual(['80']);
  expect(amounts('满100减20')).toEqual([]);
  expect(amounts('满100送20')).toEqual([]);
  expect(amounts('节省20元')).toEqual([]);
  expect(amounts('买2送1花了38')).toEqual(['38']);
  expect(amounts('第2笔花了38')).toEqual(['38']);
  expect(amounts('住3晚花了380')).toEqual(['380']);
  expect(amounts('帮我记一下 4 号那笔钱')).toEqual([]);
  expect(amounts('尾号6036那笔花了38')).toEqual(['38']);
});

test('金额：真实明细不能因数值碰巧构成合计而消失，重复同额也保留', () => {
  expect(amounts('买菜20，打车30，买衣服50')).toEqual(['20', '30', '50']);
  expect(amounts('买菜20，打车20，买衣服40')).toEqual(['20', '20', '40']);
  expect(amounts('买菜20，打车30，买衣服一共50')).toEqual(['20', '30', '50']);
  expect(amounts('一共花了50')).toEqual(['50']);
});

test('金额：仅明确汇总位置的合计不算交易，汇总在前/在后/同句及单笔汇总一致', () => {
  expect(amounts('买菜20，打车30，合计50')).toEqual(['20', '30']);
  expect(amounts('一共50，买菜20，打车30')).toEqual(['20', '30']);
  expect(amounts('买菜20元打车30元合计50元')).toEqual(['20', '30']);
  expect(amounts('买菜20，打车20，合计40')).toEqual(['20', '20']);
  expect(amounts('买菜20，合计20')).toEqual(['20']);
  const inconsistent = analyzeTransactionAmounts('买菜20，打车30，一共60');
  expect(inconsistent.amounts.map(item => item.amount)).toEqual(['20', '30']);
  expect(inconsistent.summaryConflicts).toEqual([{ statedAmount: '60', calculatedAmount: '50' }]);
});

test('金额：明确实付金额与卡尾号同值仍保留，非金额账户上下文仍排除', () => {
  const options = { tails: ['6036', '1000'] };
  expect(amounts('买冰箱6036元，买菜38元', options)).toEqual(['6036', '38']);
  expect(amounts('买冰箱花了6036，买菜38元', options)).toEqual(['6036', '38']);
  expect(amounts('买冰箱6036元，用信用卡6036付的', options)).toEqual(['6036']);
  expect(amounts('买菜38元，用6036付的', options)).toEqual(['38']);
  expect(amounts('信用卡尾号是6036，买菜38元', options)).toEqual(['38']);
});

test('金额：千分位保持一笔及原话日期定位，万/千/中文金额解析保持', () => {
  expect(amounts('买电脑花了1,200元')).toEqual(['1200']);
  expect(amounts('买电脑花了1,200.50元，打车20元')).toEqual(['1200.5', '20']);
  expect(amounts('买房花了1,234,567.89元')).toEqual(['1234567.89']);
  expect(amounts('买菜20元,打车30元')).toEqual(['20', '30']);
  const items = extractTransactionAmounts('11月22号买电脑1,200元，11月23号打车20元');
  expect(items.map(item => extractTransactionDate(item.clause, { today: TODAY })))
    .toEqual(['2026-11-22', '2026-11-23']);
  expect(amounts('买电脑2万元，买家具3千元')).toEqual(['20000', '3000']);
  expect(amounts('买电脑花了两万')).toEqual(['20000']);
  expect(analyzeTransactionAmounts('买电脑1,20元').ambiguousNumericGrouping).toBe(true);
  expect(amounts('买电脑1,00元')).toEqual([]);
  expect(amounts('买菜38，2个鸡蛋花了20元')).toEqual(['38', '20']);
  expect(analyzeTransactionAmounts('买电脑1,200元').ambiguousNumericGrouping).toBe(false);
});

test('日期：明确日期 100% 命中，未来/缺月份不猜', () => {
  const date = value => extractTransactionDate(value, { today: TODAY });
  expect(date('今天买菜38')).toBe('2026-11-25');
  expect(date('昨天买菜38')).toBe('2026-11-24');
  expect(date('前天买菜38')).toBe('2026-11-23');
  expect(date('3天前买菜38')).toBe('2026-11-22');
  expect(date('上周五买菜38')).toBe('2026-11-20');
  expect(date('上星期五买菜38')).toBe('2026-11-20');
  expect(date('上上周五买菜38')).toBe('2026-11-13');
  expect(date('周五买菜38')).toBe('2026-11-20');
  expect(date('周一买菜38')).toBe('2026-11-23');
  expect(date('11月22号买菜38')).toBe('2026-11-22');
  expect(date('2026年11月22号买菜38')).toBe('2026-11-22');
  expect(date('上个月3号买菜38')).toBe('2026-10-03');
  expect(date('去年12月5号买菜38')).toBe('2025-12-05');
  expect(date('2026-11-22买菜38')).toBe('2026-11-22');
  // 不确定/未来：留空让卡片问
  expect(date('4号买菜38')).toBeNull();
  expect(date('本周五买菜38')).toBeNull();
  expect(date('明天买菜38')).toBeNull();
  expect(date('12月5号买菜38')).toBeNull();
  // 否定语境只认肯定日期；提到过日期但不可用时不拿整句 sharedDate 乱补
  expect(date('不是昨天，是前天买菜38')).toBe('2026-11-23');
  expect(hasDateExpression('明天打车20')).toBe(true);
  expect(hasDateExpression('2026-11-22打车20')).toBe(true);
  expect(hasDateExpression('打车20')).toBe(false);
  expect(extractSharedDate('昨天买菜38，今天打车20', { today: TODAY })).toBeNull();
  expect(extractSharedDate('买了两笔，都是昨天', { today: TODAY })).toBe('2026-11-24');
  // 多笔各自日期：按金额所在小句取，不串用
  const items = extractTransactionAmounts('11月22号买菜38，11月23号打车20');
  expect(items.map(item => extractTransactionDate(item.clause, { today: TODAY })))
    .toEqual(['2026-11-22', '2026-11-23']);
});

test('分类：hint 优先；hint 缺失时按本笔唯一分类名/备注；多义与方向不符不填', () => {
  const categories = [
    { ref: 'food', name: '餐饮', type: 'expense', remark: '外卖' },
    { ref: 'shop', name: '购物', type: 'expense', remark: '' },
    { ref: 'shop-card', name: '购物卡', type: 'expense', remark: '' },
    { ref: 'dup-1', name: '转账', type: 'expense', remark: '' },
    { ref: 'dup-2', name: '转账', type: 'expense', remark: '' },
    { ref: 'salary', name: '工资', type: 'income', remark: '' },
  ];
  const match = (hint, text, directionType = 'expense') =>
    matchUniqueCategory({ hint, text, categories, directionType })?.ref || null;
  expect(match('餐饮', '买菜')).toBe('food');
  expect(match(null, '昨天购物花了38')).toBe('shop');
  // 更长的分类名优先：「购物卡」不会被「购物」抢走
  expect(match(null, '购物卡充值38')).toBe('shop-card');
  expect(match(null, '点了外卖38')).toBe('food');
  // 否定语境不填
  expect(match(null, '不是购物，是餐饮38')).toBe('food');
  expect(match(null, '买了个手机')).toBeNull();
  // 同名分类：ID 不唯一 → 不猜
  expect(match('转账', '转账38')).toBeNull();
  // 方向不符：收入分类不能填进支出
  expect(match('工资', '工资到账38')).toBeNull();
});

// ---------------------------------------------------------------------------
// 2026-12-12 识别准确度（PLAN_AI_V4_IDENTITY_ACCURACY_20261212）。
// ---------------------------------------------------------------------------
describe('分类线索按笔分段（2026-12-12 实机：不打标点的三笔全被预填成买菜）', () => {
  const categories = [
    { ref: 'grocery', name: '买菜', type: 'expense', remark: '' },
    { ref: 'food', name: '餐饮', type: 'expense', remark: '早中晚餐' },
    { ref: 'fun', name: '娱乐', type: 'expense', remark: '游戏/电影/旅游' }];
  const match = (hint, text) => matchUniqueCategory({ hint, text, categories, directionType: 'expense' })?.ref || null;
  const message = '今天买菜花了 3.8 吃午饭花了6块 买了杯豆浆 5块钱；用的工商银行信用卡付的';

  test('同一小句里每笔只看「上一笔金额之后到本笔金额为止」的那一段', () => {
    const items = extractTransactionAmounts(message);
    // 三笔同属一个小句（用户没打标点），旧口径按小句取线索 → 全部拿到「买菜」
    expect(new Set(items.map(item => item.clause)).size).toBe(1);
    expect(items.map(item => item.segment)).toEqual(['今天买菜花了 3.8', ' 吃午饭花了6块', ' 买了杯豆浆 5块']);
    // 线上模型实际给出的 hint：买菜 / 午饭 / 豆浆
    expect(items.map((item, index) => match(['买菜', '午饭', '豆浆'][index], item.segment))).toEqual(['grocery', 'food', 'food']);
    // 模型没给 hint 时同样只看自己那一段
    expect(items.map(item => match(null, item.segment))).toEqual(['grocery', 'food', 'food']);
  });

  test('小句里只有一笔时整句都算（名词可能写在金额后面）；有标点时各小句本来就分开', () => {
    expect(extractTransactionAmounts('花了38看了场电影')[0].segment).toBe('花了38看了场电影');
    expect(match(null, '花了38看了场电影')).toBe('fun');
    expect(extractTransactionAmounts('买菜3.8，看电影38').map(item => item.segment)).toEqual(['买菜3.8', '看电影38']);
  });
});

describe('分类：备注关键词 / 泛称兜底桶 / 同义词兜底（2026-12-12）', () => {
  test('备注按分隔符拆成关键词逐个比对（「交房租」对不上整串「房租/房贷/物业」）', () => {
    const categories = [
      { ref: 'fun', name: '娱乐', type: 'expense', remark: '游戏/电影/旅游' },
      { ref: 'home', name: '住房', type: 'expense', remark: '房租/房贷/物业' },
      { ref: 'tel', name: '通讯', type: 'expense', remark: '话费、网费' }];
    const match = (hint, text) => matchUniqueCategory({ hint, text, categories, directionType: 'expense' })?.ref || null;
    expect(match(null, '看电影花了60')).toBe('fun');
    expect(match(null, '交房租2000')).toBe('home');
    expect(match(null, '交话费100')).toBe('tel');
    expect(match('物业费', '花了300')).toBe('home');
    // 否定语境照旧不填；一段里命中两个分类的关键词就不猜
    expect(match(null, '不是电影，是交房租500')).toBe('home');
    expect(match(null, '看电影时交了房租500')).toBeNull();
  });

  test('泛称落在多个分类名里：只认「其他X」兜底桶，不按名字长短乱选', () => {
    const categories = [
      { ref: 'other-in', name: '其他收入', type: 'income', remark: '' },
      { ref: 'fund-in', name: '立减金收入', type: 'income', remark: '' },
      { ref: 'cashback', name: '信用卡返现', type: 'income', remark: '' },
      { ref: 'review-cashback', name: '好评返现', type: 'income', remark: '' },
      { ref: 'other-out', name: '其他支出', type: 'expense', remark: '' },
      { ref: 'fund-out', name: '立减金支出', type: 'expense', remark: '' },
      { ref: 'life-out', name: '生活类支出', type: 'expense', remark: '' }];
    const match = (hint, directionType) => matchUniqueCategory({ hint, text: '500', categories, directionType })?.ref || null;
    expect(match('收入', null)).toBe('other-in');
    expect(match('支出', null)).toBe('other-out');
    // 「返现」没有兜底桶（好评返现 / 信用卡返现是两回事）→ 留给用户选；旧口径按名字长短选了「信用卡返现」
    expect(match('返现', 'income')).toBeNull();
    // 「其他」在两个方向各有一个 → 方向未知时不选
    expect(match('其他', null)).toBeNull();
    expect(match('其他', 'expense')).toBe('other-out');
  });

  test('同义词兜底：分类名与备注都对不上时，按口头说法归到同名分类', () => {
    const categories = [
      { ref: 'food', name: '餐饮', type: 'expense', remark: '早中晚餐' },
      { ref: 'coffee', name: '咖啡', type: 'expense', remark: '' },
      { ref: 'transport', name: '交通', type: 'expense', remark: '出行费用' },
      { ref: 'salary', name: '工资', type: 'income', remark: '' }];
    const match = (hint, text, directionType = 'expense') => matchUniqueCategory({ hint, text, categories, directionType })?.ref || null;
    expect(match('午饭', '花了38')).toBe('food');
    expect(match(null, '打车花了38')).toBe('transport');
    expect(match(null, '喝茶花了 38')).toBe('food');
    expect(match(null, '发工资了8000', 'income')).toBe('salary');
    // 一段里命中两个分类 / 方向不符 / 分类名与标准名不一致 → 都不填
    expect(match(null, '打车去吃火锅花了80')).toBeNull();
    expect(match(null, '发工资了8000', 'expense')).toBeNull();
    expect(matchUniqueCategory({ text: '午饭38', directionType: 'expense', categories: [{ ref: 'eat', name: '吃', type: 'expense', remark: '' }] })).toBeNull();
    // 分类名优先于同义词
    expect(match('咖啡', '买了杯咖啡30')).toBe('coffee');
    // 同义词表里不许出现单字关键词（单字太容易误伤）
    for (const words of Object.values(CATEGORY_SYNONYMS)) expect(words.every(word => word.length >= 2)).toBe(true);
  });
});

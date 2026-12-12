// Business inputs without a currency field cannot silently reinterpret foreign
// money as CNY. Normalize full-width spellings before checking explicit markers.
const FOREIGN_MONEY = /[$€£]|\b(?:HKD|USD|EUR|JPY|GBP|CAD|AUD|NZD|CHF|SGD|TWD|KRW|THB|INR|RUB)(?:\b|(?=\d))|港币|港元|美元|欧元|日元|英镑|加元|澳元|新西兰元|瑞士法郎|新加坡元|台币|韩元|泰铢|卢比|卢布/i;
function hasUnsupportedBusinessCurrency(message) {
  return typeof message === 'string' && FOREIGN_MONEY.test(message.normalize('NFKC'));
}
module.exports = { hasUnsupportedBusinessCurrency };

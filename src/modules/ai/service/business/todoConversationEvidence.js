const { TODO_REMINDER_SCHEDULE } = require('../../../../common/services/aiBusinessActions');

const DAY = 86400000;
const RELATIVE_DAYS = Object.freeze({ 大前天: -3, 前天: -2, 昨天: -1, 昨日: -1, 昨儿: -1,
  今天: 0, 今日: 0, 今儿: 0, 今早: 0, 今晚: 0, 明天: 1, 明日: 1, 明儿: 1, 明早: 1, 明晚: 1, 后天: 2, 大后天: 3 });
const WEEKDAYS = '一二三四五六日天';
const EVENT_TYPES = Object.freeze({ schedule: /待办|日程|行程|安排|提醒|叫我|喊我|别忘/u,
  birthday: /生日|生辰/u, anniversary: /纪念日/u, countdown: /倒计时|倒数日/u });
const TODO_WRITES = new Set(['todo.create', 'todo.update']);
const DATE_SOURCE = /(?<!\d)(20\d\d)(?:[-/.](\d{1,2})[-/.](\d{1,2})(?!\d)|年\s*(\d{1,2})月\s*(\d{1,2})[日号])|大前天|大后天|前天|昨[天日儿]|今[天日儿早晚]|明[天日儿早晚]|后天|([本这下])个?(?:周|星期|礼拜)([一二三四五六日天])/gu;
const CHINESE_NUMBERS = '零〇一二两三四五六七八九十';
const CLOCK = `(?<period>凌晨|早上|早晨|上午|中午|下午|傍晚|晚上)?\\s*(?<hour>\\d{1,2}|[${CHINESE_NUMBERS}]{1,3})(?:[:：](?<minutes>\\d{1,2})(?!\\d)|(?:点钟?|时)(?:(?<half>半)|(?<quarter>[一二两三])刻|(?<minuteWords>\\d{1,2}|[${CHINESE_NUMBERS}]{1,3})分)?)`;
const CLOCK_BEFORE = new RegExp(`(?<![\\d${CHINESE_NUMBERS}])${CLOCK}\\s*$`, 'u');
const CLOCK_AFTER = new RegExp(`^\\s*${CLOCK}`, 'u');
const QUOTED = /「[^」]*」|『[^』]*』|“[^”]*”|"[^"\r\n]*"|`[^`]*`/gu;
const CORRECTION = /^(?:改(?:到|成|为)?|调(?:到|成|为)?|定在)\s*/u;

function utcDay(value) {
  const timestamp = Date.parse(`${value}T00:00:00Z`);
  return Number.isFinite(timestamp) && new Date(timestamp).toISOString().slice(0, 10) === value ? timestamp : NaN;
}

function dateMentions(text, sourceDate) {
  const base = utcDay(sourceDate);
  return [...text.matchAll(DATE_SOURCE)].flatMap(match => {
    const token = match[0], index = match.index;
    if (/(?:不是|不要|别选|排除)\s*$/u.test(text.slice(Math.max(0, index - 8), index))) return [];
    let timestamp;
    if (match[1]) timestamp = utcDay([match[1], (match[2] || match[4]).padStart(2, '0'), (match[3] || match[5]).padStart(2, '0')].join('-'));
    else if (match[6]) timestamp = base + (WEEKDAYS.indexOf(match[7]) % 7 - (new Date(base).getUTCDay() + 6) % 7 + (match[6] === '下' ? 7 : 0)) * DAY;
    else timestamp = base + RELATIVE_DAYS[token] * DAY;
    return Number.isFinite(timestamp) ? [{ index, end: index + token.length, date: new Date(timestamp).toISOString().slice(0, 10) }] : [];
  });
}

function todoDateEvidence(source) {
  const text = source.text.normalize('NFKC'), quote = source.quote.normalize('NFKC');
  const start = text.indexOf(quote), end = start + quote.length;
  if (start < 0) return null;
  const mentions = dateMentions(text.replace(QUOTED, segment => ' '.repeat(segment.length)), source.sourceDate);
  const anchored = mentions.filter(mention => mention.index >= start && mention.end <= end);
  const alternatives = mentions.some((mention, index) => {
    const next = mentions[index + 1];
    return next && mention.date !== next.date && (anchored.includes(mention) || anchored.includes(next)) &&
      /^\s*(?:[，,]?\s*(?:或者?|还是)|[、/])\s*$/u.test(text.slice(mention.end, next.index));
  });
  const dates = [...new Set(anchored.map(mention => mention.date))];
  return !alternatives && dates.length === 1 ? dates[0] : null;
}

function matchesTodoEventType(value, quote) {
  return quote.includes(value) || EVENT_TYPES[value]?.test(quote) === true;
}

function clockNumber(value) {
  if (/^\d+$/u.test(value)) return Number(value);
  const digits = { 零: 0, 〇: 0, 一: 1, 二: 2, 两: 2, 三: 3, 四: 4, 五: 5, 六: 6, 七: 7, 八: 8, 九: 9 };
  if (Object.hasOwn(digits, value)) return digits[value];
  const parts = value.split('十');
  return parts.length === 2 ? (parts[0] ? digits[parts[0]] : 1) * 10 + (parts[1] ? digits[parts[1]] : 0) : NaN;
}

function matchesReminderClock(parts) {
  let hour = clockNumber(parts.hour);
  const minutes = parts.half ? 30 : parts.quarter ? 15 * clockNumber(parts.quarter) : clockNumber(parts.minutes || parts.minuteWords || '0');
  if (['中午', '下午', '傍晚', '晚上'].includes(parts.period) && hour >= 1 && hour < 12) hour += 12;
  if (parts.period === '凌晨' && hour === 12) hour = 0;
  return `${String(hour).padStart(2, '0')}:${String(minutes).padStart(2, '0')}` === TODO_REMINDER_SCHEDULE.time;
}

function readClockAfter(text) {
  let tail = text.trimStart().replace(CORRECTION, '').replace(/^在\s*/u, '');
  const leadingDate = tail.matchAll(DATE_SOURCE).next().value;
  if (leadingDate?.index === 0) tail = tail.slice(leadingDate[0].length);
  return CLOCK_AFTER.exec(tail);
}

function reminderClockNotice(message, { existingReminder = false } = {}) {
  const text = String(message || '').normalize('NFKC').replace(QUOTED, segment => ' '.repeat(segment.length));
  const clocks = text.split(/[。；;！？\n]/u).flatMap(sentence => {
    const reminders = [...sentence.matchAll(/提醒(?:时间|时点|我|一下)?|叫我|喊我/gu)];
    const attached = reminders.flatMap(cue => {
      const before = sentence.slice(0, cue.index);
      if (/(?:别|不要|不用)\s*$/u.test(before)) return [];
      const prepended = CLOCK_BEFORE.exec(before);
      if (prepended) return [{ clock: prepended }];
      const after = sentence.slice(cue.index + cue[0].length);
      const clock = readClockAfter(after);
      return clock ? [{ clock, ambiguous: !/(?:时间|时点)$/u.test(cue[0]) && !CORRECTION.test(after.trimStart()) }] : [];
    });
    if (reminders.length === 0 && existingReminder) {
      const correction = sentence.replace(/^\s*(?:哦|啊|不|算了|那|再|[，,\s])*/u, '');
      const clock = CORRECTION.test(correction) && readClockAfter(correction);
      if (clock) attached.push({ clock });
    }
    return attached;
  });
  const incompatible = clocks.filter(({ clock }) => !matchesReminderClock(clock.groups));
  if (!incompatible.length) return null;
  const limit = `待办目前只能在北京时间 ${TODO_REMINDER_SCHEDULE.time} 提醒。`;
  return incompatible.every(item => item.ambiguous)
    ? `这条待办草稿没有改动。${limit}你说的时间是事项时间，还是想收到提醒的时间？`
    : `这条待办草稿没有改动。${limit}要用早上九点吗？`;
}

module.exports = { TODO_WRITES, todoDateEvidence, matchesTodoEventType, reminderClockNotice };

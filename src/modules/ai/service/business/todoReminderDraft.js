const TITLE = '「(?<content>[^「」\\r\\n]{1,255})」';
const DATE = '(?<date>\\d{4}-\\d{2}-\\d{2}|\\d{4}年\\d{1,2}月\\d{1,2}日)';
const SEPARATOR = '[，,；;。]\\s*';
const OPTIONS = '(?:[，,]\\s*(?:普通|一般)优先级)?(?:[，,]\\s*不重复)?(?:[，,]\\s*不给任何人发消息)?[。！!]?$';
const DEFAULT_REQUEST = new RegExp(
  `^(?:请)?(?:新建|创建|新增|添加)(?:一条)?待办[:：]\\s*(?:日期为)?${DATE}${SEPARATOR}(?:内容|标题)\\s*[:：]?\\s*${TITLE}${SEPARATOR}当天(?:在应用内)?提醒(?:[，,]\\s*使用系统默认提醒时间)?${OPTIONS}`);
const TIMED_REQUEST = new RegExp(
  `^(?:(?:请)?(?:准备|生成)一条(?<qualifier>[\\p{L}\\p{N}]{0,16})提醒的草稿[:：]\\s*)?${DATE}\\s*(?<period>上午|早上|下午|晚上)?(?<hour>\\d{1,2})(?:[:：](?<minutes>\\d{2})|点(?:(?<half>半)|(?<minutePart>\\d{1,2})分)?)\\s*提醒我\\s*${TITLE}${OPTIONS}`, 'u');

function reminderDate(text) {
  const parts = text.match(/\d+/g).map(part => part.padStart(2, '0'));
  const value = parts.join('-');
  const date = new Date(`${value}T00:00:00Z`);
  return Number.isFinite(date.getTime()) && date.toISOString().slice(0, 10) === value ? value : null;
}

function requestedTime({ hour, period, minutes, half, minutePart }) {
  const hourValue = Number(hour);
  const localHour = ['下午', '晚上'].includes(period) && hourValue < 12 ? hourValue + 12 : hourValue;
  return `${String(localHour).padStart(2, '0')}:${String(half ? 30 : Number(minutes ?? minutePart ?? 0)).padStart(2, '0')}`;
}

function planTodoReminderDraft(message) {
  if (typeof message !== 'string') return null;
  const groups = (DEFAULT_REQUEST.exec(message.trim()) || TIMED_REQUEST.exec(message.trim()))?.groups;
  if (!groups || /不要|不必|别|取消|示例/.test(groups.qualifier || '')) return null;
  const happenDate = reminderDate(groups.date), content = groups.content.trim();
  if (!happenDate || !content) return null;
  const { time } = TODO_REMINDER_SCHEDULE;
  if (groups.hour && requestedTime(groups) !== time) {
    return { answer: `目前待办提醒仅支持北京时间 ${time}。你指定的时点未生成草稿；如需改用默认时间，请重新指定。` };
  }
  return { answer: `请核对待办草稿。确认执行后才会保存，提醒时点为北京时间 ${time}。`,
    proposal: { kind: 'todo.create', fields: { content, eventType: 'schedule', happenDate,
      priority: 2, needRemind: true, remindDays: 0, isRecurring: false } } };
}

module.exports = { planTodoReminderDraft };
const { TODO_REMINDER_SCHEDULE } = require('../../../../common/services/aiBusinessActions');


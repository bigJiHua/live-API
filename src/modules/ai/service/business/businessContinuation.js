'use strict';

const { createHash } = require('crypto');
const { hasUnsupportedBusinessCurrency } = require('./businessCurrencyEvidence');

// Conversation metadata, not a proposal, query fact, or execution permission.
// The caller must persist every mutation with the proposal in the SAME locked
// conversation transaction. Never pass provider output or taskContext here.
const VERSION = 1;
const JSON_NUMBER = Symbol('user-json-number');
const TTL_MS = 24 * 60 * 60 * 1000;
const MAX_ITEMS = 10;
const REQUIRED = ['title', 'budgetType', 'budgetAmount', 'cycle', 'planDate'];
const LABELS = { title: '标题', budgetType: '预算类型', budgetAmount: '金额', cycle: '周期', planDate: '预计日期' };
const ITEM_STATUSES = ['remaining', 'needs_input', 'prepared', 'completed', 'cancelled', 'expired'];
const TASK_STATUSES = ['awaiting_selection', 'awaiting_input', 'completed', 'cleared', 'expired'];
const uuid = value => typeof value === 'string' && /^[a-f0-9]{8}-[a-f0-9]{4}-4[a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}$/i.test(value);
const object = value => !!value && typeof value === 'object' && !Array.isArray(value) && Object.getPrototypeOf(value) === Object.prototype;
const timeOf = value => typeof value === 'function' ? value() : value ?? Date.now();
const owner = value => typeof value === 'string' && /^[\w-]{1,64}$/.test(value) ? value :
  Number.isSafeInteger(value) && value > 0 ? String(value) : null;
const calendarDate = value => typeof value === 'string' && /^20\d{2}-\d{2}-\d{2}$/.test(value) &&
  Number.isFinite(Date.parse(`${value}T00:00:00Z`)) && new Date(`${value}T00:00:00Z`).toISOString().slice(0, 10) === value;
const today = now => new Intl.DateTimeFormat('en-CA', { timeZone: 'Asia/Shanghai', year: 'numeric', month: '2-digit', day: '2-digit' })
  .formatToParts(new Date(now)).reduce((out, part) => ({ ...out, [part.type]: part.value }), {});
const todayDate = now => { const parts = today(now); return `${parts.year}-${parts.month}-${parts.day}`; };
const canonical = value => object(value) ? JSON.stringify(Object.keys(value).sort().map(key => [key, value[key]])) : JSON.stringify(value);
const digest = value => createHash('sha256').update(canonical(value)).digest('hex');
const itemId = (turnId, index) => `bc_${digest([turnId, index]).slice(0, 32)}`;
const clone = value => JSON.parse(JSON.stringify(value));
const missing = fields => REQUIRED.filter(key => fields[key] == null);
function error(code = 'AI_CONTINUATION_CONFLICT') {
  const ended = code === 'AI_CONTINUATION_ENDED';
  throw Object.assign(new Error(ended ? '这组预算续接已结束，请重新提供明确分项。' : '预算续接来源、项目或版本已变化，请重新读取。'),
    { code, status: ended ? 410 : 409 });
}
function money(value) {
  if (typeof value === 'number') {
    if (!Number.isFinite(value) || value >= 1e10) return null;
    value = String(value);
  }
  if (typeof value !== 'string') return null;
  value = value.trim().replace(/^(?:人民币|CNY)\s*/i, '').replace(/\s*(?:人民币|CNY|元|圆)$/i, '');
  if (/^(?:[1-9]\d{0,2})(?:,\d{3})+(?:\.\d{1,2})?$/.test(value)) value = value.replace(/,/g, '');
  if (!/^(?:0|[1-9]\d{0,9})(?:\.\d{1,2})?$/.test(value) || !/[1-9]/.test(value)) return null;
  const [integer, fraction = ''] = value.split('.');
  return `${integer}.${fraction.padEnd(2, '0')}`;
}
const cycle = value => ({ 月: '月', 月度: '月', 每月: '月', 月预算: '月', 季: '季', 季度: '季', 每季: '季', 年: '年', 年度: '年', 每年: '年' })[value] || null;
const budgetType = value => ({ 吃: '吃', 餐饮: '吃', 餐饮预算: '吃', 吃饭: '吃', 饮食: '吃', 食品: '吃', 买: '买', 购物: '买', 购物预算: '买', 行: '行', 交通: '行', 交通预算: '行', 出行: '行' })[value] || null;
function dateValue(value, sourceDate) {
  if (typeof value !== 'string') return null;
  const text = value.trim();
  if (calendarDate(text)) return text;
  const explicit = /^(20\d{2})年(\d{1,2})月(\d{1,2})[日号]$/.exec(text);
  if (explicit) { const date = `${explicit[1]}-${explicit[2].padStart(2, '0')}-${explicit[3].padStart(2, '0')}`; return calendarDate(date) ? date : null; }
  const month = /^(20\d{2})[-年](\d{1,2})月?$/.exec(text);
  if (month) { const date = `${month[1]}-${month[2].padStart(2, '0')}-01`; return calendarDate(date) ? date : null; }
  if (/^(?:本月|这个月|下月|下个月)$/.test(text)) {
    const base = new Date(`${sourceDate.slice(0, 7)}-01T00:00:00Z`);
    if (/下/.test(text)) base.setUTCMonth(base.getUTCMonth() + 1);
    return base.toISOString().slice(0, 10);
  }
  return null;
}
const ALIASES = Object.freeze({ title: 'title', 标题: 'title', 名称: 'title', 预算名称: 'title',
  route: 'route', 路径: 'route', budgetType: 'budgetType', 预算类型: 'budgetType', 类型: 'budgetType', 分类: 'budgetType',
  budgetAmount: 'budgetAmount', 预算金额: 'budgetAmount', 金额: 'budgetAmount', cycle: 'cycle', 周期: 'cycle',
  planDate: 'planDate', 预计日期: 'planDate', 计划日期: 'planDate', 日期: 'planDate', 月份: 'planDate',
  notes: 'notes', 备注: 'notes' });
function rowFields(row, inherited, sourceDate) {
  if (!object(row) || !Object.keys(row).length) return null;
  const fields = { ...inherited }, seen = new Set();
  for (const [key, value] of Object.entries(row)) {
    if (['currency', '币种'].includes(key)) {
      if (!['CNY', '人民币', '元'].includes(value)) return null;
      continue; // Budget has NO currency field. Never store a currency assertion.
    }
    const name = ALIASES[key];
    if (!name || seen.has(name)) return null;
    seen.add(name);
    if (value == null || value === '' || ['待补', '待补充', '金额待补'].includes(value)) { delete fields[name]; continue; }
    let normalized;
    if (name === 'budgetAmount') normalized = money(object(value) && value[JSON_NUMBER] ? value[JSON_NUMBER] : value);
    else if (name === 'budgetType') normalized = budgetType(value);
    else if (name === 'cycle') normalized = cycle(value);
    else if (name === 'planDate') normalized = dateValue(value, sourceDate);
    else normalized = typeof value === 'string' && value.trim().length <= (name === 'notes' ? 2000 : 50) ? value.trim() : null;
    if (normalized == null || !normalized && ['title'].includes(name)) return null;
    fields[name] = normalized;
  }
  if (!fields.title) return null;
  if (!fields.budgetType && budgetType(fields.title)) fields.budgetType = budgetType(fields.title);
  return fields;
}
function headerFields(header, sourceDate) {
  const fields = {};
  const period = /(?:周期\s*[：:=]?\s*)?(月度|季度|年度|每月|每季|每年)|周期\s*[：:=]?\s*(月|季|年)/.exec(header);
  if (period) fields.cycle = cycle(period[1] || period[2]);
  const date = /20\d{2}-\d{2}-\d{2}|20\d{2}年\d{1,2}月\d{1,2}[日号]|20\d{2}[-年]\d{1,2}月?|本月|这个月|下个月|下月/.exec(header);
  if (date) {
    fields.planDate = dateValue(date[0], sourceDate);
    if (!fields.planDate) return null;
    if (!fields.cycle && !/日|号|20\d{2}-\d{2}-\d{2}/.test(date[0])) fields.cycle = '月';
  }
  return fields;
}
const explicitInstruction = value => /预算/.test(value) && /新增|新建|创建|建立|添加|登记|制定|设置|设定/.test(value) &&
  !/不要|不必|不用|别(?:再|帮|给)?|取消|不(?:新增|新建|创建|建立|添加|登记|制定|设置|设定)|示例|举例|例如|假设|如果|模拟|参考|如何|怎么|能否|是否|记住|记忆/.test(value);
// Preserve JSON numeric literals as text, and reject duplicate object keys.
// JSON.parse alone can round a user amount before the precision/evidence gate.
function parseUserJson(text) {
  let cursor = 0;
  const whitespace = () => { while (/\s/.test(text[cursor] || '') && cursor < text.length) cursor++; };
  const string = () => {
    const start = cursor++;
    while (cursor < text.length) {
      if (text[cursor] === '\\') { cursor += 2; continue; }
      if (text[cursor++] === '"') return JSON.parse(text.slice(start, cursor));
    }
    throw new Error('json-string');
  };
  const read = depth => {
    if (depth > 5) throw new Error('json-depth');
    whitespace();
    if (text[cursor] === '"') return string();
    if (text[cursor] === '{') {
      cursor++; whitespace(); const result = {}, keys = new Set();
      if (text[cursor] === '}') { cursor++; return result; }
      while (cursor < text.length) {
        whitespace(); if (text[cursor] !== '"') throw new Error('json-key');
        const key = string();
        if (keys.has(key) || ['__proto__', 'constructor', 'prototype'].includes(key)) throw new Error('json-duplicate');
        keys.add(key); whitespace(); if (text[cursor++] !== ':') throw new Error('json-colon');
        result[key] = read(depth + 1); whitespace(); const delimiter = text[cursor++];
        if (delimiter === '}') return result;
        if (delimiter !== ',') throw new Error('json-object');
      }
      throw new Error('json-object');
    }
    if (text[cursor] === '[') {
      cursor++; whitespace(); const result = [];
      if (text[cursor] === ']') { cursor++; return result; }
      while (cursor < text.length) {
        result.push(read(depth + 1)); whitespace(); const delimiter = text[cursor++];
        if (delimiter === ']') return result;
        if (delimiter !== ',') throw new Error('json-array');
      }
      throw new Error('json-array');
    }
    for (const [literal, value] of [['null', null], ['true', true], ['false', false]]) if (text.startsWith(literal, cursor)) {
      cursor += literal.length; return value;
    }
    const number = /^-?(?:0|[1-9]\d*)(?:\.\d+)?(?:[eE][+-]?\d+)?/.exec(text.slice(cursor));
    if (!number) throw new Error('json-value');
    cursor += number[0].length; return { [JSON_NUMBER]: number[0] };
  };
  const value = read(0); whitespace();
  if (cursor !== text.length) throw new Error('json-tail');
  return value;
}
function jsonRows(text) {
  const begin = text.search(/[\[{]/);
  if (begin < 0) return null;
  const end = Math.max(text.lastIndexOf(']'), text.lastIndexOf('}'));
  if (end < begin || text.slice(end + 1).replace(/```/g, '').trim()) return null;
  try { return { prefix: text.slice(0, begin).replace(/```(?:json)?/gi, '').trim(), data: parseUserJson(text.slice(begin, end + 1)) }; }
  catch { return null; }
}

// Only call with a server-loaded USER message; the parser itself has no access
// to assistant prose, proposals, history numbers, or query navigation context.
function parseBudgetContinuationSource({ message, sourceDate } = {}) {
  const rejected = reason => ({ ok: false, reason, items: [] });
  if (typeof message !== 'string' || !message.trim() || message.length > 1500 || !calendarDate(sourceDate)) return rejected('invalid_source');
  if (hasUnsupportedBusinessCurrency(message) || /¥/.test(message)) return rejected('unsupported_currency');
  let rows, inherited, header, sourceFormat;
  if (/[\[{]/.test(message)) {
    const parsed = jsonRows(message);
    if (!parsed) return rejected('invalid_json');
    header = parsed.prefix;
    const data = parsed.data;
    inherited = headerFields(header, sourceDate);
    if (!inherited) return rejected('invalid_date');
    if (Array.isArray(data)) rows = data;
    else if (object(data)) {
      const batchKeys = ['登记预算', '预算', 'budgets'];
      const keys = batchKeys.filter(key => Object.hasOwn(data, key));
      if (keys.length !== 1 || !Array.isArray(data[keys[0]])) return rejected('invalid_structure');
      if (!header && keys[0] === '登记预算') header = '登记预算';
      const defaults = {};
      for (const [key, value] of Object.entries(data)) if (key !== keys[0]) {
        if (!['cycle', '周期', 'planDate', '预计日期', '计划日期', '日期', '月份', 'currency', '币种'].includes(key)) return rejected('invalid_structure');
        defaults[key] = value;
      }
      const normalized = rowFields({ title: '__defaults__', ...defaults }, inherited, sourceDate);
      if (!normalized) return rejected('invalid_defaults');
      delete normalized.title;
      inherited = normalized;
      rows = data[keys[0]];
    } else return rejected('invalid_structure');
    sourceFormat = 'user_json';
  } else {
    const lines = message.split(/\r?\n/).map(line => line.trim()).filter(Boolean);
    header = lines.shift();
    if (!explicitInstruction(header || '') || !lines.length) return rejected('explicit_batch_required');
    inherited = headerFields(header, sourceDate);
    if (!inherited) return rejected('invalid_date');
    rows = [];
    for (const raw of lines) {
      const line = raw.replace(/^(?:[-*•]|\d+[.、)])\s*/, '');
      // No narrative/comma splitting or implicit guesses: one named budget per line.
      const match = /^([^：:=|,，;；\d]{1,50}?)\s*(?:[：:=]\s*|\s+)(人民币\s*)?((?:\d[\d,]*)(?:\.\d+)?\s*(?:元|圆|CNY)?|(?:金额)?待补(?:充)?)(?:\s*[|｜;；]\s*(.*))?$/.exec(line);
      if (!match) return rejected('invalid_budget_line');
      const row = { title: match[1].trim(), budgetAmount: match[3] };
      if (match[4]) for (const segment of match[4].split(/[|｜;；]/)) {
        const pair = /^\s*(周期|日期|预计日期|计划日期|月份|类型|预算类型|分类|备注|路径)\s*[：:=]\s*(.+?)\s*$/.exec(segment);
        if (!pair || Object.hasOwn(row, pair[1])) return rejected('invalid_budget_line');
        row[pair[1]] = pair[2];
      }
      rows.push(row);
    }
    sourceFormat = 'user_lines';
  }
  if (!explicitInstruction(header || '')) return rejected('explicit_batch_required');
  if (!Array.isArray(rows) || rows.length < 2 || rows.length > MAX_ITEMS) return rejected('batch_size');
  const items = rows.map(row => rowFields(row, inherited, sourceDate));
  if (items.some(row => !row)) return rejected('invalid_budget_fields');
  return { ok: true, sourceFormat, items: items.map((fields, index) => ({ index, kind: 'budget.create', fields, missingFields: missing(fields).map(key => LABELS[key]) })) };
}

function buildBusinessContinuation({ userId, conversationId, originTurnId, message, sourceDate, previous, now = Date.now() } = {}) {
  const time = timeOf(now);
  if (!owner(userId) || !uuid(conversationId) || !uuid(originTurnId) || !Number.isFinite(time) || sourceDate > todayDate(time)) return null;
  const parsed = parseBudgetContinuationSource({ message, sourceDate });
  if (!parsed.ok) return null;
  const prior = readBusinessContinuation(previous, { userId, conversationId, now: time });
  // A retry of a terminal/expired origin never recreates its authority.
  if (prior?.originTurnId === originTurnId) return prior;
  const state = { version: VERSION, taskId: originTurnId, revision: 1, userId: owner(userId), conversationId, originTurnId,
    createdAt: time, expiresAt: time + TTL_MS, status: 'awaiting_selection', sourceFormat: parsed.sourceFormat,
    inputBinding: null, items: parsed.items.map(item => ({ ...item, itemId: itemId(originTurnId, item.index), originTurnId,
      sourceText: message, sourceDate, fieldsDigest: digest(item.fields), expiresAt: time + TTL_MS,
      status: item.missingFields.length ? 'needs_input' : 'remaining', proposalId: null, supplementSources: [] })) };
  return readBusinessContinuation(state, { userId, conversationId, now: time });
}

function readBusinessContinuation(value, { userId, conversationId, now = Date.now() } = {}) {
  try {
    const time = timeOf(now);
    if (!object(value) || !owner(userId) || !uuid(conversationId) || value.userId !== owner(userId) || value.conversationId !== conversationId ||
        value.version !== VERSION || !uuid(value.taskId) || !uuid(value.originTurnId) || value.taskId !== value.originTurnId ||
        !Number.isSafeInteger(value.revision) || value.revision < 1 || !TASK_STATUSES.includes(value.status) ||
        !Number.isFinite(time) || !Number.isFinite(value.createdAt) || value.createdAt > time || !Number.isFinite(value.expiresAt) ||
        value.expiresAt <= value.createdAt || value.expiresAt > value.createdAt + TTL_MS ||
        !Array.isArray(value.items) || value.items.length < 2 || value.items.length > MAX_ITEMS) return null;
    const first = value.items[0];
    if (!calendarDate(first?.sourceDate) || first.sourceDate > todayDate(time)) return null;
    const parsed = parseBudgetContinuationSource({ message: first.sourceText, sourceDate: first.sourceDate });
    if (!parsed.ok || parsed.items.length !== value.items.length || value.sourceFormat !== parsed.sourceFormat) return null;
    const ids = new Set(), proposals = new Set();
    const items = value.items.map((item, index) => {
      const original = parsed.items[index];
      if (!object(item) || item.index !== index || item.kind !== 'budget.create' || item.itemId !== itemId(value.originTurnId, index) ||
          item.originTurnId !== value.originTurnId || item.sourceText !== first.sourceText || item.sourceDate !== first.sourceDate ||
          item.expiresAt !== value.expiresAt || !ITEM_STATUSES.includes(item.status) || ids.has(item.itemId) ||
          !Array.isArray(item.supplementSources) || item.supplementSources.length > 1 ||
          item.proposalId !== null && (!uuid(item.proposalId) || proposals.has(item.proposalId))) throw new Error('item');
      ids.add(item.itemId);
      if (item.proposalId) proposals.add(item.proposalId);
      const fields = { ...original.fields };
      const sources = item.supplementSources.map(source => {
        if (!object(source) || !uuid(source.turnId) || source.turnId === value.originTurnId || !calendarDate(source.sourceDate) ||
            source.sourceDate < first.sourceDate || source.sourceDate > todayDate(time) || source.field !== 'budgetAmount' ||
            missing(original.fields).length !== 1 || original.fields.budgetAmount != null ||
            typeof source.text !== 'string' || source.text.length > 80 || !/^(?:人民币\s*)?\d[\d,]*(?:\.\d+)?\s*(?:元|圆|CNY)?$/i.test(source.text.trim())) throw new Error('supplement');
        const amount = money(source.text);
        if (!amount) throw new Error('supplement');
        fields.budgetAmount = amount;
        return { turnId: source.turnId, sourceDate: source.sourceDate, field: source.field, text: source.text };
      });
      if (!object(item.fields) || canonical(item.fields) !== canonical(fields) || item.fieldsDigest !== digest(fields) ||
          !Array.isArray(item.missingFields) || canonical(item.missingFields) !== canonical(missing(fields).map(key => LABELS[key])) ||
          item.status === 'needs_input' && !missing(fields).length || item.status === 'remaining' && missing(fields).length ||
          ['prepared', 'completed'].includes(item.status) && (!item.proposalId || missing(fields).length)) throw new Error('fields');
      return { index, kind: item.kind, itemId: item.itemId, originTurnId: value.originTurnId, sourceText: first.sourceText,
        sourceDate: first.sourceDate, fields, fieldsDigest: item.fieldsDigest, missingFields: [...item.missingFields],
        expiresAt: value.expiresAt, status: item.status, proposalId: item.proposalId, supplementSources: sources };
    });
    if (items.filter(item => item.status === 'prepared').length > 1) return null;
    let inputBinding = null;
    if (value.inputBinding != null) {
      const binding = value.inputBinding, target = items.find(item => item.itemId === binding.itemId);
      if (!object(binding) || Object.keys(binding).some(key => !['itemId', 'field'].includes(key)) || binding.field !== 'budgetAmount' ||
          !target || target.status !== 'needs_input' || missing(target.fields).length !== 1 || target.fields.budgetAmount != null ||
          items.filter(item => item.status === 'needs_input').length !== 1) return null;
      inputBinding = { itemId: binding.itemId, field: binding.field };
    }
    if (value.status === 'awaiting_input' && !inputBinding || value.status !== 'awaiting_input' && inputBinding ||
        value.status === 'completed' && items.some(item => !['completed', 'cancelled'].includes(item.status)) ||
        value.status === 'cleared' && items.some(item => !['completed', 'cancelled'].includes(item.status)) ||
        value.status === 'awaiting_selection' && !items.some(item => ['remaining', 'needs_input', 'prepared'].includes(item.status))) return null;
    const expired = time >= value.expiresAt || value.status === 'expired';
    const terminal = ['completed', 'cleared'].includes(value.status);
    return { version: VERSION, taskId: value.taskId, revision: value.revision, userId: value.userId, conversationId, originTurnId: value.originTurnId,
      createdAt: value.createdAt, expiresAt: value.expiresAt, status: expired && !terminal ? 'expired' : value.status,
      sourceFormat: parsed.sourceFormat, inputBinding: expired ? null : inputBinding,
      items: expired && !terminal ? items.map(item => ['remaining', 'needs_input', 'prepared'].includes(item.status) ? { ...item, status: 'expired' } : item) : items,
      ...(value.clearReason && ['cancelled', 'topic_changed', 'replaced'].includes(value.clearReason) ? { clearReason: value.clearReason } : {}) };
  } catch { return null; }
}
function sanitizeBusinessContinuation(value, options) {
  const state = readBusinessContinuation(value, options);
  return state && ['awaiting_selection', 'awaiting_input'].includes(state.status) ? state : null;
}

// Messages MUST be owner-loaded and in chronological order. The latest marker
// (even invalid/null/terminal) wins. Do not fall back and revive older metadata.
function loadBusinessContinuation(messages, options) {
  if (!Array.isArray(messages)) return null;
  for (let index = messages.length - 1; index >= 0; index--) {
    const business = messages[index]?.meta?.business || messages[index]?.business;
    if (business && Object.hasOwn(business, 'businessContinuation')) return readBusinessContinuation(business.businessContinuation, options);
  }
  return null;
}
function bound(value, input, options) {
  const state = readBusinessContinuation(value, options);
  if (!state || state.taskId !== input?.taskId || state.revision !== input?.revision) error();
  if (!['awaiting_selection', 'awaiting_input'].includes(state.status)) error('AI_CONTINUATION_ENDED');
  const item = state.items.find(item => item.itemId === input.itemId);
  if (!item || !['remaining', 'needs_input', 'prepared'].includes(item.status)) error('AI_CONTINUATION_ENDED');
  return { state, item };
}
function selectBusinessContinuation(value, input, options) {
  if (!object(input) || Object.keys(input).some(key => !['taskId', 'revision', 'itemId'].includes(key))) error();
  const { state, item } = bound(value, input, options);
  const existing = state.items.find(member => member.status === 'prepared');
  if (existing) return { action: 'restore_proposal', taskId: state.taskId, revision: state.revision,
    itemId: existing.itemId, proposalId: existing.proposalId, fieldsDigest: existing.fieldsDigest };
  return { action: item.status === 'needs_input' ? 'clarify' : 'prepare_proposal', taskId: state.taskId, revision: state.revision,
    itemId: item.itemId, kind: item.kind, fields: clone(item.fields), fieldsDigest: item.fieldsDigest,
    missingFields: [...item.missingFields], sourceText: item.sourceText, sourceDate: item.sourceDate,
    originTurnId: item.originTurnId, proposalId: null,
    // Re-index these ORIGINAL user sources into the mainline's fresh userTurns.
    sources: [{ turnId: item.originTurnId, text: item.sourceText, sourceDate: item.sourceDate },
      ...item.supplementSources.map(source => ({ turnId: source.turnId, text: source.text, sourceDate: source.sourceDate }))] };
}

// Server-only mutation API. No arbitrary provider fields are ever accepted.
// prepared/completed/cancelled events require the owner-checked original proposal
// receipt in the caller. bind_input only permits ONE uniquely missing amount.
function updateBusinessContinuation(value, input, options) {
  if (!object(input) || Object.keys(input).some(key => !['taskId', 'revision', 'itemId', 'action', 'proposalId', 'message', 'sourceDate', 'turnId'].includes(key))) error();
  const { state, item } = bound(value, input, options);
  const next = clone(state), target = next.items[item.index];
  if (input.action === 'prepared') {
    if (!uuid(input.proposalId) || item.status === 'needs_input' || state.items.some(member => member.status === 'prepared' && member.itemId !== item.itemId)) error();
    if (item.status === 'prepared') { if (item.proposalId !== input.proposalId) error(); return state; }
    if (state.items.some(member => member.proposalId === input.proposalId)) error();
    target.status = 'prepared'; target.proposalId = input.proposalId;
    next.inputBinding = null; next.status = 'awaiting_selection';
  } else if (['completed', 'cancelled'].includes(input.action)) {
    if (item.status !== 'prepared' || input.proposalId !== item.proposalId) error();
    target.status = input.action;
  } else if (input.action === 'bind_input') {
    if (item.status !== 'needs_input' || missing(item.fields).length !== 1 || item.fields.budgetAmount != null ||
        state.items.filter(member => member.status === 'needs_input').length !== 1 || state.items.some(member => member.status === 'prepared')) error();
    if (state.inputBinding?.itemId === item.itemId) return state;
    next.inputBinding = { itemId: item.itemId, field: 'budgetAmount' }; next.status = 'awaiting_input';
  } else if (input.action === 'supplement') {
    if (state.status !== 'awaiting_input' || state.inputBinding?.itemId !== item.itemId ||
        !uuid(input.turnId) || !calendarDate(input.sourceDate) || typeof input.message !== 'string' ||
        !/^(?:人民币\s*)?\d[\d,]*(?:\.\d+)?\s*(?:元|圆|CNY)?$/i.test(input.message.trim()) || !money(input.message)) error();
    target.supplementSources = [{ turnId: input.turnId, sourceDate: input.sourceDate, text: input.message, field: 'budgetAmount' }];
    target.fields.budgetAmount = money(input.message); target.fieldsDigest = digest(target.fields);
    target.missingFields = missing(target.fields).map(key => LABELS[key]); target.status = 'remaining';
    next.inputBinding = null; next.status = 'awaiting_selection';
  } else error();
  if (next.items.every(member => ['completed', 'cancelled'].includes(member.status))) {
    next.status = 'completed'; next.inputBinding = null;
  }
  next.revision++;
  const checked = readBusinessContinuation(next, options);
  if (!checked) error();
  return checked;
}
function clearBusinessContinuation(value, { taskId, revision, reason = 'cancelled' } = {}, options) {
  const state = readBusinessContinuation(value, options);
  if (!state || state.taskId !== taskId || state.revision !== revision || !['cancelled', 'topic_changed', 'replaced'].includes(reason)) error();
  if (['cleared', 'completed'].includes(state.status)) return state;
  const next = { ...state, revision: state.revision + 1, status: 'cleared', inputBinding: null, clearReason: reason,
    items: state.items.map(item => item.status === 'completed' ? item : { ...item, status: 'cancelled' }) };
  return readBusinessContinuation(next, options);
}
function summarizeBusinessContinuation(value, options) {
  const state = readBusinessContinuation(value, options);
  if (!state) return null;
  // Intentionally excludes owner ID and mutable/private evidence supplements.
  return { version: VERSION, taskId: state.taskId, revision: state.revision, conversationId: state.conversationId,
    originTurnId: state.originTurnId, expiresAt: state.expiresAt, status: state.status,
    items: state.items.map(({ supplementSources, ...item }) => ({ ...item, fields: clone(item.fields), missingFields: [...item.missingFields] })) };
}
module.exports = { VERSION, TTL_MS, MAX_ITEMS, parseBudgetContinuationSource, buildBusinessContinuation,
  readBusinessContinuation, sanitizeBusinessContinuation, loadBusinessContinuation, selectBusinessContinuation,
  updateBusinessContinuation, clearBusinessContinuation, summarizeBusinessContinuation };

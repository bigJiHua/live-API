const { businessOutputSchema } = require('../../src/modules/ai/service/business/businessOutputSchema');
const { OUTPUT_JSON_SCHEMA } = require('../../src/modules/ai/service/orchestration/v3Schema');
const { BUSINESS_ACTION_KINDS } = require('../../src/modules/ai/service/business/businessActionContracts');

test('all published business proposals derive closed model fields from the native action contracts', () => {
  const before = JSON.stringify(OUTPUT_JSON_SCHEMA), schema = businessOutputSchema();
  const proposals = schema.properties.proposal.anyOf.filter(item => item.type === 'object');
  expect(proposals.map(item => item.properties.kind.enum[0])).toEqual(BUSINESS_ACTION_KINDS);
  for (const proposal of proposals) {
    expect(proposal.additionalProperties).toBe(false);
    expect(proposal.required).toEqual(['kind', 'fields', 'evidence']);
    expect(proposal.properties.fields.additionalProperties).toBe(false);
    expect(proposal.properties.fields.required).toEqual(Object.keys(proposal.properties.fields.properties));
    expect(JSON.stringify(proposal)).not.toMatch(/"(?:targetId|fundId|accountId|categoryId|execute|approved)"/);
  }
  expect(JSON.stringify(OUTPUT_JSON_SCHEMA)).toBe(before);
});

test('ordinary CNY precision, signed fund returns and fixed asset prefill retain their distinct model contracts', () => {
  const proposals = businessOutputSchema().properties.proposal.anyOf;
  const fields = kind => proposals.find(item => item.properties?.kind.enum[0] === kind).properties.fields.properties;
  expect(fields('transaction.create').amount.pattern).toContain('1,2');
  expect(fields('transaction.create').amount.pattern).not.toContain('1,4');
  expect(fields('fund.returnBatch').entries.items.properties.amount.pattern).toContain('[+-]?');
  expect(Object.keys(fields('fixedAsset.create'))).toEqual(['info', 'buyPrice']);
  expect(fields('todo.create').remindDays.maximum).toBe(365);
});

test('a caller cannot contaminate later schema projections or the legacy read contract', () => {
  const first = businessOutputSchema();
  first.properties.proposal = { type: 'object', properties: { execute: { type: 'boolean' } } };
  expect(businessOutputSchema().properties.proposal.anyOf).toHaveLength(18);
  expect(OUTPUT_JSON_SCHEMA.properties.proposal.anyOf).toHaveLength(18);
});

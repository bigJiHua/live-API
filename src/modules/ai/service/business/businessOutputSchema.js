const { OUTPUT_JSON_SCHEMA } = require('../orchestration/v3Schema');
const { BUSINESS_ACTION_KINDS, modelActionSchema } = require('./businessActionContracts');

// Provider validation is a projection of the original field contracts, not a
// second executor or an authorization decision. Legacy server validation stays.
function businessOutputSchema() {
  const source = structuredClone(OUTPUT_JSON_SCHEMA);
  const evidence = source.properties.proposal.anyOf.find(item => item.type === 'object').properties.evidence;
  const proposals = BUSINESS_ACTION_KINDS.map(kind => {
    const item = structuredClone(modelActionSchema(kind));
    item.properties.evidence = structuredClone(evidence);
    item.required.push('evidence');
    return item;
  });
  source.properties.proposal = { anyOf: [{ type: 'null' }, ...proposals] };
  source.properties.proposals.items = { anyOf: proposals };
  const clarification = source.properties.clarification.anyOf.find(item => item.type === 'object');
  clarification.properties.items.items = { anyOf: proposals };
  return source;
}
module.exports = { businessOutputSchema };

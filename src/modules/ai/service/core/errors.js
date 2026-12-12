const { markInterception } = require('./interception');
class AiError extends Error {
  constructor(message, status = 400, code = 'AI_INVALID_INPUT', decision) {
    super(message);
    this.status = status;
    this.code = code;
    if (decision) markInterception(this, decision);
  }
}
module.exports = { AiError };

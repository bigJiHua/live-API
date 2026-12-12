// 支付方式允许值（2026-11-25 第三轮审计 P1）——**单一来源**，三方共用：
//   ① `service/business/financialWorkflow.js` 的缺项判定（confirm 时报错的那一套）；
//   ② `v4/validate.js` 的字段校验（卡片字段校验）；
//   ③ 前端 `web/src/components/ai/AiCaptureCard.vue` 的可选项（由跨端契约测试守护一致性）。
//
// 此前三处各写一份，导致「卡片角标显示 ✓ 可确认、点确认必 409」——支付方式在前端不属必填，
// 在后端却算缺项。独立成小模块是为了让 v4/ 不必反向依赖重模块（避免循环依赖）。
const PAY_METHODS = Object.freeze(['现金', '余额', '支付宝', '微信', '银行卡']);

module.exports = { PAY_METHODS };

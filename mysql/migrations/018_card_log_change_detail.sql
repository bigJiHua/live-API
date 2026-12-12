-- 018: card_log 新增字段变更明细 + card_id 查询索引
-- 目的：卡片编辑时把有差异的字段（旧值/新值）写入日志，支持按卡片追溯。
-- 已升级环境幂等：重复列/索引由迁移运行器跳过。

ALTER TABLE `card_log`
  ADD COLUMN `change_detail` json DEFAULT NULL COMMENT '字段变更明细JSON [{field,label,old,new}]';

ALTER TABLE `card_log`
  ADD INDEX `idx_user_card` (`user_id`, `card_id`);

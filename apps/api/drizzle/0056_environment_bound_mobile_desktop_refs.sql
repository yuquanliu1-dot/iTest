-- 0056: 环境绑定的移动端/桌面端引用列（drizzle-kit push 已在 api 容器启动时加列，本文件仅作记录/兜底）
-- mobile_service_ref / desktop_service_ref: 用例绑定的环境对象 label（environment_objects.label，空 = 用环境默认对象）
-- desktop_name: 报告快照——执行时实际使用的桌面端对象 label（改名不回溯历史报告）
ALTER TABLE test_cases ADD COLUMN IF NOT EXISTS mobile_service_ref varchar(120);
ALTER TABLE test_cases ADD COLUMN IF NOT EXISTS desktop_service_ref varchar(120);
ALTER TABLE reports ADD COLUMN IF NOT EXISTS desktop_name varchar(128);

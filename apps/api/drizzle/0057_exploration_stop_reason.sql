-- 0057: 探索会话停止原因列（drizzle-kit push 已在 api 容器启动时加列，本文件仅作记录/兜底）
-- stop_reason: 与 status 正交的「为什么停」——done（模型自行结束）| budget_exceeded（轮次/墙钟预算耗尽）| idle_timeout（模型长时间无响应）。
--   预算/挂起终止的会话 status 仍是 completed（已发现的缺陷全部保留），此前详情页与模型正常收尾的会话显示同一个绿色 completed，
--   无法区分「结论」与「平台掐停」。null = 旧数据或 cancelled/failed（status 已表达）。
ALTER TABLE exploration_sessions ADD COLUMN IF NOT EXISTS stop_reason varchar(20);

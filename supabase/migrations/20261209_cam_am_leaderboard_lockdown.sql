-- 2026-12-09 — Khoá ghi trực tiếp vào bảng xếp hạng Luyện cảm âm.
--
-- Script cũ scripts/cam-am-leaderboard-setup.sql tạo policy cho phép BẤT KỲ AI (kể cả chưa đăng nhập)
-- INSERT và UPDATE mọi dòng của cam_am_leaderboard với điều kiện `true`. Migration 20261107 đã chặn
-- gian lận điểm ở hàm cam_am_submit_score, nhưng nếu các policy cũ còn tồn tại thì người ta bỏ qua hàm
-- đó, gọi thẳng /rest/v1/cam_am_leaderboard để đặt điểm 999 hoặc ghi đè tên/điểm của người khác.
--
-- Web chỉ ĐỌC bảng này trực tiếp (src/luyen-cam-am.js); mọi lần ghi đi qua RPC SECURITY DEFINER
-- cam_am_submit_score (chạy bằng quyền chủ bảng nên không bị ảnh hưởng). An toàn khi chạy lại.

drop policy if exists "cam_am_leaderboard_insert_public" on public.cam_am_leaderboard;
drop policy if exists "cam_am_leaderboard_update_public" on public.cam_am_leaderboard;

revoke insert, update, delete, truncate on public.cam_am_leaderboard from anon, authenticated;
grant select on public.cam_am_leaderboard to anon, authenticated;

-- Kiểm tra sau khi chạy (mong đợi false, false, true):
--   select has_table_privilege('anon', 'public.cam_am_leaderboard', 'insert');
--   select has_table_privilege('anon', 'public.cam_am_leaderboard', 'update');
--   select has_table_privilege('anon', 'public.cam_am_leaderboard', 'select');
-- Và xem còn policy ghi nào khác không (mong đợi chỉ còn policy select):
--   select policyname, cmd from pg_policies where tablename = 'cam_am_leaderboard';

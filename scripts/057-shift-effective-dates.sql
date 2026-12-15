-- =============================================
-- THỜI HẠN HIỆU LỰC CỦA CA LÀM
-- =============================================
-- Ca làm có thể đặt hiệu lực từ ngày → đến ngày (tính cả 2 đầu).
--   - effective_from NULL = không giới hạn ngày bắt đầu
--   - effective_to   NULL = không thời hạn
-- Ngày nằm ngoài khoảng hiệu lực: nhân viên thuộc ca được tính theo ca gốc
-- 08:00 - 17:00, nghỉ 12:00 - 13:30 (xem lib/utils/shift-utils.ts).
-- Các ca hiện có giữ NULL cả 2 cột → không đổi cách tính.

ALTER TABLE work_shifts
  ADD COLUMN IF NOT EXISTS effective_from DATE,
  ADD COLUMN IF NOT EXISTS effective_to DATE;

ALTER TABLE work_shifts DROP CONSTRAINT IF EXISTS work_shifts_effective_range_check;
ALTER TABLE work_shifts ADD CONSTRAINT work_shifts_effective_range_check
  CHECK (effective_from IS NULL OR effective_to IS NULL OR effective_from <= effective_to);

COMMENT ON COLUMN work_shifts.effective_from IS 'Ngày bắt đầu hiệu lực (tính cả ngày này). NULL = không giới hạn';
COMMENT ON COLUMN work_shifts.effective_to IS 'Ngày cuối còn hiệu lực (tính cả ngày này). NULL = không thời hạn. Hết hạn → tính theo ca gốc 08:00-17:00';

NOTIFY pgrst, 'reload schema';

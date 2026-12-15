import type { WorkShift } from "@/lib/types/database"
import type { ShiftInfo } from "@/lib/actions/payroll/types"

/**
 * Ca gốc của công ty: áp dụng cho những ngày nằm ngoài thời hạn hiệu lực của ca được gán.
 */
export const BASE_SHIFT: WorkShift = {
  id: "base-shift",
  name: "Ca gốc 8h",
  start_time: "08:00:00",
  end_time: "17:00:00",
  break_start: "12:00:00",
  break_end: "13:30:00",
  break_minutes: 90,
  single_check_per_day: false,
  effective_from: null,
  effective_to: null,
  created_at: "",
}

type ShiftEffectivity = Pick<WorkShift, "effective_from" | "effective_to">

export type ShiftEffectiveStatus = "active" | "upcoming" | "expired"

/** Trạng thái hiệu lực của ca tại ngày dateStr (YYYY-MM-DD). Tính cả ngày bắt đầu và ngày kết thúc. */
export function getShiftEffectiveStatus(shift: ShiftEffectivity, dateStr: string): ShiftEffectiveStatus {
  if (shift.effective_from && dateStr < shift.effective_from) return "upcoming"
  if (shift.effective_to && dateStr > shift.effective_to) return "expired"
  return "active"
}

/**
 * Ca thực tế áp dụng cho ngày dateStr: ca được gán nếu còn hiệu lực, ngược lại là ca gốc.
 * Nhân viên chưa được gán ca → trả về null (giữ nguyên cách xử lý "chưa có ca" ở nơi gọi).
 */
export function resolveShiftForDate(
  shift: WorkShift | null | undefined,
  dateStr: string
): WorkShift | null {
  if (!shift) return null
  return getShiftEffectiveStatus(shift, dateStr) === "active" ? shift : BASE_SHIFT
}

const toMinutes = (time: string): number => {
  const [h, m] = time.split(":").map(Number)
  return h * 60 + (m || 0)
}

export interface ShiftTimes extends ShiftInfo {
  breakStart: string
  breakEnd: string
  shiftStartMin: number
  shiftEndMin: number
  breakStartMin: number
  breakEndMin: number
}

/**
 * Giờ ca áp dụng cho ngày dateStr, dùng khi tính lương.
 * Ca có thể hết hiệu lực giữa kỳ lương nên phải gọi theo từng ngày, không lấy 1 lần cho cả tháng.
 */
export function getShiftTimesForDate(
  shift: WorkShift | null | undefined,
  dateStr: string,
  defaultBreakEnd = "13:30"
): ShiftTimes {
  const resolved = resolveShiftForDate(shift, dateStr)
  const startTime = resolved?.start_time?.slice(0, 5) || "08:00"
  const endTime = resolved?.end_time?.slice(0, 5) || "17:00"
  const breakStart = resolved?.break_start?.slice(0, 5) || "12:00"
  const breakEnd = resolved?.break_end?.slice(0, 5) || defaultBreakEnd
  return {
    startTime,
    endTime,
    breakStart,
    breakEnd,
    singleCheckPerDay: resolved?.single_check_per_day === true,
    shiftStartMin: toMinutes(startTime),
    shiftEndMin: toMinutes(endTime),
    breakStartMin: toMinutes(breakStart),
    breakEndMin: toMinutes(breakEnd),
  }
}

const formatDate = (dateStr: string): string => dateStr.split("-").reverse().join("/")

/** "Không thời hạn" | "Từ 01/12/2026" | "Đến 31/12/2026" | "01/12/2026 - 31/12/2026" */
export function formatShiftEffectiveRange(shift: ShiftEffectivity): string {
  const { effective_from: from, effective_to: to } = shift
  if (from && to) return `${formatDate(from)} - ${formatDate(to)}`
  if (from) return `Từ ${formatDate(from)}`
  if (to) return `Đến ${formatDate(to)}`
  return "Không thời hạn"
}

/** Kiểm tra khoảng hiệu lực, trả về thông báo lỗi hoặc null nếu hợp lệ */
export function validateShiftEffectiveRange(from: string | null, to: string | null): string | null {
  if (from && to && from > to) return "Ngày bắt đầu hiệu lực phải trước hoặc bằng ngày kết thúc"
  return null
}

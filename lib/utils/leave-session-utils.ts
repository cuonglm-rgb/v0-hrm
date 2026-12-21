import type { WorkShift } from "@/lib/types/database"
import { getShiftTimesForDate } from "@/lib/utils/shift-utils"

/**
 * Phiếu nghỉ phép năm chọn theo buổi thay vì tự nhập giờ.
 * Giờ được suy ra từ ca làm của nhân viên rồi lưu vào from_time/to_time như trước,
 * nên phần tính số ngày phép (calculateLeaveDays) và tính lương không đổi:
 *  - Cả ngày:  giờ vào ca → giờ tan ca  (1 ngày)
 *  - Ca sáng:  giờ vào ca → bắt đầu nghỉ trưa (0,5 ngày)
 *  - Ca chiều: hết nghỉ trưa → giờ tan ca (0,5 ngày)
 * Nghỉ nhiều ngày chỉ được chọn cả ngày.
 */
export type LeaveSession = "full" | "morning" | "afternoon"

export const LEAVE_SESSION_TYPE_CODES = ["annual_leave", "unpaid_leave"]

export const LEAVE_SESSIONS: LeaveSession[] = ["full", "morning", "afternoon"]

const SESSION_SUFFIX: Record<LeaveSession, string> = {
  full: "cả ngày",
  morning: "ca sáng",
  afternoon: "ca chiều",
}

/** "Nghỉ phép ca sáng" cho phép năm, "Nghỉ ca sáng" cho nghỉ không phép. */
export function getLeaveSessionLabel(session: LeaveSession, typeCode: string | null | undefined): string {
  return `${typeCode === "annual_leave" ? "Nghỉ phép" : "Nghỉ"} ${SESSION_SUFFIX[session]}`
}

export function usesLeaveSession(typeCode: string | null | undefined): boolean {
  return !!typeCode && LEAVE_SESSION_TYPE_CODES.includes(typeCode)
}

export function isMultiDayRange(fromDate: string | null | undefined, toDate: string | null | undefined): boolean {
  return !!fromDate && !!toDate && fromDate !== toDate
}

export function getLeaveSessionTimes(
  shift: WorkShift | null | undefined,
  session: LeaveSession,
  fromDate: string,
  toDate?: string | null
): { from_time: string; to_time: string } {
  const start = getShiftTimesForDate(shift, fromDate)
  const end = toDate ? getShiftTimesForDate(shift, toDate) : start
  if (isMultiDayRange(fromDate, toDate) || session === "full") {
    return { from_time: start.startTime, to_time: end.endTime }
  }
  if (session === "morning") return { from_time: start.startTime, to_time: start.breakStart }
  return { from_time: start.breakEnd, to_time: start.endTime }
}

const toMinutes = (time: string): number => {
  const [h, m] = time.split(":").map(Number)
  return h * 60 + (m || 0)
}

/** Đoán buổi nghỉ từ giờ đã lưu của phiếu cũ (dùng khi sửa phiếu). */
export function detectLeaveSession(
  shift: WorkShift | null | undefined,
  fromDate: string | null | undefined,
  toDate: string | null | undefined,
  fromTime: string | null | undefined,
  toTime: string | null | undefined
): LeaveSession {
  if (!fromDate || !fromTime || !toTime || isMultiDayRange(fromDate, toDate)) return "full"
  const { breakStartMin, breakEndMin } = getShiftTimesForDate(shift, fromDate)
  if (toMinutes(toTime) <= breakEndMin) return "morning"
  if (toMinutes(fromTime) >= breakStartMin) return "afternoon"
  return "full"
}

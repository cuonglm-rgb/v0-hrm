"use client"

import { useState, useEffect, useMemo } from "react"
import { Button } from "@/components/ui/button"
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from "@/components/ui/card"
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from "@/components/ui/table"
import { Badge } from "@/components/ui/badge"
import {
  Tooltip,
  TooltipContent,
  TooltipProvider,
  TooltipTrigger,
} from "@/components/ui/tooltip"
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from "@/components/ui/select"
import { checkIn, checkOut, upsertAttendanceLog, deleteAttendanceLog } from "@/lib/actions/attendance-actions"
import { Label } from "@/components/ui/label"
import { Input } from "@/components/ui/input"
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from "@/components/ui/dialog"
import { useRouter } from "next/navigation"
import { toast } from "sonner"
import type { AttendanceLog, WorkShift, EmployeeRequestWithRelations, SpecialWorkDayWithEmployees } from "@/lib/types/database"
import type { Holiday } from "@/lib/actions/attendance-actions"
import type { SaturdaySchedule } from "@/lib/actions/saturday-schedule-actions"
import {
  formatDateVN,
  formatTimeVN,
  formatCurrentTimeVN,
  getTodayVN,
  formatSourceVN,
  calculateLeaveDays,
  toDateStringVN,
} from "@/lib/utils/date-utils"
import { resolveShiftForDate } from "@/lib/utils/shift-utils"
import { calculateLeaveEntitlement } from "@/lib/utils/leave-utils"
import { getMakeupDeficitLinks, findLateEarlyMakeupForDeficitDate } from "@/lib/utils/makeup-utils"
import { Clock, LogIn, LogOut, CheckCircle2, XCircle, Timer, AlertTriangle, Filter, Calendar, Pencil, Trash2 } from "lucide-react"
import { usePagination } from "@/hooks/use-pagination"
import { useSaturdayConfig } from "@/hooks/use-saturday-config"
import { DEFAULT_SATURDAY_CONFIG, isSaturdayOffForEmployee, type SaturdayDefaultConfig } from "@/lib/utils/saturday-utils"
import { DataPagination } from "@/components/shared/data-pagination"

interface AttendanceViolation {
  type: "late" | "early_leave" | "no_checkin" | "no_checkout"
  minutes?: number
  message: string
}

// Hàm kiểm tra vi phạm chấm công
function checkViolations(
  checkInTime: string | null,
  checkOutTime: string | null,
  shift: WorkShift | null | undefined,
  options?: { isAfternoonOnly?: boolean; isMorningOnly?: boolean },
  specialDay?: { allow_early_leave?: boolean; allow_late_arrival?: boolean; custom_start_time?: string | null; custom_end_time?: string | null } | null,
  makeupRequest?: { to_time?: string | null } | null
): AttendanceViolation[] {
  const violations: AttendanceViolation[] = []

  if (!shift) return violations

  const shiftStart = specialDay?.custom_start_time?.slice(0, 5) || shift.start_time?.slice(0, 5)
  const shiftEnd = specialDay?.custom_end_time?.slice(0, 5) || shift.end_time?.slice(0, 5)
  const breakStart = shift.break_start?.slice(0, 5) || "12:00"
  const breakEnd = shift.break_end?.slice(0, 5) || "13:00"

  if (!shiftStart || !shiftEnd) return violations

  // Adjust effectiveShiftEnd based on makeup request (matching backend logic in violations.ts lines 195-199)
  let effectiveShiftEnd = shiftEnd
  if (makeupRequest?.to_time) {
    const makeupEnd = makeupRequest.to_time.slice(0, 5)
    if (makeupEnd > effectiveShiftEnd) {
      effectiveShiftEnd = makeupEnd
    }
  }

  // Check late arrival (bỏ qua nếu ngày đặc biệt cho phép đi muộn)
  if (checkInTime && !specialDay?.allow_late_arrival) {
    const checkIn = new Date(checkInTime)
    const checkInHHMM = `${String(checkIn.getHours()).padStart(2, "0")}:${String(checkIn.getMinutes()).padStart(2, "0")}`

    const compareTime = options?.isAfternoonOnly ? breakEnd : shiftStart
    const [shiftH, shiftM] = compareTime.split(":").map(Number)
    const [checkH, checkM] = checkInHHMM.split(":").map(Number)

    const shiftMinutes = shiftH * 60 + shiftM
    const checkMinutes = checkH * 60 + checkM
    const lateMinutes = checkMinutes - shiftMinutes

    if (lateMinutes > 0) {
      violations.push({
        type: "late",
        minutes: lateMinutes,
        message: options?.isAfternoonOnly
          ? `Đi muộn ${lateMinutes} phút (vào lúc ${checkInHHMM}, ca chiều bắt đầu ${breakEnd})`
          : `Đi muộn ${lateMinutes} phút (vào lúc ${checkInHHMM}, ca bắt đầu ${shiftStart})`,
      })
    }
  } else if (!checkInTime) {
    violations.push({
      type: "no_checkin",
      message: "Quên chấm công vào",
    })
  }

  // Check early leave (bỏ qua nếu ngày đặc biệt cho phép về sớm)
  if (checkOutTime && !specialDay?.allow_early_leave) {
    const checkOut = new Date(checkOutTime)
    const checkOutHHMM = `${String(checkOut.getHours()).padStart(2, "0")}:${String(checkOut.getMinutes()).padStart(2, "0")}`

    const compareTime = options?.isMorningOnly ? breakStart : effectiveShiftEnd
    const [shiftH, shiftM] = compareTime.split(":").map(Number)
    const [checkH, checkM] = checkOutHHMM.split(":").map(Number)

    const shiftMinutes = shiftH * 60 + shiftM
    const checkMinutes = checkH * 60 + checkM
    const earlyMinutes = shiftMinutes - checkMinutes

    if (earlyMinutes > 0) {
      violations.push({
        type: "early_leave",
        minutes: earlyMinutes,
        message: options?.isMorningOnly
          ? `Về sớm ${earlyMinutes} phút (ra lúc ${checkOutHHMM}, ca sáng kết thúc ${breakStart})`
          : `Về sớm ${earlyMinutes} phút (ra lúc ${checkOutHHMM}, ca kết thúc ${compareTime})`,
      })
    }
  } else if (!checkOutTime && checkInTime && !shift.single_check_per_day) {
    // Ca chỉ chấm công 1 lần/ngày thì không bắt buộc check-out
    violations.push({
      type: "no_checkout",
      message: "Quên chấm công ra",
    })
  }

  return violations
}

// Hàm lấy tên thứ trong tuần
function getDayOfWeekVN(date: string): string {
  const dateObj = new Date(date)
  const dayOfWeek = dateObj.getDay()
  const days = ["CN", "T2", "T3", "T4", "T5", "T6", "T7"]
  return days[dayOfWeek]
}

// Hàm kiểm tra xem ngày có phải ngày cuối tuần không
// Chủ nhật luôn nghỉ, Thứ 7 theo lịch mặc định công ty (cấu hình ở Settings) hoặc lịch riêng
function isSaturdayOff(
  date: Date,
  saturdaySchedules: SaturdaySchedule[] = [],
  saturdayConfig: SaturdayDefaultConfig = DEFAULT_SATURDAY_CONFIG
): boolean {
  // Format date để so sánh
  const dateStr = `${date.getFullYear()}-${String(date.getMonth() + 1).padStart(2, '0')}-${String(date.getDate()).padStart(2, '0')}`

  return isSaturdayOffForEmployee(dateStr, saturdaySchedules, saturdayConfig)
}

function isWeekend(
  date: Date,
  saturdaySchedules: SaturdaySchedule[] = [],
  saturdayConfig: SaturdayDefaultConfig = DEFAULT_SATURDAY_CONFIG
): boolean {
  const day = date.getDay()
  // Chủ nhật luôn nghỉ
  if (day === 0) return true
  // Thứ 7 theo lịch mặc định hoặc lịch tùy chỉnh
  if (day === 6) return isSaturdayOff(date, saturdaySchedules, saturdayConfig)
  return false
}

// Hàm tạo danh sách ngày làm việc trong khoảng thời gian
function generateWorkingDays(fromDate: Date, toDate: Date): string[] {
  const days: string[] = []
  const current = new Date(fromDate.getFullYear(), fromDate.getMonth(), fromDate.getDate())
  const end = new Date(toDate.getFullYear(), toDate.getMonth(), toDate.getDate())

  while (current <= end) {
    // Format ngày theo YYYY-MM-DD
    const year = current.getFullYear()
    const month = String(current.getMonth() + 1).padStart(2, '0')
    const day = String(current.getDate()).padStart(2, '0')
    days.push(`${year}-${month}-${day}`)
    current.setDate(current.getDate() + 1)
  }

  return days
}

// Gộp nhiều log chấm công trùng ngày thành 1 (giờ vào sớm nhất + giờ ra muộn nhất)
// Tránh trường hợp DB có nhiều bản ghi cùng ngày (VD import + manual) khiến .find() chọn nhầm log
function getMergedLogForDate(logs: AttendanceLog[], date: string): AttendanceLog | undefined {
  const dayLogs = logs.filter(
    (l) => l.check_in?.startsWith(date) || l.check_out?.startsWith(date)
  )
  if (dayLogs.length === 0) return undefined
  if (dayLogs.length === 1) return dayLogs[0]

  let earliestIn: string | null = null
  let latestOut: string | null = null
  for (const l of dayLogs) {
    if (l.check_in && (!earliestIn || l.check_in < earliestIn)) earliestIn = l.check_in
    if (l.check_out && (!latestOut || l.check_out > latestOut)) latestOut = l.check_out
  }
  // Bản đại diện để giữ id/source/note khi chỉnh sửa: ưu tiên bản chứa giờ vào sớm nhất
  const rep =
    dayLogs.find((l) => l.check_in === earliestIn) ||
    dayLogs.find((l) => l.check_in) ||
    dayLogs[0]
  return { ...rep, check_in: earliestIn, check_out: latestOut }
}

// Hàm kiểm tra xem ngày có phiếu nghỉ được duyệt không
function getLeaveRequestForDate(date: string, leaveRequests: EmployeeRequestWithRelations[]) {
  return leaveRequests.find((req) => {
    if (!req.from_date || !req.to_date) return false
    return date >= req.from_date && date <= req.to_date
  })
}

// Phiếu đi muộn/về sớm làm bù đã duyệt cho ngày
function getLateEarlyMakeupForDate(
  date: string,
  employeeId: string | undefined,
  leaveRequests: EmployeeRequestWithRelations[]
): EmployeeRequestWithRelations | null {
  if (!employeeId) return null
  const req = leaveRequests.find(
    (r) =>
      r.employee_id === employeeId &&
      r.status === "approved" &&
      (r.request_type as { code?: string })?.code === "late_early_makeup" &&
      r.request_date === date &&
      r.to_time
  )
  return req || null
}

// Hàm kiểm tra xem ngày có phải ngày lễ không
function getHolidayForDate(date: string, holidays: Holiday[]): Holiday | undefined {
  return holidays.find((h) => h.holiday_date === date)
}

// Ngày nghỉ theo lịch (CN / T7 nghỉ / lễ / nghỉ công ty) mà nhân viên đi làm theo phiếu tăng ca đã duyệt.
// Đây là tăng ca thuần: không xét nửa ngày, đi muộn, về sớm theo ca thường (khớp với cách tính lương).
function isOvertimeOnOffDay(
  date: string,
  employeeId: string | undefined,
  leaveRequests: EmployeeRequestWithRelations[],
  holiday: Holiday | undefined,
  specialDay: SpecialWorkDayWithEmployees | undefined,
  saturdaySchedules: SaturdaySchedule[],
  saturdayConfig: SaturdayDefaultConfig
): boolean {
  if (!employeeId) return false
  const isOffDay =
    !!holiday ||
    !!specialDay?.is_company_holiday ||
    (!specialDay?.is_makeup_workday && isWeekend(new Date(date), saturdaySchedules, saturdayConfig))
  if (!isOffDay) return false
  return leaveRequests.some(
    (r) =>
      r.employee_id === employeeId &&
      r.status === "approved" &&
      (r.request_type as { code?: string })?.code === "overtime" &&
      r.request_date === date
  )
}

// Hàm kiểm tra xem ngày có phải ngày đặc biệt không
// Nếu là ngày nghỉ công ty và có chọn nhân viên cụ thể, chỉ trả về nếu nhân viên nằm trong danh sách
function getSpecialDayForDate(
  date: string, 
  specialDays: SpecialWorkDayWithEmployees[], 
  employeeId?: string
): SpecialWorkDayWithEmployees | undefined {
  const day = specialDays.find((s) => s.work_date === date)
  if (!day) return undefined
  
  // Nếu có chọn nhân viên cụ thể, kiểm tra xem nhân viên có trong danh sách không
  if (day.assigned_employees && day.assigned_employees.length > 0) {
    const isAssigned = day.assigned_employees.some(ae => ae.employee_id === employeeId)
    if (!isAssigned) return undefined
  }
  
  return day
}

interface AttendancePanelProps {
  attendanceLogs: AttendanceLog[]
  shift?: WorkShift | null
  leaveRequests?: EmployeeRequestWithRelations[]
  officialDate?: string | null
  holidays?: Holiday[]
  specialDays?: SpecialWorkDayWithEmployees[]
  saturdaySchedules?: SaturdaySchedule[]
  employeeId?: string
  /** Cho phép HR/Admin chỉnh sửa chấm công thủ công */
  editable?: boolean
}

// Tạm ẩn phần chấm công hôm nay - có thể bật lại sau
const SHOW_TODAY_CHECKIN = false

export function AttendancePanel({ attendanceLogs, shift, leaveRequests = [], officialDate = null, holidays = [], specialDays = [], saturdaySchedules = [], employeeId, editable = false }: AttendancePanelProps) {
  const router = useRouter()
  const [loading, setLoading] = useState<"checkin" | "checkout" | null>(null)
  const [error, setError] = useState<string | null>(null)
  const [currentTime, setCurrentTime] = useState(new Date())
  const saturdayConfig = useSaturdayConfig()

  // Chỉnh sửa chấm công thủ công (HR/Admin)
  const [editRow, setEditRow] = useState<{ date: string; log: AttendanceLog | null } | null>(null)
  const [editIn, setEditIn] = useState("")
  const [editOut, setEditOut] = useState("")
  const [editNote, setEditNote] = useState("")
  const [savingEdit, setSavingEdit] = useState(false)

  const openEdit = (date: string, log: AttendanceLog | null) => {
    setEditRow({ date, log })
    setEditIn(log?.check_in ? formatTimeVN(log.check_in) : "")
    setEditOut(log?.check_out ? formatTimeVN(log.check_out) : "")
    setEditNote(log?.note || "")
  }

  const saveEdit = async () => {
    if (!editRow || !employeeId) return
    setSavingEdit(true)
    const res = await upsertAttendanceLog({
      id: editRow.log?.id,
      employee_id: employeeId,
      date: editRow.date,
      check_in_time: editIn || null,
      check_out_time: editOut || null,
      note: editNote || null,
    })
    setSavingEdit(false)
    if (res.success) {
      toast.success("Đã lưu chấm công")
      setEditRow(null)
      router.refresh()
    } else {
      toast.error(res.error || "Không thể lưu")
    }
  }

  const deleteEdit = async () => {
    if (!editRow?.log) return
    setSavingEdit(true)
    const res = await deleteAttendanceLog(editRow.log.id)
    setSavingEdit(false)
    if (res.success) {
      toast.success("Đã xóa bản ghi chấm công")
      setEditRow(null)
      router.refresh()
    } else {
      toast.error(res.error || "Không thể xóa")
    }
  }

  // Bộ lọc lịch sử chấm công
  const currentDate = new Date()
  const [filterMonth, setFilterMonth] = useState<string>((currentDate.getMonth() + 1).toString())
  const [filterYear, setFilterYear] = useState<string>(currentDate.getFullYear().toString())
  const [filterStatus, setFilterStatus] = useState<string>("all")

  // Cập nhật giờ mỗi giây
  useEffect(() => {
    const timer = setInterval(() => setCurrentTime(new Date()), 1000)
    return () => clearInterval(timer)
  }, [])

  const today = getTodayVN()
  // Ca áp dụng hôm nay (ca hết hiệu lực → ca gốc). Từng ngày chấm công dùng resolveShiftForDate riêng.
  const todayShift = resolveShiftForDate(shift, today)
  const todayLog = attendanceLogs.find((log) => log.check_in?.startsWith(today))

  const hasCheckedIn = !!todayLog
  const hasCheckedOut = !!todayLog?.check_out

  // Lọc dữ liệu chấm công
  const filteredLogs = useMemo(() => {
    return attendanceLogs.filter((log) => {
      // Lấy date từ check_in hoặc check_out (trường hợp check_in null - quên chấm công vào)
      const dateSource = log.check_in || log.check_out
      if (!dateSource) return false

      const logDate = new Date(dateSource)
      const logMonth = logDate.getMonth() + 1
      const logYear = logDate.getFullYear()

      // Lọc theo tháng/năm
      if (filterMonth !== "all" && logMonth !== parseInt(filterMonth)) return false
      if (filterYear !== "all" && logYear !== parseInt(filterYear)) return false

      // Lọc theo trạng thái
      if (filterStatus !== "all") {
        const dateStr = dateSource.split("T")[0]
        const sd = getSpecialDayForDate(dateStr, specialDays, employeeId)
        const makeup = employeeId ? getLateEarlyMakeupForDate(dateStr, employeeId, leaveRequests) : null
        const deficitMakeup = employeeId ? findLateEarlyMakeupForDeficitDate(dateStr, employeeId, leaveRequests) : null
        // Tăng ca vào ngày nghỉ theo lịch -> không xét vi phạm theo ca thường
        const overtimeOnOffDay = isOvertimeOnOffDay(dateStr, employeeId, leaveRequests, getHolidayForDate(dateStr, holidays), sd, saturdaySchedules, saturdayConfig)
        const violations = overtimeOnOffDay ? [] : checkViolations(log.check_in, log.check_out, resolveShiftForDate(shift, toDateStringVN(dateSource)), undefined, sd, makeup)
        const hasViolation = violations.length > 0
        const isLate = violations.some((v) => v.type === "late")
        const isEarlyLeave = violations.some((v) => v.type === "early_leave")
        const noCheckIn = violations.some((v) => v.type === "no_checkin")
        const noCheckOut = violations.some((v) => v.type === "no_checkout")
        const hasOnlyTimeViolation = (isLate || isEarlyLeave) && !noCheckIn && !noCheckOut
        let madeUp = false
        if (makeup?.to_time && log.check_out && hasOnlyTimeViolation) {
          const toTime = makeup.to_time.slice(0, 5)
          const [toH, toM] = toTime.split(":").map(Number)
          const toMinutes = toH * 60 + toM
          const outDate = new Date(log.check_out)
          const outMinutes = outDate.getHours() * 60 + outDate.getMinutes()
          madeUp = outMinutes >= toMinutes
        }
        const deficitMadeUp = !!deficitMakeup && hasOnlyTimeViolation
        const effectiveViolation = hasViolation && !madeUp && !deficitMadeUp

        if (filterStatus === "violation" && !effectiveViolation) return false
        if (filterStatus === "complete" && (effectiveViolation || !log.check_out)) return false
        if (filterStatus === "incomplete" && log.check_out) return false
      }

      return true
    })
  }, [attendanceLogs, filterMonth, filterYear, filterStatus, shift, specialDays, employeeId, leaveRequests, holidays, saturdaySchedules, saturdayConfig])

  // Tính toán trạng thái quỹ phép cho từng ngày
  const leaveUsageMap = useMemo(() => {
    const map = new Map<string, "ok" | "exceeded">()
    if (!officialDate) return map

    // Nhóm annual leave requests theo năm
    const requestsByYear = new Map<number, typeof leaveRequests>()

    leaveRequests.forEach(req => {
      // Chỉ xét annual leave và đã duyệt
      // Note: logic cũ check code annual_leave hoặc deduct_leave_balance. Assuming "annual_leave" code mostly.
      // Hoặc check req.request_type.deduct_leave_balance
      if (req.status !== 'approved') return
      if (req.request_type?.code !== 'annual_leave' && !req.request_type?.deduct_leave_balance) return

      const year = new Date(req.from_date || req.request_date || "").getFullYear()
      if (!year) return

      const list = requestsByYear.get(year) || []
      list.push(req)
      requestsByYear.set(year, list)
    })

    // Xử lý từng năm
    requestsByYear.forEach((requests, year) => {
      const entitlement = calculateLeaveEntitlement(officialDate, year)
      let used = 0

      // Sort requests by date
      requests.sort((a, b) => (a.from_date || "").localeCompare(b.from_date || ""))

      requests.forEach(req => {
        const from = req.from_date || req.request_date
        const to = req.to_date || req.request_date
        if (!from) return

        // Calculate days for this request
        // We need simpler logic to just assign status to DATES.
        // If a request spans multiple days, we iterate them.

        const days = calculateLeaveDays(
          req.from_date,
          req.to_date,
          req.from_time,
          req.to_time,
          {
            requires_date_range: req.request_type?.requires_date_range,
            requires_single_date: req.request_type?.requires_single_date
          }
        )

        // Check current usage BEFORE adding (or AFTER? usually consecutive days matter)
        // If current used < entitlement, but used + days > entitlement => some days ok, some exceeded.

        // Let's iterate day by day for this request to be precise
        const current = new Date(from)
        const end = new Date(to || from)

        // Is this a partial day request?
        const isPartial = days < 1
        const dailyCost = isPartial ? days : 1
        // Note: If multi-day request has times (partial start/end), it's complex.
        // Simplified: Multi-day usually full days. Single day can be partial.

        while (current <= end) {
          const dateStr = `${current.getFullYear()}-${String(current.getMonth() + 1).padStart(2, '0')}-${String(current.getDate()).padStart(2, '0')}`

          // Add cost
          used += dailyCost

          if (used > entitlement) {
            map.set(dateStr, "exceeded")
          } else {
            map.set(dateStr, "ok")
          }

          current.setDate(current.getDate() + 1)
        }
      })
    })

    return map
  }, [leaveRequests, officialDate])

  // Tạo danh sách ngày làm việc kết hợp với attendance logs
  const workingDaysWithAttendance = useMemo(() => {
    // Xác định khoảng thời gian cần hiển thị
    const now = new Date()
    let startDate: Date
    let endDate: Date = now

    if (filterMonth !== "all" && filterYear !== "all") {
      const year = parseInt(filterYear)
      const month = parseInt(filterMonth)
      startDate = new Date(year, month - 1, 1)
      endDate = new Date(year, month, 0) // Ngày cuối tháng
    } else if (filterYear !== "all") {
      const year = parseInt(filterYear)
      startDate = new Date(year, 0, 1)
      endDate = new Date(year, 11, 31)
    } else {
      // Mặc định hiển thị 30 ngày gần nhất
      startDate = new Date(now)
      startDate.setDate(startDate.getDate() - 30)
    }

    // Tạo danh sách ngày làm việc
    const workingDays = generateWorkingDays(startDate, endDate)

    // Kết hợp với attendance logs
    const combined = workingDays.map((date) => {
      // Tìm log theo check_in hoặc check_out (trường hợp check_in null - quên chấm công vào)
      // Gộp nếu có nhiều bản ghi trùng ngày để không bỏ sót giờ vào/ra
      const log = getMergedLogForDate(filteredLogs, date)
      const leaveRequest = getLeaveRequestForDate(date, leaveRequests)
      const holiday = getHolidayForDate(date, holidays)
      const specialDay = getSpecialDayForDate(date, specialDays, employeeId)

      return {
        date,
        log,
        leaveRequest,
        holiday,
        specialDay,
      }
    })

    // Lọc theo trạng thái
    const filtered = combined.filter(({ date, log, leaveRequest, holiday, specialDay }) => {
      if (filterStatus === "all") return true

      const dateObj = new Date(date)
      // Ngày làm bù của công ty là ngày làm việc kể cả rơi vào CN/T7
      const isWeekendDay = !specialDay?.is_makeup_workday && isWeekend(dateObj, saturdaySchedules, saturdayConfig)
      const hasApprovedLeave = !!leaveRequest
      const isHolidayDay = !!holiday
      const isCompanyHoliday = specialDay?.is_company_holiday

      // Nếu filter "Hoàn thành", loại bỏ ngày nghỉ
      if (filterStatus === "complete") {
        // Loại bỏ ngày lễ, cuối tuần, ngày nghỉ công ty
        if (isHolidayDay || isWeekendDay || isCompanyHoliday) return false
        // Loại bỏ ngày có phiếu nghỉ được duyệt (nghỉ cả ngày)
        if (hasApprovedLeave && !log) return false
        // Chỉ hiển thị ngày có checkout và không có vi phạm
        const makeup = employeeId ? getLateEarlyMakeupForDate(date, employeeId, leaveRequests) : null
        const violations = log ? checkViolations(log.check_in, log.check_out, resolveShiftForDate(shift, date), undefined, specialDay, makeup) : []
        return log && log.check_out && violations.length === 0
      }

      // Logic lọc khác giữ nguyên
      if (filterStatus === "incomplete") {
        return log && !log.check_out
      }

      if (filterStatus === "violation") {
        const makeup = employeeId ? getLateEarlyMakeupForDate(date, employeeId, leaveRequests) : null
        const deficitMakeup = employeeId ? findLateEarlyMakeupForDeficitDate(date, employeeId, leaveRequests) : null
        // Tăng ca vào ngày nghỉ theo lịch -> không xét vi phạm theo ca thường
        if (isOvertimeOnOffDay(date, employeeId, leaveRequests, holiday, specialDay, saturdaySchedules, saturdayConfig)) return false
        const violations = log ? checkViolations(log.check_in, log.check_out, resolveShiftForDate(shift, date), undefined, specialDay, makeup) : []
        // Ngày thiếu công gốc đã có phiếu làm bù -> không còn là vi phạm
        if (deficitMakeup && violations.length > 0 && violations.every((v) => v.type === "late" || v.type === "early_leave")) {
          return false
        }
        return violations.length > 0
      }

      return true
    })

    // Sắp xếp theo ngày giảm dần
    return filtered.reverse()
  }, [filteredLogs, filterMonth, filterYear, leaveRequests, holidays, specialDays, saturdaySchedules, filterStatus, shift, employeeId, saturdayConfig])

  const {
    paginatedData: paginatedAttendance,
    currentPage,
    totalPages,
    pageSize,
    totalItems: totalAttendance,
    setPage,
    setPageSize,
  } = usePagination(workingDaysWithAttendance, 50)

  useEffect(() => {
    setPage(1)
  }, [filterMonth, filterYear, filterStatus, setPage])

  // Lấy danh sách năm từ dữ liệu
  const availableYears = useMemo(() => {
    const years = new Set<number>()
    attendanceLogs.forEach((log) => {
      if (log.check_in) {
        years.add(new Date(log.check_in).getFullYear())
      }
    })
    return Array.from(years).sort((a, b) => b - a)
  }, [attendanceLogs])

  const handleCheckIn = async () => {
    setLoading("checkin")
    setError(null)
    const result = await checkIn()
    if (!result.success) {
      setError(result.error || "Không thể chấm công vào")
    }
    setLoading(null)
  }

  const handleCheckOut = async () => {
    setLoading("checkout")
    setError(null)
    const result = await checkOut()
    if (!result.success) {
      setError(result.error || "Không thể chấm công ra")
    }
    setLoading(null)
  }

  const getStatusDisplay = () => {
    if (!hasCheckedIn) {
      return {
        icon: <XCircle className="h-5 w-5 text-red-500" />,
        text: "Chưa chấm công vào",
        color: "text-red-600",
      }
    }
    if (hasCheckedIn && !hasCheckedOut) {
      return {
        icon: <Timer className="h-5 w-5 text-blue-500" />,
        text: `Đã vào lúc ${formatTimeVN(todayLog?.check_in)}`,
        color: "text-blue-600",
      }
    }
    return {
      icon: <CheckCircle2 className="h-5 w-5 text-green-500" />,
      text: `Hoàn thành - Ra lúc ${formatTimeVN(todayLog?.check_out)}`,
      color: "text-green-600",
    }
  }

  const status = getStatusDisplay()

  return (
    <div className="space-y-6">
      {/* Card chấm công hôm nay - Tạm ẩn */}
      {SHOW_TODAY_CHECKIN && (
        <Card>
          <CardHeader>
            <CardTitle className="flex items-center gap-2">
              <Clock className="h-5 w-5" />
              Chấm công hôm nay
            </CardTitle>
            <CardDescription>
              {formatDateVN(new Date().toISOString())}
            </CardDescription>
          </CardHeader>
          <CardContent className="space-y-4">
            {/* Giờ hiện tại & Ca làm */}
            <div className="flex flex-col sm:flex-row gap-4 justify-between items-start sm:items-center p-4 bg-muted/50 rounded-lg">
              <div>
                <p className="text-sm text-muted-foreground">Giờ hiện tại (Việt Nam)</p>
                <p className="text-2xl font-bold">
                  {formatCurrentTimeVN(currentTime)}
                </p>
              </div>
              {todayShift && (
                <div className="text-right">
                  <p className="text-sm text-muted-foreground">Ca làm việc</p>
                  <p className="font-medium">{todayShift.name}</p>
                  <p className="text-sm text-muted-foreground">
                    {todayShift.start_time.slice(0, 5)} - {todayShift.end_time.slice(0, 5)}
                  </p>
                </div>
              )}
            </div>

            {/* Trạng thái */}
            <div className={`flex items-center gap-2 ${status.color}`}>
              {status.icon}
              <span className="font-medium">{status.text}</span>
            </div>

            {/* Nút chấm công */}
            <div className="flex gap-4">
              <Button
                onClick={handleCheckIn}
                disabled={hasCheckedIn || loading === "checkin"}
                className="gap-2"
                size="lg"
              >
                <LogIn className="h-4 w-4" />
                {loading === "checkin" ? "Đang xử lý..." : "Vào làm"}
              </Button>
              <Button
                onClick={handleCheckOut}
                disabled={!hasCheckedIn || hasCheckedOut || loading === "checkout"}
                variant="outline"
                className="gap-2"
                size="lg"
              >
                <LogOut className="h-4 w-4" />
                {loading === "checkout" ? "Đang xử lý..." : "Ra về"}
              </Button>
            </div>

            {error && (
              <p className="text-sm text-destructive">{error}</p>
            )}

            {/* Tóm tắt hôm nay */}
            {todayLog && (
              <div className="flex gap-6 pt-2 border-t">
                <div>
                  <p className="text-sm text-muted-foreground">Giờ vào</p>
                  <p className="font-medium">{formatTimeVN(todayLog.check_in)}</p>
                </div>
                <div>
                  <p className="text-sm text-muted-foreground">Giờ ra</p>
                  <p className="font-medium">{formatTimeVN(todayLog.check_out)}</p>
                </div>
              </div>
            )}
          </CardContent>
        </Card>
      )}

      {/* Lịch sử chấm công */}
      <Card>
        <CardHeader>
          <CardTitle>Lịch sử chấm công</CardTitle>
          <CardDescription>Vi phạm được đánh dấu màu đỏ</CardDescription>
        </CardHeader>
        <CardContent className="space-y-4">
          {/* Bộ lọc */}
          <div className="flex flex-wrap gap-3 items-center p-3 bg-muted/50 rounded-lg">
            <Filter className="h-4 w-4 text-muted-foreground" />
            <div className="flex items-center gap-2">
              <span className="text-sm text-muted-foreground">Tháng:</span>
              <Select value={filterMonth} onValueChange={setFilterMonth}>
                <SelectTrigger className="w-[110px]">
                  <SelectValue />
                </SelectTrigger>
                <SelectContent>
                  <SelectItem value="all">Tất cả</SelectItem>
                  {Array.from({ length: 12 }, (_, i) => (
                    <SelectItem key={i + 1} value={(i + 1).toString()}>
                      Tháng {i + 1}
                    </SelectItem>
                  ))}
                </SelectContent>
              </Select>
            </div>
            <div className="flex items-center gap-2">
              <span className="text-sm text-muted-foreground">Năm:</span>
              <Select value={filterYear} onValueChange={setFilterYear}>
                <SelectTrigger className="w-[100px]">
                  <SelectValue />
                </SelectTrigger>
                <SelectContent>
                  <SelectItem value="all">Tất cả</SelectItem>
                  {availableYears.map((year) => (
                    <SelectItem key={year} value={year.toString()}>
                      {year}
                    </SelectItem>
                  ))}
                </SelectContent>
              </Select>
            </div>
            <div className="flex items-center gap-2">
              <span className="text-sm text-muted-foreground">Trạng thái:</span>
              <Select value={filterStatus} onValueChange={setFilterStatus}>
                <SelectTrigger className="w-[140px]">
                  <SelectValue />
                </SelectTrigger>
                <SelectContent>
                  <SelectItem value="all">Tất cả</SelectItem>
                  <SelectItem value="complete">Hoàn thành</SelectItem>
                  <SelectItem value="incomplete">Chưa ra</SelectItem>
                  <SelectItem value="violation">Vi phạm</SelectItem>
                </SelectContent>
              </Select>
            </div>
            <span className="text-sm text-muted-foreground ml-auto">
              {totalAttendance} bản ghi
            </span>
          </div>

          <TooltipProvider>
            <Table>
              <TableHeader>
                <TableRow>
                  <TableHead>Ngày</TableHead>
                  <TableHead>Thứ</TableHead>
                  <TableHead>Giờ vào</TableHead>
                  <TableHead>Giờ ra</TableHead>
                  <TableHead>Nguồn</TableHead>
                  <TableHead>Trạng thái</TableHead>
                  {editable && <TableHead className="text-right">Thao tác</TableHead>}
                </TableRow>
              </TableHeader>
              <TableBody>
                {paginatedAttendance.length === 0 ? (
                  <TableRow>
                    <TableCell colSpan={editable ? 7 : 6} className="text-center text-muted-foreground">
                      Không có dữ liệu chấm công
                    </TableCell>
                  </TableRow>
                ) : (
                  paginatedAttendance.map(({ date, log, leaveRequest, holiday, specialDay }) => {
                    const dayShift = resolveShiftForDate(shift, date)
                    // Kiểm tra nếu là làm nửa ngày
                    let isHalfDayWork = false
                    let isAfternoonOnly = false // Nghỉ buổi sáng, làm buổi chiều
                    let isMorningOnly = false // Làm buổi sáng, nghỉ buổi chiều
                    
                    // Ưu tiên: Kiểm tra phiếu nghỉ nửa ngày trước
                    if (leaveRequest && leaveRequest.from_time && leaveRequest.to_time) {
                      // Có phiếu nghỉ nửa ngày
                      isHalfDayWork = true
                      
                      // Xác định nghỉ buổi nào dựa vào thời gian trong phiếu
                      const fromTime = leaveRequest.from_time.slice(0, 5)
                      const toTime = leaveRequest.to_time.slice(0, 5)
                      const [fromH, fromM] = fromTime.split(":").map(Number)
                      const [toH, toM] = toTime.split(":").map(Number)
                      const fromMinutes = fromH * 60 + fromM
                      const toMinutes = toH * 60 + toM
                      
                      // Nếu nghỉ từ sáng đến trưa (ví dụ: 08:00-12:00) → nghỉ buổi sáng
                      if (fromMinutes < 720 && toMinutes <= 780) { // 720 = 12:00, 780 = 13:00
                        isAfternoonOnly = true
                      }
                      // Nếu nghỉ từ trưa đến chiều (ví dụ: 13:00-17:00) → nghỉ buổi chiều
                      else if (fromMinutes >= 720 && toMinutes > 780) {
                        isMorningOnly = true
                      }
                    }
                    // Nếu không có phiếu nghỉ nửa ngày, kiểm tra dựa vào giờ check in/out
                    else if (log && log.check_in && log.check_out && dayShift) {
                      const checkInDate = new Date(log.check_in)
                      const checkOutDate = new Date(log.check_out)
                      const checkInMinutes = checkInDate.getHours() * 60 + checkInDate.getMinutes()
                      const checkOutMinutes = checkOutDate.getHours() * 60 + checkOutDate.getMinutes()

                      const breakStart = dayShift.break_start?.slice(0, 5) || "12:00"
                      const breakEnd = dayShift.break_end?.slice(0, 5) || "13:00"
                      const [bsH, bsM] = breakStart.split(":").map(Number)
                      const [beH, beM] = breakEnd.split(":").map(Number)
                      const breakStartMinutes = bsH * 60 + bsM
                      const breakEndMinutes = beH * 60 + beM

                      // Xác định giờ tan ca hiệu lực (có thể bị ghi đè bởi ngày đặc biệt)
                      const effectiveEnd = specialDay?.custom_end_time?.slice(0, 5) || dayShift.end_time?.slice(0, 5) || "17:00"
                      const [seH, seM] = effectiveEnd.split(":").map(Number)
                      const shiftEndMinutes = seH * 60 + seM

                      if (checkOutMinutes >= shiftEndMinutes) {
                        // Checkout sau hoặc đúng giờ tan ca hiệu lực → full day
                        isHalfDayWork = false
                      }
                      // Trường hợp 1: Nghỉ buổi chiều - check in trước nghỉ trưa và check out trong/trước nghỉ trưa
                      else if (checkInMinutes < breakStartMinutes && checkOutMinutes <= breakEndMinutes && shiftEndMinutes > breakEndMinutes) {
                        isHalfDayWork = true
                        isMorningOnly = true
                      }
                      // Trường hợp 2: Nghỉ buổi sáng - check in trong giờ nghỉ trưa và check out sau giờ nghỉ trưa (làm buổi chiều)
                      else if (checkInMinutes >= breakStartMinutes && checkInMinutes <= breakEndMinutes + 15 &&
                        checkOutMinutes > breakEndMinutes) {
                        isHalfDayWork = true
                        isAfternoonOnly = true
                      }
                      // Trường hợp 3: Check in và check out đều trong giờ nghỉ trưa (hiếm gặp)
                      else if (checkInMinutes >= breakStartMinutes && checkInMinutes <= breakEndMinutes + 15 &&
                        checkOutMinutes >= breakStartMinutes && checkOutMinutes <= breakEndMinutes + 15) {
                        isHalfDayWork = true
                      }
                    }

                    // Tăng ca vào ngày nghỉ theo lịch: không xét nửa ngày / vi phạm theo ca thường
                    const overtimeOnOffDay = isOvertimeOnOffDay(date, employeeId, leaveRequests, holiday, specialDay, saturdaySchedules, saturdayConfig)
                    if (overtimeOnOffDay) {
                      isHalfDayWork = false
                      isAfternoonOnly = false
                      isMorningOnly = false
                    }

                    const makeup = employeeId ? getLateEarlyMakeupForDate(date, employeeId, leaveRequests) : null
                    // Ngày thiếu công gốc được bù bằng phiếu làm bù nộp ở ngày khác
                    const deficitMakeup = employeeId ? findLateEarlyMakeupForDeficitDate(date, employeeId, leaveRequests) : null
                    const violations = log && !overtimeOnOffDay ? checkViolations(log.check_in, log.check_out, dayShift, { isAfternoonOnly, isMorningOnly }, specialDay, makeup) : []
                    const hasViolation = violations.length > 0
                    const isLate = violations.some((v) => v.type === "late")
                    const isEarlyLeave = violations.some((v) => v.type === "early_leave")
                    const noCheckIn = violations.some((v) => v.type === "no_checkin")
                    const noCheckOut = violations.some((v) => v.type === "no_checkout")

                    // Kiểm tra phiếu đi muộn/về sớm/quên chấm công đã duyệt
                    const lateArrivalRequest = employeeId ? leaveRequests.find(
                      (r) =>
                        r.employee_id === employeeId &&
                        r.status === "approved" &&
                        (r.request_type as { code?: string })?.code === "late_arrival" &&
                        r.request_date === date
                    ) : null

                    const earlyLeaveRequest = employeeId ? leaveRequests.find(
                      (r) =>
                        r.employee_id === employeeId &&
                        r.status === "approved" &&
                        (r.request_type as { code?: string })?.code === "early_leave" &&
                        r.request_date === date
                    ) : null

                    const forgotCheckinRequest = employeeId ? leaveRequests.find(
                      (r) =>
                        r.employee_id === employeeId &&
                        r.status === "approved" &&
                        (r.request_type as { code?: string })?.code === "forgot_checkin" &&
                        r.request_date === date
                    ) : null

                    const forgotCheckoutRequest = employeeId ? leaveRequests.find(
                      (r) =>
                        r.employee_id === employeeId &&
                        r.status === "approved" &&
                        (r.request_type as { code?: string })?.code === "forgot_checkout" &&
                        r.request_date === date
                    ) : null

                    // Phiếu Tăng ca (hiển thị kèm khung giờ tăng ca). Có thể có nhiều phiếu cùng ngày.
                    const overtimeRequests = employeeId ? leaveRequests.filter(
                      (r) =>
                        r.employee_id === employeeId &&
                        r.status === "approved" &&
                        (r.request_type as { code?: string })?.code === "overtime" &&
                        r.request_date === date
                    ) : []

                    const overtimeEntries = overtimeRequests.flatMap((r) => {
                      const name = r.request_type?.name || "Tăng ca"
                      const slots = (r.time_slots || [])
                        .slice()
                        .sort((a, b) => (a.slot_order ?? 0) - (b.slot_order ?? 0))
                      // Ưu tiên nhiều khung giờ trong request_time_slots
                      if (slots.length > 0) {
                        return slots.map((s) => ({
                          name,
                          timeRange: `${s.from_time.slice(0, 5)} - ${s.to_time.slice(0, 5)}`,
                        }))
                      }
                      // Fallback: khung giờ đơn lưu ở from_time/to_time
                      return [{
                        name,
                        timeRange:
                          r.from_time && r.to_time
                            ? `${r.from_time.slice(0, 5)} - ${r.to_time.slice(0, 5)}`
                            : "",
                      }]
                    })

                    // Phiếu làm bù cả ngày cho ngày này (request_date = ngày đi làm bù).
                    // Mỗi phiếu có thể bù cho nhiều ngày thiếu công (linked_deficit_links).
                    const fullDayMakeupRequests = employeeId ? leaveRequests.filter(
                      (r) =>
                        r.employee_id === employeeId &&
                        r.status === "approved" &&
                        (r.request_type as { code?: string })?.code === "full_day_makeup" &&
                        r.request_date === date
                    ) : []

                    const fullDayMakeupLinks = fullDayMakeupRequests.flatMap((r) => {
                      const name = r.request_type?.name || "Làm bù cả ngày"
                      const links = getMakeupDeficitLinks(r.custom_data)
                      if (links.length === 0) {
                        return [{ name, deficitDate: null as string | null, amount: null as number | null }]
                      }
                      return links.map((link) => ({
                        name,
                        deficitDate: link.deficit_date as string | null,
                        amount: link.amount as number | null,
                      }))
                    })

                    const hasOnlyTimeViolation = (isLate || isEarlyLeave) && !noCheckIn && !noCheckOut
                    let madeUp = false
                    let madeUpTooltip = ""
                    if (makeup?.to_time && log?.check_out && hasOnlyTimeViolation) {
                      const toTime = makeup.to_time.slice(0, 5)
                      const [toH, toM] = toTime.split(":").map(Number)
                      const toMinutes = toH * 60 + toM
                      const outDate = new Date(log.check_out)
                      const outMinutes = outDate.getHours() * 60 + outDate.getMinutes()
                      if (outMinutes >= toMinutes) {
                        madeUp = true
                        madeUpTooltip = `Đã làm bù (checkout đủ giờ theo phiếu đến ${toTime})`
                      }
                    }

                    const deficitMadeUp = !!deficitMakeup && hasOnlyTimeViolation

                    // Kiểm tra xem có phiếu đi muộn/về sớm/quên chấm công được duyệt không
                    const hasApprovedLateRequest = isLate && (lateArrivalRequest || makeup || deficitMadeUp)
                    const hasApprovedEarlyRequest = isEarlyLeave && (earlyLeaveRequest || makeup || deficitMadeUp)
                    const hasApprovedForgotCheckinRequest = noCheckIn && forgotCheckinRequest
                    const hasApprovedForgotCheckoutRequest = noCheckOut && forgotCheckoutRequest
                    const hasApprovedTimeRequest = hasApprovedLateRequest || hasApprovedEarlyRequest || hasApprovedForgotCheckinRequest || hasApprovedForgotCheckoutRequest

                    // Nếu không có log chấm công
                    const hasNoAttendance = !log
                    const hasApprovedLeave = !!leaveRequest
                    const leaveTypeName = leaveRequest?.request_type?.name || "Nghỉ phép"

                    // Kiểm tra xem có phải ngày lễ không
                    const isHolidayDay = !!holiday
                    const holidayName = holiday?.name || "Nghỉ lễ"

                    // Kiểm tra xem có phải ngày nghỉ cuối tuần không
                    const dateObj = new Date(date)
                    // Ngày làm bù của công ty là ngày làm việc kể cả rơi vào CN/T7
                    const isWeekendDay = !specialDay?.is_makeup_workday && isWeekend(dateObj, saturdaySchedules, saturdayConfig)

                    // Kiểm tra ngày tương lai
                    const isFutureDate = dateObj > new Date()

                    return (
                      <TableRow
                        key={date}
                        className={
                          isHalfDayWork
                            ? "bg-yellow-50"
                            : (hasViolation && !madeUp && !deficitMadeUp) || (hasNoAttendance && !hasApprovedLeave && !isWeekendDay && !isHolidayDay && !isFutureDate)
                              ? "bg-red-50"
                              : ""
                        }
                      >
                        <TableCell>{formatDateVN(date)}</TableCell>
                        <TableCell>
                          <Badge variant="outline" className="font-mono">
                            {getDayOfWeekVN(date)}
                          </Badge>
                          {specialDay?.is_makeup_workday && (
                            <Tooltip>
                              <TooltipTrigger>
                                <Badge variant="outline" className="ml-1 text-xs bg-amber-50 text-amber-700">
                                  Làm bù
                                </Badge>
                              </TooltipTrigger>
                              <TooltipContent>{specialDay.reason}</TooltipContent>
                            </Tooltip>
                          )}
                        </TableCell>
                        <TableCell>
                          {hasNoAttendance ? (
                            <span className="text-muted-foreground">-</span>
                          ) : noCheckIn ? (
                            <Tooltip>
                              <TooltipTrigger>
                                <Badge variant="destructive" className="gap-1">
                                  <AlertTriangle className="h-3 w-3" />
                                  Thiếu
                                </Badge>
                              </TooltipTrigger>
                              <TooltipContent>Quên chấm công vào</TooltipContent>
                            </Tooltip>
                          ) : isHalfDayWork ? (
                            <span className="text-yellow-600 font-medium">{formatTimeVN(log.check_in)}</span>
                          ) : isLate ? (
                            <Tooltip>
                              <TooltipTrigger>
                                <span className="text-red-600 font-medium">
                                  {formatTimeVN(log.check_in)}
                                  <AlertTriangle className="h-3 w-3 inline ml-1" />
                                </span>
                              </TooltipTrigger>
                              <TooltipContent>
                                {violations.find((v) => v.type === "late")?.message}
                              </TooltipContent>
                            </Tooltip>
                          ) : (
                            <span className="text-green-600">{formatTimeVN(log.check_in)}</span>
                          )}
                        </TableCell>
                        <TableCell>
                          {hasNoAttendance ? (
                            <span className="text-muted-foreground">-</span>
                          ) : noCheckOut ? (
                            <Tooltip>
                              <TooltipTrigger>
                                <Badge variant="destructive" className="gap-1">
                                  <AlertTriangle className="h-3 w-3" />
                                  Thiếu
                                </Badge>
                              </TooltipTrigger>
                              <TooltipContent>Quên chấm công ra</TooltipContent>
                            </Tooltip>
                          ) : isHalfDayWork ? (
                            <span className="text-yellow-600 font-medium">{formatTimeVN(log.check_out)}</span>
                          ) : isEarlyLeave ? (
                            <Tooltip>
                              <TooltipTrigger>
                                <span className="text-red-600 font-medium">
                                  {formatTimeVN(log.check_out)}
                                  <AlertTriangle className="h-3 w-3 inline ml-1" />
                                </span>
                              </TooltipTrigger>
                              <TooltipContent>
                                {violations.find((v) => v.type === "early_leave")?.message}
                              </TooltipContent>
                            </Tooltip>
                          ) : log.check_out ? (
                            <span className="text-green-600">{formatTimeVN(log.check_out)}</span>
                          ) : (
                            <span className="text-muted-foreground">-</span>
                          )}
                        </TableCell>
                        <TableCell>
                          {log ? (
                            <Badge variant="outline">{formatSourceVN(log.source)}</Badge>
                          ) : (
                            <span className="text-muted-foreground">-</span>
                          )}
                        </TableCell>
                        <TableCell>
                          <div className="flex flex-col items-start gap-1">
                          {hasNoAttendance ? (
                            specialDay?.is_company_holiday ? (
                              <Tooltip>
                                <TooltipTrigger>
                                  <Badge className="bg-purple-100 text-purple-800 gap-1">
                                    <Calendar className="h-3 w-3" />
                                    Ngày nghỉ công ty
                                  </Badge>
                                </TooltipTrigger>
                                <TooltipContent>{specialDay.reason}</TooltipContent>
                              </Tooltip>
                            ) : isHolidayDay ? (
                              <Tooltip>
                                <TooltipTrigger>
                                  <Badge className="bg-purple-100 text-purple-800 gap-1">
                                    <Calendar className="h-3 w-3" />
                                    Nghỉ lễ
                                  </Badge>
                                </TooltipTrigger>
                                <TooltipContent>{holidayName}</TooltipContent>
                              </Tooltip>
                            ) : isWeekendDay ? (
                              <Badge variant="secondary" className="bg-gray-100 text-gray-700">
                                Ngày nghỉ
                              </Badge>
                            ) : hasApprovedLeave ? (
                              <Badge className={
                                leaveUsageMap.get(date) === "exceeded"
                                  ? "bg-red-100 text-red-800 gap-1"
                                  : "bg-blue-100 text-blue-800 gap-1"
                              }>
                                <Calendar className="h-3 w-3" />
                                {leaveUsageMap.get(date) === "exceeded" ? "Quỹ phép hết" : leaveTypeName}
                              </Badge>
                            ) : dateObj > new Date() ? (
                              // Ngày tương lai - không hiển thị gì
                              <span className="text-muted-foreground">-</span>
                            ) : (
                              <Badge variant="destructive" className="gap-1">
                                <AlertTriangle className="h-3 w-3" />
                                Nghỉ không phép
                              </Badge>
                            )
                          ) : isHalfDayWork ? (
                            hasApprovedLeave ? (
                              <Badge className={
                                leaveUsageMap.get(date) === "exceeded"
                                  ? "bg-red-100 text-red-800 gap-1"
                                  : "bg-yellow-100 text-yellow-800 gap-1"
                              }>
                                <Calendar className="h-3 w-3" />
                                {leaveUsageMap.get(date) === "exceeded" 
                                  ? "Quỹ phép hết" 
                                  : leaveTypeName === "Nghỉ phép năm" 
                                    ? "Nghỉ nửa ngày phép năm"
                                    : leaveTypeName === "Nghỉ không phép"
                                      ? "Nghỉ không phép nửa ngày"
                                      : `${leaveTypeName} (nửa ngày)`
                                }
                              </Badge>
                            ) : (
                              <Badge className="bg-yellow-100 text-yellow-800 gap-1">
                                <AlertTriangle className="h-3 w-3" />
                                Nghỉ không phép nửa ngày
                              </Badge>
                            )
                          ) : hasApprovedTimeRequest ? (
                            // Có phiếu đi muộn/về sớm/quên chấm công được duyệt
                            <Badge className="bg-blue-100 text-blue-800 gap-1">
                              <Calendar className="h-3 w-3" />
                              {forgotCheckinRequest?.request_type?.name || 
                               forgotCheckoutRequest?.request_type?.name || 
                               lateArrivalRequest?.request_type?.name || 
                               earlyLeaveRequest?.request_type?.name || 
                               makeup?.request_type?.name || 
                               deficitMakeup?.request_type?.name || 
                               "Có phiếu"}
                            </Badge>
                          ) : madeUp ? (
                            <Tooltip>
                              <TooltipTrigger asChild>
                                <Badge className="bg-green-100 text-green-800">Hoàn thành</Badge>
                              </TooltipTrigger>
                              <TooltipContent>{madeUpTooltip}</TooltipContent>
                            </Tooltip>
                          ) : hasViolation ? (
                            <Tooltip>
                              <TooltipTrigger>
                                <Badge variant="destructive" className="gap-1">
                                  <AlertTriangle className="h-3 w-3" />
                                  Vi phạm
                                </Badge>
                              </TooltipTrigger>
                              <TooltipContent>
                                <ul className="text-xs">
                                  {violations.map((v, i) => (
                                    <li key={i}>• {v.message}</li>
                                  ))}
                                </ul>
                              </TooltipContent>
                            </Tooltip>
                          ) : log.check_out ? (
                            <Badge className="bg-green-100 text-green-800">Hoàn thành</Badge>
                          ) : (
                            <Badge variant="secondary">Chưa ra</Badge>
                          )}
                          {overtimeEntries.map((o, i) => (
                            <Tooltip key={`ot-${i}`}>
                              <TooltipTrigger asChild>
                                <Badge className="bg-indigo-100 text-indigo-800 gap-1">
                                  <Clock className="h-3 w-3" />
                                  {o.name}
                                  {o.timeRange ? ` ${o.timeRange}` : ""}
                                </Badge>
                              </TooltipTrigger>
                              <TooltipContent>
                                {o.timeRange
                                  ? `Tăng ca khung giờ ${o.timeRange}`
                                  : "Đã có phiếu tăng ca được duyệt"}
                              </TooltipContent>
                            </Tooltip>
                          ))}
                          {fullDayMakeupLinks.map((m, i) => (
                            <Tooltip key={`makeup-${i}`}>
                              <TooltipTrigger asChild>
                                <Badge className="bg-teal-100 text-teal-800 gap-1">
                                  <Calendar className="h-3 w-3" />
                                  {m.name}
                                  {m.deficitDate ? ` cho ngày ${formatDateVN(m.deficitDate)}` : ""}
                                </Badge>
                              </TooltipTrigger>
                              <TooltipContent>
                                {m.deficitDate
                                  ? `Làm bù ${m.amount ?? ""} công cho ngày thiếu ${formatDateVN(m.deficitDate)}`
                                  : "Đã có phiếu làm bù cả ngày được duyệt"}
                              </TooltipContent>
                            </Tooltip>
                          ))}
                          </div>
                        </TableCell>
                        {editable && (
                          <TableCell className="text-right">
                            <Button
                              variant="ghost"
                              size="sm"
                              className="h-7 gap-1 px-2"
                              onClick={() => openEdit(date, log ?? null)}
                            >
                              <Pencil className="h-3.5 w-3.5" />
                              {log ? "Sửa" : "Thêm"}
                            </Button>
                          </TableCell>
                        )}
                      </TableRow>
                    )
                  })
                )}
              </TableBody>
            </Table>
          </TooltipProvider>
          <DataPagination
            currentPage={currentPage}
            totalPages={totalPages}
            onPageChange={setPage}
            pageSize={pageSize}
            onPageSizeChange={setPageSize}
            totalItems={totalAttendance}
          />
        </CardContent>
      </Card>

      {/* Dialog chỉnh sửa chấm công thủ công (HR/Admin) */}
      {editable && (
        <Dialog open={!!editRow} onOpenChange={(o) => !o && setEditRow(null)}>
          <DialogContent>
            <DialogHeader>
              <DialogTitle>Chỉnh sửa chấm công</DialogTitle>
              <DialogDescription>
                {editRow ? formatDateVN(editRow.date) : ""} · Điều chỉnh thủ công (nguồn sẽ ghi là "Thủ công")
              </DialogDescription>
            </DialogHeader>
            <div className="space-y-4">
              <div className="grid grid-cols-2 gap-3">
                <div className="space-y-1.5">
                  <Label htmlFor="edit-checkin">Giờ vào</Label>
                  <Input id="edit-checkin" type="time" value={editIn} onChange={(e) => setEditIn(e.target.value)} />
                </div>
                <div className="space-y-1.5">
                  <Label htmlFor="edit-checkout">Giờ ra</Label>
                  <Input id="edit-checkout" type="time" value={editOut} onChange={(e) => setEditOut(e.target.value)} />
                </div>
              </div>
              <div className="space-y-1.5">
                <Label htmlFor="edit-note">Ghi chú (lý do điều chỉnh)</Label>
                <Input
                  id="edit-note"
                  value={editNote}
                  onChange={(e) => setEditNote(e.target.value)}
                  placeholder="VD: Trường hợp đặc biệt, quên chấm công..."
                />
              </div>
              <p className="text-xs text-muted-foreground">
                Để trống cả giờ vào và giờ ra sẽ không lưu được. Xóa bản ghi bằng nút "Xóa".
              </p>
            </div>
            <DialogFooter className="sm:justify-between">
              {editRow?.log ? (
                <Button variant="outline" className="text-rose-600" onClick={deleteEdit} disabled={savingEdit}>
                  <Trash2 className="mr-1 h-4 w-4" />
                  Xóa
                </Button>
              ) : (
                <span />
              )}
              <div className="flex gap-2">
                <Button variant="outline" onClick={() => setEditRow(null)} disabled={savingEdit}>
                  Hủy
                </Button>
                <Button onClick={saveEdit} disabled={savingEdit}>
                  {savingEdit ? "Đang lưu..." : "Lưu"}
                </Button>
              </div>
            </DialogFooter>
          </DialogContent>
        </Dialog>
      )}
    </div>
  )
}

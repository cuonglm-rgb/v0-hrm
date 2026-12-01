"use server"

import { createClient } from "@/lib/supabase/server"
import { revalidatePath } from "next/cache"
import type { PayrollAdjustmentType } from "@/lib/types/database"
import { calculateOvertimePay, listHolidays } from "../overtime-actions"
import { getEmployeeKPI } from "../kpi-actions"
import { toDateStringVN } from "@/lib/utils/date-utils"
import { calculateStandardWorkingDays, listMakeupWorkDays } from "./working-days"
import { getEmployeeViolations } from "./violations"
import { processAdjustments } from "./generate-payroll"
import type { ShiftInfo } from "./types"
import { isSaturdayOff, type SaturdayDefaultConfig } from "./working-days-utils"
import { isSaturdayOffForEmployee } from "@/lib/utils/saturday-utils"
import { getSaturdayDefaultConfig } from "../work-schedule-settings-actions"
import { MAKEUP_CODES, getMakeupDeficitLinks, isMakeupRequestType, getCompanyHolidayDatesForEmployee, getMakeupStandardAdjustment } from "@/lib/utils/makeup-utils"
import { PayrollLogger } from "@/lib/utils/payroll-logger"
import { buildDayByDayLog, type RequestEntry } from "./day-by-day-log"
import { calculateProbationSplit } from "./probation-salary"
import { getProbationSalaryRate } from "../payroll-settings-actions"

// Helper: Kiểm tra ngày có phải ngày làm việc không (không phải CN, T7 nghỉ)
function isWorkingDay(date: Date, saturdayConfig?: SaturdayDefaultConfig): boolean {
  const dayOfWeek = date.getUTCDay()
  if (dayOfWeek === 0) return false // Chủ nhật
  if (dayOfWeek === 6 && isSaturdayOff(date, saturdayConfig)) return false // Thứ 7 nghỉ
  return true
}

// =============================================
// RECALCULATE SINGLE EMPLOYEE
// =============================================

export async function recalculateSingleEmployee(payroll_item_id: string) {
  const supabase = await createClient()
  const logger = new PayrollLogger()
  const originalConsoleLog = console.log

  const { data: item } = await supabase
    .from("payroll_items")
    .select(`
      *,
      employee:employees(id, full_name, employee_code, shift_id, official_date, join_date, resignation_date, department_id, position_id),
      payroll_run:payroll_runs(id, month, year, status)
    `)
    .eq("id", payroll_item_id)
    .single()

  if (!item) {
    return { success: false, error: "Không tìm thấy bản ghi lương" }
  }

  const run = item.payroll_run as any
  if (run.status !== "draft" && run.status !== "review") {
    return { success: false, error: "Chỉ có thể tính lại bảng lương ở trạng thái Nháp hoặc Đang xem xét" }
  }

  const emp = item.employee as any
  const month = run.month
  const year = run.year

  // Xóa adjustment details cũ
  await supabase
    .from("payroll_adjustment_details")
    .delete()
    .eq("payroll_item_id", payroll_item_id)

  const startDate = `${year}-${String(month).padStart(2, "0")}-01`
  const lastDay = new Date(year, month, 0).getDate()
  const endDate = `${year}-${String(month).padStart(2, "0")}-${String(lastDay).padStart(2, "0")}`

  const workingDaysInfo = await calculateStandardWorkingDays(month, year)

  // Query phân công lịch thứ 7 override theo nhân viên
  const { data: saturdaySchedules } = await supabase
    .from("saturday_work_schedule")
    .select("work_date, is_working")
    .eq("employee_id", emp.id)
    .gte("work_date", startDate)
    .lte("work_date", endDate)

  const employeeSaturdaySchedules: { work_date: string; is_working: boolean }[] = (saturdaySchedules || []).map(
    (s: any) => ({ work_date: s.work_date as string, is_working: s.is_working as boolean })
  )

  const saturdayScheduleMap = new Map<string, boolean>(
    employeeSaturdaySchedules.map((s) => [s.work_date, s.is_working] as [string, boolean])
  )

  const saturdayConfig = await getSaturdayDefaultConfig()

  // Ngày làm bù áp dụng cho nhân viên này là ngày làm việc (kể cả CN/T7) và cộng công chuẩn riêng
  const makeupWorkDays = await listMakeupWorkDays(startDate, endDate)
  const makeupWorkDates = new Set(getCompanyHolidayDatesForEmployee(makeupWorkDays, emp.id))
  const STANDARD_WORKING_DAYS =
    workingDaysInfo.standardDays + getMakeupStandardAdjustment(makeupWorkDays, emp.id, employeeSaturdaySchedules, saturdayConfig)

  const { data: salary } = await supabase
    .from("salary_structure")
    .select("*")
    .eq("employee_id", emp.id)
    .lte("effective_date", endDate)
    .order("effective_date", { ascending: false })
    .limit(1)
    .maybeSingle()

  const baseSalary = salary?.base_salary || 0
  const dailySalary = baseSalary / STANDARD_WORKING_DAYS

  logger.section(`TÍNH LƯƠNG: ${emp.full_name} (${emp.employee_code}) - Tháng ${month}/${year}`)
  
  // Kiểm tra ngày nghỉ việc
  let effectiveEndDate = endDate
  if (emp.resignation_date) {
    const resignDate = emp.resignation_date
    if (resignDate < startDate) {
      logger.log(`⚠️  Nhân viên đã nghỉ việc trước kỳ lương (${resignDate}) - Bỏ qua`)
      return { success: false, error: `Nhân viên đã nghỉ việc trước kỳ lương (${resignDate})` }
    }
    if (resignDate < endDate) {
      effectiveEndDate = resignDate
      logger.log(`📅 Nhân viên nghỉ việc ngày ${resignDate} - Chỉ tính lương đến ngày này`)
    }
  }

  // Kiểm tra ngày vào làm: bỏ qua các ngày trước khi nhân viên gia nhập
  let effectiveStartDate = startDate
  if (emp.join_date && emp.join_date > startDate) {
    if (emp.join_date > endDate) {
      return { success: false, error: `Nhân viên vào làm sau kỳ lương (${emp.join_date})` }
    }
    effectiveStartDate = emp.join_date
    logger.log(`📅 Nhân viên vào làm ngày ${emp.join_date} - Chỉ tính lương từ ngày này`)
  }
  
  logger.log(`\nCông chuẩn: ${STANDARD_WORKING_DAYS} ngày`)
  logger.log(`Lương cơ bản: ${baseSalary.toLocaleString()} VNĐ`)
  logger.log(`-> Lương ngày: ${dailySalary.toLocaleString()} VNĐ`)

  const { data: shifts } = await supabase.from("work_shifts").select("*")
  const shiftMap = new Map((shifts || []).map((s: any) => [s.id, s]))

  const { data: adjustmentTypes } = await supabase
    .from("payroll_adjustment_types")
    .select("*")
    .eq("is_active", true)
    .or(`effective_from.is.null,effective_from.lte.${endDate}`)
    .or(`effective_to.is.null,effective_to.gte.${startDate}`)

  // Query attendance logs - giống hệt generate-payroll.ts
  const { data: allAttendanceLogs } = await supabase
    .from("attendance_logs")
    .select("check_in, check_out")
    .eq("employee_id", emp.id)
    .or(`and(check_in.gte.${startDate},check_in.lte.${effectiveEndDate}T23:59:59),and(check_in.is.null,check_out.gte.${startDate},check_out.lte.${effectiveEndDate}T23:59:59)`)

  const { data: overtimeRequestDates } = await supabase
    .from("employee_requests")
    .select(`request_date, from_time, to_time, time_slots:request_time_slots(*), request_type:request_types!request_type_id(code)`)
    .eq("employee_id", emp.id)
    .eq("status", "approved")
    .gte("request_date", startDate)
    .lte("request_date", effectiveEndDate)

  const empShift = emp.shift_id ? shiftMap.get(emp.shift_id) : null
  const shiftStart = empShift?.start_time?.slice(0, 5) || "08:00"
  const shiftEnd = empShift?.end_time?.slice(0, 5) || "17:00"
  const breakStart = empShift?.break_start?.slice(0, 5) || "12:00"
  const breakEnd = empShift?.break_end?.slice(0, 5) || "13:30"

  const parseTime = (t: string) => {
    const [h, m] = t.split(":").map(Number)
    return h * 60 + (m || 0)
  }

  const shiftStartMin = parseTime(shiftStart)
  const shiftEndMin = parseTime(shiftEnd)
  const breakStartMin = parseTime(breakStart)
  const breakEndMin = parseTime(breakEnd)

  const overtimeDates = new Set<string>()
  const overtimeWithinShift = new Set<string>()

  const { data: employeeRequests } = await supabase
    .from("employee_requests")
    .select(`
      *,
      request_type:request_types!request_type_id(code, name, affects_payroll, deduct_leave_balance, requires_date_range, requires_single_date),
      time_slots:request_time_slots(*)
    `)
    .eq("employee_id", emp.id)
    .eq("status", "approved")
    .or(`and(request_date.gte.${startDate},request_date.lte.${effectiveEndDate}),and(from_date.lte.${effectiveEndDate},to_date.gte.${startDate})`)

  // Trả về true nếu thứ 7 đó là ngày LÀM VIỆC của nhân viên.
  // Phân công đúng ngày > cấu hình "thứ 7 chưa phân công là ngày nghỉ" (chỉ áp dụng trong
  // tháng có phân công) > lịch mặc định công ty — dùng chung hàm với màn hình chấm công.
  const isEmployeeWorkingSaturday = (dateStr: string): boolean =>
    !isSaturdayOffForEmployee(dateStr, employeeSaturdaySchedules, saturdayConfig)

  // Ngày nghỉ theo lịch (CN hoặc T7 nghỉ)
  const isOffScheduleDay = (dateStr: string): boolean => {
    if (makeupWorkDates.has(dateStr)) return false
    const [y, m, d] = dateStr.split('-').map(Number)
    const dow = new Date(Date.UTC(y, m - 1, d)).getUTCDay()
    return dow === 0 || (dow === 6 && !isEmployeeWorkingSaturday(dateStr))
  }

  const makeupDates = new Set<string>()
  // Ngày có phiếu làm bù đi muộn/về sớm (late_early_makeup)
  const lateEarlyMakeupDates = new Set<string>()
  // Map: date -> { fromTime, toTime, dayFraction } for partial-day WFH requests
  const partialWfhDates = new Map<string, { fromTime: string, toTime: string, dayFraction: number }>()
  
  // Helper function to calculate day fraction for a request
  const calculateRequestDayFraction = (request: any): number => {
    const reqType = request.request_type as any
    const fromTime = request.from_time
    const toTime = request.to_time
    
    if (!fromTime || !toTime) return 1
    
    const fromMinutes = parseTime(fromTime)
    const toMinutes = parseTime(toTime)
    const morningHours = (breakStartMin - shiftStartMin) / 60
    const afternoonHours = (shiftEndMin - breakEndMin) / 60
    const totalWorkHours = morningHours + afternoonHours
    
    let leaveHours = (toMinutes - fromMinutes) / 60
    if (leaveHours <= 0) leaveHours = totalWorkHours
    
    // Check if it's morning or afternoon half-day
    if (fromMinutes <= shiftStartMin + 30 && toMinutes >= breakStartMin - 30 && toMinutes <= breakEndMin + 30) {
      return 0.5
    }
    if (fromMinutes >= breakStartMin - 30 && fromMinutes <= breakEndMin + 30 && toMinutes >= shiftEndMin - 30) {
      return 0.5
    }
    if (leaveHours <= totalWorkHours / 2 + 0.5) {
      return 0.5
    }
    return 1
  }
  
  if (employeeRequests) {
    for (const request of employeeRequests) {
      const reqType = request.request_type as any
      if (reqType?.code === "full_day_makeup" && request.request_date) {
        makeupDates.add(request.request_date)
      }
      if (reqType?.code === "late_early_makeup" && request.request_date) {
        lateEarlyMakeupDates.add(request.request_date)
      }

      // Identify partial-day WFH requests
      // Handle both single date format (request_date) and date range format (from_date = to_date)
      if (reqType?.code === "work_from_home" && (request.request_date || (request.from_date === request.to_date))) {
        const dayFraction = calculateRequestDayFraction(request)
        if (dayFraction === 0.5) {
          // Get time range from from_time/to_time
          const fromTime = request.from_time
          const toTime = request.to_time
          
          if (fromTime && toTime) {
            const dateStr = request.request_date || request.from_date
            partialWfhDates.set(dateStr, { fromTime, toTime, dayFraction })
          }
        }
      }
    }
  }

  const leaveDates = new Set<string>()
  const halfDayLeaveDates = new Map<string, number>() // date -> 0.5 for half-day leaves
  
  if (employeeRequests) {
    for (const request of employeeRequests) {
      const reqType = request.request_type as any
      if (!reqType || reqType.code === "overtime") continue
      if ((MAKEUP_CODES as readonly string[]).includes(reqType.code)) continue
      
      if (request.from_date && request.to_date) {
        const parseDate = (dateStr: string) => {
          const [y, m, d] = dateStr.split('-').map(Number)
          return new Date(Date.UTC(y, m - 1, d))
        }
        const reqFromDate = parseDate(request.from_date)
        const reqToDate = parseDate(request.to_date)
        const periodStart = parseDate(startDate)
        const periodEnd = parseDate(endDate)
        const reqStart = new Date(Math.max(reqFromDate.getTime(), periodStart.getTime()))
        const reqEnd = new Date(Math.min(reqToDate.getTime(), periodEnd.getTime()))
        const diffTime = reqEnd.getTime() - reqStart.getTime()
        const fullDays = Math.floor(diffTime / (1000 * 60 * 60 * 24)) + 1
        
        // Check if single-day leave with time range (potential half-day)
        if (fullDays === 1 && (request.from_time || request.to_time)) {
          const dayFraction = calculateRequestDayFraction(request)
          if (dayFraction === 0.5) {
            halfDayLeaveDates.set(request.from_date, 0.5)
          }
        }
        
        const current = new Date(reqStart)
        while (current <= reqEnd) {
          const dateStr = `${current.getFullYear()}-${String(current.getMonth() + 1).padStart(2, '0')}-${String(current.getDate()).padStart(2, '0')}`
          leaveDates.add(dateStr)
          current.setDate(current.getDate() + 1)
        }
      } else if (request.request_date) {
        leaveDates.add(request.request_date)
        
        // Check if this is a half-day leave
        if (reqType.requires_single_date && (request.from_time || request.to_time)) {
          const dayFraction = calculateRequestDayFraction(request)
          if (dayFraction === 0.5) {
            halfDayLeaveDates.set(request.request_date, 0.5)
          }
        }
      }
    }
  }

  // Lấy danh sách ngày lễ và ngày nghỉ công ty
  const holidays = await listHolidays(year)
  const holidayDates = new Set(
    holidays
      .filter(h => h.holiday_date >= startDate && h.holiday_date <= effectiveEndDate)
      .map(h => h.holiday_date)
  )
  const holidayMap = new Map(
    holidays
      .filter(h => h.holiday_date >= startDate && h.holiday_date <= effectiveEndDate)
      .map(h => [h.holiday_date, h.name])
  )
  
  // Query ngày nghỉ công ty kèm danh sách nhân viên được áp dụng
  const { data: specialDays } = await supabase
    .from("special_work_days")
    .select(`
      work_date, 
      is_company_holiday,
      reason,
      assigned_employees:special_work_day_employees(employee_id)
    `)
    .eq("is_company_holiday", true)
    .gte("work_date", startDate)
    .lte("work_date", effectiveEndDate)
  
  // Lọc ngày nghỉ công ty áp dụng cho nhân viên này
  // Quy tắc: Nếu không có assigned_employees -> áp dụng toàn công ty
  //          Nếu có assigned_employees -> chỉ áp dụng nếu nhân viên nằm trong danh sách
  const companyHolidayDates = new Set<string>()
  const companyHolidayMap = new Map<string, string>()
  
  for (const s of specialDays || []) {
    const assignedEmps = s.assigned_employees || []
    // Nếu không có ai được chọn -> áp dụng toàn công ty
    if (assignedEmps.length === 0) {
      companyHolidayDates.add(s.work_date)
      companyHolidayMap.set(s.work_date, s.reason || "Nghỉ công ty")
    } else if (assignedEmps.some((ae: any) => ae.employee_id === emp.id)) {
      // Nếu có danh sách -> kiểm tra nhân viên có trong danh sách không
      companyHolidayDates.add(s.work_date)
      companyHolidayMap.set(s.work_date, s.reason || "Nghỉ công ty")
    }
  }

  // Ngày làm việc thường của nhân viên (không phải ngày nghỉ theo lịch / lễ / nghỉ công ty):
  // đi làm vẫn tính công bình thường, phiếu tăng ca chỉ cộng tiền theo giờ — kể cả khi khung giờ
  // tăng ca trùng giờ hành chính. Chỉ ngày nghỉ/lễ mới đưa vào overtimeDates (không tính công chấm công).
  const isNormalWorkdayForOT = (dateStr: string): boolean =>
    !isOffScheduleDay(dateStr) && !holidayDates.has(dateStr) && !companyHolidayDates.has(dateStr)

  if (overtimeRequestDates) {
    for (const req of overtimeRequestDates) {
      const reqType = req.request_type as any
      if (reqType?.code !== "overtime") continue

      const date = req.request_date

      // Lấy danh sách khung giờ (ưu tiên request_time_slots, fallback về from_time/to_time)
      const timeSlots: { from_time: string; to_time: string }[] = []
      const reqTimeSlots = (req as any).time_slots as any[] | null
      if (reqTimeSlots && reqTimeSlots.length > 0) {
        for (const slot of reqTimeSlots) {
          timeSlots.push({ from_time: slot.from_time, to_time: slot.to_time })
        }
      } else if (req.from_time && req.to_time) {
        timeSlots.push({ from_time: req.from_time, to_time: req.to_time })
      }

      if (timeSlots.length === 0) {
        if (isNormalWorkdayForOT(date)) overtimeWithinShift.add(date)
        else overtimeDates.add(date)
        continue
      }

      // Kiểm tra tất cả khung giờ: nếu TẤT CẢ đều nằm ngoài ca → overtimeWithinShift
      let allOutsideShift = true
      for (const slot of timeSlots) {
        const fromMin = parseTime(slot.from_time)
        const toMin = parseTime(slot.to_time)
        const isBeforeShift = toMin <= shiftStartMin
        const isAfterShift = fromMin >= shiftEndMin
        const isDuringBreak = fromMin >= breakStartMin && toMin <= breakEndMin

        if (!(isBeforeShift || isAfterShift || isDuringBreak)) {
          allOutsideShift = false
          break
        }
      }

      if (allOutsideShift || isNormalWorkdayForOT(date)) {
        overtimeWithinShift.add(date)
      } else {
        overtimeDates.add(date)
      }
    }
  }

  // Ngày thiếu công đã liên kết phiếu làm bù (full_day_makeup) và ngày làm bù có chấm công:
  // phần công thiếu được cộng qua consumed_days, nên chấm công ngày gốc chỉ tính phần thực làm
  // (tránh đếm trùng: ví dụ nghỉ sáng đi làm chiều = 0.5 công chấm công + 0.5 công bù)
  const deficitCutByDate = new Map<string, number>()
  {
    const logDatesPre = new Set<string>()
    for (const log of allAttendanceLogs || []) {
      logDatesPre.add(log.check_in ? toDateStringVN(log.check_in) : toDateStringVN(log.check_out))
    }
    for (const request of employeeRequests || []) {
      const reqType = request.request_type as any
      if (reqType?.code !== "full_day_makeup" || !request.request_date) continue
      if (!logDatesPre.has(request.request_date)) continue // chưa đi làm bù → không cắt công ngày gốc
      for (const link of getMakeupDeficitLinks((request.custom_data as Record<string, unknown>) || null)) {
        deficitCutByDate.set(link.deficit_date, (deficitCutByDate.get(link.deficit_date) || 0) + link.amount)
      }
    }
  }

  // Đếm ngày công (ngày làm bù full_day_makeup không tăng working days — chỉ consume deficit)
  let workingDaysCount = 0
  let fullDayCount = 0
  let halfDayAttendanceCount = 0
  const countedDates = new Set<string>()
  const attendanceDates = new Set<string>()
  const attendanceDayFractions = new Map<string, number>() // Track attendance fraction per date
  
  // Helper function to check if two time ranges overlap
  const timeRangesOverlap = (start1: string, end1: string, start2: string, end2: string): boolean => {
    const s1 = parseTime(start1)
    const e1 = parseTime(end1)
    const s2 = parseTime(start2)
    const e2 = parseTime(end2)
    return s1 < e2 && s2 < e1
  }
  
  if (allAttendanceLogs) {
    for (const log of allAttendanceLogs) {
      const logDate = log.check_in ? toDateStringVN(log.check_in) : toDateStringVN(log.check_out)
      attendanceDates.add(logDate)
      if (makeupDates.has(logDate)) continue
      if (!overtimeDates.has(logDate) && !countedDates.has(logDate)) {
        // Ngày nghỉ theo lịch mà nhân viên đi làm:
        // - Có phiếu late_early_makeup → đi làm để bù đi muộn/về sớm: không tính gì cả (không công, không phạt)
        // - Không có phiếu → tính công như 1 ngày làm việc bình thường (kể cả vi phạm/phạt)
        if (isOffScheduleDay(logDate) && lateEarlyMakeupDates.has(logDate)) {
          continue
        }

        // Check if this day has a half-day leave request
        const halfDayFraction = halfDayLeaveDates.get(logDate)

        // Check if this day has a partial-day WFH request
        const partialWfh = partialWfhDates.get(logDate)
        
        if (halfDayFraction) {
          // Count as 0.5 day (the other 0.5 is in paidLeaveDays)
          workingDaysCount += 0.5
          halfDayAttendanceCount++
          attendanceDayFractions.set(logDate, 0.5)
        } else if (partialWfh) {
          // Check for time overlap between WFH and attendance
          const checkInTime = log.check_in ? new Date(log.check_in).toISOString().slice(11, 16) : null
          const checkOutTime = log.check_out ? new Date(log.check_out).toISOString().slice(11, 16) : null
          
          if (checkInTime && checkOutTime) {
            const hasOverlap = timeRangesOverlap(partialWfh.fromTime, partialWfh.toTime, checkInTime, checkOutTime)
            
            if (hasOverlap) {
              // Overlap detected - prioritize physical attendance, don't count WFH portion
              // Count as full day attendance (WFH will be ignored in processLeaveRequests)
              workingDaysCount++
              fullDayCount++
              attendanceDayFractions.set(logDate, 1.0)
            } else {
              // No overlap - count as 0.5 day attendance (the other 0.5 is WFH)
              workingDaysCount += 0.5
              halfDayAttendanceCount++
              attendanceDayFractions.set(logDate, 0.5)
            }
          } else {
            // Missing check-in or check-out time, assume 0.5 day attendance
            workingDaysCount += 0.5
            halfDayAttendanceCount++
            attendanceDayFractions.set(logDate, 0.5)
          }
        } else {
          // Count as full day — trừ phần công thiếu đã được phiếu làm bù cover (cộng lại qua consumed_days)
          const deficitCut = deficitCutByDate.get(logDate) || 0
          const frac = Math.max(0, 1 - deficitCut)
          workingDaysCount += frac
          if (frac >= 1) fullDayCount++
          else halfDayAttendanceCount++
          attendanceDayFractions.set(logDate, frac)
        }
        countedDates.add(logDate)
      }
    }
  }

  let consumed_days = 0
  const consumedDetailPairs: string[] = []
  const makeupLogLines: string[] = []
  const makeupConsumeByDate = new Map<string, { amount: number; deficitDates: string[] }>()
  if (employeeRequests) {
    for (const request of employeeRequests) {
      const reqType = request.request_type as any
      if (reqType?.code !== "full_day_makeup" || !request.request_date) continue
      const links = getMakeupDeficitLinks((request.custom_data as Record<string, unknown>) || null)
      const hasAttendance = attendanceDates.has(request.request_date)
      const linkDesc = links.map((l) => `${l.deficit_date}:${l.amount}`).join(", ")
      const requestSum = links.reduce((s, l) => s + l.amount, 0)
      if (hasAttendance) {
        consumed_days += requestSum
        const existing = makeupConsumeByDate.get(request.request_date)
        if (existing) {
          existing.amount += requestSum
          existing.deficitDates.push(...links.map((l) => l.deficit_date))
        } else {
          makeupConsumeByDate.set(request.request_date, { amount: requestSum, deficitDates: links.map((l) => l.deficit_date) })
        }
        for (const link of links) consumedDetailPairs.push(`${link.deficit_date}:${link.amount}`)
        makeupLogLines.push(`  [COUNTED] request_id=${request.id} ngày làm bù=${request.request_date} có chấm công → bù ${linkDesc} (cộng ${requestSum} ngày)`)
      } else {
        makeupLogLines.push(`  [SKIP] request_id=${request.id} ngày làm bù=${request.request_date} không có chấm công → không cộng (links: ${linkDesc || "—"})`)
      }
    }
  }
  consumedDetailPairs.sort()
  logger.subsection(`📋 LÀM BÙ (full_day_makeup) — ${emp.full_name} (${emp.employee_code || emp.id}):`)
  if (makeupLogLines.length === 0) {
    logger.log(`Không có phiếu full_day_makeup đã duyệt trong kỳ.`)
  } else {
    makeupLogLines.forEach((line) => logger.log(line))
    logger.log(`→ Tổng consumed_days = ${consumed_days} ngày${consumedDetailPairs.length > 0 ? ` | Chi tiết: ${consumedDetailPairs.join(", ")}` : ""}`)
  }

  // overtimeDates: tăng ca ngày nghỉ/lễ có khung giờ trùng giờ hành chính → chấm công ngày đó không tính công
  // overtimeWithinShift: các ngày tăng ca còn lại (ngày làm việc thường, hoặc chỉ ngoài giờ ca) → công tính bình thường
  // Tiền tăng ca tính theo số giờ thực (calculateOvertimePay), không dựa vào 2 con số này
  logger.log(
    `📊 Ngày có phiếu tăng ca: ${overtimeDates.size} ngày nghỉ/lễ trùng giờ hành chính${overtimeDates.size > 0 ? ` (${[...overtimeDates].sort().join(", ")})` : ""}, ` +
      `${overtimeWithinShift.size} ngày còn lại (công tính bình thường)${overtimeWithinShift.size > 0 ? ` (${[...overtimeWithinShift].sort().join(", ")})` : ""} — tiền tăng ca tính theo giờ, xem mục tăng ca`
  )

  // Process leave requests (employeeRequests đã query ở trên)
  let paidLeaveDays = 0
  let unpaidLeaveDays = 0
  let workFromHomeDays = 0

  const calculateDayFraction = (fromTime: string | null, toTime: string | null): number => {
    if (!fromTime || !toTime) return 1

    const parseTimeToMin = (t: string) => {
      const [h, m] = t.split(":").map(Number)
      return h * 60 + (m || 0)
    }

    const fromMinutes = parseTimeToMin(fromTime)
    const toMinutes = parseTimeToMin(toTime)
    const shiftStartMin = parseTimeToMin(shiftStart)
    const shiftEndMin = parseTimeToMin(shiftEnd)
    const breakStartMin = parseTimeToMin(breakStart)
    const breakEndMin = parseTimeToMin(breakEnd)

    const morningHours = (breakStartMin - shiftStartMin) / 60
    const afternoonHours = (shiftEndMin - breakEndMin) / 60
    const totalWorkHours = morningHours + afternoonHours

    let leaveHours = (toMinutes - fromMinutes) / 60
    if (leaveHours <= 0) leaveHours = totalWorkHours

    if (fromMinutes <= shiftStartMin + 30 && toMinutes >= breakStartMin - 30 && toMinutes <= breakEndMin + 30) {
      return 0.5
    }
    if (fromMinutes >= breakStartMin - 30 && fromMinutes <= breakEndMin + 30 && toMinutes >= shiftEndMin - 30) {
      return 0.5
    }
    if (leaveHours <= totalWorkHours / 2 + 0.5) {
      return 0.5
    }
    return 1
  }

  // Cap tổng (công + phép) mỗi ngày tối đa 1 công — chống đếm trùng khi có
  // nhiều phiếu nghỉ chồng nhau trong cùng 1 ngày (VD: phiếu 0.5 ngày + phiếu cả ngày)
  const paidLeaveByDate = new Map<string, number>()
  const addPaidLeave = (dateStr: string, amount: number): number => {
    const attendanceFraction = attendanceDayFractions.get(dateStr) || 0
    const alreadyLeave = paidLeaveByDate.get(dateStr) || 0
    const capped = Math.min(amount, Math.max(0, 1 - attendanceFraction - alreadyLeave))
    if (capped <= 0) return 0
    paidLeaveByDate.set(dateStr, alreadyLeave + capped)
    paidLeaveDays += capped
    return capped
  }

  if (employeeRequests) {
    for (const request of employeeRequests) {
      const reqType = request.request_type as any
      if (!reqType) continue

      const code = reqType.code
      const affectsPayroll = reqType.affects_payroll === true

      if (code === "overtime") continue
      if ((MAKEUP_CODES as readonly string[]).includes(code)) continue
      if (!affectsPayroll && code !== "unpaid_leave") continue

      let days = 0
      let requestDate: string | null = null
      let rangeStart: Date | null = null
      let rangeEnd: Date | null = null

      if (reqType.requires_date_range && request.from_date && request.to_date) {
        const parseDate = (dateStr: string) => {
          const [y, m, d] = dateStr.split('-').map(Number)
          return new Date(Date.UTC(y, m - 1, d))
        }
        const reqFromDate = parseDate(request.from_date)
        const reqToDate = parseDate(request.to_date)
        const periodStart = parseDate(startDate)
        const periodEnd = parseDate(endDate)
        const reqStart = new Date(Math.max(reqFromDate.getTime(), periodStart.getTime()))
        const reqEnd = new Date(Math.min(reqToDate.getTime(), periodEnd.getTime()))
        const diffTime = reqEnd.getTime() - reqStart.getTime()
        const fullDays = Math.floor(diffTime / (1000 * 60 * 60 * 24)) + 1
        
        if (fullDays === 1 && request.from_time && request.to_time) {
          days = calculateDayFraction(request.from_time, request.to_time)
          requestDate = request.from_date
        } else {
          days = fullDays
          rangeStart = reqStart
          rangeEnd = reqEnd
        }
      } else if (reqType.requires_single_date && request.request_date) {
        days = calculateDayFraction(request.from_time, request.to_time)
        requestDate = request.request_date
      } else if (request.from_date && request.to_date) {
        const parseDate = (dateStr: string) => {
          const [y, m, d] = dateStr.split('-').map(Number)
          return new Date(Date.UTC(y, m - 1, d))
        }
        const reqFromDate = parseDate(request.from_date)
        const reqToDate = parseDate(request.to_date)
        const periodStart = parseDate(startDate)
        const periodEnd = parseDate(endDate)
        const reqStart = new Date(Math.max(reqFromDate.getTime(), periodStart.getTime()))
        const reqEnd = new Date(Math.min(reqToDate.getTime(), periodEnd.getTime()))
        const diffTime = reqEnd.getTime() - reqStart.getTime()
        const fullDays = Math.floor(diffTime / (1000 * 60 * 60 * 24)) + 1
        
        if (fullDays === 1 && request.from_time && request.to_time) {
          days = calculateDayFraction(request.from_time, request.to_time)
          requestDate = request.from_date
        } else {
          days = fullDays
          rangeStart = reqStart
          rangeEnd = reqEnd
        }
      }

      if (days <= 0) continue

      if (code === "unpaid_leave") {
        unpaidLeaveDays += days
      } else if (code === "work_from_home" && affectsPayroll) {
        // Xử lý WFH: chỉ cộng phần chưa được tính từ attendance
        if (requestDate) {
          // Single date: check attendance cho ngày đó
          if (attendanceDayFractions.has(requestDate)) {
            const attendanceFraction = attendanceDayFractions.get(requestDate) || 0
            // WFH to add = 1 - attendance fraction (regardless of WFH request duration)
            const wfhToAdd = Math.max(0, 1 - attendanceFraction)
            workFromHomeDays += wfhToAdd
          } else {
            workFromHomeDays += days
          }
        } else if (request.from_date && request.to_date) {
          // Date range: check attendance cho từng ngày
          const parseDate = (dateStr: string) => {
            const [y, m, d] = dateStr.split('-').map(Number)
            return new Date(Date.UTC(y, m - 1, d))
          }
          const reqFromDate = parseDate(request.from_date)
          const reqToDate = parseDate(request.to_date)
          const periodStart = parseDate(startDate)
          const periodEnd = parseDate(endDate)
          const reqStart = new Date(Math.max(reqFromDate.getTime(), periodStart.getTime()))
          const reqEnd = new Date(Math.min(reqToDate.getTime(), periodEnd.getTime()))
          
          const current = new Date(reqStart)
          while (current <= reqEnd) {
            const dateStr = `${current.getFullYear()}-${String(current.getMonth() + 1).padStart(2, '0')}-${String(current.getDate()).padStart(2, '0')}`
            
            if (attendanceDayFractions.has(dateStr)) {
              const attendanceFraction = attendanceDayFractions.get(dateStr) || 0
              const wfhToAdd = Math.max(0, 1 - attendanceFraction)
              workFromHomeDays += wfhToAdd
            } else {
              workFromHomeDays += 1
            }
            
            current.setDate(current.getDate() + 1)
          }
        } else {
          workFromHomeDays += days
        }
      } else if (affectsPayroll) {
        // Cộng phép theo từng ngày, cap tổng (công + phép) mỗi ngày tối đa 1 công
        if (requestDate) {
          addPaidLeave(requestDate, days)
        } else if (rangeStart && rangeEnd) {
          const current = new Date(rangeStart)
          while (current <= rangeEnd) {
            const dateStr = `${current.getUTCFullYear()}-${String(current.getUTCMonth() + 1).padStart(2, '0')}-${String(current.getUTCDate()).padStart(2, '0')}`
            addPaidLeave(dateStr, 1)
            current.setUTCDate(current.getUTCDate() + 1)
          }
        } else {
          paidLeaveDays += days
        }
      }
    }
  }

  // Tính số ngày lễ và ngày nghỉ công ty mà nhân viên không đi làm và không có leave request
  // Những ngày này sẽ được tính lương như đi làm
  let holidayWorkDays = 0
  let companyHolidayWorkDays = 0
  const parseDate = (dateStr: string) => {
    const [y, m, d] = dateStr.split('-').map(Number)
    return new Date(Date.UTC(y, m - 1, d))
  }
  const periodStart = parseDate(effectiveStartDate)
  const periodEnd = parseDate(effectiveEndDate)

  // Duyệt qua tất cả ngày trong tháng
  const current = new Date(periodStart)
  while (current <= periodEnd) {
    const dateStr = `${current.getFullYear()}-${String(current.getMonth() + 1).padStart(2, '0')}-${String(current.getDate()).padStart(2, '0')}`
    
    // Chỉ xét ngày làm việc theo lịch (không phải CN, T7 nghỉ)
    if (isWorkingDay(current, saturdayConfig)) {
      const isHoliday = holidayDates.has(dateStr)
      const isCompanyHoliday = companyHolidayDates.has(dateStr)
      
      // NGÀY LỄ: Chỉ tính lương nếu không đi làm HOẶC có đi làm nhưng có phiếu OT
      if (isHoliday) {
        const hasAttendance = countedDates.has(dateStr)
        const hasOT = overtimeDates.has(dateStr) || overtimeWithinShift.has(dateStr)
        const hasLeave = leaveDates.has(dateStr)
        
        // Nếu không đi làm và không có phiếu nghỉ -> tính lương tự động
        if (!hasAttendance && !hasLeave) {
          holidayWorkDays++
        }
        // Nếu có đi làm nhưng không có OT -> loại khỏi working days (đã được tính trước đó)
        else if (hasAttendance && !hasOT) {
          // Trừ đi vì đã được tính trong workingDaysCount
          workingDaysCount--
        }
      }
      // NGÀY NGHỈ CÔNG TY: Nếu không đi làm -> tính lương, nếu đi làm -> đã được tính
      else if (isCompanyHoliday) {
        const hasAttendance = countedDates.has(dateStr)
        const hasLeave = leaveDates.has(dateStr)
        
        // Nếu không đi làm và không có phiếu nghỉ -> tính lương tự động
        if (!hasAttendance && !hasLeave) {
          companyHolidayWorkDays++
        }
        // Nếu có đi làm -> giữ nguyên trong workingDaysCount (tính lương bình thường)
      }
    }
    
    current.setDate(current.getDate() + 1)
  }
  
  // Cộng ngày lễ và ngày nghỉ công ty vào working days
  workingDaysCount += holidayWorkDays + companyHolidayWorkDays

  // Log chi tiết ngày lễ
  logger.subsection(`🎉 Ngày lễ trong tháng: ${holidayDates.size} ngày`)
  if (holidayDates.size > 0) {
    const sortedHolidays = Array.from(holidayDates).sort()
    for (const date of sortedHolidays) {
      const name = holidayMap.get(date) || "Ngày lễ"
      logger.log(`- ${date}: ${name}`)
    }
  }

  // Log chi tiết ngày nghỉ công ty
  logger.subsection(`🏢 Ngày nghỉ công ty: ${companyHolidayDates.size} ngày`)
  if (companyHolidayDates.size > 0) {
    const sortedCompanyHolidays = Array.from(companyHolidayDates).sort()
    for (const date of sortedCompanyHolidays) {
      const reason = companyHolidayMap.get(date) || "Nghỉ công ty"
      logger.log(`- ${date}: ${reason}`)
    }
  }

  logger.log(`🎁 Ngày lễ được cộng (ngày làm việc, không đi & không nghỉ): ${holidayWorkDays} ngày`)
  logger.log(`🎁 Ngày nghỉ công ty được cộng: ${companyHolidayWorkDays} ngày`)

  // Get violations
  const shiftInfo: ShiftInfo = {
    startTime: shiftStart,
    endTime: shiftEnd,
    breakStart: breakStart || null,
    breakEnd: breakEnd || null,
    singleCheckPerDay: empShift?.single_check_per_day === true,
  }
  
  const violations = await getEmployeeViolations(supabase, emp.id, startDate, effectiveEndDate, shiftInfo)
  // Ngày làm bù (full_day_makeup) không tính vi phạm đi muộn/về sớm: nhân viên tự nguyện
  // đi làm bù ngày nghỉ và có thể chọn ca sáng hoặc ca chiều, nên loại khỏi danh sách vi phạm
  // dùng để tính phạt & phụ cấp. Công bù vẫn được cộng riêng qua consumed_days.
  // Ngày nghỉ có phiếu late_early_makeup: đi làm bù nên không tính vi phạm/phạt (và cũng không tính công)
  const violationsWithoutOT = violations.filter(
    (v) =>
      !overtimeDates.has(v.date) &&
      !makeupDates.has(v.date) &&
      !(isOffScheduleDay(v.date) && lateEarlyMakeupDates.has(v.date))
  )

  const absentDays = violationsWithoutOT.filter((v) => v.isAbsent).length
  const actualAttendanceDays = workingDaysCount
  const lateCount = violationsWithoutOT.filter((v) => v.lateMinutes > 0 && !v.isHalfDay).length

  // Tính ngày đủ giờ cho phụ cấp - giống hệt generate-payroll.ts
  const fullAttendanceDays = violationsWithoutOT.filter((v) => 
    v.hasCheckIn && v.hasCheckOut && !v.isHalfDay && !v.isAbsent &&
    v.lateMinutes === 0 && v.earlyMinutes === 0 &&
    !v.forgotCheckIn && !v.forgotCheckOut  // Loại trừ ngày có quên chấm công
  ).length

  const { data: empAdjustments } = await supabase
    .from("employee_adjustments")
    .select("*, adjustment_type:payroll_adjustment_types(*)")
    .eq("employee_id", emp.id)
    .lte("effective_date", endDate)
    .or(`end_date.is.null,end_date.gte.${startDate}`)

  // Process adjustments (không capture log để giữ log gọn)
  const adjustmentResult = await processAdjustments(
    supabase, emp, baseSalary, dailySalary, month, year,
    adjustmentTypes, empAdjustments, violationsWithoutOT,
    fullAttendanceDays, lateCount, unpaidLeaveDays, absentDays,
    allAttendanceLogs || [], startDate, effectiveEndDate
  )

  const { totalAllowances, totalDeductions, totalPenalties, details: adjustmentDetails } = adjustmentResult

  // OT
  const otResult = await calculateOvertimePay(emp.id, baseSalary, STANDARD_WORKING_DAYS, startDate, effectiveEndDate)
  const otAdjustmentType = adjustmentTypes?.find((t: any) => t.code === 'overtime')
  if (otAdjustmentType && otResult.details.length > 0) {
    for (const otDetail of otResult.details) {
      adjustmentDetails.push({
        adjustment_type_id: otAdjustmentType.id,
        category: 'allowance',
        base_amount: otDetail.amount,
        adjusted_amount: 0,
        final_amount: otDetail.amount,
        reason: `${otDetail.otType} (${otDetail.hours}h x ${otDetail.multiplier}) ngày ${otDetail.date}`,
        occurrence_count: otDetail.hours,
      })
    }
  }

  // KPI
  let kpiBonus = 0
  const kpiEvaluation = await getEmployeeKPI(emp.id, month, year)
  if (kpiEvaluation && kpiEvaluation.status === "achieved" && kpiEvaluation.final_bonus > 0) {
    kpiBonus = kpiEvaluation.final_bonus
    const kpiAdjustmentType = (adjustmentTypes as PayrollAdjustmentType[] | null)?.find(t => t.code === "KPI_BONUS")
    if (kpiAdjustmentType) {
      adjustmentDetails.push({
        adjustment_type_id: kpiAdjustmentType.id,
        category: 'allowance',
        base_amount: kpiBonus,
        adjusted_amount: 0,
        final_amount: kpiBonus,
        reason: kpiEvaluation.bonus_type === 'percentage' 
          ? `Thưởng KPI (${kpiEvaluation.bonus_percentage}% lương)`
          : 'Thưởng KPI',
        occurrence_count: 1,
      })
    }
  }

  // Final calculation
  const actualWorkingDays = actualAttendanceDays + workFromHomeDays
  
  // Tính tự động nghỉ không lương cho những ngày không có chấm công và không có phiếu
  // Công thức: Nghỉ KL = Công chuẩn - Ngày công - Công bù - Nghỉ phép - Nghỉ KL (có phiếu) - Vắng mặt
  const totalAccountedDays = actualWorkingDays + consumed_days + paidLeaveDays + unpaidLeaveDays + absentDays
  const autoUnpaidLeaveDays = Math.max(0, STANDARD_WORKING_DAYS - totalAccountedDays)
  const finalUnpaidLeaveDays = unpaidLeaveDays + autoUnpaidLeaveDays
  
  const probationRate = await getProbationSalaryRate()
  // Công bù (consumed_days) được cộng vào ngày công tính lương vì chấm công ngày thiếu công gốc
  // đã bị trừ phần thiếu (deficitCutByDate) — không còn double count
  const totalPaidDays = actualWorkingDays + consumed_days + paidLeaveDays
  const probationSplit = calculateProbationSplit({
    effectiveStartDate,
    effectiveEndDate,
    officialDate: emp.official_date,
    totalPaidDays,
    dailySalary,
    probationRate,
    saturdayConfig,
    makeupWorkDates,
  })
  const salaryByWorking = dailySalary * totalPaidDays - probationSplit.probationDiscount

  const grossSalary = salaryByWorking + totalAllowances + otResult.totalOTPay + kpiBonus
  const totalDeduction = totalDeductions + totalPenalties
  const netSalary = grossSalary - totalDeduction

  // ============================================
  // BUILD CHI TIẾT THEO NGÀY
  // ============================================
  const leaveInfoByDate = new Map<string, { typeName: string; code: string; fraction: number }>()
  if (employeeRequests) {
    for (const r of employeeRequests as any[]) {
      const rt = r.request_type as any
      if (!rt || rt.code === "overtime") continue
      if ((MAKEUP_CODES as readonly string[]).includes(rt.code)) continue

      if (r.from_date && r.to_date) {
        const [fy, fm, fd] = r.from_date.split("-").map(Number)
        const [ty, tm, td] = r.to_date.split("-").map(Number)
        const fromD = new Date(Date.UTC(fy, fm - 1, fd))
        const toD = new Date(Date.UTC(ty, tm - 1, td))
        const c = new Date(fromD)
        while (c <= toD) {
          const ds = `${c.getUTCFullYear()}-${String(c.getUTCMonth() + 1).padStart(2, "0")}-${String(c.getUTCDate()).padStart(2, "0")}`
          if (ds >= startDate && ds <= effectiveEndDate) {
            const frac = halfDayLeaveDates.has(ds) ? 0.5 : 1
            leaveInfoByDate.set(ds, { typeName: rt.name || rt.code, code: rt.code, fraction: frac })
          }
          c.setUTCDate(c.getUTCDate() + 1)
        }
      } else if (r.request_date) {
        const frac = halfDayLeaveDates.has(r.request_date) ? 0.5 : 1
        leaveInfoByDate.set(r.request_date, { typeName: rt.name || rt.code, code: rt.code, fraction: frac })
      }
    }
  }

  const otDetailsByDate = new Map<string, Array<{ otType: string; hours: number; multiplier: number; amount: number }>>()
  for (const od of otResult.details) {
    if (!otDetailsByDate.has(od.date)) otDetailsByDate.set(od.date, [])
    otDetailsByDate.get(od.date)!.push({
      otType: od.otType,
      hours: od.hours,
      multiplier: od.multiplier,
      amount: od.amount,
    })
  }

  // Build full request list by date
  const requestsByDate = new Map<string, RequestEntry[]>()
  const pushReq = (date: string, entry: RequestEntry) => {
    if (date < startDate || date > effectiveEndDate) return
    if (!requestsByDate.has(date)) requestsByDate.set(date, [])
    requestsByDate.get(date)!.push(entry)
  }
  if (employeeRequests) {
    for (const r of employeeRequests as any[]) {
      const rt = r.request_type as any
      if (!rt) continue
      const typeName = rt.name || rt.code
      let hint: string | undefined
      const slots = (r.time_slots as any[]) || []
      if (slots.length > 0) {
        hint = slots.map((s) => `${(s.from_time || "").slice(0, 5)}-${(s.to_time || "").slice(0, 5)}`).join(", ")
      } else if (r.from_time && r.to_time) {
        hint = `${r.from_time.slice(0, 5)}-${r.to_time.slice(0, 5)}`
      }
      if (isMakeupRequestType(rt.code)) {
        const links = getMakeupDeficitLinks(r.custom_data as any)
        if (links.length > 0) hint = `bù cho ${links.map((l) => l.deficit_date).join(", ")}${hint ? `, ${hint}` : ""}`
      }

      if (r.from_date && r.to_date) {
        const [fy, fm, fd] = r.from_date.split("-").map(Number)
        const [ty, tm, td] = r.to_date.split("-").map(Number)
        const fromD = new Date(Date.UTC(fy, fm - 1, fd))
        const toD = new Date(Date.UTC(ty, tm - 1, td))
        const c = new Date(fromD)
        while (c <= toD) {
          const ds = `${c.getUTCFullYear()}-${String(c.getUTCMonth() + 1).padStart(2, "0")}-${String(c.getUTCDate()).padStart(2, "0")}`
          pushReq(ds, { code: rt.code, typeName, hint })
          c.setUTCDate(c.getUTCDate() + 1)
        }
      } else if (r.request_date) {
        pushReq(r.request_date, { code: rt.code, typeName, hint })
      }
    }
  }

  const dayLines = buildDayByDayLog({
    startDate: effectiveStartDate,
    effectiveEndDate,
    attendanceLogs: allAttendanceLogs || [],
    violations,
    holidayMap,
    companyHolidayMap,
    leaveInfoByDate,
    makeupDates,
    makeupConsumeByDate,
    overtimeDates,
    overtimeWithinShift,
    otDetailsByDate,
    adjustmentDetails,
    attendanceDayFractions,
    isEmployeeWorkingSaturday,
    makeupWorkDates,
    countedDates,
    requestsByDate,
    allowanceAudit: adjustmentResult.audit.allowances,
    penaltyExempts: adjustmentResult.audit.penaltyExempts,
    saturdayScheduleMap,
  })
  for (const line of dayLines) logger.log(line)

  // Thêm phần tổng kết
  logger.subsection(`📊 TỔNG KẾT:`)
  logger.log(`- Công chuẩn: ${STANDARD_WORKING_DAYS} ngày`)
  logger.log(`- Ngày công thực tế: ${actualWorkingDays} ngày`)
  logger.log(`- Ngày công bù: ${consumed_days} ngày`)
  logger.log(`- Nghỉ phép có lương: ${paidLeaveDays} ngày`)
  logger.log(`- Nghỉ không lương (có phiếu): ${unpaidLeaveDays} ngày`)
  if (autoUnpaidLeaveDays > 0) {
    logger.log(`- Nghỉ không lương (tự động): ${autoUnpaidLeaveDays} ngày`)
  }
  logger.log(`- Nghỉ không lương (tổng): ${finalUnpaidLeaveDays} ngày`)
  logger.log(`- Vắng mặt: ${absentDays} ngày`)
  
  const totalAllDays = actualWorkingDays + consumed_days + paidLeaveDays + finalUnpaidLeaveDays + absentDays
  logger.log(`- Tổng: ${totalAllDays} ngày`)

  // Kiểm tra công thức: Ngày công + Công bù + Nghỉ phép + Nghỉ KL = Công chuẩn
  // (chấm công ngày thiếu công gốc đã trừ phần thiếu nên công bù được cộng thẳng vào công thức)
  const formulaTotal = actualWorkingDays + consumed_days + paidLeaveDays + finalUnpaidLeaveDays
  logger.log(``)
  logger.log(`✓ Kiểm tra công thức: ${actualWorkingDays} (công) + ${consumed_days} (bù) + ${paidLeaveDays} (phép) + ${finalUnpaidLeaveDays} (KL) = ${formulaTotal} ngày`)
  
  if (formulaTotal < STANDARD_WORKING_DAYS) {
    logger.log(`⚠️  Thiếu ${STANDARD_WORKING_DAYS - formulaTotal} ngày so với công chuẩn`)
  } else if (formulaTotal > STANDARD_WORKING_DAYS) {
    logger.log(`⚠️  Vượt ${formulaTotal - STANDARD_WORKING_DAYS} ngày so với công chuẩn`)
  } else {
    logger.log(`✅ Đúng công chuẩn (${STANDARD_WORKING_DAYS} ngày)`)
  }

  logger.subsection(`💰 TÍNH LƯƠNG:`)
  logger.log(`- Lương cơ bản: ${baseSalary.toLocaleString()} VNĐ`)
  logger.log(`- Lương ngày: ${dailySalary.toLocaleString()} VNĐ`)
  logger.log(`- Ngày công tính lương: ${actualWorkingDays} ngày`)
  if (consumed_days > 0) {
    logger.log(`- Công bù tính lương: ${consumed_days} ngày`)
  }
  logger.log(`- Phép có lương: ${paidLeaveDays} ngày`)
  logger.log(`- Lương theo công (gốc): ${(dailySalary * totalPaidDays).toLocaleString()} VNĐ`)
  if (probationSplit.probationDiscount > 0) {
    logger.log(`- Thử việc: trước ${emp.official_date} (${probationSplit.probationCalendarDays} ngày lịch) / chính thức ${probationSplit.officialCalendarDays} ngày lịch`)
    logger.log(`- Tỉ lệ thử việc: ${(probationSplit.probationRatio * 100).toFixed(2)}% × (1 - ${probationRate}) → giảm ${probationSplit.probationPaidDays.toFixed(2)} ngày công × ${dailySalary.toLocaleString()} × ${(1 - probationRate).toFixed(2)}`)
    logger.log(`- Khấu trừ thử việc: -${probationSplit.probationDiscount.toLocaleString()} VNĐ`)
  }
  logger.log(`- Lương theo công (sau thử việc): ${salaryByWorking.toLocaleString()} VNĐ`)
  logger.log(`- Phụ cấp: ${totalAllowances.toLocaleString()} VNĐ`)
  logger.log(`- OT: ${otResult.totalOTPay.toLocaleString()} VNĐ (${otResult.details.length} lần)`)
  logger.log(`- KPI Bonus: ${kpiBonus.toLocaleString()} VNĐ`)
  logger.log(`- Tổng thu nhập: ${grossSalary.toLocaleString()} VNĐ`)
  logger.log(`- Khấu trừ: ${totalDeductions.toLocaleString()} VNĐ`)
  logger.log(`- Phạt: ${totalPenalties.toLocaleString()} VNĐ`)
  logger.log(`- Thực lĩnh: ${netSalary.toLocaleString()} VNĐ`)
  

  
  logger.section(`KẾT THÚC TÍNH LƯƠNG: ${emp.full_name}`)

  const consumedDeficitDetailStr = consumedDetailPairs.length > 0 ? consumedDetailPairs.join(",") : null

  // Lưu log vào database
  const calculationLog = logger.getLog()

  // Restore console.log
  console.log = originalConsoleLog

  const { error: updateError } = await supabase
    .from("payroll_items")
    .update({
      working_days: actualWorkingDays,
      makeup_days: consumed_days,
      leave_days: paidLeaveDays,
      unpaid_leave_days: finalUnpaidLeaveDays,
      base_salary: baseSalary,
      allowances: totalAllowances + otResult.totalOTPay + kpiBonus,
      total_income: grossSalary,
      total_deduction: totalDeduction,
      net_salary: netSalary,
      standard_working_days: STANDARD_WORKING_DAYS,
      consumed_deficit_days: consumed_days,
      consumed_deficit_detail: consumedDeficitDetailStr,
      calculation_log: calculationLog,
      probation_discount: Math.round(probationSplit.probationDiscount),
      probation_rate: probationSplit.probationDiscount > 0 ? probationRate : null,
      probation_paid_days: probationSplit.probationPaidDays,
    })
    .eq("id", payroll_item_id)

  if (updateError) {
    console.error(`[Recalculate] Error updating payroll_item ${payroll_item_id}:`, updateError)
    return { success: false, error: updateError.message }
  }
  console.log(`[Recalculate] ${emp.full_name}: probation_discount=${Math.round(probationSplit.probationDiscount)}, probation_rate=${probationRate}, probation_paid_days=${probationSplit.probationPaidDays.toFixed(2)}, totalPaidDays=${totalPaidDays.toFixed(2)}, officialDate=${emp.official_date || "null"}`)

  if (adjustmentDetails.length > 0) {
    const detailsWithItemId = adjustmentDetails.map((d) => ({
      ...d,
      payroll_item_id: payroll_item_id,
    }))
    await supabase.from("payroll_adjustment_details").insert(detailsWithItemId)
  }

  revalidatePath("/dashboard/payroll")
  return { success: true, message: `Đã tính lại lương cho ${emp.full_name}` }
}

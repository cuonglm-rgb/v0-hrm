import { differenceInCalendarMonths, differenceInYears, endOfYear, startOfYear, isBefore, getMonth, getDate, getYear, parseISO } from "date-fns"
import { calculateDays, calculateLeaveDays } from "./date-utils"

/**
 * Quy tắc áp dụng từ ngày này (tính theo NGÀY NGHỈ), KHÔNG cộng dồn phép chưa dùng sang tháng sau:
 * - Tháng 1 (tháng vào làm, thử việc): không có phép.
 * - Tháng 2-6 (5 tháng dương lịch tiếp theo): tối đa 1 ngày phép/tháng.
 * - Từ tháng 7: dùng toàn bộ quỹ phép năm.
 * Trước ngày này: quy tắc cũ (5 tháng đầu, mỗi tháng cộng 1 ngày, có cộng dồn).
 */
export const MONTHLY_LEAVE_CAP_START = "2027-01-01"
export const MONTHLY_LEAVE_CAP_MONTHS = 5
export const MONTHLY_LEAVE_CAP_DAYS = 1

/**
 * Ngày đầu tiên được nghỉ phép: ngày chính thức, nhưng không sớm hơn mùng 1 tháng sau tháng vào làm
 * (hồ sơ ghi ngày chính thức trùng ngày vào làm thì tháng vào làm vẫn là tháng 1, chưa có phép).
 */
export function getLeaveStartDate(officialDateStr: string | null, joinDateStr: string | null | undefined): string | null {
  if (!officialDateStr) return null
  const official = officialDateStr.slice(0, 10)
  if (!joinDateStr) return official
  const [y, m] = joinDateStr.split("-").map(Number)
  const nextMonth = m === 12 ? `${y + 1}-01-01` : `${y}-${String(m + 1).padStart(2, "0")}-01`
  return official > nextMonth ? official : nextMonth
}

/**
 * Tháng (YYYY-MM) có bị giới hạn 1 ngày phép/tháng không.
 * @param leaveStartDate kết quả của getLeaveStartDate
 */
export function isMonthlyLeaveCapped(leaveStartDate: string | null, month: string): boolean {
  if (!leaveStartDate || month < MONTHLY_LEAVE_CAP_START.slice(0, 7)) return false
  const [y, m] = month.split("-").map(Number)
  const [startY, startM] = leaveStartDate.split("-").map(Number)
  const monthIndex = (y - startY) * 12 + (m - startM)
  return monthIndex >= 0 && monthIndex < MONTHLY_LEAVE_CAP_MONTHS
}

/** Ngày nghỉ (YYYY-MM-DD) rơi vào thời gian thử việc (trước leaveStartDate) → không có phép. */
export function isProbationLeaveDate(leaveStartDate: string | null, date: string): boolean {
  return !!leaveStartDate && date >= MONTHLY_LEAVE_CAP_START && date < leaveStartDate
}

export interface LeavePeriod {
  from_date: string | null
  to_date: string | null
  from_time?: string | null
  to_time?: string | null
}

/** Số ngày phép của phiếu rơi vào tháng (YYYY-MM). Phiếu vắt qua 2 tháng được tách theo từng tháng. */
export function getLeaveDaysInMonth(leave: LeavePeriod, month: string): number {
  if (!leave.from_date) return 0
  const to = leave.to_date || leave.from_date
  if (leave.from_date === to) {
    return leave.from_date.slice(0, 7) === month
      ? calculateLeaveDays(leave.from_date, to, leave.from_time, leave.to_time)
      : 0
  }
  const [y, m] = month.split("-").map(Number)
  const monthStart = `${month}-01`
  const monthEnd = `${month}-${String(new Date(Date.UTC(y, m, 0)).getUTCDate()).padStart(2, "0")}`
  const start = leave.from_date > monthStart ? leave.from_date : monthStart
  const end = to < monthEnd ? to : monthEnd
  return start <= end ? calculateDays(start, end) : 0
}

/** Các tháng (YYYY-MM) mà phiếu nghỉ chạm tới. */
export function getLeaveMonths(leave: LeavePeriod): string[] {
  if (!leave.from_date) return []
  const last = (leave.to_date || leave.from_date).slice(0, 7)
  const months: string[] = []
  let [y, m] = leave.from_date.split("-").map(Number)
  for (;;) {
    const month = `${y}-${String(m).padStart(2, "0")}`
    if (month > last) return months
    months.push(month)
    if (++m > 12) { m = 1; y++ }
  }
}

/**
 * Calculates the total annual leave entitlement for a specific year.
 * 
 * Rules:
 * - Base: 14 days/year.
 * - Start counting from "official_date".
 * - If official_date day <= 15: Count from that month.
 * - If official_date day > 15: Count from next month.
 * - Year 1 (incomplete year): ceil(14/12 * working_months).
 * - Seniority: From 3rd FULL year (based on official_date), +1 day every 2 years, max 20 days total.
 * 
 * @param officialDateStr - The official start date (YYYY-MM-DD).
 * @param currentYear - The year to calculate for.
 * @returns Total leave days entitled for that year.
 */
export function calculateLeaveEntitlement(officialDateStr: string | null, currentYear: number = new Date().getFullYear()): number {
  if (!officialDateStr) return 0
  
  const officialDate = parseISO(officialDateStr)
  const joinYear = getYear(officialDate)
  
  if (currentYear < joinYear) return 0

  // 1. Calculate working months in the current year
  let workingMonths = 0
  
  if (currentYear === joinYear) {
    // Logic: If day <= 15, count this month. Else count from next month.
    const day = getDate(officialDate)
    const month = getMonth(officialDate) + 1 // 1-12
    const startMonth = day <= 15 ? month : month + 1
    
    // If startMonth > 12, it means they joined late Dec > 15th -> 0 months this year
    if (startMonth > 12) {
      workingMonths = 0
    } else {
      workingMonths = 12 - startMonth + 1
    }
  } else {
    workingMonths = 12
  }

  // 2. Base calculation (14 days per year)
  // Rule: 14/12 * working_months, round up (ceil)
  let baseDays = Math.ceil((14 / 12) * workingMonths)
  
  // 3. Seniority Bonus
  // Rule: From 3rd year (2 years + 1 day?), 1 day per 2 years. Max 20 days.
  // The example says: "2026 joined, 2026 (7), 2027 (14), 2028 (14), 2029 (15 - 3rd year)"
  // So Seniority = currentYear - joinYear.
  // If seniority >= 3: bonus = floor((seniority - 1) / 2) ? 
  // Example check:
  // 2029 - 2026 = 3. Bonus needs to be 1. (3-1)/2 = 1. Correct.
  // 2030 - 2026 = 4. Bonus needs to be 1. (4-1)/2 = 1.5 -> 1. Correct.
  // 2031 - 2026 = 5. Bonus needs to be 2. (5-1)/2 = 2. Correct.
  
  let seniorityBonus = 0
  const seniorityYears = currentYear - joinYear
  
  if (seniorityYears >= 3) {
    seniorityBonus = Math.floor((seniorityYears - 1) / 2)
  }
  
  let totalDays = baseDays + seniorityBonus
  
  // Cap at 20 days? "tối đa 20 ngày" usually means total entitlement or just the bonus part?
  // Assuming total entitlement max is 20 days is a common rule, OR base is fixed 14 and bonus adds up.
  // Usually standard is max 12+seniority. Here base is 14.
  // Let's assume the cap of 20 applies to the TOTAL.
  if (totalDays > 20) {
    totalDays = 20
  }

  return totalDays
}

/**
 * Calculates the available leave balance at a specific point in time.
 * - Từ MONTHLY_LEAVE_CAP_START: thử việc không có phép; 5 tháng tiếp theo tối đa 1 ngày/tháng, không cộng dồn.
 * - Trước đó: 5 tháng đầu, mỗi tháng cộng 1 ngày, có cộng dồn.
 * 
 * @param usedDays Số ngày đã dùng trong năm của targetDate
 * @param usedDaysThisMonth Số ngày đã dùng trong tháng của targetDate (dùng cho quy tắc không cộng dồn)
 * @param joinDateStr Ngày vào làm, để tính tháng thử việc (tháng 1)
 * @returns restrictionNote: câu giải thích khi quỹ phép đang bị giới hạn, null nếu không
 */
export function calculateAvailableBalance(
  officialDateStr: string | null, 
  usedDays: number, 
  targetDate: Date = new Date(),
  usedDaysThisMonth: number = 0,
  joinDateStr?: string | null
): { totalEntitlement: number, availableToUse: number, remaining: number, restrictionNote: string | null } {
  const currentYear = getYear(targetDate)
  const totalEntitlement = calculateLeaveEntitlement(officialDateStr, currentYear)
  
  if (!officialDateStr) {
    return { totalEntitlement: 0, availableToUse: 0, remaining: 0, restrictionNote: null }
  }

  const targetMonth = `${currentYear}-${String(getMonth(targetDate) + 1).padStart(2, "0")}`
  const leaveStartDate = getLeaveStartDate(officialDateStr, joinDateStr)
  const targetDay = `${targetMonth}-${String(getDate(targetDate)).padStart(2, "0")}`
  if (isProbationLeaveDate(leaveStartDate, targetDay)) {
    return {
      totalEntitlement,
      availableToUse: 0,
      remaining: 0,
      restrictionNote: "Nhân viên đang trong thời gian thử việc, chưa có ngày phép.",
    }
  }
  if (isMonthlyLeaveCapped(leaveStartDate, targetMonth)) {
    const leftThisMonth = MONTHLY_LEAVE_CAP_DAYS - usedDaysThisMonth
    return {
      totalEntitlement,
      availableToUse: Math.min(MONTHLY_LEAVE_CAP_DAYS, totalEntitlement),
      remaining: Math.max(0, Math.min(leftThisMonth, totalEntitlement - usedDays)),
      restrictionNote: `Trong ${MONTHLY_LEAVE_CAP_MONTHS} tháng đầu sau thử việc, mỗi tháng chỉ được nghỉ tối đa ${MONTHLY_LEAVE_CAP_DAYS} ngày phép, không cộng dồn sang tháng sau. "Còn lại" là số phép còn được dùng trong tháng này.`,
    }
  }

  const officialDate = parseISO(officialDateStr)
  
  // Check 5-month rule
  // Rule: "05 tháng đầu tiên kể từ khi chính thức mỗi tháng chỉ có 1 phép"
  // This implies that during the first 5 months, the ACCRUED leave is capped at 1 * months_passed.
  // After 5 months, the full annual entitlement becomes available (or pro-rated rest).
  
  // Tính theo tháng dương lịch: phép tháng mới được cộng từ mùng 1 (không chờ tròn tháng theo ngày chính thức)
  const monthsSinceOfficial = differenceInCalendarMonths(targetDate, officialDate)
  
  let availableToUse = totalEntitlement
  let restrictionNote: string | null = null

  // If within the first 6 months (covering the 5 month period roughly, let's be precise)
  // "05 tháng đầu tiên" -> Months 0, 1, 2, 3, 4. At month 5 (start of 6th month), restriction lifts?
  // Or is it a rolling accrual? "5 tháng đầu... mỗi tháng chỉ có 1 phép"
  // Let's interpret: Max available = (MonthIndex + 1) * 1 for the first 5 months.
  
  if (targetMonth < MONTHLY_LEAVE_CAP_START.slice(0, 7) && monthsSinceOfficial < 5 && monthsSinceOfficial >= 0) {
      restrictionNote = "Nhân viên đang trong thời gian thử việc/mới chính thức (dưới 5 tháng), quỹ phép được giới hạn 1 ngày/tháng."
      // Cap available leave to 1 day per month passed (inclusive of current month?)
      // Usually you earn leave at the END of the month.
      // But user demand "mỗi tháng chỉ có 1 phép". Let's assume 1 day becomes available at start or end.
      // Let's be generous: 1 day per month started.
      const accrued = monthsSinceOfficial + 1 
      // If total entitlement for the year is LESS than accrual (e.g. joined late Dec), cap it.
      availableToUse = Math.min(accrued, totalEntitlement)
  }

  const remaining = Math.max(0, availableToUse - usedDays)
  
  return {
    totalEntitlement,
    availableToUse,
    remaining,
    restrictionNote
  }
}

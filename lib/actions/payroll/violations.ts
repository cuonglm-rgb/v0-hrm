"use server"

import { toDateStringVN, getTimePartsVN } from "@/lib/utils/date-utils"
import type { AttendanceViolation, ShiftInfo } from "./types"

// =============================================
// ATTENDANCE VIOLATIONS
// =============================================

export async function getEmployeeViolations(
  supabase: any,
  employeeId: string,
  startDate: string,
  endDate: string,
  // Giờ ca theo từng ngày: ca có thể hết hiệu lực giữa kỳ
  getShift: (dateStr: string) => ShiftInfo
): Promise<AttendanceViolation[]> {
  const violations: AttendanceViolation[] = []

  // Lấy attendance logs - bao gồm cả logs có check_in và logs chỉ có check_out (quên check_in)
  const { data: logs } = await supabase
    .from("attendance_logs")
    .select("check_in, check_out")
    .eq("employee_id", employeeId)
    .or(`and(check_in.gte.${startDate},check_in.lte.${endDate}T23:59:59),and(check_out.gte.${startDate},check_out.lte.${endDate}T23:59:59)`)

  // Lấy danh sách ngày đặc biệt kèm phạm vi nhân viên
  const { data: specialWorkDays } = await supabase
    .from("special_work_days")
    .select(`*, assigned_employees:special_work_day_employees(employee_id)`)
    .gte("work_date", startDate)
    .lte("work_date", endDate)

  const specialDayMap = new Map<string, any>()
  for (const day of specialWorkDays || []) {
    const assignedEmps = day.assigned_employees || []
    if (assignedEmps.length > 0 && !assignedEmps.some((ae: any) => ae.employee_id === employeeId)) {
      continue
    }
    specialDayMap.set(day.work_date, day)
  }

  // Lấy phiếu đã approved
  const { data: approvedRequests } = await supabase
    .from("employee_requests")
    .select(`
      from_date,
      to_date,
      request_date,
      request_time,
      from_time,
      to_time,
      request_type:request_types!request_type_id(code)
    `)
    .eq("employee_id", employeeId)
    .eq("status", "approved")
    .or(`and(from_date.lte.${endDate},to_date.gte.${startDate}),and(request_date.gte.${startDate},request_date.lte.${endDate})`)

  const approvedByDate = new Map<string, string[]>()
  // Map để lưu giờ trong phiếu quên chấm công (để bổ sung check_in/check_out)
  const forgotCheckinTimeByDate = new Map<string, string>()
  const forgotCheckoutTimeByDate = new Map<string, string>()
  // Map phiếu làm bù đi muộn/về sớm: date -> to_time (giờ kết thúc ca mới)
  const makeupShiftEndByDate = new Map<string, string>()
  
  console.log(`[Violations] Tìm thấy ${approvedRequests?.length || 0} phiếu đã duyệt`)
  
  for (const req of approvedRequests || []) {
    const reqType = req.request_type as any
    if (reqType?.code) {
      // Xử lý phiếu có date range (from_date -> to_date)
      if (req.from_date && req.to_date) {
        const fromDate = new Date(req.from_date)
        const toDate = new Date(req.to_date)
        
        // Lặp qua tất cả các ngày trong khoảng
        for (let d = new Date(fromDate); d <= toDate; d.setDate(d.getDate() + 1)) {
          const dateStr = toDateStringVN(d)
          console.log(`[Violations] Phiếu date range: ngày=${dateStr}, loại=${reqType.code}`)
          const types = approvedByDate.get(dateStr) || []
          types.push(reqType.code)
          approvedByDate.set(dateStr, types)
        }
      }
      // Xử lý phiếu chỉ có 1 ngày (request_date)
      else if (req.request_date) {
        console.log(`[Violations] Phiếu single date: ngày=${req.request_date}, loại=${reqType.code}`)
        const types = approvedByDate.get(req.request_date) || []
        types.push(reqType.code)
        approvedByDate.set(req.request_date, types)
        
        // Lưu giờ trong phiếu quên chấm công (chỉ cho single date)
        if (reqType.code === "forgot_checkin" && req.request_time) {
          forgotCheckinTimeByDate.set(req.request_date, req.request_time)
          console.log(`[Violations] Phiếu quên chấm công đến ngày ${req.request_date} lúc ${req.request_time}`)
        }
        if (reqType.code === "forgot_checkout" && req.request_time) {
          forgotCheckoutTimeByDate.set(req.request_date, req.request_time)
          console.log(`[Violations] Phiếu quên chấm công về ngày ${req.request_date} lúc ${req.request_time}`)
        }

        if (reqType.code === "late_early_makeup" && req.to_time) {
          const toTime = req.to_time.slice(0, 5)
          const existing = makeupShiftEndByDate.get(req.request_date)
          if (!existing || toTime > existing) {
            makeupShiftEndByDate.set(req.request_date, toTime)
          }
          console.log(`[Violations] Phiếu làm bù ngày ${req.request_date} -> effectiveShiftEnd = ${toTime}`)
        }
      }
    }
  }

  if (logs) {
    console.log(`[Violations] Xử lý ${logs.length} attendance logs`)

    for (const log of logs) {
      // Xác định ngày của log - ưu tiên check_in, nếu không có thì dùng check_out
      let dateStr: string
      let checkInDate: Date | null = null
      let checkInMinutes = 0
      let hasCheckIn = false
      
      if (log.check_in) {
        checkInDate = new Date(log.check_in)
        dateStr = toDateStringVN(checkInDate)
        const { hours: checkInHour, minutes: checkInMin } = getTimePartsVN(checkInDate)
        checkInMinutes = checkInHour * 60 + checkInMin
        hasCheckIn = true
      } else if (log.check_out) {
        // Trường hợp chỉ có check_out (quên check_in)
        const checkOutDate = new Date(log.check_out)
        dateStr = toDateStringVN(checkOutDate)
      } else {
        // Không có cả check_in và check_out - bỏ qua
        continue
      }

      const shift = getShift(dateStr)
      let breakStartMinutes = 0
      let breakEndMinutes = 0
      if (shift.breakStart && shift.breakEnd) {
        const [bsH, bsM] = shift.breakStart.split(":").map(Number)
        const [beH, beM] = shift.breakEnd.split(":").map(Number)
        breakStartMinutes = bsH * 60 + bsM
        breakEndMinutes = beH * 60 + beM
      }

      // ƯU TIÊN: Nếu có phiếu quên chấm công đến đã duyệt → dùng giờ trong phiếu
      // thay vì giờ check_in gốc (vì check_in gốc có thể sai)
      const forgotCheckinTime = forgotCheckinTimeByDate.get(dateStr)
      if (forgotCheckinTime) {
        const [hour, minute] = forgotCheckinTime.split(":").map(Number)
        checkInMinutes = hour * 60 + minute
        hasCheckIn = true
        console.log(`[Violations] Ngày ${dateStr}: Dùng giờ từ phiếu forgot_checkin: ${forgotCheckinTime} (${checkInMinutes} phút) - ưu tiên phiếu over check_in gốc`)
      } else if (!hasCheckIn && log.check_out) {
        // Không có phiếu forgot_checkin và không có check_in gốc → check_in thiếu
        // (hasCheckIn vẫn = false)
      }

      const approvedRequestTypes = approvedByDate.get(dateStr) || []
      const hasApprovedRequest = approvedRequestTypes.length > 0

      // Kiểm tra ngày đặc biệt
      const specialDay = specialDayMap.get(dateStr)
      const isSpecialDay = !!specialDay
      const allowEarlyLeave = specialDay?.allow_early_leave ?? false
      const allowLateArrival = specialDay?.allow_late_arrival ?? false

      let effectiveShiftStart = shift.startTime
      let effectiveShiftEnd = shift.endTime
      if (specialDay?.custom_start_time) {
        effectiveShiftStart = specialDay.custom_start_time.slice(0, 5)
      }
      if (specialDay?.custom_end_time) {
        effectiveShiftEnd = specialDay.custom_end_time.slice(0, 5)
      }

      const makeupEnd = makeupShiftEndByDate.get(dateStr)
      let completedMakeupWork = false
      if (makeupEnd && makeupEnd > effectiveShiftEnd) {
        console.log(`[Violations] Ngày ${dateStr}: Nâng effectiveShiftEnd từ ${effectiveShiftEnd} lên ${makeupEnd} (phiếu làm bù)`)
        effectiveShiftEnd = makeupEnd
      }

      const [shiftH, shiftM] = effectiveShiftStart.split(":").map(Number)
      const shiftStartMinutes = shiftH * 60 + shiftM
      const [shiftEndH, shiftEndM] = effectiveShiftEnd.split(":").map(Number)
      const shiftEndMinutes = shiftEndH * 60 + shiftEndM

      let checkOutMinutes = 0
      let hasCheckOut = false
      // ƯU TIÊN: Nếu có phiếu quên chấm công về đã duyệt → dùng giờ trong phiếu
      // thay vì giờ check_out gốc (vì check_out gốc có thể sai, ví dụ nhân viên chấm công đến 2 lần)
      const forgotCheckoutTime = forgotCheckoutTimeByDate.get(dateStr)
      if (forgotCheckoutTime) {
        const [hour, minute] = forgotCheckoutTime.split(":").map(Number)
        checkOutMinutes = hour * 60 + minute
        hasCheckOut = true
        console.log(`[Violations] Ngày ${dateStr}: Dùng giờ từ phiếu forgot_checkout: ${forgotCheckoutTime} (${checkOutMinutes} phút) - ưu tiên phiếu over check_out gốc`)
      } else if (log.check_out) {
        const checkOutDate = new Date(log.check_out)
        const { hours: checkOutHour, minutes: checkOutMin } = getTimePartsVN(checkOutDate)
        checkOutMinutes = checkOutHour * 60 + checkOutMin
        hasCheckOut = true
      }

      // Calculate completedMakeupWork flag
      if (makeupEnd) {
        const [makeupH, makeupM] = makeupEnd.split(":").map(Number)
        const makeupEndMinutes = makeupH * 60 + makeupM
        completedMakeupWork = hasCheckOut && checkOutMinutes >= makeupEndMinutes
        console.log(`[Violations] Ngày ${dateStr}: makeupEnd=${makeupEnd} (${makeupEndMinutes} phút), checkOut=${checkOutMinutes} phút, completedMakeupWork=${completedMakeupWork}`)
      }

      let isHalfDay = false
      let lateMinutes = 0
      let earlyMinutes = 0
      let forgotCheckOut = false
      let forgotCheckIn = false
      
      // Kiểm tra xem có phiếu quên chấm công không
      const hasForgotCheckinRequest = forgotCheckinTimeByDate.has(dateStr)
      const hasForgotCheckoutRequest = forgotCheckoutTimeByDate.has(dateStr)
      
      console.log(`[Violations] Ngày ${dateStr}: check_in=${log.check_in ? 'có' : 'không'}, check_out=${log.check_out ? 'có' : 'không'}, phiếu_checkin=${hasForgotCheckinRequest}, phiếu_checkout=${hasForgotCheckoutRequest}`)
      
      // ƯU TIÊN: Nếu có phiếu quên chấm công được duyệt → TÍNH LÀ VI PHẠM
      if (hasForgotCheckinRequest) {
        forgotCheckIn = true
        console.log(`[Violations] Ngày ${dateStr}: Có phiếu quên chấm công đến - TÍNH LÀ VI PHẠM`)
        lateMinutes = 0
        earlyMinutes = 0
        isHalfDay = false
      } else if (hasForgotCheckoutRequest && !shift.singleCheckPerDay) {
        forgotCheckOut = true
        console.log(`[Violations] Ngày ${dateStr}: Có phiếu quên chấm công về - TÍNH LÀ VI PHẠM`)
        
        // Kiểm tra xem giờ checkout trong phiếu có trước giờ nghỉ trưa không
        if (breakStartMinutes > 0 && breakEndMinutes > 0 && checkOutMinutes <= breakEndMinutes) {
          // Checkout trước/trong giờ nghỉ → chỉ làm nửa ngày sáng
          isHalfDay = true
          console.log(`[Violations] Ngày ${dateStr}: Phiếu checkout lúc ${Math.floor(checkOutMinutes/60)}:${String(checkOutMinutes%60).padStart(2,'0')} - chỉ làm ca sáng`)
        } else {
          isHalfDay = false
        }
        
        lateMinutes = 0
        earlyMinutes = 0
      }
      // Nếu không có phiếu, kiểm tra check_in/check_out gốc
      else if (!log.check_in) {
        forgotCheckIn = true
        lateMinutes = 0
        earlyMinutes = 0
        isHalfDay = false
      } 
      else if (!log.check_out) {
        if (shift.singleCheckPerDay) {
          // Ca chỉ chấm công 1 lần/ngày: không có check-out là bình thường.
          // Coi như ngày làm đầy đủ để không mất phụ cấp / không bị phạt quên chấm công.
          hasCheckOut = true
          forgotCheckOut = false
          lateMinutes = Math.max(0, checkInMinutes - shiftStartMinutes)
          earlyMinutes = 0
          isHalfDay = false
          console.log(`[Violations] Ngày ${dateStr}: Ca chỉ chấm công 1 lần/ngày - bỏ qua vi phạm quên check-out`)
        } else {
          forgotCheckOut = true
          lateMinutes = 0
          earlyMinutes = 0
          isHalfDay = false
        }
      } else {
        // Có đủ check_in và check_out - tính vi phạm đơn giản
        
        if (breakStartMinutes > 0 && breakEndMinutes > 0) {
          // Có giờ nghỉ trưa - kiểm tra xem có làm đủ 2 ca không
          
          if (checkOutMinutes >= shiftEndMinutes) {
            // Checkout sau hoặc đúng giờ tan ca → full day
            isHalfDay = false
            lateMinutes = Math.max(0, checkInMinutes - shiftStartMinutes)
            earlyMinutes = 0
          } else if (checkOutMinutes <= breakEndMinutes && shiftEndMinutes > breakEndMinutes) {
            // Checkout trước/trong giờ nghỉ (chỉ áp dụng khi ca kết thúc sau break)
            isHalfDay = true
            lateMinutes = Math.max(0, checkInMinutes - shiftStartMinutes)
            
            if (checkOutMinutes < breakStartMinutes) {
              earlyMinutes = breakStartMinutes - checkOutMinutes
            }
            
            console.log(`[Violations] Ngày ${dateStr}: Chỉ làm ca sáng (checkout lúc ${Math.floor(checkOutMinutes/60)}:${String(checkOutMinutes%60).padStart(2,'0')})`)
          } else {
            // Checkout sau giờ nghỉ nhưng trước giờ tan ca → làm cả ngày, về sớm
            isHalfDay = false
            lateMinutes = Math.max(0, checkInMinutes - shiftStartMinutes)
            earlyMinutes = shiftEndMinutes - checkOutMinutes
          }
        } else {
          // Không có giờ nghỉ trưa → tính đơn giản
          lateMinutes = Math.max(0, checkInMinutes - shiftStartMinutes)
          if (checkOutMinutes < shiftEndMinutes) {
            earlyMinutes = shiftEndMinutes - checkOutMinutes
          }
        }

        // ĐÃ BỎ logic bù trừ: đi sớm không được bù về sớm
        // Lý do: Để được tính phụ cấp, nhân viên phải:
        // - Vào đúng giờ hoặc sớm (không muộn)
        // - Ra đúng giờ hoặc muộn (không được về sớm, dù chỉ 1 phút)
      }

      if (isSpecialDay) {
        if (allowLateArrival) lateMinutes = 0
        if (allowEarlyLeave) earlyMinutes = 0
      }

      // =============================================
      // LOGIC TÍNH "VẮNG MẶT" (isAbsent)
      // =============================================
      // Đã BỎ logic tự động đánh dấu vắng mặt khi đi muộn > 60 phút
      // Lý do: Nhân viên đi muộn vẫn được tính công, chỉ bị phạt đi muộn
      // isAbsent chỉ dùng cho các trường hợp đặc biệt khác (nếu có)
      // =============================================
      const finalIsAbsent = false

      violations.push({
        date: dateStr,
        lateMinutes,
        earlyMinutes,
        isHalfDay,
        isAbsent: finalIsAbsent,
        hasApprovedRequest,
        approvedRequestTypes,
        forgotCheckIn,
        forgotCheckOut,
        hasCheckIn,
        hasCheckOut,
        completedMakeupWork,
      })
    }
  }

  return violations
}

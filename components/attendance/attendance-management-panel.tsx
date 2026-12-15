"use client"

import { useState, useRef, useMemo, useEffect } from "react"
import { Button } from "@/components/ui/button"
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from "@/components/ui/card"
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from "@/components/ui/table"
import { Badge } from "@/components/ui/badge"
import { Input } from "@/components/ui/input"
import { Label } from "@/components/ui/label"
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from "@/components/ui/dialog"
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from "@/components/ui/select"
import {
  Tooltip,
  TooltipContent,
  TooltipProvider,
  TooltipTrigger,
} from "@/components/ui/tooltip"
import {
  importAttendanceGroups,
  generateAttendanceTemplate,
} from "@/lib/actions/attendance-import-actions"
import { parseAttendanceSheet } from "@/lib/utils/attendance-excel-parse"
import type { AttendanceLogWithRelations, WorkShift, SpecialWorkDay, EmployeeRequestWithRelations } from "@/lib/types/database"
import { findLateEarlyMakeupForDeficitDate } from "@/lib/utils/makeup-utils"
import type { Holiday } from "@/lib/actions/attendance-actions"
import type { SaturdaySchedule } from "@/lib/actions/saturday-schedule-actions"
import { formatDateVN, formatTimeVN, formatSourceVN, toDateStringVN } from "@/lib/utils/date-utils"
import { resolveShiftForDate } from "@/lib/utils/shift-utils"
import { Upload, Download, FileSpreadsheet, CheckCircle, XCircle, AlertCircle, AlertTriangle, Clock, Filter, Search, Loader2, Calendar } from "lucide-react"
import { usePagination } from "@/hooks/use-pagination"
import { useSaturdayConfig } from "@/hooks/use-saturday-config"
import { DEFAULT_SATURDAY_CONFIG, isSaturdayOffForEmployee, type SaturdayDefaultConfig } from "@/lib/utils/saturday-utils"
import { DataPagination } from "@/components/shared/data-pagination"

interface AttendanceManagementPanelProps {
  attendanceLogs: (AttendanceLogWithRelations & { employee?: { shift?: WorkShift | null } | null })[]
  specialDays?: SpecialWorkDay[]
  holidays?: Holiday[]
  leaveRequests?: EmployeeRequestWithRelations[]
  saturdaySchedules?: SaturdaySchedule[]
}

interface ImportResult {
  success: boolean
  total: number
  imported: number
  skipped: number
  errors: string[]
}

interface AttendanceViolation {
  type: "late" | "early_leave" | "no_checkin" | "no_checkout"
  minutes?: number
  message: string
}

// Hàm kiểm tra vi phạm chấm công
function checkViolations(
  checkIn: string | null,
  checkOut: string | null,
  shift: WorkShift | null | undefined,
  specialDay?: { allow_early_leave: boolean; allow_late_arrival: boolean; custom_start_time?: string | null; custom_end_time?: string | null } | null,
  options?: { isAfternoonOnly?: boolean; isMorningOnly?: boolean },
  makeupRequest?: { to_time?: string | null } | null
): AttendanceViolation[] {
  const violations: AttendanceViolation[] = []

  if (!shift) return violations

  // Parse shift times - ưu tiên giờ tùy chỉnh từ special day
  const shiftStart = specialDay?.custom_start_time?.slice(0, 5) || shift.start_time?.slice(0, 5) // "08:00"
  const shiftEnd = specialDay?.custom_end_time?.slice(0, 5) || shift.end_time?.slice(0, 5) // "17:00"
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

  // Check late arrival (bỏ qua nếu là ngày đặc biệt cho phép đi muộn)
  if (checkIn && !specialDay?.allow_late_arrival) {
    const checkInTime = new Date(checkIn)
    const checkInHHMM = `${String(checkInTime.getHours()).padStart(2, "0")}:${String(checkInTime.getMinutes()).padStart(2, "0")}`

    // Nếu là làm buổi chiều (nghỉ buổi sáng), so sánh với giờ kết thúc nghỉ trưa thay vì giờ bắt đầu ca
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
          : `Đi muộn ${lateMinutes} phút (vào lúc ${checkInHHMM}, ca bắt đầu ${compareTime})`,
      })
    }
  } else if (!checkIn) {
    violations.push({
      type: "no_checkin",
      message: "Quên chấm công vào",
    })
  }

  // Check early leave (bỏ qua nếu là ngày đặc biệt cho phép về sớm)
  if (checkOut && !specialDay?.allow_early_leave) {
    const checkOutTime = new Date(checkOut)
    const checkOutHHMM = `${String(checkOutTime.getHours()).padStart(2, "0")}:${String(checkOutTime.getMinutes()).padStart(2, "0")}`

    // Nếu là làm buổi sáng (nghỉ buổi chiều), so sánh với giờ bắt đầu nghỉ trưa thay vì giờ kết thúc ca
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
  } else if (!checkOut && checkIn && !shift.single_check_per_day) {
    // Có check in nhưng không có check out
    // (ca chỉ chấm công 1 lần/ngày thì không bắt buộc check-out)
    violations.push({
      type: "no_checkout",
      message: "Quên chấm công ra",
    })
  }

  return violations
}

// Hàm xác định loại nửa ngày làm việc
function detectHalfDayWork(
  checkIn: string | null,
  checkOut: string | null,
  shift: WorkShift | null | undefined,
  specialDay?: any
): { isHalfDayWork: boolean; isAfternoonOnly: boolean; isMorningOnly: boolean } {
  let isHalfDayWork = false
  let isAfternoonOnly = false
  let isMorningOnly = false

  if (checkIn && checkOut && shift) {
    const checkInDate = new Date(checkIn)
    const checkOutDate = new Date(checkOut)
    const checkInMinutes = checkInDate.getHours() * 60 + checkInDate.getMinutes()
    const checkOutMinutes = checkOutDate.getHours() * 60 + checkOutDate.getMinutes()

    const breakStart = shift.break_start?.slice(0, 5) || "12:00"
    const breakEnd = shift.break_end?.slice(0, 5) || "13:00"
    const [bsH, bsM] = breakStart.split(":").map(Number)
    const [beH, beM] = breakEnd.split(":").map(Number)
    const breakStartMinutes = bsH * 60 + bsM
    const breakEndMinutes = beH * 60 + beM

    const effectiveEnd = specialDay?.custom_end_time?.slice(0, 5) || shift.end_time?.slice(0, 5) || "17:00"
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

  return { isHalfDayWork, isAfternoonOnly, isMorningOnly }
}

// Hàm kiểm tra xem có phải ngày cuối tuần không
// Chủ nhật luôn nghỉ, Thứ 7 theo lịch mặc định công ty (cấu hình ở Settings) hoặc lịch riêng
function isSaturdayOff(
  date: Date,
  employeeId: string,
  saturdaySchedules: SaturdaySchedule[] = [],
  saturdayConfig: SaturdayDefaultConfig = DEFAULT_SATURDAY_CONFIG
): boolean {
  // Format date để so sánh
  const dateStr = `${date.getFullYear()}-${String(date.getMonth() + 1).padStart(2, '0')}-${String(date.getDate()).padStart(2, '0')}`

  // Lọc các schedule của nhân viên này
  const employeeSchedules = saturdaySchedules.filter(s => s.employee_id === employeeId)

  return isSaturdayOffForEmployee(dateStr, employeeSchedules, saturdayConfig)
}

function isWeekend(
  date: Date,
  employeeId: string,
  saturdaySchedules: SaturdaySchedule[] = [],
  saturdayConfig: SaturdayDefaultConfig = DEFAULT_SATURDAY_CONFIG
): boolean {
  const day = date.getDay()
  // Chủ nhật luôn nghỉ
  if (day === 0) return true
  // Thứ 7 theo lịch mặc định hoặc lịch tùy chỉnh
  if (day === 6) return isSaturdayOff(date, employeeId, saturdaySchedules, saturdayConfig)
  return false
}

// Hàm kiểm tra xem ngày có phải ngày lễ không
function getHolidayForDate(date: string, holidays: Holiday[]): Holiday | undefined {
  return holidays.find((h) => h.holiday_date === date)
}

// Ngày nghỉ theo lịch (CN / T7 nghỉ / lễ) mà nhân viên đi làm theo phiếu tăng ca đã duyệt.
// Đây là tăng ca thuần: không xét nửa ngày, đi muộn, về sớm theo ca thường (khớp với cách tính lương).
function isOvertimeOnOffDay(
  date: string | null,
  employeeId: string | null | undefined,
  leaveRequests: EmployeeRequestWithRelations[],
  holidays: Holiday[],
  specialDay: { is_makeup_workday?: boolean | null } | null | undefined,
  saturdaySchedules: SaturdaySchedule[],
  saturdayConfig: SaturdayDefaultConfig
): boolean {
  if (!date || !employeeId) return false
  const isOffDay =
    !!getHolidayForDate(date, holidays) ||
    (!specialDay?.is_makeup_workday && isWeekend(new Date(date), employeeId, saturdaySchedules, saturdayConfig))
  if (!isOffDay) return false
  return leaveRequests.some(
    (r) =>
      r.employee_id === employeeId &&
      r.status === "approved" &&
      (r.request_type as { code?: string })?.code === "overtime" &&
      r.request_date === date
  )
}

// Hàm kiểm tra xem ngày có phiếu nghỉ được duyệt không
function getLeaveRequestForDate(date: string, employeeId: string, leaveRequests: EmployeeRequestWithRelations[]) {
  return leaveRequests.find((req) => {
    if (!req.from_date || !req.to_date || req.employee_id !== employeeId) return false
    return date >= req.from_date && date <= req.to_date
  })
}

// Phiếu đi muộn/về sớm làm bù đã duyệt cho ngày (request_date = ngày làm bù, có to_time)
function getLateEarlyMakeupForDate(
  date: string,
  employeeId: string,
  leaveRequests: EmployeeRequestWithRelations[]
): { to_time: string } | null {
  const req = leaveRequests.find(
    (r) =>
      r.employee_id === employeeId &&
      r.status === "approved" &&
      (r.request_type as { code?: string })?.code === "late_early_makeup" &&
      r.request_date === date &&
      r.to_time
  )
  if (!req?.to_time) return null
  const toTime = req.to_time.slice(0, 5)
  return { to_time: toTime }
}

export function AttendanceManagementPanel({ attendanceLogs, specialDays = [], holidays = [], leaveRequests = [], saturdaySchedules = [] }: AttendanceManagementPanelProps) {
  const currentDate = new Date()
  const [importing, setImporting] = useState(false)
  const [downloading, setDownloading] = useState(false)
  const [importResult, setImportResult] = useState<ImportResult | null>(null)
  const [showResultDialog, setShowResultDialog] = useState(false)
  const [selectedFile, setSelectedFile] = useState<File | null>(null)
  const [importProgress, setImportProgress] = useState<string>("")
  const fileInputRef = useRef<HTMLInputElement>(null)
  const saturdayConfig = useSaturdayConfig()

  // Bộ lọc dữ liệu chấm công
  const [filterMonth, setFilterMonth] = useState<string>((currentDate.getMonth() + 1).toString())
  const [filterYear, setFilterYear] = useState<string>(currentDate.getFullYear().toString())
  const [filterStatus, setFilterStatus] = useState<string>("all")
  const [filterEmployee, setFilterEmployee] = useState<string>("")

  // Tạo map để tra cứu nhanh special days
  const specialDaysMap = useMemo(() => {
    const map = new Map<string, SpecialWorkDay>()
    specialDays.forEach((day) => {
      map.set(day.work_date, day)
    })
    return map
  }, [specialDays])

  // Lọc dữ liệu chấm công và kết hợp với leave requests
  const combinedData = useMemo(() => {
    // Bước 1: Lọc attendance logs
    const filtered = attendanceLogs.filter((log) => {
      const dateSource = log.check_in || log.check_out
      if (!dateSource) return false
      
      const logDate = new Date(dateSource)
      const logMonth = logDate.getMonth() + 1
      const logYear = logDate.getFullYear()
      
      // Lọc theo tháng/năm
      if (filterMonth !== "all" && logMonth !== parseInt(filterMonth)) return false
      if (filterYear !== "all" && logYear !== parseInt(filterYear)) return false
      
      // Lọc theo nhân viên
      if (filterEmployee) {
        const searchLower = filterEmployee.toLowerCase()
        const matchName = log.employee?.full_name?.toLowerCase().includes(searchLower)
        const matchCode = log.employee?.employee_code?.toLowerCase().includes(searchLower)
        if (!matchName && !matchCode) return false
      }
      
      // Lọc theo trạng thái
      if (filterStatus !== "all") {
        const shift = resolveShiftForDate(log.employee?.shift, toDateStringVN(dateSource))
        const logDateOnly = dateSource.split('T')[0]
        const specialDay = logDateOnly ? specialDaysMap.get(logDateOnly) : null
        // Tăng ca vào ngày nghỉ theo lịch: không xét nửa ngày / vi phạm theo ca thường
        const overtimeOnOffDay = isOvertimeOnOffDay(logDateOnly, log.employee_id, leaveRequests, holidays, specialDay, saturdaySchedules, saturdayConfig)
        const halfDayInfo = overtimeOnOffDay
          ? { isHalfDayWork: false, isAfternoonOnly: false, isMorningOnly: false }
          : detectHalfDayWork(log.check_in, log.check_out, shift, specialDay)
        const makeup = logDateOnly && log.employee_id ? getLateEarlyMakeupForDate(logDateOnly, log.employee_id, leaveRequests) : null
        const deficitMakeup = logDateOnly && log.employee_id ? findLateEarlyMakeupForDeficitDate(logDateOnly, log.employee_id, leaveRequests) : null
        const violations = overtimeOnOffDay ? [] : checkViolations(log.check_in, log.check_out, shift, specialDay, halfDayInfo, makeup)
        // Ngày thiếu công gốc đã có phiếu làm bù -> không còn là vi phạm
        const deficitMadeUp = !!deficitMakeup && violations.length > 0 &&
          violations.every((v) => v.type === "late" || v.type === "early_leave")
        const hasViolation = violations.length > 0 && !deficitMadeUp

        if (filterStatus === "violation" && !hasViolation) return false
        if (filterStatus === "complete" && (hasViolation || !log.check_out)) return false
        if (filterStatus === "incomplete" && log.check_out) return false
      }
      
      return true
    })

    // Bước 2: Tạo map các ngày đã có attendance log (theo employee_id + date)
    const attendanceMap = new Map<string, typeof filtered[0]>()
    filtered.forEach(log => {
      const dateSource = log.check_in || log.check_out
      if (dateSource && log.employee_id) {
        const dateOnly = dateSource.split('T')[0]
        const key = `${log.employee_id}_${dateOnly}`
        attendanceMap.set(key, log)
      }
    })

    // Bước 3: Thêm các ngày có leave request nhưng không có attendance log
    const result = [...filtered]
    
    leaveRequests.forEach(req => {
      if (!req.from_date || !req.to_date || !req.employee_id) return
      
      // Kiểm tra filter nhân viên
      if (filterEmployee) {
        const searchLower = filterEmployee.toLowerCase()
        const matchName = req.employee?.full_name?.toLowerCase().includes(searchLower)
        const matchCode = req.employee?.employee_code?.toLowerCase().includes(searchLower)
        if (!matchName && !matchCode) return
      }

      // Tạo danh sách các ngày trong khoảng leave request
      const fromDate = new Date(req.from_date)
      const toDate = new Date(req.to_date)
      const current = new Date(fromDate)

      while (current <= toDate) {
        const dateStr = `${current.getFullYear()}-${String(current.getMonth() + 1).padStart(2, '0')}-${String(current.getDate()).padStart(2, '0')}`
        const key = `${req.employee_id}_${dateStr}`

        // Kiểm tra filter tháng/năm
        const logMonth = current.getMonth() + 1
        const logYear = current.getFullYear()
        if (filterMonth !== "all" && logMonth !== parseInt(filterMonth)) {
          current.setDate(current.getDate() + 1)
          continue
        }
        if (filterYear !== "all" && logYear !== parseInt(filterYear)) {
          current.setDate(current.getDate() + 1)
          continue
        }

        // Nếu ngày này chưa có attendance log, tạo một entry giả
        if (!attendanceMap.has(key)) {
          result.push({
            id: `leave_${req.id}_${dateStr}`,
            employee_id: req.employee_id,
            check_in: null,
            check_out: null,
            source: 'manual' as const,
            created_at: dateStr,
            updated_at: dateStr,
            employee: req.employee as any,
          } as any)
        }

        current.setDate(current.getDate() + 1)
      }
    })

    // Sắp xếp theo ngày giảm dần
    return result.sort((a, b) => {
      const dateA = a.check_in || a.check_out || a.created_at || ''
      const dateB = b.check_in || b.check_out || b.created_at || ''
      return dateB.localeCompare(dateA)
    })
  }, [attendanceLogs, filterMonth, filterYear, filterStatus, filterEmployee, specialDaysMap, leaveRequests])

  const {
    paginatedData: paginatedLogs,
    currentPage,
    totalPages,
    pageSize,
    totalItems: totalCombined,
    setPage,
    setPageSize,
  } = usePagination(combinedData, 50)

  useEffect(() => {
    setPage(1)
  }, [filterMonth, filterYear, filterStatus, filterEmployee, setPage])

  // Lấy danh sách năm từ dữ liệu
  const availableYears = useMemo(() => {
    const years = new Set<number>()
    attendanceLogs.forEach((log) => {
      const dateSource = log.check_in || log.check_out
      if (dateSource) {
        years.add(new Date(dateSource).getFullYear())
      }
    })
    return Array.from(years).sort((a, b) => b - a)
  }, [attendanceLogs])

  const handleFileChange = (e: React.ChangeEvent<HTMLInputElement>) => {
    const file = e.target.files?.[0]
    if (file) {
      // Validate file type
      const validTypes = [
        "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet",
        "application/vnd.ms-excel",
      ]
      if (!validTypes.includes(file.type) && !file.name.endsWith(".xlsx") && !file.name.endsWith(".xls")) {
        setImportResult({
          success: false,
          total: 0,
          imported: 0,
          skipped: 0,
          errors: ["Chỉ hỗ trợ file Excel (.xlsx, .xls)"],
        })
        setShowResultDialog(true)
        return
      }
      setSelectedFile(file)
      // Import trực tiếp, không cần chọn tháng/năm nữa
      handleImportFile(file)
    }
  }

  // Số nhóm (nhân viên + ngày) gửi lên server mỗi request.
  // Giữ payload nhỏ hơn nhiều so với giới hạn 4.5MB body của Vercel.
  const IMPORT_CHUNK_SIZE = 1000

  const handleImportFile = async (file: File) => {
    setImporting(true)
    setImportProgress("Đang đọc file...")

    try {
      // Parse Excel ngay trên trình duyệt: chỉ gửi lên server dữ liệu đã gộp,
      // tránh upload cả file (Vercel trả 413 khi body > 4.5MB).
      // Load xlsx động để không nhét thư viện này vào bundle ban đầu
      const XLSX = await import("xlsx")
      const buffer = await file.arrayBuffer()
      const workbook = XLSX.read(buffer, { type: "array" })
      const worksheet = workbook.Sheets[workbook.SheetNames[0]]
      const rawData = XLSX.utils.sheet_to_json(worksheet, { header: 1 }) as unknown[][]
      const parsed = parseAttendanceSheet(rawData)

      if (!parsed.success) {
        setImportResult({
          success: false,
          total: 0,
          imported: 0,
          skipped: 0,
          errors: parsed.errors,
        })
        setShowResultDialog(true)
        return
      }

      const { groups } = parsed
      let imported = 0
      let skipped = parsed.skipped
      const errors: string[] = [...parsed.errors]
      let failed = false

      const totalChunks = Math.max(1, Math.ceil(groups.length / IMPORT_CHUNK_SIZE))
      for (let i = 0; i < groups.length; i += IMPORT_CHUNK_SIZE) {
        const chunkIndex = Math.floor(i / IMPORT_CHUNK_SIZE) + 1
        setImportProgress(`Đang import phần ${chunkIndex}/${totalChunks}...`)

        const result = await importAttendanceGroups(groups.slice(i, i + IMPORT_CHUNK_SIZE))
        imported += result.imported
        skipped += result.skipped
        errors.push(...result.errors)
        if (!result.success) failed = true
      }

      setImportResult({
        success: !failed,
        total: parsed.total,
        imported,
        skipped,
        errors: errors.slice(0, 10),
      })
      setShowResultDialog(true)
    } catch (error) {
      setImportResult({
        success: false,
        total: 0,
        imported: 0,
        skipped: 0,
        errors: [
          `Lỗi khi import: ${error instanceof Error ? error.message : "Lỗi không xác định"}`,
        ],
      })
      setShowResultDialog(true)
    } finally {
      setImporting(false)
      setImportProgress("")
      setSelectedFile(null)
      if (fileInputRef.current) {
        fileInputRef.current.value = ""
      }
    }
  }

  const handleImport = async () => {
    if (!selectedFile) return
    handleImportFile(selectedFile)
  }

  const handleDownloadTemplate = async () => {
    setDownloading(true)
    try {
      const result = await generateAttendanceTemplate()
      if (result.success && result.data) {
        const byteCharacters = atob(result.data)
        const byteNumbers = new Array(byteCharacters.length)
        for (let i = 0; i < byteCharacters.length; i++) {
          byteNumbers[i] = byteCharacters.charCodeAt(i)
        }
        const byteArray = new Uint8Array(byteNumbers)
        const blob = new Blob([byteArray], {
          type: "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet",
        })

        const url = URL.createObjectURL(blob)
        const a = document.createElement("a")
        a.href = url
        a.download = "mau_cham_cong.xlsx"
        document.body.appendChild(a)
        a.click()
        document.body.removeChild(a)
        URL.revokeObjectURL(url)
      }
    } catch (error) {
      console.error("Error downloading template:", error)
    } finally {
      setDownloading(false)
    }
  }

  return (
    <div className="space-y-6">
      {/* Import Section */}
      <Card>
        <CardHeader>
          <CardTitle className="flex items-center gap-2">
            <FileSpreadsheet className="h-5 w-5" />
            Import chấm công từ Excel
          </CardTitle>
          <CardDescription>
            Upload file Excel để import dữ liệu chấm công hàng loạt
          </CardDescription>
        </CardHeader>
        <CardContent>
          <div className="flex flex-col sm:flex-row gap-4">
            <div className="flex-1">
              <Input
                ref={fileInputRef}
                type="file"
                accept=".xlsx,.xls"
                onChange={handleFileChange}
                disabled={importing}
                className="cursor-pointer"
              />
              <p className="text-sm text-muted-foreground mt-2">
                Hỗ trợ file .xlsx, .xls
              </p>
            </div>
            <div className="flex gap-2">
              <Button
                variant="outline"
                onClick={handleDownloadTemplate}
                disabled={downloading}
                className="gap-2"
              >
                <Download className="h-4 w-4" />
                {downloading ? "Đang tải..." : "Tải file mẫu"}
              </Button>
            </div>
          </div>

          {/* Format guide */}
          <div className="mt-4 p-4 bg-muted/50 rounded-lg">
            <h4 className="font-medium mb-2">Định dạng file Excel:</h4>
            <div className="overflow-x-auto">
              <table className="text-sm border-collapse w-full">
                <thead>
                  <tr className="border-b">
                    <th className="px-3 py-1 text-left">Mã N.Viên</th>
                    <th className="px-3 py-1 text-left">Tên nhân viên</th>
                    <th className="px-3 py-1 text-left">Phòng ban</th>
                    <th className="px-3 py-1 text-left">Chức vụ</th>
                    <th className="px-3 py-1 text-left">Ngày</th>
                    <th className="px-3 py-1 text-left">Thứ</th>
                    <th className="px-3 py-1 text-left">Vào</th>
                    <th className="px-3 py-1 text-left">Ra</th>
                  </tr>
                </thead>
                <tbody>
                  <tr>
                    <td className="px-3 py-1">2</td>
                    <td className="px-3 py-1">Nguyễn Văn A</td>
                    <td className="px-3 py-1">Văn phòng</td>
                    <td className="px-3 py-1">Nhân viên</td>
                    <td className="px-3 py-1">02/01/2026</td>
                    <td className="px-3 py-1">Sáu</td>
                    <td className="px-3 py-1">7:53</td>
                    <td className="px-3 py-1">17:25</td>
                  </tr>
                </tbody>
              </table>
            </div>
            <p className="text-xs text-muted-foreground mt-2">
              * Chỉ cần các cột: Mã N.Viên, Ngày (dd/mm/yyyy), Vào, Ra. Các cột khác có thể bỏ qua.
            </p>
          </div>
        </CardContent>
      </Card>

      {/* Attendance List */}
      <Card>
        <CardHeader>
          <CardTitle>Dữ liệu chấm công</CardTitle>
          <CardDescription>Vi phạm được đánh dấu màu đỏ</CardDescription>
        </CardHeader>
        <CardContent className="space-y-4">
          {/* Bộ lọc */}
          <div className="flex flex-wrap gap-3 items-center p-3 bg-muted/50 rounded-lg">
            <Filter className="h-4 w-4 text-muted-foreground" />
            <div className="flex items-center gap-2">
              <span className="text-sm text-muted-foreground">Tháng:</span>
              <Select value={filterMonth} onValueChange={setFilterMonth}>
                <SelectTrigger className="w-[100px]">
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
            <div className="flex items-center gap-2 flex-1 min-w-[200px]">
              <Search className="h-4 w-4 text-muted-foreground" />
              <Input
                placeholder="Tìm theo tên hoặc mã NV..."
                value={filterEmployee}
                onChange={(e) => setFilterEmployee(e.target.value)}
                className="h-9"
              />
            </div>
            <span className="text-sm text-muted-foreground">
              {totalCombined} bản ghi
            </span>
          </div>

          <TooltipProvider>
            <Table>
              <TableHeader>
                <TableRow>
                  <TableHead>Nhân viên</TableHead>
                  <TableHead>Ngày</TableHead>
                  <TableHead>Giờ vào</TableHead>
                  <TableHead>Giờ ra</TableHead>
                  <TableHead>Ca làm</TableHead>
                  <TableHead>Nguồn</TableHead>
                  <TableHead>Trạng thái</TableHead>
                </TableRow>
              </TableHeader>
              <TableBody>
                {paginatedLogs.length === 0 ? (
                  <TableRow>
                    <TableCell colSpan={7} className="text-center text-muted-foreground">
                      Không có dữ liệu chấm công
                    </TableCell>
                  </TableRow>
                ) : (
                  paginatedLogs.map((log) => {
                    const dateSource = log.check_in || log.check_out || log.created_at
                    const shift = resolveShiftForDate(log.employee?.shift, toDateStringVN(dateSource))
                    const logDateOnly = dateSource ? dateSource.split('T')[0] : null
                    const specialDay = logDateOnly ? specialDaysMap.get(logDateOnly) : null
                    // Tăng ca vào ngày nghỉ theo lịch: không xét nửa ngày / vi phạm theo ca thường
                    const overtimeOnOffDay = isOvertimeOnOffDay(logDateOnly, log.employee_id, leaveRequests, holidays, specialDay, saturdaySchedules, saturdayConfig)
                    const halfDayInfo = overtimeOnOffDay
                      ? { isHalfDayWork: false, isAfternoonOnly: false, isMorningOnly: false }
                      : detectHalfDayWork(log.check_in, log.check_out, shift, specialDay)
                    const makeup = logDateOnly && log.employee_id ? getLateEarlyMakeupForDate(logDateOnly, log.employee_id, leaveRequests) : null
                    // Ngày thiếu công gốc được bù bằng phiếu làm bù nộp ở ngày khác
                    const deficitMakeup = logDateOnly && log.employee_id ? findLateEarlyMakeupForDeficitDate(logDateOnly, log.employee_id, leaveRequests) : null
                    const violations = overtimeOnOffDay ? [] : checkViolations(log.check_in, log.check_out, shift, specialDay, halfDayInfo, makeup)
                    const hasViolation = violations.length > 0
                    const isLate = violations.some((v) => v.type === "late")
                    const isEarlyLeave = violations.some((v) => v.type === "early_leave")
                    const noCheckIn = violations.some((v) => v.type === "no_checkin")
                    const noCheckOut = violations.some((v) => v.type === "no_checkout")

                    const hasOnlyTimeViolation = (isLate || isEarlyLeave) && !noCheckIn && !noCheckOut
                    const deficitMadeUp = !!deficitMakeup && hasOnlyTimeViolation
                    let madeUp = false
                    let madeUpTooltip = ""
                    if (makeup && log.check_out && hasOnlyTimeViolation) {
                      const [toH, toM] = makeup.to_time.split(":").map(Number)
                      const toMinutes = toH * 60 + toM
                      const outDate = new Date(log.check_out)
                      const outMinutes = outDate.getHours() * 60 + outDate.getMinutes()
                      if (outMinutes >= toMinutes) {
                        madeUp = true
                        madeUpTooltip = `Đã làm bù (checkout đủ giờ theo phiếu đến ${makeup.to_time})`
                      }
                    }

                    // Kiểm tra ngày lễ và cuối tuần
                    const holiday = logDateOnly ? getHolidayForDate(logDateOnly, holidays) : null
                    const isHolidayDay = !!holiday
                    const holidayName = holiday?.name || "Nghỉ lễ"
                    const dateObj = logDateOnly ? new Date(logDateOnly) : new Date()
                    // Ngày làm bù của công ty là ngày làm việc kể cả rơi vào CN/T7
                    const isWeekendDay = !specialDay?.is_makeup_workday && isWeekend(dateObj, log.employee_id || '', saturdaySchedules, saturdayConfig)

                    // Kiểm tra phiếu nghỉ
                    const leaveRequest = logDateOnly && log.employee_id ? getLeaveRequestForDate(logDateOnly, log.employee_id, leaveRequests) : null
                    const hasApprovedLeave = !!leaveRequest
                    const leaveTypeName = leaveRequest?.request_type?.name || "Nghỉ phép"

                    // Kiểm tra xem có phải entry chỉ có leave request không có attendance log
                    const isLeaveOnly = !log.check_in && !log.check_out && hasApprovedLeave

                    return (
                      <TableRow key={log.id} className={
                        isLeaveOnly ? "bg-blue-50" :
                        halfDayInfo.isHalfDayWork ? "bg-yellow-50" :
                        madeUp || deficitMadeUp ? "" :
                        hasViolation ? "bg-red-50" :
                        specialDay ? "bg-blue-50" : ""
                      }>
                        <TableCell>
                          <div>
                            <div className="font-medium">{log.employee?.full_name}</div>
                            <div className="text-sm text-muted-foreground">
                              {log.employee?.employee_code}
                            </div>
                          </div>
                        </TableCell>
                        <TableCell>
                          <div>
                            {formatDateVN(dateSource)}
                            {specialDay && (
                              <Badge variant="outline" className="ml-2 text-xs bg-blue-100 text-blue-700">
                                {specialDay.reason}
                              </Badge>
                            )}
                          </div>
                        </TableCell>
                        <TableCell>
                          {isLeaveOnly ? (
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
                          ) : log.check_in ? (
                            <span className="text-green-600">{formatTimeVN(log.check_in)}</span>
                          ) : (
                            <span className="text-muted-foreground">-</span>
                          )}
                        </TableCell>
                        <TableCell>
                          {isLeaveOnly ? (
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
                          {shift ? (
                            <Badge variant="outline" className="font-mono text-xs">
                              <Clock className="h-3 w-3 mr-1" />
                              {shift.start_time?.slice(0, 5)}-{shift.end_time?.slice(0, 5)}
                            </Badge>
                          ) : (
                            <span className="text-muted-foreground text-xs">Chưa có ca</span>
                          )}
                        </TableCell>
                        <TableCell>
                          {isLeaveOnly ? (
                            <span className="text-muted-foreground">-</span>
                          ) : (
                            <Badge variant="outline">{formatSourceVN(log.source)}</Badge>
                          )}
                        </TableCell>
                        <TableCell>
                          {isLeaveOnly ? (
                            <Badge className="bg-blue-100 text-blue-800 gap-1">
                              <Calendar className="h-3 w-3" />
                              {leaveTypeName}
                            </Badge>
                          ) : halfDayInfo.isHalfDayWork ? (
                            hasApprovedLeave ? (
                              <Badge className="bg-yellow-100 text-yellow-800 gap-1">
                                <Calendar className="h-3 w-3" />
                                Nghỉ nửa ngày phép năm
                              </Badge>
                            ) : (
                              <Badge className="bg-yellow-100 text-yellow-800 gap-1">
                                <AlertTriangle className="h-3 w-3" />
                                Nghỉ nửa ngày không phép
                              </Badge>
                            )
                          ) : madeUp ? (
                            <Tooltip>
                              <TooltipTrigger>
                                <Badge className="bg-green-100 text-green-800 gap-1">
                                  <CheckCircle className="h-3 w-3" />
                                  Hoàn thành
                                </Badge>
                              </TooltipTrigger>
                              <TooltipContent>{madeUpTooltip}</TooltipContent>
                            </Tooltip>
                          ) : deficitMadeUp ? (
                            <Tooltip>
                              <TooltipTrigger>
                                <Badge className="bg-blue-100 text-blue-800 gap-1">
                                  <Calendar className="h-3 w-3" />
                                  {deficitMakeup?.request_type?.name || "Làm bù"}
                                </Badge>
                              </TooltipTrigger>
                              <TooltipContent>
                                {`Đã có phiếu làm bù ngày ${formatDateVN(deficitMakeup!.request_date)}`}
                              </TooltipContent>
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
                        </TableCell>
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
            totalItems={totalCombined}
          />
        </CardContent>
      </Card>

      {/* Import Loading Dialog */}
      <Dialog open={importing} onOpenChange={() => {}}>
        <DialogContent className="sm:max-w-md" onPointerDownOutside={(e) => e.preventDefault()}>
          <DialogHeader>
            <DialogTitle className="flex items-center gap-2">
              <Loader2 className="h-5 w-5 animate-spin text-primary" />
              Đang import dữ liệu
            </DialogTitle>
            <DialogDescription>
              Vui lòng chờ trong giây lát...
            </DialogDescription>
          </DialogHeader>
          <div className="flex flex-col items-center justify-center py-8 space-y-4">
            <div className="relative">
              <div className="w-16 h-16 border-4 border-muted rounded-full"></div>
              <div className="w-16 h-16 border-4 border-primary border-t-transparent rounded-full animate-spin absolute top-0 left-0"></div>
            </div>
            <div className="text-center space-y-1">
              <p className="text-sm font-medium">Đang xử lý file: {selectedFile?.name}</p>
              <p className="text-xs text-muted-foreground">
                {importProgress || "Hệ thống đang đọc và import dữ liệu chấm công"}
              </p>
            </div>
          </div>
        </DialogContent>
      </Dialog>

      {/* Import Result Dialog */}
      <Dialog open={showResultDialog} onOpenChange={setShowResultDialog}>
        <DialogContent>
          <DialogHeader>
            <DialogTitle className="flex items-center gap-2">
              {importResult?.success ? (
                <>
                  <CheckCircle className="h-5 w-5 text-green-500" />
                  Import hoàn tất
                </>
              ) : (
                <>
                  <XCircle className="h-5 w-5 text-red-500" />
                  Import thất bại
                </>
              )}
            </DialogTitle>
            <DialogDescription>Kết quả import dữ liệu chấm công</DialogDescription>
          </DialogHeader>

          {importResult && (
            <div className="space-y-4">
              <div className="grid grid-cols-3 gap-4">
                <div className="p-3 bg-muted/50 rounded-lg text-center">
                  <p className="text-2xl font-bold">{importResult.total}</p>
                  <p className="text-sm text-muted-foreground">Tổng dòng</p>
                </div>
                <div className="p-3 bg-green-50 rounded-lg text-center">
                  <p className="text-2xl font-bold text-green-600">{importResult.imported}</p>
                  <p className="text-sm text-muted-foreground">Thành công</p>
                </div>
                <div className="p-3 bg-red-50 rounded-lg text-center">
                  <p className="text-2xl font-bold text-red-600">{importResult.skipped}</p>
                  <p className="text-sm text-muted-foreground">Bỏ qua</p>
                </div>
              </div>

              {importResult.errors.length > 0 && (
                <div className="p-3 bg-red-50 rounded-lg">
                  <div className="flex items-center gap-2 mb-2">
                    <AlertCircle className="h-4 w-4 text-red-500" />
                    <span className="font-medium text-red-700">Lỗi:</span>
                  </div>
                  <ul className="text-sm text-red-600 space-y-1 max-h-40 overflow-y-auto">
                    {importResult.errors.map((error, i) => (
                      <li key={i}>• {error}</li>
                    ))}
                  </ul>
                </div>
              )}
            </div>
          )}

          <DialogFooter>
            <Button onClick={() => setShowResultDialog(false)}>Đóng</Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>
    </div>
  )
}

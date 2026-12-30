"use server"

import { createClient, createServiceClient } from "@/lib/supabase/server"
import { revalidatePath } from "next/cache"
import type { RequestType, EmployeeRequestWithRelations, EligibleApprover, CustomField, RequestTypeApproverWithRelations } from "@/lib/types/database"
import { getNowVN, calculateLeaveDays } from "@/lib/utils/date-utils"
import { validateTimeSlot, validateNoOverlap } from "@/lib/utils/time-slot-utils"
import {
  calculateAvailableBalance,
  calculateLeaveEntitlement,
  getLeaveDaysInMonth,
  getLeaveMonths,
  getLeaveStartDate,
  isMonthlyLeaveCapped,
  isProbationLeaveDate,
  MONTHLY_LEAVE_CAP_DAYS,
  MONTHLY_LEAVE_CAP_MONTHS,
  MONTHLY_LEAVE_CAP_START,
} from "@/lib/utils/leave-utils"
import { warnIfTruncated } from "@/lib/utils/postgrest-limit"
import { isMakeupRequestType, isEmployeeOffDay, isSameMonth, LINKED_DEFICIT_DATE_KEY, LINKED_DEFICIT_LINKS_KEY, getMakeupDeficitLinks, getCompanyHolidayDatesForEmployee, type MakeupDeficitLink } from "@/lib/utils/makeup-utils"
import { getSaturdayDefaultConfig } from "@/lib/actions/work-schedule-settings-actions"
import { getEmployeeViolations } from "./payroll/violations"
import type { ShiftInfo } from "./payroll/types"
import { resolveShiftForDate } from "@/lib/utils/shift-utils"
import { differenceInDays, parseISO, startOfDay } from "date-fns"
import { getCurrentSequentialStep, isApproverAtCurrentStep, getSatisfiedStepsWithPending } from "@/lib/utils/approval-utils"

// Ngày làm bù của công ty (special_work_days.is_makeup_workday) áp dụng cho nhân viên trong khoảng ngày.
// Những ngày này là ngày làm việc kể cả rơi vào CN/T7.
async function getEmployeeMakeupWorkDates(
  supabase: Awaited<ReturnType<typeof createClient>>,
  employeeId: string,
  fromDate: string,
  toDate: string
): Promise<string[]> {
  const { data } = await supabase
    .from("special_work_days")
    .select("work_date, assigned_employees:special_work_day_employees(employee_id)")
    .eq("is_makeup_workday", true)
    .gte("work_date", fromDate)
    .lte("work_date", toDate)

  return getCompanyHolidayDatesForEmployee(data as any, employeeId)
}

// =============================================
// REQUEST TYPES (Loại phiếu)
// =============================================

export async function listRequestTypes(activeOnly = true): Promise<RequestType[]> {
  const supabase = await createClient()

  let query = supabase
    .from("request_types")
    .select("*")
    .order("display_order", { ascending: true })

  if (activeOnly) {
    query = query.eq("is_active", true)
  }

  const { data, error } = await query

  if (error) {
    console.error("Error listing request types:", error)
    return []
  }

  return data || []
}

export async function getRequestType(id: string): Promise<RequestType | null> {
  const supabase = await createClient()

  const { data, error } = await supabase
    .from("request_types")
    .select("*")
    .eq("id", id)
    .single()

  if (error) {
    console.error("Error getting request type:", error)
    return null
  }

  return data
}

export async function createRequestType(input: {
  name: string
  code: string
  description?: string
  requires_date_range?: boolean
  requires_single_date?: boolean
  requires_time?: boolean
  requires_time_range?: boolean
  requires_reason?: boolean
  requires_attachment?: boolean
  affects_attendance?: boolean
  affects_payroll?: boolean
  deduct_leave_balance?: boolean
  approval_mode?: "any" | "all"
  min_approver_level?: number | null
  max_approver_level?: number | null
  submission_deadline?: number | null
  custom_fields?: CustomField[] | null
  display_order?: number
  allows_multiple_time_slots?: boolean
}) {
  const supabase = await createClient()

  const { error } = await supabase.from("request_types").insert({
    name: input.name,
    code: input.code.toLowerCase().replace(/\s+/g, "_"),
    description: input.description,
    requires_date_range: input.requires_date_range ?? true,
    requires_single_date: input.requires_single_date ?? false,
    requires_time: input.requires_time ?? false,
    requires_time_range: input.requires_time_range ?? false,
    requires_reason: input.requires_reason ?? true,
    requires_attachment: input.requires_attachment ?? false,
    affects_attendance: input.affects_attendance ?? false,
    affects_payroll: input.affects_payroll ?? false,
    deduct_leave_balance: input.deduct_leave_balance ?? false,
    approval_mode: input.approval_mode ?? "any",
    min_approver_level: input.min_approver_level,
    max_approver_level: input.max_approver_level,
    submission_deadline: input.submission_deadline,
    custom_fields: input.custom_fields || null,
    display_order: input.display_order ?? 0,
    allows_multiple_time_slots: input.allows_multiple_time_slots ?? false,
  })

  if (error) {
    console.error("Error creating request type:", error)
    return { success: false, error: error.message }
  }

  revalidatePath("/dashboard/leave-approval")
  return { success: true }
}

export async function updateRequestTypeOrder(
  items: { id: string; display_order: number }[]
): Promise<{ success: boolean; error?: string }> {
  const supabase = await createClient()

  for (const item of items) {
    const { error } = await supabase
      .from("request_types")
      .update({ display_order: item.display_order })
      .eq("id", item.id)

    if (error) {
      console.error("Error updating request type order:", error)
      return { success: false, error: error.message }
    }
  }

  revalidatePath("/dashboard/leave-approval")
  return { success: true }
}

export async function updateRequestType(
  id: string,
  input: Partial<{
    name: string
    description: string
    requires_date_range: boolean
    requires_single_date: boolean
    requires_time: boolean
    requires_time_range: boolean
    requires_reason: boolean
    requires_attachment: boolean
    affects_attendance: boolean
    affects_payroll: boolean
    deduct_leave_balance: boolean
    approval_mode: "any" | "all"
    min_approver_level: number | null
    max_approver_level: number | null
    submission_deadline: number | null
    custom_fields: CustomField[] | null
    is_active: boolean
    display_order: number
    allows_multiple_time_slots: boolean
  }>
) {
  const supabase = await createClient()

  const { error } = await supabase
    .from("request_types")
    .update(input)
    .eq("id", id)

  if (error) {
    console.error("Error updating request type:", error)
    return { success: false, error: error.message }
  }

  revalidatePath("/dashboard/leave-approval")
  return { success: true }
}

export async function deleteRequestType(id: string) {
  const supabase = await createClient()

  // Check if any requests use this type
  const { data: requests } = await supabase
    .from("employee_requests")
    .select("id")
    .eq("request_type_id", id)
    .limit(1)

  if (requests && requests.length > 0) {
    return { success: false, error: "Không thể xóa loại phiếu đã có phiếu sử dụng" }
  }

  const { error } = await supabase
    .from("request_types")
    .delete()
    .eq("id", id)

  if (error) {
    console.error("Error deleting request type:", error)
    return { success: false, error: error.message }
  }

  revalidatePath("/dashboard/leave-approval")
  return { success: true }
}


// =============================================
// EMPLOYEE REQUESTS (Phiếu yêu cầu)
// =============================================

// Lấy thông tin quyền duyệt của user hiện tại
export async function getCurrentApproverInfo() {
  const supabase = await createClient()

  const { data: { user } } = await supabase.auth.getUser()
  if (!user) return null

  const { data: employee } = await supabase
    .from("employees")
    .select(`
      id,
      full_name,
      position_id,
      position:positions!position_id(id, name, level)
    `)
    .eq("user_id", user.id)
    .single()

  if (!employee) return null

  // Lấy roles của user
  const { data: userRoles } = await supabase
    .from("user_roles")
    .select(`
      role:roles!role_id(code, name)
    `)
    .eq("user_id", user.id)

  return {
    employeeId: employee.id,
    fullName: employee.full_name,
    positionId: employee.position_id,
    positionName: (employee.position as any)?.name || null,
    positionLevel: (employee.position as any)?.level || 0,
    roles: userRoles?.map((ur: any) => ur.role?.code).filter(Boolean) || []
  }
}

// Kiểm tra xem user có quyền duyệt phiếu không (dựa trên level chức vụ hoặc role HR/Admin)
export async function checkCanApproveRequests(): Promise<boolean> {
  const supabase = await createClient()

  const { data: { user } } = await supabase.auth.getUser()
  if (!user) return false

  // Kiểm tra xem user có phải HR/Admin không - họ luôn có quyền duyệt
  const { data: userRoles } = await supabase
    .from("user_roles")
    .select(`role:roles!role_id(code)`)
    .eq("user_id", user.id)

  const isHrOrAdmin = userRoles?.some((ur: any) =>
    ur.role?.code === 'admin' || ur.role?.code === 'hr'
  )

  if (isHrOrAdmin) return true

  // Lấy level chức vụ của user
  const { data: employee } = await supabase
    .from("employees")
    .select(`
      id,
      position:positions!position_id(level)
    `)
    .eq("user_id", user.id)
    .single()

  if (!employee) return false

  const userLevel = (employee.position as any)?.level || 0

  // Lấy tất cả loại phiếu đang active
  const { data: requestTypes } = await supabase
    .from("request_types")
    .select("min_approver_level, max_approver_level")
    .eq("is_active", true)

  if (!requestTypes || requestTypes.length === 0) return false

  // Kiểm tra xem user có nằm trong khoảng level duyệt của bất kỳ loại phiếu nào không
  for (const rt of requestTypes) {
    const minLevel = rt.min_approver_level || 0
    const maxLevel = rt.max_approver_level || 999

    if (userLevel >= minLevel && userLevel <= maxLevel) {
      return true
    }
  }

  return false
}

export async function listEmployeeRequests(filters?: {
  status?: string
  request_type_id?: string
  employee_id?: string
}): Promise<EmployeeRequestWithRelations[]> {
  const supabase = await createClient()

  let query = supabase
    .from("employee_requests")
    .select(`
      *,
      employee:employees!employee_id(id, full_name, employee_code, department_id),
      approver:employees!approver_id(id, full_name),
      canceller:employees!employee_requests_cancelled_by_fkey(id, full_name, employee_code),
      request_type:request_types!request_type_id(*),
      time_slots:request_time_slots(*)
    `)
    .order("created_at", { ascending: false })

  if (filters?.status) query = query.eq("status", filters.status)
  if (filters?.request_type_id) query = query.eq("request_type_id", filters.request_type_id)
  if (filters?.employee_id) query = query.eq("employee_id", filters.employee_id)

  const { data, error } = await query.limit(100)

  if (error) {
    console.error("Error listing employee requests:", error)
    return []
  }

  warnIfTruncated("listEmployeeRequests", data)

  return (data || []) as EmployeeRequestWithRelations[]
}

// Lấy danh sách phiếu kèm trạng thái duyệt của người dùng hiện tại
// Cho người duyệt: chỉ lấy phiếu mà họ được chỉ định duyệt hoặc có quyền duyệt theo level
export async function listEmployeeRequestsWithMyApprovalStatus(filters?: {
  status?: string
  request_type_id?: string
  employee_id?: string
  /**
   * Chỉ lấy lịch sử từ ngày này trở đi (YYYY-MM-DD). Phiếu đang chờ duyệt
   * (pending) luôn được lấy hết dù cũ đến đâu - không được để sót phiếu cần xử lý.
   *
   * Không truyền = lấy tất cả. Nhưng cẩn thận: PostgREST cắt kết quả ở 1000 dòng
   * và KHÔNG báo lỗi, nên lấy tất cả sẽ âm thầm mất phiếu cũ khi bảng vượt 1000.
   */
  historyFrom?: string
}): Promise<(EmployeeRequestWithRelations & { my_approval_status?: string; can_approve_now?: boolean })[]> {
  const supabase = await createClient()

  const { data: { user } } = await supabase.auth.getUser()
  if (!user) return []

  // Lấy thông tin employee và level của user hiện tại
  const { data: currentEmployee } = await supabase
    .from("employees")
    .select(`
      id,
      position:positions!position_id(level)
    `)
    .eq("user_id", user.id)
    .single()

  if (!currentEmployee) return []

  // Lấy roles của user
  const { data: userRoles } = await supabase
    .from("user_roles")
    .select(`
      role:roles!role_id(code)
    `)
    .eq("user_id", user.id)

  const roleCodes = userRoles?.map((ur: any) => ur.role?.code).filter(Boolean) || []
  const isHROrAdmin = roleCodes.includes("hr") || roleCodes.includes("admin")
  const userLevel = (currentEmployee.position as any)?.level || 0

  // Nếu là HR/Admin, lấy tất cả phiếu
  if (isHROrAdmin) {
    let query = supabase
      .from("employee_requests")
      .select(`
        *,
        employee:employees!employee_id(id, full_name, employee_code, department_id),
        approver:employees!approver_id(id, full_name),
        canceller:employees!employee_requests_cancelled_by_fkey(id, full_name, employee_code),
        request_type:request_types!request_type_id(*),
        time_slots:request_time_slots(*)
      `)
      .order("created_at", { ascending: false })

    if (filters?.status) query = query.eq("status", filters.status)
    if (filters?.request_type_id) query = query.eq("request_type_id", filters.request_type_id)
    if (filters?.employee_id) query = query.eq("employee_id", filters.employee_id)
    // Giới hạn lịch sử nhưng luôn giữ lại phiếu đang chờ duyệt
    if (filters?.historyFrom) {
      query = query.or(`status.eq.pending,created_at.gte.${filters.historyFrom}`)
    }

    const { data, error } = await query

    if (error) {
      console.error("Error listing employee requests:", error)
      return []
    }

    warnIfTruncated("listEmployeeRequestsWithMyApprovalStatus (HR/Admin)", data)

    // Lấy trạng thái duyệt của user hiện tại cho các phiếu
    const requestIds = data?.map(r => r.id) || []
    const { data: myApprovals } = await supabase
      .from("request_assigned_approvers")
      .select("request_id, status")
      .eq("approver_id", currentEmployee.id)
      .in("request_id", requestIds)

    const approvalMap = new Map(myApprovals?.map(a => [a.request_id, a.status]) || [])

    return (data || []).map(r => ({
      ...r,
      my_approval_status: approvalMap.get(r.id) || undefined
    })) as (EmployeeRequestWithRelations & { my_approval_status?: string })[]
  }

  // Nếu không phải HR/Admin, chỉ lấy phiếu mà user được chỉ định duyệt.
  //
  // Lấy bằng MỘT truy vấn join (request_assigned_approvers!inner) thay vì gom hết id phiếu
  // từng được gán rồi .in("id", [...]). Cách cũ hỏng dần theo thời gian với người duyệt lâu năm:
  //  - danh sách id dài ra mãi -> URL hàng chục KB, vượt giới hạn header và truy vấn lỗi hẳn;
  //  - số dòng vượt 1000 -> PostgREST cắt cụt âm thầm, phiếu biến mất khỏi danh sách chờ duyệt.
  // Giờ bộ lọc thời gian (historyFrom) áp ngay trong truy vấn nên kết quả chỉ gồm phiếu đang xem.
  let query = supabase
    .from("employee_requests")
    .select(`
      *,
      employee:employees!employee_id(id, full_name, employee_code, department_id),
      approver:employees!approver_id(id, full_name),
      canceller:employees!employee_requests_cancelled_by_fkey(id, full_name, employee_code),
      request_type:request_types!request_type_id(*),
      time_slots:request_time_slots(*),
      my_assignments:request_assigned_approvers!inner(status, display_order)
    `)
    .eq("my_assignments.approver_id", currentEmployee.id)
    .order("created_at", { ascending: false })

  if (filters?.status) query = query.eq("status", filters.status)
  if (filters?.request_type_id) query = query.eq("request_type_id", filters.request_type_id)
  if (filters?.employee_id) query = query.eq("employee_id", filters.employee_id)
  // Giới hạn lịch sử nhưng luôn giữ lại phiếu đang chờ duyệt
  if (filters?.historyFrom) {
    query = query.or(`status.eq.pending,created_at.gte.${filters.historyFrom}`)
  }

  const { data, error } = await query

  if (error) {
    console.error("Error listing employee requests:", error)
    return []
  }

  warnIfTruncated("listEmployeeRequestsWithMyApprovalStatus", data)

  const rows = (data || []) as any[]

  // Trạng thái + bước duyệt của chính user trên từng phiếu.
  // Cùng 1 người có thể được gán nhiều bước trong 1 phiếu: ưu tiên dòng pending có bước nhỏ nhất
  // (để canApproveNow đúng khi đến lượt bước sớm nhất của họ)
  const approvalMap = new Map<string, string>()
  const myDisplayOrderByRequest = new Map<string, number>()
  for (const r of rows) {
    const mine = (r.my_assignments || []) as { status: string; display_order: number | null }[]
    const myPending = mine.filter(a => a.status === "pending")
    const chosen = myPending.length > 0
      ? myPending.reduce((min, a) => ((a.display_order ?? 1) < (min.display_order ?? 1) ? a : min))
      : mine[0]
    if (chosen) {
      approvalMap.set(r.id, chosen.status)
      myDisplayOrderByRequest.set(r.id, chosen.display_order ?? 1)
    }
  }

  // Tính bước hiện tại (bước nhỏ nhất còn pending) cho các phiếu đang chờ duyệt, để UI biết
  // phiếu nào user được phép duyệt ngay. Phiếu đã xử lý xong không cần.
  // Dùng service client để thấy TẤT CẢ assignees (bypass RLS), tránh người bước 2 thấy phiếu chưa qua bước 1.
  // Chia lô 100 id để URL luôn ngắn dù số phiếu chờ có nhiều đến đâu.
  const pendingRequestIds: string[] = rows.filter(r => r.status === "pending").map(r => r.id)
  const currentStepByRequest = new Map<string, number>()
  if (pendingRequestIds.length > 0) {
    const serviceSupabase = createServiceClient()
    const CHUNK_SIZE = 100
    for (let i = 0; i < pendingRequestIds.length; i += CHUNK_SIZE) {
      const { data: pendingApprovers, error: stepError } = await serviceSupabase
        .from("request_assigned_approvers")
        .select("request_id, display_order")
        .in("request_id", pendingRequestIds.slice(i, i + CHUNK_SIZE))
        .eq("status", "pending")

      if (stepError) {
        console.error("Error loading current approval steps:", stepError)
        continue
      }

      warnIfTruncated("listEmployeeRequestsWithMyApprovalStatus (bước hiện tại)", pendingApprovers)

      for (const a of pendingApprovers || []) {
        const order = a.display_order || 1
        const prev = currentStepByRequest.get(a.request_id)
        if (prev === undefined || order < prev) currentStepByRequest.set(a.request_id, order)
      }
    }
  }

  return rows.map(({ my_assignments: _mine, ...r }) => {
    const myStatus = approvalMap.get(r.id)
    const currentStep = currentStepByRequest.get(r.id)
    const myOrder = myDisplayOrderByRequest.get(r.id) ?? 1
    // Loại phiếu "chỉ cần 1 người duyệt" không có thứ tự: ai được gán cũng duyệt được ngay,
    // kể cả phiếu lưu nhiều bước (khớp với approveEmployeeRequest).
    const isAnyMode = (r.request_type?.approval_mode || "any") === "any"
    const canApproveNow =
      r.status === "pending" &&
      myStatus === "pending" &&
      (isAnyMode || (currentStep != null && myOrder === currentStep))
    return {
      ...r,
      my_approval_status: myStatus,
      can_approve_now: canApproveNow,
    }
  }) as (EmployeeRequestWithRelations & { my_approval_status?: string; can_approve_now?: boolean })[]
}

export async function getMyEmployeeRequests(): Promise<EmployeeRequestWithRelations[]> {
  const supabase = await createClient()

  const { data: { user } } = await supabase.auth.getUser()
  if (!user) return []

  const { data: employee } = await supabase
    .from("employees")
    .select("id")
    .eq("user_id", user.id)
    .single()

  if (!employee) return []

  const { data, error } = await supabase
    .from("employee_requests")
    .select(`
      *,
      request_type:request_types!request_type_id(*),
      approver:employees!approver_id(id, full_name),
      time_slots:request_time_slots(*)
    `)
    .eq("employee_id", employee.id)
    .order("created_at", { ascending: false })

  if (error) {
    console.error("Error fetching my requests:", error)
    return []
  }

  return (data || []) as EmployeeRequestWithRelations[]
}

export async function createEmployeeRequest(input: {
  request_type_id: string
  from_date?: string
  to_date?: string
  request_date?: string
  request_time?: string
  from_time?: string
  to_time?: string
  reason?: string
  attachment_url?: string
  assigned_approver_ids?: string[] // Danh sách người duyệt được chỉ định (legacy, không mang thông tin bước)
  assigned_approvers_with_order?: { approver_id: string; display_order: number }[] // Hỗ trợ nhiều người / bước
  custom_data?: Record<string, string> // Dữ liệu từ custom fields
  time_slots?: { from_time: string; to_time: string }[] // Nhiều khung giờ
}) {
  const supabase = await createClient()

  const { data: { user } } = await supabase.auth.getUser()
  if (!user) return { success: false, error: "Not authenticated" }

  const { data: employee } = await supabase
    .from("employees")
    .select("id")
    .eq("user_id", user.id)
    .single()

  if (!employee) return { success: false, error: "Employee not found" }

  // Validate date range
  if (input.from_date && input.to_date && input.from_date > input.to_date) {
    return { success: false, error: "Ngày bắt đầu phải trước ngày kết thúc" }
  }

  // Validate khung giờ: nếu phiếu cùng ngày và có from_time + to_time → from_time < to_time
  if (input.from_time && input.to_time) {
    const isSameDay = input.request_date || (input.from_date && input.from_date === input.to_date) || (!input.from_date && !input.to_date)
    if (isSameDay) {
      const v = validateTimeSlot(input.from_time, input.to_time)
      if (!v.valid) {
        return { success: false, error: v.error || "Giờ bắt đầu phải trước giờ kết thúc" }
      }
    }
  }

  // Validate người duyệt bắt buộc
  const hasApproversByIds = !!input.assigned_approver_ids && input.assigned_approver_ids.length > 0
  const hasApproversWithOrder =
    !!input.assigned_approvers_with_order && input.assigned_approvers_with_order.length > 0

  if (!hasApproversByIds && !hasApproversWithOrder) {
    return { success: false, error: "Vui lòng chọn ít nhất 1 người duyệt" }
  }

  // Validate số dư phép và thời hạn tạo phiếu
  const { data: requestType } = await supabase
    .from("request_types")
    .select("code, name, affects_payroll, deduct_leave_balance, submission_deadline, allows_multiple_time_slots")
    .eq("id", input.request_type_id)
    .single()

  // Validate deadline (Giới hạn thời gian tạo phiếu)
  if (requestType?.submission_deadline && requestType.submission_deadline > 0) {
    const eventDateStr = input.from_date || input.request_date
    // Nếu eventDateStr < today -> là phiếu bổ sung cho quá khứ
    if (eventDateStr) {
      const eventDate = startOfDay(parseISO(eventDateStr))
      const today = startOfDay(new Date())

      // Nếu ngày sự việc là quá khứ, kiểm tra deadline
      // differenceInDays(later, earlier) returns positive integer
      const dayDiff = differenceInDays(today, eventDate)

      if (dayDiff > requestType.submission_deadline) {
        return {
          success: false,
          error: `Quá hạn tạo phiếu. Quy định yêu cầu tạo trong vòng ${requestType.submission_deadline} ngày sau khi sự việc xảy ra (bạn đang tạo trễ ${dayDiff} ngày).`
        }
      }
    }
  }

  // Chặn tạo phiếu tính công (nghỉ phép/nghỉ không lương/WFH) trùng ngày & khung giờ
  // với phiếu tính công đã tồn tại (chờ duyệt/đã duyệt) — chống cộng trùng công khi tính lương
  const isCountedLeaveType = (code: string, affectsPayroll: boolean): boolean =>
    code !== "overtime" &&
    !isMakeupRequestType(code) &&
    (affectsPayroll || code === "unpaid_leave")

  if (requestType && isCountedLeaveType(requestType.code, requestType.affects_payroll === true)) {
    const newFrom = input.from_date || input.request_date
    const newTo = input.to_date || input.request_date

    if (newFrom && newTo) {
      const { data: existingLeaves } = await supabase
        .from("employee_requests")
        .select(`
          id, status, request_date, from_date, to_date, from_time, to_time,
          time_slots:request_time_slots(from_time, to_time),
          request_type:request_types!request_type_id(code, name, affects_payroll)
        `)
        .eq("employee_id", employee.id)
        .in("status", ["pending", "approved"])
        .or(`and(request_date.gte.${newFrom},request_date.lte.${newTo}),and(from_date.lte.${newTo},to_date.gte.${newFrom})`)

      // Lấy danh sách khung giờ của phiếu; không có giờ → cả ngày (mảng rỗng)
      const getSlots = (slots: { from_time: string; to_time: string }[] | null | undefined, fromTime?: string | null, toTime?: string | null) => {
        const result: { from: string; to: string }[] = []
        if (slots && slots.length > 0) {
          for (const s of slots) {
            if (s.from_time && s.to_time) result.push({ from: s.from_time.slice(0, 5), to: s.to_time.slice(0, 5) })
          }
        } else if (fromTime && toTime) {
          result.push({ from: fromTime.slice(0, 5), to: toTime.slice(0, 5) })
        }
        return result
      }

      const newIsMultiDay = newFrom !== newTo
      const newSlots = newIsMultiDay ? [] : getSlots(input.time_slots, input.from_time, input.to_time)

      for (const ex of existingLeaves || []) {
        const exType = (ex as any).request_type
        if (!exType || !isCountedLeaveType(exType.code, exType.affects_payroll === true)) continue

        const exFrom = ex.from_date || ex.request_date
        const exTo = ex.to_date || ex.request_date
        if (!exFrom || !exTo) continue
        if (exFrom > newTo || exTo < newFrom) continue // không giao ngày

        // Phiếu nhiều ngày hoặc không có khung giờ → coi là chiếm cả ngày
        const exIsMultiDay = exFrom !== exTo
        const exSlots = exIsMultiDay ? [] : getSlots((ex as any).time_slots, ex.from_time, ex.to_time)

        const timeOverlaps =
          newSlots.length === 0 ||
          exSlots.length === 0 ||
          newSlots.some((a) => exSlots.some((b) => a.from < b.to && b.from < a.to))

        if (timeOverlaps) {
          const statusLabel = ex.status === "approved" ? "đã duyệt" : "chờ duyệt"
          const dateLabel = exIsMultiDay ? `${exFrom} → ${exTo}` : exFrom
          return {
            success: false,
            error: `Bạn đã có phiếu "${exType.name}" (${statusLabel}) ngày ${dateLabel} trùng ngày/khung giờ với phiếu này. Vui lòng hủy phiếu cũ hoặc chọn khung giờ khác.`,
          }
        }
      }
    }
  }

  if (requestType && (requestType.deduct_leave_balance || requestType.code.includes("annual"))) {
    const balanceError = await checkLeaveBalance(supabase, employee.id, {
      from_date: input.from_date || null,
      to_date: input.to_date || null,
      from_time: input.from_time || null,
      to_time: input.to_time || null,
    })
    if (balanceError) return { success: false, error: balanceError }

    // Validate ngày nghỉ phép không được trùng với ngày nghỉ của nhân viên
    if (input.from_date && input.to_date) {
      // Lấy lịch làm Thứ 7 và ngày lễ
      const { data: satSchedules } = await supabase
        .from("saturday_work_schedule")
        .select("employee_id, work_date, is_working")
        .eq("employee_id", employee.id)

      const { data: holidays } = await supabase
        .from("holidays")
        .select("holiday_date")
        .gte("holiday_date", input.from_date)
        .lte("holiday_date", input.to_date)

      const saturdayConfig = await getSaturdayDefaultConfig()
      const makeupWorkDates = await getEmployeeMakeupWorkDates(supabase, employee.id, input.from_date, input.to_date)

      // Kiểm tra từng ngày trong khoảng from_date -> to_date
      const startDate = new Date(input.from_date + "T00:00:00Z")
      const endDate = new Date(input.to_date + "T00:00:00Z")
      const offDays: string[] = []

      for (let d = new Date(startDate); d <= endDate; d.setUTCDate(d.getUTCDate() + 1)) {
        const dateStr = `${d.getUTCFullYear()}-${String(d.getUTCMonth() + 1).padStart(2, "0")}-${String(d.getUTCDate()).padStart(2, "0")}`
        if (isEmployeeOffDay(dateStr, satSchedules || [], employee.id, holidays || [], saturdayConfig, [], makeupWorkDates)) {
          offDays.push(dateStr)
        }
      }

      if (offDays.length > 0) {
        const offDaysStr = offDays.map(d => {
          const date = new Date(d + "T00:00:00Z")
          const day = date.getUTCDay()
          const dayName = day === 0 ? "CN" : day === 6 ? "T7" : `T${day + 1}`
          return `${d} (${dayName})`
        }).join(", ")
        return { 
          success: false, 
          error: `Không thể nghỉ phép vào ngày nghỉ của bạn: ${offDaysStr}. Vui lòng chọn ngày làm việc.` 
        }
      }
    }
  }

  // Validate phiếu làm bù
  let normalizedMakeupCustomData: Record<string, unknown> | undefined
  if (requestType && isMakeupRequestType(requestType.code)) {
    const cd = (input.custom_data || {}) as Record<string, unknown>
    let links: MakeupDeficitLink[] = []
    const rawLinks = cd[LINKED_DEFICIT_LINKS_KEY]
    if (Array.isArray(rawLinks) && rawLinks.length > 0) {
      links = rawLinks.filter((l: any) => l && typeof l.deficit_date === "string" && typeof l.amount === "number").map((l: any) => ({ deficit_date: l.deficit_date, amount: l.amount }))
    }
    if (links.length === 0) {
      const single = cd[LINKED_DEFICIT_DATE_KEY] as string | undefined
      if (single) links = [{ deficit_date: single, amount: 1 }]
    }
    if (links.length === 0) {
      return { success: false, error: "Vui lòng chọn ngày thiếu công gốc" }
    }
    if (!input.request_date) {
      return { success: false, error: "Vui lòng chọn ngày làm bù" }
    }

    const firstDeficitDate = links[0].deficit_date
    if (requestType.code === "late_early_makeup" && !isSameMonth(input.request_date, firstDeficitDate)) {
      return { success: false, error: "Phiếu đi muộn/về sớm làm bù chỉ được tạo trong cùng tháng với ngày thiếu công" }
    }

    if (requestType.code === "full_day_makeup") {
      // RULE TẠM THỜI: Chỉ cho phép làm bù trong cùng tháng với ngày thiếu công
      // Để mở lại tính năng làm bù sang tháng khác, comment/xóa đoạn code này
      for (const link of links) {
        if (!isSameMonth(input.request_date, link.deficit_date)) {
          return { 
            success: false, 
            error: "Phiếu làm bù cả ngày chỉ được tạo trong cùng tháng với ngày thiếu công" 
          }
        }
      }

      const totalAmount = links.reduce((s, l) => s + l.amount, 0)
      if (totalAmount > 1) {
        return { success: false, error: "Tổng số ngày bù không được vượt quá 1 ngày" }
      }
      for (const l of links) {
        if (l.amount !== 0.5 && l.amount !== 1) {
          return { success: false, error: "Mỗi ngày thiếu công chỉ được nhập 0,5 hoặc 1 ngày" }
        }
      }

      const { data: satSchedules } = await supabase
        .from("saturday_work_schedule")
        .select("employee_id, work_date, is_working")
        .eq("employee_id", employee.id)

      const { data: holidays } = await supabase
        .from("holidays")
        .select("holiday_date")
        .eq("holiday_date", input.request_date)

      // Ngày nghỉ công ty (special_work_days.is_company_holiday) cũng được coi là ngày nghỉ
      // của nhân viên -> được phép chọn làm ngày làm bù.
      const { data: makeupSpecialDays } = await supabase
        .from("special_work_days")
        .select("work_date, assigned_employees:special_work_day_employees(employee_id)")
        .eq("is_company_holiday", true)
        .eq("work_date", input.request_date)

      const makeupCompanyHolidays = getCompanyHolidayDatesForEmployee(makeupSpecialDays as any, employee.id)

      const makeupSaturdayConfig = await getSaturdayDefaultConfig()

      // Ngày làm bù của công ty là ngày làm việc → không chọn làm ngày làm bù cá nhân được
      const companyMakeupWorkDates = await getEmployeeMakeupWorkDates(supabase, employee.id, input.request_date, input.request_date)

      if (!isEmployeeOffDay(input.request_date, satSchedules || [], employee.id, holidays || [], makeupSaturdayConfig, makeupCompanyHolidays, companyMakeupWorkDates)) {
        return { success: false, error: "Ngày làm bù phải là ngày nghỉ của nhân viên (Chủ nhật, Thứ 7 nghỉ theo lịch, ngày lễ hoặc ngày nghỉ công ty)" }
      }

      // Over-consume: deficit amount và đã consumed theo từng ngày
      const deficitDates = [...new Set(links.map((l) => l.deficit_date))]
      const startDate = deficitDates.reduce((a, b) => (a < b ? a : b))
      const endDate = deficitDates.reduce((a, b) => (a > b ? a : b))
      const { data: empWithShift } = await supabase.from("employees").select("shift_id").eq("id", employee.id).single()
      const shiftId = (empWithShift as any)?.shift_id
      const { data: shiftRow } = shiftId
        ? await supabase.from("work_shifts").select("*").eq("id", shiftId).single()
        : { data: null }
      // Giờ ca theo từng ngày: ngày ngoài thời hạn hiệu lực của ca tính theo ca gốc
      const getShiftInfo = (dateStr: string): ShiftInfo => {
        const shift = resolveShiftForDate(shiftRow, dateStr)
        return {
          startTime: shift?.start_time?.slice(0, 5) || "08:00",
          endTime: shift?.end_time?.slice(0, 5) || "17:00",
          breakStart: shift?.break_start?.slice(0, 5) || null,
          breakEnd: shift?.break_end?.slice(0, 5) || null,
        }
      }
      const violations = await getEmployeeViolations(supabase, employee.id, startDate, endDate, getShiftInfo)
      const deficitAmountByDate: Record<string, number> = {}
      for (const v of violations) {
        if (v.isAbsent) deficitAmountByDate[v.date] = 1
        else if (v.isHalfDay) deficitAmountByDate[v.date] = 0.5
        else if (deficitAmountByDate[v.date] === undefined) deficitAmountByDate[v.date] = 0
      }

      // Thiếu công nửa ngày do NGHỈ SÁNG + LÀM CHIỀU:
      // getEmployeeViolations chỉ đánh dấu isHalfDay cho trường hợp "làm sáng, về trước trưa".
      // Trường hợp ngược lại (check-in sau giờ nghỉ trưa, làm đủ buổi chiều) bị coi là "đi muộn"
      // nên deficit = 0. Bổ sung phát hiện tại đây (chỉ dùng cho validate làm bù) → deficit 0.5.
      const parseHM = (t: string) => {
        const [h, m] = t.split(":").map(Number)
        return h * 60 + m
      }
      for (const v of violations) {
        if (deficitAmountByDate[v.date]) continue // đã có deficit (vắng/half-day sáng)
        const dayShift = getShiftInfo(v.date)
        if (!dayShift.breakStart || !dayShift.breakEnd) continue
        const morningDurationMin = parseHM(dayShift.breakStart) - parseHM(dayShift.startTime)
        const workedFullAfternoon =
          v.hasCheckIn && v.hasCheckOut && !v.forgotCheckIn && !v.forgotCheckOut && v.earlyMinutes === 0
        const missedWholeMorning = morningDurationMin > 0 && v.lateMinutes >= morningDurationMin
        if (workedFullAfternoon && missedWholeMorning) {
          deficitAmountByDate[v.date] = 0.5
        }
      }

      // Lấy saturday schedules và holidays cho các ngày thiếu công
      // để kiểm tra ngày nào là ngày làm việc nhưng không có attendance log (vắng cả ngày)
      const { data: deficitSatSchedules } = await supabase
        .from("saturday_work_schedule")
        .select("employee_id, work_date, is_working")
        .eq("employee_id", employee.id)
        .in("work_date", deficitDates)

      const { data: deficitHolidays } = await supabase
        .from("holidays")
        .select("holiday_date")
        .in("holiday_date", deficitDates)

      const { data: deficitSpecialDays } = await supabase
        .from("special_work_days")
        .select("work_date, assigned_employees:special_work_day_employees(employee_id)")
        .eq("is_company_holiday", true)
        .in("work_date", deficitDates)

      const deficitCompanyHolidays = getCompanyHolidayDatesForEmployee(deficitSpecialDays as any, employee.id)
      const deficitMakeupWorkDates = await getEmployeeMakeupWorkDates(supabase, employee.id, startDate, endDate)

      // Nếu ngày thiếu công là ngày làm việc (không phải off day) nhưng không có violation
      // → nhân viên vắng cả ngày (không chấm công) → deficit = 1
      for (const dd of deficitDates) {
        if (deficitAmountByDate[dd] === undefined) {
          const isOff = isEmployeeOffDay(dd, deficitSatSchedules || [], employee.id, deficitHolidays || [], makeupSaturdayConfig, deficitCompanyHolidays, deficitMakeupWorkDates)
          if (!isOff) {
            deficitAmountByDate[dd] = 1
          }
        }
      }
      const { data: existingMakeup } = await supabase
        .from("employee_requests")
        .select("id, custom_data, request_type:request_types!request_type_id(code)")
        .eq("employee_id", employee.id)
        .eq("status", "approved")
      const consumedByDate: Record<string, number> = {}
      for (const r of existingMakeup || []) {
        if ((r as any).request_type?.code !== "full_day_makeup") continue
        const existingLinks = getMakeupDeficitLinks((r as any).custom_data as Record<string, unknown>)
        for (const el of existingLinks) {
          consumedByDate[el.deficit_date] = (consumedByDate[el.deficit_date] || 0) + el.amount
        }
      }
      for (const link of links) {
        const def = deficitAmountByDate[link.deficit_date] ?? 0
        if (def <= 0) {
          return { success: false, error: `Ngày ${link.deficit_date} không có thiếu công (nửa ngày/cả ngày) để bù` }
        }
        const consumed = consumedByDate[link.deficit_date] || 0
        if (consumed + link.amount > def) {
          return { success: false, error: `Ngày thiếu công ${link.deficit_date} đã được bù đủ (còn lại ${def - consumed} ngày). Không thể bù thêm ${link.amount} ngày.` }
        }
      }

      // Nếu user không chọn giờ cho full_day_makeup → mặc định theo ca làm:
      // bù 0.5 ngày → đầu ca đến nghỉ trưa; bù 1 ngày → đầu ca đến cuối ca
      // (giờ chỉ để hiển thị — nhân viên đi làm bù giờ nào cũng được, không tính phạt/phụ cấp)
      if (!input.from_time || !input.to_time) {
        const makeupDayShift = getShiftInfo(input.request_date)
        input.from_time = makeupDayShift.startTime
        input.to_time = totalAmount <= 0.5 && makeupDayShift.breakStart ? makeupDayShift.breakStart : makeupDayShift.endTime
      }

      normalizedMakeupCustomData = { [LINKED_DEFICIT_LINKS_KEY]: links }
      if (links.length === 1) (normalizedMakeupCustomData as Record<string, string>)[LINKED_DEFICIT_DATE_KEY] = links[0].deficit_date
    } else {
      normalizedMakeupCustomData = { [LINKED_DEFICIT_DATE_KEY]: firstDeficitDate }
    }
    // late_early_makeup vẫn bắt buộc nhập giờ bù
    if (requestType.code === "late_early_makeup" && (!input.from_time || !input.to_time)) {
      return { success: false, error: "Vui lòng nhập giờ bắt đầu và kết thúc làm bù" }
    }
    // Validate khung giờ làm bù: from_time < to_time (cùng ngày)
    if (input.from_time && input.to_time) {
      const v = validateTimeSlot(input.from_time, input.to_time)
      if (!v.valid) {
        return { success: false, error: v.error || "Khung giờ làm bù không hợp lệ" }
      }
    }

    const { data: existingOT } = await supabase
      .from("employee_requests")
      .select("id, from_time, to_time, request_type:request_types!request_type_id(code)")
      .eq("employee_id", employee.id)
      .eq("status", "approved")
      .eq("request_date", input.request_date)

    const otConflict = (existingOT || []).some((req: any) => {
      if (req.request_type?.code !== "overtime") return false
      if (!req.from_time || !req.to_time || !input.from_time || !input.to_time) return false
      return req.from_time < input.to_time && req.to_time > input.from_time
    })
    if (otConflict) {
      return { success: false, error: "Khung giờ làm bù trùng với phiếu tăng ca đã duyệt. Vui lòng chọn khung giờ khác." }
    }
  }

  // Tạo phiếu (dùng normalized custom_data cho makeup để lưu linked_deficit_links)
  const { data: newRequest, error } = await supabase.from("employee_requests").insert({
    employee_id: employee.id,
    request_type_id: input.request_type_id,
    from_date: input.from_date,
    to_date: input.to_date,
    request_date: input.request_date,
    request_time: input.request_time,
    from_time: input.from_time,
    to_time: input.to_time,
    reason: input.reason,
    attachment_url: input.attachment_url,
    custom_data: normalizedMakeupCustomData ?? input.custom_data ?? null,
    status: "pending",
  }).select("id").single()

  if (error) {
    console.error("Error creating employee request:", error)
    return { success: false, error: error.message }
  }

  // Lưu danh sách người duyệt được chỉ định
  if (newRequest) {
    const records: {
      request_id: string
      approver_id: string
      display_order: number
      status: "pending" | "approved"
    }[] = []

    if (hasApproversWithOrder) {
      // Tạo records: mọi bước đều pending, kể cả khi cùng 1 người ở nhiều bước
      // (khi người đó bấm duyệt, tất cả các bước của họ sẽ được duyệt cùng lúc)
      for (const row of input.assigned_approvers_with_order!) {
        records.push({
          request_id: newRequest.id,
          approver_id: row.approver_id,
          display_order: row.display_order,
          status: "pending",
        })
      }
    } else if (hasApproversByIds) {
      // Chế độ "chỉ cần 1 người duyệt": tất cả cùng bước (display_order 1), 1 người đồng ý là đủ
      input.assigned_approver_ids!.forEach((approverId) => {
        records.push({
          request_id: newRequest.id,
          approver_id: approverId,
          display_order: 1,
          status: "pending",
        })
      })
    }

    if (records.length > 0) {
      const { error: approverError } = await supabase
        .from("request_assigned_approvers")
        .insert(records)

      if (approverError) {
        console.error("Error saving assigned approvers:", approverError)
        // Xóa phiếu nếu không lưu được người duyệt
        await supabase.from("employee_requests").delete().eq("id", newRequest.id)
        return { success: false, error: "Không thể lưu danh sách người duyệt" }
      }
    }
  }

  // Lưu nhiều khung giờ nếu loại phiếu hỗ trợ
  if (newRequest && requestType?.allows_multiple_time_slots && input.time_slots && input.time_slots.length > 0) {
    // Lấy thông tin ngày để validate
    const fromDate = input.from_date || input.request_date
    const toDate = input.to_date || fromDate
    
    // Validate từng khung giờ
    for (const slot of input.time_slots) {
      const slotValidation = validateTimeSlot(slot.from_time, slot.to_time, fromDate, toDate)
      if (!slotValidation.valid) {
        await supabase.from("employee_requests").delete().eq("id", newRequest.id)
        return { success: false, error: slotValidation.error }
      }
    }

    // Validate không chồng chéo
    const overlapValidation = validateNoOverlap(input.time_slots)
    if (!overlapValidation.valid) {
      await supabase.from("employee_requests").delete().eq("id", newRequest.id)
      return { success: false, error: overlapValidation.error }
    }

    // Insert time slots
    const timeSlotRecords = input.time_slots.map((slot, index) => ({
      request_id: newRequest.id,
      from_time: slot.from_time,
      to_time: slot.to_time,
      slot_order: index,
    }))

    const { error: timeSlotsError } = await supabase
      .from("request_time_slots")
      .insert(timeSlotRecords)

    if (timeSlotsError) {
      console.error("Error saving time slots:", timeSlotsError)
      await supabase.from("employee_requests").delete().eq("id", newRequest.id)
      return { success: false, error: "Không thể lưu khung giờ" }
    }
  }

  revalidatePath("/dashboard/leave")
  revalidatePath("/dashboard/leave-approval")
  return { success: true }
}

export async function approveEmployeeRequest(id: string) {
  const supabase = await createClient()

  const { data: { user } } = await supabase.auth.getUser()
  if (!user) return { success: false, error: "Not authenticated" }

  // Lấy thông tin employee và position level của người duyệt
  const { data: approverEmployee } = await supabase
    .from("employees")
    .select(`
      id,
      position_id,
      position:positions!position_id(id, level)
    `)
    .eq("user_id", user.id)
    .single()

  if (!approverEmployee) return { success: false, error: "Employee not found" }

  // Lấy thông tin phiếu và loại phiếu
  const { data: request } = await supabase
    .from("employee_requests")
    .select(`
      *,
      request_type:request_types!request_type_id(*)
    `)
    .eq("id", id)
    .eq("status", "pending")
    .single()

  if (!request) return { success: false, error: "Phiếu không tồn tại hoặc đã được xử lý" }

  const requestType = request.request_type

  // Kiểm tra quyền duyệt dựa trên level chức vụ
  const approverLevel = (approverEmployee.position as any)?.level || 0

  if (requestType?.min_approver_level && approverLevel < requestType.min_approver_level) {
    return {
      success: false,
      error: `Bạn cần có chức vụ level ${requestType.min_approver_level} trở lên để duyệt loại phiếu này`
    }
  }

  if (requestType?.max_approver_level && approverLevel > requestType.max_approver_level) {
    return {
      success: false,
      error: `Chức vụ của bạn (level ${approverLevel}) vượt quá level tối đa (${requestType.max_approver_level}) cho loại phiếu này`
    }
  }

  // Kiểm tra xem có danh sách người duyệt được chỉ định không
  const canApprove = await checkApproverPermission(supabase, request.request_type_id, approverEmployee.id, approverEmployee.position_id)
  if (!canApprove.allowed) {
    return { success: false, error: canApprove.reason || "Bạn không có quyền duyệt loại phiếu này" }
  }

  // Kiểm tra xem người duyệt có phải HR/Admin không
  const { data: approverRoles } = await supabase
    .from("user_roles")
    .select(`role:roles!role_id(code)`)
    .eq("user_id", user.id)

  const isHrOrAdmin = approverRoles?.some((ur: any) =>
    ur.role?.code === 'admin' || ur.role?.code === 'hr'
  )

  const approvalMode = requestType?.approval_mode || "any"

  // Luồng duyệt tuần tự theo danh sách request_assigned_approvers:
  // - Ưu tiên dùng khi có cấu hình nhiều người/bước (display_order)
  // - Không phụ thuộc hoàn toàn vào approval_mode của request_type
  // Dùng service client để đọc TẤT CẢ assignees (bypass RLS), tránh trường hợp mỗi user chỉ thấy dòng của mình -> anyPending sai -> phiếu bị duyệt sớm
  const serviceSupabase = createServiceClient()
  const { data: assignedApprovers } = await serviceSupabase
    .from("request_assigned_approvers")
    .select("*")
    .eq("request_id", id)

  const hasSequentialApprovers = assignedApprovers && assignedApprovers.length > 0

  // Nếu có cấu hình người duyệt được chỉ định
  if (hasSequentialApprovers) {
    if (assignedApprovers && assignedApprovers.length > 0) {
      // Cùng 1 người có thể được gán nhiều bước → lấy dòng pending có bước nhỏ nhất
      // (khi bấm duyệt sẽ duyệt tất cả các bước của họ cùng lúc)
      const myRows = assignedApprovers.filter((a) => a.approver_id === approverEmployee.id)
      const myRow =
        myRows
          .filter((a) => a.status === "pending")
          .sort((a, b) => (a.display_order ?? 999) - (b.display_order ?? 999))[0] || myRows[0]
      const isAssigned = myRows.length > 0
      if (!isAssigned && !isHrOrAdmin) {
        return { success: false, error: "Bạn không nằm trong danh sách người duyệt được chỉ định cho phiếu này" }
      }

      // Chế độ "chỉ cần 1 người duyệt": 1 người đồng ý → tất cả coi như đã duyệt, phiếu approved (kể cả phiếu cũ lưu 2 bước)
      if (approvalMode === "any") {
        const now = getNowVN()
        // Dòng của những người KHÔNG bấm duyệt → đánh dấu tự động duyệt
        const { error: updateOthersError } = await serviceSupabase
          .from("request_assigned_approvers")
          .update({ status: "approved", approved_at: now, auto_approved: true })
          .eq("request_id", id)
          .eq("status", "pending")
          .neq("approver_id", approverEmployee.id)

        if (updateOthersError) {
          console.error("Error updating other approvers (any mode):", updateOthersError)
          return { success: false, error: updateOthersError.message }
        }

        // Dòng của chính người bấm duyệt → duyệt thật
        const { error: updateSelfAnyError } = await serviceSupabase
          .from("request_assigned_approvers")
          .update({ status: "approved", approved_at: now, auto_approved: false })
          .eq("request_id", id)
          .eq("status", "pending")
          .eq("approver_id", approverEmployee.id)

        if (updateSelfAnyError) {
          console.error("Error updating self approver (any mode):", updateSelfAnyError)
          return { success: false, error: updateSelfAnyError.message }
        }

        const { data: afterApprovers } = await serviceSupabase
          .from("request_assigned_approvers")
          .select("status")
          .eq("request_id", id)

        const anyRejected = afterApprovers?.some((a) => a.status === "rejected")
        if (anyRejected) {
          const { error } = await supabase
            .from("employee_requests")
            .update({
              status: "rejected",
              approver_id: approverEmployee.id,
              approved_at: getNowVN(),
            })
            .eq("id", id)
          if (error) {
            console.error("Error rejecting request:", error)
            return { success: false, error: error.message }
          }
        } else {
          const { error } = await supabase
            .from("employee_requests")
            .update({
              status: "approved",
              approver_id: approverEmployee.id,
              approved_at: getNowVN(),
            })
            .eq("id", id)
          if (error) {
            console.error("Error approving request (any mode):", error)
            return { success: false, error: error.message }
          }
        }
        revalidatePath("/dashboard/leave")
        revalidatePath("/dashboard/leave-approval")
        return { success: true }
      }

      // Chế độ "cần tất cả người duyệt": luồng tuần tự theo bước
      const sequentialApprovers = assignedApprovers.map((a: any) => ({
        display_order: a.display_order as number | null,
        status: a.status as string,
      }))
      const currentStep = getCurrentSequentialStep(sequentialApprovers)

      // Nếu không còn bước nào pending -> phiếu đã xong hoặc dữ liệu không hợp lệ
      if (currentStep == null) {
        return { success: false, error: "Phiếu đã được xử lý xong" }
      }

      // HR/Admin có thể duyệt bất kỳ bước nào; người thường chỉ được duyệt khi đến lượt
      if (!isHrOrAdmin && !isApproverAtCurrentStep(myRow?.display_order ?? null, sequentialApprovers)) {
        return { success: false, error: "Chưa đến lượt bạn duyệt phiếu này" }
      }

      // Trong luồng tuần tự: duyệt bước hiện tại (currentStep) + các bước sau
      // mà người vừa duyệt cũng được gán (mỗi bước chỉ cần 1 người đồng ý).
      const now = getNowVN()
      if (isHrOrAdmin) {
        // HR/Admin: duyệt thay toàn bộ người ở bước hiện tại (currentStep)
        // → các dòng không phải của chính họ được đánh dấu tự động duyệt
        const { error: updateStepError } = await supabase
          .from("request_assigned_approvers")
          .update({
            status: "approved",
            approved_at: now,
            auto_approved: true,
          })
          .eq("request_id", id)
          .eq("display_order", currentStep)
          .eq("status", "pending")
          .neq("approver_id", approverEmployee.id)

        if (updateStepError) {
          console.error("Error updating step approvers (HR/Admin):", updateStepError)
          return { success: false, error: updateStepError.message }
        }

        // Nếu HR/Admin cũng được gán ở các bước → duyệt luôn các dòng của chính họ
        // (1 lần bấm duyệt cho tất cả các bước của cùng 1 người — duyệt thật)
        if (isAssigned) {
          const { error: updateSelfRowsError } = await supabase
            .from("request_assigned_approvers")
            .update({
              status: "approved",
              approved_at: now,
              auto_approved: false,
            })
            .eq("request_id", id)
            .eq("approver_id", approverEmployee.id)
            .eq("status", "pending")

          if (updateSelfRowsError) {
            console.error("Error updating HR/Admin own approver rows:", updateSelfRowsError)
            return { success: false, error: updateSelfRowsError.message }
          }
        }
      } else if (isAssigned) {
        // Người duyệt thường: cập nhật trạng thái cho tất cả bản ghi của chính họ
        // (1 lần bấm duyệt cho tất cả các bước của cùng 1 người — duyệt thật)
        const { error: updateSelfError } = await supabase
          .from("request_assigned_approvers")
          .update({
            status: "approved",
            approved_at: now,
            auto_approved: false,
          })
          .eq("request_id", id)
          .eq("approver_id", approverEmployee.id)

        if (updateSelfError) {
          console.error("Error updating approver status:", updateSelfError)
          return { success: false, error: updateSelfError.message }
        }
      }

      // Quy tắc "mỗi bước chỉ cần 1 người đồng ý": bước nào đã có ít nhất 1 người
      // approved thì các dòng pending còn lại của bước đó được tự duyệt — áp dụng
      // cả cho bước sau, khi người vừa duyệt cũng được gán ở bước đó.
      // Dùng service client vì RLS chỉ cho người duyệt thường sửa dòng của chính họ.
      const { data: afterUpdateApprovers } = await serviceSupabase
        .from("request_assigned_approvers")
        .select("display_order, status")
        .eq("request_id", id)

      const satisfiedSteps = getSatisfiedStepsWithPending(
        (afterUpdateApprovers || []).map((a: any) => ({
          display_order: a.display_order as number | null,
          status: a.status as string,
        }))
      )

      if (satisfiedSteps.length > 0) {
        const { error: settleStepsError } = await serviceSupabase
          .from("request_assigned_approvers")
          .update({
            status: "approved",
            approved_at: now,
            auto_approved: true,
          })
          .eq("request_id", id)
          .eq("status", "pending")
          .in("display_order", satisfiedSteps)

        if (settleStepsError) {
          console.error("Error auto-approving satisfied steps:", settleStepsError)
          return { success: false, error: settleStepsError.message }
        }
      }

      // Kiểm tra lại tất cả người duyệt sau khi cập nhật (dùng service client để thấy đủ mọi dòng, tránh RLS)
      const { data: updatedApprovers } = await serviceSupabase
        .from("request_assigned_approvers")
        .select("*")
        .eq("request_id", id)

      const anyRejected = updatedApprovers?.some((a) => a.status === "rejected")
      const anyPending = updatedApprovers?.some((a) => a.status === "pending")

      if (anyRejected) {
        // Nếu có người từ chối -> phiếu bị từ chối
        const { error } = await supabase
          .from("employee_requests")
          .update({
            status: "rejected",
            approver_id: approverEmployee.id,
            approved_at: getNowVN(),
          })
          .eq("id", id)

        if (error) {
          console.error("Error rejecting request:", error)
          return { success: false, error: error.message }
        }
      } else if (!anyPending) {
        // Không còn ai pending -> phiếu được duyệt
        const { error } = await supabase
          .from("employee_requests")
          .update({
            status: "approved",
            approver_id: approverEmployee.id,
            approved_at: getNowVN(),
          })
          .eq("id", id)

        if (error) {
          console.error("Error approving request:", error)
          return { success: false, error: error.message }
        }
      }

      revalidatePath("/dashboard/leave")
      revalidatePath("/dashboard/leave-approval")

      const pendingCount = updatedApprovers?.filter((a) => a.status === "pending").length || 0
      if (pendingCount > 0) {
        return { success: true, message: `Đã duyệt. Còn ${pendingCount} người cần duyệt nữa.` }
      }
      return { success: true }
    }
  }

  // Nếu không có cấu hình request_assigned_approvers (duyệt tuần tự),
  // fallback về cơ chế cũ dựa trên request_approvals + approval_mode

  // Nếu approval_mode = "all", lưu vào request_approvals và check đủ người duyệt
  if (approvalMode === "all") {
    const { error: approvalError } = await supabase
      .from("request_approvals")
      .upsert({
        request_id: id,
        approver_id: approverEmployee.id,
        status: "approved",
        approved_at: getNowVN(),
      }, { onConflict: "request_id,approver_id" })

    if (approvalError) {
      console.error("Error saving approval:", approvalError)
      // Nếu bảng không tồn tại, fallback về duyệt trực tiếp
      if (approvalError.code === "42P01") {
        // Table doesn't exist, approve directly
        const { error } = await supabase
          .from("employee_requests")
          .update({
            status: "approved",
            approver_id: approverEmployee.id,
            approved_at: getNowVN(),
          })
          .eq("id", id)
          .eq("status", "pending")

        if (error) {
          console.error("Error approving request:", error)
          return { success: false, error: error.message }
        }

        revalidatePath("/dashboard/leave")
        revalidatePath("/dashboard/leave-approval")
        return { success: true }
      }
      return { success: false, error: approvalError.message }
    }

    // Kiểm tra xem đã đủ người duyệt chưa theo request_type_approvers
    await checkAndFinalizeApproval(supabase, id, request.request_type_id, approverEmployee.id)

    revalidatePath("/dashboard/leave")
    revalidatePath("/dashboard/leave-approval")

    // Kiểm tra lại trạng thái phiếu
    const { data: updatedRequest } = await supabase
      .from("employee_requests")
      .select("status")
      .eq("id", id)
      .single()

    if (updatedRequest?.status === "pending") {
      return { success: true, message: "Đã duyệt. Cần thêm người duyệt khác." }
    }
    return { success: true }
  }

  // Nếu approval_mode = "any" -> Duyệt trực tiếp
  const { error } = await supabase
    .from("employee_requests")
    .update({
      status: "approved",
      approver_id: approverEmployee.id,
      approved_at: getNowVN(),
    })
    .eq("id", id)
    .eq("status", "pending")

  if (error) {
    console.error("Error approving request:", error)
    return { success: false, error: error.message }
  }

  revalidatePath("/dashboard/leave")
  revalidatePath("/dashboard/leave-approval")
  return { success: true }
}

// Helper function để kiểm tra và finalize approval khi approval_mode = "all"
async function checkAndFinalizeApproval(
  supabase: any,
  requestId: string,
  requestTypeId: string,
  currentApproverId: string
) {
  // Lấy danh sách người duyệt được cấu hình cho loại phiếu
  const { data: requiredApprovers } = await supabase
    .from("request_type_approvers")
    .select(`
      *,
      position:positions!approver_position_id(id)
    `)
    .eq("request_type_id", requestTypeId)

  // Nếu không có ai được chỉ định -> chỉ cần 1 người duyệt
  if (!requiredApprovers || requiredApprovers.length === 0) {
    await supabase
      .from("employee_requests")
      .update({
        status: "approved",
        approver_id: currentApproverId,
        approved_at: getNowVN(),
      })
      .eq("id", requestId)
      .eq("status", "pending")
    return
  }

  // Lấy danh sách người đã duyệt
  const { data: approvals } = await supabase
    .from("request_approvals")
    .select("*")
    .eq("request_id", requestId)

  if (!approvals || approvals.length === 0) return

  // Kiểm tra từng required approver
  let allApproved = true

  for (const required of requiredApprovers) {
    let found = false

    if (required.approver_employee_id) {
      // Kiểm tra employee cụ thể đã duyệt chưa
      found = approvals.some((a: any) =>
        a.approver_id === required.approver_employee_id && a.status === "approved"
      )
    } else if (required.approver_position_id) {
      // Kiểm tra có ai có position đó đã duyệt chưa
      const { data: positionEmployees } = await supabase
        .from("employees")
        .select("id")
        .eq("position_id", required.approver_position_id)

      const positionEmployeeIds = positionEmployees?.map((e: any) => e.id) || []
      found = approvals.some((a: any) =>
        positionEmployeeIds.includes(a.approver_id) && a.status === "approved"
      )
    } else if (required.approver_role_code) {
      // Kiểm tra có ai có role đó đã duyệt chưa
      const { data: role } = await supabase
        .from("roles")
        .select("id")
        .eq("code", required.approver_role_code)
        .single()

      if (role) {
        const { data: roleUsers } = await supabase
          .from("user_roles")
          .select("user_id")
          .eq("role_id", role.id)

        const roleUserIds = roleUsers?.map((u: any) => u.user_id) || []

        // Find employees for these users
        const { data: roleEmployees } = await supabase
          .from("employees")
          .select("id")
          .in("user_id", roleUserIds)

        const roleEmployeeIds = roleEmployees?.map((e: any) => e.id) || []
        found = approvals.some((a: any) =>
          roleEmployeeIds.includes(a.approver_id) && a.status === "approved"
        )
      }
    }

    if (!found) {
      allApproved = false
      break
    }
  }

  if (allApproved) {
    await supabase
      .from("employee_requests")
      .update({
        status: "approved",
        approver_id: currentApproverId,
        approved_at: getNowVN(),
      })
      .eq("id", requestId)
      .eq("status", "pending")
  }
}

// Helper function để kiểm tra quyền duyệt
async function checkApproverPermission(
  supabase: any,
  requestTypeId: string,
  approverId: string,
  approverPositionId: string | null
): Promise<{ allowed: boolean; reason?: string }> {
  // Kiểm tra xem người duyệt có phải HR/Admin không - họ có quyền duyệt mọi phiếu
  const { data: userRolesCheck } = await supabase
    .from("user_roles")
    .select(`
      role:roles!role_id(code)
    `)
    .eq("user_id", (await supabase.auth.getUser()).data.user?.id)

  const isHrOrAdmin = userRolesCheck?.some((ur: any) =>
    ur.role?.code === 'admin' || ur.role?.code === 'hr'
  )

  // HR/Admin có quyền duyệt mọi phiếu
  if (isHrOrAdmin) {
    return { allowed: true }
  }

  // Lấy danh sách người duyệt được chỉ định cho loại phiếu này
  const { data: approvers } = await supabase
    .from("request_type_approvers")
    .select("*")
    .eq("request_type_id", requestTypeId)

  // Nếu không có ai được chỉ định -> cho phép tất cả (theo level đã check ở trên)
  if (!approvers || approvers.length === 0) {
    return { allowed: true }
  }

  // Kiểm tra xem người duyệt có trong danh sách không
  for (const approver of approvers) {
    // Chỉ định theo employee cụ thể
    if (approver.approver_employee_id && approver.approver_employee_id === approverId) {
      return { allowed: true }
    }

    // Chỉ định theo position
    if (approver.approver_position_id && approverPositionId && approver.approver_position_id === approverPositionId) {
      return { allowed: true }
    }

    // Chỉ định theo role (cần check thêm user_roles)
    if (approver.approver_role_code) {
      const hasRole = userRolesCheck?.some((ur: any) => ur.role?.code === approver.approver_role_code)
      if (hasRole) {
        return { allowed: true }
      }
    }
  }

  return {
    allowed: false,
    reason: "Bạn không nằm trong danh sách người duyệt được chỉ định cho loại phiếu này"
  }
}

export async function rejectEmployeeRequest(id: string, rejection_reason?: string) {
  const supabase = await createClient()

  const { data: { user } } = await supabase.auth.getUser()
  if (!user) return { success: false, error: "Not authenticated" }

  // Lấy thông tin employee và position level của người duyệt
  const { data: approverEmployee } = await supabase
    .from("employees")
    .select(`
      id,
      position_id,
      position:positions!position_id(id, level)
    `)
    .eq("user_id", user.id)
    .single()

  if (!approverEmployee) return { success: false, error: "Employee not found" }

  // Lấy thông tin phiếu và loại phiếu
  const { data: request } = await supabase
    .from("employee_requests")
    .select(`
      *,
      request_type:request_types!request_type_id(*)
    `)
    .eq("id", id)
    .eq("status", "pending")
    .single()

  if (!request) return { success: false, error: "Phiếu không tồn tại hoặc đã được xử lý" }

  const requestType = request.request_type

  // Kiểm tra quyền duyệt dựa trên level chức vụ
  const approverLevel = (approverEmployee.position as any)?.level || 0

  if (requestType?.min_approver_level && approverLevel < requestType.min_approver_level) {
    return {
      success: false,
      error: `Bạn cần có chức vụ level ${requestType.min_approver_level} trở lên để từ chối loại phiếu này`
    }
  }

  if (requestType?.max_approver_level && approverLevel > requestType.max_approver_level) {
    return {
      success: false,
      error: `Chức vụ của bạn (level ${approverLevel}) vượt quá level tối đa (${requestType.max_approver_level}) cho loại phiếu này`
    }
  }

  // Kiểm tra xem có danh sách người duyệt được chỉ định không
  const canApprove = await checkApproverPermission(supabase, request.request_type_id, approverEmployee.id, approverEmployee.position_id)
  if (!canApprove.allowed) {
    return { success: false, error: canApprove.reason || "Bạn không có quyền từ chối loại phiếu này" }
  }

  const approvalMode = requestType?.approval_mode || "any"

  // Kiểm tra xem người duyệt có phải HR/Admin không
  const { data: approverRoles } = await supabase
    .from("user_roles")
    .select(`role:roles!role_id(code)`)
    .eq("user_id", user.id)

  const isHrOrAdmin = approverRoles?.some((ur: any) =>
    ur.role?.code === 'admin' || ur.role?.code === 'hr'
  )

  // Nếu approval_mode = "all", cập nhật trạng thái người duyệt trước
  if (approvalMode === "all") {
    const { data: assignedApprovers } = await supabase
      .from("request_assigned_approvers")
      .select("*")
      .eq("request_id", id)

    if (assignedApprovers && assignedApprovers.length > 0) {
      // Cùng 1 người có thể được gán nhiều bước → lấy dòng pending có bước nhỏ nhất
      const myRows = assignedApprovers.filter((a) => a.approver_id === approverEmployee.id)
      const myRow =
        myRows
          .filter((a) => a.status === "pending")
          .sort((a, b) => (a.display_order ?? 999) - (b.display_order ?? 999))[0] || myRows[0]
      const isAssigned = myRows.length > 0

      if (!isAssigned && !isHrOrAdmin) {
        return { success: false, error: "Bạn không nằm trong danh sách người duyệt được chỉ định cho phiếu này" }
      }

      // Tính bước duyệt hiện tại
      const sequentialApprovers = assignedApprovers.map((a: any) => ({
        display_order: a.display_order as number | null,
        status: a.status as string,
      }))
      const currentStep = getCurrentSequentialStep(sequentialApprovers)

      if (currentStep == null) {
        return { success: false, error: "Phiếu đã được xử lý xong" }
      }

      if (!isHrOrAdmin && !isApproverAtCurrentStep(myRow?.display_order ?? null, sequentialApprovers)) {
        return { success: false, error: "Chưa đến lượt bạn duyệt phiếu này" }
      }

      const now = getNowVN()

      if (isHrOrAdmin) {
        // HR/Admin: từ chối thay cho tất cả
        await supabase
          .from("request_assigned_approvers")
          .update({
            status: "rejected",
            approved_at: now,
          })
          .eq("request_id", id)
          .eq("status", "pending")
      } else if (isAssigned) {
        // Người duyệt thường: chỉ cập nhật bản ghi của mình
        await supabase
          .from("request_assigned_approvers")
          .update({
            status: "rejected",
            approved_at: now,
          })
          .eq("request_id", id)
          .eq("approver_id", approverEmployee.id)
      }
    }
  } else {
    // Nếu approval_mode = "any", vẫn cần cập nhật trạng thái người duyệt
    const { data: assignedApproversAny } = await supabase
      .from("request_assigned_approvers")
      .select("*")
      .eq("request_id", id)

    if (assignedApproversAny && assignedApproversAny.length > 0) {
      await supabase
        .from("request_assigned_approvers")
        .update({
          status: "rejected",
          approved_at: getNowVN()
        })
        .eq("request_id", id)
        .eq("approver_id", approverEmployee.id)
    }
  }

  // Khi có 1 người từ chối -> phiếu bị từ chối ngay lập tức
  const { error } = await supabase
    .from("employee_requests")
    .update({
      status: "rejected",
      approver_id: approverEmployee.id,
      approved_at: getNowVN(),
      rejection_reason,
    })
    .eq("id", id)
    .eq("status", "pending")

  if (error) {
    console.error("Error rejecting request:", error)
    return { success: false, error: error.message }
  }

  revalidatePath("/dashboard/leave")
  revalidatePath("/dashboard/leave-approval")
  return { success: true }
}

/** Chính sách chỉnh sửa phiếu: sau bước 1 chỉ được sửa trường tùy chỉnh (editable_while_approving); sau bước cuối không được sửa. */
export async function getRequestEditPolicy(requestId: string): Promise<{
  canEdit: boolean
  onlyCustomFields: boolean
  editableCustomFieldIds: string[]
}> {
  const supabase = await createClient()
  const { data: { user } } = await supabase.auth.getUser()
  if (!user) return { canEdit: false, onlyCustomFields: false, editableCustomFieldIds: [] }

  const { data: request } = await supabase
    .from("employee_requests")
    .select("id, status, employee_id, request_type_id")
    .eq("id", requestId)
    .single()

  if (!request) return { canEdit: false, onlyCustomFields: false, editableCustomFieldIds: [] }
  if (request.status !== "pending") return { canEdit: false, onlyCustomFields: false, editableCustomFieldIds: [] }

  const { data: employee } = await supabase.from("employees").select("id").eq("user_id", user.id).single()
  if (!employee || employee.id !== request.employee_id) return { canEdit: false, onlyCustomFields: false, editableCustomFieldIds: [] }

  const { data: requestType } = await supabase
    .from("request_types")
    .select("custom_fields")
    .eq("id", request.request_type_id)
    .single()

  const serviceSupabase = createServiceClient()
  const { data: assignees } = await serviceSupabase
    .from("request_assigned_approvers")
    .select("status")
    .eq("request_id", requestId)

  const hasAnyApproved = assignees?.some((a: { status: string }) => a.status === "approved") ?? false
  const customFields = (requestType?.custom_fields as { id: string; editable_while_approving?: boolean }[] | null) ?? []

  if (hasAnyApproved) {
    const editableIds = customFields.filter((f) => f.editable_while_approving).map((f) => f.id)
    return { canEdit: true, onlyCustomFields: true, editableCustomFieldIds: editableIds }
  }

  return { canEdit: true, onlyCustomFields: false, editableCustomFieldIds: customFields.map((f) => f.id) }
}

export async function updateEmployeeRequest(
  id: string,
  input: {
    from_date?: string
    to_date?: string
    request_date?: string
    request_time?: string
    from_time?: string
    to_time?: string
    reason?: string
    attachment_url?: string
    assigned_approver_ids?: string[]
    assigned_approvers_with_order?: { approver_id: string; display_order: number }[]
    custom_data?: Record<string, string>
    time_slots?: { from_time: string; to_time: string }[]
  }
) {
  const supabase = await createClient()

  const { data: { user } } = await supabase.auth.getUser()
  if (!user) return { success: false, error: "Not authenticated" }

  // Lấy thông tin phiếu hiện tại
  const { data: currentRequest } = await supabase
    .from("employee_requests")
    .select("employee_id, status, request_type_id, from_date, to_date, from_time, to_time")
    .eq("id", id)
    .single()

  if (!currentRequest) {
    return { success: false, error: "Phiếu không tồn tại" }
  }

  // Chỉ cho phép sửa phiếu pending
  if (currentRequest.status !== "pending") {
    return { success: false, error: "Chỉ có thể sửa phiếu đang chờ duyệt" }
  }

  // Kiểm tra quyền sở hữu
  const { data: employee } = await supabase
    .from("employees")
    .select("id")
    .eq("user_id", user.id)
    .single()

  if (!employee || employee.id !== currentRequest.employee_id) {
    return { success: false, error: "Bạn không có quyền sửa phiếu này" }
  }

  // Sau khi có người duyệt ở bước 1 trở lên: chỉ cho sửa trường tùy chỉnh có editable_while_approving.
  // Sau khi bước cuối duyệt (status !== pending) đã chặn ở trên.
  const serviceSupabase = createServiceClient()
  const { data: assignees } = await serviceSupabase
    .from("request_assigned_approvers")
    .select("status")
    .eq("request_id", id)

  const hasAnyApproved = assignees?.some((a: { status: string }) => a.status === "approved") ?? false

  if (hasAnyApproved) {
    const { data: requestType } = await supabase
      .from("request_types")
      .select("custom_fields")
      .eq("id", currentRequest.request_type_id ?? "")
      .single()

    const customFields = (requestType?.custom_fields as { id: string; editable_while_approving?: boolean }[] | null) ?? []
    const allowedCustomKeys = new Set(customFields.filter((f) => f.editable_while_approving).map((f) => f.id))

    const hasDisallowedUpdate =
      input.from_date !== undefined ||
      input.to_date !== undefined ||
      input.request_date !== undefined ||
      input.request_time !== undefined ||
      input.from_time !== undefined ||
      input.to_time !== undefined ||
      input.reason !== undefined ||
      input.attachment_url !== undefined ||
      input.assigned_approver_ids !== undefined ||
      input.assigned_approvers_with_order !== undefined ||
      input.time_slots !== undefined

    if (hasDisallowedUpdate) {
      return { success: false, error: "Phiếu đã có người duyệt, chỉ được sửa một số trường tùy chỉnh (nếu loại phiếu cho phép)." }
    }

    if (input.custom_data !== undefined) {
      const { data: current } = await supabase.from("employee_requests").select("custom_data").eq("id", id).single()
      const existing = (current?.custom_data as Record<string, string> | null) ?? {}
      const merged: Record<string, string> = { ...existing }
      for (const key of Object.keys(input.custom_data)) {
        if (allowedCustomKeys.has(key)) merged[key] = input.custom_data[key]
      }
      const { error: updateError } = await supabase
        .from("employee_requests")
        .update({ custom_data: Object.keys(merged).length ? merged : null })
        .eq("id", id)
      if (updateError) {
        console.error("Error updating employee request (custom only):", updateError)
        return { success: false, error: updateError.message }
      }
    }
    revalidatePath("/dashboard/leave")
    revalidatePath("/dashboard/leave-approval")
    return { success: true }
  }

  // Validate date range
  if (input.from_date && input.to_date && input.from_date > input.to_date) {
    return { success: false, error: "Ngày bắt đầu phải trước ngày kết thúc" }
  }

  // Validate khung giờ: nếu phiếu cùng ngày và có from_time + to_time → from_time < to_time
  if (input.from_time && input.to_time) {
    const isSameDay = input.request_date || (input.from_date && input.from_date === input.to_date) || (!input.from_date && !input.to_date)
    if (isSameDay) {
      const v = validateTimeSlot(input.from_time, input.to_time)
      if (!v.valid) {
        return { success: false, error: v.error || "Giờ bắt đầu phải trước giờ kết thúc" }
      }
    }
  }

  // Validate deadline khi sửa phiếu (Giới hạn thời gian tạo phiếu áp dụng cả khi sửa ngày)
  const newEventDateStr = input.from_date || input.request_date
  if (newEventDateStr) {
    const { data: requestTypeForDeadline } = await supabase
      .from("request_types")
      .select("submission_deadline")
      .eq("id", currentRequest.request_type_id)
      .single()

    if (requestTypeForDeadline?.submission_deadline && requestTypeForDeadline.submission_deadline > 0) {
      const eventDate = startOfDay(parseISO(newEventDateStr))
      const today = startOfDay(new Date())
      const dayDiff = differenceInDays(today, eventDate)

      if (dayDiff > requestTypeForDeadline.submission_deadline) {
        return {
          success: false,
          error: `Quá hạn tạo phiếu. Quy định yêu cầu tạo trong vòng ${requestTypeForDeadline.submission_deadline} ngày sau khi sự việc xảy ra (bạn đang tạo trễ ${dayDiff} ngày).`
        }
      }
    }
  }

  // Validate ngày nghỉ phép không được trùng với ngày nghỉ của nhân viên
  if (input.from_date && input.to_date) {
    // Lấy thông tin loại phiếu
    const { data: requestType } = await supabase
      .from("request_types")
      .select("code, deduct_leave_balance")
      .eq("id", currentRequest.request_type_id)
      .single()

    // Chỉ validate cho phiếu nghỉ phép (deduct_leave_balance hoặc code chứa "annual")
    if (requestType && (requestType.deduct_leave_balance || requestType.code.includes("annual"))) {
      // Lấy lịch làm Thứ 7 và ngày lễ
      const { data: satSchedules } = await supabase
        .from("saturday_work_schedule")
        .select("employee_id, work_date, is_working")
        .eq("employee_id", employee.id)

      const { data: holidays } = await supabase
        .from("holidays")
        .select("holiday_date")
        .gte("holiday_date", input.from_date)
        .lte("holiday_date", input.to_date)

      const saturdayConfig = await getSaturdayDefaultConfig()
      const makeupWorkDates = await getEmployeeMakeupWorkDates(supabase, employee.id, input.from_date, input.to_date)

      // Kiểm tra từng ngày trong khoảng from_date -> to_date
      const startDate = new Date(input.from_date + "T00:00:00Z")
      const endDate = new Date(input.to_date + "T00:00:00Z")
      const offDays: string[] = []

      for (let d = new Date(startDate); d <= endDate; d.setUTCDate(d.getUTCDate() + 1)) {
        const dateStr = `${d.getUTCFullYear()}-${String(d.getUTCMonth() + 1).padStart(2, "0")}-${String(d.getUTCDate()).padStart(2, "0")}`
        if (isEmployeeOffDay(dateStr, satSchedules || [], employee.id, holidays || [], saturdayConfig, [], makeupWorkDates)) {
          offDays.push(dateStr)
        }
      }

      if (offDays.length > 0) {
        const offDaysStr = offDays.map(d => {
          const date = new Date(d + "T00:00:00Z")
          const day = date.getUTCDay()
          const dayName = day === 0 ? "CN" : day === 6 ? "T7" : `T${day + 1}`
          return `${d} (${dayName})`
        }).join(", ")
        return { 
          success: false, 
          error: `Không thể nghỉ phép vào ngày nghỉ của bạn: ${offDaysStr}. Vui lòng chọn ngày làm việc.`
        }
      }
    }
  }

  // Kiểm tra số dư phép khi sửa phiếu nghỉ phép (vd đổi nửa ngày → cả ngày, kéo dài khoảng ngày).
  // Không tính chính phiếu đang sửa; trường không gửi lên thì giữ giá trị hiện tại.
  {
    const { data: leaveType } = await supabase
      .from("request_types")
      .select("code, deduct_leave_balance")
      .eq("id", currentRequest.request_type_id)
      .single()

    if (leaveType && (leaveType.deduct_leave_balance || leaveType.code.includes("annual"))) {
      const pick = (v: string | undefined, cur: string | null) => (v !== undefined ? v || null : cur)
      const next = {
        from_date: pick(input.from_date, currentRequest.from_date),
        to_date: pick(input.to_date, currentRequest.to_date),
        from_time: pick(input.from_time, currentRequest.from_time),
        to_time: pick(input.to_time, currentRequest.to_time),
      }
      // Chỉ sửa nội dung khác (lý do, trường tùy chỉnh...) → không kiểm tra lại số dư
      const sameTime = (a: string | null, b: string | null) => (a || "").slice(0, 5) === (b || "").slice(0, 5)
      const changed =
        next.from_date !== currentRequest.from_date ||
        next.to_date !== currentRequest.to_date ||
        !sameTime(next.from_time, currentRequest.from_time) ||
        !sameTime(next.to_time, currentRequest.to_time)
      if (changed) {
        const balanceError = await checkLeaveBalance(supabase, currentRequest.employee_id, next, id)
        if (balanceError) return { success: false, error: balanceError }
      }
    }
  }

  // Validate người duyệt bắt buộc khi update
  if (
    input.assigned_approver_ids !== undefined &&
    input.assigned_approver_ids.length === 0 &&
    (!input.assigned_approvers_with_order || input.assigned_approvers_with_order.length === 0)
  ) {
    return { success: false, error: "Vui lòng chọn ít nhất 1 người duyệt" }
  }

  // Cập nhật phiếu (chưa có ai duyệt)
  const { error } = await supabase
    .from("employee_requests")
    .update({
      from_date: input.from_date,
      to_date: input.to_date,
      request_date: input.request_date,
      request_time: input.request_time,
      from_time: input.from_time,
      to_time: input.to_time,
      reason: input.reason,
      attachment_url: input.attachment_url,
      custom_data: input.custom_data || null,
    })
    .eq("id", id)

  if (error) {
    console.error("Error updating employee request:", error)
    return { success: false, error: error.message }
  }

  // Cập nhật danh sách người duyệt nếu có
  const hasUpdatedApproversByIds =
    !!input.assigned_approver_ids && input.assigned_approver_ids.length > 0
  const hasUpdatedApproversWithOrder =
    !!input.assigned_approvers_with_order && input.assigned_approvers_with_order.length > 0

  if (hasUpdatedApproversByIds || hasUpdatedApproversWithOrder) {
    // Bước 1: Xóa toàn bộ danh sách người duyệt cũ
    const { error: deleteError } = await supabase
      .from("request_assigned_approvers")
      .delete()
      .eq("request_id", id)

    // Nếu có lỗi khi xóa (trừ lỗi không tìm thấy record)
    if (deleteError && deleteError.code !== "PGRST116") {
      console.error("Error deleting old approvers:", deleteError)
      return { success: false, error: `Lỗi khi xóa người duyệt cũ: ${deleteError.message}` }
    }

    // Bước 2: Thêm danh sách người duyệt mới
    const approverRecords: {
      request_id: string
      approver_id: string
      display_order: number
      status: "pending" | "approved"
    }[] = []

    if (hasUpdatedApproversWithOrder) {
      // Tạo records: mọi bước đều pending, kể cả khi cùng 1 người ở nhiều bước
      // (khi người đó bấm duyệt, tất cả các bước của họ sẽ được duyệt cùng lúc)
      for (const row of input.assigned_approvers_with_order!) {
        approverRecords.push({
          request_id: id,
          approver_id: row.approver_id,
          display_order: row.display_order,
          status: "pending",
        })
      }
    } else if (hasUpdatedApproversByIds) {
      input.assigned_approver_ids!.forEach((approverId, index) => {
        approverRecords.push({
          request_id: id,
          approver_id: approverId,
          display_order: index + 1,
          status: "pending",
        })
      })
    }

    if (approverRecords.length > 0) {
      const { error: insertError } = await supabase
        .from("request_assigned_approvers")
        .insert(approverRecords)

      if (insertError) {
        console.error("Error inserting new approvers:", insertError)
        return { success: false, error: `Lỗi khi thêm người duyệt mới: ${insertError.message}` }
      }
    }
  }

  // Cập nhật time slots nếu có
  if (input.time_slots !== undefined) {
    // Lấy thông tin ngày để validate (từ input hoặc từ DB nếu không update)
    let fromDate = input.from_date || input.request_date
    let toDate = input.to_date || fromDate
    
    // Nếu không có trong input, lấy từ DB
    if (!fromDate) {
      const { data: currentRequest } = await supabase
        .from("employee_requests")
        .select("from_date, to_date, request_date")
        .eq("id", id)
        .single()
      
      if (currentRequest) {
        fromDate = currentRequest.from_date || currentRequest.request_date
        toDate = currentRequest.to_date || fromDate
      }
    }
    
    // Validate từng khung giờ
    for (const slot of input.time_slots) {
      const slotValidation = validateTimeSlot(slot.from_time, slot.to_time, fromDate, toDate)
      if (!slotValidation.valid) {
        return { success: false, error: slotValidation.error }
      }
    }

    // Validate không chồng chéo
    const overlapValidation = validateNoOverlap(input.time_slots)
    if (!overlapValidation.valid) {
      return { success: false, error: overlapValidation.error }
    }

    // Xóa slots cũ
    const { error: deleteTimeSlotsError } = await supabase
      .from("request_time_slots")
      .delete()
      .eq("request_id", id)

    if (deleteTimeSlotsError && deleteTimeSlotsError.code !== "PGRST116") {
      console.error("Error deleting old time slots:", deleteTimeSlotsError)
      return { success: false, error: `Lỗi khi xóa khung giờ cũ: ${deleteTimeSlotsError.message}` }
    }

    // Insert slots mới
    if (input.time_slots.length > 0) {
      const timeSlotRecords = input.time_slots.map((slot, index) => ({
        request_id: id,
        from_time: slot.from_time,
        to_time: slot.to_time,
        slot_order: index,
      }))

      const { error: insertTimeSlotsError } = await supabase
        .from("request_time_slots")
        .insert(timeSlotRecords)

      if (insertTimeSlotsError) {
        console.error("Error inserting new time slots:", insertTimeSlotsError)
        return { success: false, error: `Lỗi khi lưu khung giờ mới: ${insertTimeSlotsError.message}` }
      }
    }
  }

  revalidatePath("/dashboard/leave")
  revalidatePath("/dashboard/leave-approval")
  return { success: true }
}

export async function cancelEmployeeRequest(id: string) {
  const supabase = await createClient()

  const { error } = await supabase
    .from("employee_requests")
    .delete()
    .eq("id", id)
    .eq("status", "pending")

  if (error) {
    console.error("Error canceling request:", error)
    return { success: false, error: error.message }
  }

  revalidatePath("/dashboard/leave")
  revalidatePath("/dashboard/leave-approval")
  return { success: true }
}

// Cancel phiếu đã duyệt (chỉ HR/Admin)
export async function cancelApprovedRequest(id: string, cancellation_reason?: string) {
  const supabase = await createClient()

  const { data: { user } } = await supabase.auth.getUser()
  if (!user) return { success: false, error: "Not authenticated" }

  // Lấy thông tin employee của người hủy
  const { data: cancellerEmployee } = await supabase
    .from("employees")
    .select("id")
    .eq("user_id", user.id)
    .single()

  if (!cancellerEmployee) return { success: false, error: "Employee not found" }

  // Kiểm tra xem người dùng có phải HR/Admin không
  const { data: userRoles } = await supabase
    .from("user_roles")
    .select(`role:roles!role_id(code)`)
    .eq("user_id", user.id)

  const isHrOrAdmin = userRoles?.some((ur: any) =>
    ur.role?.code === 'admin' || ur.role?.code === 'hr_manager'
  )

  if (!isHrOrAdmin) {
    return { success: false, error: "Chỉ Administrator hoặc HR Manager mới có quyền hủy phiếu đã duyệt" }
  }

  // Lấy thông tin phiếu
  const { data: request } = await supabase
    .from("employee_requests")
    .select("*")
    .eq("id", id)
    .eq("status", "approved")
    .single()

  if (!request) {
    return { success: false, error: "Phiếu không tồn tại hoặc chưa được duyệt" }
  }

  // Cập nhật trạng thái phiếu về cancelled
  const { error } = await supabase
    .from("employee_requests")
    .update({
      status: "cancelled",
      cancellation_reason,
      cancelled_at: getNowVN(),
      cancelled_by: cancellerEmployee.id,
    })
    .eq("id", id)

  if (error) {
    console.error("Error cancelling approved request:", error)
    return { success: false, error: error.message }
  }

  // Cập nhật trạng thái người duyệt về cancelled nếu có
  const serviceSupabase = createServiceClient()
  await serviceSupabase
    .from("request_assigned_approvers")
    .update({ status: "cancelled" })
    .eq("request_id", id)

  revalidatePath("/dashboard/leave")
  revalidatePath("/dashboard/leave-approval")
  return { success: true }
}



// =============================================
// REQUEST TYPE APPROVERS
// =============================================

export async function listRequestTypeApprovers(requestTypeId: string) {
  const supabase = await createClient()

  const { data, error } = await supabase
    .from("request_type_approvers")
    .select(`
      *,
      employee:employees!approver_employee_id(id, full_name, employee_code),
      position:positions!approver_position_id(id, name, level)
    `)
    .eq("request_type_id", requestTypeId)
    .order("display_order", { ascending: true })

  if (error) {
    console.error("Error listing approvers:", error)
    return []
  }

  return (data || []) as RequestTypeApproverWithRelations[]
}

/**
 * Ghi lại toàn bộ danh sách người duyệt theo thứ tự (display_order) cho 1 loại phiếu.
 * Hiện tại chỉ hỗ trợ cấu hình theo position (approver_position_id).
 * Hàm sẽ:
 * - Xóa tất cả request_type_approvers cũ của loại phiếu
 * - Thêm lại các bản ghi mới với display_order = index + 1
 */
export async function resetRequestTypeApprovers(input: {
  request_type_id: string
  approver_position_ids: string[]
}) {
  const supabase = await createClient()

  // Xóa cấu hình cũ
  const { error: deleteError } = await supabase
    .from("request_type_approvers")
    .delete()
    .eq("request_type_id", input.request_type_id)

  if (deleteError && deleteError.code !== "PGRST116") {
    console.error("Error deleting old request_type_approvers:", deleteError)
    return { success: false, error: deleteError.message }
  }

  // Nếu không còn bước nào -> coi như xóa hết cấu hình
  if (input.approver_position_ids.length === 0) {
    revalidatePath("/dashboard/leave-approval")
    return { success: true }
  }

  const rows = input.approver_position_ids.map((positionId, index) => ({
    request_type_id: input.request_type_id,
    approver_employee_id: null,
    approver_position_id: positionId,
    approver_role_code: null,
    display_order: index + 1,
  }))

  const { error: insertError } = await supabase
    .from("request_type_approvers")
    .insert(rows)

  if (insertError) {
    console.error("Error inserting request_type_approvers:", insertError)
    return { success: false, error: insertError.message }
  }

  revalidatePath("/dashboard/leave-approval")
  return { success: true }
}

export async function addRequestTypeApprover(input: {
  request_type_id: string
  approver_employee_id?: string
  approver_position_id?: string
  approver_role_code?: string
  display_order?: number
}) {
  const supabase = await createClient()

  const { error } = await supabase.from("request_type_approvers").insert({
    request_type_id: input.request_type_id,
    approver_employee_id: input.approver_employee_id,
    approver_position_id: input.approver_position_id,
    approver_role_code: input.approver_role_code,
    display_order: input.display_order ?? 0,
  })

  if (error) {
    console.error("Error adding approver:", error)
    return { success: false, error: error.message }
  }

  revalidatePath("/dashboard/leave-approval")
  return { success: true }
}

export async function removeRequestTypeApprover(id: string) {
  const supabase = await createClient()

  const { error } = await supabase
    .from("request_type_approvers")
    .delete()
    .eq("id", id)

  if (error) {
    console.error("Error removing approver:", error)
    return { success: false, error: error.message }
  }

  revalidatePath("/dashboard/leave-approval")
  return { success: true }
}

// =============================================
// ELIGIBLE APPROVERS (Lấy danh sách người có quyền duyệt)
// =============================================

export async function getEligibleApprovers(requestTypeId: string): Promise<EligibleApprover[]> {
  const supabase = await createClient()

  // Lấy thông tin loại phiếu
  const { data: requestType } = await supabase
    .from("request_types")
    .select("*")
    .eq("id", requestTypeId)
    .single()

  if (!requestType) return []

  // Lấy danh sách người duyệt được chỉ định cho loại phiếu này
  const { data: designatedApprovers } = await supabase
    .from("request_type_approvers")
    .select(`
      *,
      position:positions!approver_position_id(id, name, level)
    `)
    .eq("request_type_id", requestTypeId)

  const eligibleApprovers: EligibleApprover[] = []
  const addedIds = new Set<string>()

  // Luôn thêm Admin và HR vào danh sách người duyệt (họ có quyền duyệt mọi phiếu)
  const { data: adminHrApprovers } = await supabase
    .rpc('get_approvers_by_role', { p_role_code: 'admin' })

  if (adminHrApprovers) {
    for (const emp of adminHrApprovers) {
      if (!addedIds.has(emp.id)) {
        eligibleApprovers.push({
          id: emp.id,
          full_name: emp.full_name,
          employee_code: emp.employee_code,
          position_name: emp.position_name,
          position_level: emp.position_level || 0,
          department_name: emp.department_name,
        })
        addedIds.add(emp.id)
      }
    }
  }

  const { data: hrApprovers } = await supabase
    .rpc('get_approvers_by_role', { p_role_code: 'hr' })

  if (hrApprovers) {
    for (const emp of hrApprovers) {
      if (!addedIds.has(emp.id)) {
        eligibleApprovers.push({
          id: emp.id,
          full_name: emp.full_name,
          employee_code: emp.employee_code,
          position_name: emp.position_name,
          position_level: emp.position_level || 0,
          department_name: emp.department_name,
        })
        addedIds.add(emp.id)
      }
    }
  }

  // Nếu có danh sách người duyệt được chỉ định
  if (designatedApprovers && designatedApprovers.length > 0) {
    for (const approver of designatedApprovers) {
      // Chỉ định theo employee cụ thể - sử dụng RPC function (bypass RLS)
      if (approver.approver_employee_id) {
        const { data: empData } = await supabase
          .rpc('get_employee_as_approver', { p_employee_id: approver.approver_employee_id })

        if (empData && empData.length > 0) {
          const emp = empData[0]
          if (!addedIds.has(emp.id)) {
            eligibleApprovers.push({
              id: emp.id,
              full_name: emp.full_name,
              employee_code: emp.employee_code,
              position_name: emp.position_name,
              position_level: emp.position_level || 0,
              department_name: emp.department_name,
            })
            addedIds.add(emp.id)
          }
        }
      }

      // Chỉ định theo position - sử dụng RPC function (bypass RLS)
      if (approver.approver_position_id) {
        const { data: positionEmployees } = await supabase
          .rpc('get_approvers_by_position', { p_position_id: approver.approver_position_id })

        if (positionEmployees) {
          for (const emp of positionEmployees) {
            if (!addedIds.has(emp.id)) {
              eligibleApprovers.push({
                id: emp.id,
                full_name: emp.full_name,
                employee_code: emp.employee_code,
                position_name: emp.position_name,
                position_level: emp.position_level || 0,
                department_name: emp.department_name,
              })
              addedIds.add(emp.id)
            }
          }
        }
      }

      // Chỉ định theo role - sử dụng RPC function (bypass RLS)
      if (approver.approver_role_code) {
        const { data: roleEmployees } = await supabase
          .rpc('get_approvers_by_role', { p_role_code: approver.approver_role_code })

        if (roleEmployees) {
          for (const emp of roleEmployees) {
            if (!addedIds.has(emp.id)) {
              eligibleApprovers.push({
                id: emp.id,
                full_name: emp.full_name,
                employee_code: emp.employee_code,
                position_name: emp.position_name,
                position_level: emp.position_level || 0,
                department_name: emp.department_name,
              })
              addedIds.add(emp.id)
            }
          }
        }
      }
    }
  } else {
    // Nếu không có danh sách chỉ định -> lấy theo level (đã bao gồm Admin/HR trong function)
    // Sử dụng RPC function (bypass RLS)
    const { data: employees } = await supabase
      .rpc('get_eligible_approvers_by_level', {
        p_min_level: requestType.min_approver_level,
        p_max_level: requestType.max_approver_level
      })

    if (employees) {
      for (const emp of employees) {
        if (!addedIds.has(emp.id)) {
          eligibleApprovers.push({
            id: emp.id,
            full_name: emp.full_name,
            employee_code: emp.employee_code,
            position_name: emp.position_name,
            position_level: emp.position_level || 0,
            department_name: emp.department_name,
          })
          addedIds.add(emp.id)
        }
      }
    }
  }

  // Sắp xếp theo level giảm dần
  return eligibleApprovers.sort((a, b) => b.position_level - a.position_level)
}

// =============================================
// REQUEST APPROVALS (Duyệt phiếu)
// =============================================

export async function getRequestApprovals(requestId: string) {
  const supabase = await createClient()

  const { data, error } = await supabase
    .from("request_approvals")
    .select(`
      *,
      approver:employees!approver_id(id, full_name, employee_code)
    `)
    .eq("request_id", requestId)
    .order("created_at", { ascending: true })

  if (error) {
    console.error("Error getting approvals:", error)
    return []
  }

  return data || []
}

export async function approveRequestByApprover(requestId: string, comment?: string) {
  const supabase = await createClient()

  const { data: { user } } = await supabase.auth.getUser()
  if (!user) return { success: false, error: "Not authenticated" }

  // Lấy thông tin employee và position level của người duyệt
  const { data: approverEmployee } = await supabase
    .from("employees")
    .select(`
      id,
      position_id,
      position:positions!position_id(id, level)
    `)
    .eq("user_id", user.id)
    .single()

  if (!approverEmployee) return { success: false, error: "Employee not found" }

  // Lấy thông tin phiếu và loại phiếu
  const { data: request } = await supabase
    .from("employee_requests")
    .select(`
      *,
      request_type:request_types!request_type_id(*)
    `)
    .eq("id", requestId)
    .eq("status", "pending")
    .single()

  if (!request) return { success: false, error: "Phiếu không tồn tại hoặc đã được xử lý" }

  const requestType = request.request_type

  // Kiểm tra quyền duyệt dựa trên level chức vụ
  const approverLevel = (approverEmployee.position as any)?.level || 0

  if (requestType?.min_approver_level && approverLevel < requestType.min_approver_level) {
    return {
      success: false,
      error: `Bạn cần có chức vụ level ${requestType.min_approver_level} trở lên để duyệt loại phiếu này`
    }
  }

  if (requestType?.max_approver_level && approverLevel > requestType.max_approver_level) {
    return {
      success: false,
      error: `Chức vụ của bạn (level ${approverLevel}) vượt quá level tối đa (${requestType.max_approver_level}) cho loại phiếu này`
    }
  }

  // Kiểm tra xem có danh sách người duyệt được chỉ định không
  const canApprove = await checkApproverPermission(supabase, request.request_type_id, approverEmployee.id, approverEmployee.position_id)
  if (!canApprove.allowed) {
    return { success: false, error: canApprove.reason || "Bạn không có quyền duyệt loại phiếu này" }
  }

  // Cập nhật trạng thái duyệt của người này
  const { error: approvalError } = await supabase
    .from("request_approvals")
    .upsert({
      request_id: requestId,
      approver_id: approverEmployee.id,
      status: "approved",
      comment,
      approved_at: getNowVN(),
    }, { onConflict: "request_id,approver_id" })

  if (approvalError) {
    console.error("Error approving:", approvalError)
    return { success: false, error: approvalError.message }
  }

  // Kiểm tra xem phiếu đã đủ điều kiện duyệt chưa
  await checkAndUpdateRequestStatus(requestId)

  revalidatePath("/dashboard/leave")
  revalidatePath("/dashboard/leave-approval")
  return { success: true }
}

export async function rejectRequestByApprover(requestId: string, comment?: string) {
  const supabase = await createClient()

  const { data: { user } } = await supabase.auth.getUser()
  if (!user) return { success: false, error: "Not authenticated" }

  // Lấy thông tin employee và position level của người duyệt
  const { data: approverEmployee } = await supabase
    .from("employees")
    .select(`
      id,
      position_id,
      position:positions!position_id(id, level)
    `)
    .eq("user_id", user.id)
    .single()

  if (!approverEmployee) return { success: false, error: "Employee not found" }

  // Lấy thông tin phiếu và loại phiếu
  const { data: request } = await supabase
    .from("employee_requests")
    .select(`
      *,
      request_type:request_types!request_type_id(*)
    `)
    .eq("id", requestId)
    .eq("status", "pending")
    .single()

  if (!request) return { success: false, error: "Phiếu không tồn tại hoặc đã được xử lý" }

  const requestType = request.request_type

  // Kiểm tra quyền duyệt dựa trên level chức vụ
  const approverLevel = (approverEmployee.position as any)?.level || 0

  if (requestType?.min_approver_level && approverLevel < requestType.min_approver_level) {
    return {
      success: false,
      error: `Bạn cần có chức vụ level ${requestType.min_approver_level} trở lên để từ chối loại phiếu này`
    }
  }

  if (requestType?.max_approver_level && approverLevel > requestType.max_approver_level) {
    return {
      success: false,
      error: `Chức vụ của bạn (level ${approverLevel}) vượt quá level tối đa (${requestType.max_approver_level}) cho loại phiếu này`
    }
  }

  // Kiểm tra xem có danh sách người duyệt được chỉ định không
  const canApprove = await checkApproverPermission(supabase, request.request_type_id, approverEmployee.id, approverEmployee.position_id)
  if (!canApprove.allowed) {
    return { success: false, error: canApprove.reason || "Bạn không có quyền từ chối loại phiếu này" }
  }

  // Cập nhật trạng thái từ chối
  const { error: approvalError } = await supabase
    .from("request_approvals")
    .upsert({
      request_id: requestId,
      approver_id: approverEmployee.id,
      status: "rejected",
      comment,
      approved_at: getNowVN(),
    }, { onConflict: "request_id,approver_id" })

  if (approvalError) {
    console.error("Error rejecting:", approvalError)
    return { success: false, error: approvalError.message }
  }

  // Nếu 1 người từ chối thì phiếu bị từ chối
  await supabase
    .from("employee_requests")
    .update({
      status: "rejected",
      approver_id: approverEmployee.id,
      approved_at: getNowVN(),
      rejection_reason: comment,
    })
    .eq("id", requestId)
    .eq("status", "pending")

  revalidatePath("/dashboard/leave")
  revalidatePath("/dashboard/leave-approval")
  return { success: true }
}

async function checkAndUpdateRequestStatus(requestId: string) {
  const supabase = await createClient()

  // Lấy thông tin phiếu và loại phiếu
  const { data: request } = await supabase
    .from("employee_requests")
    .select(`
      *,
      request_type:request_types!request_type_id(approval_mode)
    `)
    .eq("id", requestId)
    .single()

  if (!request || request.status !== "pending") return

  const approvalMode = request.request_type?.approval_mode || "any"

  // Lấy danh sách người duyệt đã duyệt
  const { data: approvals } = await supabase
    .from("request_approvals")
    .select("*")
    .eq("request_id", requestId)

  if (!approvals || approvals.length === 0) return

  const approvedCount = approvals.filter(a => a.status === "approved").length
  const rejectedCount = approvals.filter(a => a.status === "rejected").length

  // Nếu có người từ chối -> phiếu bị từ chối
  if (rejectedCount > 0) {
    const rejector = approvals.find(a => a.status === "rejected")
    await supabase
      .from("employee_requests")
      .update({
        status: "rejected",
        approver_id: rejector?.approver_id,
        approved_at: getNowVN(),
      })
      .eq("id", requestId)
    return
  }

  // Kiểm tra điều kiện duyệt
  if (approvalMode === "any" && approvedCount >= 1) {
    // Chỉ cần 1 người duyệt
    const approver = approvals.find(a => a.status === "approved")
    await supabase
      .from("employee_requests")
      .update({
        status: "approved",
        approver_id: approver?.approver_id,
        approved_at: getNowVN(),
      })
      .eq("id", requestId)
  } else if (approvalMode === "all") {
    // Cần tất cả người duyệt được chỉ định
    const { data: requiredApprovers } = await supabase
      .from("request_type_approvers")
      .select(`
        *,
        position:positions!approver_position_id(id)
      `)
      .eq("request_type_id", request.request_type_id)

    // Nếu không có ai được chỉ định -> chỉ cần 1 người duyệt (fallback)
    if (!requiredApprovers || requiredApprovers.length === 0) {
      if (approvedCount >= 1) {
        const approver = approvals.find(a => a.status === "approved")
        await supabase
          .from("employee_requests")
          .update({
            status: "approved",
            approver_id: approver?.approver_id,
            approved_at: getNowVN(),
          })
          .eq("id", requestId)
      }
      return
    }

    // Đếm số người duyệt cần thiết (unique)
    // Với approver_employee_id: cần đúng người đó
    // Với approver_position_id: cần 1 người có position đó
    // Với approver_role_code: cần 1 người có role đó

    let allApproved = true

    for (const required of requiredApprovers) {
      let found = false

      if (required.approver_employee_id) {
        // Kiểm tra employee cụ thể đã duyệt chưa
        found = approvals.some(a =>
          a.approver_id === required.approver_employee_id && a.status === "approved"
        )
      } else if (required.approver_position_id) {
        // Kiểm tra có ai có position đó đã duyệt chưa
        const { data: positionEmployees } = await supabase
          .from("employees")
          .select("id")
          .eq("position_id", required.approver_position_id)

        const positionEmployeeIds = positionEmployees?.map(e => e.id) || []
        found = approvals.some(a =>
          positionEmployeeIds.includes(a.approver_id) && a.status === "approved"
        )
      } else if (required.approver_role_code) {
        // Kiểm tra có ai có role đó đã duyệt chưa
        const { data: roleUsers } = await supabase
          .from("user_roles")
          .select(`
            user_id,
            role:roles!role_id(code)
          `)
          .eq("roles.code", required.approver_role_code)

        if (roleUsers) {
          const { data: roleEmployees } = await supabase
            .from("employees")
            .select("id")
            .in("user_id", roleUsers.map(r => r.user_id))

          const roleEmployeeIds = roleEmployees?.map(e => e.id) || []
          found = approvals.some(a =>
            roleEmployeeIds.includes(a.approver_id) && a.status === "approved"
          )
        }
      }

      if (!found) {
        allApproved = false
        break
      }
    }

    if (allApproved) {
      const lastApprover = approvals.filter(a => a.status === "approved").pop()
      await supabase
        .from("employee_requests")
        .update({
          status: "approved",
          approver_id: lastApprover?.approver_id,
          approved_at: getNowVN(),
        })
        .eq("id", requestId)
    }
  }
}

// =============================================
// REQUEST ASSIGNED APPROVERS (Người duyệt được chỉ định khi tạo phiếu)
// =============================================

export async function getRequestAssignedApprovers(requestId: string) {
  // Dùng service client để trả về đầy đủ danh sách người duyệt (mọi bước), bypass RLS.
  // Tránh người duyệt bước 1 chỉ thấy mình, không thấy người bước 2 và ngược lại.
  const supabase = createServiceClient()

  const { data, error } = await supabase
    .from("request_assigned_approvers")
    .select(`
      *,
      approver:employees!approver_id(id, full_name, employee_code)
    `)
    .eq("request_id", requestId)
    .order("display_order", { ascending: true })

  if (error) {
    console.error("Error getting assigned approvers:", error)
    return []
  }

  return data || []
}



/**
 * Kiểm tra số dư phép khi tạo/sửa phiếu nghỉ phép.
 * Tính cả phiếu ĐANG CHỜ DUYỆT: nếu chỉ đếm phiếu đã duyệt, nhân viên có thể tạo liên tiếp nhiều phiếu
 * khi các phiếu trước chưa được duyệt, mỗi phiếu đều lọt qua kiểm tra rồi được duyệt cùng lúc → vượt quỹ phép.
 * Trả về thông báo lỗi nếu không đủ phép, null nếu hợp lệ.
 */
async function checkLeaveBalance(
  supabase: Awaited<ReturnType<typeof createClient>>,
  employeeId: string,
  requested: { from_date: string | null; to_date: string | null; from_time: string | null; to_time: string | null },
  excludeRequestId?: string
): Promise<string | null> {
  const { data: empData } = await supabase.from("employees").select("official_date, join_date").eq("id", employeeId).single()

  const officialDate: string | null = empData?.official_date || null
  const leaveStartDate = getLeaveStartDate(officialDate, empData?.join_date)

  // Tháng 1 (tháng vào làm, thử việc): không có phép
  if (requested.from_date && isProbationLeaveDate(leaveStartDate, requested.from_date)) {
    const { data: unpaid } = await supabase.from("request_types").select("name").eq("code", "unpaid_leave").maybeSingle()
    const [y, m, d] = leaveStartDate!.split("-")
    return [
      `Thời gian thử việc chưa có ngày phép. Bạn được nghỉ phép từ ngày ${d}/${m}/${y}.`,
      `Vui lòng tạo phiếu "${unpaid?.name || "Nghỉ không phép"}" thay thế.`,
    ].join("\n")
  }

  // Tháng 2-6 (5 tháng tiếp theo): tối đa 1 ngày phép/tháng, không cộng dồn. Xét theo tháng của NGÀY NGHỈ.
  for (const month of getLeaveMonths(requested)) {
    if (!isMonthlyLeaveCapped(leaveStartDate, month)) continue
    const requestedInMonth = getLeaveDaysInMonth(requested, month)
    const usedInMonth = await getAnnualLeaveUsageInMonth(employeeId, month, { includePending: true, excludeRequestId })
    if (usedInMonth + requestedInMonth <= MONTHLY_LEAVE_CAP_DAYS) continue

    const { data: unpaid } = await supabase.from("request_types").select("name").eq("code", "unpaid_leave").maybeSingle()
    return [
      `Trong ${MONTHLY_LEAVE_CAP_MONTHS} tháng đầu sau thử việc, mỗi tháng chỉ được nghỉ tối đa ${MONTHLY_LEAVE_CAP_DAYS} ngày phép (không cộng dồn).`,
      `Tháng ${month.slice(5, 7)}/${month.slice(0, 4)}: đã duyệt và đang chờ duyệt ${usedInMonth} ngày, phiếu này cần ${requestedInMonth} ngày.`,
      `Vui lòng tạo phiếu "${unpaid?.name || "Nghỉ không phép"}" cho phần vượt quá.`,
    ].join("\n")
  }

  const requestedDays = calculateLeaveDays(requested.from_date, requested.to_date, requested.from_time, requested.to_time)
  // Ngày nghỉ từ MONTHLY_LEAVE_CAP_START: tính trên quỹ phép của năm chứa ngày nghỉ.
  // Ngày nghỉ trước đó: giữ quy tắc cũ, tính theo ngày tạo phiếu (không vượt quá ngày cuối của quy tắc cũ).
  const byLeaveYear = !!requested.from_date && requested.from_date >= MONTHLY_LEAVE_CAP_START
  const [capY, capM, capD] = MONTHLY_LEAVE_CAP_START.split("-").map(Number)
  const lastOldRuleDay = new Date(capY, capM - 1, capD - 1)
  const now = new Date()
  const asOf = now > lastOldRuleDay ? lastOldRuleDay : now
  const currentYear = byLeaveYear ? Number(requested.from_date!.slice(0, 4)) : asOf.getFullYear()

  const [approvedDays, approvedAndPendingDays] = await Promise.all([
    getAnnualLeaveUsage(employeeId, currentYear, { excludeRequestId }),
    getAnnualLeaveUsage(employeeId, currentYear, { includePending: true, excludeRequestId }),
  ])
  const pendingDays = approvedAndPendingDays - approvedDays

  // Quy tắc cũ: số phép được dùng tính đến tháng này (cộng dồn trong 5 tháng đầu)
  const availableToUse = byLeaveYear
    ? calculateLeaveEntitlement(officialDate, currentYear)
    : calculateAvailableBalance(officialDate, 0, asOf).availableToUse
  const remaining = availableToUse - approvedAndPendingDays

  if (requestedDays <= remaining) return null

  const { data: unpaidType } = await supabase.from("request_types").select("name").eq("code", "unpaid_leave").maybeSingle()
  const unpaidName = unpaidType?.name || "Nghỉ không phép"

  const lines: string[] = [
    `Số dư phép không đủ: còn ${Math.max(0, remaining)} ngày, phiếu này cần ${requestedDays} ngày.`,
    `(${availableToUse} ngày phép ${byLeaveYear ? `năm ${currentYear}` : "được dùng đến tháng này"} − ${approvedDays} ngày đã duyệt${pendingDays > 0 ? ` − ${pendingDays} ngày đang chờ duyệt` : ""})`,
  ]

  if (pendingDays > 0) {
    // Liệt kê phiếu đang chờ duyệt để nhân viên biết phép đang bị "giữ chỗ" bởi phiếu nào
    const pending = await getPendingAnnualLeaveRequests(supabase, employeeId, currentYear, excludeRequestId)
    const fmt = (d: string) => `${d.slice(8, 10)}/${d.slice(5, 7)}`
    const pendingDesc = pending
      .map((r) => {
        const to = r.to_date || r.from_date
        const days = calculateLeaveDays(r.from_date, to, r.from_time, r.to_time)
        const range = to !== r.from_date ? `${fmt(r.from_date)}–${fmt(to)}` : fmt(r.from_date)
        return days === 0.5 ? `${range} (nửa ngày)` : days > 1 ? `${range} (${days} ngày)` : range
      })
      .join(", ")
    lines.push(
      `Bạn đang có phiếu nghỉ phép chờ duyệt: ${pendingDesc}. Số phép này đã được giữ cho các phiếu đó.`,
      `Muốn dùng phép cho phiếu này, hãy hủy bớt phiếu đang chờ duyệt ở trên, hoặc tạo phiếu "${unpaidName}" thay thế.`
    )
  } else {
    lines.push(`Vui lòng tạo phiếu "${unpaidName}" cho những ngày vượt quá số phép còn lại.`)
  }
  return lines.join("\n")
}

/**
 * Mốc bắt đầu đếm phép đã dùng: đầu kỳ, nhưng không sớm hơn ngày vào làm hiện tại.
 * Nhân viên nghỉ việc rồi làm lại thì phép tính lại từ đầu, không cộng phiếu của lần làm trước.
 */
async function getLeaveCountStart(
  supabase: Awaited<ReturnType<typeof createClient>>,
  employeeId: string,
  periodStart: string
): Promise<string> {
  const { data } = await supabase.from("employees").select("join_date").eq("id", employeeId).single()
  const joinDate = data?.join_date?.slice(0, 10)
  return joinDate && joinDate > periodStart ? joinDate : periodStart
}

/** Phiếu nghỉ phép năm đang chờ duyệt trong năm (không gồm phiếu đang sửa), sắp theo ngày. */
async function getPendingAnnualLeaveRequests(
  supabase: Awaited<ReturnType<typeof createClient>>,
  employeeId: string,
  year: number,
  excludeRequestId?: string
): Promise<{ from_date: string; to_date: string | null; from_time: string | null; to_time: string | null }[]> {
  const { data: typeData } = await supabase.from("request_types").select("id").ilike("code", "%annual%").limit(1).single()
  if (!typeData) return []

  let query = supabase
    .from("employee_requests")
    .select("id, from_date, to_date, from_time, to_time")
    .eq("employee_id", employeeId)
    .eq("request_type_id", typeData.id)
    .eq("status", "pending")
    .gte("from_date", await getLeaveCountStart(supabase, employeeId, `${year}-01-01`))
    .lte("from_date", `${year}-12-31`)
    .order("from_date")
  if (excludeRequestId) query = query.neq("id", excludeRequestId)

  const { data } = await query
  return (data || []).filter((r) => !!r.from_date) as { from_date: string; to_date: string | null; from_time: string | null; to_time: string | null }[]
}

/**
 * Số ngày phép năm đã dùng trong một tháng (YYYY-MM), phiếu vắt qua 2 tháng chỉ tính phần thuộc tháng đó.
 * Tùy chọn giống getAnnualLeaveUsage.
 */
export async function getAnnualLeaveUsageInMonth(
  employeeId: string,
  month: string,
  options?: { includePending?: boolean; excludeRequestId?: string }
): Promise<number> {
  const supabase = await createClient()

  const { data: typeData } = await supabase.from("request_types").select("id").ilike("code", "%annual%").limit(1).single()
  if (!typeData) return 0

  const [y, m] = month.split("-").map(Number)
  const monthStart = `${month}-01`
  const monthEnd = `${month}-${String(new Date(Date.UTC(y, m, 0)).getUTCDate()).padStart(2, "0")}`

  let query = supabase
    .from("employee_requests")
    .select("from_date, to_date, from_time, to_time")
    .eq("employee_id", employeeId)
    .eq("request_type_id", typeData.id)
    .in("status", options?.includePending ? ["approved", "pending"] : ["approved"])
    .lte("from_date", monthEnd)
    .or(`from_date.gte.${monthStart},to_date.gte.${monthStart}`)
    .gte("from_date", await getLeaveCountStart(supabase, employeeId, "1900-01-01"))
  if (options?.excludeRequestId) query = query.neq("id", options.excludeRequestId)

  const { data, error } = await query
  if (error) console.error("Error loading monthly leave usage:", error)
  return (data || []).reduce((sum, r) => sum + getLeaveDaysInMonth(r, month), 0)
}

/**
 * Tổng số ngày phép năm đã dùng trong năm (chỉ từ ngày vào làm hiện tại, xem getLeaveCountStart).
 * Mặc định chỉ đếm phiếu đã duyệt (dùng để hiển thị). includePending: đếm thêm phiếu đang chờ duyệt
 * (dùng khi kiểm tra số dư lúc tạo/sửa phiếu). excludeRequestId: bỏ qua phiếu đang được sửa.
 */
export async function getAnnualLeaveUsage(
  employeeId: string,
  year: number,
  options?: { includePending?: boolean; excludeRequestId?: string }
) {
  const supabase = await createClient()

  const { data: typeData } = await supabase
    .from("request_types")
    .select("id")
    .ilike("code", "%annual%")
    .limit(1)
    .single()

  if (!typeData) return 0

  const requestTypeId = typeData.id

  const startDate = await getLeaveCountStart(supabase, employeeId, `${year}-01-01`)
  const endDate = `${year}-12-31`

  let query = supabase
    .from("employee_requests")
    .select("*")
    .eq("employee_id", employeeId)
    .eq("request_type_id", requestTypeId)
    .in("status", options?.includePending ? ["approved", "pending"] : ["approved"])
    .gte("from_date", startDate)
    .lte("from_date", endDate)
  if (options?.excludeRequestId) query = query.neq("id", options.excludeRequestId)

  const { data: requests } = await query

  if (!requests) return 0

  let totalDays = 0
  for (const req of requests) {
    if (req.from_date) {
      const days = calculateLeaveDays(
        req.from_date,
        req.to_date || req.from_date,
        req.from_time,
        req.to_time
      )
      totalDays += days
    }
  }

  return totalDays
}

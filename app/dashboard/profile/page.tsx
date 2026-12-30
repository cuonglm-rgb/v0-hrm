import { redirect } from "next/navigation"
import { createClient } from "@/lib/supabase/server"
import { DashboardLayout } from "@/components/layout/dashboard-layout"
import { getMyEmployee, getMyRoles } from "@/lib/actions/employee-actions"
import { checkCanApproveRequests, getAnnualLeaveUsage, getAnnualLeaveUsageInMonth } from "@/lib/actions/request-type-actions"
import { checkSaturdaySchedulePermission } from "@/lib/actions/saturday-schedule-actions"
import { ProfileView } from "@/components/profile/profile-view"
import { listDepartments, listPositions } from "@/lib/actions/department-actions"
import { listWorkShifts } from "@/lib/actions/shift-actions"
import { listRoles } from "@/lib/actions/role-actions"
import { getEmployeeJobHistory } from "@/lib/actions/job-history-actions"
import { listSalaryStructure } from "@/lib/actions/payroll-actions"
import { getTodayVN } from "@/lib/utils/date-utils"

export default async function ProfilePage() {
  const supabase = await createClient()
  const {
    data: { user },
    error,
  } = await supabase.auth.getUser()

  if (error || !user) {
    redirect("/login")
  }

  const [
    employee,
    userRoles,
    canApproveRequests,
    saturdayPermission,
    departments,
    positions,
    shifts,
    roles,
  ] = await Promise.all([
    getMyEmployee(),
    getMyRoles(),
    checkCanApproveRequests(),
    checkSaturdaySchedulePermission(),
    listDepartments(),
    listPositions(),
    listWorkShifts(),
    listRoles(),
  ])

  if (!employee) {
    return (
      <DashboardLayout employee={null} userRoles={[]} breadcrumbs={[{ label: "Hồ sơ của tôi" }]} canApproveRequests={false}>
        <div className="p-4">Không tìm thấy thông tin nhân viên</div>
      </DashboardLayout>
    )
  }

  const [jobHistory, salaryHistory, leaveUsage, leaveUsageThisMonth] = await Promise.all([
    getEmployeeJobHistory(employee.id),
    listSalaryStructure(employee.id),
    getAnnualLeaveUsage(employee.id, new Date().getFullYear()),
    getAnnualLeaveUsageInMonth(employee.id, getTodayVN().slice(0, 7)),
  ])

  return (
    <DashboardLayout employee={employee} userRoles={userRoles} breadcrumbs={[{ label: "Hồ sơ của tôi" }]} canApproveRequests={canApproveRequests} canAccessSaturdaySchedule={saturdayPermission.allowed}>
      <ProfileView
        employee={employee}
        userRoles={userRoles}
        departments={departments}
        positions={positions}
        shifts={shifts}
        roles={roles}
        jobHistory={jobHistory}
        salaryHistory={salaryHistory}
        leaveUsage={leaveUsage}
        leaveUsageThisMonth={leaveUsageThisMonth}
      />
    </DashboardLayout>
  )
}

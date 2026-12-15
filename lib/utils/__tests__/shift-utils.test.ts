import { describe, expect, it } from "vitest"
import type { WorkShift } from "@/lib/types/database"
import { getEmployeeViolations } from "@/lib/actions/payroll/violations"
import {
  BASE_SHIFT,
  formatShiftEffectiveRange,
  getShiftTimesForDate,
  resolveShiftForDate,
  validateShiftEffectiveRange,
} from "../shift-utils"

const makeShift = (overrides: Partial<WorkShift> = {}): WorkShift => ({
  id: "shift-9h",
  name: "Ca 9h",
  start_time: "09:00:00",
  end_time: "18:00:00",
  break_start: "12:00:00",
  break_end: "13:30:00",
  break_minutes: 90,
  single_check_per_day: false,
  effective_from: null,
  effective_to: null,
  created_at: "",
  ...overrides,
})

describe("resolveShiftForDate", () => {
  it("ca không thời hạn áp dụng cho mọi ngày", () => {
    const shift = makeShift()
    expect(resolveShiftForDate(shift, "2020-01-01")).toBe(shift)
    expect(resolveShiftForDate(shift, "2099-12-31")).toBe(shift)
  })

  it("tính cả ngày đầu và ngày cuối, ngoài khoảng thì về ca gốc", () => {
    const shift = makeShift({ effective_from: "2026-12-01", effective_to: "2026-12-15" })
    expect(resolveShiftForDate(shift, "2026-11-30")).toBe(BASE_SHIFT)
    expect(resolveShiftForDate(shift, "2026-12-01")).toBe(shift)
    expect(resolveShiftForDate(shift, "2026-12-15")).toBe(shift)
    expect(resolveShiftForDate(shift, "2026-12-16")).toBe(BASE_SHIFT)
  })

  it("chỉ có ngày bắt đầu = không thời hạn kể từ ngày đó", () => {
    const shift = makeShift({ effective_from: "2026-12-01" })
    expect(resolveShiftForDate(shift, "2026-11-30")).toBe(BASE_SHIFT)
    expect(resolveShiftForDate(shift, "2099-01-01")).toBe(shift)
  })

  it("nhân viên chưa gán ca vẫn là chưa có ca", () => {
    expect(resolveShiftForDate(null, "2026-12-01")).toBeNull()
    expect(resolveShiftForDate(undefined, "2026-12-01")).toBeNull()
  })
})

describe("getShiftTimesForDate", () => {
  it("hết hạn → 08:00-17:00, nghỉ 12:00-13:30, chấm công cả vào và ra", () => {
    const shift = makeShift({ effective_to: "2026-12-15", single_check_per_day: true })
    expect(getShiftTimesForDate(shift, "2026-12-15")).toMatchObject({
      startTime: "09:00", endTime: "18:00", singleCheckPerDay: true,
    })
    expect(getShiftTimesForDate(shift, "2026-12-16")).toMatchObject({
      startTime: "08:00", endTime: "17:00", breakStart: "12:00", breakEnd: "13:30",
      singleCheckPerDay: false, shiftStartMin: 480, shiftEndMin: 1020,
    })
  })

  it("defaultBreakEnd chỉ dùng khi không có giờ nghỉ", () => {
    expect(getShiftTimesForDate(null, "2026-12-16", "13:00").breakEnd).toBe("13:00")
    expect(getShiftTimesForDate(makeShift(), "2026-12-16", "13:00").breakEnd).toBe("13:30")
  })
})

describe("formatShiftEffectiveRange / validateShiftEffectiveRange", () => {
  it("hiển thị khoảng hiệu lực", () => {
    expect(formatShiftEffectiveRange({})).toBe("Không thời hạn")
    expect(formatShiftEffectiveRange({ effective_from: "2026-12-01" })).toBe("Từ 01/12/2026")
    expect(formatShiftEffectiveRange({ effective_to: "2026-12-31" })).toBe("Đến 31/12/2026")
    expect(formatShiftEffectiveRange({ effective_from: "2026-12-01", effective_to: "2026-12-31" })).toBe(
      "01/12/2026 - 31/12/2026"
    )
  })

  it("chặn ngày bắt đầu sau ngày kết thúc", () => {
    expect(validateShiftEffectiveRange("2026-12-02", "2026-12-01")).not.toBeNull()
    expect(validateShiftEffectiveRange("2026-12-01", "2026-12-01")).toBeNull()
    expect(validateShiftEffectiveRange("2026-12-01", null)).toBeNull()
  })
})

describe("getEmployeeViolations với ca hết hạn giữa kỳ", () => {
  const fakeSupabase = (tables: Record<string, unknown[]>) => ({
    from: (table: string) => {
      const query: any = {
        then: (resolve: (v: unknown) => unknown) => resolve({ data: tables[table] || [] }),
      }
      for (const m of ["select", "eq", "or", "gte", "lte"]) query[m] = () => query
      return query
    },
  })

  it("ngày còn hạn tính theo ca 9h, ngày hết hạn tính theo ca 8h", async () => {
    const shift = makeShift({ effective_to: "2026-12-15" })
    const supabase = fakeSupabase({
      attendance_logs: [
        { check_in: "2026-12-15T09:00:00+07:00", check_out: "2026-12-15T17:00:00+07:00" },
        { check_in: "2026-12-16T09:00:00+07:00", check_out: "2026-12-16T17:00:00+07:00" },
      ],
    })
    const violations = await getEmployeeViolations(supabase, "e1", "2026-12-01", "2026-12-31", (d) =>
      getShiftTimesForDate(shift, d)
    )
    expect(violations.map((v) => [v.date, v.lateMinutes, v.earlyMinutes])).toEqual([
      ["2026-12-15", 0, 60],
      ["2026-12-16", 60, 0],
    ])
  })
})

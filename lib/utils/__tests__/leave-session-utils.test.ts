import { describe, it, expect } from "vitest"
import { getLeaveSessionTimes, detectLeaveSession, usesLeaveSession, getLeaveSessionLabel } from "../leave-session-utils"
import { calculateLeaveDays } from "../date-utils"
import type { WorkShift } from "@/lib/types/database"

const shift7h: WorkShift = {
  id: "s1",
  name: "Ca 7h",
  start_time: "07:30:00",
  end_time: "16:30:00",
  break_start: "12:00:00",
  break_end: "13:00:00",
  break_minutes: 60,
  effective_from: null,
  effective_to: null,
  created_at: "",
}

describe("usesLeaveSession", () => {
  it("phép năm và nghỉ không phép", () => {
    expect(usesLeaveSession("annual_leave")).toBe(true)
    expect(usesLeaveSession("unpaid_leave")).toBe(true)
    expect(usesLeaveSession("work_from_home")).toBe(false)
    expect(usesLeaveSession(null)).toBe(false)
  })
})

describe("getLeaveSessionLabel", () => {
  it("nhãn theo loại phiếu", () => {
    expect(getLeaveSessionLabel("full", "annual_leave")).toBe("Nghỉ phép cả ngày")
    expect(getLeaveSessionLabel("morning", "annual_leave")).toBe("Nghỉ phép ca sáng")
    expect(getLeaveSessionLabel("afternoon", "unpaid_leave")).toBe("Nghỉ ca chiều")
  })
})

describe("getLeaveSessionTimes", () => {
  it("không có ca → theo ca gốc 08:00-17:00, nghỉ trưa 12:00-13:30", () => {
    expect(getLeaveSessionTimes(null, "full", "2026-12-22", "2026-12-22")).toEqual({ from_time: "08:00", to_time: "17:00" })
    expect(getLeaveSessionTimes(null, "morning", "2026-12-22", "2026-12-22")).toEqual({ from_time: "08:00", to_time: "12:00" })
    expect(getLeaveSessionTimes(null, "afternoon", "2026-12-22", "2026-12-22")).toEqual({ from_time: "13:30", to_time: "17:00" })
  })

  it("theo ca được gán", () => {
    expect(getLeaveSessionTimes(shift7h, "morning", "2026-12-22")).toEqual({ from_time: "07:30", to_time: "12:00" })
    expect(getLeaveSessionTimes(shift7h, "afternoon", "2026-12-22")).toEqual({ from_time: "13:00", to_time: "16:30" })
  })

  it("ca hết hạn → về ca gốc", () => {
    const expired = { ...shift7h, effective_to: "2026-12-01" }
    expect(getLeaveSessionTimes(expired, "morning", "2026-12-22")).toEqual({ from_time: "08:00", to_time: "12:00" })
  })

  it("nhiều ngày luôn là cả ngày", () => {
    expect(getLeaveSessionTimes(null, "morning", "2026-12-22", "2026-12-24")).toEqual({ from_time: "08:00", to_time: "17:00" })
  })

  it("số ngày phép: cả ngày = 1, ca sáng/chiều = 0.5", () => {
    for (const shift of [null, shift7h]) {
      const d = "2026-12-22"
      const calc = (s: "full" | "morning" | "afternoon") => {
        const t = getLeaveSessionTimes(shift, s, d, d)
        return calculateLeaveDays(d, d, t.from_time, t.to_time)
      }
      expect(calc("full")).toBe(1)
      expect(calc("morning")).toBe(0.5)
      expect(calc("afternoon")).toBe(0.5)
    }
  })
})

describe("detectLeaveSession", () => {
  const d = "2026-12-22"
  it("nhận ra buổi từ giờ đã lưu", () => {
    expect(detectLeaveSession(null, d, d, "08:00", "12:00")).toBe("morning")
    expect(detectLeaveSession(null, d, d, "13:30", "17:00")).toBe("afternoon")
    expect(detectLeaveSession(null, d, d, "08:00", "17:00")).toBe("full")
    expect(detectLeaveSession(null, d, "2026-12-23", "08:00", "12:00")).toBe("full")
    expect(detectLeaveSession(null, d, d, null, null)).toBe("full")
  })
})

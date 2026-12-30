import { describe, expect, it } from "vitest"
import { calculateAvailableBalance, getLeaveDaysInMonth, getLeaveMonths, getLeaveStartDate, isMonthlyLeaveCapped, isProbationLeaveDate } from "../leave-utils"

const day = (from: string, to = from, ft: string | null = null, tt: string | null = null) => ({
  from_date: from, to_date: to, from_time: ft, to_time: tt,
})

describe("getLeaveStartDate", () => {
  it("bình thường là ngày chính thức", () => {
    expect(getLeaveStartDate("2026-08-13", "2026-07-13")).toBe("2026-08-13")
    expect(getLeaveStartDate("2027-03-10", "2027-01-10")).toBe("2027-03-10")
  })
  it("ngày chính thức trùng ngày vào làm: tháng vào làm vẫn là tháng thử việc", () => {
    expect(getLeaveStartDate("2026-08-06", "2026-08-06")).toBe("2026-09-01")
    expect(getLeaveStartDate("2026-12-05", "2026-12-05")).toBe("2027-01-01")
  })
  it("thiếu ngày", () => {
    expect(getLeaveStartDate(null, "2026-08-06")).toBeNull()
    expect(getLeaveStartDate("2026-08-06", null)).toBe("2026-08-06")
  })
})

describe("nhân viên thực tế: tháng đầu tiên được dùng tự do", () => {
  const firstFree = (official: string, join: string) =>
    ["2027-01", "2027-02", "2027-03", "2027-04", "2027-05"].find((m) => !isMonthlyLeaveCapped(getLeaveStartDate(official, join), m))
  it.each([
    ["2026-08-06", "2026-08-06", "2027-02"],
    ["2026-08-13", "2026-07-13", "2027-01"],
    ["2026-10-02", "2026-10-02", "2027-04"],
  ])("chính thức %s, vào làm %s → %s", (official, join, expected) => {
    expect(firstFree(official, join)).toBe(expected)
  })
})

describe("isMonthlyLeaveCapped", () => {
  it("vào làm tháng 1, chính thức tháng 2: tháng 2-6 bị giới hạn, tháng 7 mở", () => {
    const capped = ["01", "02", "03", "04", "05", "06", "07"].map((m) => isMonthlyLeaveCapped("2027-02-10", `2027-${m}`))
    expect(capped).toEqual([false, true, true, true, true, true, false])
  })
  it("chỉ áp dụng từ 01/2027, kể cả người lên chính thức trước đó", () => {
    expect(isMonthlyLeaveCapped("2026-10-02", "2026-12")).toBe(false)
    expect(isMonthlyLeaveCapped("2026-10-02", "2027-01")).toBe(true)
    expect(isMonthlyLeaveCapped("2026-10-02", "2027-02")).toBe(true)
    expect(isMonthlyLeaveCapped("2026-10-02", "2027-03")).toBe(false)
  })
  it("không có ngày chính thức thì không xét", () => {
    expect(isMonthlyLeaveCapped(null, "2027-01")).toBe(false)
  })
})

describe("isProbationLeaveDate", () => {
  it("trước ngày chính thức là thử việc, từ ngày chính thức thì có phép", () => {
    expect(isProbationLeaveDate("2027-02-10", "2027-01-15")).toBe(true)
    expect(isProbationLeaveDate("2027-02-10", "2027-02-09")).toBe(true)
    expect(isProbationLeaveDate("2027-02-10", "2027-02-10")).toBe(false)
  })
  it("không áp dụng trước 01/2027 hoặc khi chưa có ngày chính thức", () => {
    expect(isProbationLeaveDate("2027-01-20", "2026-12-30")).toBe(false)
    expect(isProbationLeaveDate(null, "2027-01-15")).toBe(false)
  })
})

describe("getLeaveDaysInMonth / getLeaveMonths", () => {
  it("nửa ngày và cả ngày", () => {
    expect(getLeaveDaysInMonth(day("2027-01-05", "2027-01-05", "13:30:00", "17:00:00"), "2027-01")).toBe(0.5)
    expect(getLeaveDaysInMonth(day("2027-01-05", "2027-01-05", "08:00:00", "17:00:00"), "2027-01")).toBe(1)
    expect(getLeaveDaysInMonth(day("2027-01-05"), "2027-02")).toBe(0)
  })
  it("tách phiếu vắt qua tháng và qua năm", () => {
    const leave = day("2026-12-31", "2027-01-02")
    expect(getLeaveMonths(leave)).toEqual(["2026-12", "2027-01"])
    expect(getLeaveDaysInMonth(leave, "2026-12")).toBe(1)
    expect(getLeaveDaysInMonth(leave, "2027-01")).toBe(2)
  })
  it("phiếu không có to_date", () => {
    const leave = { from_date: "2027-03-10", to_date: null }
    expect(getLeaveMonths(leave)).toEqual(["2027-03"])
    expect(getLeaveDaysInMonth(leave, "2027-03")).toBe(1)
  })
})

describe("calculateAvailableBalance", () => {
  it("tháng 12/2026 giữ quy tắc cũ (cộng dồn)", () => {
    const b = calculateAvailableBalance("2026-08-06", 3.5, new Date(2026, 11, 31), 3)
    expect(b).toMatchObject({ totalEntitlement: 6, availableToUse: 5, remaining: 1.5 })
    expect(b.restrictionNote).toContain("dưới 5 tháng")
  })
  it("từ 01/2027 tối đa 1 ngày/tháng, không cộng dồn", () => {
    expect(calculateAvailableBalance("2026-10-02", 0, new Date(2027, 1, 1), 0).remaining).toBe(1)
    expect(calculateAvailableBalance("2026-10-02", 0.5, new Date(2027, 1, 1), 0.5).remaining).toBe(0.5)
    expect(calculateAvailableBalance("2026-10-02", 1, new Date(2027, 1, 1), 1).remaining).toBe(0)
  })
  it("tháng thứ 7 (sau 5 tháng chính thức) mở toàn bộ quỹ phép năm", () => {
    const b = calculateAvailableBalance("2026-10-02", 2, new Date(2027, 2, 1), 0)
    expect(b).toMatchObject({ availableToUse: 14, remaining: 12, restrictionNote: null })
  })
  it("vào làm và chính thức cùng 06/08/2026: tháng 1/2027 còn giới hạn, 01/02 mới tự do", () => {
    const at = (d: Date) => calculateAvailableBalance("2026-08-06", 0, d, 0, "2026-08-06").remaining
    expect(at(new Date(2027, 0, 1))).toBe(1)
    expect(at(new Date(2027, 0, 31))).toBe(1)
    expect(at(new Date(2027, 1, 1))).toBe(14)
  })
  it("đang thử việc thì chưa có phép", () => {
    const b = calculateAvailableBalance("2027-02-10", 0, new Date(2027, 0, 15), 0)
    expect(b).toMatchObject({ availableToUse: 0, remaining: 0 })
    expect(b.restrictionNote).toContain("thử việc")
  })
})

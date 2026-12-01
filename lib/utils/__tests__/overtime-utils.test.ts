import { describe, it, expect } from "vitest"
import { calculateOTHours, calculateOTSlotMinutes } from "../overtime-utils"

describe("calculateOTSlotMinutes - trừ giờ trưa 12:00-13:30", () => {
  it("khung không chạm giờ trưa: tính đủ", () => {
    expect(calculateOTSlotMinutes("17:00", "19:00")).toBe(120)
    expect(calculateOTSlotMinutes("08:00", "12:00")).toBe(240)
    expect(calculateOTSlotMinutes("13:30", "18:00")).toBe(270)
  })

  it("khung bao trọn giờ trưa: trừ 1,5h", () => {
    expect(calculateOTSlotMinutes("08:00", "17:00")).toBe(450) // 9h - 1,5h
    expect(calculateOTSlotMinutes("09:00", "18:00:00")).toBe(450)
  })

  it("khung chạm một phần giờ trưa: trừ phần trùng", () => {
    expect(calculateOTSlotMinutes("08:00", "12:30")).toBe(240)
    expect(calculateOTSlotMinutes("13:00", "15:00")).toBe(90)
    expect(calculateOTSlotMinutes("11:55", "19:15")).toBe(350) // 7h20 - 1h30
    expect(calculateOTSlotMinutes("12:00", "14:00")).toBe(30)
  })

  it("khung nằm gọn trong giờ trưa: tính đủ", () => {
    expect(calculateOTSlotMinutes("12:00", "13:30")).toBe(90)
    expect(calculateOTSlotMinutes("12:15", "13:00")).toBe(45)
  })

  it("trừ giờ làm bù trùng, không trừ 2 lần phần trùng cả trưa lẫn làm bù", () => {
    expect(calculateOTSlotMinutes("17:00", "19:00", [{ from: 17 * 60, to: 17 * 60 + 30 }])).toBe(90)
    // làm bù 11:30-13:00 trùng một phần với giờ trưa: chỉ trừ hợp 11:30-13:30 = 2h
    expect(calculateOTSlotMinutes("08:00", "17:00", [{ from: 11 * 60 + 30, to: 13 * 60 }])).toBe(420)
    // 2 phiếu làm bù chồng nhau: trừ phần hợp
    expect(
      calculateOTSlotMinutes("17:00", "19:00", [
        { from: 17 * 60, to: 18 * 60 },
        { from: 17 * 60 + 30, to: 18 * 60 },
      ])
    ).toBe(60)
  })

  it("khung qua nửa đêm", () => {
    expect(calculateOTSlotMinutes("22:00", "02:00")).toBe(240)
  })
})

describe("calculateOTHours", () => {
  it("cộng nhiều khung giờ", () => {
    // 08:00-12:30 (4h) + 13:30-17:00 (3,5h)
    expect(calculateOTHours([
      { from_time: "08:00:00", to_time: "12:30:00" },
      { from_time: "13:30:00", to_time: "17:00:00" },
    ])).toBe(7.5)
    // 10:00-12:00 (2h) + 13:00-15:00 (1,5h)
    expect(calculateOTHours([
      { from_time: "10:00", to_time: "12:00" },
      { from_time: "13:00", to_time: "15:00" },
    ])).toBe(3.5)
  })
})

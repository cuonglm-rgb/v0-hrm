/**
 * Tính số giờ tăng ca từ các khung giờ trên phiếu.
 *
 * Quy tắc giờ trưa (12:00 - 13:30):
 *  - Khung giờ có chạm giờ trưa thì LUÔN trừ phần trùng với 12:00 - 13:30
 *    (vd 08:00-17:00 -> 7,5h; 08:00-12:30 -> 4h).
 *  - Ngoại lệ: khung giờ nằm GỌN trong 12:00 - 13:30 (vd 12:00-13:30, 12:15-13:00)
 *    nghĩa là người làm phiếu ghi rõ là làm trong giờ trưa -> tính đủ.
 *
 * Ngoài ra trừ phần trùng với phiếu làm bù đã duyệt cùng ngày (giờ đó đã dùng để bù công).
 * Các phần bị trừ được gộp lại trước khi trừ nên không bao giờ trừ trùng 2 lần.
 */

export const OT_LUNCH_START_MINUTES = 12 * 60 // 12:00
export const OT_LUNCH_END_MINUTES = 13 * 60 + 30 // 13:30

const DAY_MINUTES = 24 * 60

export interface MinuteInterval {
  from: number
  to: number
}

/** "HH:MM" hoặc "HH:MM:SS" -> số phút từ 00:00 */
export function timeToMinutes(time: string): number {
  const [h, m] = time.split(":").map(Number)
  return h * 60 + (m || 0)
}

/** Tổng độ dài phần hợp của các khoảng (đã cắt theo [from, to]) */
function unionLengthWithin(intervals: MinuteInterval[], from: number, to: number): number {
  const clipped = intervals
    .map((i) => ({ from: Math.max(i.from, from), to: Math.min(i.to, to) }))
    .filter((i) => i.to > i.from)
    .sort((a, b) => a.from - b.from)

  let total = 0
  let curFrom = -1
  let curTo = -1
  for (const i of clipped) {
    if (i.from > curTo) {
      if (curTo > curFrom) total += curTo - curFrom
      curFrom = i.from
      curTo = i.to
    } else if (i.to > curTo) {
      curTo = i.to
    }
  }
  if (curTo > curFrom) total += curTo - curFrom
  return total
}

/**
 * Số phút tăng ca được tính của 1 khung giờ.
 * @param makeupIntervals khung giờ làm bù đã duyệt cùng ngày (phút)
 */
export function calculateOTSlotMinutes(
  fromTime: string,
  toTime: string,
  makeupIntervals: MinuteInterval[] = []
): number {
  const from = timeToMinutes(fromTime)
  let to = timeToMinutes(toTime)
  if (to < from) to += DAY_MINUTES // qua nửa đêm

  const excluded: MinuteInterval[] = []

  const withinLunch = from >= OT_LUNCH_START_MINUTES && to <= OT_LUNCH_END_MINUTES
  if (!withinLunch) {
    excluded.push({ from: OT_LUNCH_START_MINUTES, to: OT_LUNCH_END_MINUTES })
    // khung qua nửa đêm kéo sang trưa hôm sau
    excluded.push({ from: OT_LUNCH_START_MINUTES + DAY_MINUTES, to: OT_LUNCH_END_MINUTES + DAY_MINUTES })
  }

  excluded.push(...makeupIntervals)

  return Math.max(0, to - from - unionLengthWithin(excluded, from, to))
}

/** Tổng số giờ tăng ca của các khung giờ trên 1 phiếu */
export function calculateOTHours(
  slots: { from_time: string; to_time: string }[],
  makeupIntervals: MinuteInterval[] = []
): number {
  let minutes = 0
  for (const slot of slots) {
    if (!slot.from_time || !slot.to_time) continue
    minutes += calculateOTSlotMinutes(slot.from_time, slot.to_time, makeupIntervals)
  }
  return minutes / 60
}

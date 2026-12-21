import { z } from "zod";

const daysPerMonth = [31, 29, 31, 30, 31, 30, 31, 31, 30, 31, 30, 31];
export const monthDaySchema = z
  .string()
  .trim()
  .regex(/^\d{1,2}\/\d{1,2}$/u)
  .refine((text) => {
    const [month, day] = text.split("/").map(Number);
    return month >= 1 && month <= 12 && day >= 1 && day <= daysPerMonth[month - 1];
  }, "请使用有效的月/日，例如 7/29。")
  .transform((text) => text.split("/").map(Number).join("/"));

const shanghaiCalendar = new Intl.DateTimeFormat("sv-SE", {
  timeZone: "Asia/Shanghai",
  year: "numeric",
  month: "2-digit",
  day: "2-digit",
});

export function requestDates(at: Date) {
  const date = shanghaiCalendar.format(at);
  // 取上海的日历日期后再做日历加法，跨月、闰日和跨年均用同一规则。
  function monthDayAfter(days: number) {
    const day = new Date(date + "T00:00:00Z");
    day.setUTCDate(day.getUTCDate() + days);
    return `${day.getUTCMonth() + 1}/${day.getUTCDate()}`;
  }
  return {
    date,
    today: monthDayAfter(0),
    tomorrow: monthDayAfter(1),
    dayAfterTomorrow: monthDayAfter(2),
  };
}

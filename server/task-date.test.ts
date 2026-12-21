import assert from "node:assert/strict";
import { test } from "node:test";
import { monthDaySchema, requestDates } from "../shared/task-date.ts";

test("使用北京时间的日界线，并正确处理跨年、闰年和非闰年", () => {
  const eve = requestDates(new Date("2026-12-31T15:59:59.999Z"));
  assert.deepEqual(eve, {
    date: "2026-12-31",
    today: "12/31",
    tomorrow: "1/1",
    dayAfterTomorrow: "1/2",
  });
  assert.equal(requestDates(new Date("2026-12-31T16:00:00.000Z")).date, "2027-01-01");
  assert.equal(requestDates(new Date("2024-02-28T03:00:00Z")).tomorrow, "2/29");
  assert.equal(requestDates(new Date("2026-02-28T03:00:00Z")).tomorrow, "3/1");
});

test("月/日字段只接受有效月日", () => {
  for (const valid of ["7/29", "2/29", "12/31"]) assert.equal(monthDaySchema.parse(valid), valid);
  for (const invalid of ["7/0", "2/30", "4/31", "13/1", "明天"]) {
    assert.equal(monthDaySchema.safeParse(invalid).success, false);
  }
});

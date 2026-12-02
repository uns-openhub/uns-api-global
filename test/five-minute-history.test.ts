import test from "node:test";
import assert from "node:assert/strict";
import { combinedFiveMinuteSql, fiveMinutePlan, sameFiveMinuteDefinition } from "../src/five-minute-history.js";

const input = { table:"readings", columns:new Set(["topic","fullTopic"]), clock:"time", unit:"uom",
  from:"2026-11-01T00:00:00Z", to:"2026-11-30T23:59:59.999Z", bucketMs:1800000, aggregate:"last" as const,
  pathPredicates:["fullTopic='example'"], envelope:true, outputColumn:null };

test("rolls up complete buckets while preserving the inclusive end at raw precision", () => {
  const plan = fiveMinutePlan(input)!;
  const sql = combinedFiveMinuteSql([plan], new Set(["readings"]));
  assert.match(sql,/23:55:00.000Z/);
  assert.match(sql,/<= '2026-11-30T23:59:59.999Z'/);
  assert.equal(sql.split("fullTopic='example'").length,3);
  assert.match(plan.definition,/time,topic,fullTopic,min/);
  assert.ok(sameFiveMinuteDefinition(plan.definition.toUpperCase(),plan.definition));
  assert.ok(!sameFiveMinuteDefinition(plan.definition.replace("min(","max("),plan.definition));
});
test("unaligned windows, non-multiple buckets and interval clocks use base history", () => {
  for (const change of [{ from:"2026-11-01T00:01:00Z" },{ to:"2026-12-01T00:01:00Z" },
    {bucketMs:420000},{clock:"intervalStart"}]) assert.equal(fiveMinutePlan({...input,...change}),null);
});

test("mixed sources keep both event-time ranges and stable source ordering for Last", () => {
  const first = fiveMinutePlan(input)!;
  const second = fiveMinutePlan({...input,table:"later"})!;
  const sql = combinedFiveMinuteSql([first,second],new Set(["readings"]));
  assert.ok(sql.includes('from "readings_5m"') && sql.includes('from "later"'));
  assert.ok(!sql.includes('from "later_5m"'));
  assert.match(sql,/order by observed,source_name/);
  assert.ok(second.baseRows.includes(input.from) && second.baseRows.includes(input.to));
});

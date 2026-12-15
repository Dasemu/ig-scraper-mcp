import { test } from "node:test";
import assert from "node:assert/strict";
import { QueueFullError, SerialQueue } from "./queue.js";

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

test("runs jobs one at a time, in order", async () => {
  const queue = new SerialQueue(10, 1000);
  const log: string[] = [];
  const job = (name: string, ms: number) => async () => {
    log.push(`start ${name}`);
    await sleep(ms);
    log.push(`end ${name}`);
    return name;
  };
  const results = await Promise.all([queue.push("a", job("a", 30)), queue.push("b", job("b", 5))]);
  assert.deepEqual(results, ["a", "b"]);
  assert.deepEqual(log, ["start a", "end a", "start b", "end b"]);
});

test("refuses jobs beyond the bound", async () => {
  const queue = new SerialQueue(1, 1000);
  const first = queue.push("a", () => sleep(20));
  await assert.rejects(queue.push("b", async () => undefined), QueueFullError);
  await first;
  assert.equal(queue.size, 0);
});

test("times out, calls onTimeout and waits for the stuck job before the next", async () => {
  let release!: () => void;
  const stuck = new Promise<void>((r) => (release = r));
  let timedOut = false;
  const queue = new SerialQueue(5, 20, async () => {
    timedOut = true;
    release();
  });
  const log: string[] = [];
  const a = queue.push("a", async () => {
    await stuck;
    log.push("a settled");
  });
  const b = queue.push("b", async () => log.push("b ran"));
  await assert.rejects(a, /timed out/);
  await b;
  assert.ok(timedOut);
  assert.deepEqual(log, ["a settled", "b ran"]);
});

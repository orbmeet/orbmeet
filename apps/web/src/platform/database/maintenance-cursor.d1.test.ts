import { beforeEach, describe, expect, it } from "vitest";
import { createTestDb, type TestDb } from "@/test/db";
import { readRotatingBatch } from "./maintenance-cursor";

let db: TestDb;
beforeEach(async () => {
  db = await createTestDb();
});

const rows = ["a", "b", "c", "d", "e"].map((id) => ({ id }));
const fetch = async (afterId: string | null, limit: number) =>
  rows.filter((row) => afterId === null || row.id > afterId).slice(0, limit);

describe("readRotatingBatch", () => {
  it("reaches every row in turn, though the first ones never leave the set", async () => {
    const runs = [];
    for (let run = 0; run < 3; run += 1) {
      runs.push((await readRotatingBatch(db, "job", 2, fetch)).map((row) => row.id));
    }
    expect(runs).toEqual([["a", "b"], ["c", "d"], ["e", "a"]]);
  });

  it("takes the whole set each run when it fits in one batch", async () => {
    expect((await readRotatingBatch(db, "small", 10, fetch)).map((row) => row.id)).toEqual(["a", "b", "c", "d", "e"]);
    expect((await readRotatingBatch(db, "small", 10, fetch)).map((row) => row.id)).toEqual(["a", "b", "c", "d", "e"]);
  });
});

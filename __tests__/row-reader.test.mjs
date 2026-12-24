import { describe, it, expect } from "vitest";
import { makeRowReader } from "../src/logic.js";

const tooLarge = () => Object.assign(new Error("Query returned too many rows (max 5000)"), { status: 413 });
const table = Array.from({ length: 2_350 }, (_, i) => ({ id: `r${String(i).padStart(5, "0")}` }));
/** A hub holding `table` that refuses a page over `most` rows. */
const pages = (most, log = []) => async (after, limit) => {
  log.push([after, limit]);
  const got = table.filter((r) => r.id > after).slice(0, limit);
  if (got.length > most) throw tooLarge();
  return got;
};

describe("makeRowReader", () => {
  it("asks once while everything fits", async () => {
    const read = makeRowReader(async () => table, () => { throw new Error("no page is asked for"); });
    expect(await read()).toBe(table);
  });

  it("reads every row once, in pages, when it does not, and does not ask for the whole again", async () => {
    let wholes = 0;
    const read = makeRowReader(async () => { wholes++; throw tooLarge(); }, pages(1_000));
    expect(await read()).toEqual(table);
    expect(await read()).toEqual(table);
    expect(wholes).toBe(1);
  });

  it("halves a page that is too large itself, and keeps that size", async () => {
    const log = [];
    const read = makeRowReader(async () => { throw tooLarge(); }, pages(300, log));
    expect(await read()).toEqual(table);
    expect(log[0][0]).toBe(""); // before any id, whatever letter or digit it starts with
    expect(log.slice(0, 3).map(([, limit]) => limit)).toEqual([1000, 500, 250]);
    expect(log.slice(2).every(([, limit]) => limit === 250)).toBe(true);
  });

  it("gives up on a single row that is refused, and on any other failure", async () => {
    await expect(makeRowReader(async () => { throw tooLarge(); }, pages(0))()).rejects.toMatchObject({ status: 413 });
    const down = Object.assign(new Error("down"), { status: 503 });
    let asked = 0;
    await expect(makeRowReader(async () => { throw down; }, async () => { asked++; return []; })()).rejects.toBe(down);
    expect(asked).toBe(0);
  });

  it("fails as a whole when a later page fails, rather than answer with the rows so far", async () => {
    const down = Object.assign(new Error("down"), { status: 503 });
    const whole = async () => { throw tooLarge(); };
    let asked = 0;
    const read = makeRowReader(whole, async (after, limit) => { asked++; if (after) throw down; return table.slice(0, limit); });
    await expect(read()).rejects.toBe(down);
    expect(asked).toBe(2); // a smaller page would not help
    await expect(makeRowReader(whole, () => Promise.reject(undefined))()).rejects.toBe(undefined);
  });
});

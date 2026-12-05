// Run: QR_SECRET_KEY=x node --test test/autoAssignVolunteers.test.js
process.env.QR_SECRET_KEY = process.env.QR_SECRET_KEY || "throwaway-test-secret-key";
const test = require("node:test");
const assert = require("node:assert");
const mongoose = require("mongoose");
const User = require("../src/models/User");
const EntryPoint = require("../src/models/EntryPoint");
const { autoAssignVolunteers, pickEntryPoints } = require("../src/utils/autoAssignVolunteers");

const id = () => new mongoose.Types.ObjectId();
const newEps = [
  { _id: id(), type: "venue_entry" },
  { _id: id(), type: "jhulan" },
  { _id: id(), type: "prasadam" },
  { _id: id(), type: "prasadam_coupon" },
  { _id: id(), type: "bahumana" },
];
const quiet = { warn() {}, error() {} };

test("picks only the new counters of the kinds the volunteer works at", () => {
  assert.deepStrictEqual(pickEntryPoints(["prasadam"], newEps), [newEps[2]._id]);
  assert.deepStrictEqual(pickEntryPoints(["prasadam_coupon"], newEps), [newEps[3]._id]);
  assert.deepStrictEqual(pickEntryPoints(["venue_entry", "bahumana"], newEps), [newEps[0]._id, newEps[4]._id]);
  assert.deepStrictEqual(pickEntryPoints([], newEps), []);
});

test("legacy 'darshan' counts as the same kind as 'jhulan'", () => {
  assert.deepStrictEqual(pickEntryPoints(["darshan"], newEps), [newEps[1]._id]);
});

test("assigns flagged volunteers to the event and their kind of counter; others untouched", async () => {
  const event = { _id: id(), eventCode: "NEW1" };
  const coupon = { _id: id(), name: "Coupon vol", assignedEntryPoints: [id()] };
  const noKind = { _id: id(), name: "Empty vol", assignedEntryPoints: [] };
  const updates = [];
  User.find = () => ({ select: async () => [coupon, noKind] });
  EntryPoint.find = (f) => ({ select: async () => (f._id.$in.length ? [{ type: "prasadam_coupon" }] : []) });
  User.updateOne = async (filter, update) => { updates.push([String(filter._id), update]); };

  const n = await autoAssignVolunteers(event, newEps, quiet);
  assert.strictEqual(n, 1);
  assert.strictEqual(updates.length, 1);
  assert.strictEqual(updates[0][0], String(coupon._id));
  assert.strictEqual(String(updates[0][1].$addToSet.assignedEvents), String(event._id));
  assert.deepStrictEqual(updates[0][1].$addToSet.assignedEntryPoints.$each, [newEps[3]._id]);
});

test("a failure never throws (event creation must not fail)", async () => {
  User.find = () => { throw new Error("db down"); };
  assert.strictEqual(await autoAssignVolunteers({ _id: id(), eventCode: "X" }, newEps, quiet), 0);
});

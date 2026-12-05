// ─── Auto-assign standing volunteers to a new event ──────────────────────────
// Scanner volunteers are tied to an event AND to its counters (entry points),
// and every event has its own counters. Without this, each new event (Day 2,
// Day 3, ...) needed every volunteer updated by hand.
//
// A volunteer flagged `autoAssignNewEvents` is added to every event created
// from then on, at the same KIND of counter they already work at (their
// counter types are read from the counters they are assigned to now). So the
// "Donor Prasadam Scanner" is put on the new event's Donor Prasadam counter,
// the gate volunteer on its gate, and so on. A past event stays assigned -
// harmless, since scans are checked against the event's own dates.

const User = require("../models/User");
const EntryPoint = require("../models/EntryPoint");
const { isJhulan } = require("./entryPointTypes");

// Counter types compare as the same kind ("darshan" is the legacy "jhulan").
const kind = (type) => (isJhulan(type) ? "jhulan" : String(type || ""));

// The new event's counters of the kinds the volunteer already works at.
function pickEntryPoints(volunteerTypes, newEntryPoints) {
  const kinds = new Set((volunteerTypes || []).map(kind));
  return (newEntryPoints || []).filter((ep) => ep.isActive !== false && kinds.has(kind(ep.type))).map((ep) => ep._id);
}

// Never throws: a problem here must not fail creating the event.
// Returns how many volunteers were assigned.
async function autoAssignVolunteers(event, newEntryPoints, log = console) {
  try {
    const volunteers = await User.find({ role: "volunteer", isActive: { $ne: false }, autoAssignNewEvents: true })
      .select("_id name assignedEntryPoints");
    let assigned = 0;
    for (const v of volunteers) {
      const current = await EntryPoint.find({ _id: { $in: v.assignedEntryPoints || [] } }).select("type");
      const epIds = pickEntryPoints(current.map((ep) => ep.type), newEntryPoints);
      if (epIds.length === 0) {
        log.warn(`[autoAssign] ${v.name}: no counters of their kind on ${event.eventCode}, skipped`);
        continue;
      }
      await User.updateOne({ _id: v._id }, { $addToSet: { assignedEvents: event._id, assignedEntryPoints: { $each: epIds } } });
      assigned++;
    }
    return assigned;
  } catch (e) {
    log.error("[autoAssign] failed:", e.message);
    return 0;
  }
}

module.exports = { autoAssignVolunteers, pickEntryPoints };

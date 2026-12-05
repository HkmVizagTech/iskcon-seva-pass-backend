const Event = require("../models/Event");
const EntryPoint = require("../models/EntryPoint");
const QRPass = require("../models/QRPass");
const PaidTier = require("../models/PaidTier");
const HolderType = require("../models/HolderType");
const Holder = require("../models/Holder");
const ScanLog = require("../models/ScanLog");
const FailedImport = require("../models/FailedImport");
const User = require("../models/User");
const {
  isEventScoped,
  isEventAllowed,
  allowedEventIds,
} = require("../utils/issuePermissions");
const { JHULAN, isJhulan, PRASADAM_COUPON } = require("../utils/entryPointTypes");
const { escapeRegex } = require("../utils/regex");
const { HOLDER_READ_ROLES } = require("../utils/roles");
const vccService = require("../services/vccService");
const { autoAssignVolunteers } = require("../utils/autoAssignVolunteers");

// Fields a client may set when creating an event (createdBy and _id are server-controlled).
const CREATE_ALLOWED = [
  "name", "description", "dateStart", "dateEnd", "scanStart", "scanEnd",
  "thirdPartyEventId", "venue", "bannerImage", "donorThreshold", "settings",
  "devoteeAppCategories",
];

exports.createEvent = async (req, res) => {
  try {
    const eventData = {
      ...Object.fromEntries(
        CREATE_ALLOWED.filter((k) => req.body[k] !== undefined).map((k) => [k, req.body[k]]),
      ),
      // FIX: sanitise eventCode — strip spaces and special chars so QR IDs are always clean
      eventCode: String(req.body.eventCode || "").toUpperCase().replace(/[^A-Z0-9]/g, ""),
      createdBy: req.user._id || req.user.userId,
    };
    if (!eventData.eventCode) {
      return res.status(400).json({ error: "Event code is required and must contain letters or numbers" });
    }

    // FIX: validate dateEnd > dateStart
    if (eventData.dateStart && eventData.dateEnd) {
      if (new Date(eventData.dateEnd) <= new Date(eventData.dateStart)) {
        return res.status(400).json({ error: "End date must be after start date" });
      }
    }

    const event = await Event.create(eventData);

    // Community app integration: default thirdPartyEventId to our own
    // eventCode (e.g. "SKJ26V") unless the caller explicitly provided a
    // different value. Confirmed via live testing that their API expects
    // this short code, not our MongoDB _id.
    if (!event.thirdPartyEventId) {
      event.thirdPartyEventId = event.eventCode;
      await event.save();
    }

    const primaryVenue = event.venue?.[0];

    const defaultEntryPoints = [
      { name: "Venue Entry", stationLabel: "Main Gate", type: "venue_entry" },
      { name: "Jhulan", stationLabel: "Jhulan Queue", type: JHULAN },
      { name: "Special Prasadam", stationLabel: "Prasadam Counter", type: "prasadam" },
      { name: "Prasadam Coupon", stationLabel: "Prasadam Coupon Counter", type: PRASADAM_COUPON },
      { name: "Bahumana", stationLabel: "Bahumana Desk", type: "bahumana" },
    ];

    const entryPoints = await EntryPoint.insertMany(
      defaultEntryPoints.map((ep) => ({ ...ep, eventId: event._id })),
    );

    const allEpIds = entryPoints.map((ep) => ep._id);
    // isJhulan() matches both "jhulan" and the legacy "darshan", so these
    // selections behave identically on events created before the rename.
    const jhulanPrasadamIds = entryPoints
      .filter((ep) => isJhulan(ep.type) || ep.type === "prasadam")
      .map((ep) => ep._id);
    const venuePrasadamIds = entryPoints
      .filter((ep) => ["venue_entry", "prasadam"].includes(ep.type))
      .map((ep) => ep._id);
    // Patron: main entry + jhulan + prasadam (everything except bahumana).
    const patronEpIds = entryPoints
      .filter((ep) => ep.type === "venue_entry" || isJhulan(ep.type) || ep.type === "prasadam")
      .map((ep) => ep._id);
    // Prasadam Coupon: scoped ONLY to the Prasadam Coupon counter — this is
    // the dedicated pass type external systems (e.g. the Vaikuntham app's
    // "I will attend + opt Prasadam" flow, via POST /api/integration/
    // prasadam/qr) issue a coupon QR under. It is deliberately a separate
    // LANE from the general "Special Prasadam" counter (type "prasadam")
    // that Sponsor/Donor/Volunteer/Patron passes scan at: coupons print here
    // and nowhere else, so a coupon can never be double-served at the wrong
    // counter. Restricting it to this one gate is deliberate — it's a coupon
    // for the prasadam counter, not a general entry pass.
    const prasadamEpIds = entryPoints
      .filter((ep) => ep.type === PRASADAM_COUPON)
      .map((ep) => ep._id);

    // MERGED: single set of 8 default pass types (HolderType absorbed Category).
    // Invitee is included because the Seva Pass devotee app issues passes
    // under it by default.
    // Keep this list in sync with scripts/add-patron-holder-type.js and
    // scripts/add-prasadam-holder-type.js, which backfill the same defaults
    // onto events created before they existed.
    await HolderType.insertMany([
      { eventId: event._id, name: "Sponsor", catCode: "SP", entryPoints: allEpIds, color: "#F97316", icon: "💰", isDefault: true, isActive: true, categories: ["A", "B", "C"] },
      { eventId: event._id, name: "Donor", catCode: "DN", entryPoints: jhulanPrasadamIds, color: "#22C55E", icon: "🙏", isDefault: true, isActive: true, categories: ["A", "B", "C"] },
      { eventId: event._id, name: "Volunteer", catCode: "VL", entryPoints: venuePrasadamIds, color: "#8B5CF6", icon: "🤝", isDefault: true, isActive: true },
      { eventId: event._id, name: "General Public", catCode: "GN", entryPoints: entryPoints.filter((ep) => isJhulan(ep.type)).map((ep) => ep._id), color: "#3B82F6", icon: "👤", isDefault: true, isActive: true },
      { eventId: event._id, name: "VIP Guest", catCode: "VP", entryPoints: allEpIds, color: "#EAB308", icon: "⭐", isDefault: true, isActive: true },
      { eventId: event._id, name: "Invitee", catCode: "INV", entryPoints: allEpIds, color: "#EC4899", icon: "🎟️", isDefault: true, isActive: true },
      { eventId: event._id, name: "Patron", catCode: "PAT", entryPoints: patronEpIds, color: "#6366F1", icon: "👑", isDefault: true, isActive: true },
      { eventId: event._id, name: "Prasadam Coupon", catCode: "PR", entryPoints: prasadamEpIds, color: "#16A34A", icon: "🍛", isDefault: true, isActive: true },
    ]);

    // Standing scanner volunteers (autoAssignNewEvents) join this event now,
    // at the kind of counter they already work at.
    const autoAssigned = await autoAssignVolunteers(event, entryPoints);

    // VCC: create the same event there when the form asked for volunteers.
    // A VCC failure never fails the QR event — it is recorded on vccSync and
    // can be retried from the dashboard (POST /api/events/:id/vcc-sync).
    let vccSync = null;
    if (req.body.vcc?.enabled) {
      vccSync = await vccService.pushEvent(event, req.body.vcc);
      vccSync.enabled = true;
      await vccService.recordSync(Event, event._id, vccSync);
      event.vccSync = vccSync;
    }

    res.status(201).json({
      success: true,
      event,
      vccSync,
      autoAssignedVolunteers: autoAssigned,
      message: "Event created with default entry points and holder types",
    });
  } catch (error) {
    console.error("Create event error:", error);
    if (error.code === 11000) {
      return res.status(409).json({ error: "Event code already exists. Use a different code." });
    }
    res.status(500).json({ error: "Failed to create event" });
  }
};

exports.createPaidTier = async (req, res) => {
  try {
    const { id } = req.params;
    const { name, price, entryPoints, razorpayItemId, is80gEligible } = req.body;

    const event = await Event.findById(id);
    if (!event) return res.status(404).json({ error: "Event not found" });

    if (!Array.isArray(entryPoints) || entryPoints.length === 0) {
      return res.status(400).json({ error: "At least one entry point is required" });
    }

    const existingEntryPoints = await EntryPoint.countDocuments({
      _id: { $in: entryPoints },
      eventId: id,
    });
    if (existingEntryPoints !== entryPoints.length) {
      return res.status(400).json({ error: "One or more entry points are invalid for this event" });
    }

    const tier = await PaidTier.create({
      eventId: id,
      name,
      price,
      entryPoints,
      razorpayItemId,
      is80gEligible: Boolean(is80gEligible),
    });

    res.status(201).json({ success: true, tier });
  } catch (error) {
    console.error("Create paid tier error:", error);
    res.status(500).json({ error: "Failed to create paid tier" });
  }
};

exports.getEvents = async (req, res) => {
  try {
    const { status, search } = req.query;

    // FIX: "status" is a virtual — cannot filter by it in MongoDB.
    // Translate status string into a date range query.
    const query = {};
    const now = new Date();

    if (status === "upcoming") {
      query.dateStart = { $gt: now };
    } else if (status === "active") {
      query.dateStart = { $lte: now };
      query.dateEnd = { $gte: now };
    } else if (status === "completed") {
      query.dateEnd = { $lt: now };
    }

    if (search) {
      query.$or = [
        { name: new RegExp(escapeRegex(search), "i") },
        { eventCode: new RegExp(escapeRegex(search), "i") },
      ];
    }

    // Event-scoped accounts (a restricted issuer, typically) only ever see the
    // events they are assigned to. Applied to the QUERY so the event pickers,
    // the counts and everything downstream agree.
    if (isEventScoped(req.user)) {
      query._id = { $in: allowedEventIds(req.user) };
    }

    const events = await Event.find(query)
      .populate("createdBy", "name email")
      .sort({ dateStart: -1 });

    // FIX: single aggregation instead of 2N parallel countDocuments queries
    const eventIds = events.map((e) => e._id);
    const [totalAgg, scannedAgg] = await Promise.all([
      QRPass.aggregate([
        { $match: { eventId: { $in: eventIds } } },
        { $group: { _id: "$eventId", count: { $sum: 1 } } },
      ]),
      QRPass.aggregate([
        { $match: { eventId: { $in: eventIds }, "redemptionHistory.0": { $exists: true } } },
        { $group: { _id: "$eventId", count: { $sum: 1 } } },
      ]),
    ]);

    const totalMap = Object.fromEntries(totalAgg.map((r) => [r._id.toString(), r.count]));
    const scannedMap = Object.fromEntries(scannedAgg.map((r) => [r._id.toString(), r.count]));

    const eventsWithStats = events.map((event) => {
      const total = totalMap[event._id.toString()] || 0;
      const scanned = scannedMap[event._id.toString()] || 0;
      return {
        ...event.toObject(),
        stats: {
          totalPasses: total,
          scannedPasses: scanned,
          scanRate: total ? ((scanned / total) * 100).toFixed(1) : 0,
        },
      };
    });

    res.json({ events: eventsWithStats });
  } catch (error) {
    res.status(500).json({ error: "Failed to fetch events" });
  }
};

exports.getEventDetails = async (req, res) => {
  try {
    const event = await Event.findById(req.params.id).populate("createdBy", "name email");
    if (!event) return res.status(404).json({ error: "Event not found" });

    // An event-scoped account must not read an event it wasn't assigned, even
    // by typing the id straight into the URL.
    if (!isEventAllowed(req.user, event._id)) {
      return res.status(403).json({
        code: "EVENT_NOT_ALLOWED",
        error: "Your account is not assigned to this event.",
      });
    }

    const eventObj = event.toObject();
    if (!Array.isArray(eventObj.venue)) {
      eventObj.venue = eventObj.venue ? [eventObj.venue] : [];
    }

    const [entryPoints, holderTypes, recentScans] = await Promise.all([
      EntryPoint.find({ eventId: event._id }),
      HolderType.find({ eventId: event._id }).populate("entryPoints", "name stationLabel type"),
      QRPass.find({ eventId: event._id })
        .sort({ createdAt: -1 })
        .limit(10)
        .select("-payloadSigned") // the signed token is a working pass; the page only needs who/when
        .populate("holderId", "name phone"),
    ]);

    res.json({
      event, entryPoints, categories: holderTypes,
      // Holder names/phones: staff roles only.
      recentActivity: HOLDER_READ_ROLES.includes(req.user.role) ? recentScans : [],
    });
  } catch (error) {
    res.status(500).json({ error: "Failed to fetch event details" });
  }
};

exports.updateEvent = async (req, res) => {
  try {
    const body = req.body;

    // FIX: Use $set so only the provided fields are updated.
    // Previously spread the full body without $set, meaning any field absent
    // from the payload (e.g. settings, bannerImage) was overwritten with
    // undefined, clearing it in the database.
    const ALLOWED = [
      "name", "eventCode", "description",
      "dateStart", "dateEnd",
      "scanStart", "scanEnd",   // gate/scan window — independent of ceremony time
      "thirdPartyEventId",       // community app event_id mapping
      "venue", "bannerImage", "donorThreshold", "settings",
      "devoteeAppCategories",    // which categories the Seva Pass devotee app may show
    ];

    const $set = { updatedAt: new Date() };
    const $unset = {};
    for (const key of ALLOWED) {
      if (body[key] === null) {
        $unset[key] = 1;  // null = clear the field
      } else if (body[key] !== undefined) {
        $set[key] = body[key];
      }
    }
    // FIX: sanitise eventCode if being updated
    if ($set.eventCode) {
      $set.eventCode = $set.eventCode.toUpperCase().replace(/[^A-Z0-9]/g, "");
    }

    // FIX: validate date order on update
    const startDate = $set.dateStart ? new Date($set.dateStart) : null;
    const endDate = $set.dateEnd ? new Date($set.dateEnd) : null;
    if (startDate && endDate && endDate <= startDate) {
      return res.status(400).json({ error: "End date must be after start date" });
    }

    const update = { $set };
    if (Object.keys($unset).length > 0) update.$unset = $unset;

    const previous = $set.eventCode
      ? await Event.findById(req.params.id).select("eventCode").lean()
      : null;

    const event = await Event.findByIdAndUpdate(
      req.params.id,
      update,
      { returnDocument: "after", runValidators: true },
    );

    if (!event) return res.status(404).json({ error: "Event not found" });

    // VCC: keep the linked VCC event's name/dates/venue in step. VCC is keyed
    // by eventCode, so a code change is not pushed (it would create a second
    // event there) — it is flagged instead.
    let vccSync = null;
    if (event.vccSync?.enabled) {
      if ($set.eventCode && previous && previous.eventCode !== event.eventCode) {
        vccSync = {
          status: "failed",
          error: `Event code changed from ${previous.eventCode} to ${event.eventCode}. Change it in VCC too, then click "Sync to VCC".`,
          lastAttemptAt: new Date(),
        };
      } else {
        vccSync = await vccService.pushEvent(event);
      }
      await vccService.recordSync(Event, event._id, vccSync);
      Object.assign(event.vccSync, vccSync);
    }

    // NOTE: No need to re-sign QR passes when dates change.
    // validateQR now reads event.dateStart/dateEnd from the live DB record,
    // so all existing QR passes immediately respect the new dates.
    res.json({ success: true, event, vccSync });
  } catch (error) {
    console.error("Update event error:", error);
    res.status(500).json({ error: "Failed to update event" });
  }
};

exports.deleteEvent = async (req, res) => {
  try {
    const eventId = req.params.id;

    const event = await Event.findByIdAndDelete(eventId);
    if (!event) return res.status(404).json({ error: "Event not found" });

    // FIX: revoke all active QR passes so holders get a clear "revoked" message at scan time
    await QRPass.updateMany({ eventId, status: "active" }, { $set: { status: "revoked" } });

    const [entryPoints, holders] = await Promise.all([
      EntryPoint.find({ eventId }),
      Holder.find({ eventId }),
    ]);

    const holderIds = holders.map((h) => h._id);
    const epIds = entryPoints.map((ep) => ep._id);

    await Promise.all([
      EntryPoint.deleteMany({ eventId }),
      HolderType.deleteMany({ eventId }),
      Holder.deleteMany({ eventId }),
      QRPass.deleteMany({ eventId }),
      ScanLog.deleteMany({ epId: { $in: epIds } }),
      ScanLog.deleteMany({ holderId: { $in: holderIds } }),
      FailedImport.deleteMany({ eventId }),
      // FIX: clean volunteer assignments — remove this event's entry points and event ID
      // from every volunteer. Without this, deleted-event stations become orphans that
      // accumulate in volunteer records and show up as phantom stations in the scanner.
      User.updateMany(
        { assignedEntryPoints: { $in: epIds } },
        { $pull: { assignedEntryPoints: { $in: epIds }, assignedEvents: event._id } }
      ),
    ]);

    res.json({
      success: true,
      message: "Event and all related data deleted",
      holdersDeleted: holderIds.length,
      entryPointsDeleted: epIds.length,
    });
  } catch (error) {
    res.status(500).json({ error: "Failed to delete event" });
  }
};

exports.activateEvent = async (req, res) => {
  try {
    // Status is a virtual — we nudge dates to force "active" state
    // by ensuring dateStart <= now <= dateEnd without overriding business data.
    // The more correct approach is simply returning the event as-is after a
    // no-op update; actual activation is controlled by dateStart/dateEnd.
    const event = await Event.findById(req.params.id);
    if (!event) return res.status(404).json({ error: "Event not found" });
    res.json({ success: true, event });
  } catch (error) {
    res.status(500).json({ error: "Failed to activate event" });
  }
};

exports.deactivateEvent = async (req, res) => {
  try {
    const event = await Event.findById(req.params.id);
    if (!event) return res.status(404).json({ error: "Event not found" });
    res.json({ success: true, event });
  } catch (error) {
    res.status(500).json({ error: "Failed to deactivate event" });
  }
};

// ─── VCC (Volunteer Care Cell) ─────────────────────────────────────────────

// GET /api/events/vcc/coordinators — VCC users who can own an event.
exports.getVccCoordinators = async (req, res) => {
  if (!vccService.isEnabled()) {
    return res.json({ enabled: false, coordinators: [] });
  }
  try {
    const coordinators = await vccService.listCoordinators();
    res.json({ enabled: true, coordinators });
  } catch (error) {
    res.status(502).json({ enabled: true, error: `Could not reach VCC: ${error.message}` });
  }
};

// GET /api/events/:id/vcc — link state plus whether VCC has the event.
exports.getVccStatus = async (req, res) => {
  try {
    const event = await Event.findById(req.params.id).select("eventCode vccSync").lean();
    if (!event) return res.status(404).json({ error: "Event not found" });
    let remote = null;
    let remoteError = null;
    if (vccService.isEnabled()) {
      try {
        remote = await vccService.getEvent(event.eventCode);
      } catch (e) {
        remoteError = e.message;
      }
    }
    res.json({
      enabled: vccService.isEnabled(),
      vccUrl: vccService.baseUrl(),
      vccSync: event.vccSync || { enabled: false },
      existsInVcc: remote ? remote.exists : null,
      vccEvent: remote?.event || null,
      remoteError,
    });
  } catch (error) {
    res.status(500).json({ error: "Failed to load VCC status" });
  }
};

// POST /api/events/:id/vcc-sync — link an existing event to VCC, or retry.
// Body (optional, needed the first time VCC creates the event):
//   { coordinatorId, registrationStart, registrationEnd, photoRequired, status }
// Body { enabled: false } unlinks (stops future syncs; VCC keeps its copy).
exports.syncEventToVcc = async (req, res) => {
  try {
    const event = await Event.findById(req.params.id);
    if (!event) return res.status(404).json({ error: "Event not found" });

    if (req.body?.enabled === false) {
      await Event.updateOne({ _id: event._id }, { $set: { "vccSync.enabled": false } });
      return res.json({ success: true, vccSync: { ...(event.vccSync?.toObject?.() || {}), enabled: false } });
    }

    const result = await vccService.pushEvent(event, req.body || {});
    result.enabled = true;
    await vccService.recordSync(Event, event._id, result);
    const ok = result.status === "synced";
    res.status(ok ? 200 : 502).json({ success: ok, vccSync: result, error: ok ? undefined : result.error });
  } catch (error) {
    console.error("VCC sync error:", error);
    res.status(500).json({ error: "Failed to sync event to VCC" });
  }
};

// GET /api/events/:id/vcc/stats — volunteer numbers from VCC for this event.
exports.getVccStats = async (req, res) => {
  try {
    const event = await Event.findById(req.params.id).select("eventCode vccSync").lean();
    if (!event) return res.status(404).json({ error: "Event not found" });
    if (!vccService.isEnabled()) return res.json({ enabled: false });
    if (!event.vccSync?.enabled) return res.json({ enabled: true, linked: false });
    try {
      const stats = await vccService.getStats(event.eventCode);
      res.json({ enabled: true, linked: true, ...stats });
    } catch (e) {
      res.status(502).json({ enabled: true, linked: true, error: `Could not reach VCC: ${e.message}` });
    }
  } catch (error) {
    res.status(500).json({ error: "Failed to load volunteer stats" });
  }
};

// FIX: All requires moved to TOP
const { resolvePreacherFromString } = require("./preacherController");
const SevaSlot = require("../models/SevaSlot");
const thirdPartyService = require("../services/thirdPartyService");
// ─── Helper: normalise phone to 91XXXXXXXXXX format ──────────────────────────
function normalisePhone(phone) {
  if (!phone) return undefined;
  const digits = String(phone).replace(/[\+\s\-\(\)]/g, "");
  if (digits.length === 10) return "91" + digits;
  if (digits.length === 12 && digits.startsWith("91")) return digits;
  if (digits.length === 11 && digits.startsWith("0")) return "91" + digits.slice(1);
  return digits;
}

// ─── Helper: parse a per-row "Date" cell from a bulk sheet ───────────────────
// xlsx's sheet_to_json (used without {raw:false}) can hand back a date cell
// as any of: a JS Date object, an Excel serial number, or a plain string
// (e.g. "2026-09-04" or "04-09-2026") depending on how the cell was
// formatted/typed. Returns a JS Date at local midnight, or null if the
// cell was blank/unparseable (falls back to event.dateStart upstream).
function parseSheetDate(raw) {
  if (raw === undefined || raw === null || raw === "") return null;

  // Already a real Date (xlsx does this for cells formatted as dates)
  if (raw instanceof Date && !isNaN(raw.getTime())) return raw;

  // Excel serial date number (days since 1899-12-30)
  if (typeof raw === "number" && isFinite(raw)) {
    const utcDays = raw - 25569; // 25569 = days between 1899-12-30 and 1970-01-01
    const utcMs = utcDays * 86400 * 1000;
    const d = new Date(utcMs);
    if (!isNaN(d.getTime())) return d;
  }

  const str = String(raw).trim();
  if (!str) return null;

  // DD-MM-YYYY or DD/MM/YYYY (common manual-entry format)
  const dmy = str.match(/^(\d{1,2})[-\/](\d{1,2})[-\/](\d{4})$/);
  if (dmy) {
    const [, d, m, y] = dmy;
    const parsed = new Date(Number(y), Number(m) - 1, Number(d));
    if (!isNaN(parsed.getTime())) return parsed;
  }

  // Fall back to native parsing (handles "2026-09-04", "Sep 4 2026", ISO, etc.)
  const native = new Date(str);
  if (!isNaN(native.getTime())) return native;

  return null;
}
// FIX: All requires moved to TOP
// FIX: All requires moved to TOP of file — previously they were at the bottom,
// causing ReferenceError when any exported function was called before the
// module fully evaluated.
const Event = require("../models/Event");
const HolderType = require("../models/HolderType");
const Holder = require("../models/Holder");
const QRPass = require("../models/QRPass");
const EntryPoint = require("../models/EntryPoint");
const ScanLog = require("../models/ScanLog");
const User = require("../models/User");
require("../models/ClientApp"); // registers the model for issuedByClient populate
const qrService = require("../services/qrService");
const whatsappService = require("../services/whatsappService");
const { deriveHolderTypeLabel } = require("../utils/holderTypeLabel");
const { escapeRegex } = require("../utils/regex");
const { isObjectId } = require("../utils/objectId");
const { sanitizeHtml } = require("../utils/html");
const { isCollected, sortNewestFirst, primaryPass, groupByHolder } = require("../utils/holderPasses");
const {
  checkIssuePermission,
  isLimitedToOwnHolders,
  isEventAllowed,
  canIssueAdditionalPass,
} = require("../utils/issuePermissions");

// Holders whose passes are ALL revoked. A holder with a revoked pass and a live
// one (a replacement, or other sessions) is still editable.
async function fullyRevokedHolders(holderIds) {
  const [revoked, live] = await Promise.all([
    QRPass.distinct("holderId", { holderId: { $in: holderIds }, status: "revoked" }),
    QRPass.distinct("holderId", { holderId: { $in: holderIds }, status: { $ne: "revoked" } }),
  ]);
  const liveSet = new Set(live.map(String));
  return new Set(revoked.map(String).filter((id) => !liveSet.has(id)));
}

// The community app's "store-qr-code" endpoint is their VOLUNTEER
// registration API. It was ALSO being called for every Sponsor/Donor/Invitee
// pass (on top of the correct seva-sponsor push) as a workaround for
// multi-QR holders, on the theory that seva-sponsor dedupes on devotee+donor
// and silently drops a second QR for the same phone. In production this
// call fails 100% of the time for these categories — "This user is not
// registered for any volunteer" — because sponsors/donors/invitees are
// never registered as volunteers on their side. It never once succeeded,
// it doubles our request volume against their rate-limited API (directly
// contributing to the 429 "Too Many Attempts" storm during bulk import),
// and it clutters every sponsor's communityAppSync record with a permanent
// failure. Disabled by default; flip THIRD_PARTY_SKIP_SPONSOR_STORE_QR=false
// if their team ever pre-registers sponsors as volunteers on their end.
const SKIP_SPONSOR_STORE_QR = process.env.THIRD_PARTY_SKIP_SPONSOR_STORE_QR !== "false";

// Refuses a read for an event this account is not assigned to. Returns true
// when it has already answered the request.
function blockedByEventScope(req, res, eventId) {
  if (isEventAllowed(req.user, eventId)) return false;
  res.status(403).json({
    code: "EVENT_NOT_ALLOWED",
    error: "Your account is not assigned to this event.",
  });
  return true;
}

// Same guard for a SINGLE holder reached directly by id, covering both limits:
// the event it belongs to, and "own passes only".
//
// Without this, an account restricted to its own passes at one event could
// still read any devotee's name, phone and email by holder id or QR id — the
// list was scoped but these detail endpoints were not.
function blockedByHolderScope(req, res, holder) {
  const eventId = holder?.eventId?._id || holder?.eventId;
  if (!isEventAllowed(req.user, eventId)) {
    res.status(403).json({
      code: "EVENT_NOT_ALLOWED",
      error: "Your account is not assigned to this event.",
    });
    return true;
  }
  if (isLimitedToOwnHolders(req.user)) {
    const issuedBy = String(holder?.issuedBy?._id || holder?.issuedBy || "");
    const me = String(req.user._id || req.user.userId || "");
    if (issuedBy !== me) {
      res.status(403).json({
        code: "NOT_YOUR_HOLDER",
        error: "Your account can only view passes it issued.",
      });
      return true;
    }
  }
  return false;
}

// ─── Helper: look up a preacher's phone for the community app's
// devotee_mobile_number field (identifies which preacher's devotee this
// sponsor/donor was registered under). Returns undefined if not resolvable
// so the push falls back to the sponsor's own number.
async function resolvePreacherPhone(preacherId) {
  // No preacher chosen: the app still needs a devotee to file the pass under, so the standing fallback
  // devotee is used (the pass must always reach the app, whoever issued it).
  if (!preacherId) return thirdPartyService.fallbackDevoteePhone();
  try {
    const preacherUser = await User.findById(preacherId).select("phone").lean();
    return preacherUser?.phone || undefined;
  } catch (_) {
    return undefined;
  }
}
const fs = require("fs");
const path = require("path");

// Roles that may see a pass's signed payload (a working credential).
const STAFF_QR_ROLES = ["super_admin", "event_admin", "campaign_manager", "issuer", "announcer"];

/**
 * Get QR pass details
 */
exports.getQRDetails = async (req, res) => {
  try {
    if (!STAFF_QR_ROLES.includes(String(req.user?.role || ""))) {
      return res.status(403).json({
        error: `Role ${req.user?.role} is not authorized to access this route`,
      });
    }
    const qrPass = await QRPass.findOne({ qrId: String(req.params.qrId).toUpperCase() })
      .populate("holderId", "name phone email")
      .populate("eventId", "name eventCode")
      .populate("entryPoints", "name stationLabel type");

    if (!qrPass) {
      return res.status(404).json({ error: "QR pass not found" });
    }

    // The QR carries the holder's name/phone/email — same scope rules as
    // reading the holder directly.
    const scopeHolder = await Holder.findById(qrPass.holderId?._id || qrPass.holderId)
      .select("eventId issuedBy").lean();
    if (scopeHolder && blockedByHolderScope(req, res, scopeHolder)) return;

    res.json({
      qrPass: { ...qrPass.toObject(), imageUrl: qrService.signedImageUrl(qrPass.qrId) },
    });
  } catch (error) {
    console.error("Get QR details error:", error);
    res.status(500).json({ error: "Failed to fetch QR details" });
  }
};

/**
 * Revoke a QR pass
 */
// Tell the app a pass was revoked so it disappears from the person's screen. Runs after the response,
// one at a time (the app's push is rate limited); a failure never undoes the revoke.
async function removeFromApp(passes) {
  for (const qrPass of passes) {
    try {
      const [holder, event] = await Promise.all([
        Holder.findById(qrPass.holderId).lean(),
        Event.findById(qrPass.eventId).lean(),
      ]);
      if (holder && event) await thirdPartyService.pushRevoke({ holder, event, qrPass });
    } catch (e) {
      console.error("[ThirdParty] revoke push failed:", e.message);
    }
  }
}

exports.revokeQR = async (req, res) => {
  try {
    const qrPass = await QRPass.findOneAndUpdate(
      { qrId: req.params.qrId },
      { status: "revoked" },
      { returnDocument: "after" },
    );

    if (!qrPass) {
      return res.status(404).json({ error: "QR pass not found" });
    }
    removeFromApp([qrPass]);

    res.json({
      success: true,
      message: "QR pass revoked successfully",
      qrPass: {
        qrId: qrPass.qrId,
        status: qrPass.status,
      },
    });
  } catch (error) {
    console.error("Revoke QR error:", error);
    res.status(500).json({ error: "Failed to revoke QR" });
  }
};

// Revoke many passes at once: every ACTIVE pass of an event, narrowed by pass type (catId), A/B/C tier and/or
// a pasted list of phone numbers. At least the pass type or the phone list is required, so a slip can never
// revoke a whole event. apply=false only counts (the preview); apply=true revokes and removes them from the app.
exports.bulkRevoke = async (req, res) => {
  try {
    const { eventId, catId, subCategory, phones, apply } = req.body || {};
    if (!eventId) return res.status(400).json({ error: "Select an event" });
    const phoneList = Array.isArray(phones)
      ? [...new Set(phones.map((p) => String(normalisePhone(p) || "")).filter((p) => /^\d{12}$/.test(p)))]
      : [];
    if (!catId && phoneList.length === 0) {
      return res.status(400).json({ error: "Choose a pass type or paste phone numbers, so not everything is revoked by mistake" });
    }
    const q = { eventId };
    if (catId) q.catId = catId;
    if (subCategory) q.subCategory = String(subCategory).toUpperCase();
    if (phoneList.length) q.phone = { $in: phoneList };

    const holders = await Holder.find(q).select("_id name phone").lean();
    const passes = await QRPass.find({ holderId: { $in: holders.map((h) => h._id) }, status: "active" });
    const byHolder = new Map(holders.map((h) => [String(h._id), h]));
    const unmatched = phoneList.filter((p) => !holders.some((h) => h.phone === p));
    const sample = passes.slice(0, 8).map((p) => {
      const h = byHolder.get(String(p.holderId));
      return { qrId: p.qrId, name: h?.name, phone: h?.phone };
    });

    if (!apply) {
      return res.json({ success: true, applied: false, holders: holders.length, willRevoke: passes.length, notFound: unmatched.length, sample });
    }

    const ids = passes.map((p) => p._id);
    const r = await QRPass.updateMany({ _id: { $in: ids }, status: "active" }, { $set: { status: "revoked" } });
    removeFromApp(passes);
    res.json({ success: true, applied: true, holders: holders.length, revoked: r.modifiedCount, notFound: unmatched.length });
  } catch (error) {
    console.error("Bulk revoke error:", error);
    res.status(500).json({ error: "Bulk revoke failed" });
  }
};

// How many passes of each type (Sponsor, Invitee, Prasadam Coupon...) an event has: active, revoked and scanned.
exports.passSummary = async (req, res) => {
  try {
    const { eventId } = req.params;
    const mongoose = require("mongoose");
    const eid = new mongoose.Types.ObjectId(eventId);
    const types = await HolderType.find({ eventId: eid }).select("name catCode color icon").lean();
    const rows = await QRPass.aggregate([
      { $match: { eventId: eid } },
      { $group: { _id: { cat: "$catId", status: "$status" }, n: { $sum: 1 } } },
    ]);
    const byCat = new Map();
    for (const r of rows) {
      const k = String(r._id.cat);
      const o = byCat.get(k) || { active: 0, revoked: 0, other: 0 };
      if (r._id.status === "active") o.active += r.n;
      else if (r._id.status === "revoked") o.revoked += r.n;
      else o.other += r.n;
      byCat.set(k, o);
    }
    const out = types.map((t) => {
      const o = byCat.get(String(t._id)) || { active: 0, revoked: 0, other: 0 };
      return { catId: t._id, name: t.name, catCode: t.catCode, color: t.color, icon: t.icon, ...o, total: o.active + o.revoked + o.other };
    }).filter((t) => t.total > 0);
    res.json({ success: true, types: out, totals: out.reduce((a, t) => ({ active: a.active + t.active, revoked: a.revoked + t.revoked }), { active: 0, revoked: 0 }) });
  } catch (error) {
    console.error("Pass summary error:", error);
    res.status(500).json({ error: "Failed to load pass summary" });
  }
};

exports.resendQR = async (req, res) => {
  try {
    const { deliveryMethod } = req.body;

    const qrPass = await QRPass.findOne({ qrId: req.params.qrId })
      .populate("holderId")
      .populate("eventId")
      .populate("entryPoints")
      .populate("catId");

    if (!qrPass) return res.status(404).json({ error: "QR pass not found" });
    if (!qrPass.holderId)
      return res.status(400).json({ error: "Holder not found" });

    // A restricted account must not be able to reach a delivery channel via
    // "resend" that it is barred from at issue time.
    const resendDenied = await checkIssuePermission(req.user, {
      catId: qrPass.catId,
      deliveryMethod: deliveryMethod || "none",
    });
    if (resendDenied) {
      return res.status(resendDenied.status).json(resendDenied.body);
    }

    const holder = qrPass.holderId;
    const evt = qrPass.eventId;
    const entryPoints = qrPass.entryPoints;

    // FIX: Use qrService.createPayload (compact keys q/e/h/n/p/f/u) so the
    // resent QR uses the same payload schema as the original and passes
    // validation at scan time. Previously used an incompatible plain object.
    const validFrom = qrPass.validFrom || evt.dateStart;
    const validUntil = qrPass.validUntil || evt.dateEnd;

    const compactPayload = qrService.createPayload(
      { ...holder.toObject(), qrId: qrPass.qrId },
      evt,
      null,
      entryPoints,
    );

    const { image: qrImage } = await qrService.generateQRCode(compactPayload);

    // FIX: this resend previously never told sendQRMessage whether the pass
    // was a Sponsor (isSponsor / sevaSlot / tier all missing below), so it
    // silently fell through to the generic template every time — a resent
    // Sponsor QR lost its seva slot + tier wording. Rebuilt the same way
    // createHolder/bulk import do it, from the now-populated catId + the
    // holder's own sevaSlotId/subCategory.
    let sevaSlotDetails = null;
    if (holder.sevaSlotId) {
      sevaSlotDetails = await SevaSlot.findById(holder.sevaSlotId)
        .select("code name time displayLabel").lean();
    }
    const isSponsorCategory = (qrPass.catId?.catCode || "").toUpperCase() === "SP";

    const passDetails = {
      entryPoints: entryPoints.map((ep) => ep.name || ep.stationLabel),
      qrId: qrPass.qrId,
      validFrom: qrPass.validFrom.toISOString(),
      validUntil: qrPass.validUntil.toISOString(),
      venue: evt.venue?.[0]?.name || "",
      sevaSlot: sevaSlotDetails,
      tier: holder.subCategory || "",
      isSponsor: isSponsorCategory,
    };

    if (deliveryMethod === "whatsapp" || deliveryMethod === "both") {
      const waResult = await whatsappService.sendQRMessage(
        holder.phone || holder.whatsappNumber,
        qrImage,
        holder.name,
        evt.name,
        passDetails,
      );
      if (waResult?.messageId) qrPass.deliveryMessageId = waResult.messageId;
    }

    qrPass.deliveryMethod = deliveryMethod;
    qrPass.deliveredAt = new Date();
    qrPass.deliveryStatus = "sent";
    qrPass.deliveryError = undefined;
    await qrPass.save();

    res.json({
      success: true,
      message: "QR resent successfully",
      deliveryMethod,
    });
  } catch (error) {
    console.error("Resend QR error:", error);
    res.status(500).json({ error: "Failed to resend QR: " + error.message });
  }
};

/**
 * Bulk "Resend All" for an event — re-sends WhatsApp only for ACTIVE passes
 * whose deliveryStatus is still "pending" or "failed", so anyone who already
 * has their pass (deliveryStatus "sent"/"delivered") is never messaged twice.
 * Restricted to passes originally meant for WhatsApp (deliveryMethod
 * whatsapp/both/mobile_whatsapp) — a print-only or screen-only holder was
 * never supposed to get a WhatsApp message in the first place.
 *
 * Responds immediately with the target count and runs the actual sends in
 * the background: an event can have hundreds of pending passes, each send
 * takes real time (image generation + a live WhatsApp API call), and this
 * mirrors the pacing already used during bulk import (500ms between sends)
 * to avoid hammering Gupshup/Flaxxa. Holding the HTTP request open for that
 * whole run would just risk a browser/Railway timeout with no way to tell
 * the admin what actually went out. Progress is visible the same way it
 * already is everywhere else: each pass's deliveryStatus flips to "sent" or
 * "failed" as it's processed, and the Holders list already renders that.
 */
exports.resendAllWhatsapp = async (req, res) => {
  try {
    const { eventId } = req.params;
    if (!isObjectId(eventId)) return res.status(400).json({ error: "Invalid event id" });
    if (blockedByEventScope(req, res, eventId)) return;

    const event = await Event.findById(eventId);
    if (!event) return res.status(404).json({ error: "Event not found" });

    const query = {
      eventId,
      status: "active",
      deliveryStatus: { $in: ["pending", "failed"] },
      deliveryMethod: { $in: ["whatsapp", "both", "mobile_whatsapp"] },
    };
    // Same "own holders only" limit already enforced on the holders list —
    // otherwise a restricted account could mass-resend passes it could
    // never have issued or viewed individually.
    if (isLimitedToOwnHolders(req.user)) {
      const ownHolderIds = await Holder.find({
        eventId,
        issuedBy: req.user._id,
      }).distinct("_id");
      query.holderId = { $in: ownHolderIds };
    }

    const targets = await QRPass.find(query)
      .populate("holderId")
      .populate("entryPoints")
      .populate("catId");

    const validTargets = targets.filter((p) => p.holderId);

    if (validTargets.length === 0) {
      return res.json({
        started: false,
        targetCount: 0,
        message: "Nothing to resend — every active WhatsApp pass for this event is already sent or delivered.",
      });
    }

    res.json({
      started: true,
      targetCount: validTargets.length,
      message: `Resending WhatsApp to ${validTargets.length} pass(es). This runs in the background — refresh in a bit to see updated statuses.`,
    });

    // ── Background send loop (response already sent above) ─────────────────
    (async () => {
      let sent = 0, failed = 0;
      for (const qrPass of validTargets) {
        try {
          const holder = qrPass.holderId;
          const entryPoints = qrPass.entryPoints || [];

          let sevaSlotDetails = null;
          if (holder.sevaSlotId) {
            sevaSlotDetails = await SevaSlot.findById(holder.sevaSlotId)
              .select("code name time displayLabel").lean();
          }
          const isSponsorCategory = (qrPass.catId?.catCode || "").toUpperCase() === "SP";

          const compactPayload = qrService.createPayload(
            { ...holder.toObject(), qrId: qrPass.qrId },
            event,
            null,
            entryPoints,
          );
          const { image: qrImage } = await qrService.generateQRCode(compactPayload);

          const passDetails = {
            entryPoints: entryPoints.map((ep) => ep.name || ep.stationLabel),
            qrId: qrPass.qrId,
            validFrom: qrPass.validFrom ? qrPass.validFrom.toISOString() : "",
            validUntil: qrPass.validUntil ? qrPass.validUntil.toISOString() : "",
            venue: event.venue?.[0]?.name || "",
            sevaSlot: sevaSlotDetails,
            tier: holder.subCategory || "",
            isSponsor: isSponsorCategory,
          };

          const waResult = await whatsappService.sendQRMessage(
            holder.phone || holder.whatsappNumber,
            qrImage,
            holder.name,
            event.name,
            passDetails,
          );

          if (waResult?.messageId) qrPass.deliveryMessageId = waResult.messageId;
          qrPass.deliveryStatus = "sent";
          qrPass.deliveredAt = new Date();
          qrPass.deliveryError = undefined;
          await qrPass.save();
          sent++;
          console.log(`[ResendAll] WhatsApp sent for ${holder.name} (${holder.phone}) — qrId ${qrPass.qrId}`);
        } catch (err) {
          failed++;
          try {
            qrPass.deliveryStatus = "failed";
            qrPass.deliveryError = err.message;
            await qrPass.save();
          } catch (_) {}
          console.error(`[ResendAll] WhatsApp failed for qrId ${qrPass.qrId}:`, err.message);
        }
        // Same pacing as bulk import — avoids hammering Gupshup/Flaxxa.
        await new Promise((r) => setTimeout(r, 500));
      }
      console.log(`[ResendAll] Done — event ${event.eventCode}: ${sent} sent, ${failed} failed, out of ${validTargets.length}.`);
    })();
  } catch (error) {
    console.error("Resend-all WhatsApp error:", error);
    res.status(500).json({ error: "Failed to start resend: " + error.message });
  }
};

/**
 * Get holders for a specific event
 */
exports.getHolders = async (req, res) => {
  try {
    const { eventId } = req.params;
    const { search, catId } = req.query;
    const page = Math.max(parseInt(req.query.page) || 1, 1);
    const limit = Math.min(Math.max(parseInt(req.query.limit) || 20, 1), 200);
    if (!isObjectId(eventId)) return res.status(400).json({ error: "Invalid event id" });
    if (blockedByEventScope(req, res, eventId)) return;

    const query = { eventId };

    if (catId) {
      if (!isObjectId(catId)) return res.status(400).json({ error: "Invalid catId" });
      query.catId = catId;
    }

    // Restricted accounts see only the passes they issued themselves.
    // Applied to the query (not the response) so the pagination total is
    // correct too, and so it cannot be bypassed by paging.
    if (isLimitedToOwnHolders(req.user)) {
      query.issuedBy = req.user._id || req.user.userId;
    }

    if (search) {
      const searchRe = new RegExp(escapeRegex(String(search).slice(0, 100)), "i");
      query.$or = [
        { name: searchRe },
        { phone: searchRe },
        { email: searchRe },
      ];
    }

    const holders = await Holder.find(query)
      .populate("catId", "name catCode color")
      .populate("issuedBy", "name")
      .populate("preacherId", "name")
      .sort({ issuedAt: -1 })
      .limit(limit)
      .skip((page - 1) * limit);

    const total = await Holder.countDocuments(query);

    const holderIds = holders.map((h) => h._id);
    // FIX: Single batch query instead of N+1 loop
    const qrPasses = await QRPass.find({ holderId: { $in: holderIds } });
    const byHolder = groupByHolder(qrPasses);

    // One row per holder. With several passes (one per session) the row shows
    // the pass usable now, else the newest, plus the count.
    const holdersWithPasses = holders.map((holder) => {
      const own = byHolder.get(holder._id.toString()) || [];
      const qrPass = primaryPass(own);
      return {
        ...holder.toObject(),
        passCount: own.length,
        qrPass: qrPass
          ? {
              qrId: qrPass.qrId,
              status: qrPass.status,
              redemptionCount: qrPass.redemptionHistory.length,
              collected: isCollected(qrPass),
              windowed: !!qrPass.windowed,
              validFrom: qrPass.validFrom,
              validUntil: qrPass.validUntil,
            }
          : null,
      };
    });

    res.json({
      holders: holdersWithPasses,
      pagination: {
        total,
        page,
        pages: Math.ceil(total / limit),
      },
    });
  } catch (error) {
    console.error("Get holders error:", error);
    res.status(500).json({ error: "Failed to fetch holders" });
  }
};

/**
 * Get single holder details
 */
exports.getHolderDetails = async (req, res) => {
  try {
    if (!isObjectId(req.params.holderId)) {
      return res.status(400).json({ error: "Invalid holder id" });
    }
    const holder = await Holder.findById(req.params.holderId)
      .populate("catId")
      .populate("issuedBy", "name email")
      .populate("eventId", "name eventCode dateStart dateEnd")
      .populate("preacherId", "name shortCode");

    if (!holder) {
      return res.status(404).json({ error: "Holder not found" });
    }

    if (blockedByHolderScope(req, res, holder)) return;

    const passes = sortNewestFirst(
      await QRPass.find({ holderId: holder._id })
        .populate("entryPoints")
        .populate("issuedByClient", "name slug"),
    );
    const qrPass = primaryPass(passes);

    // ── Scan history with real-venue attribution ──────────────────────────
    // Venue is determined by the scanning volunteer's account prefix
    // (GMB = Vaikuntham, GRP/GDCC = Gadiraju), NOT the `venue` field
    // which volunteers sometimes set incorrectly on the scanner.
    const scanLogs = await ScanLog.find({ holderId: holder._id })
      .populate("epId", "name stationLabel type")
      .populate("scannedBy", "name")
      .sort({ scannedAt: 1 })
      .lean();

    const resolveVenue = (scannerName) => {
      const n = (scannerName || "").toUpperCase();
      if (n.startsWith("GMB"))  return "Hare Krishna Vaikuntham";
      if (n.startsWith("GRP"))  return "Gadiraju Convention Centre";
      if (n.startsWith("GDCC")) return "Gadiraju Convention Centre";
      return null;
    };

    const IST_OFFSET_MS = 5.5 * 60 * 60 * 1000;
    const scansWithVenue = scanLogs.map((l) => {
      const scannerName = l.scannedBy?.name || "";
      const realVenue   = resolveVenue(scannerName) || l.venue || "Unknown";
      const scannedAtIST = new Date(new Date(l.scannedAt).getTime() + IST_OFFSET_MS);
      return {
        _id:           l._id,
        qrId:          l.qrId,
        scannedAt:     l.scannedAt,
        scannedAtIST:  scannedAtIST.toISOString(),
        result:        l.result,
        station:       l.epId?.name || l.epId?.stationLabel || l.stationLabel || "",
        stationType:   l.epId?.type || "",
        scannedBy:     scannerName,
        realVenue,
        recordedVenue: l.venue || "",
        venueMismatch: !!l.venue && !!resolveVenue(scannerName) && l.venue !== resolveVenue(scannerName),
      };
    });

    // Unique venues visited — granted scans only, real venue only
    const venuesVisited = [...new Set(
      scansWithVenue
        .filter((s) => s.result === "granted" && resolveVenue(s.scannedBy))
        .map((s) => s.realVenue)
    )];

    // The signed payload is a working credential — staff roles only.
    const isStaff = STAFF_QR_ROLES.includes(String(req.user?.role || ""));
    const passesOut = passes.map((p) => {
      const o = p.toObject();
      o.collected = isCollected(p);
      if (isStaff) o.imageUrl = qrService.signedImageUrl(p.qrId);
      else delete o.payloadSigned;
      return o;
    });
    const qrPassOut = qrPass ? passesOut[passes.indexOf(qrPass)] : null;

    // qrPass: the pass usable now (else the newest), as before; passes: all of
    // the holder's passes, newest session first.
    res.json({ holder, qrPass: qrPassOut, passes: passesOut, scans: scansWithVenue, venuesVisited });
  } catch (error) {
    console.error("Get holder details error:", error);
    res.status(500).json({ error: "Failed to fetch holder details" });
  }
};

/**
 * Update holder — FIX: whitelist fields to prevent mass-assignment
 */
exports.updateHolder = async (req, res) => {
  try {
    if (!isObjectId(req.params.holderId)) {
      return res.status(400).json({ error: "Invalid holder id" });
    }
    const ALLOWED_FIELDS = [
      "name",
      "phone",
      "email",
      "whatsappNumber",
      "address",
      "notes",
      "overrideReason",
      "preacher",
      "preacherId",  // allow updating preacher assignment
      "venueName",
      "lifetimeDonation",
      "donorEligibilityStatus",
      "idProof",
      "photo",
      "customFields",
    ];

    const update = {};
    for (const field of ALLOWED_FIELDS) {
      if (req.body[field] !== undefined) {
        update[field] = req.body[field];
      }
    }

    // Category tier (subCategory A/B/C) is handled separately because the
    // schema setter normalises blank → undefined, which Mongoose then OMITS
    // from the update — so clearing the tier needs an explicit $unset.
    if ("subCategory" in req.body || "tier" in req.body) {
      const raw = req.body.subCategory ?? req.body.tier;
      const s = String(raw ?? "").trim().toUpperCase();
      if (s && !["NONE", "N/A", "-"].includes(s)) {
        update.subCategory = s;
      } else {
        update.$unset = { ...(update.$unset || {}), subCategory: 1 };
      }
    }

    // A revoked pass's category must not be editable — it can never scan again.
    if (update.subCategory || update.$unset?.subCategory) {
      const existing = await Holder.findById(req.params.holderId).select("_id");
      if (!existing) return res.status(404).json({ error: "Holder not found" });
      if ((await fullyRevokedHolders([existing._id])).size > 0) {
        return res.status(400).json({
          error: "Cannot change the category of a revoked pass.",
        });
      }
    }

    try {
      const holder = await Holder.findByIdAndUpdate(
        req.params.holderId,
        update,
        { returnDocument: "after", runValidators: true },
      );
      if (!holder) return res.status(404).json({ error: "Holder not found" });
      res.json({ success: true, holder });
    } catch (err) {
      if (err && err.code === 11000) {
        return res.status(409).json({
          error:
            "Another pass for this phone + type already uses that category. Pick a different category.",
        });
      }
      throw err;
    }
  } catch (error) {
    console.error("Update holder error:", error);
    res.status(500).json({ error: "Failed to update holder" });
  }
};

/**
 * Bulk-update category tiers (subCategory A/B/C) for already-issued holders —
 * NO re-issue/resend needed. The scanner result reads subCategory LIVE from the
 * Holder document, so the new tier shows on the next scan.
 *
 * Two modes:
 *   • preview (apply falsy) — resolve every row and report; nothing is written.
 *   • apply   (apply truthy) — persist the resolved changes.
 *
 * Rows: { name?, phone?, subCategory, holderId? }
 *   • holderId  → the exact holder to change (used to resolve duplicates after
 *                 the admin picks one from the preview's candidate list).
 *   • phone     → resolved within the event. One match updates, zero is
 *                 "not_found", multiple matches are reported as "duplicate"
 *                 (never auto-changed) so the admin decides.
 *   • name (optional)  → verification hint; a single name-match among phone
 *                 duplicates resolves to that holder.
 *
 * subCategory is normalized (A/B/C); empty / NONE / N/A / "-" clears the tier.
 * A category change that collides with the phone+type+category uniqueness key
 * is reported as "conflict" and left untouched.
 */
/**
 * Shared resolver for bulk category-tier updates. See the JSON endpoint below
 * for the full behaviour contract. Revoked passes are never touched: any
 * holder whose passes are all revoked is excluded from phone/name resolution and
 * from the duplicate candidate lists, and a row whose ONLY match is revoked
 * is reported as "revoked".
 */
async function runCategoryUpdates(eventId, rows, apply) {
  const normTier = (v) => {
    const s = String(v ?? "").trim().toUpperCase();
    return !s || s === "NONE" || s === "N/A" || s === "-" ? undefined : s;
  };
  const nameLoose = (s) => String(s || "").trim().toLowerCase().replace(/\s+/g, " ");
  const namesMatch = (a, b) => {
    if (!b) return true;
    if (!a) return false;
    const x = nameLoose(a), y = nameLoose(b);
    return x === y || x.includes(y) || y.includes(x);
  };
  const pickHolder = (h) => ({
    _id: h._id,
    name: h.name,
    phone: h.phone,
    subCategory: h.subCategory || null,
  });

  const summary = {
    total: rows.length,
    willUpdate: 0,
    willClear: 0,
    noChange: 0,
    updated: 0,
    cleared: 0,
    noChangeApplied: 0,
    notFound: 0,
    noPhone: 0,
    nameMismatch: 0,
    duplicate: 0,
    revoked: 0,
    notInEvent: 0,
    conflict: 0,
    failed: 0,
  };
  const results = [];

  for (let i = 0; i < rows.length; i++) {
    const raw = rows[i] || {};
    const tier = normTier(
      raw.subCategory !== undefined ? raw.subCategory : raw.category,
    );
    const givenName = String(raw.name ?? "").trim();
    const givenPhone = String(raw.phone ?? "").trim();
    const result = {
      rowIndex: i,
      name: givenName,
      phone: givenPhone,
      requestedCategory: tier || null,
      status: "",
      message: "",
      holder: null,
      matches: null,
    };
    const emit = (status, message, extra = {}) => {
      result.status = status;
      result.message = message;
      Object.assign(result, extra);
      results.push(result);
    };

    try {
      // ── Resolution: find the exact holder for this row ─────────────────
      let holder = null;

      if (raw.holderId) {
        holder = await Holder.findById(raw.holderId).select(
          "name phone subCategory eventId",
        );
        if (!holder) {
          summary.notFound++;
          emit("not_found", "No pass found for the chosen holder.");
          continue;
        }
        if (String(holder.eventId) !== String(eventId)) {
          summary.notInEvent++;
          result.holder = pickHolder(holder);
          emit("not_in_event", "That pass belongs to a different event.");
          continue;
        }
        if ((await fullyRevokedHolders([holder._id])).size > 0) {
          summary.revoked++;
          result.holder = pickHolder(holder);
          emit("revoked", "This pass is revoked — its category cannot be edited.");
          continue;
        }
      } else {
        if (!givenPhone) {
          summary.noPhone++;
          emit("no_phone", "Phone is required for this row.");
          continue;
        }
        const norm = normalisePhone(givenPhone);
        const digitsOnly = givenPhone.replace(/\D/g, "");
        const variants = [
          ...new Set([givenPhone, digitsOnly, norm].filter(Boolean)),
        ];
        let matches = await Holder.find({
          eventId,
          phone: { $in: variants },
        }).select("name phone subCategory eventId");

        if (matches.length === 0) {
          summary.notFound++;
          emit("not_found", "No pass found for this phone in this event.");
          continue;
        }

        // Revoked passes are excluded from category editing entirely.
        const revokedSet = await fullyRevokedHolders(matches.map((m) => m._id));
        matches = matches.filter((m) => !revokedSet.has(String(m._id)));
        if (matches.length === 0) {
          summary.revoked++;
          emit("revoked", "The pass on this number is revoked — its category cannot be edited.");
          continue;
        }

        // A name hint can disambiguate duplicates that share a phone.
        let effective = matches;
        if (givenName) {
          const named = matches.filter((m) => namesMatch(m.name, givenName));
          if (named.length === 1) {
            effective = named;
          } else if (named.length > 1) {
            summary.duplicate++;
            emit("duplicate", "Several passes match this name and phone — choose one.", {
              matches: matches.map(pickHolder),
            });
            continue;
          }
        }

        if (effective.length > 1) {
          summary.duplicate++;
          emit("duplicate", "Several passes use this phone — choose which one.", {
            matches: matches.map(pickHolder),
          });
          continue;
        }

        holder = effective[0];
        if (givenName && !namesMatch(holder.name, givenName)) {
          summary.nameMismatch++;
          result.holder = pickHolder(holder);
          emit("name_mismatch", `Found a pass on this phone but the name differs ("${holder.name}") — review before applying.`);
          continue;
        }
      }

      // ── Commit (apply mode only) ───────────────────────────────────────
      result.holder = pickHolder(holder);
      const prev = holder.subCategory || null;

      if (prev === tier) {
        if (apply) summary.noChangeApplied++;
        else summary.noChange++;
        emit("no_change", "Already set to that category.");
        continue;
      }
      if (!apply) {
        summary[tier ? "willUpdate" : "willClear"]++;
        emit(
          tier ? "will_update" : "will_clear",
          tier ? `Will change ${prev ? `from ${prev} ` : ""}to ${tier}.` : "Will remove the category.",
        );
        continue;
      }

      try {
        if (tier) {
          await Holder.updateOne(
            { _id: holder._id },
            { $set: { subCategory: tier } },
          );
          summary.updated++;
          emit("updated", `Category changed to ${tier}.`, {
            holder: { ...result.holder, subCategory: tier },
          });
        } else {
          await Holder.updateOne(
            { _id: holder._id },
            { $unset: { subCategory: 1 } },
          );
          summary.cleared++;
          emit("cleared", "Category removed.", {
            holder: { ...result.holder, subCategory: null },
          });
        }
      } catch (err) {
        if (err && err.code === 11000) {
          summary.conflict++;
          emit("conflict", "Another pass for this phone + type already uses that category.");
        } else {
          summary.failed++;
          emit("failed", err.message);
        }
      }
    } catch (err) {
      summary.failed++;
      emit("failed", err.message);
    }
  }

  return { results, summary };
}

/**
 * Bulk-update category tiers via JSON rows.
 *   preview (apply falsy)  — resolve every row and report; nothing is written.
 *   apply   (apply truthy) — persist the resolved changes.
 * See runCategoryUpdates for row shape and revoke/duplicate handling.
 */
exports.bulkUpdateCategories = async (req, res) => {
  try {
    const { eventId, rows, apply } = req.body || {};
    if (!eventId) return res.status(400).json({ error: "eventId is required" });
    if (!isObjectId(String(eventId))) return res.status(400).json({ error: "Invalid eventId" });
    if (!Array.isArray(rows) || rows.length === 0) {
      return res.status(400).json({ error: "rows must be a non-empty array" });
    }
    const { results, summary } = await runCategoryUpdates(eventId, rows, !!apply);
    res.json({ success: true, apply: !!apply, results, summary });
  } catch (error) {
    console.error("Bulk category update error:", error);
    res.status(500).json({ error: "Failed to update categories" });
  }
};

/**
 * Bulk-update category tiers from an uploaded CSV/XLSX sheet — same semantics
 * as the JSON endpoint (preview/apply, dupe + revoked handling), so admins can
 * edit categories exactly like they bulk-issue. Expected columns (header names
 * are matched loosely): Name (optional), Phone, Category ("NONE" removes the
 * tie). The dashboard uploads with apply=false to preview, then applies via
 * the JSON endpoint so duplicate rows can be resolved against the candidate
 * list first.
 */
exports.bulkUpdateCategoriesFile = async (req, res) => {
  let filePath = null;
  try {
    const { eventId } = req.body || {};
    const apply = req.body?.apply === "true" || req.body?.apply === true;
    if (!req.file) return res.status(400).json({ error: "No file uploaded" });
    filePath = req.file.path;
    if (!eventId) return res.status(400).json({ error: "eventId is required" });
    if (!isObjectId(String(eventId))) return res.status(400).json({ error: "Invalid eventId" });

    const fileExt = path.extname(req.file.originalname).toLowerCase();
    let records = [];
    if (fileExt === ".csv") {
      records = await parseCSV(filePath);
    } else if ([".xlsx", ".xls"].includes(fileExt)) {
      records = parseExcel(filePath);
    } else {
      return res.status(400).json({ error: "Unsupported file format — use CSV or XLSX" });
    }

    const NAME_KEYS = ["name", "holder name", "sponsor name", "full name", "devotee name"];
    const PHONE_KEYS = ["phone", "phone number", "phone no", "mobile", "mobile number", "mobile no", "contact", "contact number", "ph no", "phonenumber"];
    const CATEGORY_KEYS = ["category", "new category", "tier", "category tier", "subcategory", "sub category"];

    const rows = records
      .map((rec) => {
        const normHeaders = new Map(
          Object.keys(rec).map((k) => [
            String(k).trim().toLowerCase().replace(/[\s_]+/g, " ").replace(/\s+/g, " "),
            String(rec[k]).trim(),
          ]),
        );
        const get = (keys) => {
          for (const k of keys) {
            const v = normHeaders.get(k);
            if (v !== undefined && v !== "") return v;
          }
          return "";
        };
        return {
          name: get(NAME_KEYS),
          phone: get(PHONE_KEYS),
          subCategory: get(CATEGORY_KEYS),
        };
      })
      .filter((r) => r.phone || r.subCategory);

    if (rows.length === 0) {
      return res.status(400).json({
        error: "No readable rows — expected columns like Name, Phone, Category.",
      });
    }

    const { results, summary } = await runCategoryUpdates(eventId, rows, apply);
    res.json({ success: true, apply, parsed: rows.length, results, summary });
  } catch (error) {
    console.error("Bulk category file update error:", error);
    res.status(500).json({ error: "Failed to update categories" });
  } finally {
    if (filePath) {
      try { fs.unlinkSync(filePath); } catch (_) {}
    }
  }
};

/**
 * Delete holder
 */
exports.deleteHolder = async (req, res) => {
  try {
    if (!isObjectId(req.params.holderId)) {
      return res.status(400).json({ error: "Invalid holder id" });
    }
    await Holder.findByIdAndDelete(req.params.holderId);
    await QRPass.deleteMany({ holderId: req.params.holderId });
    res.json({ success: true, message: "Holder deleted" });
  } catch (error) {
    console.error("Delete holder error:", error);
    res.status(500).json({ error: "Failed to delete holder" });
  }
};

/**
 * Create single holder with QR
 */
exports.createHolder = async (req, res) => {
  try {
    const { eventId } = req.params;
    const {
      name,
      phone,
      email,
      catId,
      lifetimeDonation,
      entryPoints,
      overrideReason,
      deliveryMethod,
      preacher,
      preacherId,  // ObjectId ref to User with role "preacher" (from dropdown)
      venueName,
      venues,      // optional array of venue NAMES the pass is valid at
      sevaDate,    // optional — which day of a multi-day event this holder's seva is on
    } = req.body;

    if (!isObjectId(eventId)) {
      return res.status(400).json({ error: "Invalid event id" });
    }
    if (!isObjectId(String(catId || ""))) {
      return res.status(400).json({ error: "A valid catId is required" });
    }

    const event = await Event.findById(eventId);
    if (!event) {
      return res.status(404).json({ error: "Event not found" });
    }
    const primaryVenue = event.venue?.[0];

    // Resolve the list of venue names this pass is allowed to scan at.
    // - If `venues` is provided (array of venue names/indices), keep only those
    //   that match the event's actual venue names (case-insensitive). Numeric
    //   indices into event.venue[] are also accepted for the admin dashboard.
    // - If `venues` is empty, the pass is valid at EVERY venue (legacy behavior).
    const eventVenueNames = (Array.isArray(event.venue) ? event.venue : [])
      .map((v) => String(v?.name || "").trim())
      .filter(Boolean);
    let allowedVenues = [];
    if (Array.isArray(venues) && venues.length > 0) {
      allowedVenues = venues
        .map((v) => {
          if (typeof v === "number" && !isNaN(v)) {
            return eventVenueNames[Number(v)] || "";
          }
          return typeof v === "string" ? String(v).trim() : "";
        })
        .filter((name) => name && eventVenueNames.some((n) => n.toLowerCase() === name.toLowerCase()));
      // Normalise to the event's actual venue name casing
      allowedVenues = allowedVenues.map((name) =>
        eventVenueNames.find((n) => n.toLowerCase() === name.toLowerCase()) || name
      );
    }

    const normPhone = normalisePhone(phone) || phone;

    // TWO independent sponsor fields:
    //   • tier (subCategory)  → A/B/C — drives bahumana/gift
    //   • slotCode            → seva slot code — drives timing/seating
    const incomingTier = (req.body.subCategory || req.body.tier || "").toString().trim().toUpperCase();
    const incomingSlotCode = (req.body.sevaSlotCode || req.body.slotCode || "").toString().trim().toUpperCase();
    // Custom instruction (rich HTML from the dashboard editor) — no case
    // transforms since it carries meaningful markup, but it is allowlist-
    // sanitized (no script/iframe/on* handlers/javascript: URLs) before storing.
    const incomingInstruction = sanitizeHtml(req.body.instruction);

    // Resolve pass type to check if it's a Sponsor type (catCode SP)
    const categoryForCheck = await HolderType.findById(catId).select("catCode name communityAppSevaType eventId").lean();
    if (categoryForCheck && String(categoryForCheck.eventId) !== String(event._id)) {
      return res.status(400).json({ error: "Pass type does not belong to this event" });
    }
    const isSponsorCategory = (categoryForCheck?.catCode || "").toUpperCase() === "SP";

    // ── Per-account issue restrictions ───────────────────────────────────────
    // Checked before anything is written. `deliveryMethod || "none"` matches
    // the effective value used below — without that default, an account barred
    // from "none" could slip a pass through simply by omitting the field.
    const denied = await checkIssuePermission(req.user, {
      eventId,
      holderType: categoryForCheck,
      deliveryMethod: deliveryMethod || "none",
    });
    if (denied) {
      return res.status(denied.status).json(denied.body);
    }

    // Resolve SevaSlot from the slot code (sponsors only)
    const sevaSlot = (isSponsorCategory && incomingSlotCode)
      ? await SevaSlot.findOne({ eventId, code: incomingSlotCode, isActive: true }).lean()
      : null;

    // ── Duplicate check ──────────────────────────────────────────────────────
    // A second pass for the same number + holder type + category is LEGITIMATE
    // (the donor who sponsors twice at tier A), so this is not a hard block —
    // it is a prompt. The admin picks one of two things, and doing nothing is
    // what stops a double-clicked submit or a re-run import:
    //
    //   issueAdditional: true  → a NEW pass alongside the existing one
    //                            (holder record with passSeq = max + 1)
    //   overrideReason: "..."  → REPLACE: revoke the old QR, reissue on the
    //                            same holder record
    //   neither                → 409 describing both options
    //
    // The tier/category filter below matches the uniq_event_phone_type_category_seq
    // index on Holder. Seva slot is NOT part of the key — timing/seating only.
    const tierFilter = incomingTier
      ? { subCategory: incomingTier }
      // Legacy rows may hold "" where new rows hold undefined — treat both as
      // "no category" so the app check agrees with the unique index.
      : { subCategory: { $in: [null, ""] } };

    const duplicateQuery = { eventId, phone: normPhone, catId, ...tierFilter };

    // Highest passSeq already used for this number/type/category, so an
    // additional pass lands on the next free slot.
    const siblings = await Holder.find(duplicateQuery)
      .select("_id name subCategory passSeq")
      .sort({ passSeq: -1 })
      .lean();

    const duplicateHolder = siblings[0]
      ? await Holder.findById(siblings[0]._id).select("_id name subCategory passSeq")
      : null;
    const maxPassSeq = siblings.reduce((m, h) => Math.max(m, h.passSeq || 1), 0);

    const overrideReasonText = (req.body.overrideReason || "").toString().trim();
    // Explicit intent to add a pass rather than replace one. Takes precedence
    // over overrideReason, which a client may send alongside it as a note.
    const wantsAdditional =
      req.body.issueAdditional === true || req.body.issueAdditional === "true";

    // Issuing a SECOND pass for the same number + type + category is an admin
    // decision — see ROLES_MAY_ISSUE_ADDITIONAL. Refuse rather than silently
    // downgrading to a replacement, which would revoke a live pass the caller
    // never meant to touch.
    const mayIssueAdditional = canIssueAdditionalPass(req.user);
    if (wantsAdditional && !mayIssueAdditional) {
      return res.status(403).json({
        code: "ADDITIONAL_PASS_NOT_ALLOWED",
        error:
          "Only an administrator can issue a second pass for the same number, " +
          "holder type and category.",
      });
    }
    const issueAdditional = wantsAdditional && mayIssueAdditional;

    if (duplicateHolder && !issueAdditional) {
      const activePasses = await QRPass.find({
        holderId: { $in: siblings.map((h) => h._id) },
        status: "active",
      }).select("qrId holderId").lean();

      if (activePasses.length > 0 && !overrideReasonText) {
        const passLabel = [
          categoryForCheck?.name || "pass",
          incomingTier ? `category ${incomingTier}` : null,
        ].filter(Boolean).join(" · ");
        return res.status(409).json({
          code: "DUPLICATE_PASS",
          error:
            `This phone number already holds ${activePasses.length} active ` +
            `"${passLabel}" pass${activePasses.length > 1 ? "es" : ""} at this event.`,
          // Advertise only what THIS role may do, so the dashboard never
          // shows a button that would come back 403.
          canIssueAdditional: mayIssueAdditional,
          canReplace: true,
          hint: mayIssueAdditional
            ? "If they have genuinely donated again, issue an ADDITIONAL pass — " +
              "both stay valid. If this is a lost phone or a correction, REPLACE " +
              "instead and the old QR is revoked. A different holder type or " +
              "category needs neither."
            : "To REPLACE the existing pass (lost phone, correction), provide a " +
              "reason and the old QR is revoked. A different holder type or " +
              "category needs neither. Only an administrator can issue a " +
              "second pass for this same type and category.",
          existing: {
            holderId: duplicateHolder._id,
            holderName: duplicateHolder.name,
            holderTypeName: categoryForCheck?.name || null,
            subCategory: duplicateHolder.subCategory || null,
            qrId: activePasses[0].qrId,
            activeQrIds: activePasses.map((p) => p.qrId),
            passCount: activePasses.length,
          },
        });
      }
    }

    const category = await HolderType.findById(catId).populate("entryPoints");
    if (!category) {
      return res.status(404).json({ error: "Pass type not found" });
    }

    const finalEntryPoints =
      entryPoints && entryPoints.length > 0
        ? await EntryPoint.find({ _id: { $in: entryPoints }, eventId })
        : category.entryPoints;

    const holderFields = {
      eventId,
      catId,
      name,
      phone: normPhone,
      email,
      whatsappNumber: normPhone,
      // Denormalized label derived from the pass type (shared codeMap)
      holderType: deriveHolderTypeLabel(category),
      lifetimeDonation: Number(lifetimeDonation || 0),
      issuedBy: req.user?._id || req.user?.userId,
      preacher: preacher || "",
      preacherId: preacherId || null,
      venueName: venueName || primaryVenue?.name || "",
      sevaDate: parseSheetDate(sevaDate) || undefined,
      // Category tier (A/B/C) — applies to any pass type, part of the uniqueness key
      subCategory: incomingTier || undefined,
      // Seva slot (timing) — sponsors only, NOT part of the uniqueness key
      sevaSlotId: isSponsorCategory ? sevaSlot?._id || undefined : undefined,
      // Free-text note: why this pass was replaced, or why an additional one
      // was issued ("second donation"). Optional either way.
      overrideReason: overrideReasonText || undefined,
      instruction: incomingInstruction || undefined,
    };

    let holder;
    if (duplicateHolder && issueAdditional) {
      // ADDITIONAL pass: a genuine second donation at the same tier. A new
      // holder record on the next free passSeq, so both passes stay live and
      // each has its own scan history. The existing pass is left alone.
      holder = await Holder.create({
        ...holderFields,
        passSeq: maxPassSeq + 1,
      });
    } else if (duplicateHolder) {
      // REPLACEMENT (override reason supplied, or the previous pass was already
      // revoked/expired): revoke the old QR and reissue on the SAME record,
      // keeping its passSeq, rather than inserting a second one.
      await QRPass.updateMany(
        { holderId: duplicateHolder._id, status: "active" },
        { $set: { status: "revoked", updatedAt: new Date() } },
      );
      // Mongoose drops undefined values from an update, so a field cleared on
      // the replacement (seva slot removed, instruction blanked) would silently
      // keep its old value. Split the payload into $set / $unset explicitly.
      const $set = {};
      const $unset = {};
      for (const [k, v] of Object.entries(holderFields)) {
        if (v === undefined) $unset[k] = "";
        else $set[k] = v;
      }
      holder = await Holder.findByIdAndUpdate(
        duplicateHolder._id,
        {
          ...(Object.keys($set).length ? { $set } : {}),
          ...(Object.keys($unset).length ? { $unset } : {}),
        },
        { new: true, runValidators: true },
      );
    } else {
      try {
        holder = await Holder.create(holderFields);
      } catch (createErr) {
        // Race: a concurrent request created the same number+type+category.
        if (createErr.code === 11000) {
          return res.status(409).json({
            code: "DUPLICATE_PASS",
            error:
              "A pass for this phone number, holder type and category was just " +
              "created by another request. Reload and check before retrying.",
          });
        }
        throw createErr;
      }
    }

    // validFrom/validUntil stored in QRPass for display purposes only.
    // Scan validation reads live event dates from DB — not these stored values.
    // If the holder has a sevaDate (from the sheet/form's Date field, for
    // multi-day events), it takes priority over the event's overall dateStart.
    const validFrom = holder.sevaDate || event.dateStart;
    const validUntil = event.dateEnd;

    const { qrId, qrPass, qrImage } = await qrService.createQRPassWithUniqueId({
      event,
      category,
      holder,
      entryPoints: finalEntryPoints,
      passFields: {
        validFrom,
        validUntil,
        deliveryMethod: deliveryMethod || "none",
        allowedVenues,
      },
    });

    let deliveryStatus = "pending";
    let deliveryError = null;

    if (deliveryMethod && deliveryMethod !== "none") {
      // Resolve sevaSlot for WhatsApp (sponsor only)
      let sevaSlotDetails = null;
      if (holder.sevaSlotId) {
        const SevaSlotModel = require("../models/SevaSlot");
        sevaSlotDetails = await SevaSlotModel.findById(holder.sevaSlotId)
          .select("code name time displayLabel").lean();
      }

      const passDetails = {
        entryPoints: finalEntryPoints.map((ep) => ep.name || ep.stationLabel),
        qrId: qrId,
        validFrom: validFrom ? validFrom.toISOString() : "",
        validUntil: validUntil ? validUntil.toISOString() : "",
        venue: venueName || event.venue?.[0]?.name || "",
        sevaSlot: sevaSlotDetails,
        tier: holder.subCategory || "",  // bahumana tier (A/B/C)
        isSponsor: isSponsorCategory,    // always use sponsor template for SP category
      };

      try {
        if (deliveryMethod === "whatsapp" || deliveryMethod === "both" || deliveryMethod === "mobile_whatsapp") {
          const waResult = await whatsappService.sendQRMessage(
            phone,
            qrImage,
            name,
            event.name,
            passDetails,
          );
          // Store Flaxxa message_id for webhook delivery status matching
          if (waResult?.messageId) qrPass.deliveryMessageId = waResult.messageId;
          qrPass.deliveryStatus = "sent";
          qrPass.deliveredAt = new Date();
          deliveryStatus = "sent";
        } else {
          // Non-WhatsApp delivery (email, print, screen, mobile): mark as
          // delivered only after the actual channel confirms. Until then,
          // "delivered" indicates the pass is ready for manual distribution.
          qrPass.deliveryStatus = "delivered";
          qrPass.deliveredAt = new Date();
          deliveryStatus = "delivered";
        }
      } catch (error) {
        console.error("WhatsApp send error:", error.message, error.response?.data);
        qrPass.deliveryStatus = "failed";
        qrPass.deliveryError = error.message;
        deliveryStatus = "failed";
        deliveryError = error.message;
      }
      await qrPass.save();
    }

    // ── Push to third-party system (non-blocking, result persisted for visibility) ──
    (async () => {
      try {
        const catCodeUpper = (categoryForCheck?.catCode || "").toUpperCase();
        let result;
        let qrStoreResult = null;
        if (["SP", "DN", "INV"].includes(catCodeUpper)) {
          const preacherPhone = await resolvePreacherPhone(holder?.preacherId);
          result = await thirdPartyService.pushSevaSponsor({
            holder, event, qrPass, catCode: catCodeUpper,
            categoryName: categoryForCheck?.name || "",
            subCategory: holder?.subCategory || "",
            preacherPhone,
            sevaSlotName: sevaSlot?.name || "",
            instruction: holder?.instruction || "",
            holderTypeSevaType: categoryForCheck?.communityAppSevaType || "",
          });
          // See SKIP_SPONSOR_STORE_QR above — this always fails for these
          // categories ("not registered for any volunteer"), so it's skipped
          // by default rather than burning a request against their rate limit.
          if (!SKIP_SPONSOR_STORE_QR) {
            qrStoreResult = await thirdPartyService.pushStoreQrCode({ holder, event, qrPass });
          }
        } else if (catCodeUpper === "VL") {
          result = await thirdPartyService.pushStoreQrCode({ holder, event, qrPass });
        } else if (catCodeUpper === "PR") {
          // A Prasadam coupon issued here is also saved in the app as the person's coupon (same QR), so it
          // shows under Prasadam Coupons after they log in, even if their number is not in the app yet.
          await thirdPartyService.pushHolder({ holder, qrPass, qrImageBase64: qrImage, event });
          result = await thirdPartyService.pushPrasadamCoupon({ holder, event, qrPass });
        } else {
          result = await thirdPartyService.pushHolder({
            holder, qrPass, qrImageBase64: qrImage, event,
          });
        }
        const syncUpdate = {
          communityAppSync: {
            attempted: !!result.attempted,
            success: !!result.success,
            skipped: !!result.skipped,
            reason: result.reason || null,
            responseBody: result.responseBody || null,
            attemptedAt: new Date(),
          },
        };
        if (qrStoreResult) {
          syncUpdate.communityAppSync.qrStoreSync = {
            attempted: !!qrStoreResult.attempted,
            success: !!qrStoreResult.success,
            skipped: !!qrStoreResult.skipped,
            reason: qrStoreResult.reason || null,
            responseBody: qrStoreResult.responseBody || null,
            attemptedAt: new Date(),
          };
        }
        await QRPass.findByIdAndUpdate(qrPass._id, syncUpdate);
      } catch (e) {
        console.error("[ThirdParty] createHolder push failed:", e.message);
      }
    })();

    res.status(201).json({
      success: true,
      holder,
      qrPass: {
        qrId: qrPass.qrId,
        qrImage,
        imageUrl: qrService.signedImageUrl(qrPass.qrId),
        validFrom,
        validUntil,
        deliveryStatus,
        deliveryError,
      },
    });
  } catch (error) {
    console.error("Create holder error:", error);
    res.status(500).json({ error: "Failed to create holder" });
  }
};

/**
 * Export holders to CSV — FIX: batch QR query instead of N+1 loop
 */
exports.exportHolders = async (req, res) => {
  try {
    const { eventId } = req.params;
    if (!isObjectId(eventId)) return res.status(400).json({ error: "Invalid event id" });
    if (blockedByEventScope(req, res, eventId)) return;
    // Export honours the same "own passes only" limit as the list — otherwise
    // it would be a one-click way around it.
    const exportQuery = { eventId };
    if (isLimitedToOwnHolders(req.user)) {
      exportQuery.issuedBy = req.user._id || req.user.userId;
    }
    const holders = await Holder.find(exportQuery).populate("catId", "name");

    // Single batch query
    const holderIds = holders.map((h) => h._id);
    const qrPasses = await QRPass.find({ holderId: { $in: holderIds } });
    const byHolder = groupByHolder(qrPasses);
    const istDate = (d) =>
      d ? new Date(d).toLocaleDateString("en-CA", { timeZone: "Asia/Kolkata" }) : "";

    // Still one row per holder: QR ID / Status are the current (else newest)
    // pass; holders with several passes get them listed in "Passes".
    let csvOutput = "Name,Phone,Email,Category,QR ID,Status,Pass Count,Collected,Passes\n";

    for (const holder of holders) {
      const own = sortNewestFirst(byHolder.get(holder._id.toString()) || []);
      const qrPass = primaryPass(own);
      const passList = own.length > 1
        ? own.map((p) => `${p.qrId} (${[p.windowed ? istDate(p.validFrom) : "", p.status, isCollected(p) ? "collected" : "not collected"].filter(Boolean).join(", ")})`).join("; ")
        : "";
      // Quote every cell and neutralise spreadsheet formulas (=, +, -, @)
      const cell = (v) => {
        let s = String(v ?? "");
        if (/^[=+\-@\t\r]/.test(s)) s = `'${s}`;
        return `"${s.replace(/"/g, '""')}"`;
      };
      csvOutput += `${cell(holder.name)},`;
      csvOutput += `${cell(holder.phone)},`;
      csvOutput += `${cell(holder.email)},`;
      csvOutput += `${cell(holder.catId?.name)},`;
      csvOutput += `${cell(qrPass?.qrId)},`;
      csvOutput += `${cell(qrPass?.status)},`;
      csvOutput += `${cell(own.length)},`;
      csvOutput += `${cell(own.filter(isCollected).length)},`;
      csvOutput += `${cell(passList)}\n`;
    }

    res.setHeader("Content-Type", "text/csv");
    res.setHeader(
      "Content-Disposition",
      `attachment; filename=holders-${eventId}.csv`,
    );
    res.send(csvOutput);
  } catch (error) {
    console.error("Export error:", error);
    res.status(500).json({ error: "Export failed" });
  }
};

/**
 * Bulk import holders with WhatsApp QR delivery
 */
exports.bulkImportHolders = async (req, res) => {
  console.log("📦 BULK IMPORT - body:", JSON.stringify(req.body));
  try {
    const { eventId } = req.params;
    const { categoryId, deliveryMethod = "whatsapp", preacherId } = req.body;

    if (!req.file) {
      return res.status(400).json({ error: "No file uploaded" });
    }

    if (!isObjectId(eventId) || !isObjectId(String(categoryId || ""))) {
      try { fs.unlinkSync(req.file.path); } catch (_) {}
      return res.status(400).json({ error: "Valid event id and categoryId are required" });
    }

    const event = await Event.findById(eventId);
    if (!event) {
      try { fs.unlinkSync(req.file.path); } catch (_) {}
      return res.status(404).json({ error: "Event not found" });
    }

    const category =
      await HolderType.findById(categoryId).populate("entryPoints");
    if (!category) {
      try { fs.unlinkSync(req.file.path); } catch (_) {}
      return res.status(404).json({ error: "Pass type not found" });
    }
    if (String(category.eventId) !== String(event._id)) {
      try { fs.unlinkSync(req.file.path); } catch (_) {}
      return res.status(400).json({ error: "Pass type does not belong to this event" });
    }

    // ── Per-account issue restrictions ───────────────────────────────────────
    // Bulk import is the obvious bypass route for a restricted account — it
    // reaches the same holder-creation code with its own type and delivery
    // choice — so it is checked with exactly the same rules as single issue,
    // before the uploaded file is even parsed.
    const bulkDenied = await checkIssuePermission(req.user, {
      eventId,
      holderType: category,
      deliveryMethod: deliveryMethod || "none",
    });
    if (bulkDenied) {
      try { fs.unlinkSync(req.file.path); } catch (_) {}
      return res.status(bulkDenied.status).json(bulkDenied.body);
    }

    let records = [];
    const filePath = req.file.path;
    const fileExt = path.extname(req.file.originalname).toLowerCase();

    if (fileExt === ".csv") {
      records = await parseCSV(filePath);
    } else if ([".xlsx", ".xls"].includes(fileExt)) {
      records = parseExcel(filePath);
    } else {
      try { fs.unlinkSync(filePath); } catch (_) {}
      return res.status(400).json({ error: "Unsupported file format" });
    }

    const results = {
      total: records.length,
      success: [],
      failed: [],
      // Rows skipped without issuing. Now only reachable in edge cases (a row
      // a concurrent request already handled) — deliberate duplicates are
      // issued, not skipped — but kept so `total` always reconciles as
      // success + skipped + failed.
      skipped: [],
      // Rows that issued a pass to a number which ALREADY held a live pass of
      // this type and tier. Legitimate for a second donation; a large count
      // right after an import is the signature of an accidental re-upload.
      additional: [],
      successCount: 0,
      failedCount: 0,
      skippedCount: 0,
      additionalCount: 0,
    };

    for (let i = 0; i < records.length; i++) {
      const record = records[i];
      try {
        const result = await processSingleRecord(
          record,
          event,
          category,
          deliveryMethod,
          req.user?._id || req.user?.userId,
          preacherId || null,
          // Only an admin's import may issue a second pass to a number that
          // already has one; for other roles duplicate rows are skipped.
          { skipStoreQrCode: SKIP_SPONSOR_STORE_QR, allowAdditional: canIssueAdditionalPass(req.user) },
        );
        if (result.skipped) {
          results.skipped.push(result);
          results.skippedCount++;
        } else if (result.success) {
          results.success.push(result);
          results.successCount++;
          // Counted in addition to (not instead of) success — these rows DID
          // issue a pass.
          if (result.additional) {
            results.additional.push(result);
            results.additionalCount++;
          }
        } else {
          results.failed.push(result);
          results.failedCount++;
        }
        await sleep(500);
      } catch (error) {
        results.failed.push({
          record,
          error: error.message,
          phone: record["Phone Number"] || record.Phone || record.phone,
          name: record.Name || record.name,
        });
        results.failedCount++;
      }
      if (i % 10 === 0 && i < records.length - 1) await sleep(2000);
    }

    if (results.failed.length > 0) {
      try {
        const FailedImport = require("../models/FailedImport");
        await FailedImport.create({
          eventId: event._id,
          batchId: `BATCH-${Date.now()}`,
          records: results.failed.map((r) => ({
            name: r.name || r.record?.Name || r.record?.name || "",
            phone:
              r.phone ||
              r.record?.["Phone Number"] ||
              r.record?.Phone ||
              r.record?.phone ||
              "",
            error: r.error || "Unknown error",
            rowData: r.record,
          })),
          totalCount: results.total,
          failedCount: results.failedCount,
          successCount: results.successCount,
          importedBy: req.user?._id || req.user?.userId,
        });
        console.log("💾 Failed import saved to DB");
      } catch (dbError) {
        console.error("❌ Failed to save to DB:", dbError.message);
      }
    }

    try { fs.unlinkSync(filePath); } catch (_) {}

    // Community app push now happens per-holder inside processSingleRecord
    // (routes to seva-sponsor for Sponsor/Donor/Invitee with the correct
    // subCategory tag, or store-qr-code for Volunteer/General) — the old
    // batch-only store-qr-code call here has been removed since it ignored
    // category entirely and pushed every holder as a plain volunteer QR.

    res.json({
      success: true,
      message: `Processed ${results.total} records`,
      stats: {
        total: results.total,
        success: results.successCount,
        skipped: results.skippedCount,
        failed: results.failedCount,
        // Subset of `success`, not a separate bucket.
        additional: results.additionalCount,
      },
      summary: {
        successList: results.success.map((r) => ({
          name: r.name,
          phone: r.phone,
          qrId: r.qrId,
        })),
        skippedList: results.skipped.map((r) => ({
          name: r.name,
          phone: r.phone,
          qrId: r.qrId,
          reason: r.reason || "Duplicate pass for this holder type and category",
        })),
        additionalList: results.additional.map((r) => ({
          name: r.name,
          phone: r.phone,
          qrId: r.qrId,
        })),
        failedList: results.failed.map((r) => ({
          name: r.name,
          phone: r.phone,
          error: r.error,
        })),
      },
    });
  } catch (error) {
    console.error("Bulk import error:", error);
    if (req.file) {
      try { fs.unlinkSync(req.file.path); } catch (_) {}
    }
    res.status(500).json({ error: "Bulk import failed: " + error.message });
  }
};

exports.downloadFailedImport = async (req, res) => {
  try {
    const uploadsDir = path.resolve(__dirname, "../../uploads");
    const requested = String(req.params.filename || "");
    const name = path.basename(requested);
    if (!name || name !== requested || name.startsWith(".")) {
      return res.status(404).json({ error: "File not found" });
    }
    const filePath = path.resolve(uploadsDir, name);
    if (path.dirname(filePath) !== uploadsDir) {
      return res.status(404).json({ error: "File not found" });
    }
    let stat;
    try { stat = fs.statSync(filePath); } catch (_) { stat = null; }
    if (!stat || !stat.isFile()) {
      return res.status(404).json({ error: "File not found" });
    }
    res.download(filePath);
  } catch (error) {
    res.status(500).json({ error: "Failed to download file" });
  }
};

exports.getCategoryEntryPoints = async (req, res) => {
  try {
    if (!isObjectId(req.params.categoryId)) {
      return res.status(400).json({ error: "Invalid category id" });
    }
    const category = await HolderType.findById(req.params.categoryId).populate(
      "entryPoints",
    );
    if (!category) return res.status(404).json({ error: "Pass type not found" });
    res.json({
      category: { name: category.name, code: category.catCode },
      entryPoints: category.entryPoints.map((ep) => ({
        id: ep._id,
        name: ep.name,
        label: ep.stationLabel,
        type: ep.type,
      })),
    });
  } catch (error) {
    res.status(500).json({ error: "Failed to fetch entry points" });
  }
};

exports.getFailedImports = async (req, res) => {
  try {
    const FailedImport = require("../models/FailedImport");
    if (!isObjectId(req.params.eventId)) {
      return res.status(400).json({ error: "Invalid event id" });
    }
    if (blockedByEventScope(req, res, req.params.eventId)) return;
    const imports = await FailedImport.find({ eventId: req.params.eventId })
      .sort({ createdAt: -1 })
      .limit(20);
    res.json({ imports });
  } catch (error) {
    res.status(500).json({ error: "Failed to fetch imports" });
  }
};

// ──────────────────────────────── HELPERS ────────────────────────────────────

async function processSingleRecord(
  record,
  event,
  category,
  deliveryMethod,
  userId,
  bulkPreacherId = null,
  // skipStoreQrCode: only affects the EXTRA store-qr-code push made for
  // Sponsor/Donor/Invitee rows (see SKIP_SPONSOR_STORE_QR at top of file).
  // The store-qr-code push for genuine Volunteer (VL) rows is unaffected —
  // it always runs, since that one is the correct, expected sync.
  { skipStoreQrCode = false, allowAdditional = false } = {},
) {
  const name = (record.Name || record.name || "").toString().trim();
  const phone = (
    record["Phone Number"] ||
    record["phone number"] ||
    record.Phone ||
    record.phone ||
    ""
  )
    .toString()
    .trim();
  const sponsorSeva = (record["Sponsor Sevas"] || record["sponsor sevas"] || "")
    .toString()
    .trim();
  const sponsorCategory = (
    record["Sponsor Category"] ||
    record["sponsor category"] ||
    ""
  )
    .toString()
    .trim();
  // TWO separate columns:
  //   Category/Tier → A/B/C category tier  (column: Category / Tier / Bahumana)
  //   SubCategory   → seva slot code        (column: SubCategory / Seva Slot)
  let tier = (record.Category || record.category || record.Tier || record.tier || record.Bahumana || record.bahumana || "").toString().trim().toUpperCase();
  if (tier === "NONE" || tier === "N/A" || tier === "-") tier = "";
  const slotCode = (record.SubCategory || record["Sub Category"] || record.subcategory || record.Subcategory || record["Seva Slot"] || record["seva slot"] || "").toString().trim().toUpperCase();

  // Custom instructions — reads Instruction1, Instruction2, Instruction3, ...
  // (any number of numbered columns, case-insensitive) and joins them into
  // an HTML bullet list for the community app's rich-text instruction field.
  // A single plain "Instruction" column (no number) is also supported.
  const instructionLines = [];
  const recordKeys = Object.keys(record || {});
  for (const key of recordKeys) {
    if (/^instruction\s*\d+$/i.test(key.trim())) {
      const val = (record[key] || "").toString().trim();
      if (val) instructionLines.push({ n: parseInt(key.replace(/\D/g, ""), 10), val });
    }
  }
  instructionLines.sort((a, b) => a.n - b.n);
  let rowInstruction = instructionLines.length > 0
    ? `<ul>${instructionLines.map((l) => `<li>${sanitizeHtml(l.val)}</li>`).join("")}</ul>`
    : "";
  if (!rowInstruction) {
    const plain = (record.Instruction || record.instruction || "").toString().trim();
    if (plain) rowInstruction = sanitizeHtml(plain);
  }

  const preacherRaw = (record.Preacher || record.preacher || "").toString().trim();
  // Resolve preacher from CSV value — tries shortCode match first, then name
  // e.g. "MKGD" in the Preacher column → links to Mukunda Gauranga Dasa's User record
  const resolvedPreacher = await resolvePreacherFromString(preacherRaw, event._id);
  const preacher = resolvedPreacher?.preacherName || preacherRaw;
  const csvPreacherId = resolvedPreacher?.preacherId || null;
  // Venue column supports multiple venues, comma-separated (e.g. "Venue 1, Venue 2")
  // — restricts the pass to scan-valid only at those venues. Leave blank for
  // "valid at every venue" (legacy/default behaviour).
  const venueRaw = (record.Venue || record.venue || "").toString().trim();
  const venueList = venueRaw
    ? venueRaw.split(",").map((v) => v.trim()).filter(Boolean)
    : [];
  // venue: kept as a single string for display fields (seating label, notes,
  // customFields) that predate multi-venue support — uses the first venue.
  const venue = venueList[0] || "";
  // Date column: which day within a multi-day event this sponsor's seva
  // actually falls on (e.g. Janmashtami spans several days) — overrides the
  // event's overall dateStart for THIS holder's QR pass and WhatsApp message.
  // Leave blank to keep using the event's dateStart (unchanged default).
  const rowDate = parseSheetDate(record.Date || record.date);
  const slot = (record.Slot || record.slot || "").toString().trim();

  // Resolve SevaSlot from the slot code (sponsors only)
  const sevaSlot = slotCode
    ? await SevaSlot.findOne({ eventId: event._id, code: slotCode, isActive: true }).select("_id code name time").lean()
    : null;

  if (!name)
    return { success: false, error: "Name is required", name: "Unknown", phone };
  if (!phone || !/^\d{10,15}$/.test(phone.replace(/[\+\s\-\(\)]/g, "")))
    return { success: false, error: "Invalid phone", name, phone };

  try {
    const formattedPhone =
      phone.replace(/[\+\s\-\(\)]/g, "").length === 10
        ? "91" + phone.replace(/[\+\s\-\(\)]/g, "")
        : phone.replace(/[\+\s\-\(\)]/g, "");

    // EVERY ROW GETS A PASS. A spreadsheet may legitimately list the same
    // donor twice for the same tier (two separate donations), so rows are no
    // longer skipped as duplicates.
    //
    // The cost of that choice: re-uploading the same file issues everyone a
    // SECOND pass. Nothing here can tell that apart from a deliberate repeat,
    // so instead each row reports whether it added to an existing pass, and
    // the import summary surfaces the total — an accidental re-upload shows up
    // immediately as a large "additional" count.
    //
    // Seva slot (SubCategory column) does not affect any of this.
    const isSponsor = (category.catCode || "").toUpperCase() === "SP";

    // Legacy rows may hold "" where new rows hold undefined — match both.
    const tierFilter = tier
      ? { subCategory: tier }
      : { subCategory: { $in: [null, ""] } };

    const duplicateQuery = {
      eventId: event._id,
      phone: formattedPhone,
      catId: category._id,
      ...tierFilter,
    };

    // Existing passes for this number/type/tier, so the new row lands on the
    // next free passSeq rather than colliding with the unique index.
    const siblings = await Holder.find(duplicateQuery)
      .select("_id passSeq")
      .sort({ passSeq: -1 })
      .lean();
    const maxPassSeq = siblings.reduce((m, h) => Math.max(m, h.passSeq || 1), 0);

    // A record with no live pass is reused rather than piling up another row.
    let reusableHolderId = null;
    let isAdditional = false;
    if (siblings.length > 0) {
      const activePasses = await QRPass.find({
        holderId: { $in: siblings.map((h) => h._id) },
        status: "active",
      }).select("holderId qrId").lean();
      const activeIds = new Set(activePasses.map((p) => String(p.holderId)));
      const dead = siblings.find((h) => !activeIds.has(String(h._id)));
      if (dead) reusableHolderId = dead._id;
      isAdditional = activePasses.length > 0;

      // Issuing a duplicate is admin-only (ROLES_MAY_ISSUE_ADDITIONAL). For
      // anyone else the row is skipped rather than silently creating a second
      // live pass — otherwise a repeated CSV row would be a way around the
      // rule enforced on the single-issue screen.
      if (isAdditional && !allowAdditional) {
        return {
          success: true,
          skipped: true,
          name,
          phone: formattedPhone,
          qrId: activePasses[0].qrId,
          reason:
            "Already has an active pass for this holder type and category — " +
            "only an administrator can issue a second one",
        };
      }
    }

    let holder = null;

    const rowHolderFields = {
      eventId: event._id,
      catId: category._id,
      name,
      phone: formattedPhone,
      whatsappNumber: formattedPhone,
      holderType: deriveHolderTypeLabel(category),
      source: "bulk_import",
      subCategory: tier || undefined,                                    // category tier (A/B/C — part of the uniqueness key)
      sevaSlotId: isSponsor ? (sevaSlot?._id || undefined) : undefined,  // seva slot (timing only — not part of the key)
      preacher: preacher || "",
      // CSV shortCode/name resolves to preacherId; UI dropdown overrides if set
      preacherId: csvPreacherId || bulkPreacherId || null,
      venueName: (venueList.length > 1 ? venueList.join(" / ") : venue) || event.venue?.[0]?.name || "",
      sevaDate: rowDate || undefined,
      notes:
        [sponsorSeva, sponsorCategory, preacher, venue, tier, slotCode]
          .filter(Boolean)
          .join(" | ") || undefined,
      customFields: { sponsorSeva, sponsorCategory, preacher, venue, tier, slotCode },
      instruction: rowInstruction || undefined,
      issuedBy: userId,
    };

    if (reusableHolderId) {
      // A record exists for this number+type+tier whose pass is revoked or
      // expired. Reuse it instead of accumulating another row. $set/$unset
      // split so fields cleared on this import don't keep their old values.
      const $set = {};
      const $unset = {};
      for (const [k, v] of Object.entries(rowHolderFields)) {
        if (v === undefined) $unset[k] = "";
        else $set[k] = v;
      }
      holder = await Holder.findByIdAndUpdate(
        reusableHolderId,
        {
          ...(Object.keys($set).length ? { $set } : {}),
          ...(Object.keys($unset).length ? { $unset } : {}),
        },
        { new: true, runValidators: true },
      );
    } else {
      // New record. passSeq 1 for the first pass on this number+type+tier,
      // max+1 for each further one, which is what lets a spreadsheet list the
      // same donor twice without tripping the unique index.
      try {
        holder = await Holder.create({
          ...rowHolderFields,
          passSeq: maxPassSeq + 1,
        });
      } catch (createErr) {
        // Race: a concurrent request took this passSeq between our read and
        // this insert. Retry once on the next slot rather than failing the row.
        if (createErr.code === 11000) {
          const fresh = await Holder.find(duplicateQuery).select("passSeq").lean();
          const retrySeq = fresh.reduce((m, h) => Math.max(m, h.passSeq || 1), 0) + 1;
          holder = await Holder.create({ ...rowHolderFields, passSeq: retrySeq });
        } else {
          throw createErr;
        }
      }
    }

    const entryPoints = category.entryPoints;
    const { qrId, qrPass, qrImage } = await qrService.createQRPassWithUniqueId({
      event,
      category,
      holder,
      entryPoints,
      passFields: {
        validFrom: rowDate || event.dateStart,
        validUntil: event.dateEnd,
        deliveryMethod,
        deliveryStatus: "pending",
        // If the CSV provides Venue (comma-separated for multiple), restrict the
        // pass to those venues (matching the event's actual venue names where
        // possible); otherwise valid at every venue.
        allowedVenues: (() => {
          const candidates = Array.from(
            new Set(venueList.filter((v) => typeof v === "string" && v.trim())),
          );
          const eventNames = (Array.isArray(event.venue) ? event.venue : [])
            .map((ev) => String(ev?.name || "").trim()).filter(Boolean);
          if (candidates.length === 0) return [];
          const resolved = candidates.flatMap((c) => {
            const match = eventNames.find((n) => n.toLowerCase() === c.toLowerCase());
            return match ? [match] : [];
          });
          return resolved.length ? resolved : [];
        })(),
      },
    });

    // FIX: WhatsApp delivery failure does NOT return success:false.
    // The holder + QRPass are already persisted. We record failure status
    // and include the record in the "failed" list for re-delivery,
    // but we don't orphan the holder record.
    if (deliveryMethod === "whatsapp" || deliveryMethod === "both" || deliveryMethod === "mobile_whatsapp") {
      try {
        const waResult = await whatsappService.sendQRMessage(
          formattedPhone,
          qrImage,
          name,
          event.name,
          {
            entryPoints: entryPoints.map((ep) => ep.name),
            qrId,
            validFrom: (rowDate || event.dateStart).toISOString(),
            validUntil: event.dateEnd.toISOString(),
            venue: venue || event.venue?.[0]?.name || "",
            isSponsor: isSponsor,           // use sponsor_qr_message template
            tier: tier || "",               // bahumana tier A/B/C
            sevaSlot: sevaSlot ? {          // slot name + time for {{5}}
              name: sevaSlot.name,
              time: sevaSlot.time,
              displayLabel: sevaSlot.displayLabel ||
                (sevaSlot.name + (sevaSlot.time ? ` · ${sevaSlot.time}` : "")),
            } : null,
          },
        );
        if (waResult?.messageId) qrPass.deliveryMessageId = waResult.messageId;
        qrPass.deliveryStatus = "sent";
        qrPass.deliveredAt = new Date();
      } catch (e) {
        qrPass.deliveryStatus = "failed";
        qrPass.deliveryError = e.message;
        await qrPass.save();
        // Return success:true because the QR was created — just delivery failed
        return {
          success: true,
          deliveryFailed: true,
          // true when this number already held a live pass of this type and
          // tier — surfaced so an accidental re-upload is obvious.
          additional: isAdditional,
          error: "WhatsApp delivery failed: " + e.message,
          name,
          phone: formattedPhone,
          qrId,
          deliveryStatus: "failed",
        };
      }
      await qrPass.save();
    }

    // ── Push to third-party system (non-blocking, result persisted for visibility) ──
    (async () => {
      try {
        const catCodeUpper = (category?.catCode || "").toUpperCase();
        let result;
        let qrStoreResult = null;
        if (["SP", "DN", "INV"].includes(catCodeUpper)) {
          const preacherPhone = await resolvePreacherPhone(holder?.preacherId);
          result = await thirdPartyService.pushSevaSponsor({
            holder, event, qrPass, catCode: catCodeUpper,
            categoryName: category?.name || "",
            subCategory: holder?.subCategory || "",
            preacherPhone,
            sevaSlotName: sevaSlot?.name || "",
            instruction: holder?.instruction || "",
            holderTypeSevaType: category?.communityAppSevaType || "",
          });
          // NOTE: `skipStoreQrCode` here means SKIP_SPONSOR_STORE_QR (see top
          // of file) — it must NOT be reused for the VL branch below: that
          // store-qr-code call is the genuine, correct sync for actual
          // volunteers and always runs regardless of this flag.
          if (!skipStoreQrCode) {
            qrStoreResult = await thirdPartyService.pushStoreQrCode({ holder, event, qrPass });
          }
        } else if (catCodeUpper === "VL") {
          result = await thirdPartyService.pushStoreQrCode({ holder, event, qrPass });
        } else if (catCodeUpper === "PR") {
          // A Prasadam coupon issued here is also saved in the app as the person's coupon (same QR), so it
          // shows under Prasadam Coupons after they log in, even if their number is not in the app yet.
          await thirdPartyService.pushHolder({ holder, qrPass, qrImageBase64: qrImage, event });
          result = await thirdPartyService.pushPrasadamCoupon({ holder, event, qrPass });
        } else {
          result = await thirdPartyService.pushHolder({
            holder, qrPass, qrImageBase64: qrImage, event,
          });
        }
        const syncUpdate = {
          communityAppSync: {
            attempted: !!result.attempted,
            success: !!result.success,
            skipped: !!result.skipped,
            reason: result.reason || null,
            responseBody: result.responseBody || null,
            attemptedAt: new Date(),
          },
        };
        if (qrStoreResult) {
          syncUpdate.communityAppSync.qrStoreSync = {
            attempted: !!qrStoreResult.attempted,
            success: !!qrStoreResult.success,
            skipped: !!qrStoreResult.skipped,
            reason: qrStoreResult.reason || null,
            responseBody: qrStoreResult.responseBody || null,
            attemptedAt: new Date(),
          };
        }
        await QRPass.findByIdAndUpdate(qrPass._id, syncUpdate);
      } catch (e) {
        console.error("[ThirdParty] bulkImport push failed:", e.message);
      }
    })();

    return {
      success: true,
      // true when this number already held a live pass of this type and tier.
      additional: isAdditional,
      name,
      phone: formattedPhone,
      qrId,
      deliveryStatus: qrPass.deliveryStatus,
    };
  } catch (error) {
    return { success: false, error: error.message, name, phone };
  }
}

function parseCSV(filePath) {
  return new Promise((resolve, reject) => {
    const results = [];
    fs.createReadStream(filePath)
      .pipe(require("csv-parser")())
      .on("data", (d) => results.push(d))
      .on("end", () => resolve(results))
      .on("error", reject);
  });
}

function parseExcel(filePath) {
  const workbook = require("xlsx").readFile(filePath);
  return require("xlsx").utils.sheet_to_json(
    workbook.Sheets[workbook.SheetNames[0]],
  );
}

function sleep(ms) {
  return new Promise((r) => setTimeout(r, ms));
}

// ── Manual Entry: mark a holder as attended without physical QR scan ─────────
// POST /api/qr/:qrId/manual-entry
// Requires canManualEntry permission. Creates a ScanLog with source:manual.
// Also resends the QR over WhatsApp — a manual "Let In" at the gate usually
// means the person couldn't find/show their original QR, so they need it
// back on their phone right away, same as if they'd asked for a resend.
exports.manualEntry = async (req, res) => {
  try {
    const { qrId } = req.params;
    const { epId, stationLabel, reason } = req.body;
    const userId = req.user._id || req.user.id;

    // Check permission — super_admin and event_admin always allowed
    const hasPermission = req.user.canManualEntry ||
      req.user.role === "super_admin" || req.user.role === "event_admin";
    if (!hasPermission) {
      return res.status(403).json({ error: "You do not have manual entry permission" });
    }

    // Find the QR pass
    const QRPass = require("../models/QRPass");
    const ScanLog = require("../models/ScanLog");
    const EntryPoint = require("../models/EntryPoint");

    const qrPass = await QRPass.findOne({ qrId: String(qrId).toUpperCase() })
      .populate({ path: "holderId", select: "name phone whatsappNumber subCategory catId sevaSlotId eventId sevaDate",
        populate: [{ path: "catId", select: "name catCode color" },
                   { path: "sevaSlotId", select: "code name time displayLabel" }] })
      .populate("eventId")
      .populate("entryPoints");

    if (!qrPass) return res.status(404).json({ error: "QR pass not found" });
    if (qrPass.status !== "active") return res.status(400).json({ error: "QR pass is not active" });
    if (blockedByEventScope(req, res, qrPass.eventId?._id || qrPass.eventId)) return;

    // Resolve entry point. Prefer the pass's own venue-entry/first entry point
    // over an arbitrary event entry point — redeeming the wrong lane would burn
    // that lane's one-time entitlement.
    let resolvedEpId = epId;
    let resolvedLabel = stationLabel || "Manual Entry";
    let resolvedEp = null;
    if (resolvedEpId) {
      if (!isObjectId(String(resolvedEpId))) {
        return res.status(400).json({ error: "Invalid epId" });
      }
      resolvedEp = await EntryPoint.findOne({
        _id: resolvedEpId,
        eventId: qrPass.eventId?._id || qrPass.eventId,
      }).select("_id name stationLabel type multiEntryAllowed redemptionGroupId eventId");
      if (!resolvedEp) {
        return res.status(400).json({ error: "Entry point does not belong to this pass's event" });
      }
    } else {
      const passEps = qrPass.entryPoints || [];
      const preferred = passEps.find((ep) => ep.type === "venue_entry") || passEps[0];
      resolvedEp = preferred
        ? await EntryPoint.findById(preferred._id).select("_id name stationLabel type multiEntryAllowed redemptionGroupId eventId")
        : await EntryPoint.findOne({ eventId: qrPass.eventId?._id || qrPass.eventId, type: "venue_entry" })
            .select("_id name stationLabel type multiEntryAllowed redemptionGroupId eventId") ||
          await EntryPoint.findOne({ eventId: qrPass.eventId?._id || qrPass.eventId })
            .select("_id name stationLabel type multiEntryAllowed redemptionGroupId eventId");
      if (resolvedEp && !stationLabel) resolvedLabel = resolvedEp.name || resolvedLabel;
    }
    if (!resolvedEp) {
      return res.status(400).json({ error: "No entry point available for this pass" });
    }
    resolvedEpId = resolvedEp._id;
    const manualVenue =
      typeof req.body.venue === "string" && req.body.venue.trim() ? req.body.venue.trim() : null;

    // Redeem through the same atomic path as a scan so the pass cannot be
    // reused (neither by a second manual entry nor by a later scan).
    const redemptionGroupEpIds = await qrService.resolveRedemptionGroup(
      resolvedEp,
      resolvedEpId,
      resolvedEp.eventId,
    );
    const redemption = await qrService.redeemQR(
      qrPass.qrId, resolvedEpId, userId, resolvedLabel, manualVenue, {}, 1,
      {
        multiEntryAllowed: resolvedEp.multiEntryAllowed,
        redemptionGroupEpIds,
        source: "manual",
      },
    );

    const scanLogBase = {
      qrId: qrPass.qrId,
      holderId: qrPass.holderId?._id || qrPass.holderId,
      epId: resolvedEpId,
      scannedBy: userId,
      stationLabel: resolvedLabel,
      venue: manualVenue,
      source: "manual",
      notes: reason ? String(reason).slice(0, 500) : "Manual entry by admin",
      deviceInfo: { ipAddress: req.ip },
    };

    if (!redemption.redeemed) {
      try {
        await ScanLog.create({ ...scanLogBase, result: "already_used" });
      } catch (e) {
        console.error("manualEntry ScanLog(already_used) write error:", e.message);
      }
      return res.status(409).json({
        success: false,
        result: "already_used",
        error: "Already marked as attended — this pass has already been used here",
        message: "Already marked as attended — this pass has already been used here",
        holderName: qrPass.holderId?.name,
        qrId: qrPass.qrId,
      });
    }

    // Create scan log with source: manual
    await ScanLog.create({ ...scanLogBase, result: "granted" });

    // Update entry point counter
    await EntryPoint.findByIdAndUpdate(resolvedEpId, { $inc: { currentCount: 1 } });

    // ── Resend the QR over WhatsApp (best-effort — never blocks the entry) ──
    let whatsappSent = false;
    let whatsappError = null;
    const holder = qrPass.holderId;
    const event = qrPass.eventId;
    const phone = holder?.phone || holder?.whatsappNumber;

    if (holder && event && phone) {
      try {
        const validFrom = holder.sevaDate || qrPass.validFrom || event.dateStart;
        const validUntil = qrPass.validUntil || event.dateEnd;

        const compactPayload = qrService.createPayload(
          { ...holder.toObject(), qrId: qrPass.qrId },
          event,
          null,
          qrPass.entryPoints,
        );
        const { image: qrImage } = await qrService.generateQRCode(compactPayload);

        const isSponsorCategory = (holder.catId?.catCode || "").toUpperCase() === "SP";
        const passDetails = {
          entryPoints: (qrPass.entryPoints || []).map((ep) => ep.name || ep.stationLabel),
          qrId: qrPass.qrId,
          validFrom: validFrom.toISOString(),
          validUntil: validUntil.toISOString(),
          venue: holder.venueName || event.venue?.[0]?.name || "",
          sevaSlot: holder.sevaSlotId || null,
          tier: holder.subCategory || "",
          isSponsor: isSponsorCategory,
        };

        await whatsappService.sendQRMessage(phone, qrImage, holder.name, event.name, passDetails);
        whatsappSent = true;

        qrPass.deliveryMethod = qrPass.deliveryMethod === "none" || !qrPass.deliveryMethod
          ? "whatsapp"
          : qrPass.deliveryMethod;
        qrPass.deliveredAt = new Date();
        qrPass.deliveryStatus = "sent";
        await qrPass.save();
      } catch (e) {
        whatsappError = e.message;
        console.error("manualEntry WhatsApp resend failed:", e.message);
      }
    }

    return res.json({
      success: true,
      message: `${holder?.name || "Holder"} marked as attended`
        + (whatsappSent ? " and QR resent on WhatsApp" : ""),
      holderName: holder?.name,
      qrId: qrPass.qrId,
      whatsappSent,
      whatsappError,
    });
  } catch (error) {
    console.error("manualEntry error:", error);
    res.status(500).json({ error: "Manual entry failed", detail: error.message });
  }
};

// ── Retry the community app push for an existing QR pass ────────────────────
// Does NOT re-issue the QR or resend WhatsApp — only retries the
// harekrishnavizag.co.in sync (register-volunteer / seva-sponsor /
// store-qr-code), and updates communityAppSync with the fresh result.
exports.retryCommunitySync = async (req, res) => {
  try {
    const { qrId } = req.params;
    const qrPass = await QRPass.findOne({ qrId: qrId.toUpperCase() })
      .populate({ path: "holderId", select: "name phone email subCategory catId sevaSlotId preacherId instruction" })
      .populate("eventId")
      .populate("catId", "name catCode communityAppSevaType");

    if (!qrPass) return res.status(404).json({ error: "QR pass not found" });

    const holder = qrPass.holderId;
    const event = qrPass.eventId;
    const category = qrPass.catId;
    const catCodeUpper = (category?.catCode || "").toUpperCase();

    let sevaSlotName = "";
    if (holder?.sevaSlotId) {
      const SevaSlot = require("../models/SevaSlot");
      const slot = await SevaSlot.findById(holder.sevaSlotId).select("name time");
      if (slot) sevaSlotName = slot.time ? `${slot.name} · ${slot.time}` : slot.name;
    }

    let result;
    let qrStoreResult = null;
    if (["SP", "DN", "INV"].includes(catCodeUpper)) {
      const preacherPhone = await resolvePreacherPhone(holder?.preacherId);
      result = await thirdPartyService.pushSevaSponsor({
        holder, event, qrPass, catCode: catCodeUpper,
        categoryName: category?.name || "",
        subCategory: holder?.subCategory || "",
        preacherPhone,
        sevaSlotName,
        instruction: holder?.instruction || "",
        holderTypeSevaType: category?.communityAppSevaType || "",
      });
      // Retry the store-qr-code leg too (see createHolder — seva-sponsor
      // alone drops extra QRs for the same phone on their side).
      qrStoreResult = await thirdPartyService.pushStoreQrCode({ holder, event, qrPass });
    } else if (catCodeUpper === "VL") {
      result = await thirdPartyService.pushStoreQrCode({ holder, event, qrPass });
    } else {
      // pushHolder needs the QR image — regenerate it from the already-signed payload
      const QRCode = require("qrcode");
      const qrImage = await QRCode.toDataURL(qrPass.payloadSigned, {
        errorCorrectionLevel: "L", margin: 2, width: 350,
        color: { dark: "#000000", light: "#FFFFFF" },
      });
      result = await thirdPartyService.pushHolder({ holder, qrPass, qrImageBase64: qrImage, event });
      if (catCodeUpper === "PR") {
        const couponResult = await thirdPartyService.pushPrasadamCoupon({ holder, event, qrPass });
        if (couponResult.success || !result.success) result = couponResult;
      }
    }

    // Top-level success reflects the PRIMARY push (seva-sponsor / store-qr-code
    // / register-volunteer as applicable) — not the secondary qrStoreSync leg,
    // which is a known separate limitation (requires the phone to already be
    // registered as a volunteer on their side) and shouldn't mask a genuine
    // sponsor-save success.
    const overallSuccess = result.success;
    const overallSkipped = result.skipped;
    qrPass.communityAppSync = {
      attempted: !!result.attempted,
      success: !!overallSuccess,
      skipped: !!overallSkipped,
      reason: result.reason || null,
      responseBody: result.responseBody || null,
      attemptedAt: new Date(),
    };
    if (qrStoreResult) {
      qrPass.communityAppSync.qrStoreSync = {
        attempted: !!qrStoreResult.attempted,
        success: !!qrStoreResult.success,
        skipped: !!qrStoreResult.skipped,
        reason: qrStoreResult.reason || null,
        responseBody: qrStoreResult.responseBody || null,
        attemptedAt: new Date(),
      };
    }
    await qrPass.save();

    return res.json({
      success: true,
      message: overallSuccess
        ? "Community app sync succeeded"
        : (overallSkipped ? "Sync skipped" : "Community app sync failed"),
      communityAppSync: qrPass.communityAppSync,
    });
  } catch (error) {
    console.error("retryCommunitySync error:", error);
    res.status(500).json({ error: "Retry failed", detail: error.message });
  }
};

// ── Bulk resend WhatsApp with a new venue — for all active Sponsor QR ────────
// passes on one event. Used when the venue changes after QRs have already
// gone out, so every sponsor gets the correct venue in a fresh message.
// POST /api/holders/events/:eventId/resend-sponsors
// Body: { newVenue: "New Venue Hall" }
exports.resendSponsorsWithNewVenue = async (req, res) => {
  try {
    const { eventId } = req.params;
    const newVenue = (req.body.newVenue || "").toString().trim();
    if (!isObjectId(eventId)) return res.status(400).json({ error: "Invalid event id" });
    if (!newVenue) {
      return res.status(400).json({ error: "newVenue is required" });
    }
    if (blockedByEventScope(req, res, eventId)) return;

    const event = await Event.findById(eventId);
    if (!event) return res.status(404).json({ error: "Event not found" });

    // A restricted account must not be able to reach WhatsApp via this bulk
    // path if it's barred from Sponsor/whatsapp at issue time.
    const sponsorType = await HolderType.findOne({ eventId, catCode: "SP" });
    if (!sponsorType) {
      return res.status(404).json({ error: "No Sponsor category configured for this event" });
    }
    const resendDenied = await checkIssuePermission(req.user, {
      catId: sponsorType._id,
      deliveryMethod: "whatsapp",
    });
    if (resendDenied) {
      return res.status(resendDenied.status).json(resendDenied.body);
    }

    const qrPasses = await QRPass.find({
      eventId,
      catId: sponsorType._id,
      status: "active",
    })
      .populate("holderId")
      .populate("entryPoints");

    const results = { total: qrPasses.length, sent: 0, failed: 0, failedList: [] };

    for (const qrPass of qrPasses) {
      const holder = qrPass.holderId;
      if (!holder || !(holder.phone || holder.whatsappNumber)) {
        results.failed++;
        results.failedList.push({ qrId: qrPass.qrId, error: "No holder/phone" });
        continue;
      }

      try {
        const validFrom = qrPass.validFrom || event.dateStart;
        const validUntil = qrPass.validUntil || event.dateEnd;

        const compactPayload = qrService.createPayload(
          { ...holder.toObject(), qrId: qrPass.qrId },
          event,
          null,
          qrPass.entryPoints,
        );
        const { image: qrImage } = await qrService.generateQRCode(compactPayload);

        let sevaSlotDetails = null;
        if (holder.sevaSlotId) {
          sevaSlotDetails = await SevaSlot.findById(holder.sevaSlotId)
            .select("code name time displayLabel").lean();
        }

        const passDetails = {
          entryPoints: qrPass.entryPoints.map((ep) => ep.name || ep.stationLabel),
          qrId: qrPass.qrId,
          validFrom: validFrom.toISOString(),
          validUntil: validUntil.toISOString(),
          // The one override this endpoint exists for — everyone gets the
          // same new venue, regardless of what was stored originally.
          venue: newVenue,
          sevaSlot: sevaSlotDetails,
          tier: holder.subCategory || "",
          isSponsor: true,
        };

        await whatsappService.sendQRMessage(
          holder.phone || holder.whatsappNumber,
          qrImage,
          holder.name,
          event.name,
          passDetails,
        );

        // Keep the holder's own venue record consistent with what was just sent.
        await Holder.findByIdAndUpdate(holder._id, { venueName: newVenue });

        results.sent++;
      } catch (e) {
        results.failed++;
        results.failedList.push({ qrId: qrPass.qrId, name: holder.name, error: e.message });
      }
    }

    return res.json({
      success: true,
      message: `Resent ${results.sent} of ${results.total} sponsor QR codes with venue "${newVenue}"`,
      ...results,
    });
  } catch (error) {
    console.error("resendSponsorsWithNewVenue error:", error);
    res.status(500).json({ error: "Bulk resend failed", detail: error.message });
  }
};

// ── Bulk resend WhatsApp with per-sponsor new venue, via uploaded file ───────
// POST /api/holders/events/:eventId/resend-sponsors-bulk
// multipart/form-data: file (CSV/XLSX with "Phone Number" + "Venue" columns)
//
// Each row's Venue is sent ONLY to that row's phone number, using their
// existing active Sponsor QR pass on this event — for when different
// sponsors are moving to different venues, not a single blanket change.
exports.resendSponsorsBulkFile = async (req, res) => {
  if (!req.file) {
    return res.status(400).json({ error: "No file uploaded" });
  }
  const filePath = req.file.path;
  try {
    const { eventId } = req.params;
    if (!isObjectId(eventId)) {
      try { fs.unlinkSync(filePath); } catch (_) {}
      return res.status(400).json({ error: "Invalid event id" });
    }
    if (blockedByEventScope(req, res, eventId)) {
      try { fs.unlinkSync(filePath); } catch (_) {}
      return;
    }

    const event = await Event.findById(eventId);
    if (!event) return res.status(404).json({ error: "Event not found" });

    const sponsorType = await HolderType.findOne({ eventId, catCode: "SP" });
    if (!sponsorType) {
      return res.status(404).json({ error: "No Sponsor category configured for this event" });
    }

    const resendDenied = await checkIssuePermission(req.user, {
      catId: sponsorType._id,
      deliveryMethod: "whatsapp",
    });
    if (resendDenied) {
      return res.status(resendDenied.status).json(resendDenied.body);
    }

    const fileExt = path.extname(req.file.originalname).toLowerCase();
    let records = [];
    if (fileExt === ".csv") {
      records = await parseCSV(filePath);
    } else if ([".xlsx", ".xls"].includes(fileExt)) {
      records = parseExcel(filePath);
    } else {
      return res.status(400).json({ error: "Unsupported file type. Use CSV or Excel." });
    }

    const results = {
      total: records.length,
      sent: 0,
      failed: 0,
      failedList: [],       // { phone, venue, error }
      notFoundList: [],     // { phone, venue } — no matching active Sponsor QR on this event
    };

    for (const record of records) {
      const rawPhone = (
        record["Phone Number"] || record["phone number"] || record.Phone || record.phone || ""
      ).toString().trim();
      const rowVenue = (record.Venue || record.venue || "").toString().trim();
      const rowDate = parseSheetDate(record.Date || record.date); // optional
      const normPhone = normalisePhone(rawPhone) || rawPhone;

      if (!normPhone || !rowVenue) {
        results.failed++;
        results.failedList.push({ phone: rawPhone, venue: rowVenue, error: "Missing phone or venue" });
        continue;
      }

      const holder = await Holder.findOne({
        eventId,
        catId: sponsorType._id,
        phone: normPhone,
      });
      const qrPass = holder
        ? await QRPass.findOne({ holderId: holder._id, eventId, status: "active" })
            .populate("entryPoints")
        : null;

      if (!holder || !qrPass) {
        results.notFoundList.push({ phone: rawPhone, venue: rowVenue });
        continue;
      }

      try {
        // Date column is optional here — if the row provides one, it
        // overrides; otherwise keep whatever the pass already had (falling
        // back further to the holder's own sevaDate, then the event start).
        const validFrom = rowDate || qrPass.validFrom || holder.sevaDate || event.dateStart;
        const validUntil = qrPass.validUntil || event.dateEnd;

        const compactPayload = qrService.createPayload(
          { ...holder.toObject(), qrId: qrPass.qrId },
          event,
          null,
          qrPass.entryPoints,
        );
        const { image: qrImage } = await qrService.generateQRCode(compactPayload);

        let sevaSlotDetails = null;
        if (holder.sevaSlotId) {
          sevaSlotDetails = await SevaSlot.findById(holder.sevaSlotId)
            .select("code name time displayLabel").lean();
        }

        const passDetails = {
          entryPoints: qrPass.entryPoints.map((ep) => ep.name || ep.stationLabel),
          qrId: qrPass.qrId,
          validFrom: validFrom.toISOString(),
          validUntil: validUntil.toISOString(),
          venue: rowVenue, // this row's own venue — not a shared value
          sevaSlot: sevaSlotDetails,
          tier: holder.subCategory || "",
          isSponsor: true,
        };

        await whatsappService.sendQRMessage(
          holder.phone || holder.whatsappNumber,
          qrImage,
          holder.name,
          event.name,
          passDetails,
        );

        const holderUpdate = { venueName: rowVenue };
        if (rowDate) holderUpdate.sevaDate = rowDate;
        await Holder.findByIdAndUpdate(holder._id, holderUpdate);
        if (rowDate) {
          await QRPass.findByIdAndUpdate(qrPass._id, { validFrom: rowDate });
        }

        results.sent++;
      } catch (e) {
        results.failed++;
        results.failedList.push({ phone: rawPhone, venue: rowVenue, name: holder.name, error: e.message });
      }
    }

    try { fs.unlinkSync(filePath); } catch (_) {}

    return res.json({
      success: true,
      message: `Resent ${results.sent} of ${results.total} rows — ${results.notFoundList.length} phone(s) had no matching active Sponsor QR on this event`,
      ...results,
    });
  } catch (error) {
    try { fs.unlinkSync(filePath); } catch (_) {}
    console.error("resendSponsorsBulkFile error:", error);
    res.status(500).json({ error: "Bulk resend failed", detail: error.message });
  }
};

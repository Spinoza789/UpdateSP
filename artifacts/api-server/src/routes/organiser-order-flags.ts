import { Router, type IRouter } from "express";
import { and, eq, isNull } from "drizzle-orm";
import { db, groupBuysTable, ordersTable } from "@workspace/db";
import { requireOrganiser } from "../middleware/require-organiser";

const router: IRouter = Router();
export const MAX_FLAG_NOTE_LENGTH = 500;

// POST /api/organiser/group-buys/:gbId/orders/:orderId/flag
// An organiser's own "come back to this" marker. It changes nothing about the order's
// items, money, payment or fulfilment, and the customer never sees it.
router.post("/organiser/group-buys/:gbId/orders/:orderId/flag", requireOrganiser, async (req, res) => {
  const gbId = String(req.params.gbId), orderId = String(req.params.orderId);
  const { flagged, note } = (req.body ?? {}) as { flagged?: unknown; note?: unknown };
  if (typeof flagged !== "boolean") { res.status(400).json({ error: "flagged must be true or false" }); return; }
  if (note !== undefined && note !== null && typeof note !== "string") { res.status(400).json({ error: "note must be text" }); return; }
  const cleanNote = typeof note === "string" ? note.trim() : "";
  if (cleanNote.length > MAX_FLAG_NOTE_LENGTH) {
    res.status(400).json({ error: `Keep the flag note under ${MAX_FLAG_NOTE_LENGTH} characters.` }); return;
  }
  const actor = req.organiser!;
  if (actor.isAdmin && actor.adminGbId !== gbId) {
    res.status(403).json({ error: "This Admin session is scoped to a different group buy." }); return;
  }
  try {
    const [group] = await db.select({ id: groupBuysTable.id }).from(groupBuysTable).where(
      actor.isAdmin ? eq(groupBuysTable.id, gbId) : and(eq(groupBuysTable.id, gbId), eq(groupBuysTable.organiserId, actor.telegramUsername)));
    if (!group) { res.status(404).json({ error: "Group buy not found" }); return; }
    const [existing] = await db.select({ flaggedAt: ordersTable.organiserFlaggedAt }).from(ordersTable)
      .where(and(eq(ordersTable.id, orderId), eq(ordersTable.groupBuyId, gbId), isNull(ordersTable.deletedAt)));
    if (!existing) { res.status(404).json({ error: "Order not found" }); return; }
    // Keep the original flag time when only the note changes.
    const [saved] = await db.update(ordersTable).set(flagged
      ? { organiserFlaggedAt: existing.flaggedAt ?? new Date(), organiserFlagNote: cleanNote || null }
      : { organiserFlaggedAt: null, organiserFlagNote: null })
      .where(and(eq(ordersTable.id, orderId), eq(ordersTable.groupBuyId, gbId), isNull(ordersTable.deletedAt)))
      .returning({ flaggedAt: ordersTable.organiserFlaggedAt, flagNote: ordersTable.organiserFlagNote });
    if (!saved) { res.status(404).json({ error: "Order not found" }); return; }
    res.json({ ok: true, flagged: saved.flaggedAt !== null, flaggedAt: saved.flaggedAt, flagNote: saved.flagNote });
  } catch (error) {
    console.error("[organiser-order-flags]", error instanceof Error ? error.message : "Flag update failed");
    res.status(500).json({ error: "The flag could not be saved. Please retry." });
  }
});

export default router;

import { Router, type Request, type Response } from "express";
import { z } from "zod";
import type { Db } from "@paperclipai/db";
import { validate } from "../middleware/validate.js";
import { assertCompanyAccess, getActorInfo } from "./authz.js";
import { approvalService, inboxDismissalService, logActivity } from "../services/index.js";

const ITEM_KEY_RE = /^(approval|join|run|attention):.+$/;
const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
// Never "pending": nobody can hide an open decision from another user.
const DECIDED_STATUSES = new Set(["approved", "rejected", "revision_requested"]);

const inboxDismissalSchema = z.object({
  itemKey: z.string().trim().min(1).regex(ITEM_KEY_RE, "Unsupported inbox item key"),
  kind: z.enum(["dismiss", "snooze"]).default("dismiss"),
  snoozedUntil: z.string().trim().optional(),
  // Dismiss on behalf of whoever decided the approval. Integrations use their own
  // board key, so without this their cleanup only touches their own inbox.
  forDecider: z.boolean().optional(),
}).superRefine((value, ctx) => {
  if (value.forDecider && (value.kind !== "dismiss" || !value.itemKey.startsWith("approval:"))) {
    ctx.addIssue({ code: z.ZodIssueCode.custom, path: ["forDecider"], message: "forDecider only applies to approval dismissals" });
  }
  if (value.kind === "dismiss") {
    if (value.snoozedUntil != null) {
      ctx.addIssue({ code: z.ZodIssueCode.custom, path: ["snoozedUntil"], message: "Dismissals must not include snoozedUntil" });
    }
    return;
  }

  if (!value.snoozedUntil) {
    ctx.addIssue({ code: z.ZodIssueCode.custom, path: ["snoozedUntil"], message: "Snooze requires snoozedUntil" });
    return;
  }
  const timestamp = new Date(value.snoozedUntil).getTime();
  if (!Number.isFinite(timestamp)) {
    ctx.addIssue({ code: z.ZodIssueCode.custom, path: ["snoozedUntil"], message: "snoozedUntil must be an ISO timestamp" });
    return;
  }
  if (timestamp <= Date.now()) {
    ctx.addIssue({ code: z.ZodIssueCode.custom, path: ["snoozedUntil"], message: "snoozedUntil must be in the future" });
  }
});

function requireBoardUser(req: Request, res: Response) {
  if (req.actor.type !== "board") {
    res.status(403).json({ error: "Board authentication required" });
    return null;
  }
  if (!req.actor.userId) {
    res.status(403).json({ error: "Board user context required" });
    return null;
  }
  return req.actor.userId;
}

export function inboxDismissalRoutes(db: Db) {
  const router = Router();
  const svc = inboxDismissalService(db);
  const approvals = approvalService(db);

  async function deciderOf(companyId: string, itemKey: string) {
    const approvalId = itemKey.slice("approval:".length);
    if (!UUID_RE.test(approvalId)) return null;
    const approval = await approvals.getById(approvalId);
    if (!approval || approval.companyId !== companyId || !DECIDED_STATUSES.has(approval.status)) return null;
    return approval.decidedByUserId;
  }

  router.get("/companies/:companyId/inbox-dismissals", async (req, res) => {
    const companyId = req.params.companyId as string;
    assertCompanyAccess(req, companyId);
    const userId = requireBoardUser(req, res);
    if (!userId) return;

    const dismissals = await svc.list(companyId, userId);
    res.json(dismissals);
  });

  router.post(
    "/companies/:companyId/inbox-dismissals",
    validate(inboxDismissalSchema),
    async (req, res) => {
      const companyId = req.params.companyId as string;
      assertCompanyAccess(req, companyId);
      const actorUserId = requireBoardUser(req, res);
      if (!actorUserId) return;
      const userId = req.body.forDecider ? await deciderOf(companyId, req.body.itemKey) : actorUserId;
      if (!userId) {
        res.status(422).json({ error: "Approval has no decider" });
        return;
      }

      const dismissal = req.body.kind === "snooze"
        ? await svc.snooze(companyId, userId, req.body.itemKey, new Date(req.body.snoozedUntil))
        : await svc.dismiss(companyId, userId, req.body.itemKey, new Date());
      const actor = getActorInfo(req);
      await logActivity(db, {
        companyId,
        actorType: actor.actorType,
        actorId: actor.actorId,
        agentId: actor.agentId,
        runId: actor.runId,
        agentApiKeyId: actor.agentApiKeyId,
        action: dismissal.kind === "snooze" ? "inbox.snoozed" : "inbox.dismissed",
        entityType: "company",
        entityId: companyId,
        details: {
          userId,
          itemKey: dismissal.itemKey,
          kind: dismissal.kind,
          dismissedAt: dismissal.dismissedAt,
          snoozedUntil: dismissal.snoozedUntil,
        },
      });

      res.status(201).json(dismissal);
    },
  );

  router.delete("/companies/:companyId/inbox-dismissals/:itemKey", async (req, res) => {
    const companyId = req.params.companyId as string;
    assertCompanyAccess(req, companyId);
    const userId = requireBoardUser(req, res);
    if (!userId) return;

    const itemKey = req.params.itemKey as string;
    if (!ITEM_KEY_RE.test(itemKey)) {
      res.status(400).json({ error: "Unsupported inbox item key" });
      return;
    }

    const restored = await svc.restore(companyId, userId, itemKey);
    if (restored) {
      const actor = getActorInfo(req);
      await logActivity(db, {
        companyId,
        actorType: actor.actorType,
        actorId: actor.actorId,
        agentId: actor.agentId,
        runId: actor.runId,
        agentApiKeyId: actor.agentApiKeyId,
        action: "inbox.restored",
        entityType: "company",
        entityId: companyId,
        details: {
          userId,
          itemKey: restored.itemKey,
          kind: restored.kind,
          dismissedAt: restored.dismissedAt,
          snoozedUntil: restored.snoozedUntil,
        },
      });
    }

    res.status(204).send();
  });

  return router;
}

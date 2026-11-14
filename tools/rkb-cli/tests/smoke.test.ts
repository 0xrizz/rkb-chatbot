import { expect, test } from "bun:test";
import {
  TicketStatus,
  TicketFrontmatter,
  DraftSpecFrontmatter,
  LivingSpecFrontmatter,
  DossierFrontmatter,
  JsonEnvelope,
} from "../src/types";

test("smoke test: domain types are valid", () => {
  const status: TicketStatus = "ready-for-agent";
  expect(status).toBe("ready-for-agent");
});

test("smoke test: frontmatter interfaces can be typed and instantiated", () => {
  const ticket: TicketFrontmatter = {
    ticket_id: "BOT-01-scaffold",
    parent_feature: "rkb-agent-cli-tooling",
    status: "ready-for-agent",
    type: "tracer-bullet",
    blocked_by: [],
  };
  expect(ticket.ticket_id).toBe("BOT-01-scaffold");

  const draft: DraftSpecFrontmatter = {
    title: "Draft Spec",
    feature_slug: "test-feature",
    bounded_context: "cli",
    status: "draft",
    author: "Agent",
    created_date: "2026-11-14",
    target_tracer_bullet: "Tracer Bullet #1",
  };
  expect(draft.status).toBe("draft");

  const living: LivingSpecFrontmatter = {
    title: "Living Spec",
    feature_slug: "test-feature",
    bounded_context: "cli",
    status: "living",
    version: "1.0.0",
    verified_commit: "abc1234",
    last_updated: "2026-11-14",
  };
  expect(living.status).toBe("living");

  const dossier: DossierFrontmatter = {
    dossier_id: "RSH-test",
    feature_slug: "test-feature",
    status: "approved",
    synthesized_by: "Agent",
    date: "2026-11-14",
  };
  expect(dossier.dossier_id).toBe("RSH-test");

  const okEnvelope: JsonEnvelope<{ count: number }> = {
    success: true,
    data: { count: 1 },
  };
  expect(okEnvelope.success).toBe(true);

  const errEnvelope: JsonEnvelope<never> = {
    success: false,
    error: {
      code: "ERR_NOT_FOUND",
      message: "Resource not found",
    },
  };
  expect(errEnvelope.success).toBe(false);
});

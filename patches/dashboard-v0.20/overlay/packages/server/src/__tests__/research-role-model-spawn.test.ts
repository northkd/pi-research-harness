import { expect, it } from "vitest";
import { normalizeResearchSessionProvenance } from "@blackbelt-technology/pi-dashboard-shared/research-session.js";
import { loadResearchModelPolicy, resolveRoleModel } from "../res-workflow/research-session-service.mjs";
import { buildHeadlessArgs, buildInteractivePiArgs } from "../spawn-process/process-manager.js";

it("passes the policy model as one Pi argument and preserves it in session provenance", () => {
  const result = resolveRoleModel("research-theory", loadResearchModelPolicy());
  const model = "cliproxy/gpt-6.2-astra(xhigh)[1m]";
  expect(result).toEqual({ model, modelTier: "intelligence" });
  expect(buildHeadlessArgs({ model })).toEqual(["--mode", "rpc", "--model", model]);
  expect(buildInteractivePiArgs({ model })).toEqual(["--model", model]);
  const provenance = normalizeResearchSessionProvenance({
    schema: "pi-research-session.v1", creatorAgent: "research_session", creatorSessionId: "main", parentSessionId: "main",
    role: "research-theory", task: "Synthetic derivation", stage: "1-idea", readOnly: true,
    charterHash: "sha256:" + "a".repeat(64), adoptionId: "adopt-" + "b".repeat(24), workflowCwd: "/synthetic/workspace",
    spawnToken: "synthetic-launch-ref", createdAt: "2026-11-28T00:00:00.000Z", origin: "research_session", relation: "dispatch",
    requestedModel: result?.model, modelTier: result?.modelTier,
  });
  expect(provenance).toMatchObject({ requestedModel: model, modelTier: "intelligence", readOnly: true });
});

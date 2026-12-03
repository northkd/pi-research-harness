import { Agent } from "@earendil-works/pi-agent-core";
import { createAssistantMessageEventStream } from "@earendil-works/pi-ai";
import { vi } from "vitest";

// Exercise the installed SDK with a local provider that can only answer from the supplied input.
export function adoptionModel(model: { provider: string; id: string }) {
  const physical = { ...model, api: "openai-completions", baseUrl: "https://fixture.invalid", reasoning: false, input: ["text"], contextWindow: 64000, maxTokens: 4096 };
  const stream = vi.fn(async function* (_model: unknown, context: any) {
    const input = JSON.parse(context.messages.find((message: { role: string }) => message.role === "user").content[0].text);
    const sourceId = input.sources?.[0]?.id ?? input.summaries?.[0].sourceIds[0];
    const read = !input.kind && !context.messages.some((m: { role: string }) => m.role === "toolResult");
    const proposal = { summary: "Unverified import", objective: "Check the selected evidence", successCriteria: ["Independent evidence"],
      unresolved: ["Result not verified"], items: [{ text: "Historical lead", sourceIds: [sourceId] }] };
    const output = ["batch", "merge"].includes(input.kind) ? { summary: "Fixture evidence", sourceIds: [sourceId] } : proposal;
    const content = read ? [{ type: "toolCall", id: "read-fixture", name: "read_source", arguments: { sourceId, offsetBytes: 0, limitBytes: 4096 } }]
      : [{ type: "text", text: JSON.stringify(output) }];
    const stopReason = read ? "toolUse" : "stop";
    yield { type: "done", reason: stopReason, message: { role: "assistant", provider: model.provider, model: model.id,
      api: physical.api, timestamp: Date.now(), content, stopReason,
      usage: { input: 1, output: 1, cacheRead: 0, cacheWrite: 0, totalTokens: 2,
        cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } } } };
  });
  const resolved = { ...physical, model: physical, fingerprint: "configuration-one",
    loadAgentFactory: async () => ({ createAgent: (options: unknown) => new Agent(options as ConstructorParameters<typeof Agent>[0]), createEventStream: createAssistantMessageEventStream }),
    runtime: { getModels: () => [], getPhysicalModel: () => undefined, checkAuth: async () => true, streamSimple: stream } };
  return { stream, resolved };
}

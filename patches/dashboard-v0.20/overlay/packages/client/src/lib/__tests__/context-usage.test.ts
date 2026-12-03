import { describe, it, expect } from "vitest";
import { buildContextUsageMap, reconcileContextUsage } from "../context-usage.js";
import type { ContextUsageInfo } from "../../components/session/SessionList.js";

describe("buildContextUsageMap", () => {
  it("keeps live tokens and uses the larger configured session window", () => {
    const states = new Map([["s1", { contextUsage: { tokens: 282086, contextWindow: 200000 } }]]);
    const sessions = new Map([["s1", { contextTokens: 999, contextWindow: 500000 }]]);
    const usage = buildContextUsageMap(states, sessions).get("s1")!;
    expect(usage).toEqual({ tokens: 282086, contextWindow: 500000 });
    expect(Math.round(usage.tokens! / usage.contextWindow * 100)).toBe(56);
  });

  it("uses the live event-reducer value when present", () => {
    const states = new Map([["s1", { contextUsage: { tokens: 5000, contextWindow: 200000 } }]]);
    const sessions = new Map([["s1", { contextTokens: 999, contextWindow: 999 }]]);
    const map = buildContextUsageMap(states, sessions);
    expect(map.get("s1")).toEqual({ tokens: 5000, contextWindow: 200000 });
  });

  it("falls back to persisted contextTokens + contextWindow when no live value", () => {
    // Header must show the same filled bar as the card before any live turn.
    const states = new Map<string, { contextUsage?: ContextUsageInfo }>([["s1", {}]]);
    const sessions = new Map([["s1", { contextTokens: 42000, contextWindow: 256000 }]]);
    const map = buildContextUsageMap(states, sessions);
    expect(map.get("s1")).toEqual({ tokens: 42000, contextWindow: 256000 });
  });

  it("omits sessions with neither live nor persisted usage", () => {
    const states = new Map<string, { contextUsage?: ContextUsageInfo }>([["s1", {}]]);
    const sessions = new Map([["s1", {}]]);
    const map = buildContextUsageMap(states, sessions);
    expect(map.has("s1")).toBe(false);
  });

  it("treats persisted contextTokens of 0 as valid (tokens=0, not omitted)", () => {
    const states = new Map<string, { contextUsage?: ContextUsageInfo }>();
    const sessions = new Map([["s1", { contextTokens: 0, contextWindow: 256000 }]]);
    const map = buildContextUsageMap(states, sessions);
    expect(map.get("s1")).toEqual({ tokens: 0, contextWindow: 256000 });
  });
});

describe("reconcileContextUsage", () => {
  it("reconciles the active model window while preserving token and compaction metadata", () => {
    const usage: ContextUsageInfo = { tokens: 282086, contextWindow: 200000, compaction: { reason: "manual", preCompactionTokens: 300000 } };
    expect(reconcileContextUsage(usage, 256000, 500000)).toEqual({ ...usage, contextWindow: 500000 });
    expect(usage.contextWindow).toBe(200000);
  });

  it("ignores invalid or smaller windows and preserves the existing object", () => {
    const usage = { tokens: 0, contextWindow: 500000 };
    expect(reconcileContextUsage(usage, undefined, NaN, Infinity, -1, 0, 200000)).toBe(usage);
  });

  it("uses a valid configured window when the live denominator is invalid", () => {
    const usage = { tokens: 282086, contextWindow: NaN };
    expect(reconcileContextUsage(usage)).toBe(usage);
    expect(reconcileContextUsage(usage, 500000)).toEqual({ tokens: 282086, contextWindow: 500000 });
  });
});

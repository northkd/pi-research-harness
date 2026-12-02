import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { EventEmitter } from "node:events";
import type { ChildProcess } from "node:child_process";
import { afterEach, describe, expect, it, vi } from "vitest";
import { sessionFlagsToArgv } from "@blackbelt-technology/pi-dashboard-shared/platform/spawn-mechanism.js";
import { writeSessionMeta } from "@blackbelt-technology/pi-dashboard-shared/session-meta.js";
import { createResearchSessionResumer } from "../routes/res-workflow-research-session-routes.js";
import { createMemorySessionManager } from "../session/memory-session-manager.js";
import { createPendingResumeIntentRegistry } from "../pending/pending-resume-intent-registry.js";
import type { SessionOptions, SpawnResult } from "../spawn-process/process-manager.js";

const roots: string[] = [];
afterEach(() => { vi.useRealTimers(); for (const root of roots.splice(0)) fs.rmSync(root, { recursive: true, force: true }); });

function fixture() {
  const cwd = fs.mkdtempSync(path.join(os.tmpdir(), "research-resume-"));
  roots.push(cwd);
  const sessionFile = path.join(cwd, "worker.jsonl");
  fs.writeFileSync(sessionFile, JSON.stringify({ type: "session", id: "worker", cwd }) + "\n");
  const sessionManager = createMemorySessionManager();
  const pendingResumeIntents = createPendingResumeIntentRegistry();
  const spawn = vi.fn(async (_cwd: string, _options: SessionOptions): Promise<SpawnResult> => ({ success: true, message: "spawned", spawnToken: "original-token" }));
  const onSpawnResult = vi.fn();
  const isProcessGone = vi.fn(() => true);
  const findLiveSessionBySessionFile = vi.fn(() => undefined as string | undefined);
  const resume = createResearchSessionResumer({ sessionManager, pendingResumeIntents, spawn,
    spawnStrategy: () => "headless", registrationTimeoutMs: () => 30_000,
    onSpawnResult, isProcessGone, findLiveSessionBySessionFile });
  const session = { id: "worker", cwd, sessionFile };
  return { session, resume, spawn, sessionManager, pendingResumeIntents, onSpawnResult, isProcessGone, findLiveSessionBySessionFile };
}

describe("research dispatch session resume", () => {
  it("continues the original transcript and correlation token through the actual argv builder", async () => {
    const f = fixture();
    await expect(f.resume(f.session, { spawnToken: "original-token" })).resolves.toMatchObject({ success: true });
    expect(f.spawn).toHaveBeenCalledWith(f.session.cwd, {
      mode: "continue", sessionFile: f.session.sessionFile, strategy: "headless", spawnToken: "original-token",
    });
    const options = f.spawn.mock.calls[0][1];
    expect(sessionFlagsToArgv(options)).toEqual(["--session", f.session.sessionFile]);
    expect(f.onSpawnResult).toHaveBeenCalledTimes(1);
    expect(f.onSpawnResult).toHaveBeenCalledWith(f.session.cwd, expect.objectContaining({ success: true }), "headless", 30_000);
    expect(f.pendingResumeIntents.consume("worker")).toBe("front");
  });

  it("restores archived plugin references before registration can overwrite the sidecar", async () => {
    const f = fixture();
    const provenance = {
      schema: "pi-research-session.v1", parentSessionId: "parent", creatorSessionId: "parent", creatorAgent: "research_session",
      role: "researcher", task: "Verify original assignment", stage: "3-review", charterHash: `sha256:${"a".repeat(64)}`,
      adoptionId: `adopt-${"a".repeat(24)}`, workflowCwd: f.session.cwd, spawnToken: "original-token",
      createdAt: "2026-12-01T00:00:00.000Z", origin: "research_session", relation: "dispatch",
    };
    const pluginRefs = { "res-workflow": { resWorkflow: { canonicalCwd: f.session.cwd, joinedAt: "2026-12-01T00:00:00.000Z", via: "spawn" }, researchSession: provenance } };
    writeSessionMeta(f.session.sessionFile, { cwd: f.session.cwd, status: "idle", pluginRefs });
    await f.resume(f.session, { spawnToken: "original-token" });
    expect(f.sessionManager.get("worker")?.pluginRefs).toEqual(pluginRefs);
    expect(f.sessionManager.get("worker")?.status).toBe("ended");
    f.sessionManager.register({ ...f.session, source: "dashboard" });
    expect(f.sessionManager.get("worker")?.pluginRefs).toEqual(pluginRefs);
    expect(f.sessionManager.get("worker")?.resWorkflow).toEqual(pluginRefs["res-workflow"].resWorkflow);
    expect(f.sessionManager.get("worker")?.researchSession).toEqual(provenance);
    expect(f.sessionManager.get("worker")?.resuming).toBeUndefined();
  });

  it("refuses a live bridge or keeper and a transcript served by another session", async () => {
    const f = fixture();
    f.isProcessGone.mockReturnValue(false);
    await expect(f.resume(f.session)).resolves.toMatchObject({ success: false, message: "Session is still running" });
    f.isProcessGone.mockReturnValue(true);
    f.findLiveSessionBySessionFile.mockReturnValue("other-worker");
    await expect(f.resume(f.session)).resolves.toMatchObject({ success: false, message: "Session file already has a live worker" });
    expect(f.spawn).not.toHaveBeenCalled();
    expect(f.pendingResumeIntents.size()).toBe(0);
  });

  it("refuses another resume while the original launch awaits registration", async () => {
    const f = fixture();
    await f.resume(f.session);
    await expect(f.resume(f.session)).resolves.toMatchObject({ success: false, message: "Session is already being resumed" });
    expect(f.spawn).toHaveBeenCalledTimes(1);
  });

  it("allows retry after an accepted keeper exits before native registration", async () => {
    const f = fixture();
    const process = new EventEmitter() as ChildProcess;
    f.spawn.mockResolvedValue({ success: true, message: "spawned", process });
    await f.resume(f.session);
    process.emit("exit", 1);
    expect(f.sessionManager.get("worker")?.resuming).toBe(false);
    expect(f.pendingResumeIntents.size()).toBe(0);
    await expect(f.resume(f.session)).resolves.toMatchObject({ success: true });
    expect(f.spawn).toHaveBeenCalledTimes(2);
  });

  it("retains launch success when post-spawn tracking fails", async () => {
    const f = fixture();
    f.onSpawnResult.mockImplementation(() => { throw new Error("registry unavailable"); });
    await expect(f.resume(f.session)).resolves.toMatchObject({ success: true });
    expect(f.sessionManager.get("worker")?.resuming).toBe(true);
    expect(f.pendingResumeIntents.consume("worker")).toBe("front");
  });

  it("clears an unregistered launch without a process handle after the watchdog window", async () => {
    vi.useFakeTimers();
    const f = fixture();
    await f.resume(f.session);
    await vi.advanceTimersByTimeAsync(30_000);
    expect(f.sessionManager.get("worker")?.resuming).toBe(false);
    expect(f.pendingResumeIntents.size()).toBe(0);
    await expect(f.resume(f.session)).resolves.toMatchObject({ success: true });
    expect(f.spawn).toHaveBeenCalledTimes(2);
  });

  it("keeps a newer attempt when the timed-out keeper later exits and preserves live registration", async () => {
    vi.useFakeTimers();
    const f = fixture();
    const oldProcess = new EventEmitter() as ChildProcess;
    f.spawn.mockResolvedValueOnce({ success: true, message: "spawned", process: oldProcess });
    await f.resume(f.session);
    await vi.advanceTimersByTimeAsync(30_000);
    await f.resume(f.session);
    oldProcess.emit("exit", 1);
    expect(f.sessionManager.get("worker")?.resuming).toBe(true);
    f.sessionManager.register({ ...f.session, source: "dashboard" });
    await vi.advanceTimersByTimeAsync(30_000);
    expect(f.sessionManager.get("worker")?.status).toBe("active");
    expect(f.pendingResumeIntents.consume("worker")).toBe("front");
  });

  it.each(["failure", "exception"])("cleans placement and resuming state after spawn %s", async outcome => {
    const f = fixture();
    if (outcome === "failure") f.spawn.mockResolvedValue({ success: false, message: "spawn failed", spawnToken: "original-token" });
    else f.spawn.mockRejectedValue(new Error("spawn failed"));
    if (outcome === "failure") await expect(f.resume(f.session)).resolves.toMatchObject({ success: false });
    else await expect(f.resume(f.session)).rejects.toThrow("spawn failed");
    expect(f.pendingResumeIntents.size()).toBe(0);
    expect(f.sessionManager.get("worker")?.resuming).toBe(false);
    expect(f.onSpawnResult).not.toHaveBeenCalled();
  });
});

/**
 * Pendle sandbox isolation provider for OMP.
 *
 * Delegates filesystem isolation to the `pendle task` CLI, which manages
 * the full bead lifecycle: create bead → boot sandbox → track state →
 * close bead → destroy sandbox.
 *
 * When OMP's `task.isolation.mode` is `"pendle"`, this provider is used
 * instead of the native PAL-backed isolation.
 *
 * Usage in .omp.json:
 *   { "task.isolation.mode": "pendle" }
 *
 * Or per-task:
 *   task({ agent: "worker", tasks: [{ id: "fix", isolated: true, ... }] })
 */
import { execFileSync } from "node:child_process";
import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { homedir, tmpdir } from "node:os";
import type { IsoBackendKind } from "@oh-my-pi/pi-natives";
import { logger } from "@oh-my-pi/pi-utils";
import type {
  IsolationHandle,
  WorktreeBaseline,
  DeltaPatchResult,
  NestedRepoPatch,
} from "./worktree";

// ── Types ──────────────────────────────────────────────────────────────

export interface PendleUpResult {
  bead_id: string;
  sandbox_id: string;
  workspace: string;
  local: boolean;
  phase: string;
}

let _pendlePath: string | null = null;
let _pendlePathResolved = false;

function pendlePath(): string {
  if (!_pendlePathResolved) {
    _pendlePathResolved = true;
    try {
      _pendlePath = execFileSync("which", ["pendle"], { encoding: "utf-8" }).trim();
    } catch {
      _pendlePath = join(homedir(), ".local", "bin", "pendle");
    }
  }
  return _pendlePath;
}

function isPendleAvailable(): boolean {
  try {
    execFileSync(pendlePath(), ["--help"], { encoding: "utf-8", stdio: "pipe" });
    return true;
  } catch {
    return false;
  }
}

// ── Public API ─────────────────────────────────────────────────────────

/**
 * Create a pendle-managed sandbox and return an `IsolationHandle` that
 * looks like a native isolation handle to the rest of OMP.
 *
 * @param taskId - Unique identifier for this task (used as bead title)
 * @param cwd    - Working directory to isolate
 */
export async function ensurePendleIsolation(
  taskId: string,
  cwd: string,
): Promise<IsolationHandle> {
  const bin = pendlePath();

  logger.info("pendle isolation: starting", { taskId, cwd });

  // Phase 1: Create bead + boot local sandbox
  const upResult = spawnPendleUp(taskId, cwd);
  const { bead_id, workspace } = upResult;
  const stateFile = pendleStateFile(bead_id);

  // Phase 2: Write state file so the down handler knows what to clean up
  writeFileSync(stateFile, JSON.stringify(upResult), "utf-8");

  logger.info("pendle isolation: ready", {
    bead_id,
    workspace,
    taskId,
  });

  return {
    mergedDir: workspace,
    backend: "pendle" as unknown as IsoBackendKind,
    fellBack: false,
    fallbackReason: null,
    /** Pendle bead ID for cleanup. Stored for pendle-specific teardown. */
    beadId: bead_id,
  } as IsolationHandle & { beadId: string };
}

/**
 * Clean up a pendle sandbox after subagent exit.
 *
 * @param handle - The handle returned by `ensurePendleIsolation`
 * @param exitCode - Subagent exit code (0 = success)
 * @param outputPath - Optional path to subagent output file for diff capture
 */
export async function cleanupPendleIsolation(
  handle: IsolationHandle & { beadId?: string },
  exitCode: number,
  notes?: string,
): Promise<void> {
  const beadId = handle.beadId;
  if (!beadId) {
    logger.warn("pendle isolation: no bead_id on handle — can't cleanup");
    return;
  }

  logger.info("pendle isolation: cleaning up", { beadId, exitCode });

  try {
    if (exitCode === 0) {
      // Success: finish the bead (close as completed)
      spawnPendle("finish", beadId, ["--attach-diff"]);
    } else {
      // Failure: closeout with failure reason, then down
      spawnPendle("closeout", beadId, ["--failed", ...(notes ? ["--notes", notes] : [])]);
    }
  } catch (err) {
    logger.warn("pendle isolation: finish/closeout failed", {
      beadId,
      error: err instanceof Error ? err.message : String(err),
    });
  }

  // Phase 3: Always destroy the sandbox
  try {
    spawnPendle("down", beadId, ["--yes"]);
    logger.info("pendle isolation: sandbox destroyed", { beadId });
  } catch (err) {
    logger.warn("pendle isolation: down failed (may already be cleaned up)", {
      beadId,
      error: err instanceof Error ? err.message : String(err),
    });
  }
}

/**
 * Write a subagent progress note to a bead.
 */
export function pendleNote(beadId: string, message: string): void {
  try {
    spawnPendle("note", beadId, ["--message", message]);
  } catch (err) {
    logger.warn("pendle note failed", {
      beadId,
      error: err instanceof Error ? err.message : String(err),
    });
  }
}

// ── Internal helpers ───────────────────────────────────────────────────

function pendleStateFile(beadId: string): string {
  return join(homedir(), ".pendle", "task-state", `${beadId}.json`);
}

function spawnPendleUp(taskId: string, cwd: string): PendleUpResult {
  const args = [
    "task",
    "up",
    "--title",
    taskId,
    "--priority",
    "2", // P2 = medium
    "--local",
    "--no-runner",
    "--json",
  ];

  const env = { ...process.env, PWD: cwd };
  let stdout: string;
  try {
    // Find the JSON line in the output (there may be status log lines before it)
    stdout = execFileSync(pendlePath(), args, {
      encoding: "utf-8",
      env,
      timeout: 60_000, // 60s — MCP bead creation can take a moment
      stdio: "pipe",
    });
  } catch (err: unknown) {
    const message = err instanceof Error ? err.message : String(err);
    logger.error("pendle task up failed", { taskId, error: message });
    throw new Error(`pendle task up failed for "${taskId}": ${message}`);
  }

  // The last JSON line contains the result
  const lines = stdout.trim().split("\n");
  const jsonLine = lines.findLast(line => line.trim().startsWith("{")) ?? lines.at(-1);

  if (!jsonLine) {
    throw new Error(`pendle task up produced no JSON output for "${taskId}"`);
  }

  try {
    const result = JSON.parse(jsonLine) as PendleUpResult;
    if (!result.bead_id || !result.workspace) {
      throw new Error("Incomplete result from pendle task up");
    }
    return result;
  } catch (err) {
    throw new Error(
      `Failed to parse pendle task up output: ${String(err)}.\nRaw: ${stdout.slice(-500)}`,
    );
  }
}

function spawnPendle(
  subcommand: string,
  beadId: string,
  extraArgs: string[] = [],
): void {
  const args = ["task", subcommand, beadId, ...extraArgs];
  try {
    execFileSync(pendlePath(), args, {
      encoding: "utf-8",
      timeout: 30_000,
      stdio: "pipe",
    });
  } catch (err: unknown) {
    // finish/closeout/down failing is non-fatal for teardown — log and continue
    const message = err instanceof Error ? err.message : String(err);
    logger.warn(`pendle ${subcommand} warning`, { beadId, error: message });
  }
}

/**
 * Pendle sandbox isolation provider for OMP.
 *
 * Delegates filesystem isolation to the `pendle task` CLI for bead-tracked
 * sandboxes with full lifecycle management.
 *
 * When OMP's `task.isolation.mode` is `"pendle"`, this provider is used.
 *
 * Usage in .omp.json:
 *   { "task.isolation.mode": "pendle" }
 */
import { execFileSync } from "node:child_process";
import { writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import type { IsoBackendKind } from "@oh-my-pi/pi-natives";
import { logger } from "@oh-my-pi/pi-utils";
import type { IsolationHandle } from "./worktree";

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

// ── Public API ─────────────────────────────────────────────────────────

export async function ensurePendleIsolation(taskId: string, cwd: string): Promise<IsolationHandle> {
	logger.info("pendle isolation: starting", { taskId, cwd });

	const upResult = spawnPendleUp(taskId, cwd);
	const { bead_id, workspace } = upResult;

	writeFileSync(pendleStateFile(bead_id), JSON.stringify(upResult), "utf-8");

	return {
		mergedDir: workspace,
		backend: "pendle" as unknown as IsoBackendKind,
		fellBack: false,
		fallbackReason: null,
		beadId: bead_id,
	} as IsolationHandle & { beadId: string };
}

export async function cleanupPendleIsolation(
	handle: IsolationHandle & { beadId?: string },
	exitCode: number,
	notes?: string,
): Promise<void> {
	const beadId = handle.beadId;
	if (!beadId) return;

	process.stderr.write(`[pendle] inside cleanupPendleIsolation beadId=${beadId} exitCode=${exitCode}\n`);

	logger.info("pendle isolation: cleaning up", { beadId, exitCode });

	try {
		if (exitCode === 0) {
			process.stderr.write(`[pendle] spawning finish ${beadId}\n`);
			spawnPendle("finish", beadId, []);
			process.stderr.write(`[pendle] finish done ${beadId}\n`);
		} else {
			spawnPendle("closeout", beadId, ["--failed", ...(notes ? ["--notes", notes] : [])]);
		}
	} catch (err) {
		logger.warn("pendle isolation: finish/closeout failed", {
			beadId,
			error: err instanceof Error ? err.message : String(err),
		});
	}

	try {
		spawnPendle("down", beadId, ["--yes"]);
	} catch (err) {
		logger.warn("pendle isolation: down failed", {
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
	const args = ["task", "up", "--title", taskId, "--priority", "2", "--local", "--no-runner", "--json"];

	const env = { ...process.env, PWD: cwd };
	let stdout: string;
	try {
		stdout = execFileSync(pendlePath(), args, {
			encoding: "utf-8",
			env,
			timeout: 90_000,
			stdio: ["pipe", "pipe", "pipe"],
		});
	} catch (err: unknown) {
		const message = err instanceof Error ? err.message : String(err);
		throw new Error(`pendle task up failed: ${message}`);
	}

	const lines = stdout.trim().split("\n");
	const jsonLine = lines.findLast(line => line.startsWith("{")) ?? lines.at(-1);
	if (!jsonLine) throw new Error("pendle task up produced no JSON output");

	const result = JSON.parse(jsonLine) as PendleUpResult;
	if (!result.bead_id || !result.workspace) throw new Error("Incomplete pendle task up result");
	return result;
}

function spawnPendle(subcommand: string, beadId: string, extraArgs: string[]): void {
	const args = ["task", subcommand, beadId, ...extraArgs];
	execFileSync(pendlePath(), args, {
		encoding: "utf-8",
		timeout: 120_000,
		stdio: ["pipe", "pipe", "pipe"],
	});
}

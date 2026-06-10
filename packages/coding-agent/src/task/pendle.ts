/**
 * Pendle sandbox isolation provider for OMP.
 *
 * Delegates filesystem isolation to the `pendle task` CLI.
 * When `task.isolation.mode` is `"pendle"`, every subagent gets
 * bead-tracked lifecycle management.
 */
import { execFileSync } from "node:child_process";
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

export async function ensurePendleIsolation(taskId: string, cwd: string): Promise<IsolationHandle> {
	const upResult = spawnPendleUp(taskId, cwd);
	return {
		mergedDir: upResult.workspace,
		backend: "pendle" as unknown as IsoBackendKind,
		fellBack: false,
		fallbackReason: null,
		beadId: upResult.bead_id,
	} as IsolationHandle & { beadId: string };
}

export function cleanupPendleIsolation(
	handle: IsolationHandle & { beadId?: string },
	exitCode: number,
	notes?: string,
): void {
	const beadId = handle.beadId;
	if (!beadId) return;

	logger.info("pendle isolation: cleaning up", { beadId, exitCode });

	try {
		// `down` handles closeout + sandbox destroy in one call
		const downArgs: string[] = ["--yes"];
		if (exitCode !== 0) {
			downArgs.push("--failed");
			if (notes) downArgs.push("--notes", notes);
		}
		pendle("down", beadId, ...downArgs);
	} catch (err) {
		logger.warn("pendle down failed", { beadId, error: String(err) });
	}
}

// ── Internal ───────────────────────────────────────────────────────────

function pendle(subcommand: string, beadId: string, ...extraArgs: string[]): void {
	execFileSync(pendlePath(), ["task", subcommand, beadId, ...extraArgs], {
		encoding: "utf-8",
		timeout: 120_000,
		stdio: ["ignore", "pipe", "pipe"],
	});
}

function spawnPendleUp(taskId: string, cwd: string): PendleUpResult {
	const args = ["task", "up", "--title", taskId, "--priority", "2", "--local", "--no-runner", "--json"];
	const stdout = execFileSync(pendlePath(), args, {
		encoding: "utf-8",
		env: { ...process.env, PWD: cwd },
		timeout: 90_000,
		stdio: ["ignore", "pipe", "pipe"],
	});

	const jsonLine = stdout
		.trim()
		.split("\n")
		.findLast(line => line.startsWith("{"))
		?? stdout.trim().split("\n").at(-1);

	if (!jsonLine) throw new Error("pendle task up produced no JSON output");

	const result = JSON.parse(jsonLine) as PendleUpResult;
	if (!result.bead_id || !result.workspace) throw new Error("Incomplete pendle task up result");
	return result;
}

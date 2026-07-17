import { afterEach, describe, expect, it } from "bun:test";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { resolveTaskModelRoute } from "@oh-my-pi/pi-coding-agent/task/model-routing";

const temporaryDirectories: string[] = [];

afterEach(async () => {
	await Promise.all(temporaryDirectories.splice(0).map(path => rm(path, { recursive: true, force: true })));
});

async function routingFile(contents: unknown): Promise<string> {
	const directory = await mkdtemp(join(tmpdir(), "omp-model-routing-"));
	temporaryDirectories.push(directory);
	const path = join(directory, "routes.json");
	await writeFile(path, JSON.stringify(contents));
	return path;
}

describe("task model routing", () => {
	it("moves a quota-selected configured model to the front while preserving configured fallbacks", async () => {
		const routePath = await routingFile({
			version: 1,
			expiresAt: new Date(Date.now() + 60_000).toISOString(),
			agents: { implementer: ["deepseek/deepseek-v4-flash"] },
		});

		expect(
			await resolveTaskModelRoute({
				routePath,
				agentName: "implementer",
				configuredPatterns: [
					"mistral/devstral-latest",
					"deepseek/deepseek-v4-flash",
					"nvidia-nim/qwen/qwen3.5-122b-a10b",
				],
			}),
		).toEqual(["deepseek/deepseek-v4-flash", "mistral/devstral-latest", "nvidia-nim/qwen/qwen3.5-122b-a10b"]);
	});

	it("ignores an unavailable or unconfigured routed model", async () => {
		const routePath = await routingFile({
			version: 1,
			expiresAt: new Date(Date.now() + 60_000).toISOString(),
			agents: { implementer: ["litellm/ai/qwen3.6-27b-autoround"] },
		});
		const configuredPatterns = ["deepseek/deepseek-v4-flash", "mistral/devstral-latest"];

		expect(await resolveTaskModelRoute({ routePath, agentName: "implementer", configuredPatterns })).toEqual(
			configuredPatterns,
		);
	});

	it("falls back to configured routing when the route file is absent or invalid", async () => {
		const configuredPatterns = ["deepseek/deepseek-v4-flash", "mistral/devstral-latest"];

		expect(
			await resolveTaskModelRoute({
				routePath: join(tmpdir(), "does-not-exist.json"),
				agentName: "implementer",
				configuredPatterns,
			}),
		).toEqual(configuredPatterns);
	});

	it("falls back to configured routing when the cached route has expired", async () => {
		const routePath = await routingFile({
			version: 1,
			expiresAt: "2000-01-01T00:00:00.000Z",
			agents: { implementer: ["mistral/devstral-latest"] },
		});
		const configuredPatterns = ["deepseek/deepseek-v4-flash", "mistral/devstral-latest"];

		expect(await resolveTaskModelRoute({ routePath, agentName: "implementer", configuredPatterns })).toEqual(
			configuredPatterns,
		);
	});

	it("falls back to configured routing when the cached route omits an expiry", async () => {
		const routePath = await routingFile({
			version: 1,
			agents: { implementer: ["mistral/devstral-latest"] },
		});
		const configuredPatterns = ["deepseek/deepseek-v4-flash", "mistral/devstral-latest"];

		expect(await resolveTaskModelRoute({ routePath, agentName: "implementer", configuredPatterns })).toEqual(
			configuredPatterns,
		);
	});
});

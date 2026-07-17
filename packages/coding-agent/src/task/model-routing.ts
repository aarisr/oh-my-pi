import { readFile } from "node:fs/promises";

interface ModelRouteFile {
	version: 1;
	expiresAt?: string;
	agents: Record<string, unknown>;
}

export interface TaskModelRouteOptions {
	routePath: string | undefined;
	agentName: string;
	configuredPatterns: string[];
}

/**
 * Reads a precomputed local route. The task hot path never queries provider
 * usage APIs; a separate refresher atomically updates the route file.
 */
export async function resolveTaskModelRoute({
	routePath,
	agentName,
	configuredPatterns,
}: TaskModelRouteOptions): Promise<string[]> {
	if (!routePath) return configuredPatterns;

	try {
		const route = JSON.parse(await readFile(routePath, "utf8")) as Partial<ModelRouteFile>;
		const expiresAt = route.expiresAt ? Date.parse(route.expiresAt) : Number.NaN;
		if (!Number.isFinite(expiresAt) || expiresAt <= Date.now()) return configuredPatterns;
		const selected = route.version === 1 && Array.isArray(route.agents?.[agentName]) ? route.agents[agentName] : [];
		const configured = new Set(configuredPatterns);
		const routed = selected.filter(
			(pattern): pattern is string => typeof pattern === "string" && configured.has(pattern),
		);
		return [...new Set([...routed, ...configuredPatterns])];
	} catch {
		return configuredPatterns;
	}
}

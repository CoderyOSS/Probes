/**
 * @description Test helper for creating isolated ProbesInstances with custom config.
 * Use this in test files when you need per-test configuration without probes.yml.
 * Instances created here do NOT auto-save — you must call proof.save() manually.
 */
import { validateConfig } from "../src/config";
import { ProbesInstanceImpl, type ProbesInstanceOptions } from "../src/lib";
import type { ProbesConfig, ProbesInstance } from "../src/interfaces/types";

export async function createTestProbes(
	config: Partial<ProbesConfig>,
	options: ProbesInstanceOptions = {},
): Promise<ProbesInstance & { close: () => Promise<void> }> {
	const validated = validateConfig(config);
	const instance = new ProbesInstanceImpl(validated, options);
	await instance.init();
	return instance as ProbesInstance & { close: () => Promise<void> };
}

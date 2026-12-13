import { ECMAGlobals } from "../global/capabilities";
import { pluginName, type GlobalPolicy, type PolicyOverride } from "./contracts";

/** Apply the same global permissions and explicit denials for both bundlers. */
export function applyGlobalOverride(
    name: string,
    override: PolicyOverride,
    pkg: { global: GlobalPolicy; disallow?: Set<string> } | undefined,
    strict: boolean,
    extraAlias?: string,
) {
    if (/(^|[\\/])node_modules([\\/]|$)/.test(name)) {
        throw new Error(
            `[${pluginName}] policy-over key ${JSON.stringify(name)} is a file path; policies are keyed by package name, e.g. "a" or "a > b" for a package nested in a's node_modules.`,
        );
    }
    for (const flag of ["enable", "strict"] as const) {
        if (
            override[flag] !== undefined &&
            typeof override[flag] !== "boolean"
        ) {
            throw new Error(
                `[${pluginName}] "${flag}" for "${name}" must be a boolean.`,
            );
        }
    }
    const disallow = override.global?.disallow;
    if (disallow !== undefined) {
        if (
            !Array.isArray(disallow) ||
            disallow.some((key) =>
                typeof key !== "string" || key.length === 0 || key.trim() !== key,
            )
        ) {
            throw new Error(
                `[${pluginName}] global.disallow for ${JSON.stringify(name)} must be an array of non-empty global names.`,
            );
        }
        const denied = new Set(disallow);
        if (denied.size > 0 && !strict) {
            throw new Error(
                `[${pluginName}] global.disallow requires the strict global sandbox for ${JSON.stringify(name)}.`,
            );
        }
        for (const key of denied) {
            if (ECMAGlobals.includes(key) || key === "window" || key === "self" || key === extraAlias) {
                throw new Error(
                    `[${pluginName}] global.disallow cannot target intrinsic or sandbox alias ${JSON.stringify(key)}.`,
                );
            }
            if (pkg?.global[key] !== undefined) {
                throw new Error(
                    `[${pluginName}] Package ${JSON.stringify(name)} statically accesses global ${JSON.stringify(key)}, which is explicitly denied by global.disallow.`,
                );
            }
        }
        if (pkg != null) {
            pkg.disallow = denied;
        }
    }
    for (const [global, mode] of Object.entries(
        override.global?.allow ?? {},
    )) {
        if (mode !== "r" && mode !== "rw") {
            throw new Error(
                `[${pluginName}] global.allow.${global} for "${name}" must be "r" or "rw".`,
            );
        }
        if (pkg != null && !pkg.disallow?.has(global)) {
            // A manual grant replaces the detected mode.
            pkg.global[global] = mode;
        }
    }
}

/** Merges detected accesses into `target`; "rw" wins over "r". */
export function mergeGlobalAccess(target: GlobalPolicy, source: GlobalPolicy) {
    for (const [name, mode] of Object.entries(source)) {
        if (mode === "rw" || target[name] == null) {
            target[name] = mode;
        }
    }
}

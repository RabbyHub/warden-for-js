import { existsSync, readFileSync } from "node:fs";
import path = require("node:path");
import {
    normalizePluginOptions, type GlobalPolicy, type OutputPackagePolicy, type PolicyOverride,
} from "./plugin/contracts";
import { getPackageName } from "./plugin/packages";
import { applyGlobalOverride } from "./plugin/global-policy";
import { PolicyFiles } from "./plugin/policy-files";
import type { GlobalRules } from "./policy-runtime";
import { getPrototypeFreezeBootstrapSource, type PrototypeFreezeMode } from "./prototype-freeze";
import { defaultSerializer, transformModule, virtualModule, type MetroSerializer } from "./rn/metro";
import { metroRuntime, type MetroPackagePolicy } from "./rn/runtime";

export type { MetroSerializer } from "./rn/metro";

export type WardenSerializerOptions = {
    /** Collect runtime misses. Metro's own dev bundles always pass through. */
    dev?: boolean;
    rootDir?: string;
    policyDir?: string;
    policyOutputPath?: string;
    forceCheck?: boolean;
    requireCheck?: boolean;
    protectModuleImports?: boolean;
    /** Skip the global Proxy for release factories that need no global access. */
    skipSandboxForEmptyGlobals?: boolean;
    freezePrototypes?: boolean;
    prototypeFreezeMode?: PrototypeFreezeMode;
    globalPrefix?: string;
};

type Override = Omit<PolicyOverride, "webpackRequire"> & {
    metroRequire?: { allow?: string[] };
};
type Package = {
    global: GlobalPolicy;
    disallow?: Set<string>;
    targets: Set<string>;
    sandboxed: number[];
    direct: number[];
};

function readOverrides(file: string): Map<string, Override> {
    if (!existsSync(file)) return new Map();
    const data = JSON.parse(readFileSync(file, "utf8"));
    const record = (value: unknown) =>
        value != null && typeof value === "object" && !Array.isArray(value);
    if (!record(data)) throw new Error("[Warden] Expected a policy-over.json object");
    const entries = new Map<string, Override>(Object.entries(data));
    for (const [name, item] of entries) {
        const allow = item?.metroRequire?.allow;
        if (!record(item) ||
            Object.keys(item).some(k => !["global", "enable", "strict", "metroRequire"].includes(k)) ||
            (item.global !== undefined && (!record(item.global) ||
                Object.keys(item.global).some(k => k !== "allow" && k !== "disallow"))) ||
            (item.global?.allow !== undefined && !record(item.global.allow)) ||
            (item.metroRequire !== undefined && (!record(item.metroRequire) ||
                Object.keys(item.metroRequire).some(k => k !== "allow"))) ||
            (allow !== undefined && (!Array.isArray(allow) ||
                allow.some(k => typeof k !== "string" || !k)))) {
            throw new Error(`[Warden] Invalid policy-over.json entry for "${name}"`);
        }
    }
    return entries;
}

function label(root: string, file: string) {
    const relative = path.relative(root, file).split(path.sep).join("/");
    return relative.startsWith(".") ? relative : "./" + relative;
}

// Preserve additional Metro fields in a typed upstream serializer, while
// exposing the async return type expected by Metro's customSerializer.
export function createWardenSerializer<
    Args extends Parameters<MetroSerializer> = Parameters<MetroSerializer>,
>(
    upstream?: ((...args: Args) => ReturnType<MetroSerializer>) | null,
    config?: WardenSerializerOptions,
): (...args: Args) => Promise<Awaited<ReturnType<MetroSerializer>>>;
export function createWardenSerializer(
    upstream?: MetroSerializer | null,
    config: WardenSerializerOptions = {},
): MetroSerializer {
    // Metro's getDefaultConfig() represents an absent serializer with null.
    const serializer = upstream ?? defaultSerializer;
    const protect = config.protectModuleImports ?? true;
    return async (entry, preModules, graph, options) => {
        if (options.dev) return serializer(entry, preModules, graph, options);
        if (options.modulesOnly) {
            throw new Error("[Warden] A standalone Metro bundle with pre-modules is required");
        }
        const root = path.resolve(options.projectRoot, config.rootDir ?? ".");
        const dir = path.resolve(root, config.policyDir ?? "SecSDK");
        const overridePath = path.join(dir, "policy-over.json");
        const overrides = readOverrides(overridePath);
        const platform = graph.transformOptions?.platform ?? "native";
        const output = (config.policyOutputPath ?? "policy.json")
            .replace("{platform}", platform)
            .replace("{entry}", path.basename(entry));
        const settings = normalizePluginOptions({
            dev: config.dev ?? false,
            forceCheck: config.forceCheck ?? !config.dev,
            policyOutputPath: path.resolve(dir, output),
            freezePrototypes: config.freezePrototypes ?? false,
            prototypeFreezeMode: config.prototypeFreezeMode ?? "compat",
        });
        const files = new PolicyFiles(dir, settings, "check.json");
        const allowlist = files.readGlobalAllowlist();
        if (!allowlist && config.requireCheck) {
            throw new Error(`[Warden] Missing required ${path.join(dir, "check.json")}`);
        }
        const prefix = config.globalPrefix ?? options.globalPrefix ?? "";
        const define = prefix + "__d";
        const internal = [...new Set([
            "__d", define, "__r", prefix + "__r", "__c", "__registerSegment",
            "__accept", "nativeRequire", "__loadBundleAsync", prefix + "__loadBundleAsync",
        ])];
        const packages = new Map<string, Package>();
        const firstParty = new Map<string, number>();
        const ids = new Map<number, string>();
        // Metro can reuse a persistent graph for dev=false Worker requests.
        // Never replace the cached factories or their maps in that graph.
        const dependencies = new Map(graph.dependencies);
        const skipEmpty = config.skipSandboxForEmptyGlobals === true && !settings.dev;
        let asyncId: number | null = null;
        for (const [key, module] of graph.dependencies) {
            const id = options.createModuleId(module.path);
            if (!Number.isSafeInteger(id) || ids.has(id)) {
                throw new Error(`[Warden] Invalid or duplicate Metro ID ${id} for ${module.path}`);
            }
            ids.set(id, module.path);
            if (module.path === options.asyncRequireModulePath) asyncId = id;
            const name = getPackageName(module.path);
            if (!name) {
                firstParty.set(label(root, module.path), id);
                continue;
            }
            let pkg = packages.get(name);
            if (!pkg) {
                pkg = { global: Object.create(null), targets: new Set(), sandboxed: [], direct: [] };
                packages.set(name, pkg);
            }
            const override = overrides.get(name);
            const sandbox = override?.enable !== false;
            const transformed = transformModule(module, define, pkg.global, {
                sandbox,
                strict: sandbox && override?.strict !== false,
                shadow: protect ? internal : [],
                skipEmpty: skipEmpty && !override?.global,
            });
            dependencies.set(key, transformed.module);
            if (sandbox && !transformed.skipped) pkg.sandboxed.push(id);
            else pkg.direct.push(id);
            if (!protect) continue;
            for (const { absolutePath } of module.dependencies.values()) {
                if (absolutePath == null) continue;
                const owner = getPackageName(absolutePath);
                if (owner !== name) pkg.targets.add(owner ?? label(root, absolutePath));
            }
        }

        for (const [name, override] of overrides) {
            const pkg = packages.get(name);
            applyGlobalOverride(name, override, pkg,
                override.enable !== false && override.strict !== false, "global");
            if (protect && pkg) {
                for (const target of override.metroRequire?.allow ?? []) {
                    if (target !== name) pkg.targets.add(target);
                }
            }
        }

        const names = [...packages.keys()].sort();
        const indexes = new Map(names.map((name, index) => [name, index]));
        const policy: Record<string, OutputPackagePolicy> = Object.create(null);
        const violations: string[] = [];
        const rows = names.map((name): MetroPackagePolicy => {
            const pkg = packages.get(name)!;
            const override = overrides.get(name);
            const enable = override?.enable !== false;
            const row: OutputPackagePolicy = { enable };
            if (enable && override?.strict === false) row.strict = false;
            const required = [...pkg.targets].sort();
            const packageIds: number[] = [];
            const extraIds: number[] = [];
            for (const target of required) {
                const index = indexes.get(target);
                const id = firstParty.get(target);
                if (index != null) {
                    packageIds.push(index);
                } else if (id != null) {
                    extraIds.push(id);
                    if (path.posix.basename(target) !== "package.json" &&
                        !override?.metroRequire?.allow?.includes(target)) {
                        violations.push(`Package "${name}" imports first-party module "${target}".`);
                    }
                } else {
                    throw new Error(`[Warden] Unknown Metro target "${target}" for "${name}"`);
                }
            }
            if (required.length) row.require = required;
            const rules: GlobalRules = Object.create(null);
            if (protect) {
                for (const key of internal) {
                    if (pkg.global[key]) {
                        violations.push(`Package "${name}" references Metro internal "${key}".`);
                        delete pkg.global[key];
                    }
                }
            }
            const keys = Object.keys(pkg.global).sort();
            if (keys.length) {
                row.global = Object.fromEntries(keys.map(key => [key, pkg.global[key]!]));
                Object.assign(rules, row.global);
            }
            if (pkg.disallow?.size) {
                row.disallow = [...pkg.disallow].sort();
                for (const key of pkg.disallow) rules[key] = "deny";
            }
            if (!enable || Object.keys(row).length > 1) policy[name] = row;
            return [
                name, pkg.sandboxed.length ? Object.entries(rules) : [],
                packageIds, extraIds, pkg.sandboxed, pkg.direct,
            ];
        });
        files.report("Metro dependency check failed", violations);
        files.checkGlobals(policy, allowlist);
        const runtime = metroRuntime(
            define, rows, [...firstParty.values()], settings.dev, protect, asyncId, internal,
        );
        const freeze = settings.freezePrototypes
            ? getPrototypeFreezeBootstrapSource(settings.prototypeFreezeMode) : "";
        const guard = virtualModule(path.join(dir, "runtime.virtual.js"), runtime + freeze);
        const result = await serializer(entry, [...preModules, guard], { ...graph, dependencies }, options);
        files.writePolicyFile(policy);
        return result;
    };
}

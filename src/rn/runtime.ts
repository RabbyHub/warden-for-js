import { ECMAGlobals } from "../global/capabilities";
import { mkCompartmentFactory } from "../global/sandbox";
import {
    decodePolicyTable,
    type PolicyTable,
    type RuntimePackagePolicy,
    type RuntimePolicy,
} from "../policy-runtime";

type Loader = (id: number) => unknown;
type Factory = (...args: any[]) => any;

// Serialized into a virtual pre-module, after Metro installs its loaders.
// The policy and sandbox cache stay private to the registration hook.
function installMetroGuard(
    defineName: string,
    policy: RuntimePolicy,
    createSandbox: ReturnType<typeof mkCompartmentFactory>,
    dev: boolean,
    protectImports: boolean,
    asyncId: number | null,
    unsandboxedIds: number[],
) {
    "use strict";
    const host = globalThis as Record<string, any>;
    const define = host[defineName];
    if (typeof define !== "function") throw new Error("[Warden] Missing Metro loader");
    const freeze = Object.freeze;
    const create = Object.create;
    const apply = Reflect.apply;
    const error = Error;
    // Factory shape is per module. Both caches and import grants remain
    // package-wide, even when the first module loaded skips the sandbox.
    const skipped = create(null);
    for (const id of unsandboxedIds) skipped[id] = true;
    const sandboxes = create(null);
    const loaders = create(null);

    function createLoader(pkg: RuntimePackagePolicy, args: any[]) {
        const check = (id: number) => {
            if (!policy.allows(pkg, id)) {
                const denied = new error(`[Warden] Package "${pkg.name}" cannot import Metro module`) as
                    Error & { code: string; callerPackage: string; requestedModuleId: number };
                denied.code = "WARDEN_METRO_REQUIRE_DENIED";
                denied.callerPackage = pkg.name;
                denied.requestedModuleId = id;
                throw denied;
            }
        };
        // import() goes through Metro's shared asyncRequire module. Authorize
        // its eventual target in the caller's package, including prefetch.
        let broker: any;
        const guardBroker = (value: any) => {
            if (broker) return broker;
            const wrap = (fn: Factory) => (id: number, ...rest: unknown[]) => {
                check(id);
                return fn(id, ...rest);
            };
            const guarded = wrap(value) as any;
            if (value.prefetch) guarded.prefetch = wrap(value.prefetch);
            if (value.unstable_importMaybeSync) {
                guarded.unstable_importMaybeSync = wrap(value.unstable_importMaybeSync);
            }
            return broker = freeze(guarded);
        };
        const protect = (load: Loader, namespace = false) => (id: number) => {
            check(id);
            const result: any = load(id);
            if (id !== asyncId) return result;
            if (!namespace) return guardBroker(result);
            const guarded = guardBroker(result.default);
            return freeze({
                default: guarded,
                prefetch: guarded.prefetch,
                unstable_importMaybeSync: guarded.unstable_importMaybeSync,
            });
        };
        const load = protect(args[1]) as Loader & { importDefault: Loader; importAll: Loader };
        load.importDefault = freeze(protect(args[2]));
        load.importAll = freeze(protect(args[3], true));
        return freeze(load);
    }

    host[defineName] = function (factory: Factory, id: number, ...rest: unknown[]) {
        const pkg = policy.lookup(id);
        if (pkg === undefined) throw new error("[Warden] Unknown Metro module");
        if (pkg === null) return define(factory, id, ...rest);
        const rules = skipped[id] ? null : pkg.rules;
        if (skipped[id] && !protectImports) return define(factory, id, ...rest);
        return define(function (...args: any[]) {
            if (protectImports && id !== asyncId) {
                const load = loaders[pkg.index] ??= createLoader(pkg, args);
                args[1] = load;
                args[2] = load.importDefault;
                args[3] = load.importAll;
            }
            if (!rules) return apply(factory, undefined, args);
            const g = sandboxes[pkg.index] ??= createSandbox(rules, dev, pkg.name);
            args[0] = g;
            return apply(factory(g, g, g, g), undefined, args);
        }, id, ...rest);
    };
}

export function metroRuntime(
    define: string,
    table: PolicyTable,
    dev: boolean,
    protectImports: boolean,
    asyncId: number | null,
    unsandboxedIds: number[],
) {
    return `/* warden-metro */
;(${installMetroGuard.toString()})(
    ${JSON.stringify(define)},
    (${decodePolicyTable.toString()})(JSON.parse(${JSON.stringify(JSON.stringify(table))})),
    (${mkCompartmentFactory.toString()})(${JSON.stringify(ECMAGlobals)}, [], true),
    ${dev}, ${protectImports}, ${asyncId}, ${JSON.stringify(unsandboxedIds)}
);`;
}

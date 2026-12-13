import { ECMAGlobals } from "../global/capabilities";
import { mkCompartmentFactory } from "../global/sandbox";
import type { RuntimeGlobalAccessMode } from "../global/types";

// Numeric Metro IDs are unique and checked by the serializer. Keep each ID in
// exactly one list. A direct factory still receives the package's guarded loaders.
export type MetroPackagePolicy = [
    name: string,
    globals: [string, RuntimeGlobalAccessMode][],
    packages: number[],
    firstParty: number[],
    sandboxed: number[],
    direct: number[],
];

type Owner = { index: number; sandbox: boolean };
type Loader = (id: number) => unknown;
type Factory = (...args: any[]) => any;

// Serialized into a virtual pre-module, after Metro installs its loaders.
// The policy and sandbox cache stay private to the registration hook.
function installMetroGuard(
    defineName: string,
    rows: MetroPackagePolicy[],
    firstParty: number[],
    createSandbox: ReturnType<typeof mkCompartmentFactory>,
    dev: boolean,
    protectImports: boolean,
    asyncId: number | null,
    internal: string[],
) {
    "use strict";
    const host = globalThis as Record<string, any>;
    const define = host[defineName];
    if (typeof define !== "function") throw new Error("[Warden] Missing Metro loader");
    const freeze = Object.freeze;
    const create = Object.create;
    const apply = Reflect.apply;
    const error = Error;
    // Rabby uses sparse 53-bit IDs. Map retains their type and precision
    // without converting them to property names on every require().
    const owners = new Map<number, Owner | null>();
    const lookup = owners.get.bind(owners);
    function register(ids: number[], owner: Owner | null) {
        for (let i = 0; i < ids.length; i++) owners.set(ids[i]!, owner);
    }
    register(firstParty, null);
    for (let index = 0; index < rows.length; index++) {
        const row = rows[index]!;
        register(row[4], { index, sandbox: true });
        register(row[5], { index, sandbox: false });
    }

    // Only initialize rules and grants for packages that actually run.
    const sandboxes = create(null);
    const loaders = create(null);
    function sandboxFor(index: number) {
        const row = rows[index]!;
        const rules = create(null);
        const pairs = row[1];
        for (let i = 0; i < pairs.length; i++) {
            const pair = pairs[i]!;
            rules[pair[0]] = pair[1];
        }
        if (protectImports) {
            for (let i = 0; i < internal.length; i++) rules[internal[i]!] = "deny";
        }
        return createSandbox(rules, dev, row[0]);
    }

    function createLoader(index: number, require: Loader, importDefault: Loader, importAll: Loader) {
        const row = rows[index]!;
        const targets = row[2];
        const extra = row[3];
        const allowed = create(null);
        allowed[index] = true;
        for (let i = 0; i < targets.length; i++) allowed[targets[i]!] = true;
        const check = (id: number) => {
            const owner = lookup(id);
            if (owner != null && allowed[owner.index] === true) return;
            if (owner === null) {
                for (let i = 0; i < extra.length; i++) if (extra[i] === id) return;
            }
            const denied = new error(`[Warden] Package "${row[0]}" cannot import Metro module`) as
                Error & { code: string; callerPackage: string; requestedModuleId: number };
            denied.code = "WARDEN_METRO_REQUIRE_DENIED";
            denied.callerPackage = row[0];
            denied.requestedModuleId = id;
            throw denied;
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
        // Inline requires often repeat within a package. Its grants are fixed
        // for this bundle. Remember only an approved ID, never Metro's exports.
        let lastAllowed = NaN;
        const protect = (load: Loader, namespace = false) => (id: number) => {
            if (id !== lastAllowed) {
                check(id);
                lastAllowed = id;
            }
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
        const load = protect(require) as Loader & { importDefault: Loader; importAll: Loader };
        load.importDefault = freeze(protect(importDefault));
        load.importAll = freeze(protect(importAll, true));
        return freeze(load);
    }

    // Keep the normal Metro calls positional. Avoid allocating rest arrays
    // and spreading them for every definition and every executed factory.
    function wrap(factory: Factory, id: number, owner: Owner): Factory {
        return function (g, r, i, a, module, exports, deps) {
            const index = owner.index;
            if (protectImports && id !== asyncId) {
                r = loaders[index] ??= createLoader(index, r, i, a);
                i = r.importDefault;
                a = r.importAll;
            }
            let run = factory;
            if (owner.sandbox) {
                g = sandboxes[index] ??= sandboxFor(index);
                run = factory(g, g, g, g);
            }
            if (arguments.length === 7) return run(g, r, i, a, module, exports, deps);
            arguments[0] = g;
            arguments[1] = r;
            arguments[2] = i;
            arguments[3] = a;
            return apply(run, undefined, arguments);
        };
    }

    host[defineName] = function (factory: Factory, id: number, deps: unknown) {
        const owner = lookup(id);
        if (owner === undefined) throw new error("[Warden] Unknown Metro module");
        if (owner && (owner.sandbox || protectImports)) factory = wrap(factory, id, owner);
        if (arguments.length === 3) return define(factory, id, deps);
        arguments[0] = factory;
        return apply(define, undefined, arguments);
    };
}

export function metroRuntime(
    define: string,
    rows: MetroPackagePolicy[],
    firstParty: number[],
    dev: boolean,
    protectImports: boolean,
    asyncId: number | null,
    internal: string[],
) {
    // Arrays of primitives compile into Hermes bytecode literals. Global
    // names are data (including "__proto__"), never object literal keys.
    return `/* warden-metro */
;(${installMetroGuard.toString()})(
    ${JSON.stringify(define)}, ${JSON.stringify(rows)}, ${JSON.stringify(firstParty)},
    (${mkCompartmentFactory.toString()})(${JSON.stringify(ECMAGlobals)}, [], true),
    ${dev}, ${protectImports}, ${asyncId}, ${JSON.stringify(internal)}
);`;
}

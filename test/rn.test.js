const assert = require("node:assert/strict");
const { test } = require("node:test");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const vm = require("node:vm");
const { createWardenSerializer } = require("../rn");

function project(t) {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), "warden-metro-"));
    t.after(() => fs.rmSync(root, { recursive: true, force: true }));
    const dir = path.join(root, "SecSDK");
    fs.mkdirSync(dir);
    const file = name => path.join(dir, name + ".json");
    const write = (name, value) => fs.writeFileSync(file(name), JSON.stringify(value));
    const policy = () => JSON.parse(fs.readFileSync(file("policy"), "utf8"));
    const graph = { dependencies: new Map(), transformOptions: { platform: "ios" } };
    const ids = new Map();
    const add = (name, body, deps = []) => {
        const key = path.join(root, name);
        const code = `__d((function(z,r,i,a,m,e,d){${body}}));`;
        const module = {
            path: key,
            output: [{ type: "js/module", data: {
                code, map: [[1, 0], [1, 31, 2, 1, "identifier"]], lineCount: 1,
                functionMap: { names: ["f"], mappings: "AAA" },
            } }],
            dependencies: new Map(deps.map(dep => [dep, { absolutePath: path.join(root, dep) }])),
        };
        ids.set(key, ids.size);
        graph.dependencies.set(key, module);
        return module;
    };
    const options = { projectRoot: root, dev: false, createModuleId: key => ids.get(key) };
    const serialize = (entry, pre, transformed) => {
        const mods = [...transformed.dependencies.values()];
        const code = pre.map(m => m.output[0].data.code).concat(mods.map(m => {
            const id = options.createModuleId(m.path);
            const { code } = m.output[0].data;
            const deps = [...m.dependencies.values()].map(d => options.createModuleId(d.absolutePath));
            return code.slice(0, -2) + "," + id + "," + JSON.stringify(deps) + ");";
        })).join("\n");
        return { code, map: JSON.stringify(mods.map(m => m.output[0].data)) };
    };
    const persistent = createWardenSerializer(serialize);
    const build = config => (config ? createWardenSerializer(serialize, config) : persistent)(
        "worker.js", [], graph, options,
    );
    return { root, graph, options, add, write, policy, build };
}

function execute(bundle) {
    const context = vm.createContext({ console: { warn() {} }, version: 5, hidden: 9 });
    vm.runInContext(`
        const modules = [];
        function __d(fn,id,deps){ modules[id] = {fn, deps}; }
        function __r(id){
            const record = modules[id];
            if(!record.module){
                record.module = {exports:{}};
                record.fn(globalThis,__r,__r,__r,record.module,record.module.exports,record.deps);
            }
            return record.module.exports;
        }
        __r.importAll=__r; __r.importDefault=__r;
    ` + bundle.code, context);
    return context;
}

test("RN reuses a package sandbox, unions Metro factory globals and guards all three loaders", async t => {
    const p = project(t);
    p.add("node_modules/a/index.js", `
        e.g=z; e.aliases=[global,globalThis,self,window,z.global];
        e.get=k=>z[k]; e.loaders=[r,i,a,r.importDefault,r.importAll];
        e.read=z.version; e.v=Object.hasOwn(z,'tag');
        function other(z){return z.notAGlobal}
    `);
    p.add("node_modules/a/other.js", "z.version=6;e.g=z;", ["node_modules/@s/b/x.js"]);
    p.add("node_modules/@s/b/x.js", "e.ok=true");
    p.add("node_modules/@s/b/y.js", "e.y=1");
    p.add("node_modules/a/node_modules/@s/b/y.js", "e.y=2");
    p.add("index.js", "e.load=r;e.g=z");
    p.write("check", { version: ["^a$"], tag: ["^a$"] });
    const context = execute(await p.build());
    assert.deepEqual(p.policy(), {
        a: { enable: true, require: ["@s/b"], global: { tag: "r", version: "rw" } },
    });
    const a = context.__r(0);
    assert.equal(a.read, 5);
    assert.equal(a.get("hidden"), undefined);
    assert.equal(a.get("__r"), undefined);
    for (const alias of a.aliases) assert.equal(alias, a.g);
    for (const load of a.loaders) {
        assert.equal(load(1).g, a.g);
        assert.equal(load(3).y, 1);
        for (const id of [4, 5, 100, "3"]) {
            assert.throws(() => load(id), {
                code: "WARDEN_METRO_REQUIRE_DENIED", callerPackage: "a", requestedModuleId: id,
            });
        }
    }
    assert.equal(context.version, 6);
    assert.equal(context.__r(5).load(4).y, 2);
    assert.equal(context.__r(5).g.hidden, 9);
});

test("RN lets packages enumerate approved globals including the immutable NaN descriptor", async t => {
    const p = project(t);
    p.add("node_modules/lib/index.js", `
        e.keys = [];
        for (const key in z) e.keys.push(key);
        e.nan = Object.getOwnPropertyDescriptor(z, "NaN");
        e.version = z.version;
    `);
    const context = execute(await p.build());
    vm.runInContext('Object.defineProperty(globalThis, "HermesInternal", {value: {}, enumerable:true})', context);
    const result = context.__r(0);
    assert.equal(result.keys.includes("hidden"), false);
    assert.equal(result.keys.includes("HermesInternal"), false);
    assert.equal(result.keys.includes("version"), true);
    assert.equal(result.nan.value, NaN);
    assert.equal(result.nan.writable, false);
    assert.equal(result.nan.configurable, false);
});

test("RN hides unapproved fixed native properties and mirrors approved definitions", async t => {
    const p = project(t);
    p.add("node_modules/lib/index.js", "e.g=z");
    p.write("policy-over", { lib: { global: { allow: { installed: "rw", native: "r" } } } });
    const context = execute(await p.build());
    vm.runInContext(`
        Object.defineProperty(globalThis, "HermesInternal", {value: 11});
        Object.defineProperty(globalThis, "native", {value: 12});
    `, context);
    const { g } = context.__r(0);
    assert.equal(Reflect.ownKeys(g).includes("HermesInternal"), false);
    assert.equal("HermesInternal" in g, false);
    assert.equal(g.HermesInternal, undefined);
    assert.equal(Reflect.getOwnPropertyDescriptor(g, "HermesInternal"), undefined);
    assert.equal(Object.getOwnPropertyDescriptor(g, "native").value, 12);
    assert.equal(Reflect.set(g, "native", 13), false);
    Object.defineProperty(g, "installed", { value: 8, configurable: false });
    assert.equal(context.installed, 8);
    assert.equal(Object.getOwnPropertyDescriptor(g, "installed").configurable, false);
    assert.equal(Reflect.deleteProperty(g, "installed"), false);
});

test("RN serializes the same cached Worker graph twice without modifying outputs or raw mappings", async t => {
    const p = project(t);
    const worker = p.add("node_modules/lib/worker.js", "e.result=z.version;e.same=global===z;");
    const main = p.add("worker.js", "m.exports=r(d[0])", ["node_modules/lib/worker.js"]);
    const original = structuredClone(worker);
    const first = await p.build();
    const second = await p.build();
    assert.deepEqual(second, first);
    assert.equal(p.graph.dependencies.get(worker.path), worker);
    assert.deepEqual(worker, original);
    assert.equal(p.graph.dependencies.get(main.path), main);
    const [data] = JSON.parse(first.map);
    assert.deepEqual(data.functionMap, original.output[0].data.functionMap);
    assert.deepEqual(data.map[0], [1, 0]);
    assert.equal(data.map[1][1], 31 + data.code.length - original.output[0].data.code.length - 1);
    assert.deepEqual(data.map[1].slice(2), [2, 1, "identifier"]);
    assert.equal(execute(second).__r(1).result, 5);
    assert.equal(execute(second).__r(1).same, true);
});

const skipEmpty = { skipSandboxForEmptyGlobals: true };
const sandboxWrapper = "function(global,globalThis,self,window)";

test("RN looks up sparse numeric IDs without coercion and keeps exact first-party grants", async t => {
    const p = project(t);
    const ids = [2 ** 52 + 7, 7, Number.MAX_SAFE_INTEGER, -1, 0, 2 ** 48 + 7];
    const modules = [
        p.add("node_modules/lib/pure.js", "e.load=r;e.read=r(d[0])", ["src/shim.js"]),
        p.add("node_modules/lib/other.js", "e.g=z;e.load=r", ["node_modules/dep/x.js"]),
        p.add("node_modules/dep/x.js", "m.exports=19"),
        p.add("src/shim.js", "m.exports=20"),
        p.add("src/private.js", "m.exports=21"),
        p.add("node_modules/unrelated/x.js", "m.exports=22"),
    ];
    const byPath = new Map(modules.map((m, i) => [m.path, ids[i]]));
    p.options.createModuleId = file => byPath.get(file);
    p.write("policy-over", { lib: { metroRequire: { allow: ["./src/shim.js"] } } });
    const ctx = execute(await p.build(skipEmpty));
    const { load, read } = ctx.__r(ids[0]);
    assert.equal(read, 20);
    assert.equal(load(ids[1]).load, load);
    assert.equal(load(ids[2]), 19);
    assert.equal(load(ids[1]).g.hidden, undefined);
    for (const id of [ids[4], ids[5], "7", String(ids[0]), "-1", null, {}, 1.5]) {
        assert.throws(() => load(id), { code: "WARDEN_METRO_REQUIRE_DENIED" });
    }
    assert.throws(() => ctx.__d(() => {}, "7", []), /Unknown Metro module/);
});

test("RN preserves extra Metro arguments and the calling package for sandbox-disabled factories", async t => {
    const p = project(t);
    p.add("node_modules/a/x.js", "e.load=r;e.g=z;e.tail=arguments[7]");
    p.add("node_modules/b/x.js", "e.g=z;e.load=r;e.tail=arguments[7]");
    p.write("policy-over", { a: { enable: false } });
    const ctx = vm.createContext({ hidden: 5 });
    const { code } = await p.build(skipEmpty);
    vm.runInContext(`
        const modules = [];
        function __d(fn, id, deps, extra) { modules[id] = {fn, deps, extra} }
        function __r(id) {
            const {fn, deps, extra} = modules[id];
            const m = {exports:{}};
            fn(globalThis,__r,__r,__r,m,m.exports,deps,extra);
            return m.exports;
        }
    ` + code.replaceAll(",[]);", ",[],42);"), ctx);
    const a = ctx.__r(0);
    const b = ctx.__r(1);
    assert.equal(a.g.hidden, 5);
    assert.equal(b.g.hidden, undefined);
    assert.equal(a.tail, 42);
    assert.equal(b.tail, 42);
    assert.throws(() => a.load(1), { code: "WARDEN_METRO_REQUIRE_DENIED" });
    assert.throws(() => b.load(0), { code: "WARDEN_METRO_REQUIRE_DENIED" });
});

test("RN caches only successful package grants and always rereads Metro exports", async t => {
    const p = project(t);
    p.add("node_modules/a/x.js", "e.load=r;e.all=a", ["node_modules/dep/x.js"]);
    p.add("node_modules/b/x.js", "e.load=r");
    p.add("node_modules/dep/x.js", "m.exports={replace:()=>{m.exports=42}}");
    const ctx = execute(await p.build(skipEmpty));
    const { load, all } = ctx.__r(0);
    const other = ctx.__r(1).load;
    const denied = { code: "WARDEN_METRO_REQUIRE_DENIED" };
    for (const id of [undefined, null, NaN, 1, 1]) assert.throws(() => load(id), denied);
    load(2).replace();
    assert.equal(load(2), 42);
    assert.equal(all(2), 42);
    assert.throws(() => load("2"), denied);
    assert.throws(() => other(2), denied);
    assert.throws(() => other(2), denied);
    assert.equal(load(2), 42);
});

test("RN skips empty factories only on opt-in release builds and preserves original Metro output", async t => {
    const p = project(t);
    const mod = p.add("node_modules/lib/index.js",
        '"use strict";function f(z,window){return z+window}e.result=f(2,3);');
    const original = structuredClone(mod);
    const serializedModule = config => {
        let result;
        const serializer = createWardenSerializer((entry, pre, graph) => {
            result = graph.dependencies.get(mod.path);
            return "";
        }, config);
        return serializer("index.js", [], p.graph, p.options).then(() => result);
    };
    assert.notEqual(await serializedModule(), mod);
    assert.notEqual(await serializedModule({ ...skipEmpty, dev: true }), mod);
    assert.equal(await serializedModule(skipEmpty), mod);
    assert.equal(await serializedModule({ ...skipEmpty, protectModuleImports: false }), mod);
    const first = await p.build(skipEmpty);
    assert.deepEqual(await p.build(skipEmpty), first);
    assert.deepEqual(mod, original);
    assert.equal(execute(first).__r(0).result, 5);
    assert.equal(execute(await p.build({ ...skipEmpty, protectModuleImports: false })).__r(0).result, 5);
});

test("RN keeps strict semantics and mappings without the sandbox factory", async t => {
    const p = project(t);
    const mod = p.add("node_modules/lib/index.js", "e.value=(function(){return this})();");
    const bundle = await p.build(skipEmpty);
    const [data] = JSON.parse(bundle.map);
    assert.equal(data.code.includes(sandboxWrapper), false);
    assert.equal(data.code, mod.output[0].data.code.replace("{", '{"use strict";'));
    assert.deepEqual(data.map, [[1, 0], [1, 31 + '"use strict";'.length, 2, 1, "identifier"]]);
    assert.deepEqual(data.functionMap, mod.output[0].data.functionMap);
    assert.equal(execute(bundle).__r(0).value, undefined);
    p.write("policy-over", { lib: { strict: false } });
    assert.deepEqual(JSON.parse((await p.build(skipEmpty)).map)[0], mod.output[0].data);
});

test("RN skips per module while preserving package grants, shared sandboxes and guarded loaders", async t => {
    const p = project(t);
    p.add("node_modules/lib/pure.js", "e.loads=[r,i,a,r.importAll,r.importDefault]");
    p.add("node_modules/lib/access.js", "e.value=z.version;e.g=z;e.load=r", ["node_modules/dep/index.js"]);
    p.add("node_modules/lib/alias.js", "e.g=globalThis");
    p.add("node_modules/dep/index.js", "m.exports=11");
    p.add("node_modules/unrelated/index.js", "m.exports=12");
    p.write("check", { version: ["^lib$"] });
    await p.build();
    const policy = p.policy();
    const bundle = await p.build(skipEmpty);
    assert.deepEqual(p.policy(), policy);
    assert.deepEqual(JSON.parse(bundle.map).map(m => m.code.includes(sandboxWrapper)),
        [false, true, true, false, false]);
    for (const first of [0, 1]) {
        const ctx = execute(bundle);
        ctx.__r(first);
        const { loads } = ctx.__r(0);
        assert.equal(ctx.__r(1).value, 5);
        assert.equal(ctx.__r(1).g, ctx.__r(2).g);
        assert.equal(ctx.__r(1).load, loads[0]);
        for (const load of loads) {
            assert.equal(load(3), 11);
            assert.throws(() => load(4), { code: "WARDEN_METRO_REQUIRE_DENIED" });
        }
    }
    p.write("check", { version: [] });
    await assert.rejects(p.build(skipEmpty), /version.*check.json/);
});

test("RN keeps implicit globals, computed accesses, arguments and manual rules sandboxed", async t => {
    const p = project(t);
    for (const [id, alias] of ["z", "global", "globalThis", "self", "window", "arguments[0]"].entries()) {
        p.add(`node_modules/lib/${id}.js`, `e.get=k=>${alias}[k]`);
    }
    p.add("node_modules/lib/type.js", "e.ty=typeof window");
    p.add("node_modules/manual/index.js", "e.value=1");
    p.write("policy-over", { manual: { global: { allow: { extra: "r" } } } });
    p.write("check", {});
    await assert.rejects(p.build(skipEmpty), /extra.*check.json/);
    p.write("check", { extra: ["^manual$"] });
    const bundle = await p.build(skipEmpty);
    assert.ok(JSON.parse(bundle.map).every(m => m.code.includes(sandboxWrapper)));
    const ctx = execute(bundle);
    for (let id = 0; id < 6; id++) assert.equal(ctx.__r(id).get("hidden"), undefined);
    assert.equal(ctx.__r(6).ty, "object");
});

test("RN checks detected, manual and sandbox-disabled grants and rejects invalid rules", async t => {
    const p = project(t);
    p.add("node_modules/a/node_modules/b/index.js", "e.x=globalThis.fetch;e.y=console");
    p.write("policy-over", { "a > b": { enable: false, global: { allow: { extra: "r" } } } });
    await assert.rejects(p.build({ requireCheck: true }), /Missing required/);
    p.write("check", { fetch: ["^b$"], console: ["."] });
    await assert.rejects(p.build(), /extra.*\n.*fetch/);
    p.write("check", { fetch: ["("] });
    await assert.rejects(p.build({ dev: true }), /Invalid regular expression/);
    p.write("check", { fetch: ["^a > b$"], console: ["."], extra: ["^a > b$"] });
    await p.build();
    assert.equal(p.policy()["a > b"].enable, false);
});

test("RN explicit denials override manual grants and apply to dynamic access in discovery mode", async t => {
    const p = project(t);
    p.add("node_modules/a/x.js", "e.read=k=>z[k]");
    p.write("policy-over", { a: { global: { allow: { hidden: "r" }, disallow: ["hidden"] } } });
    const ctx = execute(await p.build({ dev: true }));
    assert.equal(ctx.__r(0).read("hidden"), undefined);
    assert.equal(ctx.__r(0).read("version"), 5);
    assert.equal(ctx.__dbg_ru1n.a.version, "r");
    p.add("node_modules/a/y.js", "e.y=z.hidden");
    await assert.rejects(p.build(), /explicitly denied/);
});

test("RN validates exact first-party targets and denies direct references to Metro internals", async t => {
    const p = project(t);
    p.add("node_modules/a/x.js", "e.x=r(d[0])", ["src/shim.js"]);
    p.add("src/shim.js", "m.exports=12");
    await assert.rejects(p.build(), /first-party module/);
    p.write("policy-over", { a: { metroRequire: { allow: ["./src/shim.js"] } } });
    assert.equal(execute(await p.build()).__r(0).x, 12);
    p.add("node_modules/a/test.js", "e.raw=__r");
    await assert.rejects(p.build(), /Metro internal/);
});

test("Metro dev forwards original inputs and release fails closed on irregular factories", async t => {
    const p = project(t);
    const mod = p.add("node_modules/a/index.js", "");
    mod.output[0].data.code = "notAFactory()";
    const serializer = createWardenSerializer((entry, pre, graph) => {
        assert.equal(graph, p.graph);
        assert.equal(pre.length, 0);
        return "unchanged";
    });
    assert.equal(await serializer("index.js", [], p.graph, { ...p.options, dev: true }), "unchanged");
    await assert.rejects(p.build(), /Cannot protect/);
});

test("RN resolves the app's Metro serializer when getDefaultConfig returns null", async t => {
    const p = project(t);
    const metro = path.join(p.root, "node_modules/metro");
    const write = (file, source) => {
        const target = path.join(metro, file);
        fs.mkdirSync(path.dirname(target), { recursive: true });
        fs.writeFileSync(target, source);
    };
    write("package.json", '{"name":"metro"}');
    write("src/DeltaBundler/Serializers/baseJSBundle.js",
        "exports.default = (entry, pre) => ({ pre: pre[0].output[0].data.code })");
    write("src/lib/bundleToString.js", "module.exports = bundle => ({code:bundle.pre})");
    write("src/DeltaBundler/Serializers/sourceMapString.js",
        "exports.sourceMapString = modules => String(modules.length)");
    const result = await createWardenSerializer(null)("index.js", [], p.graph, p.options);
    assert.match(result.code, /warden-metro/);
    assert.equal(result.map, "1");
});

test("RN async imports and prefetch use the caller's package grants", async t => {
    const p = project(t);
    p.add("node_modules/a/index.js", "e.async=r(d[0]);e.ns=a(d[0])",
        ["node_modules/metro-runtime/async.js", "node_modules/b/x.js"]);
    p.add("node_modules/metro-runtime/async.js", `
        function load(id){ return r.importAll(id) }
        load.prefetch=load; load.unstable_importMaybeSync=load; load.default=load;
        m.exports=load;
    `);
    p.options.asyncRequireModulePath = path.join(p.root, "node_modules/metro-runtime/async.js");
    p.add("node_modules/b/x.js", "m.exports=10");
    p.add("node_modules/c/x.js", "m.exports=11");
    for (const config of [undefined, skipEmpty]) {
        const { async: load, ns } = execute(await p.build(config)).__r(0);
        for (const fn of [load, load.prefetch, load.unstable_importMaybeSync, ns.default, ns.prefetch]) {
            assert.equal(fn(2), 10);
            assert.throws(() => fn(3), { code: "WARDEN_METRO_REQUIRE_DENIED" });
        }
    }
});

test("RN supports Metro prefixes and keeps first-party outputs shared", async t => {
    const p = project(t);
    const entry = p.add("index.js", "m.exports=1");
    const other = p.add("node_modules/a/index.js", "e.read=z.version");
    other.output[0].data.code = "app" + other.output[0].data.code;
    const pre = [{ path: "pre" }];
    const serializer = createWardenSerializer((file, modules, graph) => {
        assert.equal(modules[0], pre[0]);
        assert.equal(graph.dependencies.get(entry.path), entry);
        assert.notEqual(graph.dependencies.get(other.path), other);
        assert.match(modules[1].output[0].data.code, /"app__d"/);
        return "ok";
    });
    assert.equal(await serializer("index.js", pre, p.graph, { ...p.options, globalPrefix: "app" }), "ok");
    assert.equal(pre.length, 1);
});

test("RN reports collisions and rejects obsolete file-level policy keys", async t => {
    const p = project(t);
    p.add("node_modules/a/index.js", "");
    p.add("node_modules/b/index.js", "");
    p.write("policy-over", { "node_modules/a/index.js": {} });
    await assert.rejects(p.build(), /keyed by package name/);
    p.write("policy-over", {});
    p.options.createModuleId = () => 2;
    await assert.rejects(p.build(), /duplicate Metro ID/);
});

test("RN re-reads the allowlist on cached requests and never serializes a rejected graph", async t => {
    const p = project(t);
    const mod = p.add("node_modules/lib/index.js", "e.result=z.fetch");
    p.write("check", { fetch: ["^lib$"] });
    let calls = 0;
    const serializer = createWardenSerializer(async () => {
        calls++;
        return { code: "protected", map: "{}" };
    }, { requireCheck: true });
    const bundle = () => serializer("worker.js", [], p.graph, p.options);
    assert.equal((await bundle()).code, "protected");
    p.write("check", { fetch: [] });
    await assert.rejects(bundle(), /Package "lib".*"fetch".*check.json/);
    assert.equal(calls, 1);
    assert.equal(p.graph.dependencies.get(mod.path), mod);
    p.write("check", { fetch: ["^lib$"] });
    assert.equal((await bundle()).code, "protected");
    assert.equal(calls, 2);
});

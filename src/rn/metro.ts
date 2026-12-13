import path = require("node:path");
import { parse } from "@babel/parser";
import traverse from "@babel/traverse";
import * as t from "@babel/types";
import { analyzeGlobalAccess } from "../global/analysis";
import { mergeGlobalAccess } from "../plugin/global-policy";
import { errorMessage, type GlobalPolicy } from "../plugin/contracts";

// Only the part of Metro's serializer contract we consume. Webpack projects
// do not need to install Metro or resolve its private type declarations.
type Output = {
    type: string;
    data: {
        code: string;
        map?: readonly (readonly [number, number, ...unknown[]])[];
    };
};
export type MetroModule = {
    path: string;
    output: readonly Output[];
    dependencies: ReadonlyMap<string, { absolutePath?: string }>;
};
export type Graph = {
    dependencies: ReadonlyMap<string, MetroModule>;
    transformOptions?: { hot?: boolean; platform?: string };
};
type Bundle = { pre: string; modules: [number, string][]; post: string };
export type Options = {
    dev: boolean;
    projectRoot: string;
    createModuleId: (path: string) => number;
    asyncRequireModulePath?: string;
    globalPrefix?: string;
    modulesOnly?: boolean;
    sentryBundleCallback?: (bundle: Bundle) => Bundle;
};
type Result = string | { code: string; map: string };
export type MetroSerializer = (
    entry: string,
    preModules: readonly MetroModule[],
    graph: Graph,
    options: Options,
) => Result | Promise<Result>;

export const defaultSerializer: MetroSerializer = (entry, pre, graph, options) => {
    const root = path.dirname(require.resolve("metro/package.json", {
        paths: [options.projectRoot],
    }));
    const load = (file: string, name: string) => {
        const api = require(path.join(root, "src", file, name + ".js"));
        return api.default ?? api[name] ?? api;
    };
    const serializers = "DeltaBundler/Serializers";
    let bundle = load(serializers, "baseJSBundle")(entry, pre, graph, options);
    if (options.sentryBundleCallback && !graph.transformOptions?.hot) {
        bundle = options.sentryBundleCallback(bundle);
    }
    const { code } = load("lib", "bundleToString")(bundle);
    if (graph.transformOptions?.hot) return code;
    const sorted = [...graph.dependencies.values()].sort((a, b) =>
        options.createModuleId(a.path) - options.createModuleId(b.path),
    );
    const map = load(serializers, "sourceMapString")([...pre, ...sorted], options);
    return { code, map };
};

export function virtualModule(file: string, code: string) {
    return {
        path: file,
        dependencies: new Map(),
        inverseDependencies: new Set(),
        getSource: () => Buffer.from(code),
        output: [{
            type: "js/script/virtual",
            data: {
                code, map: [], functionMap: null,
                lineCount: code.split(/\r\n?|\n|\u2028|\u2029/).length,
            },
        }],
    };
}

const globalAliases = ["global", "globalThis", "self", "window"];

// A dynamic access or a bare alias can use the Proxy without contributing
// any named permissions. Reuse Babel's bindings from the global analysis.
function usesSandboxGlobal(ast: t.File) {
    let used = true;
    traverse(ast, {
        FunctionExpression(path) {
            const first = path.node.params[0];
            const binding = t.isIdentifier(first) && path.scope.getOwnBinding(first.name);
            // The factory can also receive the global via arguments[0].
            used = !!(binding && (binding.referenced || !binding.constant)) ||
                path.scope.hasGlobal("arguments") ||
                globalAliases.some(name => path.scope.hasGlobal(name));
            path.stop();
        },
    });
    return used;
}

export function transformModule(
    module: MetroModule,
    defineName: string,
    globals: GlobalPolicy,
    { sandbox, strict, shadow, skipEmpty }: {
        sandbox: boolean;
        strict: boolean;
        shadow: string[];
        skipEmpty: boolean;
    },
) {
    const output = module.output.find(item => item.type.startsWith("js/module"));
    if (!output) {
        throw new Error(`[Warden] Missing Metro factory in ${module.path}`);
    }
    const { code, map } = output.data;
    try {
        const ast = parse(code, { sourceType: "script", strictMode: strict });
        const [statement] = ast.program.body;
        const call = t.isExpressionStatement(statement) ? statement.expression : undefined;
        if (ast.program.body.length !== 1 || !t.isCallExpression(call) ||
            !t.isIdentifier(call.callee, { name: defineName }) ||
            call.arguments.length !== 1 || !t.isFunctionExpression(call.arguments[0])) {
            throw new Error(`Expected ${defineName}(function (...) {...})`);
        }
        const fn = call.arguments[0];
        if (fn.params.length && !t.isIdentifier(fn.params[0])) {
            throw new Error("Invalid Metro global parameter");
        }
        // Analyze the factory without treating the registration call as a grant.
        ast.program.body = [t.expressionStatement(fn)];
        const detected = analyzeGlobalAccess(ast, fn);
        mergeGlobalAccess(globals, detected);
        if (!sandbox) return { module, skipped: false };

        // Dropping the outer function must not silently drop its strict mode.
        // Non-simple parameter lists cannot have a local "use strict" directive.
        const skipped = skipEmpty && Object.keys(detected).length === 0 &&
            (!strict || fn.params.every(param => t.isIdentifier(param))) &&
            !usesSandboxGlobal(ast);
        if (skipped && (!strict || fn.body.directives.some(d => d.value.value === "use strict"))) {
            return { module, skipped };
        }

        // Insert only single-line text and shift the affected raw mappings.
        const directive = strict ? '"use strict";' : "";
        const aliases = [...globalAliases, ...shadow.filter(name => name in detected)];
        const prefix = skipped ? directive : `function(${aliases.join(",")}){${directive}return `;
        const suffix = skipped ? "" : "}";
        const start = skipped ? fn.body.start! + 1 : fn.start!;
        const end = fn.end!;
        const first = skipped ? fn.body.loc!.start : fn.loc!.start;
        const firstColumn = first.column + (skipped ? 1 : 0);
        const last = fn.loc!.end;
        const shifted = map?.map(segment => {
            const [line, column] = segment;
            let shift = line === first.line && column >= firstColumn ? prefix.length : 0;
            if (line === last.line && column >= last.column) shift += suffix.length;
            return shift ? [line, column + shift, ...segment.slice(2)] as const : segment;
        });
        const data = {
            ...output.data,
            code: code.slice(0, start) + prefix + code.slice(start, end) + suffix + code.slice(end),
            ...(shifted && { map: shifted }),
        };
        const transformed = {
            ...module,
            output: module.output.map(item => item === output ? { ...output, data } : item),
        };
        return { module: transformed, skipped };
    } catch (error) {
        throw new Error(`[Warden] Cannot protect ${module.path}: ${errorMessage(error)}`);
    }
}

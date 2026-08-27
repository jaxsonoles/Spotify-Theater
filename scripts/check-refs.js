#!/usr/bin/env node
/**
 * Find identifiers that are READ but never declared in any enclosing scope.
 *
 * `node --check` only validates syntax, so it happily accepts a leftover
 * reference to a variable an edit removed. That surfaces at runtime as a
 * ReferenceError - and inside a try/catch it can look like something else
 * entirely. This catches it before the browser does.
 *
 * Covers both plain .js files and the inline <script> blocks in .html files.
 *
 * Usage: npm run lint          (checks everything)
 *        node scripts/check-refs.js path/to/file.js
 */
const fs = require('fs');
const path = require('path');

let acorn, walk;
try {
    acorn = require('acorn');
    walk = require('acorn-walk');
} catch {
    console.error('This check needs acorn. Run: npm install');
    process.exit(1);
}

/** Pull the inline script blocks out of an HTML file. */
function extractInlineScripts(html) {
    const pattern = /<script(?![^>]*\bsrc=)[^>]*>([\s\S]*?)<\/script>/g;
    const blocks = [];
    let match;
    while ((match = pattern.exec(html)) !== null) blocks.push(match[1]);
    return blocks.join('\n;\n');
}

function sourceFor(file) {
    const raw = fs.readFileSync(file, 'utf8');
    return path.extname(file).toLowerCase() === '.html' ? extractInlineScripts(raw) : raw;
}

const BROWSER_GLOBALS = new Set([
    'window', 'document', 'console', 'localStorage', 'sessionStorage', 'navigator',
    'location', 'history', 'fetch', 'setTimeout', 'setInterval', 'clearTimeout',
    'clearInterval', 'requestAnimationFrame', 'cancelAnimationFrame', 'alert',
    'confirm', 'prompt', 'crypto', 'performance', 'screen', 'URL', 'URLSearchParams',
    'Image', 'Audio', 'Event', 'CustomEvent', 'FormData', 'Headers', 'Request',
    'Response', 'AbortController', 'IntersectionObserver', 'MutationObserver',
    'ResizeObserver', 'getComputedStyle', 'matchMedia', 'btoa', 'atob',
    'Math', 'JSON', 'Object', 'Array', 'String', 'Number', 'Boolean', 'Date',
    'RegExp', 'Error', 'TypeError', 'RangeError', 'Promise', 'Map', 'Set',
    'WeakMap', 'WeakSet', 'Symbol', 'Proxy', 'Reflect', 'BigInt', 'Intl',
    'parseInt', 'parseFloat', 'isNaN', 'isFinite', 'encodeURIComponent',
    'decodeURIComponent', 'encodeURI', 'decodeURI', 'globalThis', 'undefined',
    'NaN', 'Infinity', 'structuredClone', 'queueMicrotask', 'DOMParser',
    'Node', 'Element', 'HTMLElement', 'NodeList', 'DocumentFragment', 'Blob',
    'Uint8Array', 'Int8Array', 'Uint16Array', 'Float32Array', 'ArrayBuffer',
    'EventSource', 'WebSocket', 'FileReader', 'File', 'DataTransfer',
    // Node globals, for the server-side files.
    'require', 'module', 'exports', '__dirname', '__filename', 'process',
    'Buffer', 'global', 'setImmediate', 'TextEncoder', 'TextDecoder',
]);

/** Analyse one source string; returns a list of "line N: name" problems. */
function analyse(src) {
    const ast = acorn.parse(src, { ecmaVersion: 'latest', locations: true });
    // Build a scope chain.
    const scopes = new Map(); // node -> {parent, names:Set}
    function makeScope(node, parent) {
        const scope = { parent, names: new Set() };
        scopes.set(node, scope);
        return scope;
    }
    const globalScope = makeScope(ast, null);
    
    function declarePattern(pattern, scope) {
        if (!pattern) return;
        switch (pattern.type) {
            case 'Identifier': scope.names.add(pattern.name); break;
            case 'ObjectPattern': pattern.properties.forEach(p =>
                declarePattern(p.type === 'RestElement' ? p.argument : p.value, scope)); break;
            case 'ArrayPattern': pattern.elements.forEach(e => declarePattern(e, scope)); break;
            case 'AssignmentPattern': declarePattern(pattern.left, scope); break;
            case 'RestElement': declarePattern(pattern.argument, scope); break;
        }
    }
    
    const FUNCTION_TYPES = new Set(['FunctionDeclaration', 'FunctionExpression', 'ArrowFunctionExpression']);
    
    // Pass 1: create scopes and record declarations.
    (function collect(node, scope) {
        if (!node || typeof node.type !== 'string') return;
    
        let childScope = scope;
        if (FUNCTION_TYPES.has(node.type)) {
            childScope = makeScope(node, scope);
            node.params.forEach(p => declarePattern(p, childScope));
            if (node.id) scope.names.add(node.id.name);
        } else if (node.type === 'BlockStatement' || node.type === 'ForStatement'
            || node.type === 'ForOfStatement' || node.type === 'ForInStatement') {
            childScope = makeScope(node, scope);
        } else if (node.type === 'CatchClause') {
            childScope = makeScope(node, scope);
            declarePattern(node.param, childScope);
        } else if (node.type === 'FunctionDeclaration') {
            scope.names.add(node.id.name);
        }
    
        if (node.type === 'VariableDeclaration') {
            node.declarations.forEach(d => declarePattern(d.id, childScope));
        }
        if (node.type === 'ClassDeclaration' && node.id) scope.names.add(node.id.name);
    
        for (const key of Object.keys(node)) {
            if (key === 'type' || key === 'loc' || key === 'start' || key === 'end') continue;
            const value = node[key];
            if (Array.isArray(value)) value.forEach(v => collect(v, childScope));
            else if (value && typeof value.type === 'string') collect(value, childScope);
        }
    })(ast, globalScope);
    
    // Pass 2: resolve every read.
    const problems = [];
    walk.ancestor(ast, {
        Identifier(node, _state, ancestors) {
            const parent = ancestors[ancestors.length - 2];
            if (!parent) return;
            // Skip anything that isn't a variable read.
            if (parent.type === 'MemberExpression' && parent.property === node && !parent.computed) return;
            if (parent.type === 'Property' && parent.key === node && !parent.computed) return;
            if (parent.type === 'MethodDefinition' && parent.key === node) return;
            if (FUNCTION_TYPES.has(parent.type) && parent.id === node) return;
            if (parent.type === 'VariableDeclarator' && parent.id === node) return;
            if (parent.type === 'ClassDeclaration' && parent.id === node) return;
            if (parent.type === 'LabeledStatement' || parent.type === 'BreakStatement'
                || parent.type === 'ContinueStatement') return;
            if (BROWSER_GLOBALS.has(node.name)) return;
    
            // Walk the ancestor chain looking for a scope that declares it.
            for (let i = ancestors.length - 1; i >= 0; i--) {
                const scope = scopes.get(ancestors[i]);
                if (scope && scope.names.has(node.name)) return;
            }
            problems.push(`  line ${node.loc.start.line}: ${node.name}`);
        },
    });
    return [...new Set(problems)];
}

/* ------------------------------------------------------------------------ */

const DEFAULT_TARGETS = [
    'server.js',
    'videoIndex.js',
    'videoLibrary.js',
    'auth.js',
    'index.html',
    'callback.html',
    'signin.html',
    'scripts/setup.js',
];

const root = path.join(__dirname, '..');
const targets = process.argv.length > 2 ? process.argv.slice(2) : DEFAULT_TARGETS;

let failures = 0;
for (const target of targets) {
    const file = path.isAbsolute(target) ? target : path.join(root, target);
    if (!fs.existsSync(file)) {
        console.log(`  skip   ${target} (not found)`);
        continue;
    }

    let problems;
    try {
        problems = analyse(sourceFor(file));
    } catch (error) {
        console.log(`  ERROR  ${target}: ${error.message}`);
        failures++;
        continue;
    }

    if (problems.length) {
        failures++;
        console.log(`  FAIL   ${target}`);
        problems.forEach(p => console.log('  ' + p));
    } else {
        console.log(`  ok     ${target}`);
    }
}

if (failures) {
    console.log(`\n${failures} file(s) reference identifiers that are never declared.`);
    process.exit(1);
}
console.log('\nNo undeclared identifiers.');

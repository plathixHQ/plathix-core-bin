'use strict';

/**
 * Registry of JS mutation kinds. A kind is created only together with its proof: `example` is the code, a WEAK test (calls
 * the code but asserts nothing, so a mutant of this kind must survive) and a DENSE test (asserts the values, so every mutant
 * of this kind must be caught). A kind without proof is refused at load time, so the mutator can never hold a kind that has
 * not shown it can catch anything. The canary walks this registry and builds its fixtures from `example`: it has no
 * hand-written fixtures of its own.
 */

const KINDS = [];

function defineKind({ id, nodes, apply, example }) {
  if (typeof id !== 'string' || id.trim() === '') {
    throw new TypeError('mutation kind: an id is required');
  }
  if (KINDS.some((k) => k.id === id)) {
    throw new Error(`mutation kind ${id}: the id is taken`);
  }
  if (!Array.isArray(nodes) || nodes.length === 0 || nodes.some((n) => typeof n !== 'string')) {
    throw new TypeError(`mutation kind ${id}: a list of node types is required`);
  }
  if (typeof apply !== 'function') {
    throw new TypeError(`mutation kind ${id}: an apply function is required`);
  }
  const ok = (s) => typeof s === 'string' && s.trim() !== '';
  if (!example || !ok(example.code) || !ok(example.weakTest) || !ok(example.denseTest) || example.weakTest === example.denseTest) {
    throw new TypeError(`mutation kind ${id}: example { code, weakTest, denseTest } is required — three different non-empty texts`);
  }
  const kind = Object.freeze({ id, nodes: Object.freeze([...nodes]), apply, example: Object.freeze({ ...example }) });
  KINDS.push(kind);
  return kind;
}

const SWAP = {
  '===': '!==', '!==': '===', '==': '!=', '!=': '==',
  '<': '>=', '<=': '>', '>': '<=', '>=': '<',
};

const imp = (name) => `import { ${name} } from '../mod.js';\n`;

defineKind({
  id: 'binary-swap',
  nodes: ['BinaryExpression'],
  apply(p, { add, src }) {
    const n = p.node;
    if (SWAP[n.operator]) {
      add(n, `${src(n.left)} ${SWAP[n.operator]} ${src(n.right)}`, `${n.operator} → ${SWAP[n.operator]}`);
    }
  },
  example: {
    code: 'export function big( v ) {\n    return v > 10;\n}\n',
    weakTest: `${imp('big')}it( 'runs', () => { expect( () => big( 11 ) ).not.toThrow(); } );\n`,
    denseTest: `${imp('big')}it( 'above', () => { expect( big( 11 ) ).toBe( true ); } );\nit( 'edge', () => { expect( big( 10 ) ).toBe( false ); } );\nit( 'below', () => { expect( big( 9 ) ).toBe( false ); } );\n`,
  },
});

defineKind({
  id: 'logical-side',
  nodes: ['LogicalExpression'],
  apply(p, { add, src }) {
    const n = p.node;
    add(n, `(${src(n.left)})`, `${n.operator} → left side only`);
    add(n, `(${src(n.right)})`, `${n.operator} → right side only`);
  },
  example: {
    code: 'export function both( a, b ) {\n    return a && b;\n}\n',
    weakTest: `${imp('both')}it( 'runs', () => { expect( () => both( 1, 2 ) ).not.toThrow(); } );\n`,
    denseTest: `${imp('both')}it( 'left false', () => { expect( both( 0, 5 ) ).toBe( 0 ); } );\nit( 'both true', () => { expect( both( 1, 5 ) ).toBe( 5 ); } );\n`,
  },
});

defineKind({
  id: 'conditional-branch',
  nodes: ['ConditionalExpression'],
  apply(p, { add, src }) {
    const n = p.node;
    add(n, `(${src(n.consequent)})`, '?: → then only');
    add(n, `(${src(n.alternate)})`, '?: → else only');
  },
  example: {
    code: "export function word( v ) {\n    return v ? 'yes' : 'no';\n}\n",
    weakTest: `${imp('word')}it( 'runs', () => { expect( () => word( 1 ) ).not.toThrow(); } );\n`,
    denseTest: `${imp('word')}it( 'then', () => { expect( word( 1 ) ).toBe( 'yes' ); } );\nit( 'else', () => { expect( word( 0 ) ).toBe( 'no' ); } );\n`,
  },
});

defineKind({
  id: 'if-branch-removed',
  nodes: ['IfStatement'],
  apply(p, { add }) {
    const n = p.node;
    if (n.consequent.type === 'BlockStatement' && n.consequent.body.length > 0) {
      add(n.consequent, '{}', 'then branch removed');
    }
    if (n.alternate && n.alternate.type === 'BlockStatement' && n.alternate.body.length > 0) {
      add(n.alternate, '{}', 'else branch removed');
    }
  },
  example: {
    code: "export function pick( v ) {\n    let r = 'none';\n    if ( v ) {\n        r = 'then';\n    } else {\n        r = 'else';\n    }\n    return r;\n}\n",
    weakTest: `${imp('pick')}it( 'runs', () => { expect( () => pick( 1 ) ).not.toThrow(); } );\n`,
    denseTest: `${imp('pick')}it( 'then', () => { expect( pick( 1 ) ).toBe( 'then' ); } );\nit( 'else', () => { expect( pick( 0 ) ).toBe( 'else' ); } );\n`,
  },
});

defineKind({
  id: 'boolean-flip',
  nodes: ['BooleanLiteral'],
  apply(p, { add }) {
    add(p.node, p.node.value ? 'false' : 'true', `${p.node.value} → ${!p.node.value}`);
  },
  example: {
    code: 'export function yes() {\n    const flag = true;\n    return flag;\n}\n',
    weakTest: `${imp('yes')}it( 'runs', () => { expect( () => yes() ).not.toThrow(); } );\n`,
    denseTest: `${imp('yes')}it( 'true', () => { expect( yes() ).toBe( true ); } );\n`,
  },
});

defineKind({
  id: 'not-removed',
  nodes: ['UnaryExpression'],
  apply(p, { add, src }) {
    if (p.node.operator === '!') {
      add(p.node, `(${src(p.node.argument)})`, '! removed');
    }
  },
  example: {
    code: 'export function negate( v ) {\n    return !v;\n}\n',
    weakTest: `${imp('negate')}it( 'runs', () => { expect( () => negate( 1 ) ).not.toThrow(); } );\n`,
    denseTest: `${imp('negate')}it( 'truthy', () => { expect( negate( 1 ) ).toBe( false ); } );\nit( 'falsy', () => { expect( negate( 0 ) ).toBe( true ); } );\n`,
  },
});

defineKind({
  id: 'return-undefined',
  nodes: ['ReturnStatement'],
  apply(p, { add }) {
    if (p.node.argument) {
      add(p.node, 'return undefined;', 'return → undefined');
    }
  },
  example: {
    code: 'export function seven() {\n    return 7;\n}\n',
    weakTest: `${imp('seven')}it( 'runs', () => { expect( () => seven() ).not.toThrow(); } );\n`,
    denseTest: `${imp('seven')}it( 'value', () => { expect( seven() ).toBe( 7 ); } );\n`,
  },
});

defineKind({
  id: 'call-statement-removed',
  nodes: ['ExpressionStatement'],
  // A call used as a statement (a side effect: dispatchEvent, fetch, addEventListener, hooks.doAction…) — the tests must go
  // red without it. super() is not mutated (the result does not build) and neither is console.* (no observable effect).
  apply(p, { add }) {
    let call = p.node.expression;
    if (call.type === 'AwaitExpression') {
      call = call.argument;
    }
    if (call.type !== 'CallExpression' && call.type !== 'OptionalCallExpression') {
      return;
    }
    const callee = call.callee;
    if (callee.type === 'Super' || (callee.type === 'MemberExpression' && callee.object.type === 'Identifier' && callee.object.name === 'console')) {
      return;
    }
    add(p.node, ';', 'call statement removed');
  },
  example: {
    code: 'export function fill( list ) {\n    list.push( 1 );\n}\n',
    weakTest: `${imp('fill')}it( 'runs', () => { expect( () => fill( [] ) ).not.toThrow(); } );\n`,
    denseTest: `${imp('fill')}it( 'pushes', () => { const list = []; fill( list ); expect( list ).toEqual( [ 1 ] ); } );\n`,
  },
});

defineKind({
  id: 'function-body-empty',
  nodes: ['Function'],
  apply(p, { add }) {
    const body = p.node.body;
    if (body.type === 'BlockStatement' && body.body.length > 0 && !p.node.generator) {
      add(body, '{}', 'function body emptied');
    }
  },
  example: {
    code: 'export function mark( o ) {\n    o.done = true;\n}\n',
    weakTest: `${imp('mark')}it( 'runs', () => { expect( () => mark( {} ) ).not.toThrow(); } );\n`,
    denseTest: `${imp('mark')}it( 'marks', () => { const o = {}; mark( o ); expect( o.done ).toBe( true ); } );\n`,
  },
});

module.exports = { KINDS, defineKind };

import { validateModuleAbi } from "../weave.mjs";

const HEADER = [0x00, 0x61, 0x73, 0x6d, 0x01, 0x00, 0x00, 0x00];
const CONTROLS = [
  "__weave_state",
  "__weave_flag",
  "__weave_entry",
  "__weave_ctr",
  "__weave_sp",
  "__weave_stack_base",
  "__weave_stack_end",
  "__weave_rbase",
];
const META_TYPES = new Map([["i32", 0], ["i64", 1]]);
const CORE_TYPES = new Map([["i32", 0x7f], ["i64", 0x7e]]);

function uleb(value) {
  const bytes = [];
  do {
    let byte = value & 0x7f;
    value = Math.floor(value / 128);
    if (value !== 0) byte |= 0x80;
    bytes.push(byte);
  } while (value !== 0);
  return bytes;
}

function sleb(value) {
  const bytes = [];
  let more = true;
  while (more) {
    let byte = value & 0x7f;
    value >>= 7;
    const sign = (byte & 0x40) !== 0;
    more = !((value === 0 && !sign) || (value === -1 && sign));
    if (more) byte |= 0x80;
    bytes.push(byte);
  }
  return bytes;
}

function name(value) {
  const bytes = [...new TextEncoder().encode(value)];
  return [...uleb(bytes.length), ...bytes];
}

function section(id, payload) {
  return [id, ...uleb(payload.length), ...payload];
}

function encodeTypes(types) {
  return [
    ...uleb(types.length),
    ...types.flatMap(({ params, results }) => [
      0x60,
      ...uleb(params.length),
      ...params.map((type) => CORE_TYPES.get(type)),
      ...uleb(results.length),
      ...results.map((type) => CORE_TYPES.get(type)),
    ]),
  ];
}

function encodeMeta(entries, imports) {
  const bytes = [...new TextEncoder().encode("WVMT"), 1, 0, 1, 0, 0, 0];
  const u16 = (value) => bytes.push(value & 0xff, (value >> 8) & 0xff);
  const u32 = (value) => bytes.push(
    value & 0xff,
    (value >> 8) & 0xff,
    (value >> 16) & 0xff,
    (value >> 24) & 0xff,
  );
  const string = (value) => {
    const encoded = [...new TextEncoder().encode(value)];
    u32(encoded.length);
    bytes.push(...encoded);
  };
  const types = (values) => {
    u16(values.length);
    for (const value of values) bytes.push(META_TYPES.get(value));
  };
  u16(entries.length);
  for (const entry of entries) {
    string(entry.name);
    types(entry.params);
    types(entry.results);
  }
  u16(1);
  string("memory");
  u16(imports.length);
  for (const imported of imports) {
    string(imported.module);
    string(imported.name);
    types(imported.params);
    types(imported.results);
  }
  u16(CONTROLS.length);
  for (const control of CONTROLS) string(control);
  u32(0);
  u32(16);
  return bytes;
}

function functionBody(instructions, localTypes = []) {
  const declarations = localTypes.length === 0
    ? [0]
    : [
      ...uleb(localTypes.length),
      ...localTypes.flatMap((type) => [1, CORE_TYPES.get(type)]),
    ];
  const body = [...declarations, ...instructions, 0x0b];
  return [...uleb(body.length), ...body];
}

function i32Const(value) {
  return [0x41, ...sleb(value)];
}

function i64Const(value) {
  return [0x42, ...sleb(value)];
}

function setGlobal(index, value) {
  return [...i32Const(value), 0x24, ...uleb(index)];
}

function selectEntry(index) {
  return [...setGlobal(2, index), ...setGlobal(7, 0)];
}

function i32Store(offset = 0) {
  return [0x36, 0x02, ...uleb(offset)];
}

function i32Load(offset = 0) {
  return [0x28, 0x02, ...uleb(offset)];
}

function entryBody(index, instructions) {
  return functionBody([...selectEntry(index), ...setGlobal(1, 0), ...instructions]);
}

const entries = [
  { name: "add", params: [], results: ["i32"] },
  { name: "wide", params: [], results: ["i64"] },
  { name: "loop", params: ["i32"], results: ["i32"] },
  { name: "read", params: [], results: ["i32"] },
  { name: "checkpoint", params: [], results: ["i32"] },
];
const hostImports = [
  { module: "host", name: "value", params: [], results: ["i32"] },
  { module: "host", name: "wide", params: [], results: ["i64"] },
  { module: "host", name: "tick", params: ["i32"], results: ["i32"] },
  { module: "host", name: "load", params: [], results: ["i32"] },
  { module: "host", name: "first", params: [], results: ["i32"] },
  { module: "host", name: "second", params: [], results: ["i32"] },
];

export function jspiReturnWasm() {
  const types = [
    { params: [], results: [] },             // init and resume
    { params: [], results: ["i32"] },        // i32 imports and entries
    { params: [], results: ["i64"] },        // i64 import and entry
    { params: ["i32"], results: ["i32"] },   // loop helper and tick import
    { params: [], results: ["i32"] },        // weave.poll
    { params: ["i32"], results: ["i32"] },   // loop entry
  ];
  const functionImports = [
    { module: "host", name: "value", type: 1 },
    { module: "host", name: "wide", type: 2 },
    { module: "host", name: "tick", type: 3 },
    { module: "host", name: "load", type: 1 },
    { module: "host", name: "first", type: 1 },
    { module: "host", name: "second", type: 1 },
    { module: "weave", name: "poll", type: 4 },
  ];
  const functionTypeIndices = [0, 0, 3, 1, 2, 5, 1, 1];
  const functionExports = [
    ["__weave_init", 7],
    ["__weave_resume", 8],
    ...entries.map(({ name: entry }, index) => [entry, 10 + index]),
  ];
  const exports = [
    ...functionExports.flatMap(([exportName, index]) => [
      ...name(exportName), 0, ...uleb(index),
    ]),
    ...name("memory"), 2, 0,
    ...CONTROLS.flatMap((control, index) => [
      ...name(control), 3, ...uleb(index),
    ]),
  ];
  const init = functionBody([
    ...i32Const(0), 0x10, 3, ...i32Store(64),
  ]);
  const resume = functionBody([
    ...setGlobal(0, 0),
    ...setGlobal(1, 0),
    ...i32Const(0), ...i32Const(0), ...i32Load(64), 0x10, 5, 0x6a,
    ...i32Store(0),
  ]);
  const helper = functionBody([
    ...i32Const(0), 0x21, 1,
    ...i32Const(0), 0x21, 2,
    0x02, 0x40,
      0x03, 0x40,
        0x20, 1, 0x20, 0, 0x4f, 0x0d, 1,
        0x20, 1, ...i32Const(1), 0x6a, 0x22, 1,
        0x10, 2,
        0x20, 2, 0x6a, 0x21, 2,
        0x0c, 0,
      0x0b,
    0x0b,
    0x20, 2,
  ], ["i32", "i32"]);
  const add = entryBody(0, [
    ...i32Const(0),
    0x10, 0, ...i32Const(5), 0x6a,
    ...i32Store(0),
    ...i32Const(0), ...i32Load(0),
  ]);
  const wide = entryBody(1, [
    ...i32Const(0),
    0x10, 1, ...i64Const(7), 0x7c,
    0x37, 0x03, 0,
    ...i32Const(0), 0x29, 0x03, 0,
  ]);
  const loop = functionBody([
    ...selectEntry(2),
    ...i32Const(0),
    0x20, 0, 0x10, 9,
    ...i32Store(0),
    ...i32Const(0), ...i32Load(0),
  ]);
  const read = entryBody(3, [
    ...i32Const(0), ...i32Const(0), ...i32Load(64),
    ...i32Store(0),
    ...i32Const(0), ...i32Load(0),
  ]);
  const checkpoint = entryBody(4, [
    ...i32Const(0), 0x10, 4, ...i32Store(64),
    0x10, 6,
    0x04, 0x40,
      ...setGlobal(0, 1),
      ...setGlobal(1, 1),
      ...i32Const(0),
      0x0f,
    0x0b,
    ...i32Const(0), ...i32Const(0), ...i32Load(64), 0x10, 5, 0x6a,
    ...i32Store(0),
    ...i32Const(0), ...i32Load(0),
  ]);
  const codeBodies = [init, resume, helper, add, wide, loop, read, checkpoint];
  const memoryAndGlobals = [
    ...section(5, [1, 0, 1]),
    ...section(6, [
      ...uleb(CONTROLS.length),
      ...CONTROLS.flatMap(() => [0x7f, 1, 0x41, 0, 0x0b]),
    ]),
  ];
  const wasm = Uint8Array.from([
    ...HEADER,
    ...section(1, encodeTypes(types)),
    ...section(2, [
      ...uleb(functionImports.length),
      ...functionImports.flatMap(({ module, name: importName, type }) => [
        ...name(module), ...name(importName), 0, ...uleb(type),
      ]),
    ]),
    ...section(3, [
      ...uleb(functionTypeIndices.length),
      ...functionTypeIndices.flatMap((type) => uleb(type)),
    ]),
    ...memoryAndGlobals,
    ...section(7, [
      ...uleb(functionExports.length + 1 + CONTROLS.length),
      ...exports,
    ]),
    ...section(10, [
      ...uleb(codeBodies.length),
      ...codeBodies.flat(),
    ]),
    ...section(0, [...name("weave.meta"), ...encodeMeta(entries, hostImports)]),
  ]);
  if (!WebAssembly.validate(wasm)) {
    try {
      new WebAssembly.Module(wasm);
    } catch (error) {
      throw new Error("generated JSPI return-value fixture is invalid WebAssembly", { cause: error });
    }
    throw new Error("generated JSPI return-value fixture is invalid WebAssembly");
  }
  validateModuleAbi(wasm);
  return wasm;
}

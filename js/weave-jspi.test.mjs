import assert from "node:assert/strict";
import test from "node:test";

import { SourceMigration, WeaveInstance, acceptMigration } from "./weave.mjs";
import { lifecycleWasm } from "./test-support/lifecycle-fixture.mjs";
import { jspiReturnWasm } from "./test-support/jspi-return-fixture.mjs";

const TICK = [{ module: "host", name: "tick" }];
const INITIALIZED = [{ module: "host", name: "initialized" }];
const RETURNING_IMPORTS = [
  "value", "wide", "tick", "load", "first", "second",
].map((name) => ({ module: "host", name }));

function deferred() {
  let resolve;
  let reject;
  const promise = new Promise((yes, no) => { resolve = yes; reject = no; });
  return { promise, resolve, reject };
}

function services({ initialized, tick, snapshot, restore } = {}) {
  return new Map([["jspi.host.v1", {
    imports: {
      host: {
        initialized: initialized ?? (() => {}),
        tick: tick ?? (() => {}),
      },
    },
    snapshot: snapshot ?? (() => new Uint8Array()),
    restore: restore ?? (() => {}),
  }]]);
}

function instance({ imports, opts, snapshot, restore } = {}) {
  return new WeaveInstance(
    lifecycleWasm(),
    services({ ...imports, snapshot, restore }),
    opts,
  );
}

async function initializedInstance(options = {}) {
  const inst = instance(options);
  await inst.instantiate();
  const initialized = inst.init();
  if (options.opts?.suspendingImports?.length) await initialized;
  return inst;
}

async function turn() {
  await new Promise((resolve) => setImmediate(resolve));
}

function returnValueInstance(imports, opts = {}) {
  const hostImports = Object.fromEntries(
    RETURNING_IMPORTS.map(({ name }) => [name, imports[name] ?? (() => Promise.resolve(0))]),
  );
  return new WeaveInstance(
    jspiReturnWasm(),
    new Map([["jspi.return.v1", {
      imports: { host: hostImports },
      snapshot: () => new Uint8Array(),
      restore: () => {},
    }]]),
    { ...opts, suspendingImports: RETURNING_IMPORTS },
  );
}

async function initializedReturnValueInstance(imports, opts = {}) {
  const inst = returnValueInstance(imports, opts);
  await inst.instantiate();
  await inst.init();
  return inst;
}

test("absent and empty selections preserve synchronous init and Promise rejection", async () => {
  for (const opts of [{}, { suspendingImports: [] }]) {
    const inst = instance({
      imports: { tick: () => Promise.resolve() },
      opts,
    });
    await inst.instantiate();
    assert.equal(inst.init(), undefined);
    await assert.rejects(inst.drive("run", [1]), /host import host\.tick must be synchronous/);
    assert.equal(inst.lifecycle, "failed");
  }
});

test("synchronous mode retains service snapshots during initialization and entry imports", async () => {
  for (const opts of [{}, { suspendingImports: [] }]) {
    let initializationBlobs;
    let entryBlobs;
    const inst = instance({
      imports: {
        initialized() { initializationBlobs = inst.serviceBlobs(); },
        tick() { entryBlobs = inst.serviceBlobs(); },
      },
      opts,
      snapshot: () => Uint8Array.of(7),
    });
    await inst.instantiate();
    assert.equal(inst.init(), undefined);
    assert.deepEqual(initializationBlobs, [["jspi.host.v1", Uint8Array.of(7)]]);
    assert.deepEqual(await inst.drive("run", [1]), { status: "done", results: [1] });
    assert.deepEqual(entryBlobs, [["jspi.host.v1", Uint8Array.of(7)]]);
  }
});

test("suspending import descriptors reject malformed entries and duplicate/reserved selections", () => {
  const invalid = [
    { suspendingImports: {} },
    { suspendingImports: [null] },
    { suspendingImports: ["host.tick"] },
    { suspendingImports: [{ module: "", name: "tick" }] },
    { suspendingImports: [{ module: "host", name: "" }] },
    { suspendingImports: [{ module: "host", name: "tick", extra: true }] },
    { suspendingImports: [{ module: "host" }] },
    { suspendingImports: [{ module: "host", name: "tick" }, { module: "host", name: "tick" }] },
    { suspendingImports: [{ module: "weave", name: "poll" }] },
    { suspendingImports: [Object.create({ module: "host", name: "tick" })] },
  ];
  for (const opts of invalid) {
    assert.throws(() => instance({ opts }), TypeError, JSON.stringify(opts));
  }
});

test("selection is copied and frozen before caller mutation", async () => {
  const descriptor = { module: "host", name: "tick" };
  const selected = [descriptor];
  const inst = instance({ imports: { tick: () => Promise.resolve() }, opts: { suspendingImports: selected } });
  selected.length = 0;
  descriptor.name = "missing";
  assert.throws(() => { inst.suspendingImports = []; }, TypeError);
  assert.equal(Object.isFrozen(inst.suspendingImports), true);
  assert.equal(Object.isFrozen(inst.suspendingImports[0]), true);
  await inst.instantiate();
  await inst.init();
  assert.deepEqual(await inst.drive("run", [1]), { status: "done", results: [1] });

  const nullProto = Object.assign(Object.create(null), { module: "host", name: "tick" });
  const nullProtoInst = instance({
    imports: { tick: () => Promise.resolve() },
    opts: { suspendingImports: [nullProto] },
  });
  await nullProtoInst.instantiate();
  await nullProtoInst.init();
  assert.deepEqual(await nullProtoInst.drive("run", [1]), { status: "done", results: [1] });
});

test("selected names must be declared function imports supplied by JavaScript functions", async () => {
  const missing = instance({ opts: { suspendingImports: [{ module: "host", name: "missing" }] } });
  await assert.rejects(missing.instantiate(), /host\.missing is not a declared function import/);
  assert.equal(missing.lifecycle, "created");

  const nonFunction = instance({
    imports: { tick: 1 },
    opts: { suspendingImports: TICK },
  });
  await assert.rejects(nonFunction.instantiate(), /host\.tick must be supplied as a JavaScript function/);
  assert.equal(nonFunction.lifecycle, "created");

  for (const [module, name] of [
    ["__proto__", "constructor"],
    ["constructor", "toString"],
    ["toString", "__proto__"],
  ]) {
    const edge = instance({ opts: { suspendingImports: [{ module, name }] } });
    await assert.rejects(edge.instantiate(), /is not a declared function import/);
    assert.equal(edge.lifecycle, "created");
  }
});

test("JSPI feature detection names missing APIs and leaves the runtime unchanged", async (t) => {
  for (const [api, replacement, expected] of [
    ["Suspending", undefined, /WebAssembly\.Suspending/],
    ["promising", undefined, /WebAssembly\.promising/],
  ]) {
    const descriptor = Object.getOwnPropertyDescriptor(WebAssembly, api);
    try {
      Object.defineProperty(WebAssembly, api, { ...descriptor, value: replacement });
      const inst = instance({ opts: { suspendingImports: TICK } });
      await assert.rejects(inst.instantiate(), (error) =>
        error instanceof TypeError && expected.test(error.message) && /unsupported runtime/.test(error.message));
      assert.equal(inst.lifecycle, "created");
    } finally {
      Object.defineProperty(WebAssembly, api, descriptor);
    }
  }
  const suspendingDescriptor = Object.getOwnPropertyDescriptor(WebAssembly, "Suspending");
  const promisingDescriptor = Object.getOwnPropertyDescriptor(WebAssembly, "promising");
  try {
    Object.defineProperty(WebAssembly, "Suspending", { ...suspendingDescriptor, value: undefined });
    Object.defineProperty(WebAssembly, "promising", { ...promisingDescriptor, value: undefined });
    for (const opts of [{}, { suspendingImports: [] }]) {
      const inst = instance({ opts });
      await inst.instantiate();
      assert.equal(inst.init(), undefined);
    }
  } finally {
    Object.defineProperty(WebAssembly, "Suspending", suspendingDescriptor);
    Object.defineProperty(WebAssembly, "promising", promisingDescriptor);
  }
});

test("JSPI wrapper construction errors identify the affected import or export", async (t) => {
  const suspendingFailure = new Error("suspender construction failed");
  t.mock.method(WebAssembly, "Suspending", function () { throw suspendingFailure; });
  const importInstance = instance({ opts: { suspendingImports: TICK } });
  await assert.rejects(importInstance.instantiate(), (error) =>
    /host import host\.tick/.test(error.message) && error.cause === suspendingFailure);

  t.mock.restoreAll();
  const promisingFailure = new Error("promising wrapper failed");
  t.mock.method(WebAssembly, "promising", function () { throw promisingFailure; });
  const exportInstance = instance({ opts: { suspendingImports: TICK } });
  await assert.rejects(exportInstance.instantiate(), (error) =>
    /export __weave_init/.test(error.message) && error.cause === promisingFailure);
});

test("selected imports suspend repeatedly inside a woven loop and retain synchronous peers", async () => {
  const events = [];
  const inst = instance({
    imports: {
      tick(value) {
        events.push(`start:${value}`);
        return Promise.resolve().then(() => events.push(`done:${value}`));
      },
      initialized() { events.push("init"); },
    },
    opts: { suspendingImports: TICK, yieldMs: 60_000 },
  });
  await inst.instantiate();
  const init = inst.init();
  assert.ok(init instanceof Promise);
  await init;
  assert.deepEqual(await inst.drive("run", [4]), { status: "done", results: [10] });
  assert.deepEqual(events, [
    "init",
    "start:1", "done:1",
    "start:2", "done:2",
    "start:3", "done:3",
    "start:4", "done:4",
  ]);
});

test("non-selected imports keep rejecting Promise results in JSPI mode", async () => {
  const inst = instance({
    imports: {
      initialized: () => Promise.resolve(),
      tick() {},
    },
    opts: { suspendingImports: TICK },
  });
  await inst.instantiate();
  await assert.rejects(inst.init(), /host import host\.initialized must be synchronous/);
  assert.equal(inst.lifecycle, "failed");
});

for (const [label, implementation] of [
  ["asynchronous rejection", (error) => () => Promise.reject(error)],
  ["synchronous throw", (error) => () => { throw error; }],
]) {
  test(`selected import ${label} fails the guest and propagates the original error`, async () => {
    const error = new Error(`expected ${label}`);
    const inst = await initializedInstance({
      imports: { tick: implementation(error) },
      opts: { suspendingImports: TICK },
    });
    await assert.rejects(inst.drive("run", [1]), (actual) => actual === error);
    assert.equal(inst.lifecycle, "failed");
    await assert.rejects(inst.drive(null, null), /failed/);
  });
}

test("pending invocation owns lifecycle and excludes reentrant operations", async () => {
  const gate = deferred();
  let snapshots = 0;
  const inst = await initializedInstance({
    imports: { tick: () => gate.promise },
    opts: { suspendingImports: TICK },
    snapshot() { snapshots++; return new Uint8Array(); },
  });
  const driving = inst.drive("run", [2]);
  void driving.catch(() => {});
  assert.equal(inst.lifecycle, "running");
  await assert.rejects(inst.drive("run", [1]), /running/);
  await turn();
  assert.equal(inst.lifecycle, "running");
  await assert.rejects(inst.init(), /running/);
  assert.throws(() => inst.checkpoint(), /running/);
  assert.throws(() => inst.restore({}), /running/);
  assert.throws(() => inst.serviceBlobs(), /running/);
  await assert.rejects(inst.instantiate(), /running/);
  assert.throws(() => new SourceMigration({}, inst, "jspi-test"), /running/);
  assert.equal(snapshots, 0);
  gate.resolve();
  assert.deepEqual(await driving, { status: "done", results: [3] });
});

test("abort waits for selected import settlement, unwinds, and resumes without repeating I/O", async () => {
  const gate = deferred();
  const events = [];
  const controller = new AbortController();
  const inst = await initializedInstance({
    imports: {
      tick(value) {
        events.push(value);
        return value === 1 ? gate.promise : Promise.resolve();
      },
    },
    opts: { suspendingImports: TICK, yieldMs: 60_000 },
  });
  const driving = inst.drive("run", [3], undefined, { signal: controller.signal });
  void driving.catch(() => {});
  await turn();
  controller.abort();
  await turn();
  assert.equal(inst.lifecycle, "running");
  await assert.rejects(inst.drive(null, null), /running/);
  assert.throws(() => inst.checkpoint(), /running/);
  gate.resolve();
  await assert.rejects(driving, { name: "AbortError", code: "WEAVE_ABORTED" });
  assert.equal(inst.lifecycle, "paused");
  assert.deepEqual(events, [1]);
  assert.deepEqual(await inst.drive(null, null), { status: "done", results: [6] });
  assert.deepEqual(events, [1, 2, 3]);
});

test("abort followed by selected-import rejection fails instead of publishing a continuation", async () => {
  const gate = deferred();
  const failure = new Error("late import failure");
  const controller = new AbortController();
  const inst = await initializedInstance({
    imports: { tick: () => gate.promise },
    opts: { suspendingImports: TICK },
  });
  const driving = inst.drive("run", [1], undefined, { signal: controller.signal });
  void driving.catch(() => {});
  await turn();
  controller.abort();
  gate.reject(failure);
  await assert.rejects(driving, (error) => error === failure);
  assert.equal(inst.lifecycle, "failed");
});

test("abort does not release ownership for a never-settling selected import", async () => {
  const gate = deferred();
  const controller = new AbortController();
  const inst = await initializedInstance({
    imports: { tick: () => gate.promise },
    opts: { suspendingImports: TICK },
  });
  const driving = inst.drive("run", [1], undefined, { signal: controller.signal });
  void driving.catch(() => {});
  await turn();
  controller.abort();
  await turn();
  await turn();
  assert.equal(inst.lifecycle, "running");
  await assert.rejects(inst.drive(null, null), /running/);
  gate.resolve();
  await assert.rejects(driving, { name: "AbortError" });
  assert.equal(inst.lifecycle, "paused");
});

test("async initialization owns lifecycle until its selected import settles", async () => {
  const gate = deferred();
  const inst = instance({
    imports: { initialized: () => gate.promise },
    opts: { suspendingImports: INITIALIZED },
  });
  await inst.instantiate();
  const initializing = inst.init();
  assert.ok(initializing instanceof Promise);
  assert.equal(inst.lifecycle, "initializing");
  await assert.rejects(inst.init(), /initializing/);
  await assert.rejects(inst.drive("run", [1]), /initializing/);
  assert.throws(() => inst.checkpoint(), /initializing/);
  assert.throws(() => inst.restore({}), /initializing/);
  assert.throws(() => inst.serviceBlobs(), /initializing/);
  await assert.rejects(inst.instantiate(), /initializing/);
  assert.throws(() => new SourceMigration({}, inst, "jspi-test"), /initializing/);
  gate.resolve();
  await initializing;
  assert.equal(inst.lifecycle, "ready");
  assert.deepEqual(await inst.drive("run", [1]), { status: "done", results: [1] });
});

test("async initialization suppresses polls even if pollMode changes while suspended", async () => {
  const gate = deferred();
  const inst = instance({
    imports: { initialized: () => gate.promise },
    opts: { suspendingImports: INITIALIZED, yieldMs: 0 },
  });
  await inst.instantiate();
  const initializing = inst.init();
  assert.equal(inst.lifecycle, "initializing");
  inst.pollMode = "unwind";
  gate.resolve();
  await initializing;
  assert.equal(inst.lifecycle, "ready");
  inst.pollMode = "run";
  assert.deepEqual(await inst.drive("run", [2]), { status: "done", results: [3] });
});

test("rejected async initialization is terminal", async () => {
  const failure = new Error("init failed");
  const inst = instance({
    imports: { initialized: () => Promise.reject(failure) },
    opts: { suspendingImports: INITIALIZED },
  });
  await inst.instantiate();
  await assert.rejects(inst.init(), (error) => error === failure);
  assert.equal(inst.lifecycle, "failed");
  await assert.rejects(inst.init(), /failed/);
});

test("service snapshots stay synchronous and a failed snapshot preserves the held continuation", async () => {
  const background = deferred();
  let mode = "async";
  const inst = await initializedInstance({
    imports: { tick: () => Promise.resolve() },
    opts: { suspendingImports: TICK },
    snapshot() {
      if (mode === "async") return background.promise;
      if (mode === "pending") throw new Error("background operation still pending");
      return new Uint8Array();
    },
  });
  inst.pollMode = { afterPolls: 3 };
  assert.deepEqual(await inst.drive("run", [4], () => "hold"), { status: "held" });
  assert.throws(() => inst.checkpoint(), /host service jspi\.host\.v1 snapshot must be synchronous/);
  assert.equal(inst.lifecycle, "paused");
  background.resolve();
  mode = "pending";
  assert.throws(() => inst.checkpoint(), /background operation still pending/);
  assert.equal(inst.lifecycle, "paused");
  mode = "settled";
  assert.equal(inst.checkpoint().services.length, 1);
  assert.deepEqual(await inst.drive(null, null), { status: "done", results: [10] });
});

test("restore rejects asynchronous service restoration", async () => {
  const source = await initializedInstance({
    imports: { tick: () => Promise.resolve() },
    opts: { suspendingImports: TICK },
  });
  source.pollMode = { afterPolls: 3 };
  await source.drive("run", [3], () => "hold");
  const saved = source.checkpoint();
  const target = instance({
    opts: { suspendingImports: TICK },
    restore: () => Promise.resolve(),
  });
  await target.instantiate();
  assert.throws(() => target.restore(saved), /host service jspi\.host\.v1 restore must be synchronous/);
  assert.equal(target.lifecycle, "failed");
});

test("checkpoint restore resumes through promising __weave_resume and suspends again", async () => {
  const events = [];
  const source = await initializedInstance({
    imports: { tick(value) { events.push(value); return Promise.resolve(); } },
    opts: { suspendingImports: TICK, yieldMs: 60_000 },
  });
  source.pollMode = { afterPolls: 3 };
  assert.deepEqual(await source.drive("run", [6], () => "hold"), { status: "held" });
  const snapshot = source.checkpoint();
  const target = instance({
    imports: { tick(value) { events.push(value); return Promise.resolve(); } },
    opts: { suspendingImports: TICK, yieldMs: 60_000 },
  });
  await target.instantiate();
  target.restore(snapshot);
  assert.deepEqual(await target.drive(null, null), { status: "done", results: [21] });
  assert.deepEqual(events, [1, 2, 3, 4, 5, 6]);
});

test("async scalar import results flow through Wasm i32 and i64 arithmetic", async () => {
  const inst = await initializedReturnValueInstance({
    value: () => Promise.resolve(37),
    wide: () => Promise.resolve(9007199254740993n),
  });
  assert.equal("promisingExports" in inst, false);
  assert.deepEqual(await inst.drive("add", []), { status: "done", results: [42] });
  assert.deepEqual(await inst.drive("wide", []), {
    status: "done",
    results: [9007199254741000n],
  });

  const plainReturn = await initializedReturnValueInstance({
    value: () => 37,
  });
  assert.deepEqual(await plainReturn.drive("add", []), { status: "done", results: [42] });
});

test("nested helper suspends repeatedly and accumulates async import results", async () => {
  const values = [];
  const inst = await initializedReturnValueInstance({
    tick(value) {
      values.push(value);
      return Promise.resolve(value * 3);
    },
  });
  assert.deepEqual(await inst.drive("loop", [4]), {
    status: "done",
    results: [30],
  });
  assert.deepEqual(values, [1, 2, 3, 4]);
});

test("async initialization stores its scalar result for a later entry", async () => {
  const inst = returnValueInstance({
    load: () => Promise.resolve(0x1234),
  });
  await inst.instantiate();
  const initialized = inst.init();
  assert.ok(initialized instanceof Promise);
  await initialized;
  assert.deepEqual(await inst.drive("read", []), {
    status: "done",
    results: [0x1234],
  });
});

test("completed async result can unwind, checkpoint, restore, and call another async import", async () => {
  const events = [];
  const source = await initializedReturnValueInstance({
    first() {
      events.push("first");
      return Promise.resolve(17);
    },
    second() {
      events.push("source-second");
      return Promise.resolve(25);
    },
  });
  source.pollMode = { afterPolls: 0 };
  assert.deepEqual(await source.drive("checkpoint", [], () => "hold"), {
    status: "held",
  });
  assert.deepEqual(events, ["first"]);
  const snapshot = source.checkpoint();
  assert.equal(snapshot.globals.find(([name]) => name === "__weave_flag")[1], 1);

  const target = returnValueInstance({
    first() {
      events.push("target-first");
      return Promise.resolve(-1);
    },
    second() {
      events.push("target-second");
      return Promise.resolve(25);
    },
  });
  await target.instantiate();
  target.restore(snapshot);
  assert.deepEqual(await target.drive(null, null), {
    status: "done",
    results: [42],
  });
  assert.deepEqual(events, ["first", "target-second"]);
});

class MemoryEndpoint {
  constructor() {
    this.bytes = new Uint8Array();
    this.readers = [];
    this.error = null;
  }

  readExact(length) {
    if (this.error) return Promise.reject(this.error);
    return new Promise((resolve, reject) => {
      this.readers.push({ length, resolve, reject });
      this.pump();
    });
  }

  receive(bytes) {
    if (this.error) return;
    const joined = new Uint8Array(this.bytes.length + bytes.length);
    joined.set(this.bytes);
    joined.set(bytes, this.bytes.length);
    this.bytes = joined;
    this.pump();
  }

  pump() {
    while (this.readers.length && this.bytes.length >= this.readers[0].length) {
      const reader = this.readers.shift();
      reader.resolve(this.bytes.slice(0, reader.length));
      this.bytes = this.bytes.slice(reader.length);
    }
  }

  async write(bytes) {
    if (this.error) throw this.error;
    this.peer.receive(bytes.slice());
  }

  close() {
    this.error ??= new Error("test stream closed");
    for (const reader of this.readers.splice(0)) reader.reject(this.error);
  }
}

test("migration precopy and finish reject while a resumed JSPI import is pending without releasing the driver", async (t) => {
  const gate = deferred();
  let pending = false;
  const inst = await initializedInstance({
    imports: { tick: () => pending ? gate.promise : Promise.resolve() },
    opts: { suspendingImports: TICK, yieldMs: 60_000 },
  });
  inst.pollMode = { afterPolls: 3 };
  assert.deepEqual(await inst.drive("run", [6], () => "hold"), { status: "held" });

  const source = new MemoryEndpoint();
  const target = new MemoryEndpoint();
  source.peer = target;
  target.peer = source;
  t.after(() => { source.close(); target.close(); });
  const acceptance = acceptMigration(target, () => services(), {
    suspendingImports: TICK,
    targetReadTimeoutMs: 1_000,
    targetSessionTimeoutMs: 3_000,
  });
  void acceptance.catch(() => {});

  const migration = new SourceMigration(source, inst, "jspi-test", {
    budgetBytes: 1_000,
    maxRounds: 1,
    readTimeoutMs: 1_000,
    commitTimeoutMs: 1_000,
  });
  await migration.handshake();

  let writesAfterHandshake = 0;
  const origWrite = source.write.bind(source);
  source.write = async (bytes) => { writesAfterHandshake++; return origWrite(bytes); };

  pending = true;
  const driving = inst.drive(null, null);
  void driving.catch(() => {});
  assert.equal(inst.lifecycle, "running");
  await assert.rejects(migration.precopyStep(), /running/);
  await assert.rejects(migration.finish(), /running/);
  assert.equal(writesAfterHandshake, 0);
  assert.equal(inst.lifecycle, "running");
  await assert.rejects(inst.drive(null, null), /running/);
  gate.resolve();
  assert.deepEqual(await driving, { status: "done", results: [21] });
  await migration.abort();
  target.close();
  await assert.rejects(acceptance);
});

test("source migration transfers a completed async call and target suspends after COMMIT", async (t) => {
  const events = [];
  const sourceInstance = await initializedInstance({
    imports: { tick(value) { events.push(value); return Promise.resolve(); } },
    opts: { suspendingImports: TICK, yieldMs: 60_000 },
  });
  sourceInstance.pollMode = { afterPolls: 3 };
  assert.deepEqual(await sourceInstance.drive("run", [5], () => "hold"), { status: "held" });

  const source = new MemoryEndpoint();
  const target = new MemoryEndpoint();
  source.peer = target;
  target.peer = source;
  t.after(() => { source.close(); target.close(); });
  const acceptance = acceptMigration(target, () => services({
    tick(value) { events.push(value); return Promise.resolve(); },
  }), {
    suspendingImports: TICK,
    targetReadTimeoutMs: 1_000,
    targetSessionTimeoutMs: 3_000,
    commitAckWriteTimeoutMs: 100,
  });
  void acceptance.catch(() => {});
  const migration = new SourceMigration(source, sourceInstance, "jspi-source", {
    budgetBytes: 1 << 20,
    dirtyPageThreshold: 1_000,
    maxRounds: 1,
    readTimeoutMs: 1_000,
    commitTimeoutMs: 1_000,
  });
  await migration.handshake();
  assert.equal(await migration.precopyStep(), true);
  const result = await migration.finish();
  assert.equal(result.commitConfirmed, true);
  const { inst: targetInstance } = await acceptance;
  assert.deepEqual(await targetInstance.drive(null, null), { status: "done", results: [15] });
  assert.deepEqual(events, [1, 2, 3, 4, 5]);
  assert.equal(sourceInstance.lifecycle, "retired");
});

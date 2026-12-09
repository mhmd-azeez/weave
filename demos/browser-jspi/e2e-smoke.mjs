#!/usr/bin/env node
import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import { spawn } from "node:child_process";
import { fileURLToPath, pathToFileURL } from "node:url";

const HERE = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(HERE, "../..");
const TIMEOUT_MS = 30_000;

function executable(filename) {
  if (!filename) return false;
  try {
    fs.accessSync(filename, fs.constants.X_OK);
    return fs.statSync(filename).isFile();
  } catch {
    return false;
  }
}

function findOnPath(names) {
  for (const name of names) {
    for (const directory of (process.env.PATH ?? "").split(path.delimiter)) {
      const candidate = path.join(directory, name);
      if (executable(candidate)) return candidate;
    }
  }
  return null;
}

function findChrome(explicit) {
  if (explicit) return executable(explicit) ? explicit : null;
  const fixed = process.platform === "darwin"
    ? [
      "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome",
      "/Applications/Chromium.app/Contents/MacOS/Chromium",
    ]
    : process.platform === "win32"
      ? [
        path.join(process.env.PROGRAMFILES ?? "", "Google/Chrome/Application/chrome.exe"),
        path.join(process.env["PROGRAMFILES(X86)"] ?? "", "Google/Chrome/Application/chrome.exe"),
      ]
      : ["/usr/bin/google-chrome", "/usr/bin/google-chrome-stable", "/usr/bin/chromium", "/usr/bin/chromium-browser"];
  return fixed.find(executable) ?? findOnPath(
    process.platform === "win32"
      ? ["chrome.exe", "chromium.exe"]
      : ["google-chrome", "google-chrome-stable", "chromium", "chromium-browser"],
  );
}

function delay(milliseconds) {
  return new Promise((resolve) => setTimeout(resolve, milliseconds));
}

function getJson(url) {
  return new Promise((resolve, reject) => {
    const request = http.get(url, { timeout: 2_000 }, (response) => {
      let body = "";
      response.setEncoding("utf8");
      response.on("data", (chunk) => { body += chunk; });
      response.on("end", () => {
        if (response.statusCode !== 200) {
          reject(new Error(`${url} returned HTTP ${response.statusCode}`));
          return;
        }
        try {
          resolve(JSON.parse(body));
        } catch (error) {
          reject(new Error(`invalid JSON from ${url}: ${error.message}`));
        }
      });
    });
    request.once("timeout", () => request.destroy(new Error(`${url} timed out`)));
    request.once("error", reject);
  });
}

function createServer() {
  const files = new Map([
    ["/", [path.join(HERE, "index.html"), "text/html; charset=utf-8"]],
    ["/weave.mjs", [path.join(ROOT, "js/weave.mjs"), "text/javascript; charset=utf-8"]],
    ["/jspi-return-fixture.mjs", [
      path.join(ROOT, "js/test-support/jspi-return-fixture.mjs"),
      "text/javascript; charset=utf-8",
    ]],
  ]);
  return http.createServer((request, response) => {
    const pathname = new URL(request.url, "http://127.0.0.1").pathname;
    const file = files.get(pathname);
    if (!file) {
      response.writeHead(404, { "content-type": "text/plain; charset=utf-8" });
      response.end(`not found: ${pathname}`);
      return;
    }
    try {
      response.writeHead(200, {
        "content-type": file[1],
        "cache-control": "no-store",
      });
      response.end(fs.readFileSync(file[0]));
    } catch (error) {
      response.writeHead(500, { "content-type": "text/plain; charset=utf-8" });
      response.end(error.message);
    }
  });
}

class CdpClient {
  constructor(url) {
    this.socket = new WebSocket(url);
    this.nextId = 1;
    this.pending = new Map();
    this.exceptions = [];
    this.opened = new Promise((resolve, reject) => {
      this.socket.addEventListener("open", resolve, { once: true });
      this.socket.addEventListener("error", () => reject(new Error("Chrome DevTools WebSocket failed to open")), { once: true });
    });
    this.socket.addEventListener("message", (event) => {
      const message = JSON.parse(String(event.data));
      if (message.id) {
        const pending = this.pending.get(message.id);
        if (!pending) return;
        this.pending.delete(message.id);
        clearTimeout(pending.timer);
        if (message.error) pending.reject(new Error(`CDP ${pending.method}: ${message.error.message}`));
        else pending.resolve(message.result);
      } else if (message.method === "Runtime.exceptionThrown") {
        this.exceptions.push(message.params.exceptionDetails.text);
      }
    });
    this.socket.addEventListener("close", () => {
      for (const { reject, timer } of this.pending.values()) {
        clearTimeout(timer);
        reject(new Error("Chrome DevTools WebSocket closed"));
      }
      this.pending.clear();
    });
  }

  async command(method, params = {}) {
    await this.opened;
    const id = this.nextId++;
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pending.delete(id);
        reject(new Error(`CDP command ${method} timed out`));
      }, TIMEOUT_MS);
      this.pending.set(id, { resolve, reject, timer, method });
      this.socket.send(JSON.stringify({ id, method, params }));
    });
  }

  async evaluate(expression, awaitPromise = false) {
    const result = await this.command("Runtime.evaluate", {
      expression,
      awaitPromise,
      returnByValue: true,
    });
    if (result.exceptionDetails) {
      const detail = result.exceptionDetails.exception?.description ?? result.exceptionDetails.text;
      throw new Error(`browser evaluation failed: ${detail}`);
    }
    return result.result.value;
  }

  close() {
    try { this.socket.close(); } catch { /* already closed */ }
  }
}

let server;
let chrome;
let cdp;
let profile;
let chromeOutput = "";
let cleanupPromise;

async function terminate(child) {
  if (!child || child.exitCode !== null || child.signalCode !== null) return;
  const exited = new Promise((resolve) => child.once("exit", resolve));
  try {
    if (process.platform !== "win32" && child.pid) process.kill(-child.pid, "SIGTERM");
    else child.kill("SIGTERM");
  } catch {
    child.kill("SIGTERM");
  }
  const stopped = await Promise.race([exited.then(() => true), delay(2_000).then(() => false)]);
  if (!stopped) {
    try {
      if (process.platform !== "win32" && child.pid) process.kill(-child.pid, "SIGKILL");
      else child.kill("SIGKILL");
    } catch {
      // The process may have exited after the timeout.
    }
  }
}

async function cleanup() {
  if (cleanupPromise) return cleanupPromise;
  cleanupPromise = (async () => {
    cdp?.close();
    await terminate(chrome);
    if (server?.listening) {
      await new Promise((resolve) => server.close(resolve));
    }
    if (profile) await fs.promises.rm(profile, { recursive: true, force: true });
  })();
  return cleanupPromise;
}

async function waitForDevtoolsPort(timeoutMs) {
  const activePort = path.join(profile, "DevToolsActivePort");
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (chrome.spawnError) throw chrome.spawnError;
    if (chrome.exitCode !== null) {
      throw new Error(`Chrome exited with ${chrome.exitCode}\n${chromeOutput}`);
    }
    try {
      const [port] = fs.readFileSync(activePort, "utf8").trim().split(/\r?\n/);
      const value = Number(port);
      if (Number.isSafeInteger(value) && value > 0) return value;
    } catch {
      // Chrome has not written DevToolsActivePort yet.
    }
    await delay(50);
  }
  throw new Error(`timed out waiting for Chrome DevTools port\n${chromeOutput}`);
}

async function waitForPage(port, pageUrl, timeoutMs) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    try {
      const pages = await getJson(`http://127.0.0.1:${port}/json/list`);
      const page = pages.find((item) => item.type === "page" && item.url.startsWith(pageUrl));
      if (page) return page;
    } catch {
      // DevTools may not be accepting HTTP requests yet.
    }
    await delay(50);
  }
  throw new Error("timed out waiting for the JSPI smoke page in Chrome");
}

async function run(chromePath) {
  if (typeof WebSocket !== "function") {
    throw new Error("Node 22+ with its built-in WebSocket client is required");
  }
  server = createServer();
  await new Promise((resolve, reject) => {
    server.once("error", reject);
    server.listen(0, "127.0.0.1", resolve);
  });
  const { port } = server.address();
  const pageUrl = `http://127.0.0.1:${port}/`;
  profile = await fs.promises.mkdtemp(path.join(os.tmpdir(), "weave-jspi-chrome-"));

  chrome = spawn(chromePath, [
    "--headless=new",
    "--remote-debugging-port=0",
    `--user-data-dir=${profile}`,
    "--remote-allow-origins=*",
    "--no-first-run",
    "--no-default-browser-check",
    "--disable-background-timer-throttling",
    "--disable-backgrounding-occluded-windows",
    "--disable-renderer-backgrounding",
    "--disable-dev-shm-usage",
    pageUrl,
  ], {
    cwd: ROOT,
    stdio: ["ignore", "pipe", "pipe"],
    detached: process.platform !== "win32",
  });
  chrome.spawnError = null;
  chrome.on("error", (error) => { chrome.spawnError = error; });
  for (const stream of [chrome.stdout, chrome.stderr]) {
    stream.setEncoding("utf8");
    stream.on("data", (chunk) => { chromeOutput = `${chromeOutput}${chunk}`.slice(-12_000); });
  }

  const devtoolsPort = await waitForDevtoolsPort(TIMEOUT_MS);
  const page = await waitForPage(devtoolsPort, pageUrl, TIMEOUT_MS);
  cdp = new CdpClient(page.webSocketDebuggerUrl);
  await cdp.opened;
  await cdp.command("Runtime.enable");

  const readyDeadline = Date.now() + TIMEOUT_MS;
  while (Date.now() < readyDeadline) {
    if (cdp.exceptions.length > 0) {
      throw new Error(`browser exceptions:\n${cdp.exceptions.join("\n")}`);
    }
    if (await cdp.evaluate("Boolean(window.__weaveJspiSmoke)")) break;
    await delay(25);
  }
  if (!(await cdp.evaluate("Boolean(window.__weaveJspiSmoke)"))) {
    throw new Error(`JSPI page did not start its checks\n${chromeOutput}`);
  }

  let result;
  try {
    result = await cdp.evaluate("window.__weaveJspiSmoke", true);
  } catch (error) {
    const pageText = await cdp.evaluate("document.querySelector('#result')?.textContent ?? ''").catch(() => "");
    throw new Error(`${error.message}\n${pageText}\n${chromeOutput}`);
  }
  if (cdp.exceptions.length > 0) {
    throw new Error(`browser exceptions:\n${cdp.exceptions.join("\n")}`);
  }
  if (!Array.isArray(result?.checks) || result.checks.length !== 5) {
    throw new Error(`browser returned an unexpected result: ${JSON.stringify(result)}`);
  }
  for (const check of result.checks) process.stdout.write(`ok: ${check}\n`);
  process.stdout.write("PASS: real headless Chrome completed the Weave JSPI smoke test\n");
}

async function main() {
  let explicitChrome = process.env.CHROME_BIN ?? null;
  const args = process.argv.slice(2);
  for (let index = 0; index < args.length; index++) {
    if (args[index] === "--chrome" && index + 1 < args.length) explicitChrome = args[++index];
    else if (args[index] === "--help") {
      process.stdout.write("usage: node demos/browser-jspi/e2e-smoke.mjs [--chrome PATH]\n");
      return;
    } else {
      throw new Error(`unknown argument: ${args[index]}`);
    }
  }
  const chromePath = findChrome(explicitChrome);
  if (!chromePath) {
    throw new Error(explicitChrome
      ? `Chrome executable not found or not executable: ${explicitChrome}`
      : "Chrome/Chromium is required; set CHROME_BIN to its executable");
  }
  try {
    await run(chromePath);
  } finally {
    await cleanup();
  }
}

for (const signal of ["SIGINT", "SIGTERM"]) {
  process.once(signal, () => {
    void cleanup().finally(() => process.exit(128 + (signal === "SIGINT" ? 2 : 15)));
  });
}

if (process.argv[1] && import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href) {
  main().catch(async (error) => {
    process.stderr.write(`FAIL: ${error.stack ?? error}\n`);
    process.exitCode = 1;
    await cleanup();
  });
}

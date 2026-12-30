// Opt-in macOS smoke test. Run from the repository root with Node 22 after both builds.
// tools=$(mktemp -d) && npm install --prefix "$tools" playwright-core@1.66.1
// NODE_PATH="$tools/node_modules" node --import tsx scripts/smoke-desktop-windows.mjs
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { createRequire } from "node:module";

const require = createRequire(import.meta.url);
const { _electron: electron } = require("playwright-core");
const electronPath = require("electron");
const home = fs.mkdtempSync(path.join(os.tmpdir(), "rookery-windows-"));
const cwd = path.join(home, "repo");
const profile = path.join(home, "profile");
const env = { HOME: home, PATH: process.env.PATH, TMPDIR: os.tmpdir(), LANG: "en_US.UTF-8", SHELL: "/bin/sh" };
// Isolate provider discovery, SQLite, Electron storage and shells from the operator.
for (const key of Object.keys(process.env)) delete process.env[key];
Object.assign(process.env, env);

let app, daemon;
try {
  const { loadConfig } = await import("../dist/config.js");
  const { openDb } = await import("../dist/persistence/db.js");
  const { Repositories } = await import("../dist/persistence/repositories.js");
  const { startDaemon } = await import("../dist/daemon/server.js");
  const { fakeQuery } = await import("../test/helpers/fake-query.ts");
  const config = loadConfig({ ROOKERY_HOME: home, ROOKERY_PORT: "0" });
  fs.mkdirSync(cwd);
  const db = openDb(config.dbPath);
  const repos = new Repositories(db);
  repos.setSetting("hasAcceptedDataNotice", "1");
  repos.setSetting("onboardingDone", "1");
  repos.createRepo({ id: "r", name: "Example", path: cwd, description: "test" });
  for (const id of ["Alpha", "Beta"]) {
    repos.createSession({ id, cwd });
    repos.setSessionLabel(id, id);
  }
  repos.createWorker({ id: "w", sessionId: "Alpha", repoPath: cwd, label: "Delta" });
  repos.setWorkerStatus("w", "stopped");
  db.close();

  daemon = await startDaemon({
    config, acquireLock: false,
    queryFn: fakeQuery([
      { type: "assistant", text: "shared reply" },
      { type: "result", subtype: "success", total_cost_usd: 0, num_turns: 1, session_id: "sdk-test" },
    ]),
  });
  app = await electron.launch({
    executablePath: electronPath,
    args: [`--user-data-dir=${profile}`, path.resolve("apps/desktop")],
    env: { ...env, ROOKERY_HOME: home, ROOKERY_PORT: String(daemon.port), ROOKERY_NODE: process.execPath },
  });
  app.context().setDefaultTimeout(10000);
  const row = (page, id) => page.locator(`[data-row-id="${id}"]`);
  const composer = page => page.locator('[contenteditable="true"]').first();
  const newWindow = async action => {
    const [page] = await Promise.all([app.waitForEvent("window", { timeout: 10000 }), action()]);
    return page;
  };
  const openRow = async (page, id) => {
    await row(page, id).click({ button: "right" });
    const peer = await newWindow(() => page.getByText(/^(Open in new window|새 창에서 열기)$/i).click());
    await peer.locator(`[data-row-id="${id}"][aria-current="page"]`).waitFor();
    return peer;
  };
  const close = page => Promise.all([page.waitForEvent("close"), page.evaluate(() => window.rookery.win.close())]);
  const first = await app.firstWindow();
  await row(first, "Alpha").click();
  await composer(first).fill("first draft");
  const second = await openRow(first, "Alpha");
  await composer(second).fill("second draft");
  await first.getByRole("button", { name: /^(Pin Alpha|Alpha 고정)$/ }).click({ force: true });
  await second.getByRole("button", { name: /^(Unpin Alpha|Alpha 고정 해제)$/ }).waitFor();

  const shell = page => page.evaluate(cwd => window.rookery.term.create({ sessionId: "Alpha", cwd }), cwd);
  const ids = page => page.evaluate(async () => (await window.rookery.term.list("Alpha")).map(t => t.id));
  const a = await shell(first), b = await shell(second);
  assert(a.id && b.id);
  assert.notEqual(a.id, b.id);
  await second.evaluate(id => window.rookery.term.kill(id), a.id);
  assert.deepEqual(await ids(first), [a.id]);
  await row(second, "Beta").click();
  await second.reload();
  await second.locator('[data-row-id="Beta"][aria-current="page"]').waitFor();
  assert.deepEqual(await ids(second), [b.id]);
  await row(second, "Alpha").click();
  await second.getByText("second draft", { exact: true }).first().waitFor();
  await composer(first).press("Enter");
  for (const page of [first, second]) {
    await page.getByText("shared reply", { exact: true }).first().waitFor();
    await page.getByText("first draft", { exact: true }).first().waitFor();
    await page.evaluate(async cwd => {
      await window.rookery.ws.resolveRoot({ cwd });
      window.watchCount = 0;
      window.rookery.ws.onTree(root => { if (root === cwd) window.watchCount++; });
      window.rookery.ws.watchTree(cwd);
      await window.rookery.ws.list(cwd);
    }, cwd);
  }
  assert.match(await composer(second).innerText(), /second draft/);
  fs.writeFileSync(path.join(cwd, "before"), "before");
  for (const page of [first, second]) await page.waitForFunction(() => window.watchCount > 0);
  await close(second);
  await first.evaluate(() => { window.watchCount = 0; });
  fs.writeFileSync(path.join(cwd, "after"), "after");
  await first.waitForFunction(() => window.watchCount > 0);
  assert.deepEqual(await ids(first), [a.id]);

  await first.getByRole("button", { name: /^(Repos|레포)$/ }).first().click();
  const worker = await openRow(first, "w");
  assert.equal(await worker.evaluate(() => window.rookery.win.slot), 1);
  assert.deepEqual(await ids(worker), []);
  // CDP's keyboard.press bypasses Electron's before-input-event. Inject at WebContents.
  const handle = await app.browserWindow(worker);
  const third = await newWindow(() => handle.evaluate(win => {
    win.focus();
    for (const type of ["keyDown", "keyUp"]) {
      win.webContents.sendInputEvent({ type, keyCode: "N", modifiers: ["meta", "shift"] });
    }
  }));
  await row(third, "Alpha").waitFor();
  assert.equal(await third.evaluate(() => window.rookery.win.slot), 2);
  await close(first);
  await row(third, "Beta").click();
  assert.equal(await worker.evaluate(() => window.rookery.daemon.status()), "up");
  await close(third);
  await close(worker);
  assert((await fetch(`http://127.0.0.1:${daemon.port}/health`)).ok);
  console.log("PASS: three windows, shared turn and pin, draft/PTY isolation, reload, watches and close");
} finally {
  await app?.close();
  await daemon?.close();
  fs.rmSync(home, { recursive: true, force: true });
}

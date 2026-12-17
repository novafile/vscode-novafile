// End-to-end test of the sealing commands in a real VS Code, run by scripts/e2e.sh:
// lint and quick fix, Seal Secrets, the clear tab with reseal on save, Set Secret,
// and Reveal from the hover. The workspace is a copy of nova/examples/sealed.
const assert = require("node:assert/strict");
const fs = require("node:fs");
const vscode = require("vscode");

const SECRETS = ["correct-horse-battery-staple", "sk_test_not_a_real_token", "bank-demo-token"];

async function waitFor(what, check, ms = 20000) {
  const end = Date.now() + ms;
  for (;;) {
    const value = await check();
    if (value) return value;
    if (Date.now() > end) {
      const all = vscode.languages.getDiagnostics().map(([u, ds]) => `${u.toString()}: ${ds.map((d) => `${d.code?.value ?? d.code} ${d.message}`).join("; ")}`);
      throw new Error(`timed out waiting for ${what}; diagnostics:\n${all.join("\n")}`);
    }
    await new Promise((r) => setTimeout(r, 200));
  }
}

/** The files below `dir` that contain `text`. */
function grep(dir, text) {
  const hits = [];
  for (const entry of fs.readdirSync(dir, { withFileTypes: true, recursive: true })) {
    if (!entry.isFile()) continue;
    const file = `${entry.parentPath}/${entry.name}`;
    if (fs.readFileSync(file).includes(text)) hits.push(file);
  }
  return hits;
}

async function sealedValues() {
  const folder = vscode.workspace.workspaceFolders[0].uri;
  const uri = vscode.Uri.joinPath(folder, "app.nova");
  const onDisk = () => fs.readFileSync(uri.fsPath, "utf8");
  const doc = await vscode.workspace.openTextDocument(uri);
  await vscode.window.showTextDocument(doc);

  // The lint finds the secrets in clear, through the workspace schema.
  const lint = await waitFor("classified-in-clear", () => {
    const d = vscode.languages.getDiagnostics(uri).filter((d) => String(d.code?.value ?? d.code).includes("classified-in-clear"));
    return d.length === 4 && d;
  });
  assert.ok(lint.every((d) => SECRETS.every((s) => !d.message.includes(s))));

  // Its quick fixes are the extension's commands.
  const line = doc.getText().split("\n").findIndex((l) => l.includes("password:"));
  const actions = await vscode.commands.executeCommand("vscode.executeCodeActionProvider", uri, new vscode.Range(line, 0, line, 0));
  const titles = actions.map((a) => a.title);
  assert.deepEqual(titles.slice(0, 2), ["Seal the secrets of this document", "Set secret `db.password`…"]);

  // Seal Secrets, through the quick fix's command and arguments: saved, no secret left.
  const seal = actions[0].command;
  await vscode.commands.executeCommand(seal.command, ...seal.arguments);
  const sealed = onDisk();
  assert.match(sealed, /^@seal age /m);
  for (const s of [...SECRETS, "4711"]) assert.ok(!sealed.includes(s), s);
  await waitFor("no lint after sealing", () => !vscode.languages.getDiagnostics(uri).some((d) => String(d.code?.value ?? d.code).includes("classified")));

  // Edit Sealed Values: a clear tab; saving reseals only the changed value.
  await vscode.commands.executeCommand("novafile.editSealed", uri);
  const tab = vscode.window.activeTextEditor.document;
  assert.equal(tab.uri.scheme, "nova-sealed");
  assert.equal(tab.languageId, "nova");
  assert.ok(tab.getText().includes("correct-horse-battery-staple") && tab.getText().includes("pin: 4711"));

  // Blackout: every classified value is hidden, the cursor's value shows.
  const api = vscode.extensions.getExtension("novafile.vscode-novafile").exports;
  const editor = vscode.window.activeTextEditor;
  const valueAt = (r) => tab.getText(r);
  editor.selection = new vscode.Selection(0, 0, 0, 0);
  const hidden = await waitFor("values to be blacked out", () => {
    const h = api.hiddenRanges(editor).map(valueAt);
    return h.length >= 4 && h;
  });
  for (const v of ["correct-horse-battery-staple", "4711", "sk_test_not_a_real_token"]) assert.ok(hidden.includes(v), `${v} not hidden: ${hidden}`);
  assert.ok(!hidden.some((h) => h.includes("payments")), `unclassified value hidden: ${hidden}`);
  const pinAt = tab.positionAt(tab.getText().indexOf("4711") + 2);
  editor.selection = new vscode.Selection(pinAt, pinAt);
  await waitFor("the pin to show under the cursor", () => !api.hiddenRanges(editor).map(valueAt).includes("4711"));
  assert.ok(api.hiddenRanges(editor).map(valueAt).includes("correct-horse-battery-staple"));

  // An edit above moves the masks at once, before the server's ranges come back.
  editor.selection = new vscode.Selection(0, 0, 0, 0);
  assert.ok(await editor.edit((b) => b.insert(new vscode.Position(0, 0), "# a note\n# another\n")));
  const moved = api.hiddenRanges(editor).map(valueAt);
  assert.ok(moved.includes("correct-horse-battery-staple") && moved.includes("4711"), `masks did not move: ${moved}`);
  assert.ok(await editor.edit((b) => b.delete(new vscode.Range(0, 0, 2, 0))));

  const at = tab.getText().indexOf("correct-horse-battery-staple");
  const edit = new vscode.WorkspaceEdit();
  edit.replace(tab.uri, new vscode.Range(tab.positionAt(at), tab.positionAt(at + 28)), "new-password");
  assert.ok(await vscode.workspace.applyEdit(edit));
  // VS Code backs up modified editors after a moment: not the clear text, nowhere.
  await new Promise((r) => setTimeout(r, 2500));
  const leaks = grep(process.env.E2E_PROFILE, "new-password");
  assert.deepEqual(leaks, [], "the clear text was written to disk");
  assert.ok(await tab.save());
  const resealed = onDisk();
  const changed = sealed.split("\n").filter((l, i) => l !== resealed.split("\n")[i]);
  assert.equal(changed.length, 1, changed.join("\n"));
  assert.match(changed[0], /password: @sealed/);
  assert.ok(!resealed.includes("new-password"));

  // Set Secret, with the input box answered; the open clear tab follows the file.
  const shown = [];
  vscode.window.showInputBox = async (options) => {
    assert.equal(options.password, true);
    return "1234";
  };
  vscode.window.showInformationMessage = async (message, ...rest) => {
    shown.push([message, rest[0]?.detail]);
    return undefined;
  };
  await vscode.commands.executeCommand("novafile.setSecret", uri, "services[id=bank].pin");
  const set = onDisk();
  assert.ok(!set.includes("1234"));
  await waitFor("the clear tab to reload", () => tab.getText().includes("pin: 1234") && !tab.isDirty);
  await vscode.commands.executeCommand("workbench.action.closeActiveEditor");

  // Reveal from the hover, when the setting allows it.
  await vscode.workspace.getConfiguration("novafile").update("sealed.revealInHover", true, vscode.ConfigurationTarget.Global);
  const pinLine = set.split("\n").findIndex((l) => l.includes("pin: @sealed"));
  const pos = new vscode.Position(pinLine, 12);
  const hovers = await vscode.commands.executeCommand("vscode.executeHoverProvider", uri, pos);
  const text = hovers.flatMap((h) => h.contents.map((c) => c.value ?? String(c))).join("\n");
  assert.match(text, /Reveal/);
  assert.match(text, /sealed/);
  await vscode.commands.executeCommand("novafile.revealSealed", uri.toString(), pos.line, pos.character);
  assert.deepEqual(shown.at(-1), ["services[1].pin", "1234"]);
}

// The `code` launcher does not pass the test's exit status on, so the result goes to
// the file named by E2E_RESULT, which scripts/e2e.sh reads.
module.exports = {
  run: async () => {
    try {
      await sealedValues();
      fs.writeFileSync(process.env.E2E_RESULT, "ok\n");
    } catch (error) {
      fs.writeFileSync(process.env.E2E_RESULT, `${error.stack ?? error}\n`);
      throw error;
    }
  },
};

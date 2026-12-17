// Sealed values (NOVA proposal 0012): seal, edit, set and reveal secrets that are
// stored encrypted in .nova files.
//
// The language server does the cryptography and finds the document's schema; this
// side reads the user's age identity (desktop only) and passes it with each request.
// Clear values exist only in memory: in the `nova-sealed:` tab, an input box, or a
// modal dialog. The requests carry keys and clear values, so they are refused while
// the language server trace is on, which would log them.
import * as vscode from "vscode";
import type { BaseLanguageClient } from "vscode-languageclient";

/** Reads the text of the user's age identity file, or undefined if there is none. */
export type IdentityReader = () => Promise<string | undefined>;

/** The scheme of the in-memory tabs that hold clear documents. */
export const SEALED_SCHEME = "nova-sealed";

const KEYGEN_HINT = "Create one with `nvf keygen`, or set NOVA_IDENTITY before starting VS Code.";

interface TextResult {
  text: string;
  sealed?: number;
}

interface Classified {
  path: string;
  class: string;
  sealed: boolean;
}

export function registerSealing(
  context: vscode.ExtensionContext,
  getClient: () => BaseLanguageClient | undefined,
  readIdentity: IdentityReader | undefined,
): void {
  const sealing = new Sealing(getClient, readIdentity);
  const tabs = new ClearTabs(sealing);
  context.subscriptions.push(
    // A closed clear tab is not unsealed again from history; the command opens it anew.
    vscode.workspace.onDidCloseTextDocument((d) => tabs.forget(d.uri)),
    vscode.workspace.onDidChangeTextDocument((e) => {
      if (e.contentChanges.length > 0 && e.document.uri.scheme !== SEALED_SCHEME) tabs.sourceChanged(e.document.uri);
    }),
    vscode.workspace.registerFileSystemProvider(SEALED_SCHEME, tabs, { isCaseSensitive: true }),
    vscode.commands.registerCommand("novafile.sealDocument", (uri?: string | vscode.Uri) => sealing.run(() => sealing.sealDocument(uri))),
    vscode.commands.registerCommand("novafile.editSealed", (uri?: string | vscode.Uri) => sealing.run(() => tabs.open(uri))),
    vscode.commands.registerCommand("novafile.setSecret", (uri?: string | vscode.Uri, path?: string) =>
      sealing.run(() => sealing.setSecret(uri, path)),
    ),
    vscode.commands.registerCommand("novafile.revealSealed", (uri: string, line: number, character: number) =>
      sealing.run(() => sealing.reveal(uri, new vscode.Position(line, character))),
    ),
    vscode.languages.registerHoverProvider({ language: "nova", scheme: "file" }, new RevealHover()),
  );
}

class Sealing {
  constructor(
    private readonly getClient: () => BaseLanguageClient | undefined,
    private readonly readIdentity: IdentityReader | undefined,
  ) {}

  /** Runs a command, showing its failure. */
  async run(command: () => Promise<void>): Promise<void> {
    try {
      await command();
    } catch (error) {
      void vscode.window.showErrorMessage(`NOVA: ${error instanceof Error ? error.message : String(error)}`);
    }
  }

  /** Sends a sealing request about `document` to the language server. */
  async request<T>(method: string, document: vscode.TextDocument, params: object = {}, withIdentity = true): Promise<T> {
    const client = this.getClient();
    if (!client?.isRunning()) throw new Error("the language server is not running");
    if (!client.initializeResult?.capabilities.experimental?.novaSeal) {
      throw new Error(
        "this nvf-lsp has no sealing support. Install a newer one (`cargo install novafile-lsp`), or check `novafile.server.path` and any older nvf-lsp on PATH",
      );
    }
    if (vscode.workspace.getConfiguration("novafile").get<string>("trace.server", "off") !== "off") {
      throw new Error("turn `novafile.trace.server` off first: the trace would log keys and clear values");
    }

    const identity = withIdentity ? await this.identity() : undefined;
    return client.sendRequest<T>(method, {
      uri: client.code2ProtocolConverter.asUri(document.uri),
      text: document.getText(),
      identity,
      ...params,
    });
  }

  async identity(): Promise<string> {
    if (!this.readIdentity) {
      throw new Error("sealed values need VS Code on the desktop, which can read the age identity");
    }
    const identity = await this.readIdentity();
    if (!identity) throw new Error(`no age identity in NOVA_IDENTITY or ~/.config/nova/identities. ${KEYGEN_HINT}`);
    return identity;
  }

  /** The NOVA document of a command argument (a protocol URI string from a code action) or the active editor. */
  async document(uri?: string | vscode.Uri): Promise<vscode.TextDocument> {
    let target: vscode.Uri | undefined;
    if (typeof uri === "string") {
      target = this.getClient()?.protocol2CodeConverter.asUri(uri) ?? vscode.Uri.parse(uri);
    } else {
      target = uri ?? vscode.window.activeTextEditor?.document.uri;
    }
    if (!target) throw new Error("open a .nova document first");
    if (target.scheme === SEALED_SCHEME) target = sourceOf(target);
    const document = await vscode.workspace.openTextDocument(target);
    if (document.languageId !== "nova") throw new Error(`${vscode.workspace.asRelativePath(target)} is not a NOVA document`);
    return document;
  }

  async sealDocument(uri?: string | vscode.Uri): Promise<void> {
    const document = await this.document(uri);
    const result = await this.request<TextResult>("nova/seal", document);
    await replace(document, result.text);
    const count = result.sealed ?? 0;
    void vscode.window.showInformationMessage(
      count === 0
        ? "NOVA: nothing to seal; every secret is sealed already."
        : `NOVA: sealed ${count} value${count === 1 ? "" : "s"}. Their clear values remain in version control history and backups: rotate those secrets.`,
    );
  }

  async setSecret(uri?: string | vscode.Uri, path?: string): Promise<void> {
    const document = await this.document(uri);
    if (!path) {
      const places = await this.request<Classified[]>("nova/classified", document, {}, false);
      const pick = await vscode.window.showQuickPick(
        places.map((p) => ({ label: p.path, description: `@${p.class}${p.sealed ? " · sealed" : " · in clear"}` })),
        { placeHolder: "The value to set (absent optional fields: type the path)" },
      );
      path = pick?.label;
      if (!path) return;
    }

    const value = await vscode.window.showInputBox({
      title: `New value for ${path}`,
      prompt: "Sealed straight into the file; it is not shown or stored in clear. Strings as typed, other types as NOVA values (4711, true).",
      password: true,
      ignoreFocusOut: true,
    });
    if (value === undefined) return;
    const result = await this.request<TextResult>("nova/setSecret", document, { path, value });
    await replace(document, result.text);
    void vscode.window.setStatusBarMessage(`NOVA: sealed ${path}`, 3000);
  }

  async reveal(uri: string, position: vscode.Position): Promise<void> {
    const document = await this.document(vscode.Uri.parse(uri));
    const result = await this.request<{ path: string; value: string }>("nova/reveal", document, {
      position: { line: position.line, character: position.character },
    });
    await vscode.window.showInformationMessage(result.path, { modal: true, detail: result.value });
  }
}

/** Replaces the whole text of `document` and saves it, so the file on disk matches. */
async function replace(document: vscode.TextDocument, text: string): Promise<void> {
  if (text === document.getText()) return;
  const edit = new vscode.WorkspaceEdit();
  edit.replace(document.uri, new vscode.Range(0, 0, document.lineCount, 0), text);
  if (!(await vscode.workspace.applyEdit(edit))) throw new Error("the document could not be changed");
  await document.save();
}

/** The sealed file behind a `nova-sealed:` tab. */
function sourceOf(uri: vscode.Uri): vscode.Uri {
  return vscode.Uri.parse(decodeURIComponent(uri.query));
}

/**
 * The clear tabs: an in-memory file system whose files are the clear documents of
 * sealed files. Reading unseals the source file, writing reseals it; nothing is
 * stored. A tab restored after a reload is not unsealed again until the command
 * opens it, so clear values never appear without the user asking.
 */
class ClearTabs implements vscode.FileSystemProvider {
  /** The open clear tabs, by URI, with the URI of their sealed file. */
  private readonly opened = new Map<string, string>();
  private readonly times = new Map<string, number>();
  private readonly changes = new vscode.EventEmitter<vscode.FileChangeEvent[]>();
  readonly onDidChangeFile = this.changes.event;

  constructor(private readonly sealing: Sealing) {}

  /**
   * A change to a sealed file, such as Set Secret or a pull, makes its clear tab stale:
   * a clean tab reloads, and saving a modified one reports a conflict instead of
   * putting back the values it was opened with.
   */
  sourceChanged(source: vscode.Uri): void {
    const changed: vscode.FileChangeEvent[] = [];
    for (const [tab, from] of this.opened) {
      if (from !== source.toString()) continue;
      this.times.set(tab, Date.now());
      changed.push({ type: vscode.FileChangeType.Changed, uri: vscode.Uri.parse(tab) });
    }
    if (changed.length > 0) this.changes.fire(changed);
  }

  async open(uri?: string | vscode.Uri): Promise<void> {
    const source = await this.sealing.document(uri);
    if (!/^@seal /m.test(source.getText())) {
      throw new Error(`nothing in ${vscode.workspace.asRelativePath(source.uri)} is sealed yet; run “NOVA: Seal Secrets” first`);
    }
    // The file name is kept, so the tab is a NOVA document; the query names the source.
    const tab = vscode.Uri.from({
      scheme: SEALED_SCHEME,
      path: source.uri.path,
      query: encodeURIComponent(source.uri.toString()),
    });
    this.opened.set(tab.toString(), source.uri.toString());
    this.times.set(tab.toString(), Date.now());
    await vscode.window.showTextDocument(tab, { preview: false });
    void vscode.window.showInformationMessage(
      "NOVA: clear values, in memory only. Saving reseals the file; closing discards. AI assistants in the editor can read open tabs.",
    );
  }

  forget(uri: vscode.Uri): void {
    if (uri.scheme === SEALED_SCHEME) this.opened.delete(uri.toString());
  }

  async readFile(uri: vscode.Uri): Promise<Uint8Array> {
    if (!this.opened.has(uri.toString())) {
      throw vscode.FileSystemError.FileNotFound("run “NOVA: Edit Sealed Values” to open the clear document again");
    }
    const source = await vscode.workspace.openTextDocument(sourceOf(uri));
    const { text } = await this.sealing.request<TextResult>("nova/unseal", source);
    return new TextEncoder().encode(text);
  }

  async writeFile(uri: vscode.Uri, content: Uint8Array): Promise<void> {
    const source = await vscode.workspace.openTextDocument(sourceOf(uri));
    const clear = new TextDecoder().decode(content);
    try {
      const { text } = await this.sealing.request<TextResult>("nova/reseal", source, { clear });
      await replace(source, text);
    } catch (error) {
      // Shown by VS Code as the reason the save failed; the tab stays dirty.
      throw vscode.FileSystemError.NoPermissions(error instanceof Error ? error.message : String(error));
    }
    this.times.set(uri.toString(), Date.now());
    this.changes.fire([{ type: vscode.FileChangeType.Changed, uri }]);
  }

  stat(uri: vscode.Uri): vscode.FileStat {
    return { type: vscode.FileType.File, ctime: 0, mtime: this.times.get(uri.toString()) ?? 0, size: 0 };
  }

  watch(): vscode.Disposable {
    return new vscode.Disposable(() => undefined);
  }

  readDirectory(): never {
    throw vscode.FileSystemError.NoPermissions("clear tabs have no directories");
  }

  createDirectory(): never {
    throw vscode.FileSystemError.NoPermissions("clear tabs have no directories");
  }

  delete(): never {
    throw vscode.FileSystemError.NoPermissions("close the tab instead");
  }

  rename(): never {
    throw vscode.FileSystemError.NoPermissions("clear tabs cannot be renamed");
  }
}

/** With `novafile.sealed.revealInHover`, a Reveal link on hovered `@sealed(…)` values. */
class RevealHover implements vscode.HoverProvider {
  provideHover(document: vscode.TextDocument, position: vscode.Position): vscode.Hover | undefined {
    if (!vscode.workspace.getConfiguration("novafile").get<boolean>("sealed.revealInHover", false)) return undefined;
    const range = document.getWordRangeAtPosition(position, /@sealed\("[A-Za-z0-9+/=]*"\)/);
    if (!range) return undefined;
    const args = encodeURIComponent(JSON.stringify([document.uri.toString(), position.line, position.character]));
    const md = new vscode.MarkdownString(`[$(eye) Reveal](command:novafile.revealSealed?${args} "Show the clear value once")`, true);
    md.isTrusted = { enabledCommands: ["novafile.revealSealed"] };
    return new vscode.Hover(md, range);
  }
}

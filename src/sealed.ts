// Sealed values (NOVA proposal 0012): seal, edit, set and reveal secrets that are
// stored encrypted in .nova files.
//
// The language server does the cryptography and finds the document's schema; this
// side reads the user's age identity (desktop only) and passes it with each request.
// Clear values exist only in memory: in the `nova-sealed:` tab, an input box, or a
// modal dialog. The requests carry keys and clear values, so they are refused while
// the language server trace is on, which would log them.
//
// The extension remembers each document's data key (its public id) and asks before
// sealing under another one: whoever can write the file could swap in a key they hold
// and read what is sealed next. In the clear tab, classified values are blacked out
// until selected; that only hides them on screen, other extensions still read the text.
import * as vscode from "vscode";
import type { BaseLanguageClient } from "vscode-languageclient";

/** Reads the text of the user's age identity file, or undefined if there is none. */
export type IdentityReader = () => Promise<string | undefined>;

/** The requests that write under a data key. */
const WRITES = new Set(["nova/seal", "nova/reseal", "nova/setSecret"]);

/** The scheme of the in-memory tabs that hold clear documents. */
export const SEALED_SCHEME = "nova-sealed";

const KEYGEN_HINT = "Create one with `nvf keygen`, or set NOVA_IDENTITY before starting VS Code.";

interface TextResult {
  text: string;
  sealed?: number;
  keyId?: string;
}

interface LspRange {
  start: { line: number; character: number };
  end: { line: number; character: number };
}

interface Classified {
  path: string;
  class: string;
  sealed: boolean;
  range?: LspRange | null;
}

/** What the extension exports, for tests: the ranges hidden in an editor right now. */
export interface SealingApi {
  hiddenRanges(editor: vscode.TextEditor): vscode.Range[];
}

/** Starts the language server's error for a write under a key other than the one we know. */
const KEY_CHANGED = "the data key of this document is not the one you last used";

/** Where the known data key ids live: source URI → key id. */
const KNOWN_KEYS = "novafile.sealed.knownKeys";

export function registerSealing(
  context: vscode.ExtensionContext,
  getClient: () => BaseLanguageClient | undefined,
  readIdentity: IdentityReader | undefined,
  readRecipients?: IdentityReader,
): SealingApi {
  const sealing = new Sealing(getClient, readIdentity, context.globalState, readRecipients);
  const blackout = new Blackout(sealing);
  const tabs = new ClearTabs(sealing, blackout);
  context.subscriptions.push(
    blackout,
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
  return { hiddenRanges: (editor) => blackout.hidden(editor) };
}

class Sealing {
  constructor(
    private readonly getClient: () => BaseLanguageClient | undefined,
    private readonly readIdentity: IdentityReader | undefined,
    private readonly state: vscode.Memento,
    private readonly readRecipients?: IdentityReader,
  ) {}

  private knownKey(source: vscode.Uri): string | undefined {
    return this.state.get<Record<string, string>>(KNOWN_KEYS, {})[source.toString()];
  }

  private async remember(source: vscode.Uri, keyId: string | undefined): Promise<void> {
    if (!keyId) return;
    const known = this.state.get<Record<string, string>>(KNOWN_KEYS, {});
    if (known[source.toString()] === keyId) return;
    await this.state.update(KNOWN_KEYS, { ...known, [source.toString()]: keyId });
  }

  /** A request that reads clear values: remembers the key, warns if it changed. */
  async read<T extends { keyId?: string }>(method: string, document: vscode.TextDocument, params: object = {}): Promise<T> {
    const result = await this.request<T>(method, document, params);
    const known = this.knownKey(document.uri);
    if (known && result.keyId && known !== result.keyId) {
      void vscode.window.showWarningMessage(
        `NOVA: the data key of ${vscode.workspace.asRelativePath(document.uri)} changed since you last used it. Sealing new values will ask first.`,
      );
    } else {
      await this.remember(document.uri, result.keyId);
    }
    return result;
  }

  /**
   * A request that seals under the document's key: only the key we know, unless the
   * user trusts the new one after a teammate rotated it.
   */
  async write(method: string, document: vscode.TextDocument, params: object = {}): Promise<TextResult> {
    try {
      const result = await this.request<TextResult>(method, document, { ...params, keyId: this.knownKey(document.uri) });
      await this.remember(document.uri, result.keyId);
      return result;
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      if (!message.includes(KEY_CHANGED)) throw error;
      const trust = "Trust the New Key";
      const answer = await vscode.window.showWarningMessage(
        `The data key of ${vscode.workspace.asRelativePath(document.uri)} is not the one you last used.`,
        {
          modal: true,
          detail:
            "A teammate may have rotated it. Or someone who can write the file replaced it with a key they hold, to read what you seal next. Check the history of its @seal lines before you trust it.",
        },
        trust,
      );
      if (answer !== trust) throw new Error("not sealed: the data key was not trusted");
      const { keyId } = await this.request<TextResult>("nova/unseal", document);
      await this.state.update(KNOWN_KEYS, { ...this.state.get<Record<string, string>>(KNOWN_KEYS, {}), [document.uri.toString()]: keyId });
      return this.write(method, document, params);
    }
  }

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
        "this nvf-lsp has no sealing support. Install 0.8.4 or later (`cargo install novafile-lsp`), or check `novafile.server.path` and any older nvf-lsp on PATH",
      );
    }
    if (vscode.workspace.getConfiguration("novafile").get<string>("trace.server", "off") !== "off") {
      throw new Error("turn `novafile.trace.server` off first: the trace would log keys and clear values");
    }

    const identity = withIdentity ? await this.identity() : undefined;
    // Writes wrap data keys for these too, such as a break-glass key, as `nvf seal` does;
    // reads never touch the file, so a bad one does not stop them.
    const recipients = withIdentity && WRITES.has(method) ? await this.readRecipients?.() : undefined;
    return client.sendRequest<T>(method, {
      uri: client.code2ProtocolConverter.asUri(document.uri),
      text: document.getText(),
      identity,
      recipients,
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
    const result = await this.write("nova/seal", document);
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
    const result = await this.write("nova/setSecret", document, { path, value });
    await replace(document, result.text);
    void vscode.window.setStatusBarMessage(`NOVA: sealed ${path}`, 3000);
  }

  async reveal(uri: string, position: vscode.Position): Promise<void> {
    const document = await this.document(vscode.Uri.parse(uri));
    const result = await this.read<{ path: string; value: string; keyId?: string }>("nova/reveal", document, {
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

  constructor(
    private readonly sealing: Sealing,
    private readonly blackout: Blackout,
  ) {}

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
      "NOVA: clear values, in memory only; select one to see it. Saving reseals the file; closing discards. AI assistants in the editor can still read the tab.",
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
    const { text } = await this.sealing.read<TextResult>("nova/unseal", source);
    // The ranges to hide are known before the editor shows the text.
    await this.blackout.compute(uri, source, text);
    return new TextEncoder().encode(text);
  }

  async writeFile(uri: vscode.Uri, content: Uint8Array): Promise<void> {
    const source = await vscode.workspace.openTextDocument(sourceOf(uri));
    const clear = new TextDecoder().decode(content);
    try {
      const { text } = await this.sealing.write("nova/reseal", source, { clear });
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

/**
 * Blacks out the classified values of clear tabs, except where a selection or the
 * cursor touches them. Visual only: the tab's text is unchanged, and other extensions
 * read it as it is.
 */
class Blackout implements vscode.Disposable {
  private readonly decoration = vscode.window.createTextEditorDecorationType({
    color: "transparent",
    backgroundColor: new vscode.ThemeColor("editor.foreground"),
    borderRadius: "2px",
  });
  /** The value ranges of each clear tab, by URI; kept while an edit does not parse. */
  private readonly ranges = new Map<string, vscode.Range[]>();
  private readonly timers = new Map<string, NodeJS.Timeout>();
  private readonly subscriptions: vscode.Disposable[];

  constructor(private readonly sealing: Sealing) {
    this.subscriptions = [
      vscode.window.onDidChangeVisibleTextEditors((editors) => editors.forEach((e) => this.apply(e))),
      vscode.window.onDidChangeTextEditorSelection((e) => this.apply(e.textEditor)),
      vscode.workspace.onDidChangeTextDocument((e) => {
        if (e.document.uri.scheme !== SEALED_SCHEME || e.contentChanges.length === 0) return;
        // Move the masks with the text now; the server's ranges follow when it parses.
        const key = e.document.uri.toString();
        const ranges = this.ranges.get(key);
        if (ranges) this.ranges.set(key, ranges.map((r) => e.contentChanges.reduce(shifted, r)));
        vscode.window.visibleTextEditors.filter((ed) => ed.document === e.document).forEach((ed) => this.apply(ed));
        this.later(e.document);
      }),
      vscode.workspace.onDidCloseTextDocument((d) => this.ranges.delete(d.uri.toString())),
      vscode.workspace.onDidChangeConfiguration((e) => {
        if (e.affectsConfiguration("novafile.sealed.blackout")) vscode.window.visibleTextEditors.forEach((ed) => this.apply(ed));
      }),
    ];
  }

  private enabled(): boolean {
    return vscode.workspace.getConfiguration("novafile").get<boolean>("sealed.blackout", true);
  }

  /** Finds the classified values of `text`, the clear document of `source`, for the tab `tab`. */
  async compute(tab: vscode.Uri, source: vscode.TextDocument, text: string): Promise<void> {
    try {
      const marks = await this.sealing.request<Classified[]>("nova/classified", source, { text }, false);
      const ranges = marks
        .filter((m) => m.range)
        .map((m) => new vscode.Range(m.range!.start.line, m.range!.start.character, m.range!.end.line, m.range!.end.character));
      this.ranges.set(tab.toString(), ranges);
    } catch {
      // A clear document that does not parse mid-edit: keep the last ranges.
    }
    vscode.window.visibleTextEditors.filter((e) => e.document.uri.toString() === tab.toString()).forEach((e) => this.apply(e));
  }

  private later(document: vscode.TextDocument): void {
    const key = document.uri.toString();
    clearTimeout(this.timers.get(key));
    this.timers.set(
      key,
      setTimeout(() => {
        this.timers.delete(key);
        void vscode.workspace.openTextDocument(sourceOf(document.uri)).then((source) => this.compute(document.uri, source, document.getText()));
      }, 250),
    );
  }

  /** The ranges hidden in `editor` now: every value range no selection touches. */
  hidden(editor: vscode.TextEditor): vscode.Range[] {
    if (editor.document.uri.scheme !== SEALED_SCHEME || !this.enabled()) return [];
    const ranges = this.ranges.get(editor.document.uri.toString()) ?? [];
    return ranges.filter((r) => !editor.selections.some((s) => touches(r, s)));
  }

  private apply(editor: vscode.TextEditor): void {
    if (editor.document.uri.scheme !== SEALED_SCHEME) return;
    editor.setDecorations(this.decoration, this.hidden(editor));
  }

  dispose(): void {
    this.timers.forEach((t) => clearTimeout(t));
    this.subscriptions.forEach((s) => s.dispose());
    this.decoration.dispose();
  }
}

/** Whether a selection shows the value in `range`: it overlaps it, or the cursor is in it. */
function touches(range: vscode.Range, selection: vscode.Selection): boolean {
  if (selection.isEmpty) return range.contains(selection.active) && !selection.active.isEqual(range.start);
  const overlap = range.intersection(selection);
  return overlap !== undefined && !overlap.isEmpty;
}

/**
 * `range` after `change`: ranges after the change move with the text; a range the
 * change touches grows or shrinks with it, so its value stays covered.
 */
function shifted(range: vscode.Range, change: vscode.TextDocumentContentChangeEvent): vscode.Range {
  const lines = change.text.split("\n");
  const end = change.range.end;
  const newEnd = new vscode.Position(
    change.range.start.line + lines.length - 1,
    (lines.length === 1 ? change.range.start.character : 0) + lines[lines.length - 1].length,
  );
  const move = (p: vscode.Position): vscode.Position => {
    if (p.isBefore(change.range.start)) return p;
    if (p.isBefore(end)) return p.isBefore(newEnd) ? p : newEnd;
    if (p.line === end.line) return new vscode.Position(newEnd.line, newEnd.character + p.character - end.character);
    return new vscode.Position(p.line + newEnd.line - end.line, p.character);
  };
  const start = move(range.start);
  const stop = range.end.isBefore(end) && !range.end.isBefore(change.range.start) ? newEnd : move(range.end);
  return new vscode.Range(start, stop.isBefore(start) ? start : stop);
}

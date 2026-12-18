// Desktop entry point: prefer a native `nvf-lsp`, fall back to the bundled WASI build.
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import * as vscode from "vscode";
import { Executable, LanguageClient, TransportKind } from "vscode-languageclient/node";
import { activateWith, deactivate, isNovaPatch } from "./client";
import type { SealingApi } from "./sealed";

export { deactivate, isNovaPatch };

export function activate(context: vscode.ExtensionContext): Promise<SealingApi> {
  return activateWith(context, {
    nativeServer,
    createClient: (server, options) => new LanguageClient("novafile", "NOVA Language Server", server, options),
    readIdentity,
    readRecipients,
  });
}

/**
 * The user's recipients file, found as `nvf` finds it: the file `NOVA_RECIPIENTS` names,
 * else `nova/recipients` in the configuration directory (which may be missing).
 */
async function readRecipients(): Promise<string | undefined> {
  const env = process.env.NOVA_RECIPIENTS?.trim();
  const file = env ? env.replace(/^~(?=$|[\\/])/, os.homedir()) : path.join(configDir(), "nova", "recipients");
  try {
    return await fs.promises.readFile(file, "utf8");
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code ?? "unreadable";
    if (env || code !== "ENOENT") throw new Error(`${env ? "NOVA_RECIPIENTS" : file}: cannot read the recipients file (${code})`);
    return undefined;
  }
}

/**
 * The user's age identity, found as `nvf` finds it: `NOVA_IDENTITY` (a key, or the path
 * of an identity file), else `nova/identities` in the configuration directory.
 */
async function readIdentity(): Promise<string | undefined> {
  // Never repeat the value in a message: it may be the key itself.
  const env = process.env.NOVA_IDENTITY?.trim();
  if (env && (env.includes("AGE-SECRET-KEY-") || env.includes("\n"))) return env;
  if (env?.startsWith("age1")) {
    throw new Error("NOVA_IDENTITY holds a public key (a recipient); it needs the secret key (AGE-SECRET-KEY-PQ-1… or AGE-SECRET-KEY-1…) or the path of an identity file");
  }
  const file = env ? env.replace(/^~(?=$|[\\/])/, os.homedir()) : path.join(configDir(), "nova", "identities");
  try {
    return await fs.promises.readFile(file, "utf8");
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code ?? "unreadable";
    if (env) throw new Error(`NOVA_IDENTITY: cannot read the identity file it names (${code})`);
    return undefined;
  }
}

/** The user configuration directory, as `nvf` and the language server use it. */
function configDir(): string {
  if (process.platform === "win32") return process.env.APPDATA ?? path.join(os.homedir(), "AppData", "Roaming");
  const xdg = process.env.XDG_CONFIG_HOME;
  return xdg ? xdg : path.join(os.homedir(), ".config");
}

async function nativeServer(args: string[]): Promise<Executable | undefined> {
  // `server.path` has `machine` scope, and only the user-level value is read: a
  // workspace (e.g. a cloned repository's .vscode/settings.json) must never choose
  // the binary the extension runs.
  const configured = vscode.workspace.getConfiguration("novafile").inspect<string>("server.path")?.globalValue?.trim();
  const command = configured ? userPath(configured) : onPath("nvf-lsp");
  if (!command) return undefined;
  return { command, args, transport: TransportKind.stdio };
}

/** Resolves the user's setting: absolute, `~/…`, or a bare name looked up on `PATH`. */
function userPath(value: string): string {
  if (value === "~" || value.startsWith("~/") || value.startsWith("~\\")) return path.join(os.homedir(), value.slice(1));
  if (path.isAbsolute(value)) return value;
  if (!value.includes("/") && !value.includes("\\")) {
    const found = onPath(value);
    if (found) return found;
    throw new Error(`\`${value}\` was not found on PATH`);
  }
  // A relative path would resolve against the workspace, which may be untrusted.
  throw new Error(`\`novafile.server.path\` must be absolute, start with \`~/\`, or be a bare name on PATH (got \`${value}\`)`);
}

/**
 * Absolute path of `name` on `PATH`, or undefined. Done here rather than by
 * `spawn` because Windows also searches the working directory (the workspace)
 * first; relative `PATH` entries are skipped for the same reason.
 */
function onPath(name: string): string | undefined {
  const exts = process.platform === "win32" ? (process.env.PATHEXT ?? ".EXE;.CMD;.BAT;.COM").split(";") : [""];
  for (const dir of (process.env.PATH ?? "").split(path.delimiter)) {
    if (!path.isAbsolute(dir)) continue;
    for (const ext of exts) {
      const candidate = path.join(dir, name + ext);
      try {
        if (fs.statSync(candidate).isFile()) {
          fs.accessSync(candidate, fs.constants.X_OK);
          return candidate;
        }
      } catch {
        // Not here; keep looking.
      }
    }
  }
  return undefined;
}

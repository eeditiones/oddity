import { randomBytes } from "crypto";
import * as fs from "fs";
import * as os from "os";
import * as path from "path";
import * as vscode from "vscode";
import { CollectionPreview, collectionFolders } from "./collectionPreview";
import { OpmHelper } from "./helper";
import { locateTypst, texSearchPath } from "./locate";
import { OutputDocuments } from "./outputDocuments";
import { findOpmProject, isPreviewable, OpmProject } from "./project";
import { chunkPage, isPreviewMode, latexPage, latexSourcePage, PREVIEW_MODES, previewPage, PreviewMode, typstPage } from "./render";
import { PreviewServer } from "./server";

const DEBOUNCE_MS = 400;

/** Color theme of the preview: follow VS Code, or force dark/light. */
export type PreviewTheme = "auto" | "dark" | "light";
export const isPreviewTheme = (t: unknown): t is PreviewTheme =>
  t === "auto" || t === "dark" || t === "light";

/** The color theme of VS Code itself, as the preview should show it. */
export function colorThemeKind(): "dark" | "light" {
  const kind = vscode.window.activeColorTheme.kind;
  return kind === vscode.ColorThemeKind.Dark || kind === vscode.ColorThemeKind.HighContrast ? "dark" : "light";
}

/** The theme a new preview starts with: the workspace's choice, else the setting. */
export function initialPreviewTheme(context: vscode.ExtensionContext): PreviewTheme {
  const stored = context.workspaceState.get("oddity.previewTheme");
  if (isPreviewTheme(stored)) {
    return stored;
  }
  const configured = vscode.workspace.getConfiguration("oddity.opm").get("previewTheme");
  return isPreviewTheme(configured) ? configured : "auto";
}

/** How the typst and latex modes lay out their pages: one column, or book-style spreads. */
export type PreviewLayout = "single" | "spread";
const isPreviewLayout = (l: unknown): l is PreviewLayout => l === "single" || l === "spread";
/** Zoom of the typst and latex pages: shrunk to fit the panel, or a factor (.25–4). */
export type PreviewZoom = "fit" | number;
const isPreviewZoom = (z: unknown): z is PreviewZoom =>
  z === "fit" || (typeof z === "number" && z >= 0.25 && z <= 4);
/** The modes whose pages the Pages menu lays out. */
const SHEET_MODES: readonly PreviewMode[] = ["typst", "latex"];

const IGNORED = new Set([".git", "__pycache__"]);

/**
 * Watch the files of `project` on disk, its opm.toml folder too when that lies
 * elsewhere, and call `changed` with each file created, changed or deleted:
 * edits made outside VS Code, a git checkout, a build step. `.git` is left
 * out, and `__pycache__`, which importing the project's extensions writes.
 */
export function watchProject(project: OpmProject, changed: (file: string) => void): vscode.Disposable {
  const roots = isInside(project.config, project.scope) ? [project.scope] : [project.scope, project.config];
  const subs = roots.flatMap((root) => {
    const watcher = vscode.workspace.createFileSystemWatcher(new vscode.RelativePattern(vscode.Uri.file(root), "**/*"));
    const on = (uri: vscode.Uri) => {
      if (!uri.fsPath.split(path.sep).some((part) => IGNORED.has(part))) {
        changed(uri.fsPath);
      }
    };
    return [watcher, watcher.onDidCreate(on), watcher.onDidChange(on), watcher.onDidDelete(on)];
  });
  return vscode.Disposable.from(...subs);
}

/** The output mode of each open preview, by document URI. */
const openModes = new Map<string, PreviewMode>();

/** The output mode last picked in a preview of this workspace (workspaceState). */
let lastMode: PreviewMode | undefined;

/** The mode a new preview starts with: the one last picked, else the setting. */
function defaultMode(): PreviewMode {
  if (lastMode) {
    return lastMode;
  }
  const configured = vscode.workspace.getConfiguration("oddity.opm").get("defaultMode");
  return isPreviewMode(configured) ? configured : "web";
}

/**
 * The output mode the preview of `uri` shows, or else the one a new preview
 * would start with: which channel "Show ODD Rule" records.
 */
export function previewModeFor(uri: vscode.Uri): PreviewMode {
  return openModes.get(uri.toString()) ?? defaultMode();
}

/**
 * "Open opm Preview to the Side": a panel beside an XML file of an opm
 * project showing it transformed by opm, refreshed while you type and
 * whenever a file of the project (ODD, CSS, templates, opm.toml) is saved.
 * The chunk mode publishes a folder of pages instead of one, from the saved
 * file, so it refreshes on save only. The typst mode, offered when the typst
 * command is found, shows the pages Typst compiles, as SVG images. The latex
 * mode, offered when the installed opm has LaTeX output, shows the pages
 * the LaTeX engine opm picks typesets, or the LaTeX source when there is none.
 */
export function registerOpmPreview(context: vscode.ExtensionContext, helper: OpmHelper): vscode.Disposable {
  const stored = context.workspaceState.get("oddity.previewMode");
  lastMode = isPreviewMode(stored) ? stored : undefined;
  const server = new PreviewServer(context.extensionPath);
  const outputs = new OutputDocuments();
  const panels = new Map<string, OpmPreview>();
  const collections = new Map<string, CollectionPreview>();

  const updateContext = () => {
    const doc = vscode.window.activeTextEditor?.document;
    vscode.commands.executeCommand(
      "setContext",
      "oddity.inOpmProject",
      !!doc && isPreviewable(doc)
    );
  };
  updateContext();

  // The folders the explorer offers a collection preview on
  let scan: NodeJS.Timeout | undefined;
  const updateFolders = () => {
    clearTimeout(scan);
    scan = setTimeout(async () => {
      const folders = await collectionFolders();
      void vscode.commands.executeCommand("setContext", "oddity.opmCollections", folders);
    }, 1000);
  };
  updateFolders();
  const watcher = vscode.workspace.createFileSystemWatcher("**/{opm.toml,*.xml}", false, true, false);

  return vscode.Disposable.from(
    watcher,
    watcher.onDidCreate(updateFolders),
    watcher.onDidDelete(updateFolders),
    vscode.workspace.onDidChangeWorkspaceFolders(updateFolders),
    vscode.workspace.onDidChangeConfiguration((e) => {
      if (e.affectsConfiguration("oddity.opm.config")) {
        updateFolders();
        updateContext();
      }
    }),
    { dispose: () => clearTimeout(scan) },
    server,
    outputs,
    vscode.window.onDidChangeActiveTextEditor(updateContext),
    vscode.window.onDidChangeActiveColorTheme(() => {
      panels.forEach((p) => p.colorThemeChanged());
      collections.forEach((c) => c.colorThemeChanged());
    }),
    vscode.commands.registerCommand("oddity.opmPreview", async (uri?: vscode.Uri) => {
      const doc = uri
        ? await vscode.workspace.openTextDocument(uri)
        : vscode.window.activeTextEditor?.document;
      const project = doc && findOpmProject(doc.uri);
      if (!doc || !project) {
        vscode.window.showInformationMessage(
          "The opm preview works on XML files of an opm project: a folder with an opm.toml or an opm/opm.toml, or the one the oddity.opm.config setting names."
        );
        return;
      }
      const key = doc.uri.toString();
      const existing = panels.get(key);
      if (existing) {
        existing.reveal();
        return;
      }
      helper.allowInstallPrompt();
      const preview = new OpmPreview(context, helper, server, outputs, doc, project, () => panels.delete(key));
      panels.set(key, preview);
    }),
    vscode.commands.registerCommand("oddity.opmPreviewCollection", (uri?: vscode.Uri) => {
      const project = uri && findOpmProject(vscode.Uri.joinPath(uri, "_"));
      if (!uri || !project) {
        vscode.window.showInformationMessage(
          "The collection preview works on folders of an opm project: a folder with an opm.toml or an opm/opm.toml, or the one the oddity.opm.config setting names."
        );
        return;
      }
      const key = uri.toString();
      const existing = collections.get(key);
      if (existing) {
        existing.reveal();
        return;
      }
      helper.allowInstallPrompt();
      collections.set(
        key,
        new CollectionPreview(context, helper, server, uri.fsPath, project, () => collections.delete(key))
      );
    }),
    // Title-bar buttons of the preview; VS Code's own command does the work
    ...["oddity.opmMaximize", "oddity.opmRestore"].map((id) =>
      vscode.commands.registerCommand(id, () =>
        vscode.commands.executeCommand("workbench.action.toggleMaximizeEditorGroup")
      )
    ),
    vscode.commands.registerCommand("oddity.opmRestart", () => {
      helper.allowInstallPrompt();
      helper.restart();
      panels.forEach((p) => void p.restarted());
      collections.forEach((p) => p.restarted());
    }),
    {
      dispose: () => {
        panels.forEach((p) => p.dispose());
        collections.forEach((p) => p.dispose());
      },
    }
  );
}

class OpmPreview {
  private readonly panel: vscode.WebviewPanel;
  private readonly id = randomBytes(8).toString("hex");
  private readonly subs: vscode.Disposable[] = [];
  private mode: PreviewMode;
  private theme: PreviewTheme;
  private layout: PreviewLayout;
  private zoom: PreviewZoom;
  private timer?: NodeJS.Timeout;
  /** Number of the latest render, so the page reloads its images and PDF. */
  private seq = 0;
  /** A render is with opm. */
  private running = false;
  /** Something changed while a render was running: render again when it is done. */
  private again = false;
  private disposed = false;
  private ready = false;
  /** Latest output, for "Open output". */
  private output?: { mode: PreviewMode; text: string };
  /** The ODD the latest output was rendered with, for the ODD button. */
  private odd?: string;
  /** Where chunk runs and Typst write their pages; removed with the panel. */
  private readonly tmpDir = path.join(os.tmpdir(), "oddity-preview", this.id);
  /** The typst command; without it there is no typst mode. */
  private typst = locateTypst();
  /** More folders to look for a LaTeX engine in; without one the latex mode shows the source. */
  private texPath = texSearchPath();
  /** Optional output modes the installed opm has; without "latex" there is no latex mode. */
  private features: string[] = [];

  constructor(
    private readonly context: vscode.ExtensionContext,
    private readonly helper: OpmHelper,
    private readonly server: PreviewServer,
    private readonly outputs: OutputDocuments,
    private readonly doc: vscode.TextDocument,
    private readonly project: OpmProject,
    private readonly onDispose: () => void
  ) {
    // render() falls back to web once it knows the modes opm has
    this.mode = defaultMode();
    this.theme = initialPreviewTheme(context);
    const layout = context.workspaceState.get("oddity.previewLayout");
    this.layout = isPreviewLayout(layout) ? layout : "single";
    const zoom = context.workspaceState.get("oddity.previewZoom");
    this.zoom = isPreviewZoom(zoom) ? zoom : "fit";
    this.panel = vscode.window.createWebviewPanel(
      "oddity.opmPreview",
      `Preview ${path.basename(doc.fileName)}`,
      { viewColumn: vscode.ViewColumn.Beside, preserveFocus: true },
      { enableScripts: true, retainContextWhenHidden: true, localResourceRoots: [] }
    );
    this.panel.iconPath = {
      light: vscode.Uri.joinPath(context.extensionUri, "media", "oddity_icon_light.svg"),
      dark: vscode.Uri.joinPath(context.extensionUri, "media", "oddity_icon_dark.svg"),
    };
    openModes.set(doc.uri.toString(), this.mode);
    void this.render();

    this.subs.push(
      this.panel.onDidDispose(() => this.dispose()),
      this.panel.webview.onDidReceiveMessage((msg) => this.onMessage(msg)),
      vscode.workspace.onDidChangeTextDocument((e) => {
        if (e.document !== this.doc || !e.contentChanges.length) {
          return;
        }
        if (this.mode === "chunk") {
          this.post({ type: "stale", dirty: this.doc.isDirty });
        } else {
          this.schedule();
        }
      }),
      vscode.workspace.onDidSaveTextDocument((saved) => {
        // The document itself only matters to chunk, which reads it from disk;
        // otherwise ODD, CSS, templates, opm.toml, registers: anything the
        // output may use
        if (saved === this.doc ? this.mode === "chunk" : isInside(saved.uri.fsPath, this.project.scope)) {
          this.schedule();
        }
      }),
      // The same files changed on disk, by another program or a git checkout
      // (a save in VS Code also lands here: the debounce makes it one refresh)
      watchProject(project, (file) => {
        if (file !== this.doc.uri.fsPath || this.mode === "chunk") {
          this.schedule();
        }
      })
    );
  }

  private available(): PreviewMode[] {
    return PREVIEW_MODES.filter(
      (m) => (m !== "typst" || this.typst) && (m !== "latex" || this.features.includes("latex"))
    );
  }

  /** The modes the Export PDF button works in. */
  private pdfModes(): PreviewMode[] {
    // Whether opm finds a LaTeX engine shows only when it runs: a failed export says what to install
    return [...(this.typst ? ["typst" as const] : []), ...(this.features.includes("latex") ? ["latex" as const] : [])];
  }

  /** (Re)build the panel; it asks for the output once it has loaded. */
  private async render(): Promise<void> {
    const [origin, features] = await Promise.all([this.server.origin(), this.helper.features()]);
    this.features = features;
    if (!this.available().includes(this.mode)) {
      this.mode = "web";
      openModes.set(this.doc.uri.toString(), this.mode);
    }
    this.ready = false;
    this.panel.webview.html = previewHtml(origin, this.mode, this.available(), undefined, this.theme, colorThemeKind(), this.pdfModes(), this.layout, this.zoom);
  }

  /** VS Code's color theme changed: with "auto" the preview follows it. */
  colorThemeChanged(): void {
    this.post({ type: "themeKind", kind: colorThemeKind() });
  }

  /**
   * The opm process restarted: look for typst and LaTeX again (they may
   * just have been installed), and ask opm which modes it has (it may have
   * been upgraded).
   */
  async restarted(): Promise<void> {
    const before = this.available().join() + "|" + this.pdfModes().join();
    this.typst = locateTypst();
    this.texPath = texSearchPath();
    this.features = await this.helper.features();
    if (before === this.available().join() + "|" + this.pdfModes().join()) {
      void this.refresh();
      return;
    }
    // Modes came or went: the menu changes (render falls back to web if need be)
    void this.render();
  }

  reveal(): void {
    this.panel.reveal(undefined, true);
  }

  dispose(): void {
    this.disposed = true;
    this.again = false;
    clearTimeout(this.timer);
    openModes.delete(this.doc.uri.toString());
    this.server.remove(this.id);
    this.outputs.forget(this.id);
    fs.rm(this.tmpDir, { recursive: true, force: true }, () => undefined);
    this.subs.forEach((s) => s.dispose());
    this.subs.length = 0;
    this.onDispose();
    this.panel.dispose();
  }

  private onMessage(msg: { type?: string; mode?: string; theme?: unknown; layout?: unknown; zoom?: unknown }): void {
    if (msg.type === "ready") {
      this.ready = true;
      void this.refresh();
    } else if (msg.type === "theme" && isPreviewTheme(msg.theme)) {
      this.theme = msg.theme;
      void this.context.workspaceState.update("oddity.previewTheme", this.theme);
    } else if (msg.type === "layout" && isPreviewLayout(msg.layout)) {
      this.layout = msg.layout;
      void this.context.workspaceState.update("oddity.previewLayout", this.layout);
    } else if (msg.type === "zoom" && isPreviewZoom(msg.zoom)) {
      this.zoom = msg.zoom;
      void this.context.workspaceState.update("oddity.previewZoom", this.zoom);
    } else if (msg.type === "mode" && isPreviewMode(msg.mode)) {
      this.mode = msg.mode;
      lastMode = msg.mode;
      void this.context.workspaceState.update("oddity.previewMode", msg.mode);
      openModes.set(this.doc.uri.toString(), this.mode);
      void this.refresh();
    } else if (msg.type === "openOutput" && this.output) {
      const { mode, text } = this.output;
      void this.outputs.open(OutputDocuments.uri(this.id, this.doc.fileName, mode), text);
    } else if (msg.type === "openOdd" && this.odd) {
      void vscode.commands.executeCommand("vscode.open", vscode.Uri.file(this.odd));
    } else if (msg.type === "exportPdf") {
      void this.exportPdf();
    } else if (msg.type === "restart") {
      void vscode.commands.executeCommand("oddity.opmRestart");
    } else if (msg.type === "log") {
      this.helper.log.show(true);
    }
  }

  private async exportPdf(): Promise<void> {
    const { typst, mode } = this;
    if (!this.pdfModes().includes(mode)) {
      return;
    }
    const target = await vscode.window.showSaveDialog({
      defaultUri: vscode.Uri.file(this.doc.fileName.replace(/\.[^./\\]*$/, "") + ".pdf"),
      filters: { PDF: ["pdf"] },
    });
    if (!target) {
      return;
    }
    const result = await vscode.window.withProgress(
      { location: vscode.ProgressLocation.Notification, title: "Exporting PDF…" },
      () => {
        const job = { root: this.project.config, file: this.doc.uri.fsPath, text: this.doc.getText(), pdf: target.fsPath };
        return this.helper.transform(
          mode === "typst" ? { ...job, mode, typst: typst! } : { ...job, mode: "latex", texPath: this.texPath }
        );
      }
    );
    if (!result.ok) {
      if (result.traceback) {
        this.helper.log.appendLine(result.traceback);
      }
      void vscode.window.showErrorMessage(`PDF export failed: ${result.error}`);
      return;
    }
    const open = "Open";
    if ((await vscode.window.showInformationMessage(`Wrote ${path.basename(target.fsPath)}`, open)) === open) {
      void vscode.env.openExternal(target);
    }
  }

  private schedule(): void {
    clearTimeout(this.timer);
    this.timer = setTimeout(() => void this.refresh(), DEBOUNCE_MS);
  }

  /**
   * Render the document now, or, while a render is running, once it is done.
   * Only one request per preview is ever with opm: requests sent faster than
   * opm answers them would queue up, each holding a copy of the document.
   */
  async refresh(): Promise<void> {
    if (!this.ready) {
      return;
    }
    clearTimeout(this.timer);
    if (this.running) {
      this.again = true;
      return;
    }
    this.running = true;
    try {
      await this.run();
    } finally {
      this.running = false;
    }
    if (this.again) {
      this.again = false;
      void this.refresh();
    }
  }

  private async run(): Promise<void> {
    const seq = ++this.seq;
    const mode = this.mode;
    const started = Date.now();
    this.post({ type: "busy" });
    const file = this.doc.uri.fsPath;
    const text = this.doc.getText();
    const result = await this.helper.transform(
      mode === "chunk"
        ? { root: this.project.config, file, mode, out: path.join(this.tmpDir, "chunk") }
        : mode === "typst" && this.typst
          ? { root: this.project.config, file, mode, text, typst: this.typst, out: path.join(this.tmpDir, "typst") }
          : mode === "latex"
            ? { root: this.project.config, file, mode, text, texPath: this.texPath, out: path.join(this.tmpDir, "latex") }
            : { root: this.project.config, file, mode, text }
    );
    // The panel closed, or its mode changed while opm was busy: the next run shows the new one
    if (this.disposed || mode !== this.mode) {
      return;
    }
    if (!result.ok) {
      if (result.traceback) {
        this.helper.log.appendLine(result.traceback);
      }
      this.post({ type: "error", message: result.error });
      return;
    }
    const docDir = path.dirname(file);
    let url: vscode.Uri;
    if ("pdf" in result) {
      return;
    }
    if ("document" in result) {
      this.output = { mode, text: result.output };
      this.outputs.set(OutputDocuments.uri(this.id, this.doc.fileName, mode), result.output);
      url = await this.server.publish(this.id, {
        html: latexPage(result.document, seq, this.server.pdfJsPath),
        dir: result.dir,
        docDir,
        root: this.project.scope,
      });
    } else if ("missing" in result) {
      this.output = { mode, text: result.output };
      this.outputs.set(OutputDocuments.uri(this.id, this.doc.fileName, mode), result.output);
      url = await this.server.publish(this.id, { html: latexSourcePage(result.output, result.missing), docDir, root: this.project.scope });
    } else if ("pages" in result) {
      this.output = { mode, text: result.output };
      this.outputs.set(OutputDocuments.uri(this.id, this.doc.fileName, mode), result.output);
      url = await this.server.publish(this.id, {
        html: typstPage(result.pages, seq),
        dir: result.dir,
        docDir,
        root: this.project.scope,
      });
    } else if ("dir" in result) {
      this.output = undefined;
      url = await this.server.publish(this.id, {
        dir: result.dir,
        landing: result.landing,
        page: chunkPage,
        docDir,
        root: this.project.scope,
      });
    } else {
      this.output = { mode, text: result.output };
      // An output tab already open for this mode follows the preview
      this.outputs.set(OutputDocuments.uri(this.id, this.doc.fileName, mode), result.output);
      url = await this.server.publish(this.id, {
        html: previewPage(mode, result.output, this.server.pagedJsPath),
        assets: result.assets,
        docDir,
        root: this.project.scope,
      });
    }
    // Chunk runs say nothing of their ODD: the button hides
    const odd = "odd" in result ? result.odd : undefined;
    this.odd = odd ?? undefined;
    this.post({
      type: "show",
      url: url.toString(true),
      v: seq,
      mode,
      odd,
      dirty: mode === "chunk" && this.doc.isDirty,
      elapsed: Date.now() - started,
    });
  }

  private post(msg: unknown): void {
    void this.panel.webview.postMessage(msg);
  }
}

function escapeHtml(text: string): string {
  return text.replace(/[&<>"]/g, (c) => `&#${c.charCodeAt(0)};`);
}

export function isInside(file: string, root: string): boolean {
  const rel = path.relative(root, file);
  return !rel.startsWith("..") && !path.isAbsolute(rel);
}

/** The codicon "go-to-file", inline: the panel loads no icon font. */
const GO_TO_FILE = `<svg aria-hidden="true" width="16" height="16" viewBox="0 0 16 16" xmlns="http://www.w3.org/2000/svg" fill="currentColor"><path fill-rule="evenodd" clip-rule="evenodd" d="M8.58594 1.00098C8.98394 1.00098 9.36646 1.15943 9.64746 1.44043L12.5605 4.35352C12.8415 4.63552 13.001 5.01704 13.001 5.41504V13.001C13.001 14.106 12.106 15.001 11.001 15.001H5.00098C3.89599 15.001 3.00098 14.106 3.00098 13.001V6.00098H4.00098V13.001C4.00098 13.553 4.44899 14.001 5.00098 14.001H11.001C11.553 14.001 12.001 13.553 12.001 13.001V6.00098H9.50098C8.67299 6.00096 8.00098 5.32897 8.00098 4.50098V2.00098C7.99198 1.97699 7.98265 1.9527 7.97266 1.92871C7.89674 1.74704 7.78717 1.5812 7.64746 1.44238L7.20605 1.00098H8.58594ZM9 4.5C9 4.776 9.224 5 9.5 5H11.793L9 2.20703V4.5Z"/><path d="M4.5 0C4.63299 0 4.75952 0.0534683 4.85352 0.147461L6.85352 2.14746C6.90042 2.19336 6.93789 2.24775 6.96289 2.30859C6.98789 2.36959 7.00097 2.43498 7.00098 2.50098C7.00098 2.56698 6.98789 2.63236 6.96289 2.69336C6.93789 2.75323 6.90043 2.80956 6.85352 2.85547L4.85352 4.85547C4.75956 4.94917 4.63278 5.00195 4.5 5.00195C4.36722 5.00195 4.24044 4.94917 4.14648 4.85547C4.05248 4.76147 3.99902 4.63398 3.99902 4.50098C3.99903 4.36799 4.05249 4.24146 4.14648 4.14746L5.29297 3.00098H2.5C2.10201 3.00098 1.72045 3.15944 1.43945 3.44043C1.15846 3.72242 1.00001 4.10298 1 4.50098V5.50098C1 5.63398 0.947516 5.76147 0.853516 5.85547C0.759563 5.94817 0.632774 6.00098 0.5 6.00098C0.367225 6.00098 0.240437 5.94917 0.146484 5.85547C0.0534844 5.76147 0 5.63398 0 5.50098V4.50098C6.17892e-06 3.83799 0.263427 3.20239 0.732422 2.7334C1.20142 2.26441 1.83701 2.00098 2.5 2.00098H5.29297L4.14648 0.855469C4.05248 0.761469 3.99902 0.633977 3.99902 0.500977C3.99903 0.367985 4.05249 0.241455 4.14648 0.147461C4.24048 0.0534683 4.36701 0 4.5 0Z"/></svg>`;

/** The codicon "refresh", inline: the panel loads no icon font. */
const REFRESH = `<svg aria-hidden="true" width="16" height="16" viewBox="0 0 16 16" xmlns="http://www.w3.org/2000/svg" fill="currentColor"><path d="M3 8a5 5 0 0 1 9-3h-2a.5.5 0 0 0 0 1h3a.5.5 0 0 0 .5-.5v-3a.5.5 0 0 0-1 0v1.531a6 6 0 1 0 1.476 4.513.5.5 0 0 0-.996-.089A5 5 0 0 1 3 8Z"/></svg>`;

/** The codicon "file-pdf", inline. */
const FILE_PDF = `<svg aria-hidden="true" width="16" height="16" viewBox="0 0 16 16" xmlns="http://www.w3.org/2000/svg" fill="currentColor"><path d="M13.5 7H13V5.414C13 5.016 12.842 4.635 12.561 4.353L9.647 1.439C9.366 1.158 8.984 1 8.586 1H5C3.895 1 3 1.895 3 3V7H2.5C1.673 7 1 7.673 1 8.5V13.5C1 14.327 1.673 15 2.5 15H13.5C14.327 15 15 14.327 15 13.5V8.5C15 7.673 14.327 7 13.5 7ZM9 2.207L11.793 5H9.5C9.224 5 9 4.776 9 4.5V2.207ZM4 3C4 2.448 4.448 2 5 2H8V4.5C8 5.328 8.672 6 9.5 6H12V7H4V3ZM14 13.5C14 13.775 13.775 14 13.5 14H2.5C2.224 14 2 13.775 2 13.5V8.5C2 8.225 2.224 8 2.5 8H13.5C13.775 8 14 8.225 14 8.5V13.5Z"/><path d="M4.5 9H3.5C3.224 9 3 9.224 3 9.5V12.5C3 12.776 3.224 13 3.5 13C3.776 13 4 12.776 4 12.5V12H4.5C5.327 12 6 11.327 6 10.5C6 9.673 5.327 9 4.5 9ZM4.5 11H4V10H4.5C4.776 10 5 10.225 5 10.5C5 10.775 4.776 11 4.5 11Z"/><path d="M8 9H7.5C7.224 9 7 9.224 7 9.5V12.5C7 12.776 7.224 13 7.5 13H8C9.103 13 10 12.103 10 11C10 9.897 9.103 9 8 9ZM8 12V10C8.552 10 9 10.448 9 11C9 11.552 8.552 12 8 12Z"/><path d="M13 9H11.5C11.224 9 11 9.224 11 9.5V12.5C11 12.776 11.224 13 11.5 13C11.776 13 12 12.776 12 12.5V12H12.5C12.776 12 13 11.776 13 11.5C13 11.224 12.776 11 12.5 11H12V10H13C13.276 10 13.5 9.776 13.5 9.5C13.5 9.224 13.276 9 13 9Z"/></svg>`;

/** The codicons "zoom-in" and "zoom-out", inline. */
const ZOOM_IN = `<svg aria-hidden="true" width="16" height="16" viewBox="0 0 16 16" xmlns="http://www.w3.org/2000/svg" fill="currentColor"><path d="M6.5 4C6.77614 4 7 4.22386 7 4.5V6H8.5C8.77614 6 9 6.22386 9 6.5C9 6.77614 8.77614 7 8.5 7H7V8.5C7 8.77614 6.77614 9 6.5 9C6.22386 9 6 8.77614 6 8.5V7H4.5C4.22386 7 4 6.77614 4 6.5C4 6.22386 4.22386 6 4.5 6H6V4.5C6 4.22386 6.22386 4 6.5 4ZM6.5 1C9.53757 1 12 3.46243 12 6.5C12 7.83875 11.5216 9.06578 10.7266 10.0195L13.8535 13.1465C14.0488 13.3417 14.0488 13.6583 13.8535 13.8535C13.6583 14.0488 13.3417 14.0488 13.1465 13.8535L10.0195 10.7266C9.06578 11.5216 7.83875 12 6.5 12C3.46243 12 1 9.53757 1 6.5C1 3.46243 3.46243 1 6.5 1ZM6.5 2C4.01472 2 2 4.01472 2 6.5C2 8.98528 4.01472 11 6.5 11C8.98528 11 11 8.98528 11 6.5C11 4.01472 8.98528 2 6.5 2Z"/></svg>`;
const ZOOM_OUT = `<svg aria-hidden="true" width="16" height="16" viewBox="0 0 16 16" xmlns="http://www.w3.org/2000/svg" fill="currentColor"><path d="M8.5 6C8.77614 6 9 6.22386 9 6.5C9 6.77614 8.77614 7 8.5 7H4.5C4.22386 7 4 6.77614 4 6.5C4 6.22386 4.22386 6 4.5 6H8.5ZM6.5 1C9.53757 1 12 3.46243 12 6.5C12 7.83875 11.5216 9.06578 10.7266 10.0195L13.8535 13.1465C14.0488 13.3417 14.0488 13.6583 13.8535 13.8535C13.6583 14.0488 13.3417 14.0488 13.1465 13.8535L10.0195 10.7266C9.06578 11.5216 7.83875 12 6.5 12C3.46243 12 1 9.53757 1 6.5C1 3.46243 3.46243 1 6.5 1ZM6.5 2C4.01472 2 2 4.01472 2 6.5C2 8.98528 4.01472 11 6.5 11C8.98528 11 11 8.98528 11 6.5C11 4.01472 8.98528 2 6.5 2Z"/></svg>`;

/** The codicon "book", inline. */
const BOOK = `<svg aria-hidden="true" width="16" height="16" viewBox="0 0 16 16" xmlns="http://www.w3.org/2000/svg" fill="currentColor"><path d="M2.5 2C1.67157 2 1 2.67157 1 3.5V12.5C1 13.3284 1.67157 14 2.5 14H6C6.8178 14 7.54389 13.6073 8 13.0002C8.45612 13.6073 9.1822 14 10 14H13.5C14.3284 14 15 13.3284 15 12.5V3.5C15 2.67157 14.3284 2 13.5 2H10C9.1822 2 8.45612 2.39267 8 2.99976C7.54389 2.39267 6.8178 2 6 2H2.5ZM7.5 4.5V11.5C7.5 12.3284 6.82843 13 6 13H2.5C2.22386 13 2 12.7761 2 12.5V3.5C2 3.22386 2.22386 3 2.5 3H6C6.82843 3 7.5 3.67157 7.5 4.5ZM8.5 11.5V4.5C8.5 3.67157 9.17157 3 10 3H13.5C13.7761 3 14 3.22386 14 3.5V12.5C14 12.7761 13.7761 13 13.5 13H10C9.17157 13 8.5 12.3284 8.5 11.5Z"/></svg>`;

/**
 * The panel around the preview frame. With `collection` (the folder's name)
 * it shows a chunk run of the whole folder: no mode menu, but a Rebuild button.
 */
export function previewHtml(
  origin: string,
  mode: PreviewMode,
  modes: readonly PreviewMode[],
  collection?: string,
  theme: PreviewTheme = "auto",
  kind: "dark" | "light" = "dark",
  pdfModes: readonly PreviewMode[] = [],
  layout: PreviewLayout = "single",
  zoom: PreviewZoom = "fit"
): string {
  const nonce = randomBytes(16).toString("base64");
  const csp = [
    `default-src 'none'`,
    `frame-src ${origin}`,
    `style-src 'unsafe-inline'`,
    `script-src 'nonce-${nonce}'`,
  ].join("; ");
  const options = modes.map(
    (m) => `<option value="${m}"${m === mode ? " selected" : ""}>${m}</option>`
  ).join("");
  const themeOptions = (["auto", "dark", "light"] as const)
    .map((t) => `<option value="${t}"${t === theme ? " selected" : ""}>${t}</option>`)
    .join("");
  const themeSelect = `<label id="themeLabel"${mode === "print" || SHEET_MODES.includes(mode) ? " hidden" : ""}>Theme <select id="theme" title="Color theme of the preview">${themeOptions}</select></label>`;
  const sheetTools = `<span id="sheetTools" class="group"${SHEET_MODES.includes(mode) ? "" : " hidden"}>
    <button id="layout" class="icon" title="Show pages side by side, as in a printed book" aria-label="Show pages side by side" aria-pressed="${layout === "spread"}">${BOOK}</button>
    <button id="zoomOut" class="icon" title="Zoom out (or Ctrl+scroll in the pages)" aria-label="Zoom out">${ZOOM_OUT}</button>
    <button id="zoomFit" class="zoom" title="Fit the pages to the panel" aria-label="Zoom level; fit the pages to the panel">${zoom === "fit" ? "Fit" : Math.round(zoom * 100) + "%"}</button>
    <button id="zoomIn" class="icon" title="Zoom in (or Ctrl+scroll in the pages)" aria-label="Zoom in">${ZOOM_IN}</button>
  </span>`;
  const controls = collection === undefined
    ? `<label>Output <select id="mode">${options}</select></label>
  <button id="open" title="Open output in editor" aria-label="Open output in editor" disabled>${GO_TO_FILE}</button>
  <button id="export" class="icon" title="Export PDF" aria-label="Export PDF"${pdfModes.includes(mode) ? "" : " hidden"}>${FILE_PDF}</button>
  ${sheetTools}
  ${themeSelect}
  <span id="oddInfo" class="oddInfo" hidden><button id="odd" class="link"></button></span>`
    : `<span class="name" title="Every XML file directly in this folder, chunked as opm chunk does">${escapeHtml(collection)}</span>
  <button id="rebuild" class="icon" title="Chunk the collection again, with the saved files" aria-label="Rebuild">${REFRESH}</button>
  ${themeSelect}
  <input id="location" class="location" type="text" readonly aria-label="Current page" title="Path of the page shown, from the root of the chunked site" placeholder="/" />`;
  return `<!DOCTYPE html>
<html lang="en">
<head>
<meta charset="UTF-8" />
<meta http-equiv="Content-Security-Policy" content="${csp}" />
<style>
  html, body { height: 100%; margin: 0; padding: 0; overflow: hidden; }
  body { display: flex; flex-direction: column; font-family: var(--vscode-font-family); font-size: var(--vscode-font-size); color: var(--vscode-foreground); background: var(--vscode-editor-background); }
  .bar { display: flex; align-items: center; gap: 8px; padding: 4px 8px; border-bottom: 1px solid var(--vscode-panel-border, transparent); flex: none; }
  select, button { font: inherit; color: var(--vscode-input-foreground); background: var(--vscode-input-background); border: 1px solid var(--vscode-input-border, transparent); border-radius: 3px; padding: 2px 6px; }
  button { cursor: pointer; }
  #open, .icon { display: inline-flex; align-items: center; padding: 3px 4px; }
  #open svg, .icon svg { flex: none; }
  .group { display: inline-flex; align-items: center; gap: 2px; }
  .zoom { min-width: 3.6em; padding: 2px 4px; font-variant-numeric: tabular-nums; }
  button[aria-pressed="true"] { background: var(--vscode-inputOption-activeBackground, var(--vscode-toolbar-activeBackground)); border-color: var(--vscode-inputOption-activeBorder, var(--vscode-focusBorder)); color: var(--vscode-inputOption-activeForeground, inherit); }
  button:disabled { opacity: .5; cursor: default; }
  .status { margin-left: auto; color: var(--vscode-descriptionForeground); white-space: nowrap; overflow: hidden; text-overflow: ellipsis; }
  /* Working: a badge, so a refresh in progress catches the eye */
  .status.busy { flex: none; max-width: 60%; padding: 1px 8px; border-radius: 10px; color: var(--vscode-badge-foreground); background: var(--vscode-badge-background); }
  .status.busy::before { content: "⟳"; display: inline-block; margin-right: 4px; animation: spin 1s linear infinite; }
  @keyframes spin { to { transform: rotate(360deg); } }
  @media (prefers-reduced-motion: reduce) { .status.busy::before { animation: none; } }
  .name { font-weight: 600; white-space: nowrap; }
  .oddInfo { display: inline-flex; align-items: center; gap: 4px; min-width: 0; color: var(--vscode-descriptionForeground); white-space: nowrap; }
  button.link { min-width: 0; overflow: hidden; text-overflow: ellipsis; padding: 2px 0; border: 0; background: none; color: var(--vscode-textLink-foreground); }
  button.link:hover:enabled { text-decoration: underline; }
  button.link:disabled { opacity: 1; color: var(--vscode-foreground); }
  .location { flex: 1 1 auto; min-width: 8em; font: inherit; font-family: var(--vscode-editor-font-family, monospace); color: var(--vscode-input-foreground); background: var(--vscode-input-background); border: 1px solid var(--vscode-input-border, transparent); border-radius: 3px; padding: 2px 6px; }
  .location:focus { outline: 1px solid var(--vscode-focusBorder); outline-offset: -1px; }
  main { position: relative; flex: 1; min-height: 0; }
  iframe { position: absolute; inset: 0; width: 100%; height: 100%; border: 0; background: #fff; }
  .error { position: absolute; inset: 0; overflow: auto; padding: 12px 16px; background: var(--vscode-editor-background); }
  .error pre { margin: 0; padding: 8px; white-space: pre-wrap; border-left: 3px solid var(--vscode-errorForeground); background: var(--vscode-textCodeBlock-background); font-family: var(--vscode-editor-font-family, monospace); }
  .error a { color: var(--vscode-textLink-foreground); cursor: pointer; }
  [hidden] { display: none !important; }
  /* An explicit Theme choice overrides the VS Code theme variables of the panel chrome */
  body[data-oddity-theme="dark"] {
    color-scheme: dark;
    --vscode-editor-background: #1e1e1e; --vscode-foreground: #d4d4d4;
    --vscode-panel-border: #2b2b2b;
    --vscode-input-foreground: #d4d4d4; --vscode-input-background: #313131; --vscode-input-border: #3c3c3c; --vscode-badge-background: #616161; --vscode-badge-foreground: #f8f8f8;
    --vscode-inputOption-activeBackground: rgba(36,137,219,.51); --vscode-inputOption-activeBorder: #2488db; --vscode-inputOption-activeForeground: #fff;
    --vscode-descriptionForeground: #9d9d9d; --vscode-errorForeground: #f48771;
    --vscode-textCodeBlock-background: #252526; --vscode-textLink-foreground: #4daafc; --vscode-focusBorder: #007fd4;
  }
  body[data-oddity-theme="dark"] #frame { background: #1e1e1e; }
  body[data-oddity-theme="light"] {
    color-scheme: light;
    --vscode-editor-background: #ffffff; --vscode-foreground: #3b3b3b;
    --vscode-panel-border: #cccccc;
    --vscode-input-foreground: #3b3b3b; --vscode-input-background: #ffffff; --vscode-input-border: #cecece; --vscode-badge-background: #cccccc; --vscode-badge-foreground: #3b3b3b;
    --vscode-inputOption-activeBackground: rgba(0,144,241,.2); --vscode-inputOption-activeBorder: #005fb8; --vscode-inputOption-activeForeground: #000;
    --vscode-descriptionForeground: #616161; --vscode-errorForeground: #e51400;
    --vscode-textCodeBlock-background: #f3f3f3; --vscode-textLink-foreground: #006ab1; --vscode-focusBorder: #0090f1;
  }
  body[data-oddity-theme="light"] #frame { background: #fff; }
  /* Typst and LaTeX pages lie on VS Code's editor background */
  #frame.sheets { background: transparent; }
</style>
</head>
<body>
<div class="bar">
  ${controls}
  <span class="status" id="status">Starting opm…</span>
</div>
<main>
  <iframe id="frame" title="opm output"></iframe>
  <div class="error" id="error" hidden>
    <p><strong>opm could not ${collection === undefined ? "transform this document" : "chunk this collection"}.</strong> The preview shows the last good output once it can.</p>
    <pre id="message"></pre>
    <p><a id="log">Show the opm log</a> · <a id="restart">Restart opm</a></p>
  </div>
</main>
<script nonce="${nonce}">
  const vscode = acquireVsCodeApi();
  const $ = (id) => document.getElementById(id);
  const frame = $("frame"), status = $("status");
  let stale = false;
  let elapsed = 0, hasOutput = false, mode = ${JSON.stringify(mode)};
  /** Theme menu: "auto" follows the VS Code color theme (themeKind). */
  let themeSetting = ${JSON.stringify(theme)};
  let themeKind = ${JSON.stringify(kind)};
  let layout = ${JSON.stringify(layout)};
  let zoom = ${JSON.stringify(zoom)};
  const zoomLabel = () => { if ($("zoomFit")) $("zoomFit").textContent = zoom === "fit" ? "Fit" : Math.round(zoom * 100) + "%"; };
  const toFrame = (m) => { if (frame.contentWindow) frame.contentWindow.postMessage(m, "*"); };
  const effectiveTheme = () => (themeSetting === "auto" ? themeKind : themeSetting);
  const SHEET_MODES = ${JSON.stringify(SHEET_MODES)};
  /** Typst and LaTeX pages stay light, on VS Code's own colors: no theme to pick. */
  const themed = () => !SHEET_MODES.includes(mode);
  function applyChrome() {
    if (themeSetting === "auto" || !themed()) document.body.removeAttribute("data-oddity-theme");
    else document.body.setAttribute("data-oddity-theme", themeSetting);
  }
  /** Tell the preview frame which theme to render with. */
  function sendTheme() {
    if (frame.contentWindow) frame.contentWindow.postMessage({ oddityTheme: effectiveTheme() }, "*");
  }
  /** Page of the chunk site on show, to reload in place on refresh. */
  let chunkPath = null;
  const UNSAVED = "Unsaved changes · chunk reads the saved file: save to update";
  const on = (id, f) => { if ($(id)) $(id).onclick = f; };

  on("open", () => vscode.postMessage({ type: "openOutput" }));
  on("export", () => vscode.postMessage({ type: "exportPdf" }));
  on("rebuild", () => vscode.postMessage({ type: "rebuild" }));
  on("odd", () => vscode.postMessage({ type: "openOdd" }));
  if ($("mode")) $("mode").onchange = (e) => {
    chunkPath = null;
    $("export").hidden = !${JSON.stringify(pdfModes)}.includes(e.target.value);
    // Print, Typst and LaTeX output is for paper: no color theme to pick
    $("themeLabel").hidden = e.target.value === "print" || SHEET_MODES.includes(e.target.value);
    $("sheetTools").hidden = !SHEET_MODES.includes(e.target.value);
    vscode.postMessage({ type: "mode", mode: e.target.value });
  };
  if ($("theme")) $("theme").onchange = (e) => {
    themeSetting = e.target.value;
    applyChrome();
    sendTheme();
    vscode.postMessage({ type: "theme", theme: themeSetting });
  };
  on("layout", () => {
    layout = layout === "spread" ? "single" : "spread";
    $("layout").setAttribute("aria-pressed", String(layout === "spread"));
    toFrame({ oddityLayout: layout });
    vscode.postMessage({ type: "layout", layout });
  });
  // The frame works out the new zoom and reports it (oddityZoomed)
  on("zoomIn", () => toFrame({ oddityZoom: "in" }));
  on("zoomOut", () => toFrame({ oddityZoom: "out" }));
  on("zoomFit", () => toFrame({ oddityZoom: "fit" }));
  applyChrome();
  const took = (ms) => ms < 2000 ? ms + " ms" : (ms / 1000).toFixed(1) + " s";
  $("log").onclick = () => vscode.postMessage({ type: "log" });
  $("restart").onclick = () => vscode.postMessage({ type: "restart" });

  /** The ODD the output was rendered with: a path, null for opm's own, undefined when unknown (chunk). */
  function showOdd(odd) {
    if (!$("oddInfo")) return;
    $("oddInfo").hidden = odd === undefined;
    const button = $("odd");
    if (odd) {
      button.textContent = odd.split(/[\\\\/]/).pop();
      button.title = "Rendered with " + odd + " (picked by the odd rules or ODD setting in opm.toml). Click to open it.";
      button.disabled = false;
    } else {
      button.textContent = "built-in ODD";
      button.title = "Rendered with opm's packaged default ODD: opm.toml sets no ODD for this output";
      button.disabled = true;
    }
  }

  function setStatus(text, busy) {
    status.textContent = text;
    status.classList.toggle("busy", !!busy);
  }

  window.addEventListener("message", (e) => {
    const m = e.data;
    if (!m || typeof m !== "object") return;
    // Messages from the preview frame
    if (e.source === frame.contentWindow) {
      // The frame loaded with no stored theme: tell it ours
      if (m.oddityThemeRequest) {
        sendTheme();
        return;
      }
      if (m.oddityZoomed !== undefined) {
        zoom = m.oddityZoomed;
        zoomLabel();
        vscode.postMessage({ type: "zoom", zoom });
        return;
      }
      if (!m.oddityPreview) return;
      if (m.oddityPreview === "done") {
        if (mode === "chunk" && m.path) {
          chunkPath = m.path;
          // Drop the server's /<token>/p/<id> prefix: show the path from the site root
          if ($("location")) $("location").value = "/" + m.path.split("/").slice(4).map((p) => { try { return decodeURIComponent(p); } catch { return p; } }).join("/");
        }
        if (mode === "chunk" && stale) return;
        setStatus("Up to date · " + took(elapsed) + (m.pages ? " · " + m.pages + " pages" : ""));
      } else {
        setStatus(m.message || "Preview error");
      }
      return;
    }
    switch (m.type) {
      case "themeKind":
        themeKind = m.kind === "light" ? "light" : "dark";
        sendTheme();
        break;
      case "busy":
        setStatus(m.label || (hasOutput ? "Updating…" : "Transforming…"), true);
        if ($("rebuild")) $("rebuild").disabled = true;
        break;
      case "show": {
        hasOutput = true;
        elapsed = m.elapsed;
        if ($("rebuild")) $("rebuild").disabled = false;
        mode = m.mode;
        stale = !!m.dirty;
        $("error").hidden = true;
        // A chunk run is a folder of pages: nothing to open as one file
        if ($("open")) {
          $("open").hidden = mode === "chunk";
          $("open").disabled = false;
        }
        showOdd(m.odd);
        const url = new URL(m.url);
        // Stay on the chunk page being read, if it is still there
        if (mode === "chunk" && chunkPath) url.pathname = chunkPath;
        url.searchParams.set("v", m.v);
        if (SHEET_MODES.includes(mode)) {
          url.searchParams.set("layout", layout);
          if (zoom !== "fit") url.searchParams.set("zoom", zoom);
        }
        frame.classList.toggle("sheets", SHEET_MODES.includes(mode));
        applyChrome();
        frame.src = url.toString();
        sendTheme();
        if (stale) setStatus(m.message || UNSAVED);
        else setStatus(mode === "print" ? "Paginating…" : "Up to date · " + took(elapsed), mode === "print");
        break;
      }
      case "stale":
        stale = m.dirty;
        if (stale) setStatus(m.message || UNSAVED);
        break;
      case "error":
        if ($("rebuild")) $("rebuild").disabled = false;
        $("message").textContent = m.message;
        $("error").hidden = false;
        setStatus("Error");
        break;
    }
  });
  vscode.postMessage({ type: "ready" });
</script>
</body>
</html>`;
}

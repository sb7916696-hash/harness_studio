/**
 * Health + workspace routes (spec 14 / master §10.1).
 */
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import type { FastifyInstance } from "fastify";
import { z } from "zod";
import { globalHomePaths } from "@harness-studio/harness";
import {
  GlobalHomeResponseSchema,
  HealthResponseSchema,
  WorkspaceBrowseResponseSchema,
  WorkspaceContextBodySchema,
  WorkspacePickResponseSchema,
  WorkspaceRecentResponseSchema,
  WorkspaceFilesQuerySchema,
  WorkspaceFilesResponseSchema,
  WorkspaceGetResponseSchema,
  WorkspacePutBodySchema,
  WorkspaceReadQuerySchema,
  WorkspaceReadResponseSchema,
  WorkspaceRevealBodySchema,
  WorkspaceTreeQuerySchema,
  WorkspaceTreeResponseSchema,
  WorkspaceTrustBodySchema,
  WorkspaceTrustResponseSchema,
  OkResponseSchema,
} from "@harness-studio/shared";
import { reloadWorkspaceConfig, type ServerContext } from "../context.js";
import { badRequest, conflict, parseBody, parseQuery, sendParsed } from "../errors.js";
import { revealInFileManager } from "../reveal.js";
import { requireDirectory } from "../workspace.js";
import { browseDirectory, projectContext, recentWorkspaces, rememberWorkspace, setProjectContext } from "../workspace-state.js";

const SessionIdParams = z.object({ id: z.string().min(1) });

const execFileAsync = promisify(execFile);

/**
 * Opens the OS "choose a folder" dialog and returns the folder, or null when the
 * user cancels. Windows uses PowerShell's FolderBrowserDialog with an invisible
 * topmost owner, so it comes to the front of the browser; other platforms have no
 * native dialog here.
 */
async function pickFolderViaOs(startAt: string | undefined): Promise<string | null> {
  if (process.platform !== "win32") return null;
  const initial = startAt !== undefined && fs.existsSync(startAt) ? startAt : os.homedir();
  const script = [
    "Add-Type -AssemblyName System.Windows.Forms",
    "Add-Type -AssemblyName System.Drawing",
    "$owner = New-Object System.Windows.Forms.Form",
    "$owner.TopMost = $true",
    "$owner.ShowInTaskbar = $false",
    "$owner.FormBorderStyle = 'None'",
    "$owner.StartPosition = 'CenterScreen'",
    "$owner.Size = New-Object System.Drawing.Size(1, 1)",
    "$owner.Opacity = 0",
    "$owner.Show()",
    "$dialog = New-Object System.Windows.Forms.FolderBrowserDialog",
    "$dialog.Description = 'Choose a project folder'",
    "$dialog.ShowNewFolderButton = $true",
    "$dialog.SelectedPath = '" + initial.replace(/'/g, "''") + "'",
    "$result = $dialog.ShowDialog($owner)",
    "if ($result -eq [System.Windows.Forms.DialogResult]::OK) { Write-Output $dialog.SelectedPath } else { Write-Output '' }",
    "$owner.Close()",
  ].join("; ");
  const encoded = Buffer.from(script, "utf16le").toString("base64");
  try {
    const { stdout } = await execFileAsync(
      "powershell.exe",
      ["-NoProfile", "-STA", "-EncodedCommand", encoded],
      { timeout: 5 * 60_000, windowsHide: true, maxBuffer: 64 * 1024, encoding: "utf-8" },
    );
    const picked = stdout.trim();
    return picked.length > 0 ? picked : null;
  } catch {
    return null;
  }
}

export function registerHealthWorkspaceRoutes(app: FastifyInstance, ctx: ServerContext): void {
  app.get("/api/health", async (_request, reply) => {
    const status = await ctx.vault.status();
    const keyringBackend = status.keyring
      ? "os-keyring"
      : status.encryptedFile
        ? "encrypted-file"
        : "unavailable";
    const notices = [...ctx.settings.notices(), ...ctx.vault.notices()];
    return sendParsed(reply, HealthResponseSchema, {
      status: "ok",
      version: ctx.config.version,
      workspace: ctx.workspace.path,
      keyringBackend,
      ripgrep: ctx.workspace.hasRipgrep(),
      uptimeMs: Date.now() - ctx.config.startedAt,
      ...(notices.length > 0 ? { notices } : {}),
    });
  });

  app.get("/api/global-home", async (_request, reply) => {
    return sendParsed(reply, GlobalHomeResponseSchema, globalHomePaths(ctx.userHome));
  });

  /** The folder, with the context size chosen for it. Only a new project is asked for one: not a folder that was already worked in. */
  const describe = () => {
    const contextWindow = projectContext(ctx.userHome, ctx.workspace.path);
    const askContext = process.env.HARNESS_ASK_FIRST === "1" && contextWindow === null && !ctx.store.hasWork(ctx.workspace.path);
    return { ...ctx.workspace.describe(), contextWindow, askContext };
  };

  app.put("/api/workspace/context", async (request, reply) => {
    setProjectContext(ctx.userHome, ctx.workspace.path, parseBody(WorkspaceContextBodySchema, request.body).contextWindow);
    return sendParsed(reply, WorkspaceGetResponseSchema, describe());
  });

  app.get("/api/workspace", async (_request, reply) => {
    return sendParsed(reply, WorkspaceGetResponseSchema, describe());
  });

  app.put("/api/workspace", async (request, reply) => {
    const body = parseBody(WorkspacePutBodySchema, request.body);
    // Spec edge case: refuse to move the cwd out from under a running turn.
    ctx.sessions.assertIdle();
    const wanted = path.resolve(body.path);
    if (!fs.existsSync(wanted)) {
      if (body.create !== true) throw conflict("workspace.not_found", "This folder doesn't exist yet: " + wanted);
      try {
        fs.mkdirSync(wanted, { recursive: true });
      } catch (e) {
        throw badRequest("Could not create that folder: " + (e as Error).message);
      }
    }
    const target = requireDirectory(wanted);
    try {
      ctx.workspace.set(target);
    } catch (e) {
      throw conflict("workspace.invalid", (e as Error).message);
    }
    ctx.sessions.setWorkspaceRoot(target);
    ctx.settings.setWorkspaceRoot(target);
    ctx.mcp.setWorkspaceRoot(target);
    reloadWorkspaceConfig(ctx);
    rememberWorkspace(ctx.userHome, target);
    return sendParsed(reply, WorkspaceGetResponseSchema, describe());
  });

  app.get("/api/workspace/recent", async (_request, reply) => {
    return sendParsed(reply, WorkspaceRecentResponseSchema, { recent: recentWorkspaces(ctx.userHome) });
  });

  app.get("/api/workspace/browse", async (request, reply) => {
    const { path: wanted } = z.object({ path: z.string().optional() }).parse(request.query);
    try {
      return sendParsed(reply, WorkspaceBrowseResponseSchema, browseDirectory(wanted !== undefined && wanted !== "" ? wanted : os.homedir()));
    } catch (e) {
      throw badRequest("Can't open that folder: " + (e as Error).message);
    }
  });

  /** New project: the operating system's own folder picker, so the user can make a folder while choosing it. */
  app.post("/api/workspace/pick", async (request, reply) => {
    if (process.platform !== "win32") {
      throw badRequest("Choosing a folder in the file manager is only available on Windows. Type the path instead.");
    }
    const { path: startAt } = z.object({ path: z.string().optional() }).parse(request.body ?? {});
    const chosen = await pickFolderViaOs(startAt !== undefined && startAt !== "" ? startAt : ctx.workspace.path);
    return sendParsed(reply, WorkspacePickResponseSchema, { path: chosen });
  });

  // Workspace trust: what this folder's settings would do, and the user's decision.
  app.get("/api/workspace/trust", async (_request, reply) => {
    return sendParsed(reply, WorkspaceTrustResponseSchema, ctx.trust.status(ctx.workspace.path));
  });

  app.post("/api/workspace/trust", async (request, reply) => {
    const { fingerprint } = parseBody(WorkspaceTrustBodySchema, request.body);
    if (!ctx.trust.grant(ctx.workspace.path, fingerprint)) {
      throw conflict("workspace.settings_changed", "This folder's settings changed. Review them again.");
    }
    reloadWorkspaceConfig(ctx);
    return sendParsed(reply, WorkspaceTrustResponseSchema, ctx.trust.status(ctx.workspace.path));
  });

  app.delete("/api/workspace/trust", async (_request, reply) => {
    ctx.trust.revoke(ctx.workspace.path);
    reloadWorkspaceConfig(ctx);
    return sendParsed(reply, WorkspaceTrustResponseSchema, ctx.trust.status(ctx.workspace.path));
  });

  app.get("/api/workspace/files", async (request, reply) => {
    const query = parseQuery(WorkspaceFilesQuerySchema, request.query);
    return sendParsed(reply, WorkspaceFilesResponseSchema, ctx.workspace.files(query.q, query.limit));
  });

  // Files panel: one folder at a time, a bounded file reader, and "show in File Explorer".
  app.get("/api/workspace/tree", async (request, reply) => {
    const query = parseQuery(WorkspaceTreeQuerySchema, request.query);
    return sendParsed(reply, WorkspaceTreeResponseSchema, ctx.workspace.tree(query.path, query.limit));
  });

  app.get("/api/workspace/read", async (request, reply) => {
    const query = parseQuery(WorkspaceReadQuerySchema, request.query);
    return sendParsed(reply, WorkspaceReadResponseSchema, ctx.workspace.read(query.path));
  });

  app.post("/api/workspace/reveal", async (request, reply) => {
    const body = parseBody(WorkspaceRevealBodySchema, request.body);
    revealInFileManager(ctx.workspace.absolute(body.path));
    return sendParsed(reply, OkResponseSchema, { ok: true });
  });

  // Kept for parity with the CLI session lookup; the canonical route lives in
  // sessions.ts. Registered here so `GET /api/sessions/:id` never 404s on boot.
  void SessionIdParams;
}

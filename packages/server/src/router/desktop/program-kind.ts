/**
 * Whether a program file is an app with a window. A product's command-line tool can carry the same name (VS Code ships a
 * `copilot.exe` that is a console program): started as a "desktop app" it opens a terminal window and never shows a chat.
 * Installers and updaters are not the app either. Read from the file itself, so no product is named here.
 */
import fs from "node:fs";
import path from "node:path";

/** Program names that install, update, repair or remove an app. */
const NOT_THE_APP = /^(?:un)?inst(?:all(?:er)?)?(?:[-_ .]|$)|^(?:setup|unins\d*|uninstall|updater?|repair(?:app)?|elevate|crashpad[-_ ]?handler|notification[-_ ]?helper)(?:[-_ .]|$)|[-_ ](?:setup|installer|uninstaller|updater)$/i;
/** The Windows "subsystem" of a program with a window (3 is a console program). */
const WINDOWED = 2;

const known = new Map<string, number | null>();

/** The Windows subsystem number in the program's header, or null when it cannot be read (no file, not a Windows program). */
export function programSubsystem(file: string): number | null {
  const key = file.toLowerCase();
  const cached = known.get(key);
  if (cached !== undefined) return cached;
  let found: number | null = null;
  let fd: number | null = null;
  try {
    fd = fs.openSync(file, "r");
    const dos = Buffer.alloc(64);
    if (fs.readSync(fd, dos, 0, 64, 0) === 64 && dos.readUInt16LE(0) === 0x5a4d) {
      const pe = Buffer.alloc(96);
      // "PE\0\0", the 20-byte file header, then the optional header with the subsystem at offset 68.
      if (fs.readSync(fd, pe, 0, 96, dos.readUInt32LE(0x3c)) >= 94 && pe.readUInt32LE(0) === 0x4550) found = pe.readUInt16LE(24 + 68);
    }
  } catch { /* unreadable: unknown, asked again next time */
    return null;
  } finally {
    if (fd !== null) fs.closeSync(fd);
  }
  known.set(key, found);
  return found;
}

/** False for a console program, an installer or an updater. A file that cannot be read is not judged (true). */
export function isWindowProgram(file: string): boolean {
  if (NOT_THE_APP.test(path.win32.basename(file).replace(/\.exe$/i, ""))) return false;
  const kind = programSubsystem(file);
  return kind === null || kind === WINDOWED;
}

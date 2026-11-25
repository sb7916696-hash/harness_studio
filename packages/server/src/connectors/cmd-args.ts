/**
 * One place for arguments that reach cmd.exe (a `.cmd`/`.bat` shim started through `cmd /c`). cmd.exe reads `| & ^ < > %` and `!`
 * even inside a command line built for a program, so an argument that contains one is refused, never escaped (escaping differs
 * between cmd's two parsing passes and between versions). Everything else that needs it is wrapped in double quotes.
 * Security plan F9.
 */

/** Characters cmd.exe interprets (or that end a command line): an argument with one is refused. */
const CMD_REJECT = /[\r\n\0%^&|<>"!]/;

export const isCmdSafeArg = (a: string): boolean => !CMD_REJECT.test(a);

/** Anything outside this needs double quotes (spaces, commas, semicolons, parentheses, backticks, ...). */
const PLAIN = /^[A-Za-z0-9_./:\\=@+-]+$/;

/** One argument for a cmd.exe command line. Throws on a character cmd would interpret. */
export function cmdQuote(arg: string): string {
  if (!isCmdSafeArg(arg)) throw new Error("Refusing to pass an argument with cmd.exe metacharacters (| & ^ < > % ! \" or a line break) to a .cmd shim");
  if (arg !== "" && PLAIN.test(arg)) return arg;
  // A backslash right before the closing quote would escape it (MSVCRT rules): doubled.
  return '"' + arg.replace(/(\\+)$/, "$1$1") + '"';
}

/** The whole command line (program + arguments) for `cmd /c`. */
export function cmdJoin(file: string, args: readonly string[]): string {
  return [file, ...args].map(cmdQuote).join(" ");
}

/** Control characters that no program should receive in an argument (for programs started without cmd.exe in between). */
export const hasControlChar = (a: string): boolean => /[\r\n\0]/.test(a);

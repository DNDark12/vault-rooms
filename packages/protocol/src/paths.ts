import { AppError } from "./errors.js";

const DRIVE_LETTER = /^[a-zA-Z]:[\\/]/;
// Extensions that safely round-trip as UTF-8; all others use base64.
const ELIGIBLE_EXTENSIONS = new Set([".md", ".txt", ".canvas", ".json", ".csv", ".excalidraw"]);

// Bound paths before they reach filesystem APIs.
const MAX_PATH_LENGTH = 1024;
const MAX_SEGMENT_LENGTH = 255;
const NON_PORTABLE_SEGMENT = /[<>:"|?*]|[. ]$/;
const WINDOWS_RESERVED_SEGMENT = /^(con|prn|aux|nul|(?:com|lpt)[1-9¹²³])(?:\.|$)/i;

export function normalizeRelativePath(input: string): string {
  if (!input || input.includes("\0") || input.startsWith("/") || input.startsWith("\\") || DRIVE_LETTER.test(input)) {
    throw new AppError("INVALID_PATH", "Choose a file or folder inside the shared room.", 422);
  }
  if (input.length > MAX_PATH_LENGTH) {
    throw new AppError("INVALID_PATH", "That path is too long to sync.", 422);
  }
  const normalized = input.replaceAll("\\", "/").replace(/\/+/g, "/");
  const segments = normalized.split("/");
  if (segments.some((segment) => !segment || segment === "." || segment === ".." || segment.startsWith("."))) {
    throw new AppError("INVALID_PATH", "That path contains a hidden or unsupported folder.", 422);
  }
  if (segments.some((segment) => segment.length > MAX_SEGMENT_LENGTH)) {
    throw new AppError("INVALID_PATH", "One folder or file name in this path is too long.", 422);
  }
  return segments.join("/");
}

/** Comparison identity only; keep the original spelling for display and filesystem writes. */
export function portablePathKey(input: string): string {
  return input.normalize("NFC").toLowerCase();
}

/** Validate new names without making existing non-portable names unreadable. */
export function assertPortablePath(input: string): void {
  const normalized = normalizeRelativePath(input);
  if (normalized.split("/").some((segment) => {
    for (let index = 0; index < segment.length; index++) {
      if (segment.charCodeAt(index) < 0x20) return true;
    }
    return NON_PORTABLE_SEGMENT.test(segment) || WINDOWS_RESERVED_SEGMENT.test(segment);
  })) {
    throw new AppError("INVALID_PATH", "Choose a file or folder name that works on Windows and macOS.", 422);
  }
}

export function contentTypeForPath(path: string): "markdown" | "text" | "binary" {
  if (path.toLowerCase().endsWith(".md")) {
    return "markdown";
  }
  return isEligibleBinaryPath(path) ? "binary" : "text";
}

export function isEligibleTextPath(path: string): boolean {
  const lastDot = path.lastIndexOf(".");
  return lastDot >= 0 && ELIGIBLE_EXTENSIONS.has(path.slice(lastDot).toLowerCase());
}

/** Routes unknown extensions through the binary lane. */
export function isEligibleBinaryPath(path: string): boolean {
  return !path.toLowerCase().endsWith(".md") && !isEligibleTextPath(path);
}

/** Every normalized vault file is eligible for sync. */
export function isEligiblePath(_path: string): boolean {
  return true;
}

// Frozen compatibility set for clients predating default-to-binary sync.
const LEGACY_ELIGIBLE_EXTENSIONS = new Set([
  ".md",
  ".txt",
  ".canvas",
  ".json",
  ".csv",
  ".excalidraw",
  ".png",
  ".jpg",
  ".jpeg",
  ".gif",
  ".webp",
  ".bmp",
  ".svg",
  ".pdf"
]);

/** Paths safe to expose to clients without extended binary support. */
export function isLegacyEligiblePath(path: string): boolean {
  const lastDot = path.lastIndexOf(".");
  return lastDot >= 0 && LEGACY_ELIGIBLE_EXTENSIONS.has(path.slice(lastDot).toLowerCase());
}

/** Only prose Markdown uses CRDT; structured Excalidraw Markdown stays on CAS. */
export function isCrdtEligiblePath(path: string): boolean {
  const lower = path.toLowerCase();
  return lower.endsWith(".md") && !lower.endsWith(".excalidraw.md");
}

const strictUtf8 = new TextDecoder("utf-8", { fatal: true });

/** True for bytes that decode as UTF-8 without a single replacement. The text lane is UTF-8 only:
 *  decoding anything else would replace its bytes with U+FFFD on every device that receives it. */
export function isValidUtf8(bytes: Uint8Array): boolean {
  try {
    strictUtf8.decode(bytes);
    return true;
  } catch {
    return false;
  }
}

const OUTSIDE_BASE64_ALPHABET = /[^A-Za-z0-9+/]/;

/** True for standard base64 in shape: a length that is a multiple of four, only the standard alphabet
 *  (no URL-safe characters or whitespace) and at most two `=` as padding at the end. Used to validate a
 *  binary-lane file_change/PUT payload before it's hashed and stored, because decoders skip or cut off
 *  at what they do not understand, and different decoders may not agree on the resulting bytes. The
 *  unused bits of the last character are not checked: noncanonical text such as `QR==` is accepted,
 *  and its recorded hash is that of the text as sent. Empty string is valid (an empty file).
 *
 *  A search for the first other character, not a pattern over the whole string: a repeated group runs
 *  out of stack on a few megabytes. */
export function isValidBase64(content: string): boolean {
  if (content.length % 4 !== 0) return false;
  const padding = content.search(OUTSIDE_BASE64_ALPHABET);
  if (padding === -1) return true;
  const tail = content.slice(padding, padding + 3);
  return tail === "=" || tail === "==";
}

/**
 * File types a room can refuse to share (`blockExecutables`): programs, installers, scripts, shortcuts, disk images
 * that mount on double-click, web pages and Office documents that can carry macros. Opening one of these runs code
 * or can be made to, so a writer of the room could otherwise plant it on every member's computer. Matched on the
 * last extension of the file name, case-insensitively; a folder named like a macOS app bundle (`Name.app/...`)
 * counts too. Notes, canvases, images, PDFs, audio, video and macro-free Office files are never matched.
 */
export const EXECUTABLE_FILE_EXTENSIONS: readonly string[] = [
  // Windows programs, installers, scripts and shortcuts
  "exe", "com", "scr", "pif", "msi", "msp", "mst", "msix", "msixbundle", "appx", "appxbundle", "appref-ms",
  "application", "cpl", "dll", "sys", "drv", "ocx", "gadget", "msc", "bat", "cmd", "ps1", "psm1", "psd1", "ps1xml",
  "psc1", "vb", "vbs", "vbe", "js", "jse", "ws", "wsf", "wsc", "wsh", "sct", "hta", "chm", "reg", "inf", "lnk",
  "url", "scf", "settingcontent-ms", "library-ms", "jar", "jnlp",
  // Disk images that mount with a double-click
  "iso", "img", "vhd", "vhdx", "dmg",
  // macOS
  "app", "command", "tool", "pkg", "mpkg", "terminal", "workflow", "scpt", "scptd", "applescript", "action",
  // Linux and other Unix shells and packages
  "sh", "bash", "zsh", "csh", "ksh", "fish", "run", "appimage", "deb", "rpm", "desktop",
  // Interpreted scripts commonly associated with a double-click
  "py", "pyw", "pyz", "pl", "rb", "php",
  // Web pages
  "html", "htm", "xhtml", "xht", "shtml", "mht", "mhtml", "svgz",
  // Office documents that can carry macros
  "docm", "dotm", "xlsm", "xltm", "xlam", "xlsb", "pptm", "potm", "ppam", "ppsm", "sldm",
  "doc", "dot", "xls", "xlt", "xla", "ppt", "pot", "pps"
];

const EXECUTABLE_EXTENSION_SET = new Set(EXECUTABLE_FILE_EXTENSIONS);

/** Upper bounds for a room's own list, so a room row and every room summary stay small. */
export const MAX_BLOCKED_FILE_EXTENSIONS = 300;
export const MAX_BLOCKED_FILE_EXTENSION_LENGTH = 32;
const BLOCKED_FILE_EXTENSION_PATTERN = /^[a-z0-9][a-z0-9_+-]*$/;

/**
 * Normalizes a room's blocked-type list: lowercase, no leading dot, no duplicates, sorted. Returns null when
 * the input is not a list of plain extensions (letters, digits, `_`, `+`, `-`) within the limits above.
 */
export function normalizeBlockedFileExtensions(value: unknown): string[] | null {
  if (!Array.isArray(value) || value.length > MAX_BLOCKED_FILE_EXTENSIONS) return null;
  const extensions = new Set<string>();
  for (const item of value) {
    if (typeof item !== "string") return null;
    const extension = item.trim().replace(/^\./, "").toLowerCase();
    if (extension.length > MAX_BLOCKED_FILE_EXTENSION_LENGTH || !BLOCKED_FILE_EXTENSION_PATTERN.test(extension)) return null;
    extensions.add(extension);
  }
  return [...extensions].sort();
}

/**
 * True when `path` has an extension in `extensions` (the room's list, EXECUTABLE_FILE_EXTENSIONS by default).
 * While `app` is listed, a folder named like a macOS app bundle (`Name.app/...`) counts for everything inside it.
 */
export function isBlockedFileType(path: string, extensions: ReadonlySet<string>): boolean {
  const segments = path.replaceAll("\\", "/").split("/");
  return segments.some((segment, index) => {
    const dot = segment.lastIndexOf(".");
    if (dot <= 0) return false;
    const extension = segment.slice(dot + 1).toLowerCase();
    return index === segments.length - 1 ? extensions.has(extension) : extension === "app" && extensions.has("app");
  });
}

export function isExecutableFileType(path: string): boolean {
  return isBlockedFileType(path, EXECUTABLE_EXTENSION_SET);
}
/** Matches a room ACL's portable path pattern on the relay and on the client. */
export function pathMatches(pattern: string, relativePath: string): boolean {
  pattern = portablePathKey(pattern);
  relativePath = portablePathKey(relativePath);
  if (pattern === "**/*" || pattern === "**" || pattern === "") return true;
  if (pattern.endsWith("/**/*")) return relativePath.startsWith(pattern.slice(0, -"**/*".length));
  if (pattern.includes("*")) {
    const escaped = pattern
      .split("**")
      .map((part) => part.replace(/[.+?^${}()|[\]\\]/g, "\\$&").replaceAll("*", "[^/]*"))
      .join(".*");
    return new RegExp(`^${escaped}$`).test(relativePath);
  }
  return pattern === relativePath;
}

import { describe, expect, it } from "vitest";
import { AppError } from "./errors.js";
import {
  assertPortablePath,
  contentTypeForPath,
  isCrdtEligiblePath,
  isEligiblePath,
  isLegacyEligiblePath,
  isValidBase64,
  isValidUtf8,
  normalizeRelativePath,
  portablePathKey
} from "./paths.js";

describe("isValidUtf8", () => {
  it("accepts UTF-8 text and rejects bytes in any other encoding", () => {
    expect(isValidUtf8(new TextEncoder().encode("plain, café, 漢字, 🎉"))).toBe(true);
    expect(isValidUtf8(new Uint8Array([0xef, 0xbb, 0xbf, 0x61]))).toBe(true); // BOM + "a"
    expect(isValidUtf8(new Uint8Array([]))).toBe(true);
    // "café" as Windows-1252: a lone 0xE9 is not UTF-8.
    expect(isValidUtf8(new Uint8Array([0x63, 0x61, 0x66, 0xe9]))).toBe(false);
  });
});

describe("path error prose", () => {
  it("does not expose path-parser vocabulary", () => {
    expect(() => normalizeRelativePath("../Secret.md")).toThrowError(
      "That path contains a hidden or unsupported folder."
    );
    expect(() => normalizeRelativePath(".hidden/Note.md")).toThrowError(
      "That path contains a hidden or unsupported folder."
    );
    expect(() => normalizeRelativePath("")).toThrowError("Choose a file or folder inside the shared room.");
    expect(() => normalizeRelativePath(`${"a".repeat(300)}/Note.md`)).toThrowError(
      "One folder or file name in this path is too long."
    );
  });

  it("keeps the INVALID_PATH code and 422 status intact", () => {
    // Prose changed; behaviour did not. Clients branch on the code, never the sentence.
    for (const input of ["../Secret.md", "", `${"a".repeat(300)}/Note.md`]) {
      try {
        normalizeRelativePath(input);
        expect.unreachable(`expected ${JSON.stringify(input)} to be rejected`);
      } catch (error) {
        expect(error).toBeInstanceOf(AppError);
        expect((error as AppError).code).toBe("INVALID_PATH");
        expect((error as AppError).statusCode).toBe(422);
      }
    }
  });

  it("still accepts an ordinary relative path", () => {
    expect(normalizeRelativePath("Notes/Board.md")).toBe("Notes/Board.md");
    expect(normalizeRelativePath("Notes\\Board.md")).toBe("Notes/Board.md");
  });
});

describe("portable path identity", () => {
  it("uses one key for case and canonically equivalent Unicode spellings", () => {
    expect(portablePathKey).toBeTypeOf("function");
    expect(portablePathKey("Secret/Cafe\u0301.md")).toBe("secret/café.md");
    expect(portablePathKey("SECRET/CAFÉ.MD")).toBe("secret/café.md");
    expect(portablePathKey("GHI CHÚ/NỘI DUNG.md")).toBe(portablePathKey("Ghi chú/Nội dung.md"));
  });

  it("preserves original case and Unicode spelling in normalized paths", () => {
    const path = "Ghi Chú\\Cafe\u0301.MD";
    expect(normalizeRelativePath(path)).toBe("Ghi Chú/Cafe\u0301.MD");
  });
});

describe("portable path validation", () => {
  const reservedNames = [
    "CON", "PRN", "AUX", "NUL",
    ...Array.from({ length: 9 }, (_, index) => `COM${index + 1}`),
    ...Array.from({ length: 9 }, (_, index) => `LPT${index + 1}`),
    "COM¹", "COM²", "COM³", "LPT¹", "LPT²", "LPT³"
  ];

  it.each(reservedNames)("rejects reserved device name %s, including extensions and folders", (name) => {
    expect(assertPortablePath).toBeTypeOf("function");
    for (const path of [name, `${name.toLowerCase()}.md`, `Notes/${name}.backup.md`, `${name}/Note.md`]) {
      expect(() => assertPortablePath(path)).toThrowError(AppError);
      expect(() => assertPortablePath(path)).toThrowError(expect.objectContaining({ code: "INVALID_PATH", statusCode: 422 }));
    }
  });

  it.each(["<", ">", ":", '"', "|", "?", "*"])("rejects Windows-invalid character %s in every segment", (character) => {
    expect(assertPortablePath).toBeTypeOf("function");
    for (const path of [`Notes/No${character}te.md`, `No${character}tes/Note.md`]) {
      expect(() => assertPortablePath(path)).toThrowError(expect.objectContaining({ code: "INVALID_PATH", statusCode: 422 }));
    }
  });

  it("rejects control characters from U+0001 through U+001F", () => {
    expect(assertPortablePath).toBeTypeOf("function");
    for (let codePoint = 1; codePoint <= 0x1f; codePoint++) {
      const character = String.fromCharCode(codePoint);
      for (const path of [`Notes/No${character}te.md`, `No${character}tes/Note.md`]) {
        expect(() => assertPortablePath(path)).toThrowError(expect.objectContaining({ code: "INVALID_PATH", statusCode: 422 }));
      }
    }
  });

  it.each(["Notes/Note.md.", "Notes/Note.md ", "Notes./Note.md", "Notes /Note.md"])("rejects a trailing dot or ASCII space in %s", (path) => {
    expect(assertPortablePath).toBeTypeOf("function");
    expect(() => assertPortablePath(path)).toThrowError(expect.objectContaining({ code: "INVALID_PATH", statusCode: 422 }));
  });

  it("retains structural validation", () => {
    expect(assertPortablePath).toBeTypeOf("function");
    for (const path of ["", "/Note.md", "\\Note.md", "C:\\Note.md", "../Note.md", ".hidden/Note.md", "Notes/\0.md", "Notes/", "a".repeat(256), "a/".repeat(512) + "Note.md"]) {
      expect(() => assertPortablePath(path)).toThrowError(expect.objectContaining({ code: "INVALID_PATH", statusCode: 422 }));
    }
  });

  it("accepts Vietnamese, Unicode, ordinary punctuation and non-reserved lookalikes", () => {
    expect(assertPortablePath).toBeTypeOf("function");
    for (const path of ["Ghi chú/Nội dung.md", "Ghi chú/Cafe\u0301.md", "漢字/🎉.md", "Notes/Plan (1) - draft.md", "COM0.md", "COM10.md", "LPT10.md", "CONSOLE.md", "NUL-file.md", "Notes/Note.md\u00a0", "Ghi Chú\\Nội dung.md"]) {
      expect(() => assertPortablePath(path)).not.toThrow();
    }
  });

  it("keeps legacy Windows-invalid names accessible through structural normalization", () => {
    for (const path of ["CON.md", "Notes/AUX/Note.md", "Notes/Question?.md", "Notes/Note.md."]) {
      expect(normalizeRelativePath(path)).toBe(path);
    }
  });
});

describe("file-sync and CRDT lane boundaries", () => {
  it("syncs every regular extension while keeping CRDT on genuine Markdown notes only", () => {
    expect(isEligiblePath("Notes/Board.md")).toBe(true);
    expect(isEligiblePath("attachments/report.docx")).toBe(true);
    expect(isEligiblePath("attachments/video.mp4")).toBe(true);
    expect(isEligiblePath("LICENSE")).toBe(true);

    expect(isCrdtEligiblePath("Notes/Board.md")).toBe(true);
    expect(isCrdtEligiblePath("Notes/Board.MD")).toBe(true);
    expect(isCrdtEligiblePath("Drawings/scene.excalidraw.md")).toBe(false);
    expect(isCrdtEligiblePath("data.csv")).toBe(false);
    expect(isCrdtEligiblePath("attachments/report.docx")).toBe(false);
  });

  it("uses UTF-8 only for known text formats and defaults unknown formats to binary", () => {
    expect(contentTypeForPath("Notes/Board.md")).toBe("markdown");
    expect(contentTypeForPath("table.csv")).toBe("text");
    expect(contentTypeForPath("drawing.excalidraw")).toBe("text");
    expect(contentTypeForPath("attachment.docx")).toBe("binary");
    expect(contentTypeForPath("LICENSE")).toBe("binary");
  });

  it("keeps widened-only paths hidden from legacy clients", () => {
    expect(isLegacyEligiblePath("cover.png")).toBe(true);
    expect(isLegacyEligiblePath("Board.md")).toBe(true);
    expect(isLegacyEligiblePath("attachment.docx")).toBe(false);
    expect(isLegacyEligiblePath("LICENSE")).toBe(false);
  });

  it("accepts canonical base64 and rejects malformed binary payloads", () => {
    expect(isValidBase64("")).toBe(true);
    expect(isValidBase64("AQID")).toBe(true);
    expect(isValidBase64("AQI=")).toBe(true);
    expect(isValidBase64("not base64!")).toBe(false);
    expect(isValidBase64("A===")).toBe(false);
  });
});

describe("isExecutableFileType", () => {
  it("matches programs, scripts, shortcuts, web pages and macro documents by their last extension", async () => {
    const { isExecutableFileType } = await import("./paths.js");
    for (const path of ["setup.exe", "Tools/RUN.BAT", "a/b/script.ps1", "deploy.sh", "Install.pkg", "shortcut.lnk", "page.HTML", "budget.xlsm", "old.doc", "image.iso", "notes.tar.sh", "Tool.app/Contents/MacOS/Tool", "templater/helper.js"]) {
      expect(isExecutableFileType(path), path).toBe(true);
    }
  });

  it("leaves notes, attachments and macro-free documents alone", async () => {
    const { isExecutableFileType } = await import("./paths.js");
    for (const path of ["Daily/2026-12-17.md", "board.canvas", "photo.png", "scan.pdf", "report.docx", "sheet.xlsx", "deck.pptx", "data.json", "song.mp3", "archive.zip", "README", "exe", "notes/app/plan.md", "My.app.notes.md"]) {
      expect(isExecutableFileType(path), path).toBe(false);
    }
  });
});

describe("room blocked-type lists", () => {
  it("normalizes a list and refuses anything that is not a plain extension", async () => {
    const { normalizeBlockedFileExtensions, MAX_BLOCKED_FILE_EXTENSIONS } = await import("./paths.js");
    expect(normalizeBlockedFileExtensions([".SH", "exe", " exe ", "c++", "settingcontent-ms"])).toEqual(["c++", "exe", "settingcontent-ms", "sh"]);
    expect(normalizeBlockedFileExtensions([])).toEqual([]);
    for (const bad of [["a/b"], ["tar.gz"], [""], ["."], [".."], ["-x"], [1], "exe", null, ["x".repeat(33)]]) {
      expect(normalizeBlockedFileExtensions(bad), JSON.stringify(bad)).toBeNull();
    }
    expect(normalizeBlockedFileExtensions(Array.from({ length: MAX_BLOCKED_FILE_EXTENSIONS + 1 }, (_, i) => `e${i}`))).toBeNull();
  });

  it("matches only the room's own list, and app bundles only while app is listed", async () => {
    const { isBlockedFileType } = await import("./paths.js");
    const list = new Set(["xyz", "sh"]);
    expect(isBlockedFileType("data/file.XYZ", list)).toBe(true);
    expect(isBlockedFileType("deploy.sh", list)).toBe(true);
    expect(isBlockedFileType("setup.exe", list)).toBe(false);
    expect(isBlockedFileType("Tool.app/Contents/run", list)).toBe(false);
    expect(isBlockedFileType("Tool.app/Contents/run", new Set(["app"]))).toBe(true);
  });
});

describe("isValidBase64", () => {
  // The pattern the function must agree with. It recurses once per group, so only short strings can be compared.
  const pattern = /^(?:[A-Za-z0-9+/]{4})*(?:[A-Za-z0-9+/]{2}==|[A-Za-z0-9+/]{3}=)?$/;
  const characters = ["A", "R", "z", "9", "+", "/", "=", "-", "_", " ", "\t", "\n", "\r", "\u2028", "é", "\0"];
  const differences = (inputs: Iterable<string>) => [...inputs].filter((input) => isValidBase64(input) !== pattern.test(input));

  it("accepts and rejects exactly what the pattern does for short strings", () => {
    const inputs = new Set<string>(["", "QQ==", "QR==", "QUJ=", "/wCAQR==", "QQ==\n", "\nQQ==", "QQ==QQ==", "===="]);
    for (let length = 0; length <= 12; length++) {
      const base = "QUJDREVGR0hJ".slice(0, length);
      inputs.add(base);
      // Padding in every combination of positions.
      for (let mask = 0; mask < 1 << length; mask++) {
        inputs.add([...base].map((character, index) => (mask & (1 << index) ? "=" : character)).join(""));
      }
      // Every kind of character at every position, alone and before each padding.
      for (let index = 0; index < length; index++) {
        for (const character of characters) {
          const changed = base.slice(0, index) + character + base.slice(index + 1);
          inputs.add(changed);
          inputs.add(changed.slice(0, -1) + "=");
          inputs.add(changed.slice(0, -2) + "==");
        }
      }
    }
    // Every string of up to six characters over a small alphabet.
    let previous = [""];
    for (let length = 1; length <= 6; length++) {
      previous = previous.flatMap((prefix) => ["A", "=", "-", "\n"].map((character) => prefix + character));
      for (const input of previous) inputs.add(input);
    }
    expect(differences(inputs)).toEqual([]);
    // Noncanonical trailing bits stay accepted.
    expect(isValidBase64("QR==")).toBe(true);
  });

  it.each([5 * 1024 * 1024, 20 * 1024 * 1024])("validates the base64 of %i bytes and finds one bad character anywhere", (byteLength) => {
    const valid = Buffer.alloc(byteLength, 0xfb).toString("base64");
    expect(isValidBase64(valid)).toBe(true);
    for (const index of [0, Math.floor(valid.length / 2), valid.length - 1]) {
      expect(isValidBase64(valid.slice(0, index) + "-" + valid.slice(index + 1)), `bad character at ${index}`).toBe(false);
    }
  });
});

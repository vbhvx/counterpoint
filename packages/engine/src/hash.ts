import { createHash } from "node:crypto";

/** SHA-256 (hex) over newline-terminated lines, streamed so large states don't build one big string. */
export function sha256Lines(lines: Iterable<string>): string {
  const h = createHash("sha256");
  let buf = "";
  for (const line of lines) {
    buf += line + "\n";
    if (buf.length > 1 << 16) {
      h.update(buf);
      buf = "";
    }
  }
  h.update(buf);
  return h.digest("hex");
}

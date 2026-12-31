import fs from "fs";
import path from "path";
import { describe, expect, it } from "vitest";

const SERVER_SRC = path.join(process.cwd(), "src");

function collectTsFiles(dir: string): string[] {
  const out: string[] = [];
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) {
      out.push(...collectTsFiles(full));
    } else if (entry.isFile() && entry.name.endsWith(".ts")) {
      out.push(full);
    }
  }
  return out;
}

describe("beeSky Notification Branding", () => {
  it("contains no user-visible 'Callink' branding in backend notification titles or bodies", () => {
    const files = collectTsFiles(SERVER_SRC);
    const violations: string[] = [];

    for (const file of files) {
      const content = fs.readFileSync(file, "utf8");
      const lines = content.split(/\r?\n/);
      for (let i = 0; i < lines.length; i += 1) {
        const line = lines[i];
        if (/\b(?:title|body)\s*:\s*["'`][^"'`]*callink/i.test(line)) {
          violations.push(`${path.relative(SERVER_SRC, file)}:${i + 1}: ${line.trim()}`);
        }
      }
    }

    expect(violations).toEqual([]);
  });

  it("uses 'beeSky' as the app brand title in comment, mention, repost, and follow push notifications", () => {
    const targets = [
      "modules/comments/comments.service.ts",
      "modules/follows/follows.service.ts",
      "modules/statuses/mentions.helper.ts",
      "modules/statuses/reposts.helper.ts",
    ];

    for (const rel of targets) {
      const content = fs.readFileSync(path.join(SERVER_SRC, rel), "utf8");
      expect(content).toContain('title: "beeSky"');
    }

    const socketEvents = fs.readFileSync(
      path.join(SERVER_SRC, "sockets/socket.events.ts"),
      "utf8"
    );
    expect(socketEvents).toContain("is calling you on beeSky");
  });
});

import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { readdirSync, readFileSync } from "node:fs";
import { test } from "node:test";

test("a cópia do Protocol é a que foi copiada: nem um arquivo a mais, a menos ou mudado", () => {
  const root = new URL("../examples/estudio-audiovisual/vendor/protocol-0.1.0/", import.meta.url);
  const files = readdirSync(root, { recursive: true, withFileTypes: true }).filter((entry) => entry.isFile()).map((entry) => `${entry.parentPath}/${entry.name}`.slice(root.pathname.length).replace(/^\//, ""));
  const sums = files.filter((file) => file !== "SOMAS").map((file) => `${createHash("sha256").update(readFileSync(new URL(file, root))).digest("hex")}  ${file}`);
  assert.deepEqual(sums.sort(), readFileSync(new URL("SOMAS", root), "utf8").trim().split("\n").sort());
});

// Shared contracts between the TypeScript frontend and the Rust core.
// The .pxp format, export targets and limits are declared twice; a silent
// rename on either side breaks project files or export profiles at runtime.
import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import * as types from "./types.ts";

const tsSource = readFileSync(new URL("./types.ts", import.meta.url), "utf8");
const rustSource = readFileSync(new URL("../../src-tauri/src/schema.rs", import.meta.url), "utf8");

function rustConst(name) {
  const match = rustSource.match(new RegExp(`pub const ${name}: [^=]+ = ([^;]+);`));
  assert.ok(match, `Missing Rust constant ${name}`);
  return evaluateRust(match[1].trim());
}

function evaluateRust(expression) {
  if (/^".*"$/.test(expression)) return expression.slice(1, -1);
  const tokens = expression.match(/0x[0-9a-fA-F_]+|\d[\d_]*|<<|>>|[()+\-*/]|u\d+|usize|i\d+/g);
  assert.ok(tokens, `Cannot parse Rust expression ${expression}`);
  const parts = tokens.filter(token => !/^(u\d+|usize|i\d+)$/.test(token))
    .map(token => token.startsWith("0x") ? String(parseInt(token.replaceAll("_", ""), 16)) : token.replaceAll("_", ""));
  let index = 0;
  const peek = () => parts[index];
  const primary = () => {
    if (peek() === "(") { index++; const value = shift(); assert.equal(parts[index++], ")"); return value; }
    const value = Number(parts[index++]);
    assert.ok(Number.isFinite(value), `Unexpected token in ${expression}`);
    return value;
  };
  const product = () => {
    let value = primary();
    while (peek() === "*" || peek() === "/") {
      const op = parts[index++];
      const next = primary();
      value = op === "*" ? value * next : value / next;
    }
    return value;
  };
  const sum = () => {
    let value = product();
    while (peek() === "+" || peek() === "-") {
      const op = parts[index++];
      const next = product();
      value = op === "+" ? value + next : value - next;
    }
    return value;
  };
  const shift = () => {
    let value = sum();
    while (peek() === "<<" || peek() === ">>") {
      const op = parts[index++];
      const next = sum();
      value = op === "<<" ? value * 2 ** next : Math.floor(value / 2 ** next);
    }
    return value;
  };
  const value = shift();
  assert.equal(index, parts.length, `Trailing tokens in ${expression}`);
  return value;
}

function kebab(name) {
  let out = "";
  for (let i = 0; i < name.length; i++) {
    const ch = name[i];
    if (i > 0 && ch !== ch.toLowerCase() && ch === ch.toUpperCase()) out += "-";
    out += ch.toLowerCase();
  }
  return out;
}

function camel(name) {
  return name[0].toLowerCase() + name.slice(1);
}

function snakeToCamel(name) {
  return name.replace(/_([a-z])/g, (_, letter) => letter.toUpperCase());
}

function rustEnum(name, rename) {
  const match = rustSource.match(new RegExp(`((?:#\\[[^\\]]*\\]\\s*)*)pub enum ${name} \\{([\\s\\S]*?)\\n\\}`));
  assert.ok(match, `Missing Rust enum ${name}`);
  const attributes = match[1];
  const renameAll = attributes.match(/rename_all = "([^"]+)"/)?.[1] ?? null;
  const values = [];
  let pending = "";
  for (const variant of match[2].split("\n")) {
    const line = variant.trim();
    if (!line || line.startsWith("//")) continue;
    if (line.startsWith("#[")) { pending += line; continue; }
    const variantName = line.replace(/,.*$/, "").trim();
    const explicit = (pending + line).match(/rename = "([^"]+)"/)?.[1];
    pending = "";
    values.push(explicit ?? (renameAll ? rename(variantName) : variantName));
  }
  return values.sort();
}

function rustRenameAll(name) {
  const match = rustSource.match(new RegExp(`pub enum ${name} \\{`));
  assert.ok(match);
  const before = rustSource.slice(0, match.index);
  const attr = before.slice(before.lastIndexOf("#[")).match(/rename_all = "([^"]+)"/);
  assert.ok(attr, `Missing rename_all for ${name}`);
  return attr[1];
}

function tsUnion(name) {
  const match = tsSource.match(new RegExp(`export type ${name} =([\\s\\S]*?);`));
  assert.ok(match, `Missing TypeScript type ${name}`);
  return [...match[1].matchAll(/"([^"]+)"/g)].map(item => item[1]).sort();
}

function rustStructFields(name) {
  const match = rustSource.match(new RegExp(`pub struct ${name} \\{([\\s\\S]*?)\\n\\}`));
  assert.ok(match, `Missing Rust struct ${name}`);
  const fields = [];
  for (const line of match[1].split("\n")) {
    const field = line.match(/^\s*pub ([a-z_0-9]+):/);
    if (field) fields.push(field[1]);
  }
  return fields;
}

function tsObjectFields(name) {
  const match = tsSource.match(new RegExp(`export type ${name} = \\{([\\s\\S]*?)\\n?\\};`));
  assert.ok(match, `Missing TypeScript type ${name}`);
  return [...match[1].matchAll(/([a-zA-Z][a-zA-Z0-9]*)\??:/g)].map(item => item[1]);
}

test("project identity and limits match src-tauri/src/schema.rs", () => {
  assert.equal(types.PROJECT_FORMAT, rustConst("PROJECT_FORMAT"));
  assert.equal(types.PROJECT_VERSION, rustConst("PROJECT_VERSION"));
  assert.equal(types.PROJECT_EXTENSION, rustConst("PROJECT_EXTENSION"));
  for (const name of [
    "MAX_SIDE", "MAX_TILEMAP_SIDE", "MAX_LAYERS", "MAX_FRAMES", "MAX_UNIQUE_CEL_PIXELS",
    "MAX_CUSTOM_BRUSHES", "TILE_INDEX_MASK", "TILE_FLIP_H", "TILE_FLIP_V", "TILE_ROT_90",
  ]) {
    assert.equal(types[name], rustConst(name), `${name} differs between types.ts and schema.rs`);
  }
});

test("serialized export enums stay in sync with the TypeScript unions", () => {
  const rules = { "kebab-case": kebab, camelCase: camel };
  for (const [name, tsName] of [["ExportTarget", "ExportTarget"], ["PackingLayout", "PackingLayout"], ["LayerSplit", "LayerSplit"]]) {
    const rule = rustRenameAll(name);
    assert.ok(rules[rule], `Unsupported serde rename_all=${rule} on ${name}`);
    assert.deepEqual(tsUnion(tsName), rustEnum(name, rules[rule]), `${name} differs between types.ts and schema.rs`);
  }
});

test("export profile option fields serialize to the camelCase TypeScript shape", () => {
  for (const name of ["PackingOptions", "EngineOptions", "ExportProfile"]) {
    assert.deepEqual(
      tsObjectFields(name).sort(),
      rustStructFields(name).map(snakeToCamel).sort(),
      `${name} fields differ between types.ts and schema.rs`,
    );
  }
});

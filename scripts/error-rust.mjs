// Lex source before macro expansion. Keep literal tokens in site identities, but
// never inspect their contents as code. Group pairs let us stop at the end of a
// test item even when there are production functions after it.
import { posix } from "node:path";

function tokenize(source, file) {
  const token = /\/\/[^\n]*|\/\*|(?:b|c)?r(#{0,255})"[\s\S]*?"\1|(?:b|c)?"(?:\\[\s\S]|[^"\\])*"|b?'(?:\\(?:x\w\w|u\{[\w_]+\}|.)|[^'\\\n])'|[\p{ID_Continue}]+|::|[^\s]/gu;
  const words = [], offsets = [], pair = [], stack = [];
  let match;
  while ((match = token.exec(source))) {
    const word = match[0];
    if (word.startsWith("//")) continue;
    if (word === "/*") {
      const comment = /\/\*|\*\//g;
      comment.lastIndex = token.lastIndex;
      let depth = 1;
      while (depth) {
        const part = comment.exec(source);
        if (!part) throw new Error(file + " has an unterminated comment");
        depth += part[0] === "/*" ? 1 : -1;
      }
      token.lastIndex = comment.lastIndex;
      continue;
    }
    const index = words.length;
    if ("([{".includes(word)) stack.push(index);
    if (")]}".includes(word)) {
      const start = stack.pop();
      if (start == null || "([{".indexOf(words[start]) !== ")]}".indexOf(word)) {
        throw new Error(file + " has unmatched Rust delimiters at offset " + match.index);
      }
      pair[start] = index;
      pair[index] = start;
    }
    words.push(word);
    offsets.push(match.index);
  }
  if (stack.length) throw new Error(file + " has unclosed Rust delimiters");
  return { words, offsets, pair };
}

function itemEnd(words, pair, start) {
  for (let i = start; i < words.length; i++) {
    if (words[i] === ";") return i;
    if (words[i] === "{") return pair[i];
    if (pair[i] > i) i = pair[i];
  }
  return start;
}

function site(words, pair, index) {
  let start = index;
  while (start > 0 && ![";", "{", "}", ","].includes(words[start - 1])) {
    start--;
    if (pair[start] < start) start = pair[start];
  }
  const args = index + (words[index + 1] === "!" ? 2 : 1);
  return words.slice(start, pair[args] + 1).join(" ");
}

function scanFile(file, source, testFiles, stats, report) {
  const { words, offsets, pair } = tokenize(source, file);
  let testEnd = testFiles.has(file) ? words.length : -1;
  const functions = [], blocks = [];
  for (let i = 0; i < words.length; i++) {
    const word = words[i];
    if (word === "{") blocks.push(pair[i]);
    if (word === "}") blocks.pop();
    if (word === "#" && i > testEnd) {
      const inner = words[i + 1] === "!";
      const attr = i + (inner ? 2 : 1);
      if (words[attr] !== "[") continue;
      const name = words.slice(attr + 1, pair[attr]).join("");
      if (name !== "cfg(test)" && name !== "test") continue;
      const after = pair[attr] + 1;
      testEnd = inner ? blocks.at(-1) ?? words.length : itemEnd(words, pair, after);
      // Follow standard external test modules. Never exempt an arbitrary tests.rs
      // or a #[path] alias that also provides production code (e.g. live_fx.rs).
      if (words[after] === "mod" && words[after + 2] === ";") {
        const dir = /\/(?:main|lib|mod)\.rs$/.test(file) ? posix.dirname(file) : file.slice(0, -3);
        const stem = dir + "/" + words[after + 1];
        testFiles.add(stem + ".rs");
        testFiles.add(stem + "/mod.rs");
      }
    }
    if (word === "fn" && words[i + 1] !== "(") {
      functions.push({ name: words[i + 1], end: itemEnd(words, pair, i) });
    }
    const method = (word === "unwrap" || word === "expect")
      && [".", "::"].includes(words[i - 1]) && words[i + 1] === "(";
    const macro = (word === "panic" || word === "unreachable")
      && words[i + 1] === "!" && ["(", "[", "{"].includes(words[i + 2]);
    if (!method && !macro) continue;
    if (i <= testEnd) {
      stats.tests[word]++;
      continue;
    }
    while (functions.length && functions.at(-1).end < i) functions.pop();
    stats.production[word]++;
    report(file, source, offsets[i], functions.at(-1)?.name ?? "<module>", word, site(words, pair, i));
  }
}

export function scanRust(sources, report) {
  const counters = () => ({ unwrap: 0, expect: 0, panic: 0, unreachable: 0 });
  const stats = { files: sources.size, production: counters(), tests: counters() };
  const testFiles = new Set();
  // Read parent modules before their out-of-line children.
  const order = [...sources.keys()].sort((a, b) => {
    const rank = path => path.split("/").length * 2 + Number(!/\/(?:main|lib|mod)\.rs$/.test(path));
    return rank(a) - rank(b);
  });
  for (const file of order) scanFile(file, sources.get(file), testFiles, stats, report);
  return stats;
}

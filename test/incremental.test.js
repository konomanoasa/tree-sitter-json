import assert from "node:assert/strict";
import { test } from "node:test";
import language from "@konomanoasa/tree-sitter-json";
import Parser from "tree-sitter";
import {
  applyEdits,
  assertIncrementalEqualsFresh,
  parse,
} from "./support/parser.js";

function assertEditHistory({ source, edits }) {
  for (let count = 1; count <= edits.length; count++) {
    const history = edits.slice(0, count);
    assertIncrementalEqualsFresh(source, history, applyEdits(source, history));
  }
}

for (const [prefix, suffix] of [
  ['"a', 'b"'],
  ['"\\', 'b"'],
  ["1.", "2"],
  ["12", "3"],
  ["{", '"a":1}'],
]) {
  test(`splitting a character merges the preceding decoding issue after ${JSON.stringify(prefix)}`, () => {
    const start = Buffer.byteLength(prefix);
    const source = Buffer.concat([
      Buffer.from(prefix),
      Buffer.from([255]),
      Buffer.from(`é${suffix}`),
    ]);
    const edits = [{ byte: start + 2, deleteBytes: 1, insert: "" }];
    const result = assertIncrementalEqualsFresh(
      source,
      edits,
      applyEdits(source, edits),
    );
    assert.deepEqual(
      result.issues
        .filter(([, , reason]) => reason === "invalid_encoding")
        .map(([, , , start, end]) => [start, end]),
      [[start, start + 2]],
    );
  });
}

for (const source of [
  '{"a":[true,false,null,-12.34e+5,"\\uD834\\uDD1E"]}',
  '{"a":[1},"b":2}',
  '[{"a":1],2]',
  "{true:1,[]:2,{}:3,foo:4}",
  '{"a":1 :2}',
  '{"a":\n"b":1}',
  '{"a" "b":1}',
  '{"a":"é\\":😀":1}',
  "[1,}\u0001]",
  "{1 ]:2}",
  '{"a" ]:1}',
  '{"a" ] "b":1}',
  '{"a"\u0001 ]:1}',
  '[01,+2,.3,1.,1e+,truefalse,"\\q","\\u12"]',
  '\uFEFF{\r\n"名":"é😀",\r\n"b":0\r\n}',
]) {
  test(`deleting and restoring every code point: ${JSON.stringify(source)}`, () => {
    let byte = 0;
    for (const character of source) {
      const length = Buffer.byteLength(character);
      assertEditHistory({
        source,
        edits: [
          { byte, deleteBytes: length, insert: "" },
          { byte, deleteBytes: 0, insert: character },
        ],
      });
      byte += length;
    }
  });
}

for (const source of ['{"a":[-0.5E-2,true,"\\u1234"]}', '"\\u12', '[{"a":1']) {
  test(`typing and erasing all prefixes: ${JSON.stringify(source)}`, () => {
    const edits = [];
    let byte = 0;
    for (const character of source) {
      edits.push({ byte, deleteBytes: 0, insert: character });
      byte += Buffer.byteLength(character);
    }
    for (const character of [...source].reverse()) {
      byte -= Buffer.byteLength(character);
      edits.push({
        byte,
        deleteBytes: Buffer.byteLength(character),
        insert: "",
      });
    }
    assertEditHistory({ source: "", edits });
  });
}

const historySeed = 8259;
test(`fixed-seed generated histories preserve the public CST (seed ${historySeed})`, () => {
  const historiesPerInput = 2;
  const editsPerHistory = 4;
  const xorshiftLeftBits = 13;
  const xorshiftRightBits = 17;
  const xorshiftFinalLeftBits = 5;
  let state = historySeed;
  const random = (limit) => {
    state ^= state << xorshiftLeftBits;
    state ^= state >>> xorshiftRightBits;
    state ^= state << xorshiftFinalLeftBits;
    return (state >>> 0) % limit;
  };
  const inputs = [
    "null",
    "-12.34e+56",
    "[null,false,true,0,[],{}]",
    '{"名":"é\\n","a":[1,2]}',
  ];
  const fragments = [
    '"',
    "\\",
    "u",
    "0",
    "-",
    "e",
    ":",
    ",",
    "[",
    "]",
    "{",
    "}",
    " ",
    "\r\n",
    "é",
    "true",
    "/",
    "*",
    "//",
    "/*",
    "*/",
  ];
  const historyCount = inputs.length * historiesPerInput;
  for (let run = 0; run < historyCount; run++) {
    const source = inputs[run % inputs.length];
    assert.deepEqual(parse(source).issues, []);
    let edited = source;
    const edits = [];
    for (let step = 0; step < editsPerHistory; step++) {
      const characters = [...edited];
      const index = random(characters.length + 1);
      const byte = Buffer.byteLength(characters.slice(0, index).join(""));
      const deleteBytes =
        random(2) && index < characters.length
          ? Buffer.byteLength(characters[index])
          : 0;
      const insert = fragments[random(fragments.length)];
      const edit = { byte, deleteBytes, insert };
      edits.push(edit);
      edited = applyEdits(edited, [edit]).toString();
    }
    assertEditHistory({ source, edits });
  }
});

test("adding and removing the array closing preserves incremental structure", () => {
  const edits = [{ byte: 1, deleteBytes: 0, insert: "]" }];
  assertIncrementalEqualsFresh("[", edits, "[]");
  edits.push({ byte: 1, deleteBytes: 1, insert: "" });
  assertIncrementalEqualsFresh("[", edits, "[");
});

function snapshot(node) {
  const { type, isNamed, startIndex, endIndex, children } = node;
  return [
    { type, isNamed, startIndex, endIndex },
    ...children.map((child, index) => [
      node.fieldNameForChild(index),
      snapshot(child),
    ]),
  ];
}

for (const [open, item, close] of [
  ["", "1 ", ""],
  ["[", "1,", "]"],
  ["[", "1 ", "]"],
  ["[", ",", "]"],
  ["{", '"a":1,', "}"],
  ["{", "[],", "}"],
  ["{", "[] ", "}"],
  ['"', "\\q\u0001", '"'],
]) {
  test(`parses resumed after an interruption and their reuse preserve the public CST: repeated ${JSON.stringify(item)} in ${JSON.stringify(open + close)}`, () => {
    const maxItems = 20;
    const parser = new Parser();
    parser.setLanguage(language);
    let interruptions = 0;
    for (let count = 1; count <= maxItems; count++) {
      const source = open + item.repeat(count) + close;
      const edited = ` ${source}`;
      const expected = snapshot(parser.parse(source).rootNode);
      const expectedAfterEdit = snapshot(parser.parse(edited).rootNode);
      for (let stop = 1; ; stop++) {
        let calls = 0;
        const progressCallback = () => ++calls === stop;
        if (parser.parse(source, null, { progressCallback })) break;
        interruptions += 1;
        const message = JSON.stringify({ source, stop });
        const resumed = parser.parse(source);
        assert.deepEqual(snapshot(resumed.rootNode), expected, message);
        resumed.edit({
          startIndex: 0,
          oldEndIndex: 0,
          newEndIndex: 1,
          startPosition: { row: 0, column: 0 },
          oldEndPosition: { row: 0, column: 0 },
          newEndPosition: { row: 0, column: 1 },
        });
        const reused = parser.parse(edited, resumed);
        assert.deepEqual(snapshot(reused.rootNode), expectedAfterEdit, message);
      }
    }
    assert.ok(interruptions > 0, "no parse was interrupted");
  });
}

for (const { name, open, item, close } of [
  { name: "array elements", open: "[", item: "1, ", close: "2]" },
  { name: "elements without commas", open: "[", item: "1 ", close: "]" },
  { name: "members", open: "{", item: '"a": 1, ', close: '"b": 2}' },
  { name: "unexpected object values", open: "{", item: "1 ", close: "}" },
  { name: "invalid member names", open: "{", item: "1 : 1, ", close: "2: 2}" },
  { name: "control characters", open: '"', item: "1\u0001", close: '"' },
  { name: "unexpected root values", open: "", item: "1 ", close: "" },
]) {
  test(`editing the middle of repeated ${name} reuses the distant nodes on both sides`, () => {
    const itemCount = 40;
    const adjacentItems = 3;
    const source = open + item.repeat(itemCount) + close;
    const middle = open.length + (itemCount / 2) * item.length;
    const distance = adjacentItems * item.length;
    const distantIds = ({ rootNode }, insertedLength) => {
      const owner = open ? rootNode.firstChild?.firstChild : rootNode;
      const inner = owner?.children.slice(2, -1) ?? [];
      return inner
        .filter(
          ({ startIndex, endIndex }) =>
            endIndex <= middle - distance ||
            startIndex >= middle + insertedLength + distance,
        )
        .map(({ id }) => id);
    };
    const parser = new Parser();
    parser.setLanguage(language);
    const tree = parser.parse(source);
    const expected = distantIds(tree, 0);
    assert.ok(expected.length > itemCount / 2);
    const inserted = "2";
    const position = { row: 0, column: middle };
    tree.edit({
      startIndex: middle,
      oldEndIndex: middle,
      newEndIndex: middle + inserted.length,
      startPosition: position,
      oldEndPosition: position,
      newEndPosition: { row: 0, column: middle + inserted.length },
    });
    const edited = source.slice(0, middle) + inserted + source.slice(middle);
    const reused = parser.parse(edited, tree);
    assert.deepEqual(distantIds(reused, inserted.length), expected);
  });
}

const collectionSize = 10_000;
const tokenLength = 100_000;
const nestingDepth = 128;
const unfinishedNestingDepth = 32;
const objectPrefix = '{"a":';
const mixedPrefix = '{"a":[';
const largeInputCases = [
  {
    name: `array with ${collectionSize} elements`,
    source: `[${Array(collectionSize).fill("123").join(",")}]`,
    byte: 1,
  },
  {
    name: `object with ${collectionSize} members`,
    source: `{${Array(collectionSize).fill('"a":123').join(",")}}`,
    byte: 5,
  },
  {
    name: `string of ${tokenLength} characters`,
    source: `"${"a".repeat(tokenLength)}"`,
    byte: tokenLength / 2,
  },
  {
    name: `number of ${tokenLength} digits`,
    source: "1".repeat(tokenLength),
    byte: tokenLength / 2,
  },
  {
    name: `invalid number of ${tokenLength} digits`,
    source: `0x${"1".repeat(tokenLength)}`,
    byte: tokenLength / 2,
  },
  {
    name: `${tokenLength} repeated commas`,
    source: `[0${",".repeat(tokenLength)}]`,
    byte: 1,
  },
  {
    name: `arrays nested ${nestingDepth} levels`,
    source: `${"[".repeat(nestingDepth)}0${"]".repeat(nestingDepth)}`,
    byte: nestingDepth,
  },
  {
    name: `objects nested ${nestingDepth} levels`,
    source: `${objectPrefix.repeat(nestingDepth)}0${"}".repeat(nestingDepth)}`,
    byte: nestingDepth * objectPrefix.length,
  },
  {
    name: `unfinished containers nested ${unfinishedNestingDepth} levels`,
    source: `${mixedPrefix.repeat(unfinishedNestingDepth)}0`,
    byte: unfinishedNestingDepth * mixedPrefix.length,
  },
];

const cases = [...largeInputCases];
for (const { name, source, byte } of cases) {
  test(`editing ${name} preserves the public CST and ranges`, () => {
    assert.equal(parse(source).hasError, false);
    const edits = [{ byte, deleteBytes: 1, insert: "2" }];
    const fresh = parse(applyEdits(source, edits));
    const incremental = parse(source, edits);
    assert.equal(fresh.hasError, false);
    assert.equal(incremental.hasError, false);
    assert.deepEqual(incremental.nodes, fresh.nodes);
  });
}

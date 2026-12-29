import assert from "node:assert/strict";
import { test } from "node:test";
import { snapshot } from "./support/cst.js";
import {
  applyEdits,
  assertIncrementalEqualsFresh,
  parse,
  parseUtf16,
} from "./support/parser.js";

function utf16Issues(root) {
  return root
    .descendantsOfType("syntax_issue")
    .map((issue) => [
      issue.parent.type,
      issue.firstChild.type,
      issue.firstChild.firstChild.type,
      issue.startIndex,
      issue.endIndex,
    ]);
}

for (const [name, prefix, suffix, owner] of [
  ["string content", '"a', 'b"', "string"],
  ["member name", '{"a', 'b":1}', "string"],
  ["escaped character", '"a\\', 'b"', "char"],
  ["Unicode escape prefix", '"a\\u12', 'b"', "char"],
  ["integer", "12", "3", "int"],
  ["fraction", "1.", "2", "frac"],
  ["exponent", "1e+", "2", "exp"],
  ["number prefix", "-", "2", "number"],
  ["array layout", "[ ", "1]", "array"],
  ["object layout", "{ ", '"a":1}', "object"],
  ["member separator", '{"a" ', ":1}", "member"],
  ["member value", '{"a": ', "1}", "member"],
  ["root layout", " ", "null", "json_text"],
]) {
  test(`a decoding failure run in ${name} retains its owner and minimal range`, () => {
    const invalidBytes = Buffer.from([255, 254, 128]);
    const start = Buffer.byteLength(prefix);
    const source = Buffer.concat([
      Buffer.from(prefix),
      invalidBytes,
      Buffer.from(suffix),
    ]);
    const result = parse(source);
    assert.equal(result.hasError, false, result.cst);
    assert.deepEqual(
      result.issues,
      [
        [
          owner,
          "invalid_syntax",
          "invalid_encoding",
          start,
          start + invalidBytes.length,
        ],
      ],
      result.cst,
    );
  });

  test(`a lone surrogate run in ${name} is a UTF-16 decoding failure with its owner and minimal range`, () => {
    for (const text of ["\ud800", "\udfff", "\udc00\ud800", "\ud800\ud800"]) {
      const source = prefix + text + suffix;
      const root = parseUtf16(source);
      assert.equal(root.hasError, false, JSON.stringify(source));
      assert.deepEqual(
        utf16Issues(root),
        [
          [
            owner,
            "invalid_syntax",
            "invalid_encoding",
            prefix.length,
            prefix.length + text.length,
          ],
        ],
        JSON.stringify(source),
      );
    }
  });
}

test("decoding failures stay isolated across JSON syntax boundaries", () => {
  const invalidBytes = Buffer.from([255, 254, 128]);
  for (const source of [
    '{"a":[true,false,null,12.3e+4]}',
    String.raw`"x\u1234y"`,
    "[01,1.a2,tru]",
    ' {"a":1} ',
  ]) {
    const bytes = Buffer.from(source);
    for (let byte = 0; byte <= bytes.length; byte++) {
      const input = Buffer.concat([
        bytes.subarray(0, byte),
        invalidBytes,
        bytes.subarray(byte),
      ]);
      const result = parse(input);
      assert.deepEqual(
        result.issues
          .filter(([, , reason]) => reason === "invalid_encoding")
          .map(([, , , start, end]) => [start, end]),
        [[byte, byte + invalidBytes.length]],
        `${JSON.stringify({ source, byte })}\n${result.cst}`,
      );
    }
  }
});

test("a UTF-16 buffer boundary inside a character preserves the original leaf boundaries", () => {
  for (const [source, expected] of [
    ['"a😀b"', "a😀b"],
    ['"a\ud800😀b"', "😀b"],
    ['"\\😀"', "\\😀"],
    ['"\\u12😀"', "\\u12😀"],
    ["😀", "😀"],
    ["[tr😀]", "tr😀"],
    ["[x\ud800😀]", "x\ud800😀"],
    ["[1 😀]", "😀"],
    ["[1x😀]", "x😀"],
    ["[0x😀]", "x😀"],
    ["[1.x😀]", "x😀"],
    ["[1e😀]", "😀"],
    ['{"a":😀}', "😀"],
    ["{😀:1}", "😀"],
  ]) {
    const lowSurrogate = source.indexOf("😀") + 1;
    const expectedTree = snapshot(parseUtf16(source, {}));
    for (let bufferSize = 2; bufferSize <= source.length; bufferSize++) {
      const root = parseUtf16(source, { bufferSize });
      const message = JSON.stringify({ source, bufferSize });
      assert.deepEqual(snapshot(root), expectedTree, message);
      assert.equal(root.hasError, false, message);
      assert.equal(
        root.descendantForIndex(lowSurrogate).text,
        expected,
        message,
      );
    }
  }
});

test("a truncated UTF-8 sequence stays invalid at EOF independently of the missing quote", () => {
  const result = parse(Buffer.from([34, 97, 195]));
  assert.deepEqual(result.issues, [
    ["string", "invalid_syntax", "invalid_encoding", 2, 3],
    ["string", "incomplete_syntax", "missing_string_close", 3, 3],
  ]);
});

for (const { name, source, expected } of [
  {
    name: "invalid integer text survives a decoding failure and later digits",
    source: Buffer.from([45, 120, 255, 49]),
    expected: [
      ["number", "invalid_syntax", "invalid_number", 1, 2],
      ["number", "invalid_syntax", "invalid_encoding", 2, 3],
    ],
  },
  {
    name: "invalid integer text survives a decoding failure at EOF",
    source: Buffer.from([45, 120, 255]),
    expected: [
      ["number", "invalid_syntax", "invalid_number", 1, 2],
      ["number", "invalid_syntax", "invalid_encoding", 2, 3],
    ],
  },
  {
    name: "a decoding failure in the integer position is not also missing digits",
    source: Buffer.from([45, 255]),
    expected: [["number", "invalid_syntax", "invalid_encoding", 1, 2]],
  },
  {
    name: "a decoding failure in the integer position keeps the following fraction",
    source: Buffer.from([43, 255, 46, 53]),
    expected: [
      ["number", "invalid_syntax", "invalid_number", 0, 1],
      ["number", "invalid_syntax", "invalid_encoding", 1, 2],
    ],
  },
  {
    name: "ancestor array closing after an object comma and a decoding failure",
    source: Buffer.from([91, 123, 34, 97, 34, 58, 49, 44, 255, 93]),
    expected: [
      ["object", "invalid_syntax", "unexpected_separator", 7, 8],
      ["object", "invalid_syntax", "invalid_encoding", 8, 9],
      ["object", "invalid_syntax", "missing_object_close", 9, 9],
    ],
  },
]) {
  test(name, () => {
    const tree = parse(source);
    assert.equal(tree.hasError, false, tree.cst);
    assert.deepEqual(tree.issues, expected, tree.cst);
  });
}

for (const { source, expected } of [
  {
    source: Buffer.from('{"a":x\xff:1}', "latin1"),
    expected: [
      ["member", "invalid_syntax", "missing_value", 5, 5],
      ["object", "invalid_syntax", "missing_value_separator", 5, 5],
      ["member", "invalid_syntax", "invalid_member_name", 5, 7],
      ["invalid_member_name", "invalid_syntax", "invalid_encoding", 6, 7],
    ],
  },
  {
    source: Buffer.from('{"a":"b"\xff:1}', "latin1"),
    expected: [
      ["member", "invalid_syntax", "missing_value", 5, 5],
      ["object", "invalid_syntax", "missing_value_separator", 5, 5],
      ["member", "invalid_syntax", "invalid_encoding", 8, 9],
    ],
  },
]) {
  test(`member lookahead preserves decoding issues: ${source.toString("hex")}`, () => {
    const tree = parse(source);
    assert.equal(tree.hasError, false, tree.cst);
    assert.deepEqual(tree.issues, expected, tree.cst);
  });
}

for (const { source, nameRange, encoding } of [
  { source: "{x\xff:1}", nameRange: [1, 3], encoding: [[2, 3]] },
  { source: "{tru\xff:1}", nameRange: [1, 5], encoding: [[4, 5]] },
  { source: "{true\xff:1}", nameRange: [1, 6], encoding: [[5, 6]] },
  { source: "{tr\xffue:1}", nameRange: [1, 6], encoding: [[3, 4]] },
  { source: "{truex\xff:1}", nameRange: [1, 7], encoding: [[6, 7]] },
  { source: "{/x\xff:1}", nameRange: [1, 4], encoding: [[3, 4]] },
  { source: "{x\xff\xfey:1}", nameRange: [1, 5], encoding: [[2, 4]] },
  {
    source: "{x\xffy\xfez:1}",
    nameRange: [1, 6],
    encoding: [
      [2, 3],
      [4, 5],
    ],
  },
  { source: "[{x\xff:1}]", nameRange: [2, 4], encoding: [[3, 4]] },
  { source: "{x\xff \n:1}", nameRange: [1, 3], encoding: [[2, 3]] },
]) {
  test(`undecodable member name has no value issues: ${JSON.stringify(source)}`, () => {
    const result = parse(Buffer.from(source, "latin1"));
    assert.equal(result.hasError, false, result.cst);
    assert.deepEqual(result.issues, [
      ["member", "invalid_syntax", "invalid_member_name", ...nameRange],
      ...encoding.map(([start, end]) => [
        "invalid_member_name",
        "invalid_syntax",
        "invalid_encoding",
        start,
        end,
      ]),
    ]);
    const reason = result.nodes.findIndex(
      ({ kind }) => kind === "invalid_member_name",
    );
    assert.deepEqual(
      result.nodes
        .filter(({ parent }) => parent === reason)
        .map(({ kind }) => kind),
      encoding.map(() => "syntax_issue"),
    );
    const member = result.nodes.findIndex(({ kind }) => kind === "member");
    const value = result.nodes.find(
      ({ parent, field }) => parent === member && field === "value",
    );
    assert.ok(value);
    assert.equal(source.slice(value.start, value.end), "1");
  });
}
for (const { prefix, suffix, invalidPrefix } of [
  { prefix: "tr", suffix: "ue", invalidPrefix: false },
  { prefix: "true", suffix: "", invalidPrefix: false },
  { prefix: "fal", suffix: "se", invalidPrefix: false },
  { prefix: "nul", suffix: "l", invalidPrefix: false },
  { prefix: "tr/", suffix: "ue", invalidPrefix: true },
  { prefix: "tr", suffix: "/ue", invalidPrefix: false },
  { prefix: "x", suffix: "", invalidPrefix: true },
  { prefix: "truex", suffix: "", invalidPrefix: true },
  { prefix: "falx", suffix: "se", invalidPrefix: true },
  { prefix: "/x", suffix: "true", invalidPrefix: true },
]) {
  test(`undecodable word stays one value: ${prefix} + invalid bytes + ${suffix}`, () => {
    const invalidBytes = Buffer.from([255, 254]);
    const start = Buffer.byteLength(`[${prefix}`);
    const source = Buffer.concat([
      Buffer.from(`[${prefix}`),
      invalidBytes,
      Buffer.from(`${suffix}]`),
    ]);
    const result = parse(source);
    assert.equal(result.hasError, false, result.cst);
    assert.deepEqual(result.issues, [
      ...(invalidPrefix
        ? [["value", "invalid_syntax", "invalid_value", 1, start]]
        : []),
      [
        "value",
        "invalid_syntax",
        "invalid_encoding",
        start,
        start + invalidBytes.length,
      ],
    ]);
    assert.deepEqual(
      result.nodes
        .filter(({ kind }) => kind === "value")
        .map(({ start, end }) => [start, end]),
      [
        [0, source.length],
        [1, source.length - 1],
      ],
    );
    assert.equal(
      result.nodes.some(({ kind }) => ["true", "false", "null"].includes(kind)),
      false,
    );
  });
}
test(`separate decoding runs stay inside the same word`, () => {
  const result = parse(Buffer.from([91, 116, 255, 114, 117, 254, 101, 93]));
  assert.equal(result.hasError, false, result.cst);
  assert.deepEqual(result.issues, [
    ["value", "invalid_syntax", "invalid_encoding", 2, 3],
    ["value", "invalid_syntax", "invalid_encoding", 5, 6],
  ]);
});

for (const { name, source, expected, members } of [
  {
    name: "controls and decoding failures precede a missing colon",
    source: Buffer.from([123, 34, 97, 34, 1, 255, 32, 49, 125]),
    expected: [
      ["member", "invalid_syntax", "invalid_character", 4, 5],
      ["member", "invalid_syntax", "invalid_encoding", 5, 6],
      ["member", "invalid_syntax", "missing_name_separator", 7, 7],
    ],
    members: [[1, 8]],
  },
  {
    name: "controls and decoding failures precede missing syntax at EOF",
    source: Buffer.from([123, 34, 97, 34, 1, 255, 32]),
    expected: [
      ["member", "invalid_syntax", "invalid_character", 4, 5],
      ["member", "invalid_syntax", "invalid_encoding", 5, 6],
      ["member", "incomplete_syntax", "missing_name_separator", 7, 7],
      ["member", "incomplete_syntax", "missing_value", 7, 7],
      ["object", "incomplete_syntax", "missing_object_close", 7, 7],
    ],
    members: [[1, 7]],
  },
]) {
  test(`${name}`, () => {
    const tree = parse(source);
    assert.equal(tree.hasError, false, tree.cst);
    assert.deepEqual(tree.issues, expected, tree.cst);
    assert.deepEqual(
      tree.nodes
        .filter(({ kind }) => kind === "member")
        .map(({ start, end }) => [start, end]),
      members,
    );
  });
}

test(`decoding failure stays inside a literal at EOF and in a member`, () => {
  for (const [prefix, suffix] of [
    ["true", ""],
    ['{"a":tr', "ue}"],
    ["[tr", "ue,0]"],
  ]) {
    const source = Buffer.concat([
      Buffer.from(prefix),
      Buffer.from([255]),
      Buffer.from(suffix),
    ]);
    const result = parse(source);
    assert.equal(result.hasError, false, result.cst);
    assert.deepEqual(result.issues, [
      [
        "value",
        "invalid_syntax",
        "invalid_encoding",
        prefix.length,
        prefix.length + 1,
      ],
    ]);
  }
});

for (const [prefix, suffix] of [
  ["tr", "ue"],
  ["true", ""],
]) {
  test(`invalid literal prefixes appear and disappear before a decoding failure: ${prefix}`, () => {
    const source = Buffer.concat([
      Buffer.from(`[${prefix}`),
      Buffer.from([255]),
      Buffer.from(`${suffix}]`),
    ]);
    const byte = prefix.length + 1;
    const edits = [{ byte, deleteBytes: 0, insert: "x" }];
    assert.deepEqual(
      assertIncrementalEqualsFresh(source, edits, applyEdits(source, edits))
        .issues,
      [
        ["value", "invalid_syntax", "invalid_value", 1, byte + 1],
        ["value", "invalid_syntax", "invalid_encoding", byte + 1, byte + 2],
      ],
    );
    edits.push({ byte, deleteBytes: 1, insert: "" });
    assert.deepEqual(
      assertIncrementalEqualsFresh(source, edits, applyEdits(source, edits))
        .issues,
      [["value", "invalid_syntax", "invalid_encoding", byte, byte + 1]],
    );
  });
}

test(`literal spelling does not add value issues inside an undecodable name`, () => {
  const source = Buffer.from("{tru\xff:1}", "latin1");
  const edits = [{ byte: 4, deleteBytes: 0, insert: "x" }];
  assert.deepEqual(
    assertIncrementalEqualsFresh(source, edits, applyEdits(source, edits))
      .issues,
    [
      ["member", "invalid_syntax", "invalid_member_name", 1, 6],
      ["invalid_member_name", "invalid_syntax", "invalid_encoding", 5, 6],
    ],
  );
  edits.push({ byte: 4, deleteBytes: 1, insert: "" });
  assert.deepEqual(
    assertIncrementalEqualsFresh(source, edits, applyEdits(source, edits))
      .issues,
    [
      ["member", "invalid_syntax", "invalid_member_name", 1, 5],
      ["invalid_member_name", "invalid_syntax", "invalid_encoding", 4, 5],
    ],
  );
});

test(`repairing a decoding failure restores the escaped character`, () => {
  const source = Buffer.from([34, 92, 255, 254, 128, 34]);
  const edits = [{ byte: 2, deleteBytes: 3, insert: "n" }];
  const result = assertIncrementalEqualsFresh(
    source,
    edits,
    applyEdits(source, edits),
  );
  assert.deepEqual(result.issues, []);
});

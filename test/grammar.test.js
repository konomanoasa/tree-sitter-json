import assert from "node:assert/strict";
import { test } from "node:test";
import { applyEdits, assertIncrementalEqualsFresh } from "./support/parser.js";

for (const { source, byte, split, extra } of [
  { source: '{"a":"b"1}', byte: 8, split: 5, extra: [] },
  {
    source: '{"a":1 2}',
    byte: 6,
    split: 5,
    extra: [["member", "invalid_syntax", "invalid_member_name", 5, 6]],
  },
  { source: '[{"a":"b"1}]', byte: 9, split: 6, extra: [] },
]) {
  test(`adding and removing a colon reassigns the member value as a name: ${source}`, () => {
    const edits = [{ byte, deleteBytes: 0, insert: ":" }];
    assert.deepEqual(
      assertIncrementalEqualsFresh(source, edits, applyEdits(source, edits))
        .issues,
      [
        ["member", "invalid_syntax", "missing_value", split, split],
        ["object", "invalid_syntax", "missing_value_separator", split, split],
        ...extra,
      ],
    );
    edits.push({ byte, deleteBytes: 1, insert: "" });
    assertIncrementalEqualsFresh(source, edits, source);
  });
}

test(`normal digits split and rejoin an invalid numeric run`, () => {
  const source = "1__2";
  const edits = [{ byte: 2, deleteBytes: 0, insert: "3" }];
  const split = assertIncrementalEqualsFresh(source, edits, "1_3_2");
  assert.deepEqual(split.issues, [
    ["int", "invalid_syntax", "invalid_number", 1, 2],
    ["int", "invalid_syntax", "invalid_number", 3, 4],
  ]);
  edits.push({ byte: 2, deleteBytes: 1, insert: "" });
  const joined = assertIncrementalEqualsFresh(source, edits, source);
  assert.deepEqual(joined.issues, [
    ["int", "invalid_syntax", "invalid_number", 1, 3],
  ]);
});

test(`adding and removing a colon reclassifies an undecodable name and value`, () => {
  const source = Buffer.from("{x\xff:1}", "latin1");
  const edits = [{ byte: 3, deleteBytes: 1, insert: "" }];
  assert.deepEqual(
    assertIncrementalEqualsFresh(source, edits, applyEdits(source, edits))
      .issues,
    [
      ["object", "invalid_syntax", "unexpected_value", 1, 4],
      ["value", "invalid_syntax", "invalid_value", 1, 2],
      ["value", "invalid_syntax", "invalid_encoding", 2, 3],
    ],
  );
  edits.push({ byte: 3, deleteBytes: 0, insert: ":" });
  assert.deepEqual(
    assertIncrementalEqualsFresh(source, edits, applyEdits(source, edits))
      .issues,
    [
      ["member", "invalid_syntax", "invalid_member_name", 1, 3],
      ["invalid_member_name", "invalid_syntax", "invalid_encoding", 2, 3],
    ],
  );
});

test(`repairing an undecodable name restores a confirmed literal value`, () => {
  const source = Buffer.from("{tr\xffue:1}", "latin1");
  const edits = [{ byte: 3, deleteBytes: 1, insert: "" }];
  const result = assertIncrementalEqualsFresh(
    source,
    edits,
    applyEdits(source, edits),
  );
  assert.deepEqual(result.issues, [
    ["member", "invalid_syntax", "invalid_member_name", 1, 5],
  ]);
  const reason = result.nodes.findIndex(
    ({ kind }) => kind === "invalid_member_name",
  );
  const literal = result.nodes.find(({ kind }) => kind === "true");
  assert.ok(literal);
  const value = result.nodes[literal.parent];
  assert.equal(value.kind, "value");
  assert.equal(value.parent, reason);
});

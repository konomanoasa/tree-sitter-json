import assert from "node:assert/strict";
import { test } from "node:test";
import language from "@konomanoasa/tree-sitter-json";
import Parser from "tree-sitter";

test("Node.js language parses JSON with the scanner and exposes node metadata", () => {
  const parser = new Parser();
  parser.setLanguage(language);
  assert.equal(parser.getLanguage(), language);
  const source = '{"a":[true,1,"x"]}';
  const root = parser.parse(source).rootNode;
  assert.equal(root.type, "json_text");
  assert.equal(root.hasError, false);
  assert.equal(root.text, source);
  assert.equal(root.descendantsOfType("syntax_issue").length, 0);
  assert.ok(
    language.nodeTypeInfo.some(
      (node) => node.type === "json_text" && node.named,
    ),
  );
});

test("Node.js packaged highlights capture JSON property names", () => {
  const parser = new Parser();
  parser.setLanguage(language);
  const root = parser.parse('{"a":1}').rootNode;
  const query = new Parser.Query(language, language.HIGHLIGHTS_QUERY);
  assert.deepEqual(
    query
      .captures(root)
      .filter(({ name }) => name === "property")
      .map(({ name, node }) => [name, node.text]),
    [["property", "a"]],
  );
});

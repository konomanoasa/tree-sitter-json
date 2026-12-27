#include <assert.h>
#include <stdbool.h>
#include <stddef.h>
#include <stdint.h>
#include <string.h>

#include "../src/tree_sitter/parser.h"

#define COUNT(array) (sizeof(array) / sizeof((array)[0]))

struct MockLexer {
  TSLexer lexer;
  const int32_t *input;
  size_t length;
  size_t offset;
  size_t mark;
};

static void mock_advance(TSLexer *lexer, bool skip) {
  (void)skip;
  struct MockLexer *mock = (struct MockLexer *)lexer;
  if (mock->offset < mock->length) {
    mock->offset += 1;
  }
  lexer->lookahead =
    mock->offset < mock->length ? mock->input[mock->offset] : 0;
}

static void mock_mark_end(TSLexer *lexer) {
  struct MockLexer *mock = (struct MockLexer *)lexer;
  mock->mark = mock->offset;
}

static bool mock_eof(const TSLexer *lexer) {
  const struct MockLexer *mock = (const struct MockLexer *)lexer;
  return mock->offset == mock->length;
}

static void
init_mock_lexer(struct MockLexer *mock, const int32_t *input, size_t length) {
  *mock = (struct MockLexer){
    .lexer =
      {
        .lookahead = length == 0 ? 0 : input[0],
        .result_symbol = UINT16_MAX,
        .advance = mock_advance,
        .mark_end = mock_mark_end,
        .eof = mock_eof,
      },
    .input = input,
    .length = length,
    .mark = SIZE_MAX,
  };
}

#include "../src/scanner.c"

static void test_stateless_lifecycle_and_serialization(void) {
  enum { SENTINEL_BYTE = 0x5a };
  void *scanner = tree_sitter_json_external_scanner_create();
  assert(scanner == NULL);
  char buffer[TREE_SITTER_SERIALIZATION_BUFFER_SIZE];
  memset(buffer, SENTINEL_BYTE, sizeof(buffer));
  assert(tree_sitter_json_external_scanner_serialize(scanner, buffer) == 0);
  for (size_t index = 0; index < sizeof(buffer); index += 1) {
    assert(buffer[index] == SENTINEL_BYTE);
  }
  tree_sitter_json_external_scanner_deserialize(scanner, NULL, 0);
  tree_sitter_json_external_scanner_deserialize(
    scanner,
    buffer,
    sizeof(buffer)
  );
  tree_sitter_json_external_scanner_destroy(scanner);
}

static void test_eof_issues_do_not_consume_source(void) {
  struct MockLexer mock;
  init_mock_lexer(&mock, NULL, 0);
  bool valid[TOKEN_COUNT] = {false};
  valid[INCOMPLETE_MISSING_ARRAY_CLOSE] = true;
  assert(tree_sitter_json_external_scanner_scan(NULL, &mock.lexer, valid));
  assert(mock.lexer.result_symbol == INCOMPLETE_MISSING_ARRAY_CLOSE);
  assert(mock.mark == 0);
  valid[ERROR_SENTINEL] = true;
  assert(!tree_sitter_json_external_scanner_scan(NULL, &mock.lexer, valid));
}

static void test_escape_lookahead_preserves_the_token_start(void) {
  const int32_t input[] = {'\\', 'u', '1', '2', '"'};
  const size_t input_length = COUNT(input);
  struct MockLexer mock;
  init_mock_lexer(&mock, input, input_length);
  bool valid[TOKEN_COUNT] = {false};
  valid[ESCAPE_START] = true;
  valid[INVALID_ESCAPE_START] = true;
  valid[INCOMPLETE_ESCAPE_START] = true;
  assert(tree_sitter_json_external_scanner_scan(NULL, &mock.lexer, valid));
  assert(mock.lexer.result_symbol == INVALID_ESCAPE_START);
  assert(mock.offset == input_length);
  assert(mock.mark == 0);
  init_mock_lexer(&mock, input, input_length - 1);
  assert(tree_sitter_json_external_scanner_scan(NULL, &mock.lexer, valid));
  assert(mock.lexer.result_symbol == INCOMPLETE_ESCAPE_START);
  assert(mock.mark == 0);
}

static void test_unicode_digits_stop_before_hexadecimal_string_text(void) {
  const int32_t input[] = {'0', '0', '4', '1', 'a', 'b', '\\'};
  struct MockLexer mock;
  init_mock_lexer(&mock, input, COUNT(input));
  bool valid[TOKEN_COUNT] = {[HEXDIG] = true};
  assert(tree_sitter_json_external_scanner_scan(NULL, &mock.lexer, valid));
  assert(mock.lexer.result_symbol == HEXDIG && mock.mark == 4);
  valid[HEXDIG] = false;
  valid[UNESCAPED] = true;
  assert(tree_sitter_json_external_scanner_scan(NULL, &mock.lexer, valid));
  assert(mock.lexer.result_symbol == UNESCAPED && mock.mark == 6);
}

static void test_comma_token_excludes_layout_and_later_commas(void) {
  const int32_t input[] = {',', ' ', ',', '\n', ']'};
  const size_t input_length = COUNT(input);
  struct MockLexer mock;
  init_mock_lexer(&mock, input, input_length);
  bool valid[TOKEN_COUNT] = {false};
  valid[COMMA] = true;
  valid[EXTRA_COMMA] = true;
  valid[INCOMPLETE_MISSING_ARRAY_CLOSE] = true;
  assert(tree_sitter_json_external_scanner_scan(NULL, &mock.lexer, valid));
  assert(mock.lexer.result_symbol == EXTRA_COMMA);
  assert(mock.offset == input_length);
  assert(mock.mark == 1);
}

static void test_literal_boundaries_and_prefixes(void) {
  const int32_t input[] = {'t', 'r', 'u', ' '};
  const size_t input_length = COUNT(input);
  const size_t prefix_length = input_length - 1;
  struct MockLexer mock;
  bool valid[TOKEN_COUNT] = {false};
  valid[TRUE] = true;
  valid[INVALID_VALUE] = true;
  valid[INCOMPLETE_VALUE] = true;
  init_mock_lexer(&mock, input, prefix_length);
  assert(tree_sitter_json_external_scanner_scan(NULL, &mock.lexer, valid));
  assert(mock.lexer.result_symbol == INCOMPLETE_VALUE);
  assert(mock.mark == prefix_length);
  init_mock_lexer(&mock, input, input_length);
  assert(tree_sitter_json_external_scanner_scan(NULL, &mock.lexer, valid));
  assert(mock.lexer.result_symbol == INVALID_VALUE);
  assert(mock.mark == prefix_length);
}

static void test_member_names_are_decided_by_the_following_colon(void) {
  const int32_t name[] = {' ', '\n', ':'};
  struct MockLexer mock;
  init_mock_lexer(&mock, name, COUNT(name));
  bool value_end[TOKEN_COUNT] = {
    [MEMBER_NAME_END] = true,
    [UNEXPECTED_VALUE_END] = true,
  };
  assert(tree_sitter_json_external_scanner_scan(NULL, &mock.lexer, value_end));
  assert(mock.lexer.result_symbol == MEMBER_NAME_END);
  assert(mock.offset == COUNT(name) && mock.mark == 0);
  const int32_t value[] = {' ', '\n', ','};
  init_mock_lexer(&mock, value, COUNT(value));
  assert(tree_sitter_json_external_scanner_scan(NULL, &mock.lexer, value_end));
  assert(mock.lexer.result_symbol == UNEXPECTED_VALUE_END);
  assert(mock.offset == COUNT(value) && mock.mark == 0);

  const int32_t word[] = {'t', 'r', -1, 'x', ' ', ':'};
  bool item[TOKEN_COUNT] = {
    [BARE_MEMBER_NAME] = true,
    [UNDECODABLE_MEMBER_NAME_PREFIX] = true,
    [UNDECODABLE_WORD_PREFIX] = true,
    [INVALID_WORD_PREFIX] = true,
    [INVALID_VALUE] = true,
  };
  init_mock_lexer(&mock, word, COUNT(word));
  assert(tree_sitter_json_external_scanner_scan(NULL, &mock.lexer, item));
  assert(mock.lexer.result_symbol == UNDECODABLE_MEMBER_NAME_PREFIX);
  assert(mock.offset == COUNT(word) && mock.mark == 2);
  init_mock_lexer(&mock, word, COUNT(word) - 1);
  assert(tree_sitter_json_external_scanner_scan(NULL, &mock.lexer, item));
  assert(mock.lexer.result_symbol == UNDECODABLE_WORD_PREFIX);
  assert(mock.offset == COUNT(word) - 1 && mock.mark == 2);
}

static void test_split_surrogate_pairs_are_one_character(void) {
  enum { HIGH = 0xd83d, LOW = 0xde00 };
  const int32_t escaped[] = {HIGH, LOW, '"'};
  struct MockLexer mock;
  init_mock_lexer(&mock, escaped, COUNT(escaped));
  bool valid[TOKEN_COUNT] = {false};
  valid[BAD_ESCAPE_CHARACTER] = true;
  valid[BAD_ESCAPE_END] = true;
  assert(tree_sitter_json_external_scanner_scan(NULL, &mock.lexer, valid));
  assert(mock.lexer.result_symbol == BAD_ESCAPE_CHARACTER && mock.mark == 2);

  const int32_t text[] = {'a', HIGH, LOW, 'b', '"'};
  init_mock_lexer(&mock, text, COUNT(text));
  bool string[TOKEN_COUNT] = {false};
  string[UNESCAPED] = true;
  string[INVALID_ENCODING] = true;
  assert(tree_sitter_json_external_scanner_scan(NULL, &mock.lexer, string));
  assert(mock.lexer.result_symbol == UNESCAPED && mock.mark == 4);

  const int32_t undecodable[] = {LOW, HIGH, LOW};
  init_mock_lexer(&mock, undecodable, COUNT(undecodable));
  assert(tree_sitter_json_external_scanner_scan(NULL, &mock.lexer, string));
  assert(mock.lexer.result_symbol == INVALID_ENCODING && mock.mark == 1);
}

static void test_lone_surrogates_are_decoding_failures(void) {
  const int32_t text[] = {'a', 0xd800, 0xd800, 'b'};
  struct MockLexer mock;
  init_mock_lexer(&mock, text, COUNT(text));
  bool string[TOKEN_COUNT] = {false};
  string[UNESCAPED] = true;
  string[INVALID_ENCODING] = true;
  assert(tree_sitter_json_external_scanner_scan(NULL, &mock.lexer, string));
  assert(mock.lexer.result_symbol == UNESCAPED && mock.mark == 1);
  init_mock_lexer(&mock, text + 1, COUNT(text) - 1);
  assert(tree_sitter_json_external_scanner_scan(NULL, &mock.lexer, string));
  assert(mock.lexer.result_symbol == INVALID_ENCODING && mock.mark == 2);

  const int32_t escape[] = {'\\', 0xdfff, '"'};
  init_mock_lexer(&mock, escape, COUNT(escape));
  bool escapes[TOKEN_COUNT] = {false};
  escapes[ESCAPE_START] = true;
  escapes[INVALID_ESCAPE_START] = true;
  escapes[INCOMPLETE_ESCAPE_START] = true;
  escapes[UNDECODABLE_ESCAPE_START] = true;
  assert(tree_sitter_json_external_scanner_scan(NULL, &mock.lexer, escapes));
  assert(mock.lexer.result_symbol == UNDECODABLE_ESCAPE_START);
  assert(mock.mark == 0);

  const int32_t word[] = {'t', 'r', 0xd800, ']'};
  init_mock_lexer(&mock, word, COUNT(word));
  bool value[TOKEN_COUNT] = {false};
  value[TRUE] = true;
  value[INVALID_VALUE] = true;
  value[UNDECODABLE_WORD_PREFIX] = true;
  value[INVALID_WORD_PREFIX] = true;
  assert(tree_sitter_json_external_scanner_scan(NULL, &mock.lexer, value));
  assert(mock.lexer.result_symbol == UNDECODABLE_WORD_PREFIX);
  assert(mock.mark == 2);
}

static void test_nul_is_a_real_control_character_not_eof(void) {
  const int32_t input[] = {0};
  struct MockLexer mock;
  init_mock_lexer(&mock, input, COUNT(input));
  bool valid[TOKEN_COUNT] = {false};
  valid[INVALID_STRING_CHARACTER] = true;
  valid[INCOMPLETE_MISSING_STRING_CLOSE] = true;
  assert(tree_sitter_json_external_scanner_scan(NULL, &mock.lexer, valid));
  assert(mock.lexer.result_symbol == INVALID_STRING_CHARACTER);
  assert(mock.mark == 1);
}

int main(void) {
  test_stateless_lifecycle_and_serialization();
  test_eof_issues_do_not_consume_source();
  test_escape_lookahead_preserves_the_token_start();
  test_unicode_digits_stop_before_hexadecimal_string_text();
  test_comma_token_excludes_layout_and_later_commas();
  test_literal_boundaries_and_prefixes();
  test_member_names_are_decided_by_the_following_colon();
  test_split_surrogate_pairs_are_one_character();
  test_lone_surrogates_are_decoding_failures();
  test_nul_is_a_real_control_character_not_eof();
  return 0;
}

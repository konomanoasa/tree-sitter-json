#include "tokens.h"
#include "tree_sitter/parser.h"

static const int32_t DECODE_ERROR = -1;

enum NumberPart { INT_PART, FRAC_PART, EXP_PART, NO_PART };

static const unsigned INVALID_RUNS[] = {INVALID_INT, INVALID_FRAC, INVALID_EXP};

static inline bool space(int32_t c) {
  return c == ' ' || c == '\t' || c == '\r' || c == '\n';
}

static inline bool line_end(int32_t c) {
  return c == '\r' || c == '\n';
}

static inline bool digit(int32_t c) {
  return c >= '0' && c <= '9';
}

static inline bool hex(int32_t c) {
  return digit(c) || (c >= 'a' && c <= 'f') || (c >= 'A' && c <= 'F');
}

static inline bool starts_number(int32_t c) {
  return digit(c) || c == '-' || c == '+' || c == '.';
}

static inline bool decoded(int32_t c) {
  return c != DECODE_ERROR && (c < 0xd800 || c > 0xdfff);
}

static inline bool high_surrogate(int32_t c) {
  return c >= 0xd800 && c <= 0xdbff;
}

static inline bool low_surrogate(int32_t c) {
  return c >= 0xdc00 && c <= 0xdfff;
}

static inline bool control(TSLexer *l) {
  return !l->eof(l) && l->lookahead >= 0 && l->lookahead < 0x20;
}

static inline bool boundary(TSLexer *l) {
  const int32_t c = l->lookahead;
  return l->eof(l) ||
    space(c) ||
    c == '"' ||
    c == '[' ||
    c == ']' ||
    c == '{' ||
    c == '}' ||
    c == ',' ||
    c == ':';
}

static inline bool part_end(TSLexer *l, enum NumberPart part) {
  return boundary(l) ||
    (part != EXP_PART && (l->lookahead == 'e' || l->lookahead == 'E')) ||
    (part == INT_PART && l->lookahead == '.');
}

static inline enum NumberPart number_part(const bool *v) {
  enum NumberPart part = INT_PART;
  while (part != NO_PART && !v[INVALID_RUNS[part]]) part++;
  return part;
}

static inline bool ends_escape(TSLexer *l) {
  const int32_t c = l->lookahead;
  return l->eof(l) || c == '"' || c == '\\' || line_end(c);
}

static inline unsigned first_valid(const bool *v, const unsigned *tokens) {
  while (*tokens != TOKEN_COUNT && !v[*tokens]) tokens++;
  return *tokens;
}

static inline bool finish(TSLexer *l, unsigned token) {
  l->result_symbol = token;
  return true;
}

static inline bool emit(TSLexer *l, unsigned token) {
  l->mark_end(l);
  return finish(l, token);
}

static inline bool finish_lookahead(TSLexer *l, unsigned token) {
  if (!l->eof(l)) l->advance(l, false);
  return finish(l, token);
}

static inline bool take(TSLexer *l, unsigned token) {
  l->advance(l, false);
  return emit(l, token);
}

static inline bool
take_controls(TSLexer *l, unsigned token, bool (*stop)(int32_t)) {
  do {
    l->advance(l, false);
  } while (control(l) && !stop(l->lookahead));
  return emit(l, token);
}

static inline bool split_pair(TSLexer *l) {
  l->advance(l, false);
  return low_surrogate(l->lookahead);
}

static inline bool take_undecodable(TSLexer *l) {
  const int32_t c = l->lookahead;
  if (decoded(c)) return false;
  if (high_surrogate(c)) return !split_pair(l);
  l->advance(l, false);
  return true;
}

static inline bool take_decoded(TSLexer *l) {
  const int32_t c = l->lookahead;
  if (!decoded(c)) {
    l->mark_end(l);
    if (!high_surrogate(c) || !split_pair(l)) return false;
  }
  l->advance(l, false);
  return true;
}

static inline bool
missing(TSLexer *l, const bool *v, unsigned invalid, unsigned incomplete) {
  const unsigned token = l->eof(l) ? incomplete : invalid;
  return v[token] && finish_lookahead(l, token);
}

static inline void skip_member_gap(TSLexer *l) {
  for (;;) {
    if (space(l->lookahead) || control(l)) l->advance(l, false);
    else if (!take_undecodable(l)) return;
  }
}

static inline bool colon_follows(TSLexer *l) {
  skip_member_gap(l);
  return l->lookahead == ':';
}

static inline bool closes_container(int32_t c, const bool *v) {
  return (c == ']' &&
           (v[INCOMPLETE_MISSING_ARRAY_CLOSE] ||
             v[INVALID_MISSING_OBJECT_CLOSE])) ||
    (c == '}' &&
      (v[INCOMPLETE_MISSING_OBJECT_CLOSE] || v[INVALID_MISSING_ARRAY_CLOSE]));
}

static inline bool stray(int32_t c, const bool *v) {
  if (c == ',') return true;
  if (c == ':')
    return !v[INVALID_MISSING_MEMBER_NAME] && !v[MISSING_OBJECT_SEPARATOR];
  return (c == ']' || c == '}') && !closes_container(c, v);
}

static inline bool member_follows(TSLexer *l) {
  if (l->lookahead == '"') {
    l->advance(l, false);
    while (!l->eof(l) && !line_end(l->lookahead)) {
      if (l->lookahead == '"') {
        l->advance(l, false);
        break;
      }
      if (l->lookahead == '\\') {
        l->advance(l, false);
        if (l->eof(l) || line_end(l->lookahead)) break;
      }
      l->advance(l, false);
    }
  } else {
    if (boundary(l)) return false;
    while (!boundary(l)) l->advance(l, false);
  }
  return colon_follows(l);
}

struct Word {
  unsigned literal;
  bool complete;
  bool undecodable;
};

static inline struct Word read_word(TSLexer *l) {
  struct Word word = {TOKEN_COUNT, false, false};
  const char *rest = "";
  switch (l->lookahead) {
    case 't':
      word.literal = TRUE;
      rest = "rue";
      break;
    case 'f':
      word.literal = FALSE;
      rest = "alse";
      break;
    case 'n':
      word.literal = NULL_TOKEN;
      rest = "ull";
      break;
  }
  l->advance(l, false);
  while (!boundary(l)) {
    if (*rest && *rest == l->lookahead) {
      rest++;
      l->advance(l, false);
    } else if (take_decoded(l)) {
      word.literal = TOKEN_COUNT;
    } else {
      word.undecodable = true;
      break;
    }
  }
  if (!word.undecodable) l->mark_end(l);
  word.complete = word.literal != TOKEN_COUNT && !*rest;
  return word;
}

static inline bool scan_word(TSLexer *l, const bool *v) {
  const struct Word word = read_word(l);
  if (word.undecodable) {
    const unsigned token = word.literal == TOKEN_COUNT
      ? INVALID_WORD_PREFIX
      : UNDECODABLE_WORD_PREFIX;
    return v[token] && finish_lookahead(l, token);
  }
  if (word.complete && v[word.literal]) return finish(l, word.literal);
  unsigned token = word.literal != TOKEN_COUNT && !word.complete && l->eof(l)
    ? INCOMPLETE_VALUE
    : INVALID_VALUE;
  if (!v[BARE_MEMBER_NAME]) return v[token] && finish(l, token);
  if (colon_follows(l)) token = BARE_MEMBER_NAME;
  return v[token] && finish_lookahead(l, token);
}

static inline bool scan_invalid_run(TSLexer *l, enum NumberPart part) {
  const unsigned token = INVALID_RUNS[part];
  l->advance(l, false);
  while (!part_end(l, part) && !digit(l->lookahead))
    if (!take_decoded(l)) return finish(l, token);
  return emit(l, token);
}

static inline bool scan_undecodable(TSLexer *l, const bool *v) {
  static const unsigned ends[] =
    {INVALID_ZERO_SUFFIX_END, BAD_ESCAPE_END, TOKEN_COUNT};
  if (v[INVALID_ENCODING]) {
    do l->mark_end(l);
    while (take_undecodable(l));
    return finish_lookahead(l, INVALID_ENCODING);
  }
  const unsigned token = first_valid(v, ends);
  return token != TOKEN_COUNT && finish(l, token);
}

static inline unsigned hex_digits(TSLexer *l) {
  unsigned count = 0;
  while (count < 4 && hex(l->lookahead)) {
    l->advance(l, false);
    count++;
  }
  return count;
}

static inline bool scan_escape_start(TSLexer *l, const bool *v) {
  l->advance(l, false);
  unsigned token = INVALID_ESCAPE_START;
  if (l->eof(l)) {
    token = INCOMPLETE_ESCAPE_START;
  } else if (l->lookahead == 'u') {
    l->advance(l, false);
    if (hex_digits(l) == 4) token = ESCAPE_START;
    else if (l->eof(l)) token = INCOMPLETE_ESCAPE_START;
  } else {
    switch (l->lookahead) {
      case '"':
      case '\\':
      case '/':
      case 'b':
      case 'f':
      case 'n':
      case 'r':
      case 't':
        token = ESCAPE_START;
        break;
    }
  }
  if (token == INVALID_ESCAPE_START && take_undecodable(l))
    return v[UNDECODABLE_ESCAPE_START] && finish(l, UNDECODABLE_ESCAPE_START);
  return v[token] && finish_lookahead(l, token);
}

static inline bool scan_comma(TSLexer *l, const bool *v) {
  if (!v[COMMA]) return take(l, EXTRA_COMMA);
  l->advance(l, false);
  l->mark_end(l);
  skip_member_gap(l);
  while (stray(l->lookahead, v)) {
    l->advance(l, false);
    skip_member_gap(l);
  }
  const unsigned token =
    closes_container(l->lookahead, v) ? EXTRA_COMMA : COMMA;
  return v[token] && finish_lookahead(l, token);
}

static inline bool scan_member_value_start(TSLexer *l, const bool *v) {
  const int32_t c = l->lookahead;
  if (
    !v[MEMBER_VALUE_START] ||
    c <= ' ' ||
    c == ']' ||
    c == '}' ||
    c == ',' ||
    c == ':'
  )
    return false;
  return finish_lookahead(
    l,
    member_follows(l) ? INVALID_MISSING_VALUE : MEMBER_VALUE_START
  );
}

static inline bool scan_word_tail(TSLexer *l, const bool *v) {
  if (boundary(l)) return v[WORD_END] && finish_lookahead(l, WORD_END);
  if (!v[WORD_FRAGMENT]) return false;
  read_word(l);
  return finish_lookahead(l, WORD_FRAGMENT);
}

static inline bool unescaped(int32_t c) {
  return c >= 0x20 && c != '"' && c != '\\';
}

static inline bool scan_string(TSLexer *l, const bool *v) {
  const int32_t c = l->lookahead;
  if (v[HEXDIG] && hex_digits(l)) return emit(l, HEXDIG);
  if (v[BAD_ESCAPE_END] && (!v[BAD_ESCAPE_CHARACTER] || ends_escape(l)))
    return finish_lookahead(l, BAD_ESCAPE_END);
  if (v[BAD_ESCAPE_CHARACTER] && !ends_escape(l))
    return take(l, BAD_ESCAPE_CHARACTER);
  if (v[UNESCAPED] && unescaped(c)) {
    l->advance(l, false);
    while (unescaped(l->lookahead))
      if (!take_decoded(l)) return finish(l, UNESCAPED);
    return emit(l, UNESCAPED);
  }
  if (v[INVALID_STRING_CHARACTER] && control(l) && !line_end(c))
    return take_controls(l, INVALID_STRING_CHARACTER, line_end);
  return (l->eof(l) || line_end(c)) &&
    missing(
      l,
      v,
      INVALID_MISSING_STRING_CLOSE,
      INCOMPLETE_MISSING_STRING_CLOSE
    );
}

static inline bool scan_number(TSLexer *l, const bool *v) {
  const int32_t c = l->lookahead;
  if (v[NUMBER_START] && starts_number(c))
    return finish_lookahead(l, NUMBER_START);
  if (v[NUMBER_END] && boundary(l)) return finish_lookahead(l, NUMBER_END);
  if (v[INVALID_ZERO_SUFFIX_END] && part_end(l, INT_PART))
    return finish_lookahead(l, INVALID_ZERO_SUFFIX_END);
  if (v[MINUS] && c == '-') return take(l, MINUS);
  if (v[PLUS] && c == '+') return take(l, PLUS);
  if (digit(c) && (v[DIGIT] || (c != '0' && v[INTEGER_DIGITS]))) {
    do l->advance(l, false);
    while (digit(l->lookahead));
    return emit(l, v[DIGIT] ? DIGIT : INTEGER_DIGITS);
  }
  const enum NumberPart part = number_part(v);
  if (part == NO_PART || digit(c)) return false;
  if (part_end(l, part))
    return missing(l, v, INVALID_MISSING_DIGITS, INCOMPLETE_MISSING_DIGITS);
  return scan_invalid_run(l, part);
}

static inline bool scan_structure(TSLexer *l, const bool *v) {
  static const unsigned unfinished[] = {
    INCOMPLETE_MISSING_MEMBER,
    INCOMPLETE_MISSING_ARRAY_CLOSE,
    INCOMPLETE_MISSING_OBJECT_CLOSE,
    TOKEN_COUNT
  };
  const int32_t c = l->lookahead;
  if (space(c)) return false;
  if (c == ':' && v[NAME_SEPARATOR]) return take(l, NAME_SEPARATOR);
  if (v[INVALID_CHARACTER] && stray(c, v)) return take(l, INVALID_CHARACTER);
  if (v[INVALID_CONTROL_CHARACTER] && control(l))
    return take_controls(l, INVALID_CONTROL_CHARACTER, space);
  if (
    c != ':' &&
    missing(
      l,
      v,
      INVALID_MISSING_NAME_SEPARATOR,
      INCOMPLETE_MISSING_NAME_SEPARATOR
    )
  )
    return true;
  if (
    (l->eof(l) || c == ']' || c == '}' || c == ',' || c == ':') &&
    missing(l, v, INVALID_MISSING_VALUE, INCOMPLETE_MISSING_VALUE)
  )
    return true;
  if (l->eof(l)) {
    const unsigned token = first_valid(v, unfinished);
    return token != TOKEN_COUNT && finish_lookahead(l, token);
  }
  if (c == ']' && v[INVALID_MISSING_OBJECT_CLOSE])
    return finish_lookahead(l, INVALID_MISSING_OBJECT_CLOSE);
  if (c == '}' && v[INVALID_MISSING_ARRAY_CLOSE])
    return finish_lookahead(l, INVALID_MISSING_ARRAY_CLOSE);
  if (c > ' ' && c != ']' && c != '}' && c != ',') {
    if (v[MISSING_OBJECT_SEPARATOR])
      return finish_lookahead(l, MISSING_OBJECT_SEPARATOR);
    if (v[MISSING_ARRAY_SEPARATOR])
      return finish_lookahead(l, MISSING_ARRAY_SEPARATOR);
  }
  return c == ':' &&
    v[INVALID_MISSING_MEMBER_NAME] &&
    finish_lookahead(l, INVALID_MISSING_MEMBER_NAME);
}

static inline bool scan_value_word(TSLexer *l, const bool *v) {
  return (v[TRUE] ||
           v[FALSE] ||
           v[NULL_TOKEN] ||
           v[INVALID_VALUE] ||
           v[INCOMPLETE_VALUE] ||
           v[BARE_MEMBER_NAME]) &&
    !boundary(l) &&
    !starts_number(l->lookahead) &&
    scan_word(l, v);
}

static inline bool scan(TSLexer *l, const bool *v) {
  if (v[ERROR_SENTINEL]) return false;
  l->mark_end(l);
  const int32_t c = l->lookahead;
  if (c == '\\' && v[ESCAPE_START]) return scan_escape_start(l, v);
  if (c == ',' && (v[COMMA] || v[EXTRA_COMMA])) return scan_comma(l, v);
  if (take_undecodable(l)) return scan_undecodable(l, v);
  return scan_member_value_start(l, v) ||
    scan_word_tail(l, v) ||
    scan_string(l, v) ||
    scan_number(l, v) ||
    scan_structure(l, v) ||
    scan_value_word(l, v);
}

void *tree_sitter_json_external_scanner_create(void) {
  return NULL;
}
void tree_sitter_json_external_scanner_destroy(void *payload) {
  (void)payload;
}
unsigned
tree_sitter_json_external_scanner_serialize(void *payload, char *buffer) {
  (void)payload;
  (void)buffer;
  return 0;
}
void tree_sitter_json_external_scanner_deserialize(
  void *payload,
  const char *buffer,
  unsigned length
) {
  (void)payload;
  (void)buffer;
  (void)length;
}
bool tree_sitter_json_external_scanner_scan(
  void *payload,
  TSLexer *lexer,
  const bool *valid_symbols
) {
  (void)payload;
  return scan(lexer, valid_symbols);
}

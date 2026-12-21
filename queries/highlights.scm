[
  "{"
  "}"
  "["
  "]"
] @punctuation.bracket

[
  ":"
  ","
] @punctuation.delimiter

(string
  "\"" @punctuation.delimiter)

[
  "true"
  "false"
] @boolean

"null" @constant.builtin

(unescaped) @string

((char) @string.escape
  (#any-of? @string.escape "\\\"" "\\\\" "\\/" "\\b" "\\f" "\\n" "\\r" "\\t"))

(char
  [
    "\\"
    "\\u"
  ] @string.escape)

(invalid_escape
  [
    "\\"
    "\\u"
  ] @string.escape)

(hexdig) @string.escape

[
  (digit)
  (e)
] @number

(int
  "0" @number)

(number
  "-" @number)

(number
  (syntax_issue
    (invalid_syntax
      (invalid_number
        "+" @number))))

(frac
  "." @number)

(exp
  [
    "+"
    "-"
  ] @number)

(member
  name: (string
    (char
      (unescaped) @property)))
